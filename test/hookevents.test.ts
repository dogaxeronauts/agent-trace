import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { assembleHookTurn, hasTurnContent, isHookEventAgent, normalize, type HookEventAgent, type RawHookEvent } from "../src/adapters/hookevents.js";
import { Kind, decodeFrames } from "../src/format/atf.js";
import { isolatedEnv } from "./fixtures.js";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const ev = (ts: number, event: string, payload: Record<string, unknown>): RawHookEvent => ({ ts, event, payload });
const input = { sessionId: "s1", turnNumber: 1, now: 10_000 };

// ---------------------------------------------------------------- fixtures shaped like each agent's documented payloads

const CODEX: RawHookEvent[] = [
  ev(1_000, "SessionStart", { session_id: "s1", cwd: "/repo", source: "startup" }),
  ev(1_100, "UserPromptSubmit", { session_id: "s1", cwd: "/repo", prompt: "list files", model: "gpt-5.5-codex", turn_id: "t1" }),
  ev(1_200, "PreModelRequest", { session_id: "s1", turn_id: "t1" }),
  ev(1_900, "PostModelRequest", { session_id: "s1", turn_id: "t1", status: "completed", token_usage: { input_tokens: 120, cached_input_tokens: 20, output_tokens: 30 } }),
  ev(2_000, "PreToolUse", { session_id: "s1", tool_name: "shell", tool_use_id: "c1", tool_input: { command: ["ls"] } }),
  ev(2_300, "PostToolUse", { session_id: "s1", tool_name: "shell", tool_use_id: "c1", tool_input: { command: ["ls"] }, tool_response: "a.txt\nb.txt" }),
  ev(2_400, "PreModelRequest", { session_id: "s1", turn_id: "t1" }),
  ev(2_900, "PostModelRequest", { session_id: "s1", turn_id: "t1", status: "completed", token_usage: { input_tokens: 200, cached_input_tokens: 150, output_tokens: 12 } }),
  ev(3_000, "Stop", { session_id: "s1", last_assistant_message: "Two files: a.txt, b.txt", stop_hook_active: false }),
];

const GEMINI: RawHookEvent[] = [
  ev(1_000, "BeforeAgent", { session_id: "g1", cwd: "/repo", prompt: "what is 2+2" }),
  ev(1_100, "BeforeModel", { session_id: "g1", llm_request: { model: "gemini-3-pro", contents: [{ role: "user", parts: [{ text: "what is 2+2" }] }] } }),
  ev(1_300, "AfterModel", {
    session_id: "g1",
    llm_response: { candidates: [{ content: { parts: [{ text: "thinking…", thought: true }, { text: "It is " }] } }] },
  }),
  ev(1_400, "AfterModel", {
    session_id: "g1",
    llm_response: { candidates: [{ content: { parts: [{ text: "4." }] } }], usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 4, thoughtsTokenCount: 6, cachedContentTokenCount: 10 } },
  }),
  ev(1_500, "AfterAgent", { session_id: "g1", prompt: "what is 2+2", prompt_response: "It is 4." }),
];

const COPILOT: RawHookEvent[] = [
  ev(1_000, "userPromptSubmitted", { sessionId: "c1", cwd: "/repo", prompt: "read the readme" }),
  ev(1_100, "preToolUse", { sessionId: "c1", toolName: "view", toolArgs: '{"path":"README.md"}' }),
  ev(1_200, "postToolUse", { sessionId: "c1", toolName: "view", toolArgs: '{"path":"README.md"}', toolResult: { resultType: "success", textResultForLlm: "# Title" } }),
  ev(1_300, "preToolUse", { sessionId: "c1", toolName: "bash", toolArgs: '{"command":"false"}' }),
  ev(1_400, "postToolUseFailure", { sessionId: "c1", toolName: "bash", toolArgs: '{"command":"false"}', toolResult: { resultType: "failure", textResultForLlm: "exit 1" } }),
  ev(1_500, "agentStop", { sessionId: "c1", stopReason: "end_turn", transcriptPath: "/tmp/c1.jsonl" }),
];

const DEVIN: RawHookEvent[] = [
  ev(1_000, "UserPromptSubmit", { session_id: "d1", prompt_id: "p1", cwd: "/repo", prompt: "fix the bug" }),
  ev(1_100, "PreToolUse", { session_id: "d1", prompt_id: "p1", tool_name: "edit", tool_input: { file: "a.ts" } }),
  ev(1_200, "PostToolUse", { session_id: "d1", prompt_id: "p1", tool_name: "edit", tool_input: { file: "a.ts" }, tool_response: { success: false, output: "", error: "file is read-only" } }),
  ev(1_300, "Stop", { session_id: "d1", prompt_id: "p1" }),
];

/** What plugins/opencode and plugins/cline send: claude-like events with the model text and usage in PostModelRequest. */
const PLUGIN: RawHookEvent[] = [
  ev(1_000, "UserPromptSubmit", { session_id: "o1", cwd: "/repo", prompt: "rename foo", model: "claude-sonnet-5-5" }),
  ev(1_100, "PreModelRequest", { session_id: "o1" }),
  ev(1_500, "PostModelRequest", { session_id: "o1", response_text: "Renaming.", token_usage: { input_tokens: 300, cached_input_tokens: 200, cache_creation_input_tokens: 40, output_tokens: 9 } }),
  ev(1_600, "PreToolUse", { session_id: "o1", tool_name: "edit", tool_use_id: "e1", tool_input: { file: "a.ts" } }),
  ev(1_700, "PostToolUse", { session_id: "o1", tool_name: "edit", tool_use_id: "e1", tool_input: { file: "a.ts" }, error: "no such file" }),
  ev(1_800, "Stop", { session_id: "o1", last_assistant_message: "Could not rename." }),
];

const turnOf = (agent: HookEventAgent, events: RawHookEvent[], closedBy = "Stop") => {
  const t = assembleHookTurn(agent, events, { ...input, closedBy });
  assert.ok(t, `${agent} produced a turn`);
  return t;
};

describe("hookevents: agent names and normalization", () => {
  it("knows exactly the hook-event agents", () => {
    for (const a of ["codex", "gemini", "copilot", "devin", "opencode", "cline"]) assert.ok(isHookEventAgent(a), a);
    for (const a of ["claude-code", "cursor", "windsurf", undefined, ""]) assert.equal(isHookEventAgent(a), false, String(a));
  });

  it("maps each dialect's events onto the same kinds", () => {
    assert.equal(normalize("codex", CODEX[1]!), "prompt");
    assert.equal(normalize("codex", CODEX[8]!), "stop");
    assert.equal(normalize("gemini", GEMINI[0]!), "prompt");
    assert.equal(normalize("gemini", GEMINI[4]!), "stop");
    assert.equal(normalize("copilot", COPILOT[0]!), "prompt");
    assert.equal(normalize("copilot", COPILOT[5]!), "stop");
    assert.equal(normalize("devin", ev(0, "SessionEnd", {})), "sessionEnd");
    assert.equal(normalize("codex", ev(0, "SomethingNew", {})), "event", "unknown events are kept, not dropped");
  });

  it("does not count session lifecycle events as turn content", () => {
    assert.equal(hasTurnContent([CODEX[0]!]), false);
    assert.equal(hasTurnContent([CODEX[0]!, CODEX[1]!]), true);
    assert.equal(assembleHookTurn("codex", [CODEX[0]!], input), undefined);
  });
});

describe("hookevents: turn assembly", () => {
  it("codex: one generation per model request, usage without the cached part, tool on the right generation", () => {
    const t = turnOf("codex", CODEX);
    assert.equal(t.agent, "codex");
    assert.equal(t.userPrompt, "list files");
    assert.equal(t.finalOutput, "Two files: a.txt, b.txt");
    assert.equal(t.status, "completed");
    assert.equal(t.closed, true);
    assert.equal(t.cwd, "/repo");
    assert.equal(t.generations.length, 2);
    assert.deepEqual(t.generations[0]!.usage, { input: 100, output: 30, cacheRead: 20, cacheWrite: 0 });
    assert.deepEqual(t.generations[1]!.usage, { input: 50, output: 12, cacheRead: 150, cacheWrite: 0 });
    assert.equal(t.generations[0]!.toolCalls.length, 1);
    const call = t.generations[0]!.toolCalls[0]!;
    assert.equal(call.name, "shell");
    assert.equal(call.id, "c1");
    assert.equal(call.open, false);
    assert.equal(call.output, "a.txt\nb.txt");
    assert.deepEqual([call.startMs, call.endMs], [2_000, 2_300]);
    assert.equal(t.generations[1]!.toolCalls.length, 0);
  });

  it("gemini: streamed AfterModel chunks merge into one generation, thoughts are not output text", () => {
    const t = turnOf("gemini", GEMINI, "AfterAgent");
    assert.equal(t.generations.length, 1);
    const g = t.generations[0]!;
    assert.equal(g.model, "gemini-3-pro");
    assert.equal(JSON.stringify(g.output.content).includes("thinking…"), false);
    assert.match(JSON.stringify(g.output.content), /It is 4\./);
    assert.deepEqual(g.usage, { input: 40, output: 10, cacheRead: 10, cacheWrite: 0 });
    assert.equal(t.finalOutput, "It is 4.");
  });

  it("copilot: parses toolArgs, flags failures, synthesizes the generation it never reports", () => {
    const t = turnOf("copilot", COPILOT, "agentStop");
    assert.equal(t.userPrompt, "read the readme");
    assert.equal(t.generations.length, 1);
    const [view, bash] = t.generations[0]!.toolCalls;
    assert.deepEqual(view!.input, { path: "README.md" });
    assert.equal(view!.failure, undefined);
    assert.equal(bash!.name, "bash");
    assert.ok(bash!.failure ?? bash!.errorText, "a failed tool result is marked as an error");
  });

  it("devin: success=false is an error", () => {
    const t = turnOf("devin", DEVIN);
    const edit = t.generations[0]!.toolCalls[0]!;
    assert.ok(edit.failure ?? edit.errorText);
    assert.match(JSON.stringify(edit.failure ?? edit.errorText), /read-only/);
  });

  for (const agent of ["opencode", "cline"] as const) {
    it(`${agent}: model text, cache writes and tool errors from the plugin's events`, () => {
      const t = turnOf(agent, PLUGIN);
      assert.equal(t.agent, agent);
      assert.equal(t.userPrompt, "rename foo");
      assert.equal(t.finalOutput, "Could not rename.");
      assert.equal(t.generations.length, 1);
      const g = t.generations[0]!;
      assert.match(JSON.stringify(g.output.content), /Renaming\./);
      assert.deepEqual(g.usage, { input: 100, output: 9, cacheRead: 200, cacheWrite: 40 });
      const edit = g.toolCalls[0]!;
      assert.equal(edit.open, false);
      assert.match(JSON.stringify(edit.failure ?? edit.errorText), /no such file/);
    });
  }

  it("an unclosed turn is running, and its open tool call stays open", () => {
    const t = assembleHookTurn("codex", CODEX.slice(0, 5), input)!;
    assert.equal(t.closed, false);
    assert.equal(t.status, "running");
    assert.equal(t.generations[0]!.toolCalls[0]!.open, true);
  });

  it("a turn closed while a tool runs marks that call incomplete", () => {
    const t = assembleHookTurn("codex", [...CODEX.slice(0, 5), CODEX[8]!], { ...input, closedBy: "Stop" })!;
    const call = t.generations.flatMap((g) => g.toolCalls)[0]!;
    assert.equal(call.open, false);
    assert.ok(call.failure, "incomplete call carries a failure");
  });
});

// ---------------------------------------------------------------- hook entry, end to end (scratch HOME)

const HOOK = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "hook.js");

function runHook(home: string, args: string[], payload: Record<string, unknown>, extraEnv: Record<string, string> = {}) {
  const env = { ...isolatedEnv(home), AGENT_TRACE_HOME: home, AGENT_TRACE_FILE_DIR: join(home, "traces"), AGENT_TRACE_MODE: "stop", ...extraEnv };
  return spawnSync(process.execPath, [HOOK, ...args], { env, input: JSON.stringify(payload), encoding: "utf8", timeout: 10_000 });
}

function scratch(): string {
  const r = mkdtempSync(join(tmpdir(), "atf-hookevents-"));
  roots.push(r);
  return r;
}

function generationSpans(home: string) {
  const dir = join(home, "traces");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => n.endsWith(".atf"))
    .flatMap((n) => decodeFrames(readFileSync(join(dir, n))).records)
    .filter((r) => r[0] === "s" && r[7] === Kind.generation);
}

describe("hook entry for command-hook agents", () => {
  it("answers each agent the way it expects on stdout, and always exits 0", () => {
    const home = scratch();
    const cases: Array<[string[], Record<string, unknown>, string]> = [
      [["gemini"], { hook_event_name: "BeforeTool", session_id: "x" }, "{}"],
      [["codex"], { hook_event_name: "Stop", session_id: "x" }, "{}"],
      [["codex"], { hook_event_name: "SubagentStop", session_id: "x" }, "{}"],
      [["codex"], { hook_event_name: "PreToolUse", session_id: "x" }, ""],
      [["copilot", "preToolUse"], { sessionId: "x", toolName: "view" }, ""],
      [["devin"], { hook_event_name: "PreToolUse", session_id: "x", prompt_id: "p" }, ""],
    ];
    for (const [args, payload, expected] of cases) {
      const run = runHook(home, args, payload);
      assert.equal(run.status, 0, args.join(" "));
      assert.equal(run.stdout, expected, args.join(" "));
    }
    assert.equal(runHook(home, ["gemini"], {}).status, 0, "fail-open on an empty payload");
  });

  it("copilot: the event name comes from argv and a full turn lands in the local .atf", () => {
    const home = scratch();
    for (const e of COPILOT) assert.equal(runHook(home, ["copilot", e.event], e.payload).status, 0);
    const state = JSON.parse(readFileSync(join(home, "sessions", "copilot", "c1", "state.json"), "utf8"));
    assert.equal(state.turnNumber, 1, "agentStop closed the turn");
    assert.equal(generationSpans(home).length, 1);
  });

  it("codex: a new prompt ships a turn that never saw its Stop", () => {
    const home = scratch();
    for (const e of CODEX.slice(0, 6)) runHook(home, ["codex"], { hook_event_name: e.event, ...e.payload });
    runHook(home, ["codex"], { hook_event_name: "UserPromptSubmit", session_id: "s1", prompt: "next" });
    const state = JSON.parse(readFileSync(join(home, "sessions", "codex", "s1", "state.json"), "utf8"));
    assert.equal(state.turnNumber, 1);
    assert.ok(generationSpans(home).length >= 1);
  });

  it("devin: its run of Claude Code's hooks is skipped, its own hooks are traced", () => {
    const home = scratch();
    // Devin executing the claude-code hook: payload carries prompt_id.
    runHook(home, ["claude-code"], { hook_event_name: "Stop", session_id: "d1", prompt_id: "p1" });
    // Same via the process env only.
    runHook(home, ["claude-code"], { hook_event_name: "Stop", session_id: "d2" }, { DEVIN_PROJECT_DIR: "/repo" });
    assert.equal(existsSync(join(home, "sessions", "claude-code")), false, "nothing recorded as Claude");
    for (const e of DEVIN) runHook(home, ["devin"], { hook_event_name: e.event, ...e.payload });
    const state = JSON.parse(readFileSync(join(home, "sessions", "devin", "d1", "state.json"), "utf8"));
    assert.equal(state.turnNumber, 1);
  });

  it("claude-code: a payload with prompt_id and transcript_path (Claude Code ≥ 2.1) is traced, not skipped as Devin", () => {
    const home = scratch();
    const transcript = join(home, "c1.jsonl");
    const lines = [
      { type: "user", timestamp: "2026-12-03T13:00:30.000Z", sessionId: "c1", cwd: "/repo", message: { role: "user", content: "merhaba" } },
      { type: "assistant", timestamp: "2026-12-03T13:00:31.000Z", message: { id: "m1", role: "assistant", model: "claude-opus-5-5", stop_reason: "end_turn", content: [{ type: "text", text: "Merhaba!" }], usage: { input_tokens: 3, output_tokens: 5 } } },
    ];
    writeFileSync(transcript, lines.map((l) => JSON.stringify(l) + "\n").join(""));
    runHook(home, ["claude-code"], { hook_event_name: "Stop", session_id: "c1", prompt_id: "p1", transcript_path: transcript, cwd: "/repo" });
    const state = JSON.parse(readFileSync(join(home, "sessions", "claude-code", "c1", "state.json"), "utf8"));
    assert.equal(state.turnNumber, 1);
    assert.ok(generationSpans(home).length >= 1, "the answer is in the trace");
  });
});
