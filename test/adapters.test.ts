import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { parseClaudeTurns, readTranscript } from "../src/adapters/claude.js";
import { assembleCursorTurn, cleanPrompt, type StoredEvent } from "../src/adapters/cursor.js";
import { LevelCode } from "../src/format/atf.js";
import { toolLevel } from "../src/project.js";

import { claudeFixture, iso, T0 } from "./fixtures.js";

describe("claude adapter", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-trace-"));
  const path = claudeFixture(dir);

  it("splits turns, groups blocks per request and keeps delta input", () => {
    const { lines } = readTranscript(path);
    const turns = parseClaudeTurns(lines, { sessionId: "sess-1", firstTurnNumber: 1, transcriptPath: path });
    assert.equal(turns.length, 2);
    const [t1, t2] = turns as [(typeof turns)[0], (typeof turns)[0]];

    assert.equal(t1.userPrompt, "read a.ts and explain");
    assert.equal(t1.generations.length, 2, "three req_A lines are one generation");
    const [g1, g2] = t1.generations as [(typeof t1.generations)[0], (typeof t1.generations)[0]];
    assert.deepEqual(g1.input, [{ role: "user", content: "read a.ts and explain" }]);
    assert.deepEqual(g1.thinking, ["plan"]);
    assert.equal(g1.toolCalls.length, 2);
    assert.deepEqual(g1.usage, { input: 3, output: 40, cacheRead: 9000, cacheWrite: 100 }, "usage counted once, not 3x");
    assert.equal(g1.toolCalls[0]!.endMs - g1.toolCalls[0]!.startMs, 1000);
    assert.equal(g2.input.length, 2, "only the two tool results since the previous generation");
    assert.equal(t1.finalOutput, "It exports x.");
    assert.equal(t1.cwd, "C:/proj");
    assert.equal(t1.status, "completed");

    assert.equal(t1.subagents.length, 0, "attached subagents are not orphans");
    const sub = g1.toolCalls.find((c) => c.name === "Agent")!.subagents[0]!;
    assert.equal(sub.parentToolCallId, "tu2");
    assert.equal(sub.task, "explore the repo");
    assert.equal(sub.generations[0]!.model, "claude-haiku-5-5");

    assert.equal(t2.turnNumber, 2);
    assert.equal(t2.status, "interrupted");
    assert.equal(t2.subagents.length, 0);
  });

  it("resumes from the saved offset and ignores a trailing partial line", () => {
    const first = readTranscript(path);
    appendFileSync(path, JSON.stringify({ type: "user", timestamp: iso(30), message: { role: "user", content: "third" } }) + "\n{\"type\":\"assi");
    const next = readTranscript(path, first.nextOffset);
    assert.equal(next.lines.length, 1);
    const turns = parseClaudeTurns(next.lines, { sessionId: "sess-1", firstTurnNumber: 3, transcriptPath: path });
    assert.equal(turns[0]!.userPrompt, "third");
    assert.equal(turns[0]!.turnNumber, 3);
  });
});

describe("cursor adapter", () => {
  const base = { conversation_id: "c1", generation_id: "g1", model: "claude-5-sonnet", cursor_version: "3.0.0", workspace_roots: ["/repo"] };
  const ev = (t: number, event: string, payload: Record<string, unknown> = {}): StoredEvent => ({ ts: T0 + t, event, payload: { ...base, hook_event_name: event, ...payload } });

  it("cleans Cursor prompt wrappers", () => {
    assert.equal(cleanPrompt("<timestamp>x</timestamp>\n<user_query>\nhi\n</user_query>"), "hi");
    assert.equal(cleanPrompt("<timestamp>x</timestamp> plain"), "plain");
  });

  it("follows the plugin: one generation per response, tools in its window, failures and duplicate thoughts handled", () => {
    const events: StoredEvent[] = [
      ev(1000, "beforeSubmitPrompt", { prompt: "<user_query>list files</user_query>" }),
      ev(1500, "afterAgentThought", { text: "need ls", duration_ms: 300 }),
      ev(1501, "afterAgentThought", { text: "need ls", duration_ms: 300 }),
      ev(2500, "postToolUse", { tool_name: "Shell", tool_use_id: "t1", tool_input: { command: "ls" }, tool_output: '{"stdout":"a b"}', duration: 500 }),
      ev(2600, "postToolUse", { tool_name: "Read", tool_use_id: "t2", tool_input: { path: "a" }, tool_output: '"x"', duration: 550 }),
      ev(4000, "postToolUseFailure", { tool_name: "Grep", tool_use_id: "t3", error_message: "boom", failure_type: "error", duration: 100 }),
      ev(5000, "afterAgentResponse", { text: "a and b" }),
      ev(5100, "stop", { status: "completed", input_tokens: 1000, output_tokens: 50, cache_read_tokens: 800, cache_write_tokens: 0, loop_count: 3 }),
    ];
    const turn = assembleCursorTurn(events, { sessionId: "c1", turnNumber: 4, closedBy: "stop", now: T0 + 5100 })!;
    assert.equal(turn.userPrompt, "list files");
    assert.equal(turn.generations.length, 1, "no transcript: one generation per afterAgentResponse");
    const g = turn.generations[0]!;
    assert.deepEqual(g.toolCalls.map((c) => c.name), ["Shell", "Read", "Grep"]);
    assert.deepEqual(g.thinking, ["need ls"], "duplicate thought fired twice is kept once");
    assert.equal(toolLevel(g.toolCalls[2]!).level, LevelCode.ERROR);
    assert.equal(toolLevel(g.toolCalls[0]!).level, LevelCode.DEFAULT);
    assert.deepEqual(turn.usage, { input: 200, output: 50, cacheRead: 800, cacheWrite: 0 });
    assert.equal(turn.finalOutput, "a and b");
    assert.equal(turn.status, "completed");
    assert.equal(turn.cwd, "/repo");
    assert.equal(turn.metadata["stop.loop_count"] ?? turn.metadata.loop_count, 3);
  });

  it("marks a turn closed by a new prompt as interrupted", () => {
    const turn = assembleCursorTurn([ev(0, "beforeSubmitPrompt", { prompt: "hi" })], { sessionId: "c1", turnNumber: 1, closedBy: "beforeSubmitPrompt", now: T0 })!;
    assert.equal(turn.status, "interrupted");
    assert.equal(turn.userPrompt, "hi");
    assert.equal(turn.closed, true);
  });
});
