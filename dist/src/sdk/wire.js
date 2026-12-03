import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentTraceHome } from "../core/config.js";
import { isAgentName } from "../core/model.js";
import { isHash, toIdentity } from "../format/atf.js";
import { projectTurn } from "../project.js";
import { commitDiff, fullBatch, objectHashes } from "../ship.js";
import { batchDiff, batchToNdjson, encodeBody, fullDiff, HAS_ZSTD, NDJSON_TYPE, withObjects } from "./batch.js";
import { MemoryCapabilityStore, V2_RECHECK_MS } from "./capabilities.js";
import { authorizationHeader, describeTarget, endpointUrl } from "./remote.js";
const STATUSES = new Set(["completed", "aborted", "error", "interrupted", "running", "unknown"]);
const MAX_ITEMS = 10_000;
const isRec = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v) => (typeof v === "string" && v !== "" ? v : undefined);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const arr = (v) => (Array.isArray(v) ? v.slice(0, MAX_ITEMS) : []);
const rec = (v) => (isRec(v) ? v : {});
function usage(v) {
    if (!isRec(v))
        return undefined;
    const u = { input: num(v.input) ?? 0, output: num(v.output) ?? 0, cacheRead: num(v.cacheRead) ?? 0, cacheWrite: num(v.cacheWrite) ?? 0 };
    return u.input || u.output || u.cacheRead || u.cacheWrite ? u : undefined;
}
function message(v) {
    if (typeof v === "string")
        return { role: "assistant", content: v };
    const m = rec(v);
    return { ...m, role: str(m.role) ?? "assistant", content: m.content ?? "" };
}
function tool(v, depth) {
    const t = rec(v);
    const name = str(t.name);
    if (!name)
        return undefined;
    const startMs = num(t.startMs) ?? 0;
    const call = {
        name,
        startMs,
        endMs: num(t.endMs) ?? startMs,
        input: t.input,
        open: t.open === true,
        sources: arr(t.sources).filter((s) => typeof s === "string"),
        subagents: arr(t.subagents).map((s) => subagent(s, depth + 1)).filter((s) => s !== undefined),
        extra: rec(t.extra),
    };
    if (t.output !== undefined)
        call.output = t.output;
    const id = str(t.id);
    if (id)
        call.id = id;
    const server = str(t.server);
    if (server)
        call.server = server;
    if (isRec(t.failure)) {
        const f = t.failure;
        call.failure = {};
        const m = str(f.message);
        if (m)
            call.failure.message = m;
        const ty = str(f.type);
        if (ty)
            call.failure.type = ty;
        if (f.interrupt === true)
            call.failure.interrupt = true;
    }
    const errorText = str(t.errorText);
    if (errorText)
        call.errorText = errorText;
    return call;
}
function generation(v, depth) {
    if (!isRec(v))
        return undefined;
    const startMs = num(v.startMs) ?? 0;
    const g = {
        startMs,
        endMs: num(v.endMs) ?? startMs,
        input: arr(v.input).map(message),
        output: message(v.output),
        thinking: arr(v.thinking).filter((s) => typeof s === "string"),
        toolCalls: arr(v.toolCalls).map((t) => tool(t, depth)).filter((t) => t !== undefined),
        extra: rec(v.extra),
    };
    const model = str(v.model);
    if (model)
        g.model = model;
    const requestId = str(v.requestId);
    if (requestId)
        g.requestId = requestId;
    const u = usage(v.usage);
    if (u)
        g.usage = u;
    return g;
}
function subagent(v, depth) {
    // Nesting is bounded so a hostile payload cannot blow the stack.
    if (depth > 16 || !isRec(v))
        return undefined;
    const name = str(v.name);
    if (!name)
        return undefined;
    const startMs = num(v.startMs) ?? 0;
    const run = {
        name,
        startMs,
        endMs: num(v.endMs) ?? startMs,
        generations: arr(v.generations).map((g) => generation(g, depth)).filter((g) => g !== undefined),
        extra: rec(v.extra),
    };
    for (const k of ["id", "type", "model", "task", "description", "output", "status"]) {
        const s = str(v[k]);
        if (s)
            run[k] = s;
    }
    if (v.missingStop === true)
        run.missingStop = true;
    return run;
}
export function decodeDraft(v) {
    if (!isRec(v))
        return undefined;
    const startMs = num(v.startMs);
    if (startMs === undefined)
        return undefined;
    const status = str(v.status);
    const draft = {
        startMs,
        endMs: num(v.endMs) ?? startMs,
        userPrompt: typeof v.userPrompt === "string" ? v.userPrompt : "",
        attachments: arr(v.attachments),
        status: status && STATUSES.has(status) ? status : "unknown",
        closed: v.closed === true,
        generations: arr(v.generations).map((g) => generation(g, 0)).filter((g) => g !== undefined),
        subagents: arr(v.subagents).map((s) => subagent(s, 0)).filter((s) => s !== undefined),
        compactions: arr(v.compactions).filter(isRec).map((c) => ({ ts: num(c.ts) ?? startMs, ...(str(c.trigger) ? { trigger: str(c.trigger) } : {}), detail: rec(c.detail) })),
        events: arr(v.events).filter(isRec).map((e) => ({ ts: num(e.ts) ?? startMs, name: str(e.name) ?? "event", detail: rec(e.detail) })),
        metadata: rec(v.metadata),
    };
    for (const k of ["finalOutput", "model", "closedBy", "cwd", "userId"]) {
        const s = str(v[k]);
        if (s)
            draft[k] = s;
    }
    const u = usage(v.usage);
    if (u)
        draft.usage = u;
    const identity = toIdentity(v.identity);
    if (identity)
        draft.identity = identity;
    return draft;
}
export function decodeSnapshot(v) {
    if (!isRec(v))
        return { error: "snapshot must be an object" };
    if (!isAgentName(v.agent))
        return { error: "agent must match [a-z0-9][a-z0-9._-]{0,63}" };
    const sessionId = str(v.sessionId);
    const key = str(v.key);
    if (!sessionId || sessionId.length > 256)
        return { error: "sessionId is required (≤256 chars)" };
    if (!key || key.length > 256)
        return { error: "key is required (≤256 chars)" };
    const turn = decodeDraft(v.turn);
    if (!turn)
        return { error: "turn must be an object with a numeric startMs" };
    return { agent: v.agent, sessionId, key, turn };
}
/** Body → snapshots: one JSON value, a JSON array, or JSON lines. */
export function parseSnapshots(body) {
    const trimmed = body.trim();
    if (trimmed === "")
        return [];
    let values;
    try {
        const one = JSON.parse(trimmed);
        values = Array.isArray(one) ? one : [one];
    }
    catch {
        values = [];
        for (const line of trimmed.split("\n")) {
            if (!line.trim())
                continue;
            try {
                values.push(JSON.parse(line));
            }
            catch {
                values.push(undefined);
            }
        }
    }
    return values.map(decodeSnapshot);
}
// ---------------------------------------------------------------- token
const TOKEN_FILE = "collector.token";
/** `AGENT_TRACE_TOKEN`, else `~/.agent-trace/collector.token` (created owner-only on first use). */
export function collectorToken(create = false) {
    const fromEnv = process.env.AGENT_TRACE_TOKEN;
    if (fromEnv && fromEnv.length >= 16)
        return fromEnv;
    return ownerToken(TOKEN_FILE, create);
}
/** A random token in `~/.agent-trace/<file>`, created owner-only on first use when `create`. */
export function ownerToken(file, create = false) {
    const home = agentTraceHome();
    const path = join(home, file);
    try {
        const t = readFileSync(path, "utf8").trim();
        if (t.length >= 16)
            return t;
    }
    catch {
        // not created yet
    }
    if (!create)
        return undefined;
    mkdirSync(home, { recursive: true });
    const token = randomBytes(24).toString("base64url");
    writeFileSync(path, token, { mode: 0o600 });
    try {
        chmodSync(path, 0o600);
    }
    catch {
        // best effort on filesystems without POSIX modes
    }
    return token;
}
// ---------------------------------------------------------------- client
/** A failed POST; `retryable` says whether trying again later can succeed. Never carries a secret. */
export class DeliveryError extends Error {
    status;
    retryable;
    name = "DeliveryError";
    constructor(message, status, retryable) {
        super(message);
        this.status = status;
        this.retryable = retryable;
    }
}
/** Bodies below this go uncompressed: the codec header would cost more than it saves. */
export const COMPRESS_MIN_BYTES = 1024;
const isRetryableStatus = (s) => s === 408 || s === 425 || s === 429 || s >= 500;
/**
 * Ships snapshots to a remote target: `agent-trace ui` or a RotaEngine API
 * (`POST {url}/v1/turns`, the URL's path prefix is kept). Basic(pk:sk) or the
 * legacy bearer token. Network errors, 408/425/429 and 5xx are retried with
 * exponential backoff, then spooled to the outbox. 401/403 are not retried but
 * are spooled too (the key can be fixed; logged once); any other 4xx is final.
 * The agent never waits on this beyond its own write chain.
 */
const isKeyRejection = (status) => status === 401 || status === 403;
export class HttpTransport {
    target;
    url;
    header;
    batchUrl;
    o;
    downUntil = 0;
    warned = new Set();
    timer;
    constructor(target, opts = {}) {
        this.target = target;
        this.url = endpointUrl(target.url, "v1/turns");
        this.batchUrl = endpointUrl(target.url, "v2/batch");
        this.header = authorizationHeader(target.auth);
        this.o = {
            timeoutMs: opts.timeoutMs ?? 5_000,
            attempts: Math.max(1, opts.attempts ?? 3),
            backoffMs: opts.backoffMs ?? 250,
            cooldownMs: opts.cooldownMs ?? 5_000,
            outbox: opts.outbox,
            capabilities: opts.capabilities ?? new MemoryCapabilityStore(),
            replayEveryMs: opts.replayEveryMs ?? 30_000,
            log: opts.log ?? (() => undefined),
            fetchImpl: opts.fetchImpl ?? fetch,
            sleep: opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
        };
        if (this.o.outbox && this.o.replayEveryMs > 0) {
            this.timer = setInterval(() => void this.replay(), this.o.replayEveryMs);
            this.timer.unref();
            void this.replay();
        }
    }
    toString() {
        return `HttpTransport(${describeTarget(this.target)})`;
    }
    /** Stops the background replay timer (tests, shutdown). */
    close() {
        if (this.timer)
            clearInterval(this.timer);
        this.timer = undefined;
    }
    async ship(agent, sessionId, key, draft) {
        const body = JSON.stringify({ agent, sessionId, key, turn: draft });
        if (this.o.outbox && Date.now() < this.downUntil)
            return this.spool(agent, sessionId, key, body, "target unavailable");
        try {
            const text = await this.post(body, this.o.attempts);
            if (this.o.outbox && this.o.outbox.pending().length > 0)
                void this.replay();
            return text;
        }
        catch (err) {
            // Retryable failures and a rejected key (which an operator can fix) are kept for replay;
            // the cooldown stops every following snapshot from hitting the target again.
            if (err instanceof DeliveryError && (err.retryable || isKeyRejection(err.status))) {
                this.downUntil = Date.now() + this.o.cooldownMs;
                if (this.o.outbox)
                    return this.spool(agent, sessionId, key, body, err.message);
            }
            throw err;
        }
    }
    /**
     * Replays the outbox to the same target; safe to call any time, concurrent calls share one run.
     * `budgetMs` bounds a run for short-lived callers (hooks): past it the rest waits for the next run.
     */
    async replay(budgetMs) {
        const outbox = this.o.outbox;
        if (!outbox || outbox.pending().length === 0)
            return;
        const deadline = budgetMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + budgetMs;
        try {
            const r = await outbox.replay(async (body) => {
                if (Date.now() > deadline)
                    return "retry";
                try {
                    await this.replayOne(body);
                    return "sent";
                }
                catch (err) {
                    // A key problem may be fixed later: keep the file. Other final 4xx (400, 413): never accepted.
                    return err instanceof DeliveryError && !err.retryable && !isKeyRejection(err.status) ? "drop" : "retry";
                }
            });
            if (r.sent || r.dropped)
                this.o.log(`outbox replayed sent=${r.sent} dropped=${r.dropped} remaining=${r.remaining}`);
            if (r.sent)
                this.downUntil = 0;
        }
        catch (err) {
            this.o.log(`outbox replay failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    /**
     * v2 delivery of one turn: projects it here (secrets are masked before they
     * leave the machine), sends only what changed since the last acknowledged
     * batch in `ship`, and commits `ship` only after a 2xx. Falls back to the v1
     * snapshot for a target without `/v2/batch`. Retryable failures and a rejected
     * key spool the full snapshot; a final rejection throws `DeliveryError`.
     *
     * Turn numbers: v2 traces use the caller's `turn.turnNumber`, while v1 lets
     * the collector number snapshots itself; keep one protocol per session.
     */
    async shipTurn(agent, sessionId, key, turn, ship) {
        const { agent: _a, sessionId: _s, turnNumber, ...draft } = turn;
        if (!this.v2Usable())
            return this.shipV1(agent, sessionId, key, draft);
        const envelope = JSON.stringify({ agent, sessionId, key, turnNumber, turn: draft });
        const outbox = this.o.outbox;
        // A spooled snapshot of this turn (or a cooling-down target) means this one queues behind it.
        if (outbox && (Date.now() < this.downUntil || outbox.has(agent, sessionId, key))) {
            return { outcome: "spooled", detail: this.spool(agent, sessionId, key, envelope, "queued behind earlier snapshots") };
        }
        const proj = projectTurn(turn);
        const diff = batchDiff(proj, ship);
        if (diff.batch.spans.length === 0 && objectHashes(diff.batch).length === 0)
            return { outcome: "unchanged", detail: "nothing changed" };
        try {
            const sent = await this.sendDiff(diff, proj);
            if (sent === "unsupported")
                return this.shipV1(agent, sessionId, key, draft);
            commitDiff(ship, sent);
            if (outbox && outbox.pending().length > 0)
                void this.replay();
            return { outcome: "sent", detail: `spans=${sent.batch.spans.length} objects=${objectHashes(sent.batch).length}` };
        }
        catch (err) {
            if (err instanceof DeliveryError && (err.retryable || isKeyRejection(err.status))) {
                this.downUntil = Date.now() + this.o.cooldownMs;
                if (outbox)
                    return { outcome: "spooled", detail: this.spool(agent, sessionId, key, envelope, err.message) };
            }
            throw err;
        }
    }
    /**
     * `POST /v2/batch` with one NDJSON body. Picks zstd → gzip → identity by what
     * the target accepted before; a 415 on a codec steps down once and remembers it.
     */
    async postBatch(ndjson, attempts = this.o.attempts) {
        const raw = Buffer.from(ndjson, "utf8");
        const caps = this.caps();
        let encoding = raw.length < COMPRESS_MIN_BYTES ? "identity" : HAS_ZSTD && caps.zstd !== false ? "zstd" : caps.gzip !== false ? "gzip" : "identity";
        for (;;) {
            const r = await this.request(this.batchUrl, raw, NDJSON_TYPE, encoding, attempts);
            if (r.ok) {
                if (caps.v2 === false)
                    this.updateCaps({ v2: true });
                return { kind: "ok" };
            }
            if (r.status === 404 || r.status === 405) {
                this.updateCaps({ v2: false, checkedAt: Date.now() });
                this.o.log(`target has no /v2/batch (${r.status}); using /v1/turns`);
                return { kind: "unsupported" };
            }
            if (r.status === 415 && encoding !== "identity") {
                this.updateCaps(encoding === "zstd" ? { zstd: false } : { gzip: false });
                encoding = encoding === "zstd" && caps.gzip !== false ? "gzip" : "identity";
                continue;
            }
            if (r.status === 409) {
                const missing = parseMissing(r.text);
                if (missing)
                    return { kind: "missing", missing };
            }
            throw this.failure(r);
        }
    }
    /** Sends a diff; on 409 adds what is missing once, then the whole turn once. Returns the diff the target took. */
    async sendDiff(diff, proj) {
        let current = diff;
        for (let round = 0;; round++) {
            const r = await this.postBatch(batchToNdjson(current.batch));
            if (r.kind !== "missing")
                return r.kind === "ok" ? current : "unsupported";
            if (round >= 2)
                throw new DeliveryError(`target still misses ${r.missing.length} objects after a full batch`, 409, false);
            const before = objectHashes(current.batch).length;
            if (round === 0)
                current = withObjects(current, proj, r.missing);
            // The receiver lost objects this turn does not hold (or adding them did not help): send everything.
            if (round === 1 || objectHashes(current.batch).length === before) {
                current = fullDiff(proj);
                round = 1;
            }
        }
    }
    async shipV1(agent, sessionId, key, draft) {
        const reply = await this.ship(agent, sessionId, key, draft);
        return reply.startsWith("spooled ") ? { outcome: "spooled", detail: reply } : { outcome: "sent", detail: "v1" };
    }
    /**
     * One spooled body. An envelope with `turnNumber` goes out as a full v2 batch
     * when the target speaks v2 (no ship state needed: it carries the whole turn);
     * everything else, and any target without v2, gets the v1 snapshot.
     */
    async replayOne(body) {
        const turn = this.v2Usable() ? envelopeTurn(body) : undefined;
        if (turn) {
            const r = await this.postBatch(batchToNdjson(fullBatch(projectTurn(turn))), 1);
            if (r.kind === "ok")
                return;
            if (r.kind === "missing")
                throw new DeliveryError(`target misses ${r.missing.length} objects of a full batch`, 409, false);
        }
        await this.post(body, 1);
    }
    spool(agent, sessionId, key, body, why) {
        return `spooled ${this.o.outbox.put(agent, sessionId, key, body)} (${why})`;
    }
    caps() {
        return this.o.capabilities.load();
    }
    updateCaps(patch) {
        this.o.capabilities.save({ ...this.caps(), ...patch });
    }
    v2Usable() {
        const c = this.caps();
        return c.v2 !== false || (c.checkedAt !== undefined && Date.now() - c.checkedAt > V2_RECHECK_MS);
    }
    /** A non-2xx answer as an error; logs a rejected key once. Never carries a secret. */
    failure(r) {
        if (isKeyRejection(r.status) && !this.warned.has(r.status)) {
            this.warned.add(r.status);
            this.o.log(`target rejected the key (${r.status}) at ${describeTarget(this.target)}`);
        }
        return new DeliveryError(`target ${r.status}: ${r.text.slice(0, 200)}`, r.status, isRetryableStatus(r.status));
    }
    /**
     * POSTs `raw` (compressed with `encoding`), retrying network errors and
     * retryable statuses with backoff. Any other answer is returned as is.
     */
    async request(url, raw, contentType, encoding, attempts) {
        // Uncompressed bodies stay text, as before v2 (some fetch shims only take strings).
        const body = encoding === "identity" ? raw.toString("utf8") : encodeBody(raw, encoding);
        const headers = { "Content-Type": contentType, Authorization: this.header };
        if (encoding !== "identity")
            headers["Content-Encoding"] = encoding;
        let last;
        for (let attempt = 1; attempt <= attempts; attempt++) {
            if (attempt > 1)
                await this.o.sleep(this.o.backoffMs * 2 ** (attempt - 2));
            let reply;
            try {
                const res = await this.o.fetchImpl(url, { method: "POST", headers, body, signal: AbortSignal.timeout(this.o.timeoutMs) });
                reply = { status: res.status, ok: res.ok, text: await res.text() };
            }
            catch (err) {
                last = new DeliveryError(`target unreachable: ${err instanceof Error ? err.message : String(err)}`, undefined, true);
                continue;
            }
            if (reply.ok || !isRetryableStatus(reply.status))
                return reply;
            last = this.failure(reply);
        }
        throw last ?? new DeliveryError("no attempt made", undefined, true);
    }
    /** v1 snapshot POST; gzipped from 1 KiB unless the target could not read gzip before. */
    async post(body, attempts) {
        const raw = Buffer.from(body, "utf8");
        const gzip = raw.length >= COMPRESS_MIN_BYTES && this.caps().gzip !== false;
        let r = await this.request(this.url, raw, "application/json", gzip ? "gzip" : "identity", attempts);
        if (gzip && (r.status === 400 || r.status === 415)) {
            // An older collector reads the gzip bytes as JSON (400) or refuses the codec (415).
            const plain = await this.request(this.url, raw, "application/json", "identity", attempts);
            if (plain.ok)
                this.updateCaps({ gzip: false });
            r = plain;
        }
        if (r.ok)
            return r.text;
        throw this.failure(r);
    }
}
/** `{"missing":[hash…]}` from a 409 body; undefined when it is not one. */
function parseMissing(text) {
    try {
        const v = JSON.parse(text);
        if (!isRec(v) || !Array.isArray(v.missing))
            return undefined;
        const missing = v.missing.filter(isHash);
        return missing.length > 0 ? missing : undefined;
    }
    catch {
        return undefined;
    }
}
/** A spooled v2 envelope back to its turn; undefined for v1 bodies or anything malformed. */
function envelopeTurn(body) {
    let v;
    try {
        v = JSON.parse(body);
    }
    catch {
        return undefined;
    }
    if (!isRec(v) || !Number.isSafeInteger(v.turnNumber) || v.turnNumber < 0)
        return undefined;
    const snap = decodeSnapshot(v);
    if ("error" in snap || !isAgentName(snap.agent))
        return undefined;
    return { ...snap.turn, agent: snap.agent, sessionId: snap.sessionId, turnNumber: v.turnNumber };
}
