import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import * as zlib from "node:zlib";

import type { Config } from "../src/core/config.js";
import { traceIdFor } from "../src/core/ids.js";
import type { Turn } from "../src/core/model.js";
import { decodeFrames, recordsToBatch, type Batch } from "../src/format/atf.js";
import { projectTurn } from "../src/project.js";
import { BodyError, batchToNdjson, HAS_ZSTD, NDJSON_TYPE, parseNdjson } from "../src/sdk/batch.js";
import { MemoryCapabilityStore } from "../src/sdk/capabilities.js";
import { Outbox } from "../src/sdk/outbox.js";
import type { RemoteTarget } from "../src/sdk/remote.js";
import { HttpTransport } from "../src/sdk/wire.js";
import { missingObjects, ObjectIndex, validateBatch } from "../src/server/batch.js";
import { KeyStore } from "../src/server/keys.js";
import { emptyShipState, fullBatch, objectHashes, spanRefs, type ShipState } from "../src/ship.js";
import { startUiServer } from "../src/ui/server.js";

/**
 * `/v2/batch` end to end: `HttpTransport` against the reference receiver
 * (`agent-trace ui` with ingest), plus the receiver's validation units.
 */

const SECRET_IN_PROMPT = "sk-ant-api03-" + "q".repeat(40);
const FILE = Array.from({ length: 400 }, (_, i) => `export const value${i} = ${i * 7}; // line ${i}`).join("\n");

function scratch(): Config {
  const home = mkdtempSync(join(tmpdir(), "atf-v2-"));
  return { enabled: true, mode: "stop", fileDir: join(home, "traces"), home };
}

interface Receiver {
  cfg: Config;
  target: RemoteTarget;
  close(): Promise<void>;
}

async function receiver(): Promise<Receiver> {
  const cfg = scratch();
  const keys = KeyStore.at(cfg.home);
  const { record, secretKey } = keys.create({ name: "v2", orgName: "Rota Co", orgId: "org-1" });
  const server = await startUiServer({ fileDir: cfg.fileDir, port: 0, htmlPath: join(process.cwd(), "ui", "index.html"), pollMs: 50, ingest: { cfg, token: "t".repeat(32), keys } });
  return { cfg, target: { url: server.url, auth: { kind: "basic", publicKey: record.publicKey, secretKey } }, close: () => server.close() };
}

function stored(dir: string): Batch {
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((f) => f.endsWith(".atf"));
  } catch {
    return recordsToBatch([]);
  }
  return recordsToBatch(names.flatMap((f) => decodeFrames(readFileSync(join(dir, f))).records));
}

function storedText(dir: string): string {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".atf"))
    .map((f) => JSON.stringify(decodeFrames(readFileSync(join(dir, f))).records))
    .join("\n");
}

/** Key-order independent JSON. */
const canon = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));

/** What a reader ends up with: the last version of every span, every object, traces without identity. */
function view(b: Batch): { traces: string[]; spans: string[]; objects: string[] } {
  const spans = new Map<string, string>();
  for (const s of b.spans) spans.set(`${s.traceId}|${s.spanId}|${s.phase}`, canon(s));
  return {
    traces: [...new Set(b.traces.map(({ identity: _i, ...t }) => canon(t)))].sort(),
    spans: [...spans.values()].sort(),
    objects: [...new Set(objectHashes(b))].sort(),
  };
}

/** A coding turn after `step` tool rounds: Read, then Edits of the same file. */
function codingTurn(step: number, closed = false): Turn {
  const t: Turn = {
    agent: "claude-code",
    sessionId: "sess-v2",
    turnNumber: 1,
    startMs: 1_000,
    endMs: 1_000 + step * 100 + 50,
    userPrompt: `refactor a.ts, my key is ${SECRET_IN_PROMPT}`,
    attachments: [],
    status: closed ? "completed" : "running",
    closed,
    generations: [],
    subagents: [],
    compactions: [],
    events: [],
    metadata: {},
  };
  for (let i = 0; i < step; i++) {
    const content = `${FILE}\n// edit ${i}`;
    t.generations.push({
      startMs: 1_000 + i * 100,
      endMs: 1_000 + i * 100 + 40,
      model: "m",
      input: [],
      output: { role: "assistant", content: [{ type: "text", text: `step ${i}` }] },
      thinking: [],
      toolCalls: [{ id: `tu${i}`, name: i === 0 ? "Read" : "Edit", startMs: 1_000 + i * 100 + 41, endMs: 1_000 + i * 100 + 60, input: { file_path: "a.ts" }, output: content, open: false, sources: [], subagents: [], extra: {} }],
      extra: {},
    });
  }
  return t;
}

interface Wire {
  fetchImpl: typeof fetch;
  posts: Array<{ url: string; encoding: string | null; bytes: number; status: number }>;
}

/** Real fetch, measured; `fault` may answer instead of the server. */
function wire(fault?: (url: string, encoding: string | null) => number | undefined): Wire {
  const posts: Wire["posts"] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const encoding = new Headers(init?.headers).get("content-encoding");
    const body = init?.body;
    const bytes = typeof body === "string" ? Buffer.byteLength(body) : body ? (body as Uint8Array).byteLength : 0;
    const forced = fault?.(url, encoding);
    const res = forced !== undefined ? new Response("fault", { status: forced }) : await fetch(input, init);
    posts.push({ url, encoding, bytes, status: res.status });
    return res;
  }) as typeof fetch;
  return { fetchImpl, posts };
}

const noSleep = async (): Promise<void> => undefined;

function transport(target: RemoteTarget, w: Wire, extra: { capabilities?: MemoryCapabilityStore; outbox?: Outbox; attempts?: number } = {}): HttpTransport {
  return new HttpTransport(target, { fetchImpl: w.fetchImpl, sleep: noSleep, replayEveryMs: 0, cooldownMs: 0, attempts: extra.attempts ?? 1, ...(extra.capabilities ? { capabilities: extra.capabilities } : {}), ...(extra.outbox ? { outbox: extra.outbox } : {}) });
}

describe("v2 protocol against the reference receiver", () => {
  it("ships deltas only, compressed, and stores exactly what /v1 stores (masked)", async () => {
    const v2 = await receiver();
    const v1 = await receiver();
    try {
      const w2 = wire();
      const w1 = wire();
      const t2 = transport(v2.target, w2);
      const v1Caps = new MemoryCapabilityStore();
      v1Caps.save({ v2: false, checkedAt: Date.now() });
      const t1 = transport(v1.target, w1, { capabilities: v1Caps });
      const ship: ShipState = emptyShipState();
      const steps = Array.from({ length: 12 }, (_, i) => i + 1);
      for (const s of steps) {
        const turn = codingTurn(s, s === steps.length);
        assert.equal((await t2.shipTurn("claude-code", "sess-v2", "turn-1", turn, ship)).outcome, "sent");
        assert.equal((await t1.shipTurn("claude-code", "sess-v2", "turn-1", turn, emptyShipState())).outcome, "sent");
      }
      assert.ok(w2.posts.every((p) => p.url.endsWith("/v2/batch") && p.status === 200));
      assert.ok(w1.posts.every((p) => p.url.endsWith("/v1/turns") && p.status === 200));
      assert.ok(w2.posts.some((p) => p.encoding === (HAS_ZSTD ? "zstd" : "gzip")));

      const bytes2 = w2.posts.reduce((n, p) => n + p.bytes, 0);
      const bytes1 = w1.posts.reduce((n, p) => n + p.bytes, 0);
      assert.ok(bytes2 * 5 < bytes1, `v2 wire ${bytes2} B should be far below v1 ${bytes1} B`);
      // Later steps only carry the new spans and the new edit's chunks.
      assert.ok(w2.posts.at(-1)!.bytes < w2.posts[0]!.bytes * 2, "a step costs its delta, not the whole turn");

      assert.deepEqual(view(stored(v2.cfg.fileDir)), view(stored(v1.cfg.fileDir)), "same spans, objects and traces either way");
      for (const r of [v2, v1]) assert.ok(!storedText(r.cfg.fileDir).includes("q".repeat(40)), "secrets are masked");
      assert.ok(stored(v2.cfg.fileDir).traces.every((t) => t.identity?.orgId === "org-1"), "identity is stamped from the key");
      assert.deepEqual(missingObjects(stored(v2.cfg.fileDir), new Set()), [], "every referenced object is stored");
    } finally {
      await v2.close();
      await v1.close();
    }
  });

  it("completes a delta whose objects the receiver lacks (409 missing → objects → 200)", async () => {
    const first = await receiver();
    const fresh = await receiver();
    try {
      const ship = emptyShipState();
      await transport(first.target, wire()).shipTurn("claude-code", "sess-v2", "turn-1", codingTurn(2), ship);
      // Same client state, a receiver that never saw those objects.
      const w = wire();
      assert.equal((await transport(fresh.target, w).shipTurn("claude-code", "sess-v2", "turn-1", codingTurn(3), ship)).outcome, "sent");
      assert.deepEqual(
        w.posts.map((p) => p.status),
        [409, 200],
      );
      assert.deepEqual(missingObjects(stored(fresh.cfg.fileDir), new Set()), []);
    } finally {
      await first.close();
      await fresh.close();
    }
  });

  it("commits nothing on 5xx, spools the turn and replays it whole once the receiver is back", async () => {
    const r = await receiver();
    try {
      let down = true;
      const w = wire(() => (down ? 503 : undefined));
      const outbox = new Outbox(join(r.cfg.home, "client-outbox"));
      const t = transport(r.target, w, { outbox });
      const ship = emptyShipState();
      assert.equal((await t.shipTurn("claude-code", "sess-v2", "turn-1", codingTurn(3), ship)).outcome, "spooled");
      assert.deepEqual(ship, emptyShipState(), "no ack, no commit");
      assert.equal(outbox.pending().length, 1);

      down = false;
      await t.replay();
      assert.equal(outbox.pending().length, 0);
      const got = stored(r.cfg.fileDir);
      assert.deepEqual(
        view(got).spans,
        view(fullBatch(projectTurn(codingTurn(3)))).spans,
        "the replayed batch is the full projection of the spooled snapshot",
      );
      assert.deepEqual(missingObjects(got, new Set()), []);
    } finally {
      await r.close();
    }
  });

  it("steps down from zstd to gzip on 415 and remembers it", { skip: !HAS_ZSTD }, async () => {
    const r = await receiver();
    try {
      const w = wire((_url, encoding) => (encoding === "zstd" ? 415 : undefined));
      const caps = new MemoryCapabilityStore();
      const t = transport(r.target, w, { capabilities: caps });
      await t.shipTurn("claude-code", "sess-v2", "turn-1", codingTurn(2), emptyShipState());
      assert.deepEqual(
        w.posts.map((p) => [p.encoding, p.status]),
        [
          ["zstd", 415],
          ["gzip", 200],
        ],
      );
      assert.equal(caps.load().zstd, false);
      await t.shipTurn("claude-code", "sess-v2", "turn-2", { ...codingTurn(2), turnNumber: 2 }, emptyShipState());
      assert.equal(w.posts.at(-1)!.encoding, "gzip", "no second zstd attempt");
    } finally {
      await r.close();
    }
  });

  it("rejects bombs (413), tampered blobs and foreign trace ids (400), unknown refs (409)", async () => {
    const r = await receiver();
    const auth = r.target.auth.kind === "basic" ? `Basic ${Buffer.from(`${r.target.auth.publicKey}:${r.target.auth.secretKey}`).toString("base64")}` : "";
    const post = (body: Buffer | string, encoding?: string): Promise<Response> =>
      fetch(`${r.target.url}/v2/batch`, { method: "POST", headers: { "Content-Type": NDJSON_TYPE, Authorization: auth, ...(encoding ? { "Content-Encoding": encoding } : {}) }, body });
    try {
      const bomb = Buffer.alloc(17 * 1024 * 1024, 0x20);
      assert.equal((await post(zlib.gzipSync(bomb), "gzip")).status, 413);
      if (HAS_ZSTD) assert.equal((await post((zlib as unknown as { zstdCompressSync(b: Buffer): Buffer }).zstdCompressSync(bomb), "zstd")).status, 413);
      assert.equal((await post("[]", "br")).status, 415);

      const full = fullBatch(projectTurn(codingTurn(2)));
      const records = parseNdjson(batchToNdjson(full));
      const tampered = records.map((rec) => (rec[0] === "b" ? [rec[0], rec[1], `${String(rec[2])}!`] : rec));
      const bad = await post(tampered.map((x) => JSON.stringify(x)).join("\n"));
      assert.equal(bad.status, 400);
      assert.match(((await bad.json()) as { error: string }).error, /does not match its hash/);

      const foreign = records.map((rec) => (rec[0] === "t" ? [rec[0], rec[1], rec[2], rec[3], 99, ...rec.slice(5)] : rec));
      assert.equal((await post(foreign.map((x) => JSON.stringify(x)).join("\n"))).status, 400);

      const spansOnly = records.filter((rec) => rec[0] === "t" || rec[0] === "s");
      const res = await post(spansOnly.map((x) => JSON.stringify(x)).join("\n"));
      assert.equal(res.status, 409);
      const expected = [...new Set(full.spans.flatMap((s) => [...spanRefs(s)]))].sort();
      assert.deepEqual(((await res.json()) as { missing: string[] }).missing, expected);
      assert.equal(stored(r.cfg.fileDir).spans.length, 0, "nothing of a rejected batch is written");
    } finally {
      await r.close();
    }
  });
});

describe("v1 ingest compression (Python SDK, older clients)", () => {
  it("accepts gzip / zstd / plain snapshots on /v1/turns and refuses a bomb", async () => {
    const r = await receiver();
    const auth = r.target.auth.kind === "basic" ? `Basic ${Buffer.from(`${r.target.auth.publicKey}:${r.target.auth.secretKey}`).toString("base64")}` : "";
    const post = (body: Buffer | string, encoding?: string): Promise<Response> =>
      fetch(`${r.target.url}/v1/turns`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: auth, ...(encoding ? { "Content-Encoding": encoding } : {}) }, body });
    const snapshot = (key: string): string => JSON.stringify({ agent: "py-agent", sessionId: "s-1", key, turn: { startMs: 1_000, endMs: 2_000, userPrompt: FILE, status: "completed", closed: true } });
    try {
      assert.equal((await post(zlib.gzipSync(snapshot("k-1")), "gzip")).status, 200);
      assert.equal((await post(snapshot("k-2"))).status, 200);
      if (HAS_ZSTD) assert.equal((await post((zlib as unknown as { zstdCompressSync(b: Buffer): Buffer }).zstdCompressSync(Buffer.from(snapshot("k-3"))), "zstd")).status, 200);
      assert.equal((await post(zlib.gzipSync(Buffer.alloc(17 * 1024 * 1024, 0x20)), "gzip")).status, 413);
      assert.equal(stored(r.cfg.fileDir).traces.length, HAS_ZSTD ? 3 : 2);
    } finally {
      await r.close();
    }
  });
});

describe("v2 receiver units", () => {
  const turnBatch = (): Batch => fullBatch(projectTurn(codingTurn(2)));

  it("validateBatch accepts a projection and rejects mixed sessions and undeclared traces", () => {
    const b = turnBatch();
    const records = parseNdjson(batchToNdjson(b));
    const ok = validateBatch(records);
    assert.equal(ok.agent, "claude-code");
    assert.equal(ok.sessionId, "sess-v2");

    const other = projectTurn({ ...codingTurn(1), sessionId: "other", turnNumber: 1 });
    const mixed = [...records, ...parseNdjson(batchToNdjson(fullBatch(other))).filter((r) => r[0] === "t")];
    assert.throws(() => validateBatch(mixed), (e: unknown) => e instanceof BodyError && e.status === 400 && /one session/.test(e.message));

    const orphan = records.filter((r) => r[0] !== "t");
    assert.throws(() => validateBatch(orphan), (e: unknown) => e instanceof BodyError && e.status === 400);
    assert.throws(() => validateBatch([["x", 1]]), (e: unknown) => e instanceof BodyError && /unknown record type/.test(e.message));
    assert.equal(traceIdFor("claude-code", "sess-v2", 1), b.traces[0]!.traceId);
  });

  it("missingObjects counts carried and known objects", () => {
    const b = turnBatch();
    assert.deepEqual(missingObjects(b, new Set()), []);
    const bare: Batch = { ...b, blobs: [], manifests: [], derivations: [] };
    const all = missingObjects(bare, new Set());
    assert.ok(all.length > 0);
    assert.deepEqual(missingObjects(bare, new Set(all)), []);
  });

  it("ObjectIndex builds from the file once, tracks appends and rebuilds after foreign writes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "atf-v2-index-"));
    const { FileSink } = await import("../src/sinks/file.js");
    const sink = FileSink.forSession(dir, "claude-code", "sess-v2");
    const index = new ObjectIndex(2);
    assert.equal(index.known(sink.path).size, 0, "no file yet");
    const b = turnBatch();
    await sink.write(b);
    const hashes = objectHashes(b);
    assert.deepEqual([...index.known(sink.path)].sort(), [...new Set(hashes)].sort());

    const more = fullBatch(projectTurn({ ...codingTurn(3), turnNumber: 2 }));
    await sink.write(more);
    index.afterWrite(sink.path, objectHashes(more));
    for (const h of objectHashes(more)) assert.ok(index.known(sink.path).has(h));

    appendFileSync(sink.path, Buffer.alloc(0));
    const before = index.known(sink.path).size;
    const third = fullBatch(projectTurn({ ...codingTurn(4), turnNumber: 3 }));
    await sink.write(third); // written without afterWrite: size changes → rebuild
    assert.ok(index.known(sink.path).size >= before);
    for (const h of objectHashes(third)) assert.ok(index.known(sink.path).has(h));
    assert.throws(() => new ObjectIndex(0), RangeError);
  });
});
