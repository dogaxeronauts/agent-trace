import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import type { Line } from "../src/adapters/claude.js";
import { Kind, LevelCode, decodeFrames, recordToTrace, traceToRecord, type Span, type TraceInfo } from "../src/format/atf.js";
import { claudeIdentityFrom } from "../src/identity.js";
import { FileSink } from "../src/sinks/file.js";
import { isolatedEnv } from "./fixtures.js";
import { TraceIndex } from "../src/ui/index.js";

const IDENTITY = { orgId: "org-uuid", orgName: "RotaEngine Company", accountId: "acct-uuid", accountName: "Test User" };
const EMAIL = "someone@example.invalid";
const CLAUDE_CONFIG = {
  oauthAccount: { accountUuid: "acct-uuid", emailAddress: EMAIL, organizationUuid: "org-uuid", organizationName: "RotaEngine Company", displayName: "Test User" },
};

describe("identity", () => {
  it("takes ids and names from Claude's oauthAccount, never the e-mail", () => {
    const id = claudeIdentityFrom(CLAUDE_CONFIG);
    assert.deepEqual(id, IDENTITY);
    assert.ok(!JSON.stringify(id).includes(EMAIL));
    assert.equal(claudeIdentityFrom({}), null, "API-key logins have no oauthAccount");
    assert.equal(claudeIdentityFrom(null), null);
  });

  it("round-trips on the trace record and still reads 7-element records", () => {
    const t: TraceInfo = { traceId: "t1", agent: "claude-code", sessionId: "s1", turn: 1, cwd: null, userId: null, identity: IDENTITY };
    assert.deepEqual(recordToTrace(JSON.parse(JSON.stringify(traceToRecord(t)))), t);
    assert.deepEqual(recordToTrace(["t", "t1", "claude-code", "s1", 1, null, null]), { ...t, identity: null });
    assert.equal(recordToTrace(["t", "t1", "claude-code", "s1", 1, null, null, "garbage"]).identity, null, "a malformed identity is dropped, not fatal");
  });
});

describe("ui session view", () => {
  const span = (traceId: string, over: Partial<Span> & Pick<Span, "spanId">): Span => ({
    ts: 1_000, endTs: 2_000, traceId, parentId: null, phase: "F", kind: Kind.agent, name: "Turn", model: null,
    level: LevelCode.DEFAULT, statusMsg: null, usage: null, in: [], out: [], attrs: {}, ...over,
  });

  it("merges every turn of a session into one detail, oldest turn first", async () => {
    const dir = mkdtempSync(join(tmpdir(), "atf-session-"));
    const sink = FileSink.forSession(dir, "claude-code", "s1");
    const trace = (traceId: string, turn: number, identity: TraceInfo["identity"]): TraceInfo => ({ traceId, agent: "claude-code", sessionId: "s1", turn, cwd: "/repo", userId: null, identity });
    await sink.write({
      traces: [trace("aa", 1, null)], blobs: [],
      spans: [span("aa", { spanId: "r", ts: 1_000, endTs: 2_000 }), span("aa", { spanId: "g", parentId: "r", kind: Kind.generation, usage: [1, 2, 3, 4] })],
    });
    await sink.write({
      traces: [trace("bb", 2, IDENTITY)], blobs: [],
      spans: [span("bb", { spanId: "r", ts: 5_000, endTs: 9_000 }), span("bb", { spanId: "g", parentId: "r", ts: 5_000, kind: Kind.generation, usage: [10, 0, 0, 0] })],
    });
    await FileSink.forSession(dir, "claude-code", "other").write({ traces: [{ ...trace("cc", 1, null), sessionId: "other" }], blobs: [], spans: [span("cc", { spanId: "r" })] });

    const index = new TraceIndex(dir);
    index.refresh();
    const s = index.session("claude-code", "s1")!;
    assert.deepEqual(s.traces.map((t) => t.turn), [1, 2]);
    assert.equal(s.spans.length, 4, "same span ids in different turns stay distinct");
    assert.equal(s.tokens, 20);
    assert.deepEqual([s.startTs, s.endTs], [1_000, 9_000]);
    assert.deepEqual(s.identity, IDENTITY, "the latest known identity wins");
    assert.equal(index.session("claude-code", "missing"), undefined);
    assert.equal(index.session("cursor", "s1"), undefined, "sessions are per agent");
  });
});

// ---------------------------------------------------------------- hook, end to end

const HOOK = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "hook.js");
const jsonl = (lines: Line[]): string => lines.map((l) => JSON.stringify(l) + "\n").join("");
const prompt: Line = { type: "user", timestamp: "2026-11-26T16:22:10.700Z", sessionId: "sess-e2e", cwd: "/repo", message: { role: "user", content: "merhaba" } };
const thinking: Line = { type: "assistant", timestamp: "2026-11-26T16:22:12.227Z", message: { id: "m1", role: "assistant", model: "claude-opus-5-5", stop_reason: "end_turn", content: [{ type: "thinking", thinking: "…" }] } };
const answer: Line = { type: "assistant", timestamp: "2026-11-26T16:22:13.238Z", message: { id: "m1", role: "assistant", model: "claude-opus-5-5", stop_reason: "end_turn", content: [{ type: "text", text: "Merhaba!" }], usage: { input_tokens: 3, output_tokens: 5 } } };

async function until(cond: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return cond();
}

describe("claude Stop hook", () => {
  it("closes a turn whose answer Claude Code flushes only after Stop, via the detached finalizer", async () => {
    const root = mkdtempSync(join(tmpdir(), "atf-hook-"));
    const home = join(root, "home");
    const traces = join(root, "traces");
    const claudeDir = join(root, "claude");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(join(claudeDir, ".claude.json"), JSON.stringify(CLAUDE_CONFIG));
    const transcript = join(root, "sess-e2e.jsonl");
    writeFileSync(transcript, jsonl([prompt, thinking])); // the answer line is still buffered in Claude Code

    const env = { ...isolatedEnv(home), AGENT_TRACE_HOME: home, AGENT_TRACE_FILE_DIR: traces, AGENT_TRACE_MODE: "stop", CLAUDE_CONFIG_DIR: claudeDir };
    const run = spawnSync(process.execPath, [HOOK, "claude-code"], {
      env,
      input: JSON.stringify({ hook_event_name: "Stop", session_id: "sess-e2e", transcript_path: transcript }),
      timeout: 10_000,
    });
    assert.equal(run.status, 0, "fail-open: the hook always exits 0");

    const logFile = join(home, "hook.log");
    const statePath = join(home, "sessions", "claude-code", "sess-e2e", "state.json");
    assert.match(readFileSync(logFile, "utf8"), /deferred=finalizer/);
    const atStop = JSON.parse(readFileSync(statePath, "utf8"));
    assert.equal(atStop.turnNumber, 0, "an incomplete turn is not closed at Stop");
    assert.equal(atStop.turnStartOffset, 0, "its lines stay in the open turn");

    appendFileSync(transcript, jsonl([answer])); // Claude Code flushes after the hook returned
    const closed = await until(() => existsSync(statePath) && JSON.parse(readFileSync(statePath, "utf8")).turnNumber === 1, 8_000);
    assert.ok(closed, `finalizer closed the turn; log:\n${readFileSync(logFile, "utf8")}`);
    assert.equal(JSON.parse(readFileSync(statePath, "utf8")).turnStartOffset, Buffer.byteLength(jsonl([prompt, thinking, answer])));

    const raw = readdirSync(traces).filter((n) => n.endsWith(".atf")).map((n) => readFileSync(join(traces, n)));
    const records = raw.flatMap((b) => decodeFrames(b).records);
    const generations = records.filter((r) => r[0] === "s" && r[7] === Kind.generation);
    assert.ok(generations.length > 0, "the LLM span with the answer is in the trace");
    const tr = records.filter((r) => r[0] === "t").map(recordToTrace);
    assert.deepEqual(tr[tr.length - 1]!.identity, IDENTITY);
    assert.ok(!Buffer.concat(raw).includes(EMAIL), "the e-mail never reaches a trace file");
  });
});
