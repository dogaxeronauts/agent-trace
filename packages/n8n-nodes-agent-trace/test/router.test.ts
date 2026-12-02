import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import type { SubagentRun, ToolCall } from "../../../src/core/model.js";
import type { TurnDraft } from "../../../src/sdk/session.js";
import type { TraceTransport } from "../../../src/sdk/tracer.js";
import { attachRouter } from "../src/attach.js";
import { TracerPool } from "../src/pool.js";
import { ModelEventRouter, TraceRegistry, toolNameOf, type ExecutionInfo } from "../src/registry.js";
import { resolveMode, resolveSettings, settingsKey, type TraceSettings } from "../src/settings.js";

/**
 * Replays the LangChain callback events n8n 2.22's engine-driven AI Agent
 * produced in a recorded run: main agent -> Calculator + "Research Agent"
 * (AI Agent Tool) -> answer. Every agent node run gets its own router, as
 * every `supplyData` call does in n8n, and its closeFunction runs after it.
 */

interface Shipped {
  agent: string;
  sessionId: string;
  key: string;
  draft: TurnDraft;
}

class MemoryTransport implements TraceTransport {
  readonly shipped: Shipped[] = [];
  async ship(agent: string, sessionId: string, key: string, draft: TurnDraft): Promise<string> {
    this.shipped.push({ agent, sessionId, key, draft: structuredClone(draft) });
    return "ok";
  }
  last(key?: string): Shipped {
    const all = key ? this.shipped.filter((s) => s.key === key) : this.shipped;
    const s = all[all.length - 1];
    assert.ok(s, "nothing shipped");
    return s;
  }
}

const SYSTEM = { type: "system", content: "You are a helpful assistant" };
const HUMAN = { type: "human", content: "What is 6*7? Also ask the research agent about cats." };
const SUB_HUMAN = { type: "human", content: "Tell me one fact about cats" };
const MODEL = { lc: 1, type: "constructor", id: ["langchain", "chat_models", "openai", "ChatOpenAI"] };
const PARAMS = { invocation_params: { model: "gpt-4o-mini" } };
const META = { ls_provider: "openai", ls_model_name: "gpt-4o-mini" };

const CALLS = [
  { id: "call_calc", name: "Calculator", args: { input: "6*7" }, type: "tool_call" },
  { id: "call_research", name: "Research_Agent", args: { query: "Tell me one fact about cats" }, type: "tool_call" },
];

const reply = (content: string, toolCalls: unknown[] = []): unknown => ({
  generations: [
    [
      {
        text: content,
        message: {
          type: "ai",
          id: `chatcmpl-${Math.random().toString(36).slice(2)}`,
          content,
          tool_calls: toolCalls,
          response_metadata: { model_name: "gpt-4o-mini-2024", finish_reason: toolCalls.length ? "tool_calls" : "stop" },
          usage_metadata: { input_tokens: 20, output_tokens: 7, total_tokens: 27 },
        },
      },
    ],
  ],
  llmOutput: {},
});

let runSeq = 0;
const runId = (): string => `00000000-0000-4000-8000-${String(++runSeq).padStart(12, "0")}`;

interface ModelHandler {
  name: string;
  handleChatModelStart?(llm: unknown, messages: unknown[][], runId: string, parentRunId?: string, extra?: Record<string, unknown>, tags?: string[], meta?: Record<string, unknown>): void;
  handleLLMEnd?(output: unknown, runId: string): void;
}

/** Behaves like n8n's N8nLlmTracing: rewrites `generations` in place, dropping the message. */
const n8nLlmTracing = (): ModelHandler => ({
  name: "N8nLlmTracing",
  handleLLMEnd(output: unknown): void {
    const o = output as { generations: Array<Array<{ text?: unknown; generationInfo?: unknown }>> };
    o.generations = o.generations.map((row) => row.map((g) => ({ text: g.text, generationInfo: g.generationInfo })));
  },
});

/** Dispatches like LangChain's CallbackManager: every handler, in list order. */
async function agentRun(reg: TraceRegistry, info: ExecutionInfo, agentNode: string, messages: unknown[], output: unknown): Promise<void> {
  const model: { callbacks: ModelHandler[] } = { callbacks: [n8nLlmTracing()] };
  const router = reg.router(info, agentNode);
  assert.equal(attachRouter(model, router), true);
  const id = runId();
  const parent = runId();
  for (const h of model.callbacks) h.handleChatModelStart?.(MODEL, [messages], id, parent, PARAMS, [], META);
  for (const h of model.callbacks) h.handleLLMEnd?.(output, id);
  await router.close();
}

/** The recorded run: 3 agent node runs (main, sub-agent tool, main again). */
async function replay(mode: "stream" | "stop"): Promise<{ transport: MemoryTransport; reg: TraceRegistry }> {
  const transport = new MemoryTransport();
  const reg = new TraceRegistry(new TracerPool(() => transport), { idleMs: 60_000, flushMs: 2_000, log: () => undefined });
  const settings: TraceSettings = { mode, identity: { orgId: "org-1", orgName: "Acme", accountId: null, accountName: "ops" } };
  const info: ExecutionInfo = { executionId: `exec-${mode}`, sessionId: `chat-${mode}`, settings, workflowId: "wf1", workflowName: "Trace demo" };

  await agentRun(reg, info, "AI Agent", [SYSTEM, HUMAN], reply("", CALLS));
  // The engine runs Calculator (no model call), then the AI Agent Tool node:
  await agentRun(reg, info, "Research Agent", [SYSTEM, SUB_HUMAN], reply("Cats sleep 12-16 hours a day."));
  await agentRun(
    reg,
    info,
    "AI Agent",
    [
      SYSTEM,
      HUMAN,
      { type: "ai", content: "", tool_calls: CALLS },
      { type: "tool", content: "42", tool_call_id: "call_calc", name: "Calculator" },
      { type: "tool", content: "Cats sleep 12-16 hours a day.", tool_call_id: "call_research", name: "Research_Agent" },
    ],
    reply("6*7 is 42, and cats sleep 12-16 hours a day."),
  );
  return { transport, reg };
}

/** Structure only: names, nesting, outputs, status. No ids or timestamps. */
function shape(d: TurnDraft): unknown {
  const tool = (t: ToolCall): unknown => ({ name: t.name, id: t.id, input: t.input, output: t.output, open: t.open, subagents: t.subagents.map(sub) });
  const sub = (s: SubagentRun): unknown => ({ name: s.name, type: s.type, status: s.status, output: s.output, generations: s.generations.map(gen) });
  const gen = (g: TurnDraft["generations"][number]): unknown => ({ model: g.model, input: g.input, output: g.output, usage: g.usage, tools: g.toolCalls.map(tool) });
  return { prompt: d.userPrompt, status: d.status, finalOutput: d.finalOutput, identity: d.identity, generations: d.generations.map(gen), subagents: d.subagents.map(sub) };
}

describe("n8n agent-trace router", () => {
  let home: string;
  before(() => {
    home = mkdtempSync(join(tmpdir(), "atf-n8n-"));
    process.env.AGENT_TRACE_HOME = home;
  });
  after(() => rmSync(home, { recursive: true, force: true }));

  it("rebuilds turn -> generations -> tools -> sub-agent from engine-driven model calls", async () => {
    const { transport, reg } = await replay("stop");
    assert.equal(transport.shipped.length, 1, "stop mode ships once, at turn end");
    const { agent, sessionId, draft } = transport.last();
    assert.equal(agent, "n8n");
    assert.equal(sessionId, "chat-stop");
    assert.equal(draft.status, "completed");
    assert.equal(draft.closed, true);
    assert.equal(draft.userPrompt, HUMAN.content);
    assert.equal(draft.finalOutput, "6*7 is 42, and cats sleep 12-16 hours a day.");
    assert.deepEqual(draft.identity, { orgId: "org-1", orgName: "Acme", accountId: null, accountName: "ops" });
    assert.equal(draft.metadata.execution_id, "exec-stop");
    assert.equal(draft.metadata.workflow, "Trace demo");
    assert.equal(draft.metadata.agent_node, "AI Agent");

    assert.equal(draft.generations.length, 2, "two model calls of the main agent");
    const [g1, g2] = draft.generations;
    assert.ok(g1 && g2);
    assert.equal(g1.model, "gpt-4o-mini-2024");
    assert.deepEqual(g1.usage, { input: 20, output: 7, cacheRead: 0, cacheWrite: 0 });
    assert.deepEqual(
      g1.toolCalls.map((t) => [t.name, t.id, t.output, t.open]),
      [
        ["Calculator", "call_calc", "42", false],
        ["Research_Agent", "call_research", "Cats sleep 12-16 hours a day.", false],
      ],
    );
    assert.deepEqual(g1.toolCalls[0]?.input, { input: "6*7" });

    const research = g1.toolCalls[1];
    assert.ok(research);
    assert.equal(research.subagents.length, 1, "sub-agent nests under its tool");
    const sub = research.subagents[0];
    assert.ok(sub);
    assert.equal(sub.name, "Research Agent");
    assert.equal(sub.type, "agent-as-tool");
    assert.equal(sub.generations.length, 1);
    assert.equal(sub.output, "Cats sleep 12-16 hours a day.");
    assert.equal(draft.subagents.length, 0, "no stray top-level sub-agent");
    assert.equal(g2.toolCalls.length, 0);
    assert.equal(reg.size, 0, "finished executions are released");
  });

  it("stream mode ships while running and ends structurally identical to stop mode", async () => {
    const stop = (await replay("stop")).transport.last();
    const { transport } = await replay("stream");
    assert.ok(transport.shipped.length > 1, "stream mode ships during the turn");
    assert.ok(transport.shipped.some((s) => !s.draft.closed), "an open snapshot was shipped");
    const stream = transport.last();
    assert.equal(stream.draft.closed, true);
    assert.deepEqual(shape(stream.draft), shape(stop.draft));
  });

  it("ends a turn left open by a stalled execution as interrupted", async () => {
    const transport = new MemoryTransport();
    const reg = new TraceRegistry(new TracerPool(() => transport), { idleMs: 30, flushMs: 500, log: () => undefined });
    const info: ExecutionInfo = { executionId: "exec-idle", sessionId: "s", settings: { mode: "stop", identity: null } };
    await agentRun(reg, info, "AI Agent", [SYSTEM, HUMAN], reply("", CALLS));
    assert.equal(transport.shipped.length, 0, "tools outstanding: the turn stays open");
    await new Promise((r) => setTimeout(r, 120));
    const { draft } = transport.last();
    assert.equal(draft.status, "interrupted");
    assert.equal(draft.generations[0]?.toolCalls.every((t) => !t.open), true);
    assert.equal(reg.size, 0);
  });

  it("ends the turn when the execution is cancelled", async () => {
    const transport = new MemoryTransport();
    const reg = new TraceRegistry(new TracerPool(() => transport), { idleMs: 60_000, flushMs: 500, log: () => undefined });
    const abort = new AbortController();
    const info: ExecutionInfo = { executionId: "exec-cancel", sessionId: "s", settings: { mode: "stop", identity: null }, cancelSignal: abort.signal };
    await agentRun(reg, info, "AI Agent", [SYSTEM, HUMAN], reply("", CALLS));
    abort.abort();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(transport.last().draft.status, "interrupted");
  });

  it("records a failed model call as a failed turn and never throws", async () => {
    const transport = new MemoryTransport();
    const reg = new TraceRegistry(new TracerPool(() => transport), { idleMs: 60_000, flushMs: 500, log: () => undefined });
    const info: ExecutionInfo = { executionId: "exec-err", sessionId: "s", settings: { mode: "stop", identity: null } };
    const router = reg.router(info, "AI Agent");
    const id = runId();
    router.handleChatModelStart(MODEL, [[SYSTEM, HUMAN]], id, undefined, PARAMS, [], META);
    router.handleLLMError(new Error("429 rate limited"), id);
    // Garbage events are ignored, not thrown.
    router.handleLLMEnd(undefined, "not-a-run");
    router.handleChatModelStart(undefined, undefined as unknown as unknown[][], "x");
    await router.close();
    const { draft } = transport.last();
    assert.equal(draft.status, "error");
    assert.match(String(draft.metadata.error), /429/);
  });

  it("replaces its own handler on a reused model and keeps n8n's", () => {
    const reg = new TraceRegistry(new TracerPool(() => new MemoryTransport()), { idleMs: 60_000, flushMs: 500, log: () => undefined });
    const info: ExecutionInfo = { executionId: "e", sessionId: "s", settings: { mode: "stop", identity: null } };
    const model: { callbacks: Array<{ name?: string }> } = { callbacks: [{ name: "N8nLlmTracing" }] };
    attachRouter(model, reg.router(info, "A"));
    attachRouter(model, reg.router(info, "A"));
    assert.deepEqual(
      model.callbacks.map((h) => h.name),
      [ModelEventRouter.NAME, "N8nLlmTracing"],
    );
    assert.equal(attachRouter("not a model", reg.router(info, "A")), false);
  });

  it("survives a model that rebuilds itself from its constructor fields (ChatOpenAI.withConfig)", () => {
    const reg = new TraceRegistry(new TracerPool(() => new MemoryTransport()), { idleMs: 60_000, flushMs: 500, log: () => undefined });
    const info: ExecutionInfo = { executionId: "e2", sessionId: "s", settings: { mode: "stop", identity: null } };
    class FieldsModel {
      callbacks: Array<{ name?: string }> | undefined;
      constructor(readonly fields: { callbacks?: Array<{ name?: string }> }) {
        this.callbacks = fields.callbacks;
      }
      withConfig(): FieldsModel {
        return new FieldsModel(this.fields);
      }
    }
    const shared = new FieldsModel({ callbacks: [{ name: "N8nLlmTracing" }] });
    assert.equal(attachRouter(shared, reg.router(info, "A")), true);
    assert.deepEqual(shared.withConfig().callbacks?.map((h) => h.name), [ModelEventRouter.NAME, "N8nLlmTracing"]);
    const bare = new FieldsModel({});
    assert.equal(attachRouter(bare, reg.router(info, "A")), true);
    assert.deepEqual(bare.withConfig().callbacks?.map((h) => h.name), [ModelEventRouter.NAME]);
  });
});

describe("settings", () => {
  it("prefers the credential, falls back to env, never keys on the raw token", () => {
    const env = { AGENT_TRACE_ENDPOINT: "http://127.0.0.1:4332", AGENT_TRACE_TOKEN: "env-token-0123456789", AGENT_TRACE_ORG: "EnvOrg", AGENT_TRACE_MODE: "stream" };
    assert.equal(resolveMode("env", env), "stream");
    assert.equal(resolveMode("stop", env), "stop");
    const fromEnv = resolveSettings("stream", undefined, env);
    assert.ok(fromEnv.ok);
    assert.deepEqual(fromEnv.settings.target, { url: "http://127.0.0.1:4332", auth: { kind: "bearer", token: "env-token-0123456789" } });
    assert.equal(fromEnv.settings.identity?.orgName, "EnvOrg");
    const fromCred = resolveSettings("stop", { endpoint: "https://collector.example", token: "cred-token-0123456789", accountName: "bot" }, env);
    assert.ok(fromCred.ok);
    assert.deepEqual(fromCred.settings.target?.auth, { kind: "bearer", token: "cred-token-0123456789" });
    assert.equal(fromCred.settings.identity?.accountName, "bot");
    assert.equal(fromCred.settings.identity?.orgName, "EnvOrg");
    assert.equal(settingsKey(fromCred.settings).includes("cred-token"), false);
  });

  it("refuses an endpoint without a usable token, without echoing it", () => {
    const r = resolveSettings("stop", { endpoint: "http://x:1", token: "short" }, {});
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.reason.includes("short"), false);
    assert.equal(resolveSettings("stop", { endpoint: "ftp://x" , token: "0123456789abcdef0" }, {}).ok, false);
    const local = resolveSettings("stop", undefined, {});
    assert.ok(local.ok);
    assert.equal(local.settings.target, undefined);
    assert.equal(local.settings.identity, null);
  });

  it("a URL + key pair wins over the legacy endpoint, keeps the path prefix, never keys on the secret", () => {
    const env = { AGENT_TRACE_ENDPOINT: "http://127.0.0.1:4332", AGENT_TRACE_TOKEN: "env-token-0123456789", AGENT_TRACE_PUBLIC_KEY: "pk-at-env" };
    const r = resolveSettings("stream", { url: "https://rota.example/agenttrace/", secretKey: "sk-at-cred-secret" }, env);
    assert.ok(r.ok);
    assert.deepEqual(r.settings.target, { url: "https://rota.example/agenttrace", auth: { kind: "basic", publicKey: "pk-at-env", secretKey: "sk-at-cred-secret" } });
    assert.equal(settingsKey(r.settings).includes("sk-at-cred"), false);
    assert.notEqual(settingsKey(r.settings), settingsKey({ ...r.settings, target: { url: "https://rota.example/agenttrace", auth: { kind: "basic", publicKey: "pk-at-env", secretKey: "sk-other" } } }));
  });

  it("refuses a URL without both keys or with credentials embedded, without echoing secrets", () => {
    const missing = resolveSettings("stop", { url: "https://rota.example/agenttrace", publicKey: "pk-at-x" }, {});
    assert.equal(missing.ok, false);
    const embedded = resolveSettings("stop", { url: "https://u:sk-at-leak@rota.example", publicKey: "pk-at-x", secretKey: "sk-at-y" }, {});
    assert.equal(embedded.ok, false);
    assert.equal(!embedded.ok && embedded.reason.includes("sk-at"), false);
    assert.equal(resolveSettings("stop", { url: "https://rota.example", publicKey: "pk:x", secretKey: "sk-at-y" }, {}).ok, false);
  });

  it("matches n8n's tool naming for sub-agents", () => {
    assert.equal(toolNameOf("Research Agent"), "Research_Agent");
    assert.equal(toolNameOf("Ask: the (expert)!"), "Ask_the_expert_");
  });
});
