import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { parseClaudeTurns, readTranscript, type Line } from "../src/adapters/claude.js";
import { assembleCursorTurn, type StoredEvent } from "../src/adapters/cursor.js";
import type { Config } from "../src/core/config.js";
import { spanIdFor, traceIdFor } from "../src/core/ids.js";
import { REDACTED } from "../src/core/mask.js";
import type { Turn } from "../src/core/model.js";
import { SessionStore } from "../src/core/store.js";
import { usageFromAnthropic, usageFromCursorTotals, UsageLedger } from "../src/core/usage.js";
import { shipTurns } from "../src/deliver.js";
import { batchToRecords, Codec, decodeFrames, encodeFrame, Kind, recordsToBatch, spanToRecord, type AtfRecord, type Batch, type Span } from "../src/format/atf.js";
import { projectTurn, type Projection } from "../src/project.js";
import { commitDiff, diffProjection, emptyShipState, type ShipState } from "../src/ship.js";
import { FileSink } from "../src/sinks/file.js";
import { cursorTurnsFromEventLog, splitCursorTurns } from "../src/sources.js";
import { renderBatch } from "../src/tree.js";

import { claudeFixture, claudeToolsLines, cursorEvents, FAKE_SECRET, T0, writeLines } from "./fixtures.js";
import { isolatedEnv } from "./fixtures.js";

const tmp = (): string => mkdtempSync(join(tmpdir(), "atf-test-"));

function cfgFor(home: string, overrides: Partial<Config> = {}): Config {
  return { enabled: true, mode: "stop", fileDir: join(home, "traces"), home, ...overrides };
}

/** Every parent id resolves, exactly one root, and it is the agent span. */
function assertTree(spans: readonly Span[]): void {
  const byTrace = new Map<string, Span[]>();
  for (const s of spans) byTrace.set(s.traceId, [...(byTrace.get(s.traceId) ?? []), s]);
  for (const [traceId, list] of byTrace) {
    const ids = new Set(list.map((s) => s.spanId));
    assert.equal(ids.size, list.length, `duplicate span ids in ${traceId}`);
    const roots = list.filter((s) => s.parentId === null);
    assert.equal(roots.length, 1, `exactly one root in ${traceId}`);
    assert.equal(roots[0]!.kind, Kind.agent);
    for (const s of list) if (s.parentId !== null) assert.ok(ids.has(s.parentId), `${s.name} has a missing parent`);
  }
}

const byName = (p: Projection, name: string): Span => p.spans.find((s) => s.name === name) ?? assert.fail(`no span named ${name}: ${p.spans.map((s) => s.name).join(", ")}`);

/** Simulates stream mode: ship the diff of every intermediate projection, return the merged batch. */
function streamMerge(projections: readonly Projection[]): Batch {
  const state: ShipState = emptyShipState();
  const records: AtfRecord[] = [];
  for (const p of projections) {
    const diff = diffProjection(p, state);
    records.push(...batchToRecords(diff.batch));
    commitDiff(state, diff);
  }
  return recordsToBatch(records);
}

function canonicalSpans(spans: readonly Span[]): string[] {
  return spans.map((s) => JSON.stringify(spanToRecord(s))).sort();
}

function referencedHashes(spans: readonly Span[]): Set<string> {
  return new Set(spans.flatMap((s) => [...s.in, ...s.out].map(([, h]) => h)));
}

// ---------------------------------------------------------------- primitives

describe("usage", () => {
  it("dedups repeated per-block usage lines by request id", () => {
    const ledger = new UsageLedger();
    const line = usageFromAnthropic({ input_tokens: 3, output_tokens: 100, cache_read_input_tokens: 5000, cache_creation_input_tokens: 200 })!;
    for (let i = 0; i < 4; i++) ledger.record("req_1", line);
    assert.equal(ledger.size, 1);
    assert.deepEqual(ledger.get("req_1"), { input: 3, output: 100, cacheRead: 5000, cacheWrite: 200 });
  });

  it("converts Cursor totals into exclusive buckets", () => {
    assert.deepEqual(usageFromCursorTotals({ input_tokens: 1000, output_tokens: 50, cache_read_tokens: 700, cache_write_tokens: 200 }), { input: 100, output: 50, cacheRead: 700, cacheWrite: 200 });
    assert.equal(usageFromCursorTotals({}), undefined);
  });
});

describe("ids", () => {
  it("are deterministic and correctly sized", () => {
    const t = traceIdFor("claude-code", "s1", 3);
    assert.equal(t, traceIdFor("claude-code", "s1", 3));
    assert.notEqual(t, traceIdFor("cursor", "s1", 3));
    assert.match(t, /^[0-9a-f]{32}$/);
    assert.match(spanIdFor(t, "root"), /^[0-9a-f]{16}$/);
  });
});

describe("ATF frames", () => {
  const dir = tmp();
  const proj = projectTurn(claudeTurns(claudeFixture(dir))[0]!);
  const batch: Batch = { traces: [proj.trace], spans: proj.spans, blobs: proj.blobs };

  it("round-trips a batch through every codec", () => {
    for (const codec of [Codec.none, Codec.gzip, Codec.zstd]) {
      const d = decodeFrames(encodeFrame(batchToRecords(batch), codec));
      assert.equal(d.frames, 1);
      assert.deepEqual(recordsToBatch(d.records), batch);
    }
  });

  it("skips a corrupt frame and reports a torn tail without losing the others", () => {
    const a = encodeFrame(batchToRecords(batch));
    const b = Buffer.from(a);
    b[b.length - 1] = b[b.length - 1]! ^ 0xff; // flip a payload byte → CRC mismatch
    const torn = a.subarray(0, 20);
    const d = decodeFrames(Buffer.concat([a, b, a, torn]));
    assert.equal(d.frames, 2);
    assert.equal(d.corruptFrames, 1);
    assert.equal(d.tornBytes, 20);
    assert.deepEqual(recordsToBatch(d.records), batch);
  });

  it("never lets a later S record replace an F record", () => {
    const f = proj.spans[0]!;
    const s: Span = { ...f, phase: "S", endTs: null };
    const merged = recordsToBatch(batchToRecords({ traces: [], blobs: [], spans: [f, s] }));
    assert.equal(merged.spans.length, 1);
    assert.equal(merged.spans[0]!.phase, "F");
  });

  it("file sink repairs a torn tail before appending", async () => {
    const path = join(tmp(), "x.atf");
    const sink = new FileSink(path);
    await sink.write(batch);
    appendFileSync(path, Buffer.from([1, 2, 3, 4, 5])); // crash mid-append
    await sink.write(batch);
    await sink.close();
    const d = decodeFrames(readFileSync(path));
    assert.equal(d.frames, 2);
    assert.equal(d.tornBytes, 0);
    assert.equal(d.corruptFrames, 0);
  });
});

// ---------------------------------------------------------------- projection

function claudeTurns(path: string, lastOpen = false): Turn[] {
  const { lines } = readTranscript(path);
  return parseClaudeTurns(lines, { sessionId: "sess-1", firstTurnNumber: 1, transcriptPath: path, lastOpen });
}

describe("projection: Claude", () => {
  const dir = tmp();
  const turns = claudeTurns(claudeFixture(dir));
  const projections = turns.map((t) => projectTurn(t));

  it("builds a complete tree with the subagent under its spawning tool", () => {
    for (const p of projections) assertTree(p.spans);
    const p = projections[0]!;
    const agentTool = byName(p, "Agent");
    const sub = p.spans.find((s) => s.kind === Kind.subagent) ?? assert.fail("no subagent span");
    assert.equal(sub.parentId, agentTool.spanId);
    assert.ok(p.spans.some((s) => s.parentId === sub.spanId && s.kind === Kind.generation), "subagent has its own generation");
    assert.equal(byName(p, "Read").kind, Kind.file_read);
  });

  it("puts usage on generations only, totals on the root", () => {
    const p = projections[0]!;
    for (const s of p.spans) if (s.usage) assert.equal(s.kind, Kind.generation);
    const root = p.spans.find((s) => s.parentId === null)!;
    assert.ok(Array.isArray(root.attrs.usage_total));
  });

  it("is deterministic", () => {
    assert.deepEqual(projectTurn(turns[0]!), projections[0]);
  });

  it("names MCP and skill calls like the Langfuse plugin and masks secrets", () => {
    const path = writeLines(join(dir, "tools.jsonl"), claudeToolsLines(true));
    const p = projectTurn(claudeTurns(path)[0]!);
    assertTree(p.spans);
    assert.equal(byName(p, "notion.search").kind, Kind.mcp);
    assert.equal(byName(p, "notion.search").attrs.server ?? "notion", "notion");
    assert.equal(byName(p, "skill:deploy-helper").kind, Kind.skill);
    assert.ok(p.spans.some((s) => s.kind === Kind.shell), "Bash → shell span");
    assert.ok(p.masked >= 1);
    const everything = JSON.stringify(p);
    assert.ok(!everything.includes(FAKE_SECRET), "secret must not survive projection");
    assert.ok(everything.includes(REDACTED));
  });

  it("marks an unanswered tool as open (phase S) while the turn runs", () => {
    const path = writeLines(join(dir, "open.jsonl"), claudeToolsLines(false));
    const p = projectTurn(claudeTurns(path, true)[0]!);
    assert.equal(byName(p, "Read").phase, "S");
    assert.equal(byName(p, "Read").endTs, null);
  });

  it("is lossless: every string leaf of the transcript is recoverable from spans + blobs", () => {
    const path = writeLines(join(dir, "lossless.jsonl"), claudeToolsLines(true));
    const p = projectTurn(claudeTurns(path)[0]!);
    const hay = p.blobs.map((b) => b.body).join("\n") + JSON.stringify(p.spans);
    const leaves: string[] = [];
    const walk = (v: unknown): void => {
      if (typeof v === "string") leaves.push(v);
      else if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === "object") Object.values(v).forEach(walk);
    };
    for (const line of claudeToolsLines(true)) walk({ message: (line as Line).message, toolUseResult: (line as Line).toolUseResult });
    const meaningful = leaves.filter((s) => s.length > 2 && !/^(user|assistant|text|tool_use|tool_result|m\d|r\d|a\d|claude-opus-5-5)$/.test(s));
    const missing = meaningful.filter((s) => {
      const masked = s.replaceAll(FAKE_SECRET, REDACTED);
      return !hay.includes(masked) && !hay.includes(JSON.stringify(masked).slice(1, -1));
    });
    assert.deepEqual(missing, []);
  });
});

describe("projection: Cursor", () => {
  const events = cursorEvents("conv-1") as StoredEvent[];
  const segments = splitCursorTurns(events);

  it("splits turns like the live hook (lifecycle-only segments dropped)", () => {
    assert.equal(segments.length, 2);
    assert.deepEqual(segments.map((s) => s.closedBy), ["stop", "stop"]);
  });

  it("maps shell, MCP and file edits to their kinds", () => {
    const turn = assembleCursorTurn(segments[0]!.events, { sessionId: "conv-1", turnNumber: 1, closedBy: "stop", now: T0 + 3600 })!;
    const p = projectTurn(turn);
    assertTree(p.spans);
    const kinds = new Set(p.spans.map((s) => s.kind));
    for (const k of [Kind.agent, Kind.generation, Kind.shell, Kind.mcp, Kind.file_edit]) assert.ok(kinds.has(k), `kind ${k} present: ${p.spans.map((s) => `${s.name}/${s.kind}`).join(", ")}`);
    assert.equal(byName(p, "linear.create_issue").kind, Kind.mcp);
  });
});

// ---------------------------------------------------------------- stream ≡ stop

describe("stream ≡ stop", () => {
  it("Claude: shipping every prefix converges on the stop projection", () => {
    const all = claudeToolsLines(true);
    const dir = tmp();
    const prefixes: Projection[] = [];
    for (let n = 1; n <= all.length; n++) {
      const turns = claudeTurns(writeLines(join(dir, `p${n}.jsonl`), all.slice(0, n)), n < all.length);
      if (turns[0]) prefixes.push(projectTurn({ ...turns[0], sessionId: "same" }));
    }
    const stop = prefixes[prefixes.length - 1]!;
    const merged = streamMerge(prefixes);
    assert.deepEqual(canonicalSpans(merged.spans.filter((s) => s.traceId === stop.trace.traceId && stop.spans.some((x) => x.spanId === s.spanId))), canonicalSpans(stop.spans));
    const stale = merged.spans.filter((s) => !stop.spans.some((x) => x.spanId === s.spanId));
    assert.deepEqual(stale.map((s) => s.name), [], "no span from an intermediate state survives");
    const have = new Set(merged.blobs.map((b) => b.hash));
    for (const h of referencedHashes(stop.spans)) assert.ok(have.has(h), `blob ${h} shipped`);
  });

  it("Cursor: shipping after every hook converges on the stop projection", () => {
    const seg = splitCursorTurns(cursorEvents("conv-2") as StoredEvent[])[0]!;
    const prefixes: Projection[] = [];
    for (let n = 1; n <= seg.events.length; n++) {
      const last = n === seg.events.length;
      const turn = assembleCursorTurn(seg.events.slice(0, n), { sessionId: "conv-2", turnNumber: 1, ...(last ? { closedBy: "stop" as const } : {}), now: seg.events[n - 1]!.ts });
      if (turn) prefixes.push(projectTurn(turn));
    }
    const stop = prefixes[prefixes.length - 1]!;
    const merged = streamMerge(prefixes);
    const stale = merged.spans.filter((s) => !stop.spans.some((x) => x.spanId === s.spanId));
    assert.deepEqual(stale.map((s) => s.name), []);
    assert.deepEqual(canonicalSpans(merged.spans), canonicalSpans(stop.spans));
  });
});

// ---------------------------------------------------------------- shipping

describe("shipping", () => {
  it("never re-sends an unchanged span or a known blob", () => {
    const dir = tmp();
    const [t1, t2] = claudeTurns(claudeFixture(dir));
    const state = emptyShipState();
    const d1 = diffProjection(projectTurn(t1!), state);
    commitDiff(state, d1);
    assert.equal(diffProjection(projectTurn(t1!), state).batch.spans.length, 0, "same turn twice → empty diff");
    const d2 = diffProjection(projectTurn(t2!), state);
    const firstHashes = new Set(d1.batch.blobs.map((b) => b.hash));
    assert.ok(d2.batch.blobs.every((b) => !firstHashes.has(b.hash)), "file body read in both turns is shipped once");
  });

  it("spools when the sink fails and flushes in order afterwards", async () => {
    const home = tmp();
    const path = writeLines(join(home, "s.jsonl"), claudeToolsLines(true));
    const store = new SessionStore(home, "claude-code", "s");
    const state = store.loadState();
    const blocked = join(home, "not-a-dir");
    writeFileSync(blocked, "a file where the trace directory should be");
    const down = cfgFor(home, { fileDir: join(blocked, "traces") });
    const r1 = await shipTurns(down, store, state, "claude-code", "s", claudeTurns(path));
    assert.equal(r1.spooled, 1);
    assert.equal(readdirSync(join(store.dir, "spool")).length, 1);

    const up = cfgFor(home);
    const r2 = await shipTurns(up, store, state, "claude-code", "s", []);
    assert.equal(r2.flushed, 1);
    assert.equal(readdirSync(join(store.dir, "spool")).length, 0);
    const file = join(up.fileDir, readdirSync(up.fileDir)[0]!);
    const batch = recordsToBatch(decodeFrames(readFileSync(file)).records);
    assertTree(batch.spans);
    assert.ok(batch.spans.length > 5);
  });
});

// ---------------------------------------------------------------- tree

describe("tree", () => {
  it("renders a connected tree with kinds and no orphans", () => {
    const p = projectTurn(claudeTurns(claudeFixture(tmp()))[0]!);
    const text = renderBatch({ traces: [p.trace], spans: p.spans, blobs: [] });
    assert.match(text, /\[agent\]/);
    assert.match(text, /└── /);
    assert.match(text, /\[subagent\]/);
    assert.doesNotMatch(text, /parent missing/);
  });
});

// ---------------------------------------------------------------- hook end-to-end

const HOOK = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src", "hook.js");

function runCursorHook(home: string, mode: "stop" | "stream", events: readonly { event: string; payload: Record<string, unknown> }[]): Batch {
  const env = { ...isolatedEnv(home), AGENT_TRACE_HOME: home, AGENT_TRACE_MODE: mode, AGENT_TRACE_FILE_DIR: join(home, "traces") };
  for (const e of events) {
    const outText = execFileSync(process.execPath, [HOOK, "cursor"], { input: JSON.stringify(e.payload), env, encoding: "utf8" });
    JSON.parse(outText); // Cursor always gets a JSON answer
  }
  const dir = join(home, "traces");
  const records = readdirSync(dir).flatMap((f) => decodeFrames(readFileSync(join(dir, f))).records);
  return recordsToBatch(records);
}

describe("hook end-to-end (Cursor)", () => {
  it("stream mode and stop mode write the same final spans", () => {
    const events = cursorEvents("conv-e2e");
    const stop = runCursorHook(tmp(), "stop", events);
    const stream = runCursorHook(tmp(), "stream", events);
    assert.equal(stop.traces.length, 2);
    assertTree(stop.spans);
    // Wall-clock fields differ between the two runs; compare structure.
    const shape = (b: Batch): string[] => b.spans.map((s) => `${s.traceId}/${s.spanId}/${s.parentId}/${s.kind}/${s.name}/${s.phase}/${s.level}`).sort();
    assert.deepEqual(shape(stream), shape(stop));
  });
});

// ---------------------------------------------------------------- real Cursor logs (local only)

const REAL_LOGS = join(homedir(), ".cursor", "langfuse", "conversations");

describe("real Cursor event logs", { skip: !existsSync(REAL_LOGS) && "no local Cursor event logs" }, () => {
  it("every logged tool call lands in a complete tree", () => {
    let checked = 0;
    for (const id of existsSync(REAL_LOGS) ? readdirSync(REAL_LOGS) : []) {
      const file = join(REAL_LOGS, id, "events.jsonl");
      if (!existsSync(file)) continue;
      const turns = cursorTurnsFromEventLog(file, id);
      const spans = turns.flatMap((t) => projectTurn(t).spans);
      assertTree(spans);
      const logged = new Set(
        readFileSync(file, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => { try { return JSON.parse(l) as StoredEvent; } catch { return undefined; } })
          .filter((e): e is StoredEvent => !!e && (e.event === "postToolUse" || e.event === "postToolUseFailure"))
          .map((e) => String(e.payload.tool_use_id ?? "")),
      );
      const shipped = new Set(spans.map((s) => String(s.attrs.tool_use_id ?? "")).filter(Boolean));
      for (const tid of logged) if (tid) assert.ok(shipped.has(tid), `${id}: tool ${tid} missing from the trace`);
      checked++;
    }
    assert.ok(checked > 0);
  });
});

