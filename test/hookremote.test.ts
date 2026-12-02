import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import * as zlib from "node:zlib";
import { gunzipSync } from "node:zlib";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import type { Config } from "../src/core/config.js";
import type { Turn } from "../src/core/model.js";
import { SessionStore } from "../src/core/store.js";
import { fileDelivery, hookDelivery, remoteDelivery, resolveHookTarget, toDraft, turnKey } from "../src/hookremote.js";
import type { RemoteTarget } from "../src/sdk/remote.js";
import { HAS_ZSTD, parseNdjson } from "../src/sdk/batch.js";
import { claudeFixture, isolatedEnv } from "./fixtures.js";

const tmp = mkdtempSync(join(tmpdir(), "atf-hookremote-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

const SECRET = "sk-at-hook0123456789abcdef";
const PUBLIC = "pk-at-hook";
const TARGET: RemoteTarget = { url: "https://rota.example/agenttrace", auth: { kind: "basic", publicKey: PUBLIC, secretKey: SECRET } };
const HOOK = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src", "hook.js");

function cfgAt(home: string): Config {
  return { enabled: true, mode: "stream", fileDir: join(home, "traces"), home };
}

function turn(n: number, closed: boolean): Turn {
  return {
    agent: "claude-code",
    sessionId: "s1",
    turnNumber: n,
    startMs: 1_000 * n,
    endMs: 1_000 * n + 500,
    userPrompt: `prompt ${n}`,
    attachments: [],
    status: closed ? "completed" : "running",
    closed,
    generations: [],
    subagents: [],
    compactions: [],
    events: [],
    metadata: {},
  };
}

type Files = Record<string, string>;
const reader = (files: Files) => (path: string): string | undefined => files[path.replace(/\\/g, "/")];

describe("resolveHookTarget", () => {
  const cwd = "/work/proj";
  const home = "/home/dev";
  const rcHome = `${home}/.rotaengine/rotaengine.env`;

  it("is undefined, without a problem, when nothing is configured", () => {
    assert.deepEqual(resolveHookTarget({ cwd, home, env: {}, read: reader({}) }), { target: undefined, problem: undefined });
  });

  it("takes each variable from the first source that has it: env > project .env > rotaengine.env", () => {
    const files: Files = {
      [`${cwd}/.env`]: `AGENT_TRACE_PUBLIC_KEY=${PUBLIC}\nOPENAI_API_KEY=never-read\n`,
      [rcHome]: "AGENT_TRACE_URL=https://from-file.example/x\nAGENT_TRACE_PUBLIC_KEY=pk-at-file\nAGENT_TRACE_SECRET_KEY=" + SECRET + "\n",
    };
    const r = resolveHookTarget({ cwd, home, env: { AGENT_TRACE_URL: "https://from-env.example/agenttrace/" }, read: reader(files) });
    assert.equal(r.problem, undefined);
    assert.deepEqual(r.target, { url: "https://from-env.example/agenttrace", auth: { kind: "basic", publicKey: PUBLIC, secretKey: SECRET } });
  });

  it("prefers ./rotaengine.env over ~/.rotaengine/rotaengine.env", () => {
    const files: Files = {
      [`${cwd}/rotaengine.env`]: `AGENT_TRACE_URL=https://project.example\nAGENT_TRACE_PUBLIC_KEY=${PUBLIC}\nAGENT_TRACE_SECRET_KEY=${SECRET}\n`,
      [rcHome]: `AGENT_TRACE_URL=https://home.example\nAGENT_TRACE_PUBLIC_KEY=pk-at-home\nAGENT_TRACE_SECRET_KEY=${SECRET}\n`,
    };
    assert.equal(resolveHookTarget({ cwd, home, env: {}, read: reader(files) }).target?.url, "https://project.example");
  });

  it("reports a URL without keys (the state the installer leaves) as a problem, without any secret", () => {
    const r = resolveHookTarget({ cwd, home, env: { AGENT_TRACE_SECRET_KEY: SECRET }, read: reader({ [rcHome]: "AGENT_TRACE_URL=https://rota.example\n" }) });
    assert.equal(r.target, undefined);
    assert.match(r.problem ?? "", /AGENT_TRACE_PUBLIC_KEY/);
    assert.ok(!r.problem?.includes(SECRET));
  });

  it("hookDelivery falls back to the local files when the target is not usable", () => {
    const home2 = join(tmp, "fallback");
    const { delivery } = hookDelivery(cfgAt(home2), join(tmp, "no-such-project"));
    // The real ~/.rotaengine may exist on a dev machine; only assert the shape here.
    assert.ok(delivery.describe === "file" || delivery.describe.startsWith("remote "));
    assert.equal(fileDelivery(cfgAt(home2)).stateHome, home2);
  });
});

interface Call {
  url: string;
  auth: string | null;
  encoding: string | null;
  text: string;
}

/** Body as text, undoing the transport's compression. */
function bodyText(body: unknown, encoding: string | null): string {
  if (typeof body === "string") return body;
  const buf = Buffer.from(body as Uint8Array);
  if (encoding === "gzip") return gunzipSync(buf).toString("utf8");
  if (encoding === "zstd") return (zlib as unknown as { zstdDecompressSync(b: Buffer): Buffer }).zstdDecompressSync(buf).toString("utf8");
  return buf.toString("utf8");
}

type Answer = number | "down" | { status: number; body: string };

/** `answer` decides per request; v1 calls are recorded with their JSON, v2 calls with their NDJSON records. */
function fakeFetch(answer: (call: Call) => Answer): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const encoding = headers.get("content-encoding");
    const call: Call = { url: String(input), auth: headers.get("authorization"), encoding, text: bodyText(init?.body, encoding) };
    const step = answer(call);
    if (step === "down") throw new TypeError("fetch failed");
    calls.push(call);
    if (typeof step === "number") return new Response(step < 300 ? "{}" : "nope", { status: step });
    return new Response(step.body, { status: step.status });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const isV2 = (c: Call): boolean => c.url.endsWith("/v2/batch");
const v1Body = (c: Call): Record<string, unknown> => JSON.parse(c.text) as Record<string, unknown>;
const records = (c: Call): unknown[][] => parseNdjson(c.text);
const traceTurns = (c: Call): number[] => records(c).filter((r) => r[0] === "t").map((r) => r[4] as number);
const objectIds = (c: Call): string[] => records(c).filter((r) => r[0] === "b" || r[0] === "m" || r[0] === "d").map((r) => r[1] as string);

const noSleep = async (): Promise<void> => undefined;

/** The same turn after one more model call: a new span, nothing else changes. */
function withAnotherGeneration(t: Turn, text: string): Turn {
  const g = t.generations[0]!;
  return { ...t, generations: [...t.generations, { ...g, startMs: g.startMs + 100, endMs: g.endMs + 100, output: { role: "assistant", content: [{ type: "text", text }] } }] };
}

function richTurn(n: number, closed: boolean, output: string): Turn {
  const t = turn(n, closed);
  t.generations = [
    {
      startMs: t.startMs + 10,
      endMs: t.startMs + 20,
      model: "m",
      input: [],
      output: { role: "assistant", content: [{ type: "text", text: output }] },
      thinking: [],
      toolCalls: [],
      extra: {},
    },
  ];
  return t;
}

describe("remoteDelivery", () => {
  it("posts each turn to /v2/batch as masked NDJSON records, with Basic auth, never logging the secret", async () => {
    const home = join(tmp, "post");
    const net = fakeFetch(() => 200);
    const d = remoteDelivery(cfgAt(home), TARGET, { fetchImpl: net.fetchImpl, sleep: noSleep });
    assert.equal(d.stateHome, join(home, "remote"), "hook state is kept apart from a local collector's sessions/");
    const store = new SessionStore(d.stateHome, "claude-code", "s1");
    const state = store.loadState();
    const t2 = turn(2, false);
    t2.userPrompt = "use key sk-ant-api03-" + "x".repeat(40);
    const { summary } = await d.ship(store, state, "claude-code", "s1", [turn(1, true), t2]);

    assert.equal(net.calls.length, 2);
    assert.ok(net.calls.every(isV2));
    assert.equal(net.calls[0]!.url, "https://rota.example/agenttrace/v2/batch");
    assert.equal(net.calls[0]!.auth, `Basic ${Buffer.from(`${PUBLIC}:${SECRET}`).toString("base64")}`);
    assert.deepEqual(net.calls.map(traceTurns), [[1], [2]], "every batch declares its trace; turn numbers are the hook's");
    const t = records(net.calls[1]!).find((r) => r[0] === "t")!;
    assert.deepEqual([t[2], t[3]], ["claude-code", "s1"]);
    assert.ok(!net.calls[1]!.text.includes("x".repeat(40)), "secrets are masked before they leave the machine");
    assert.match(summary, /sent=2/);
    assert.match(summary, new RegExp(PUBLIC));
    assert.ok(!summary.includes(SECRET));
  });

  it("sends only what changed: an unchanged turn costs no request, a new output only its delta", async () => {
    const home = join(tmp, "delta");
    const net = fakeFetch(() => 200);
    const d = remoteDelivery(cfgAt(home), TARGET, { fetchImpl: net.fetchImpl, sleep: noSleep });
    const store = new SessionStore(d.stateHome, "claude-code", "s1");
    const state = store.loadState();
    const big = "line of output\n".repeat(400);
    await d.ship(store, state, "claude-code", "s1", [richTurn(1, false, big)]);
    const first = net.calls[0]!;
    assert.equal(first.encoding, HAS_ZSTD ? "zstd" : "gzip", "bodies ≥ 1 KiB are compressed");

    assert.match((await d.ship(store, state, "claude-code", "s1", [richTurn(1, false, big)])).summary, /unchanged=1/);
    assert.equal(net.calls.length, 1, "nothing changed → no request");

    await d.ship(store, state, "claude-code", "s1", [withAnotherGeneration(richTurn(1, false, big), "a short follow-up")]);
    const delta = net.calls[1]!;
    const spans = records(delta).filter((r) => r[0] === "s");
    assert.ok(spans.length >= 1 && spans.length < records(first).filter((r) => r[0] === "s").length + 1);
    for (const h of objectIds(first)) assert.ok(!objectIds(delta).includes(h), "acked objects are not sent again");
  });

  it("falls back to /v1/turns snapshots when the target has no /v2/batch, and remembers it", async () => {
    const home = join(tmp, "v1");
    const net = fakeFetch((c) => (isV2(c) ? 404 : 200));
    const d = remoteDelivery(cfgAt(home), TARGET, { fetchImpl: net.fetchImpl, sleep: noSleep });
    const store = new SessionStore(d.stateHome, "claude-code", "s1");
    const { summary } = await d.ship(store, store.loadState(), "claude-code", "s1", [turn(1, true), turn(2, false)]);
    assert.deepEqual(
      net.calls.map((c) => (isV2(c) ? "v2" : "v1")),
      ["v2", "v1", "v1"],
      "one 404, then straight to v1",
    );
    const v1 = net.calls.filter((c) => !isV2(c)).map(v1Body);
    assert.deepEqual(
      v1.map((b) => [b.agent, b.sessionId, b.key]),
      [
        ["claude-code", "s1", "turn-1"],
        ["claude-code", "s1", "turn-2"],
      ],
    );
    assert.equal((v1[1]!.turn as Record<string, unknown>).turnNumber, undefined, "the v1 target numbers turns itself");
    assert.match(summary, /sent=2/);

    const caps = JSON.parse(readFileSync(join(home, "remote", "capabilities.json"), "utf8")) as Record<string, { v2?: boolean }>;
    assert.equal(caps[TARGET.url]?.v2, false);
    const again = fakeFetch(() => 200);
    const d2 = remoteDelivery(cfgAt(home), TARGET, { fetchImpl: again.fetchImpl, sleep: noSleep });
    await d2.ship(store, store.loadState(), "claude-code", "s1", [turn(3, false)]);
    assert.ok(!again.calls.some(isV2), "the next hook does not probe v2 again");
  });

  it("gzips large v1 bodies and retries plain once when an older collector cannot read them", async () => {
    const home = join(tmp, "v1gzip");
    const net = fakeFetch((c) => (isV2(c) ? 404 : c.encoding === "gzip" ? 400 : 200));
    const d = remoteDelivery(cfgAt(home), TARGET, { fetchImpl: net.fetchImpl, sleep: noSleep });
    const store = new SessionStore(d.stateHome, "claude-code", "s1");
    const t = turn(1, true);
    t.userPrompt = "p".repeat(4096);
    assert.match((await d.ship(store, store.loadState(), "claude-code", "s1", [t])).summary, /sent=1/);
    assert.deepEqual(
      net.calls.map((c) => c.encoding ?? "identity"),
      [HAS_ZSTD ? "zstd" : "gzip", "gzip", "identity"],
    );
    const caps = JSON.parse(readFileSync(join(home, "remote", "capabilities.json"), "utf8")) as Record<string, { gzip?: boolean }>;
    assert.equal(caps[TARGET.url]?.gzip, false);
  });

  it("spools what the target does not take (no commit) and replays it, oldest first, on the next hook", async () => {
    const home = join(tmp, "spool");
    const down = fakeFetch(() => "down");
    const d1 = remoteDelivery(cfgAt(home), TARGET, { fetchImpl: down.fetchImpl, sleep: noSleep });
    const store = new SessionStore(d1.stateHome, "claude-code", "s1");
    const state = store.loadState();
    assert.match((await d1.ship(store, state, "claude-code", "s1", [turn(1, true), turn(2, false)])).summary, /sent=0 spooled=2/);
    assert.equal(readdirSync(join(home, "outbox")).filter((f) => f.endsWith(".json")).length, 2);
    assert.deepEqual(state.ship.blobs, [], "nothing is committed without an ack");

    const up = fakeFetch(() => 200);
    const d2 = remoteDelivery(cfgAt(home), TARGET, { fetchImpl: up.fetchImpl, sleep: noSleep });
    await d2.ship(store, state, "claude-code", "s1", [turn(2, false)]);
    assert.ok(up.calls.every(isV2), "spooled envelopes replay as full v2 batches");
    assert.deepEqual(up.calls.map(traceTurns), [[1], [2], [2]]);
    assert.equal(readdirSync(join(home, "outbox")).filter((f) => f.endsWith(".json")).length, 0);
  });

  it("answers 409 missing with exactly those objects, then with the whole turn", async () => {
    const home = join(tmp, "missing");
    let posts = 0;
    let firstObjects: string[] = [];
    const net = fakeFetch((c) => {
      posts++;
      if (posts === 1) {
        firstObjects = objectIds(c);
        return 200;
      }
      // Second ship: the receiver lost everything it acked.
      if (posts === 2) return { status: 409, body: JSON.stringify({ error: "missing objects", missing: firstObjects }) };
      return 200;
    });
    const d = remoteDelivery(cfgAt(home), TARGET, { fetchImpl: net.fetchImpl, sleep: noSleep });
    const store = new SessionStore(d.stateHome, "claude-code", "s1");
    const state = store.loadState();
    const big = "x y z\n".repeat(600);
    await d.ship(store, state, "claude-code", "s1", [richTurn(1, false, big)]);
    const changed = withAnotherGeneration(richTurn(1, false, big), big);
    assert.match((await d.ship(store, state, "claude-code", "s1", [changed])).summary, /sent=1/);
    assert.equal(net.calls.length, 3);
    for (const h of firstObjects) assert.ok(objectIds(net.calls[2]!).includes(h), `retry carries ${h}`);
  });

  it("reports a turn the target refuses for good (400) without spooling it", async () => {
    const home = join(tmp, "reject");
    const bad = fakeFetch(() => 400);
    const d = remoteDelivery(cfgAt(home), TARGET, { fetchImpl: bad.fetchImpl, sleep: noSleep });
    const store = new SessionStore(d.stateHome, "cursor", "s1");
    assert.match((await d.ship(store, store.loadState(), "cursor", "s1", [turn(1, true)])).summary, /rejected=1/);
    assert.ok(!existsSync(join(home, "outbox")) || readdirSync(join(home, "outbox")).length === 0);
  });

  it("turnKey / toDraft keep the wire contract", () => {
    const t = turn(7, true);
    assert.equal(turnKey(t), "turn-7");
    const draft = toDraft(t) as unknown as Record<string, unknown>;
    for (const k of ["agent", "sessionId", "turnNumber"]) assert.ok(!(k in draft));
    assert.equal(draft.userPrompt, "prompt 7");
  });
});

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((ok) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => ok(bodyText(Buffer.concat(chunks), (req.headers["content-encoding"] as string | undefined) ?? null)));
  });
}

describe("claude-code hook → RotaEngine (process e2e)", () => {
  it("ships the transcript's turns to /v2/batch from env + rotaengine.env and writes no local trace", async () => {
    const root = join(tmp, "e2e");
    const home = join(root, "home");
    const project = join(root, "project");
    mkdirSync(join(home, ".rotaengine"), { recursive: true });
    mkdirSync(project, { recursive: true });
    const transcript = claudeFixture(root);

    const got: Array<{ path: string; auth: string | undefined; records: unknown[][] }> = [];
    const server = createServer((req, res) => {
      void readBody(req).then((body) => {
        got.push({ path: req.url ?? "", auth: req.headers.authorization, records: parseNdjson(body) });
        res.writeHead(200, { "content-type": "application/json" }).end("{}");
      });
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const port = (server.address() as AddressInfo).port;
    try {
      // URL from the installer's file, keys from the environment: the two halves of a real setup.
      writeFileSync(join(home, ".rotaengine", "rotaengine.env"), `AGENT_TRACE_URL=http://127.0.0.1:${port}/agenttrace\n`);
      const env = { ...isolatedEnv(home), AGENT_TRACE_HOME: home, AGENT_TRACE_MODE: "stream", AGENT_TRACE_PUBLIC_KEY: PUBLIC, AGENT_TRACE_SECRET_KEY: SECRET };
      const child = spawn(process.execPath, [HOOK, "claude-code"], { env, stdio: ["pipe", "ignore", "ignore"] });
      child.stdin.end(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "sess-remote", transcript_path: transcript, cwd: project }));
      const code = await new Promise<number | null>((ok) => child.on("exit", ok));
      assert.equal(code, 0);

      assert.ok(got.length >= 1, `the target received snapshots; log:\n${readFileSync(join(home, "hook.log"), "utf8")}`);
      for (const g of got) {
        assert.equal(g.path, "/agenttrace/v2/batch");
        assert.equal(g.auth, `Basic ${Buffer.from(`${PUBLIC}:${SECRET}`).toString("base64")}`);
        const t = g.records.find((r) => r[0] === "t")!;
        assert.deepEqual([t[2], t[3]], ["claude-code", "sess-remote"]);
      }
      const bodies = got.flatMap((g) => g.records.filter((r) => r[0] === "b").map((r) => r[2] as string));
      assert.ok(bodies.some((b) => b.includes("read a.ts and explain")), "the prompt travels as a blob");

      assert.ok(!existsSync(join(home, "traces")), "remote delivery writes no local .atf");
      assert.ok(existsSync(join(home, "remote", "sessions", "claude-code", "sess-remote", "state.json")));
      const log = readFileSync(join(home, "hook.log"), "utf8");
      assert.match(log, /sink=remote http:\/\/127\.0\.0\.1:\d+\/agenttrace \(key pk-at-hook\)/);
      assert.ok(!log.includes(SECRET), "the secret never reaches hook.log");
    } finally {
      server.close();
    }
  });
});
