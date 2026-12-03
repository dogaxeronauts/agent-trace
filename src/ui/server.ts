import { timingSafeEqual } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import type { Config } from "../core/config.js";
import { SessionStore } from "../core/store.js";
import { flushSpool } from "../deliver.js";
import { BodyError, decodeBody, MAX_BATCH_BYTES, parseNdjson } from "../sdk/batch.js";
import { missingObjects, ObjectIndex, stampIdentity as stampBatchIdentity, validateBatch } from "../server/batch.js";
import { objectHashes } from "../ship.js";
import { FileSink } from "../sinks/file.js";
import { ConnectRequestError, INVALID_CONNECT, type ConnectStore } from "../server/connect.js";
import { EnrollError, INVALID_ENROLL, type EnrollStore } from "../server/enroll.js";
import { keyIdentity, KeyStoreError, parseBasic, type KeyRecord, type KeyStore } from "../server/keys.js";
import { KIND_NAMES, PART_NAMES } from "../format/atf.js";
import { logLine, shipSnapshot } from "../sdk/session.js";
import { parseSnapshots, type Snapshot } from "../sdk/wire.js";
import type { CliTarball } from "./clitarball.js";
import { embeddableBaseUrl, type InstallScripts, type InstallShell } from "./installscripts.js";
import type { RenderedSetupPage, SetupPage } from "./setuppage.js";
import { TraceIndex } from "./index.js";

/**
 * `agent-trace ui`: a local, dependency-free viewer.
 *
 *   GET /                 the single-page viewer
 *   GET /api/traces       trace summaries, newest first
 *   GET /api/traces/:id   one trace: spans + the blob bodies they reference
 *   GET /api/session?agent=&id=   every turn of a session: spans + blobs, one tree
 *   GET /api/events       Server-Sent Events: {"traces":[ids]} whenever new spans land
 *   POST /v1/turns        ingest API (docs/ingest-api.md): Turn snapshots from SDKs,
 *                         n8n and remote agents, shipped like the hooks ship.
 *                         Basic base64(pk:sk) → identity stamped from the key;
 *                         Bearer <collector token> → trusted local client.
 *                         Content-Encoding gzip / zstd accepted.
 *   POST /v2/batch        same auth; ATF records as NDJSON (zstd / gzip): span deltas
 *                         and only the objects this collector does not hold yet;
 *                         409 {"missing":[hash]} names what to add
 *   GET  /v1/ping         same auth; {ok, org, keyName, publicKey, ui, v2} (used by `agent-trace connect`)
 *   GET  /cli.tgz         the CLI package (no auth, no secrets): `npm i -g {URL}/cli.tgz`
 *   POST /v1/enroll       {"token":"et-…"} → a new key pair, once per token (no auth: the token is it)
 *   POST /v1/connect      {"name"} → {deviceCode, userCode}: ask for a key, an admin approves it (no auth)
 *   POST /v1/connect/poll {"deviceCode"} → 202 pending | 200 the key pair, once | 403 denied | 401 invalid
 *   GET  /api/connect/requests          pending connect requests   } Bearer <admin token>
 *   POST /api/connect/approve|deny      {"userCode":"ABCD-EFGH"}    } (~/.agent-trace/admin-token)
 *   GET  /install.sh      install one-liner scripts (no auth, no secrets), base URL from the
 *   GET  /install.ps1     server's own address or `publicUrl`, never from the Host header
 *   GET  /setup           the step-by-step setup page, with the same base URL filled in
 *   ~/.agent-trace/inbox  snapshots a client wrote while the collector was down
 *
 * Bound to loopback only: traces hold prompts and tool output.
 */

export interface UiOptions {
  fileDir: string;
  htmlPath: string;
  port: number;
  host?: string;
  /** Fallback poll interval; fs.watch is the fast path but may miss events on some filesystems. */
  pollMs?: number;
  /**
   * Enables the ingest endpoints and the inbox drain. `keys`: accept public/secret key pairs.
   * `enroll` (needs `keys`): trade one-time enroll tokens for key pairs at POST /v1/enroll.
   */
  ingest?: { cfg: Config; token: string; keys?: KeyStore; enroll?: EnrollStore; connect?: ConnectStore };
  /**
   * Bearer token for the admin endpoints (approve / deny connect requests). Never
   * inferred from a loopback address: a reverse proxy makes every request look local.
   */
  adminToken?: string;
  /** Serves `GET /cli.tgz` (the CLI package, no secrets, no auth) for `npm i -g {URL}/cli.tgz`. */
  cliTarball?: CliTarball;
  /** Serves `GET /install.sh` and `GET /install.ps1`. */
  installScripts?: InstallScripts;
  /** Serves `GET /setup`: the setup page with this server's base URL filled in. */
  setupPage?: SetupPage;
  /** Base URL clients use to reach this server (embedded in the install scripts and the setup page); default: the bound address. */
  publicUrl?: string;
}

const MAX_BODY = 16 * 1024 * 1024;
const MAX_ENROLL_BODY = 4 * 1024;
/** Enroll attempts allowed per client address per window. */
const ENROLL_LIMIT = 10;
const ENROLL_WINDOW_MS = 60_000;
/** Connect requests started / polled per client address per minute. */
const CONNECT_START_LIMIT = 10;
const CONNECT_POLL_LIMIT = 120;

/** Fixed-window attempt counter per client address. */
export class RateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Counts one attempt; false once the address is over the limit for this window. */
  allow(key: string): boolean {
    const now = this.now();
    for (const [k, w] of this.windows) if (now - w.start >= this.windowMs) this.windows.delete(k);
    const w = this.windows.get(key);
    if (!w) {
      this.windows.set(key, { start: now, count: 1 });
      return true;
    }
    w.count += 1;
    return w.count <= this.limit;
  }
}

function tokenMatches(header: string | undefined, token: string): boolean {
  const m = /^Bearer\s+(.+)$/i.exec(header ?? "");
  if (!m) return false;
  const a = Buffer.from(m[1]!.trim());
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Who sent a request: a key (identity is stamped from it) or the local collector token. */
type Caller = { kind: "key"; key: KeyRecord } | { kind: "collector" };

function authenticate(header: string | undefined, token: string, keys: KeyStore | undefined): Caller | undefined {
  const basic = parseBasic(header);
  if (basic) {
    const key = keys?.verify(basic.publicKey, basic.secretKey);
    return key ? { kind: "key", key } : undefined;
  }
  return tokenMatches(header, token) ? { kind: "collector" } : undefined;
}

/** Overwrites whatever identity the client sent with the key's own. */
function stampIdentity(snapshots: Array<Snapshot | { error: string }>, caller: Caller): Array<Snapshot | { error: string }> {
  if (caller.kind !== "key") return snapshots;
  const identity = keyIdentity(caller.key);
  return snapshots.map((s) => {
    if ("error" in s) return s;
    const turn = { ...s.turn };
    if (identity) turn.identity = identity;
    else delete turn.identity;
    return { ...s, turn };
  });
}

/**
 * Reads the body up to `max` bytes. Past the limit it stops buffering and
 * drains the rest, so the 413 still reaches the client (destroying the socket
 * would turn it into a connection reset); the response then closes the socket.
 */
function readBody(req: IncomingMessage, max = MAX_BODY): Promise<string> {
  return readBodyBytes(req, max).then((buf) => buf.toString("utf8"));
}

function readBodyBytes(req: IncomingMessage, max = MAX_BODY): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > max) {
      req.resume();
      reject(new Error("body too large"));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (c: Buffer): void => {
      size += c.length;
      if (size > max) {
        req.off("data", onData);
        req.resume();
        reject(new Error("body too large"));
        return;
      }
      chunks.push(c);
    };
    req.on("data", onData);
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/** Ships snapshots in arrival order; one session never interleaves (SessionStore lock). */
async function ingestSnapshots(cfg: Config, snapshots: ReadonlyArray<Snapshot | { error: string }>): Promise<Array<{ turn?: number; error?: string }>> {
  const results: Array<{ turn?: number; error?: string }> = [];
  for (const s of snapshots) {
    if ("error" in s) {
      results.push({ error: s.error });
      continue;
    }
    try {
      const t0 = performance.now();
      const { turnNumber, report } = await shipSnapshot(cfg, s.agent, s.sessionId, s.key, s.turn);
      if (s.turn.closed) logLine(cfg, `${s.agent} collector ok ${(performance.now() - t0).toFixed(1)}ms session=${s.sessionId} turn=${turnNumber} ${report.summary}`);
      results.push({ turn: turnNumber });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logLine(cfg, `${s.agent} collector error session=${s.sessionId} ${msg}`);
      results.push({ error: msg });
    }
  }
  return results;
}

/** Drains snapshots clients spooled to disk while no collector was listening. */
async function drainInbox(cfg: Config): Promise<void> {
  const dir = join(cfg.home, "inbox");
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return;
  }
  for (const f of files) {
    const path = join(dir, f);
    let body: string;
    try {
      body = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    const results = await ingestSnapshots(cfg, parseSnapshots(body));
    // Undecodable files are dropped (logged); a sink outage is already spooled by shipTurns.
    if (results.some((r) => r.error)) logLine(cfg, `collector inbox ${f}: ${results.map((r) => r.error ?? "ok").join(",")}`);
    rmSync(path, { force: true });
  }
}

export interface UiServer {
  url: string;
  index: TraceIndex;
  close(): Promise<void>;
}

const TRACE_ID = /^[0-9a-f-]{8,64}$/i;
const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

/** Maps a failed body read / decode to its answer; oversized bodies also close the connection. */
function sendBodyError(res: ServerResponse, err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg === "body too large" || (err instanceof BodyError && err.status === 413)) {
    res.setHeader("Connection", "close");
    sendJson(res, 413, { error: msg });
    return true;
  }
  if (err instanceof BodyError) {
    sendJson(res, err.status, { error: msg });
    return true;
  }
  return false;
}

interface Reply {
  status: number;
  body: unknown;
}

export async function startUiServer(opts: UiOptions): Promise<UiServer> {
  const host = opts.host ?? "127.0.0.1";
  /** Checked first: a bad --public-url fails at startup (before any watcher exists), not per request. */
  const publicUrl = opts.publicUrl !== undefined ? embeddableBaseUrl(opts.publicUrl) : undefined;
  const html = readFileSync(opts.htmlPath, "utf8");
  const index = new TraceIndex(opts.fileDir);
  index.refresh();

  const clients = new Set<ServerResponse>();
  const broadcast = (ids: string[]): void => {
    if (ids.length === 0) return;
    const frame = `data: ${JSON.stringify({ traces: ids })}\n\n`;
    for (const c of clients) c.write(frame);
  };

  let pending: NodeJS.Timeout | undefined;
  const scheduleRefresh = (): void => {
    if (pending) return;
    pending = setTimeout(() => {
      pending = undefined;
      broadcast(index.refresh());
    }, 75);
  };

  mkdirSync(opts.fileDir, { recursive: true });
  let watcher: FSWatcher | undefined;
  try {
    watcher = watch(opts.fileDir, { persistent: false }, scheduleRefresh);
    watcher.on("error", () => watcher?.close());
  } catch {
    watcher = undefined; // polling still covers it
  }
  const poll = setInterval(scheduleRefresh, opts.pollMs ?? 1_500);
  const heartbeat = setInterval(() => {
    for (const c of clients) c.write(": ping\n\n");
  }, 20_000);

  const ingest = opts.ingest;
  let draining = false;
  const drain = (): void => {
    if (!ingest || draining) return;
    draining = true;
    void drainInbox(ingest.cfg).finally(() => {
      draining = false;
    });
  };
  drain();
  const inboxPoll = ingest ? setInterval(drain, 2_000) : undefined;

  /** Authenticates an ingest request; answers 404/401/500 itself and returns undefined. */
  const caller = (req: IncomingMessage, res: ServerResponse): Caller | undefined => {
    if (!ingest) {
      sendJson(res, 404, { error: "collector disabled" });
      return undefined;
    }
    let who: Caller | undefined;
    try {
      who = authenticate(req.headers.authorization, ingest.token, ingest.keys);
    } catch (err) {
      const msg = err instanceof KeyStoreError ? err.message : "key store unavailable";
      logLine(ingest.cfg, `collector ${msg}`);
      sendJson(res, 500, { error: "key store unavailable" });
      return undefined;
    }
    if (!who) sendJson(res, 401, { error: "invalid or missing credentials (Basic public:secret key or Bearer collector token)" });
    return who;
  };

  const collect = (req: IncomingMessage, res: ServerResponse): void => {
    const who = caller(req, res);
    if (!who || !ingest) return;
    if (!/^application\/(json|x-ndjson)/i.test(req.headers["content-type"] ?? "")) return sendJson(res, 415, { error: "content-type must be application/json" });
    readBodyBytes(req)
      .then((raw) => {
        const body = decodeBody(raw, req.headers["content-encoding"], MAX_BODY).toString("utf8");
        return ingestSnapshots(ingest.cfg, stampIdentity(parseSnapshots(body), who));
      })
      .then((results) => {
        const accepted = results.filter((r) => r.error === undefined).length;
        sendJson(res, accepted === results.length ? 200 : 400, { accepted, results });
      })
      .catch((err: unknown) => {
        if (!sendBodyError(res, err)) sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      });
  };

  /** Object hashes each session file holds, so a delta's refs are checked without rereading the file. */
  const objectIndex = new ObjectIndex();

  /**
   * `POST /v2/batch`: validates the records, checks that every object they
   * reference is carried or already stored, then appends them as one frame of
   * the session's `.atf` file, all under the session lock.
   */
  const batchIngest = (req: IncomingMessage, res: ServerResponse): void => {
    const who = caller(req, res);
    if (!who || !ingest) return;
    if (!/^application\/(x-ndjson|json)/i.test(req.headers["content-type"] ?? "")) return sendJson(res, 415, { error: "content-type must be application/x-ndjson" });
    const cfg = ingest.cfg;
    readBodyBytes(req, MAX_BATCH_BYTES)
      .then(async (raw): Promise<Reply> => {
        const text = decodeBody(raw, req.headers["content-encoding"], MAX_BATCH_BYTES).toString("utf8");
        const valid = validateBatch(parseNdjson(text));
        const batch = who.kind === "key" ? stampBatchIdentity(valid.batch, keyIdentity(who.key)) : valid.batch;
        const store = new SessionStore(cfg.home, valid.agent, valid.sessionId);
        return store.withLock(async (): Promise<Reply> => {
          const sink = FileSink.forSession(cfg.fileDir, valid.agent, valid.sessionId);
          // Batches a v1 write spooled earlier go first, so the file keeps arrival order.
          await flushSpool(store, sink);
          const missing = missingObjects(batch, objectIndex.known(sink.path));
          if (missing.length > 0) return { status: 409, body: { error: "missing objects", missing } };
          const hashes = objectHashes(batch);
          await sink.write(batch);
          objectIndex.afterWrite(sink.path, hashes);
          return { status: 200, body: { ok: true, spans: batch.spans.length, objects: hashes.length } };
        });
      })
      .then((reply) => sendJson(res, reply.status, reply.body))
      .catch((err: unknown) => {
        if (sendBodyError(res, err)) return;
        const msg = err instanceof Error ? err.message : String(err);
        const busy = msg.startsWith("session lock busy");
        logLine(cfg, `v2 collector error ${busy ? "lock busy" : msg}`);
        sendJson(res, busy ? 503 : 500, { error: busy ? "session busy, retry" : "write failed" });
      });
  };

  const ping = (req: IncomingMessage, res: ServerResponse): void => {
    const who = caller(req, res);
    if (!who) return;
    // `ui: true` tells clients this server also serves the trace viewer at its root.
    // `v2: true` advertises POST /v2/batch.
    if (who.kind === "collector") return sendJson(res, 200, { ok: true, org: null, keyName: "collector token", ui: true, v2: true });
    return sendJson(res, 200, { ok: true, org: who.key.orgName ?? who.key.orgId, keyName: who.key.name, publicKey: who.key.publicKey, ui: true, v2: true });
  };

  const enrollLimiter = new RateLimiter(ENROLL_LIMIT, ENROLL_WINDOW_MS);
  /** Trades a one-time enroll token for a key pair. Neither the token nor the secret is logged. */
  const enroll = (req: IncomingMessage, res: ServerResponse): void => {
    const store = ingest?.enroll;
    const keys = ingest?.keys;
    if (!ingest || !store || !keys) return sendJson(res, 404, { error: "enrollment disabled" });
    if (!enrollLimiter.allow(req.socket.remoteAddress ?? "unknown")) return sendJson(res, 429, { error: "too many enroll attempts; wait a minute" });
    if (!/^application\/json/i.test(req.headers["content-type"] ?? "")) return sendJson(res, 415, { error: "content-type must be application/json" });
    const badBody = { error: 'body must be JSON: {"token":"et-…"}' };
    readBody(req, MAX_ENROLL_BODY)
      .then((body) => {
        let token: unknown;
        try {
          const parsed: unknown = JSON.parse(body);
          token = typeof parsed === "object" && parsed !== null ? (parsed as { token?: unknown }).token : undefined;
        } catch {
          return sendJson(res, 400, badBody);
        }
        if (typeof token !== "string") return sendJson(res, 400, badBody);
        try {
          const { key, secretKey } = store.redeem(token, keys);
          logLine(ingest.cfg, `enroll ok key=${key.publicKey} name=${key.name}`);
          return sendJson(res, 200, { publicKey: key.publicKey, secretKey, org: key.orgName ?? key.orgId, keyName: key.name });
        } catch (err) {
          if (err instanceof EnrollError && err.message === INVALID_ENROLL) return sendJson(res, 401, { error: INVALID_ENROLL });
          logLine(ingest.cfg, `enroll error ${err instanceof Error ? err.message : String(err)}`);
          return sendJson(res, 500, { error: "enrollment unavailable" });
        }
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg === "body too large") res.setHeader("Connection", "close");
        sendJson(res, msg === "body too large" ? 413 : 400, { error: msg });
      });
  };

  /** Reads a small JSON object body; undefined (and the response sent) when it is not one. */
  const jsonBody = async (req: IncomingMessage, res: ServerResponse, hint: string): Promise<Record<string, unknown> | undefined> => {
    if (!/^application\/json/i.test(req.headers["content-type"] ?? "")) {
      sendJson(res, 415, { error: "content-type must be application/json" });
      return undefined;
    }
    let body: string;
    try {
      body = await readBody(req, MAX_ENROLL_BODY);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === "body too large") res.setHeader("Connection", "close");
      sendJson(res, msg === "body too large" ? 413 : 400, { error: msg });
      return undefined;
    }
    try {
      const parsed: unknown = JSON.parse(body);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // falls through to the 400 below
    }
    sendJson(res, 400, { error: `body must be JSON: ${hint}` });
    return undefined;
  };

  const connectStartLimiter = new RateLimiter(CONNECT_START_LIMIT, ENROLL_WINDOW_MS);
  const connectPollLimiter = new RateLimiter(CONNECT_POLL_LIMIT, ENROLL_WINDOW_MS);
  /** A machine asks for a key; it shows the userCode, an admin approves it. */
  const connectStart = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const store = ingest?.connect;
    if (!ingest || !store) return sendJson(res, 404, { error: "connect requests disabled" });
    const from = req.socket.remoteAddress ?? "unknown";
    if (!connectStartLimiter.allow(from)) return sendJson(res, 429, { error: "too many connect requests; wait a minute" });
    const body = await jsonBody(req, res, '{"name":"user@host"}');
    if (!body) return;
    try {
      const started = store.start(body.name, from);
      logLine(ingest.cfg, `connect requested code=${started.userCode} from=${from}`);
      return sendJson(res, 200, started);
    } catch (err) {
      if (err instanceof ConnectRequestError) return sendJson(res, 429, { error: err.message });
      throw err;
    }
  };

  /** The machine's poll: 202 while pending, the key pair once approved (exactly once). */
  const connectPoll = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const store = ingest?.connect;
    if (!ingest || !store) return sendJson(res, 404, { error: "connect requests disabled" });
    if (!connectPollLimiter.allow(req.socket.remoteAddress ?? "unknown")) return sendJson(res, 429, { error: "polling too fast; wait a minute" });
    const body = await jsonBody(req, res, '{"deviceCode":"dc-…"}');
    if (!body) return;
    const result = store.poll(body.deviceCode);
    if (result.status === "pending") return sendJson(res, 202, { status: "pending" });
    if (result.status === "denied") return sendJson(res, 403, { status: "denied", error: "the admin denied this request" });
    if (result.status === "invalid") return sendJson(res, 401, { error: INVALID_CONNECT });
    logLine(ingest.cfg, `connect collected key=${result.key.publicKey} name=${result.key.keyName}`);
    return sendJson(res, 200, { publicKey: result.key.publicKey, secretKey: result.key.secretKey, org: result.key.org, keyName: result.key.keyName });
  };

  /** True when the request carries the admin token; otherwise a 401 (or 404 when there is no admin) is sent. */
  const isAdmin = (req: IncomingMessage, res: ServerResponse): boolean => {
    if (!opts.adminToken || !ingest?.connect) {
      sendJson(res, 404, { error: "admin endpoints disabled" });
      return false;
    }
    if (tokenMatches(req.headers.authorization, opts.adminToken)) return true;
    sendJson(res, 401, { error: "admin token required: open the admin link `agent-trace ui` printed" });
    return false;
  };

  const connectAdmin = async (req: IncomingMessage, res: ServerResponse, action: "approve" | "deny"): Promise<void> => {
    if (!isAdmin(req, res) || !ingest?.connect) return;
    const { cfg, connect: store } = ingest;
    const body = await jsonBody(req, res, '{"userCode":"ABCD-EFGH"}');
    if (!body) return;
    const code = typeof body.userCode === "string" ? body.userCode.trim().toUpperCase().slice(0, 16) : "";
    try {
      if (action === "approve") {
        const { publicKey, name } = store.approve(code);
        logLine(cfg, `connect approved code=${code} key=${publicKey} name=${name}`);
        return sendJson(res, 200, { ok: true, publicKey, name });
      }
      const { name } = store.deny(code);
      logLine(cfg, `connect denied code=${code} name=${name}`);
      return sendJson(res, 200, { ok: true, name });
    } catch (err) {
      if (err instanceof ConnectRequestError) return sendJson(res, 404, { error: err.message });
      if (err instanceof KeyStoreError) {
        logLine(cfg, `connect approve error ${err.message}`);
        return sendJson(res, 500, { error: "could not create the key" });
      }
      throw err;
    }
  };

  /** Async handlers: an unexpected throw still answers. */
  const guard = (run: Promise<void>, res: ServerResponse): void => {
    run.catch((err: unknown) => {
      if (ingest) logLine(ingest.cfg, `request error ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) sendJson(res, 500, { error: "internal error" });
      else res.end();
    });
  };

  /** Set once the server listens; the install scripts never trust the Host header. */
  let baseUrl = "";
  /**
   * The CLI tarball's content version for the scripts' `cli.tgz?v=` spec (npx
   * caches by spec, so a new package must mean a new spec). Undefined when the
   * server serves no tarball or packing fails; the script then names the bare
   * `cli.tgz`, and the CLI download reports the real error.
   */
  const cliVersion = async (): Promise<string | undefined> => {
    if (!opts.cliTarball) return undefined;
    try {
      const pkg = await opts.cliTarball.get();
      return pkg.etag.replace(/"/g, "").slice(0, 16);
    } catch (err) {
      if (ingest) logLine(ingest.cfg, `cli.tgz ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  };
  const installScript = (shell: InstallShell, res: ServerResponse): void => {
    const scripts = opts.installScripts;
    if (!scripts) return sendJson(res, 404, { error: "not found" });
    void cliVersion().then((version) => {
      let text: string;
      try {
        text = scripts.render(shell, baseUrl, version);
      } catch (err) {
        if (ingest) logLine(ingest.cfg, `install.${shell} ${err instanceof Error ? err.message : String(err)}`);
        return sendJson(res, 500, { error: "install script unavailable" });
      }
      res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8", "Content-Disposition": `inline; filename="install.${shell}"` });
      res.end(text);
    });
  };

  const setupPage = (res: ServerResponse): void => {
    const page = opts.setupPage;
    if (!page) return sendJson(res, 404, { error: "not found" });
    let rendered: RenderedSetupPage;
    try {
      rendered = page.render(baseUrl);
    } catch (err) {
      if (ingest) logLine(ingest.cfg, `setup ${err instanceof Error ? err.message : String(err)}`);
      return sendJson(res, 500, { error: "setup page unavailable" });
    }
    res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": rendered.headerCsp });
    res.end(rendered.html);
  };

  const cliPackage = (req: IncomingMessage, res: ServerResponse): void => {
    const tarball = opts.cliTarball;
    if (!tarball) return sendJson(res, 404, { error: "not found" });
    tarball
      .get()
      .then((pkg) => {
        const headers = { ...SECURITY_HEADERS, ETag: pkg.etag };
        if (req.headers["if-none-match"] === pkg.etag) {
          res.writeHead(304, headers);
          res.end();
          return;
        }
        res.writeHead(200, { ...headers, "Content-Type": "application/gzip", "Content-Length": pkg.bytes.length, "Content-Disposition": `attachment; filename="${pkg.name}"` });
        res.end(pkg.bytes);
      })
      .catch((err: unknown) => {
        if (ingest) logLine(ingest.cfg, `cli.tgz ${err instanceof Error ? err.message : String(err)}`);
        sendJson(res, 503, { error: "cli package unavailable" });
      });
  };

  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    if (req.method === "POST" && path === "/v1/turns") return collect(req, res);
    if (req.method === "POST" && path === "/v2/batch") return batchIngest(req, res);
    if (req.method === "POST" && path === "/v1/enroll") return enroll(req, res);
    if (req.method === "GET" && path === "/v1/ping") return ping(req, res);
    if (req.method === "POST" && path === "/v1/connect") return guard(connectStart(req, res), res);
    if (req.method === "POST" && path === "/v1/connect/poll") return guard(connectPoll(req, res), res);
    if (req.method === "POST" && path === "/api/connect/approve") return guard(connectAdmin(req, res, "approve"), res);
    if (req.method === "POST" && path === "/api/connect/deny") return guard(connectAdmin(req, res, "deny"), res);
    if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
    if (path === "/cli.tgz") return cliPackage(req, res);
    if (path === "/install.sh") return installScript("sh", res);
    if (path === "/install.ps1") return installScript("ps1", res);
    if (path === "/setup" || path === "/setup/") return setupPage(res);

    if (path === "/") {
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'",
      });
      res.end(html);
      return;
    }
    if (path === "/favicon.ico") {
      res.writeHead(204, SECURITY_HEADERS);
      res.end();
      return;
    }
    if (path === "/api/connect/requests") {
      if (!isAdmin(req, res) || !ingest?.connect) return;
      return sendJson(res, 200, { requests: ingest.connect.list() });
    }
    if (path === "/api/traces") return sendJson(res, 200, { traces: index.list(), kinds: KIND_NAMES, parts: PART_NAMES });
    if (path.startsWith("/api/traces/")) {
      const id = decodeURIComponent(path.slice("/api/traces/".length));
      if (!TRACE_ID.test(id)) return sendJson(res, 400, { error: "bad trace id" });
      const detail = index.get(id);
      return detail ? sendJson(res, 200, detail) : sendJson(res, 404, { error: "trace not found" });
    }
    if (path === "/api/session") {
      const agent = url.searchParams.get("agent") ?? "";
      const id = url.searchParams.get("id") ?? "";
      if (!agent || !id || agent.length > 64 || id.length > 256) return sendJson(res, 400, { error: "agent and id are required" });
      const detail = index.session(agent, id);
      return detail ? sendJson(res, 200, detail) : sendJson(res, 404, { error: "session not found" });
    }
    if (path === "/api/events") {
      res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": "text/event-stream", Connection: "keep-alive" });
      res.write(": connected\n\n");
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }
    sendJson(res, 404, { error: "not found" });
  };

  const server: Server = createServer((req, res) => {
    try {
      handle(req, res);
    } catch (err) {
      if (!res.headersSent) sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      else res.end();
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  const url = `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
  baseUrl = publicUrl ?? url;

  return {
    url,
    index,
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(poll);
        clearInterval(heartbeat);
        if (inboxPoll) clearInterval(inboxPoll);
        if (pending) clearTimeout(pending);
        watcher?.close();
        for (const c of clients) c.end();
        clients.clear();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
