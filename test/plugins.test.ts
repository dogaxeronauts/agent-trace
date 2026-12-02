import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Kind, decodeFrames } from "../src/format/atf.js";
import { isolatedEnv } from "./fixtures.js";

/**
 * The OpenCode and Cline npm plugins: their translators (callbacks → claude-like
 * hook payloads), the serial runner, and one run end to end through the real hook
 * into a scratch home. Never touches the real ~/.agent-trace.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const HOOK = join(HERE, "..", "src", "hook.js");

type Payload = Record<string, unknown>;
type Send = (payload: Payload) => unknown;

interface OpenCodeTracer {
  prompt(sessionId: string | undefined, parts: unknown): void;
  toolBefore(sessionId: string | undefined, tool: string | undefined, callId: string | undefined, args: unknown): void;
  toolAfter(sessionId: string | undefined, tool: string | undefined, callId: string | undefined, result: unknown, error?: unknown): void;
  event(event: unknown): void;
}
interface ClineTracer {
  beforeRun(c: unknown): void;
  beforeModel(c: unknown): void;
  afterModel(c: unknown): void;
  beforeTool(c: unknown): void;
  afterTool(c: unknown): void;
  afterRun(c: unknown): void;
}
interface Runner {
  send(payload: Payload): Promise<void>;
  flush(): Promise<void>;
}

const load = async <T>(rel: string): Promise<T> => (await import(pathToFileURL(join(ROOT, rel)).href)) as T;
const { createOpenCodeTracer } = await load<{ createOpenCodeTracer(d: { send: Send; directory?: string }): OpenCodeTracer }>("plugins/opencode/tracer.js");
const { createClineTracer } = await load<{ createClineTracer(d: { send: Send; cwd?: string; sessionId?: string }): ClineTracer }>("plugins/cline/tracer.js");
const { createRunner } = await load<{ createRunner(agent: string, o?: { hookPath?: string; env?: NodeJS.ProcessEnv }): Runner }>("plugins/_shared/runner.js");

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
function scratch(): string {
  const r = mkdtempSync(join(tmpdir(), "atf-plugins-"));
  roots.push(r);
  return r;
}

function recorder(): { sent: Payload[]; send: Send; events: () => string[] } {
  const sent: Payload[] = [];
  return { sent, send: (p) => sent.push(p), events: () => sent.map((p) => String(p.hook_event_name)) };
}

/** One OpenCode turn: prompt → assistant message with text → a tool → a failed tool → idle. */
function openCodeTurn(t: OpenCodeTracer): void {
  const S = "ses_1";
  t.prompt(S, [{ type: "text", text: "rename foo" }, { type: "text", text: " (hint)", synthetic: true }]);
  t.event({ type: "message.updated", properties: { info: { id: "m_user", sessionID: S, role: "user" } } });
  t.event({ type: "message.updated", properties: { info: { id: "m1", sessionID: S, role: "assistant", modelID: "claude-sonnet-5-5", time: { created: 1 } } } });
  t.event({ type: "message.part.updated", properties: { part: { id: "p1", messageID: "m1", sessionID: S, type: "text", text: "Renam" } } });
  t.event({ type: "message.part.updated", properties: { part: { id: "p1", messageID: "m1", sessionID: S, type: "text", text: "Renaming." } } });
  t.toolBefore(S, "edit", "call_1", { file: "a.ts" });
  t.toolAfter(S, "edit", "call_1", { title: "a.ts", output: "ok", metadata: {} });
  t.toolBefore(S, "read", "call_2", { file: "b.ts" });
  t.event({ type: "message.part.updated", properties: { part: { id: "p2", messageID: "m1", sessionID: S, type: "tool", tool: "read", callID: "call_2", state: { status: "error", input: { file: "b.ts" }, error: "no such file" } } } });
  t.event({
    type: "message.updated",
    properties: { info: { id: "m1", sessionID: S, role: "assistant", modelID: "claude-sonnet-5-5", time: { created: 1, completed: 2 }, tokens: { input: 100, output: 7, reasoning: 2, cache: { read: 200, write: 40 } } } },
  });
  // A repeated completion update must not ship the generation twice.
  t.event({ type: "message.updated", properties: { info: { id: "m1", sessionID: S, role: "assistant", time: { created: 1, completed: 2 } } } });
  t.event({ type: "session.idle", properties: { sessionID: S } });
}

describe("opencode plugin translator", () => {
  it("maps a turn to claude-like hook events, in order and once each", () => {
    const r = recorder();
    openCodeTurn(createOpenCodeTracer({ send: r.send, directory: "/repo" }));
    assert.deepEqual(r.events(), ["UserPromptSubmit", "PreModelRequest", "PreToolUse", "PostToolUse", "PreToolUse", "PostToolUse", "PostModelRequest", "Stop"]);
    for (const p of r.sent) {
      assert.equal(p.session_id, "ses_1");
      assert.equal(p.cwd, "/repo");
    }
    assert.equal(r.sent[0]!.prompt, "rename foo", "synthetic parts are not the user's prompt");
    assert.equal(r.sent[5]!.error, "no such file");
    const model = r.sent[6]!;
    assert.equal(model.response_text, "Renaming.");
    assert.equal(model.model, "claude-sonnet-5-5");
    assert.deepEqual(model.token_usage, { input_tokens: 300, cached_input_tokens: 200, cache_creation_input_tokens: 40, output_tokens: 9 });
    assert.equal(r.sent[7]!.last_assistant_message, "Renaming.");
  });

  it("idle without a prompt sends no Stop; a deleted session ends", () => {
    const r = recorder();
    const t = createOpenCodeTracer({ send: r.send });
    t.event({ type: "session.idle", properties: { sessionID: "s" } });
    t.event({ type: "session.compacted", properties: { sessionID: "s" } });
    t.event({ type: "session.deleted", properties: { info: { id: "s" } } });
    assert.deepEqual(r.events(), ["PreCompact", "SessionEnd"]);
  });

  it("a model error closes the generation with that error", () => {
    const r = recorder();
    const t = createOpenCodeTracer({ send: r.send });
    t.prompt("s", [{ type: "text", text: "hi" }]);
    t.event({ type: "message.updated", properties: { info: { id: "m", sessionID: "s", role: "assistant", error: { name: "APIError", data: { message: "overloaded" } } } } });
    const end = r.sent.find((p) => p.hook_event_name === "PostModelRequest");
    assert.equal(end?.error, "overloaded");
  });

  it("never throws into OpenCode: bad input and a throwing sender are ignored", () => {
    const t = createOpenCodeTracer({
      send: () => {
        throw new Error("boom");
      },
    });
    assert.doesNotThrow(() => {
      t.event(undefined);
      t.event({ type: "message.updated" });
      t.event({ type: "message.part.updated", properties: { part: null } });
      t.prompt(undefined, null);
      t.prompt("s", [{ type: "text", text: "x" }]);
      t.toolAfter("s", undefined, undefined, undefined);
    });
  });

  it("the package exports one default object with both plugin entry points and no named functions", async () => {
    const mod = await load<Record<string, unknown>>("plugins/opencode/index.js");
    assert.deepEqual(Object.keys(mod), ["default"], "OpenCode V1 would load every exported function as a plugin");
    const plugin = mod.default as { id: string; setup: unknown; server: unknown };
    assert.equal(plugin.id, "agent-trace");
    assert.equal(typeof plugin.setup, "function");
    assert.equal(typeof plugin.server, "function");
  });
});

/** One Cline run with a running-total snapshot usage. */
function clineRun(t: ClineTracer): void {
  const snap = (usage?: Record<string, number>) => ({ conversationId: "conv_1", agentId: "a1", messages: [{ role: "user", content: [{ type: "text", text: "fix the test" }] }], ...(usage ? { usage } : {}) });
  t.beforeRun({ snapshot: snap() });
  t.beforeModel({ request: { model: "claude-sonnet-5-5" }, snapshot: snap() });
  t.afterModel({ request: { model: "claude-sonnet-5-5" }, assistantMessage: { role: "assistant", content: [{ type: "text", text: "Running it." }] }, snapshot: snap({ inputTokens: 100, outputTokens: 5, cacheReadTokens: 200, cacheWriteTokens: 40 }) });
  t.beforeTool({ toolCall: { id: "t1", name: "bash" }, input: { command: "npm test" }, snapshot: snap() });
  t.afterTool({ toolCall: { id: "t1", name: "bash" }, input: { command: "npm test" }, result: { isError: true, content: [{ type: "text", text: "1 failing" }] }, snapshot: snap() });
  t.beforeModel({ request: { model: "claude-sonnet-5-5" }, snapshot: snap() });
  t.afterModel({ assistantMessage: { content: "Fixed." }, snapshot: snap({ inputTokens: 130, outputTokens: 9, cacheReadTokens: 450, cacheWriteTokens: 40 }) });
  t.afterRun({ result: { outputText: "Fixed.", usage: { inputTokens: 130, outputTokens: 9 } }, snapshot: snap() });
}

describe("cline plugin translator", () => {
  it("maps a run to claude-like hook events with per-call usage from the running total", () => {
    const r = recorder();
    clineRun(createClineTracer({ send: r.send, cwd: "/repo" }));
    assert.deepEqual(r.events(), ["UserPromptSubmit", "PreModelRequest", "PostModelRequest", "PreToolUse", "PostToolUse", "PreModelRequest", "PostModelRequest", "Stop"]);
    for (const p of r.sent) assert.equal(p.session_id, "conv_1");
    assert.equal(r.sent[0]!.prompt, "fix the test");
    assert.equal(r.sent[2]!.response_text, "Running it.");
    assert.deepEqual(r.sent[2]!.token_usage, { input_tokens: 300, cached_input_tokens: 200, cache_creation_input_tokens: 40, output_tokens: 5 });
    assert.deepEqual(r.sent[6]!.token_usage, { input_tokens: 280, cached_input_tokens: 250, cache_creation_input_tokens: 0, output_tokens: 4 });
    assert.equal(r.sent[4]!.tool_use_id, "t1");
    assert.equal(r.sent[4]!.error, "1 failing");
    assert.equal(r.sent[7]!.last_assistant_message, "Fixed.");
  });

  it("the plugin's session id wins over the snapshot's conversation id", () => {
    const r = recorder();
    createClineTracer({ send: r.send, sessionId: "sess_9" }).beforeRun({ snapshot: { conversationId: "conv" }, input: "hello" });
    assert.equal(r.sent[0]!.session_id, "sess_9");
    assert.equal(r.sent[0]!.prompt, "hello");
  });

  it("a usage total that went down (a new run) is not shipped as negative tokens", () => {
    const r = recorder();
    const t = createClineTracer({ send: r.send });
    t.afterModel({ snapshot: { conversationId: "c", usage: { inputTokens: 50, outputTokens: 5 } } });
    t.afterModel({ snapshot: { conversationId: "c", usage: { inputTokens: 10, outputTokens: 1 } } });
    assert.ok(r.sent[0]!.token_usage);
    assert.equal(r.sent[1]!.token_usage, undefined);
  });

  it("never throws into Cline", () => {
    const t = createClineTracer({
      send: () => {
        throw new Error("boom");
      },
    });
    assert.doesNotThrow(() => {
      for (const c of [undefined, null, {}, { snapshot: { conversationId: "c" } }]) {
        t.beforeRun(c);
        t.beforeModel(c);
        t.afterModel(c);
        t.beforeTool(c);
        t.afterTool(c);
        t.afterRun(c);
      }
    });
  });

  it("package.json declares the plugin the way `cline plugin install` expects", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "plugins", "cline", "package.json"), "utf8"));
    assert.deepEqual(pkg.cline.plugins, [{ paths: ["./index.js"], capabilities: ["hooks"] }]);
    assert.equal(pkg.publishConfig.access, "public");
  });
});

describe("plugin runner, end to end through the hook", () => {
  const generations = (home: string) => {
    const dir = join(home, "traces");
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((n) => n.endsWith(".atf"))
      .flatMap((n) => decodeFrames(readFileSync(join(dir, n))).records)
      .filter((r) => r[0] === "s" && r[7] === Kind.generation);
  };
  const envFor = (home: string): NodeJS.ProcessEnv => ({ ...isolatedEnv(home), AGENT_TRACE_HOME: home, AGENT_TRACE_FILE_DIR: join(home, "traces"), AGENT_TRACE_MODE: "stop" });

  for (const [agent, drive] of [
    ["opencode", (send: Send) => openCodeTurn(createOpenCodeTracer({ send, directory: ROOT }))],
    ["cline", (send: Send) => clineRun(createClineTracer({ send, cwd: ROOT }))],
  ] as const) {
    it(`${agent}: a whole turn lands in the local .atf of a scratch home`, async () => {
      const home = scratch();
      const runner = createRunner(agent, { hookPath: HOOK, env: envFor(home) });
      drive((p) => void runner.send(p));
      await runner.flush();
      const sessions = readdirSync(join(home, "sessions", agent));
      assert.equal(sessions.length, 1);
      const state = JSON.parse(readFileSync(join(home, "sessions", agent, sessions[0]!, "state.json"), "utf8"));
      assert.equal(state.turnNumber, 1, "Stop closed the turn");
      assert.equal(generations(home).length, agent === "cline" ? 2 : 1);
    });
  }

  it("a missing hook script is swallowed and the queue keeps going", async () => {
    const home = scratch();
    const runner = createRunner("cline", { hookPath: join(home, "nope.mjs"), env: envFor(home) });
    await runner.send({ hook_event_name: "Stop", session_id: "x" });
    await runner.send({ hook_event_name: "Stop", session_id: "y" });
    await runner.flush();
    assert.equal(existsSync(join(home, "sessions")), false);
  });
});
