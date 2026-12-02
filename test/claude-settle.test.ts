import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { readTranscript, readTranscriptSettled, turnComplete, type Line } from "../src/adapters/claude.js";

const prompt: Line = { type: "user", timestamp: "2026-11-26T16:22:10.700Z", message: { role: "user", content: "merhaba" } };
const thinking: Line = { type: "assistant", timestamp: "2026-11-26T16:22:12.227Z", message: { id: "m1", role: "assistant", stop_reason: "end_turn", content: [{ type: "thinking", thinking: "…" }] } };
const text: Line = { type: "assistant", timestamp: "2026-11-26T16:22:13.238Z", message: { id: "m1", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Merhaba!" }] } };
const toolUse: Line = { type: "assistant", message: { id: "m0", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] } };
const toolResult: Line = { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } };
const interrupt: Line = { type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } };

const jsonl = (lines: Line[]): string => lines.map((l) => JSON.stringify(l) + "\n").join("");

describe("claude transcript settling", () => {
  it("knows when a turn has its final answer", () => {
    assert.equal(turnComplete([]), true, "no prompt, nothing to wait for");
    assert.equal(turnComplete([prompt]), false);
    assert.equal(turnComplete([prompt, thinking]), false, "end_turn on a thinking line is not the answer yet");
    assert.equal(turnComplete([prompt, thinking, text]), true);
    assert.equal(turnComplete([prompt, toolUse, toolResult]), false, "a tool result means another LLM call follows");
    assert.equal(turnComplete([prompt, toolUse, interrupt]), true, "an interrupt ends the turn");
    assert.equal(turnComplete([prompt, thinking, text, prompt]), false, "only the latest prompt counts");
  });

  it("waits at Stop for assistant lines Claude Code flushes late", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "atf-settle-")), "t.jsonl");
    writeFileSync(path, jsonl([prompt, thinking]));
    const late = setTimeout(() => appendFileSync(path, jsonl([text])), 300);
    try {
      const slice = await readTranscriptSettled(path, 0, { budgetMs: 2_000, intervalMs: 50 });
      assert.equal(slice.lines.length, 3, "the late answer line is part of the turn");
      assert.equal(slice.nextOffset, Buffer.byteLength(jsonl([prompt, thinking, text])), "the next turn starts after it");
    } finally {
      clearTimeout(late);
    }
  });

  it("gives up after the budget and returns what is there", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "atf-settle-")), "t.jsonl");
    writeFileSync(path, jsonl([prompt]));
    const t0 = Date.now();
    const slice = await readTranscriptSettled(path, 0, { budgetMs: 200, intervalMs: 50 });
    assert.equal(slice.lines.length, 1);
    assert.ok(Date.now() - t0 < 1_000, "bounded wait");
  });

  it("treats a transcript that does not exist yet as empty", () => {
    assert.deepEqual(readTranscript(join(tmpdir(), "atf-missing-transcript.jsonl"), 42), { lines: [], nextOffset: 42 });
  });
});
