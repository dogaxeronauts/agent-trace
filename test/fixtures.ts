import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const T0 = Date.parse("2026-11-26T10:00:00.000Z");
export const iso = (s: number): string => new Date(T0 + s * 1000).toISOString();
export const usage = { input_tokens: 3, output_tokens: 40, cache_read_input_tokens: 9000, cache_creation_input_tokens: 100 };

/** Synthetic Claude Code transcript in the real line format (one content block per assistant line). */
export function claudeFixture(dir: string): string {
  const path = join(dir, "sess-1.jsonl");
  const fileBody = "export const x = 1;\n".repeat(100);
  const lines = [
    { type: "file-history-snapshot", messageId: "m0" },
    { type: "user", timestamp: iso(0), cwd: "C:/proj", version: "9.9.9", message: { role: "user", content: "read a.ts and explain" } },
    { type: "assistant", timestamp: iso(2), requestId: "req_A", message: { id: "msg_A", model: "claude-opus-5-5", content: [{ type: "thinking", thinking: "plan" }], usage } },
    { type: "assistant", timestamp: iso(3), requestId: "req_A", message: { id: "msg_A", model: "claude-opus-5-5", content: [{ type: "tool_use", id: "tu1", name: "Read", input: { file_path: "a.ts" } }], usage } },
    { type: "assistant", timestamp: iso(3), requestId: "req_A", message: { id: "msg_A", model: "claude-opus-5-5", content: [{ type: "tool_use", id: "tu2", name: "Agent", input: { prompt: "explore" } }], usage } },
    { type: "user", timestamp: iso(4), toolUseResult: {}, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: fileBody }] } },
    { type: "user", timestamp: iso(9), toolUseResult: {}, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu2", content: "explored" }] } },
    { type: "assistant", timestamp: iso(11), requestId: "req_B", message: { id: "msg_B", model: "claude-opus-5-5", content: [{ type: "text", text: "It exports x." }], usage } },
    { type: "system", subtype: "turn_duration", timestamp: iso(11) },
    { type: "user", timestamp: iso(20), message: { role: "user", content: "now read it again" } },
    { type: "assistant", timestamp: iso(21), requestId: "req_C", message: { id: "msg_C", model: "claude-opus-5-5", content: [{ type: "tool_use", id: "tu3", name: "Read", input: { file_path: "a.ts" } }], usage } },
    { type: "user", timestamp: iso(22), toolUseResult: {}, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu3", content: fileBody, is_error: false }] } },
    { type: "user", timestamp: iso(23), message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } },
  ];
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const subDir = join(dir, "sess-1", "subagents");
  mkdirSync(subDir, { recursive: true });
  writeFileSync(join(subDir, "agent-x1.meta.json"), JSON.stringify({ agentType: "Explore", description: "look around", toolUseId: "tu2", finished: true }));
  writeFileSync(
    join(subDir, "agent-x1.jsonl"),
    [
      { type: "user", timestamp: iso(4), message: { role: "user", content: "explore the repo" } },
      { type: "assistant", timestamp: iso(8), requestId: "req_S", message: { id: "msg_S", model: "claude-haiku-5-5", content: [{ type: "text", text: "explored" }], usage } },
    ]
      .map((l) => JSON.stringify(l))
      .join("\n") + "\n",
  );
  return path;
}


export const FAKE_SECRET = "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345";

/** One Claude turn exercising MCP, Skill, Bash with a secret, and an unanswered (open) tool. */
export function claudeToolsLines(withAnswer: boolean): Record<string, unknown>[] {
  const lines: Record<string, unknown>[] = [
    { type: "user", timestamp: iso(0), cwd: "C:/proj", message: { role: "user", content: "search notion then deploy" } },
    { type: "assistant", timestamp: iso(1), requestId: "r1", message: { id: "m1", model: "claude-opus-5-5", content: [{ type: "tool_use", id: "a1", name: "mcp__notion__search", input: { query: "launch plan" } }], usage } },
    { type: "assistant", timestamp: iso(1), requestId: "r1", message: { id: "m1", model: "claude-opus-5-5", content: [{ type: "tool_use", id: "a2", name: "Skill", input: { skill: "deploy-helper" } }], usage } },
    { type: "user", timestamp: iso(2), toolUseResult: { results: 3 }, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "a1", content: [{ type: "text", text: "3 pages: Launch, Budget, Risks" }] }] } },
    { type: "user", timestamp: iso(3), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "a2", content: "skill loaded" }] } },
    { type: "assistant", timestamp: iso(4), requestId: "r2", message: { id: "m2", model: "claude-opus-5-5", content: [{ type: "tool_use", id: "a3", name: "Bash", input: { command: `curl -H "x-api-key: ${FAKE_SECRET}" https://example.invalid` } }], usage } },
    { type: "user", timestamp: iso(6), toolUseResult: { stdout: "deployed ok", stderr: "", interrupted: false }, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "a3", content: "deployed ok" }] } },
    { type: "assistant", timestamp: iso(7), requestId: "r3", message: { id: "m3", model: "claude-opus-5-5", content: [{ type: "tool_use", id: "a4", name: "Read", input: { file_path: "README.md" } }], usage } },
  ];
  if (withAnswer) {
    lines.push(
      { type: "user", timestamp: iso(8), toolUseResult: {}, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "a4", content: "# readme body" }] } },
      { type: "assistant", timestamp: iso(9), requestId: "r4", message: { id: "m4", model: "claude-opus-5-5", content: [{ type: "text", text: "Found the plan and deployed." }], usage } },
    );
  }
  return lines;
}

export function writeLines(path: string, lines: readonly Record<string, unknown>[]): string {
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return path;
}

export interface CursorEvent {
  ts: number;
  event: string;
  payload: Record<string, unknown>;
}

/** A Cursor hook sequence across two turns plus lifecycle noise, in the real payload shape. */
export function cursorEvents(conversationId: string): CursorEvent[] {
  const base = { conversation_id: conversationId, generation_id: "g1", model: "claude-5-sonnet", cursor_version: "3.0.0", workspace_roots: [] };
  const ev = (t: number, event: string, payload: Record<string, unknown> = {}): CursorEvent => ({ ts: T0 + t, event, payload: { ...base, hook_event_name: event, ...payload } });
  return [
    ev(0, "sessionStart", { composer_mode: "agent", is_background_agent: false }),
    ev(100, "beforeSubmitPrompt", { prompt: "<user_query>run tests and fix</user_query>" }),
    ev(200, "afterAgentThought", { text: "run the test suite", duration_ms: 90 }),
    ev(300, "preToolUse", { tool_name: "Shell", tool_use_id: "c1", tool_input: { command: "npm test" } }),
    ev(310, "beforeShellExecution", { command: "npm test", cwd: "/repo", sandbox: true }),
    ev(2300, "afterShellExecution", { command: "npm test", cwd: "/repo", sandbox: true, output: "1 failing", duration: 1990 }),
    ev(2310, "postToolUse", { tool_name: "Shell", tool_use_id: "c1", tool_input: { command: "npm test" }, tool_output: '{"stdout":"1 failing","exitCode":1}', duration: 2000 }),
    ev(2400, "preToolUse", { tool_name: "MCP:linear.create_issue", tool_use_id: "c2", tool_input: { title: "flaky test" } }),
    ev(2410, "beforeMCPExecution", { tool_name: "create_issue", mcp_server_name: "linear", tool_input: '{"title":"flaky test"}' }),
    ev(2900, "afterMCPExecution", { tool_name: "create_issue", mcp_server_name: "linear", tool_input: '{"title":"flaky test"}', result_json: '{"id":"LIN-7"}', duration: 480 }),
    ev(2910, "postToolUse", { tool_name: "MCP:linear.create_issue", tool_use_id: "c2", tool_input: { title: "flaky test" }, tool_output: '{"id":"LIN-7"}', duration: 500 }),
    ev(3000, "preToolUse", { tool_name: "StrReplace", tool_use_id: "c3", tool_input: { path: "/repo/a.ts", old_string: "x", new_string: "y" } }),
    ev(3100, "afterFileEdit", { file_path: "/repo/a.ts", edits: [{ old_string: "x", new_string: "y" }] }),
    ev(3110, "postToolUse", { tool_name: "StrReplace", tool_use_id: "c3", tool_input: { path: "/repo/a.ts", old_string: "x", new_string: "y" }, tool_output: '"ok"', duration: 110 }),
    ev(3500, "afterAgentResponse", { text: "Fixed a.ts and filed LIN-7." }),
    ev(3600, "stop", { status: "completed", input_tokens: 5000, output_tokens: 300, cache_read_tokens: 4000, cache_write_tokens: 0, loop_count: 4 }),
    ev(9000, "beforeSubmitPrompt", { prompt: "thanks", generation_id: "g2" }),
    ev(9500, "afterAgentResponse", { text: "You're welcome.", generation_id: "g2" }),
    ev(9600, "stop", { status: "completed", input_tokens: 100, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0, generation_id: "g2" }),
    ev(20000, "sessionEnd", { reason: "window_closed" }),
  ];
}

/**
 * The parent environment for a spawned hook, cut off from the developer's own
 * setup: HOME/USERPROFILE point at the scratch dir (no real ~/.rotaengine), and
 * no AGENT_TRACE_* / ROTAENGINE_* variable leaks in.
 */
export function isolatedEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(AGENT_TRACE_|ROTAENGINE_)/i.test(k)) env[k] = v;
  return { ...env, HOME: home, USERPROFILE: home };
}
