import { randomUUID } from "node:crypto";

import { toChatMessage } from "../../../src/adapters/langchain.js";
import type { ChatMessage } from "../../../src/core/model.js";
import { errorMessage } from "../../../src/sdk/tracer.js";
import type { Traced, TracerPool } from "./pool.js";
import type { TraceSettings } from "./settings.js";

/**
 * n8n's AI Agent (v2+/v3) is engine-driven: the agent node asks the model,
 * returns the requested tool calls to the workflow engine, the engine runs the
 * tool nodes (Calculator, Code tool, AI Agent Tool ...) as ordinary node runs, and
 * the agent node runs again with the results. LangChain therefore never sees an
 * agent run, a tool run or a turn boundary - only isolated model calls.
 *
 * This module rebuilds that run tree from the model calls alone and replays it
 * into our LangChain handler as ordinary callback events:
 *
 *   first model call of an agent (execution, agent node, prompt) -> root chain = turn
 *   model call                                                   -> generation
 *   tool_calls in a model reply                                  -> tool start
 *   matching ToolMessage in the next model call                  -> tool end (its output)
 *   first model call of agent X while a tool named X is pending  -> chain under that tool
 *                                                                   = agent-as-tool subagent
 *   agent node run finished with no tool call outstanding        -> chain end = turn end
 */

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => v !== null && typeof v === "object" && !Array.isArray(v);

/** n8n's structured-output tool: its call is the final answer, not a tool run. */
const FINAL_ANSWER_TOOL = "format_final_json_response";
/** n8n caps tool names (`nodeNameToToolName`) at this length. */
const MAX_TOOL_NAME = 64;

/** Same rule as n8n's `nodeNameToToolName`. */
export const toolNameOf = (nodeName: string): string => nodeName.replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, MAX_TOOL_NAME);

interface PendingTool {
  runId: string;
  name: string;
  claimed: boolean;
}

interface Conversation {
  /** Synthetic root (or sub-agent) chain run id; the turn key for roots. */
  readonly id: string;
  readonly agentNode: string;
  readonly match: string;
  readonly root: boolean;
  /** tool_call id -> synthetic tool run. */
  readonly pending: Map<string, PendingTool>;
  inflight: number;
  calls: number;
  lastOutput: unknown;
  lastError: unknown;
  ended: boolean;
}

export interface ExecutionInfo {
  executionId: string;
  sessionId: string;
  settings: TraceSettings;
  workflowId?: string;
  workflowName?: string;
  cancelSignal?: AbortSignal;
}

export interface RegistryOptions {
  /** An execution with no model activity for this long has its open turns ended as interrupted. */
  idleMs: number;
  /** Upper bound on how long an agent node waits for a finished turn's write. */
  flushMs: number;
  /** Diagnostics sink. Lines never contain tokens or message contents. */
  log: (line: string) => void;
}

class IdleInterrupt extends Error {
  override readonly name = "InterruptedError";
}

function firstGeneration(output: unknown): Rec | undefined {
  if (!isRec(output) || !Array.isArray(output.generations)) return undefined;
  const row: unknown = output.generations[0];
  const first: unknown = Array.isArray(row) ? row[0] : undefined;
  return isRec(first) ? first : undefined;
}

/**
 * Copies an LLMResult's containers (not its messages), so a handler running
 * after ours that rewrites `generations` in place (n8n's `N8nLlmTracing` does)
 * cannot change what was recorded.
 */
function snapshotResult(output: unknown): unknown {
  if (!isRec(output) || !Array.isArray(output.generations)) return output;
  return { ...output, generations: output.generations.map((row: unknown) => (Array.isArray(row) ? [...row] : row)) };
}

/** All agent activity of one n8n execution. One LangChain handler owns its run tree. */
export class ExecutionTrace {
  readonly conversations: Conversation[] = [];
  private timer: NodeJS.Timeout | undefined;
  private readonly onAbort = (): void => this.interrupt("execution cancelled");

  constructor(
    readonly info: ExecutionInfo,
    readonly traced: Traced,
    private readonly opts: RegistryOptions,
    private readonly release: (t: ExecutionTrace) => void,
  ) {
    info.cancelSignal?.addEventListener("abort", this.onAbort, { once: true });
  }

  /** Finds the open conversation for this model call, or opens one. */
  conversationFor(agentNode: string, messages: ChatMessage[]): Conversation {
    const prompt = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
    const match = `${agentNode}\u0000${JSON.stringify(prompt)}`;
    const open = this.conversations.find((c) => !c.ended && c.match === match);
    if (open) return open;
    const parentTool = this.claimTool(agentNode);
    const conv: Conversation = {
      id: randomUUID(),
      agentNode,
      match,
      root: parentTool === undefined,
      pending: new Map(),
      inflight: 0,
      calls: 0,
      lastOutput: undefined,
      lastError: undefined,
      ended: false,
    };
    this.conversations.push(conv);
    const { handler, tracer } = this.traced;
    const serialized = { lc: 1, type: "not_implemented", id: ["n8n", "agent", agentNode], name: agentNode };
    if (parentTool) {
      handler.handleChainStart(serialized, { input: prompt }, conv.id, parentTool.runId, [], {}, undefined, agentNode);
    } else {
      const meta: Rec = { execution_id: this.info.executionId, agent_node: agentNode };
      if (this.info.workflowId) meta.workflow_id = this.info.workflowId;
      if (this.info.workflowName) meta.workflow = this.info.workflowName;
      tracer.annotate(conv.id, meta);
      handler.handleChainStart(serialized, { input: prompt }, conv.id, undefined, [], {}, undefined, agentNode);
    }
    return conv;
  }

  /**
   * The AI Agent Tool runs as a tool named after its node: an agent starting
   * while such a call is outstanding is that tool's sub-agent. With a single
   * outstanding call anywhere in the execution, that call is the only candidate.
   */
  private claimTool(agentNode: string): PendingTool | undefined {
    const want = toolNameOf(agentNode).toLowerCase();
    const open: PendingTool[] = [];
    for (const c of this.conversations) {
      if (c.ended) continue;
      for (const t of c.pending.values()) if (!t.claimed) open.push(t);
    }
    const hit = open.find((t) => t.name.toLowerCase() === want) ?? (open.length === 1 ? open[0] : undefined);
    if (hit) hit.claimed = true;
    return hit;
  }

  /** ToolMessages answering this conversation's outstanding calls close those tools. */
  settleTools(conv: Conversation, messages: ChatMessage[]): void {
    for (const m of messages) {
      if (m.role !== "tool") continue;
      const id = (m as unknown as Rec).tool_call_id;
      if (typeof id !== "string") continue;
      const tool = conv.pending.get(id);
      if (!tool) continue;
      conv.pending.delete(id);
      this.traced.handler.handleToolEnd(m.content, tool.runId);
    }
  }

  /** After a model reply: requested tools start; a plain reply is the answer so far. */
  recordReply(conv: Conversation, output: unknown): void {
    const gen = firstGeneration(output);
    const message = gen?.message;
    const calls = isRec(message) && Array.isArray(message.tool_calls) ? message.tool_calls.filter(isRec) : [];
    let answer: unknown = isRec(message) ? message.content : gen?.text;
    for (const call of calls) {
      const name = typeof call.name === "string" && call.name !== "" ? call.name : "tool";
      if (name === FINAL_ANSWER_TOOL) {
        if (answer === undefined || answer === "") answer = call.args;
        continue;
      }
      if (typeof call.id !== "string" || call.id === "") continue;
      const runId = randomUUID();
      conv.pending.set(call.id, { runId, name, claimed: false });
      this.traced.handler.handleToolStart({ name }, JSON.stringify(call.args ?? {}), runId, conv.id, [], {}, name, call.id);
    }
    conv.lastOutput = answer;
    conv.lastError = undefined;
  }

  failReply(conv: Conversation, err: unknown): void {
    conv.lastError = err;
  }

  /**
   * Ends every conversation of `convs` that has no outstanding tool call and
   * waits (bounded) for the final writes of the turns that ended.
   */
  async settle(convs: Iterable<Conversation>): Promise<void> {
    const ended: Conversation[] = [];
    for (const c of convs) {
      if (c.ended || c.inflight > 0 || c.calls === 0 || c.pending.size > 0) continue;
      this.end(c, c.lastError !== undefined ? { error: c.lastError } : { output: c.lastOutput });
      ended.push(c);
    }
    await Promise.all(ended.filter((c) => c.root).map((c) => this.traced.tracer.flush(c.id, this.opts.flushMs)));
    this.maybeRelease();
  }

  touch(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.interrupt(`no agent activity for ${Math.round(this.opts.idleMs / 1000)}s`), this.opts.idleMs);
    this.timer.unref();
  }

  /** Ends everything still open: sub-agents first, then the turns that hold them. */
  interrupt(reason: string): void {
    try {
      const open = this.conversations.filter((c) => !c.ended);
      if (open.length > 0) this.opts.log(`execution ${this.info.executionId}: ${open.length} open agent run(s) interrupted (${reason})`);
      for (const c of [...open.filter((x) => !x.root), ...open.filter((x) => x.root)]) this.end(c, { error: new IdleInterrupt(reason) });
    } catch (err) {
      this.opts.log(`interrupt failed: ${errorMessage(err)}`);
    }
    this.maybeRelease();
  }

  private end(c: Conversation, r: { output?: unknown; error?: unknown }): void {
    c.ended = true;
    const { handler } = this.traced;
    if (r.error !== undefined) handler.handleChainError(r.error, c.id);
    else handler.handleChainEnd({ output: r.output }, c.id);
  }

  private maybeRelease(): void {
    if (this.conversations.length === 0 || this.conversations.some((c) => !c.ended)) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.info.cancelSignal?.removeEventListener("abort", this.onAbort);
    this.release(this);
  }
}

/**
 * Duck-typed LangChain callback handler placed on the chat model by one Agent
 * Trace node for one agent node run. Every method is fail-open.
 */
export class ModelEventRouter {
  static readonly NAME = "agent_trace_n8n";
  readonly name = ModelEventRouter.NAME;
  readonly lc_serializable = false;
  readonly ignoreLLM = false;
  readonly ignoreChain = true;
  readonly ignoreAgent = true;
  readonly ignoreRetriever = true;
  readonly ignoreCustomEvent = true;
  readonly raiseError = false;
  readonly awaitHandlers = true;

  private readonly runs = new Map<string, Conversation>();
  private readonly touched = new Set<Conversation>();

  constructor(
    private readonly execution: () => ExecutionTrace,
    private readonly agentNode: string,
    private readonly log: (line: string) => void,
  ) {}

  copy(): this {
    return this;
  }

  toJSON(): Rec {
    return { lc: 1, type: "not_implemented", id: ["agent_trace_n8n"] };
  }

  handleChatModelStart(serialized: unknown, messages: unknown[][], runId: string, _parentRunId?: string, extraParams?: Rec, tags?: string[], metadata?: Rec, runName?: string): void {
    this.safe("chatModelStart", () => {
      const raw: unknown[] = Array.isArray(messages?.[0]) ? messages[0] : [];
      this.start(raw.map(toChatMessage), runId, (exec, conv) => exec.traced.handler.handleChatModelStart(serialized, [raw], runId, conv.id, extraParams, tags, metadata, runName));
    });
  }

  handleLLMStart(serialized: unknown, prompts: string[], runId: string, _parentRunId?: string, extraParams?: Rec, tags?: string[], metadata?: Rec, runName?: string): void {
    this.safe("llmStart", () => {
      const list = Array.isArray(prompts) ? prompts : [];
      this.start(
        list.map((p): ChatMessage => ({ role: "user", content: p })),
        runId,
        (exec, conv) => exec.traced.handler.handleLLMStart(serialized, list, runId, conv.id, extraParams, tags, metadata, runName),
      );
    });
  }

  handleLLMEnd(output: unknown, runId: string): void {
    this.safe("llmEnd", () => {
      const conv = this.finish(runId);
      if (!conv) return;
      const exec = this.execution();
      const reply = snapshotResult(output);
      exec.traced.handler.handleLLMEnd(reply, runId);
      exec.recordReply(conv, reply);
      exec.touch();
    });
  }

  handleLLMError(err: unknown, runId: string): void {
    this.safe("llmError", () => {
      const conv = this.finish(runId);
      if (!conv) return;
      const exec = this.execution();
      exec.traced.handler.handleLLMError(err, runId);
      exec.failReply(conv, err);
      exec.touch();
    });
  }

  /** The node's `closeFunction`: runs after every agent node run. Never rejects. */
  async close(): Promise<void> {
    try {
      if (this.touched.size === 0) return;
      const convs = [...this.touched];
      this.touched.clear();
      await this.execution().settle(convs);
    } catch (err) {
      this.log(`close failed: ${errorMessage(err)}`);
    }
  }

  private start(messages: ChatMessage[], runId: string, forward: (exec: ExecutionTrace, conv: Conversation) => void): void {
    const exec = this.execution();
    const conv = exec.conversationFor(this.agentNode, messages);
    exec.settleTools(conv, messages);
    conv.inflight++;
    conv.calls++;
    this.runs.set(runId, conv);
    this.touched.add(conv);
    forward(exec, conv);
    exec.touch();
  }

  private finish(runId: string): Conversation | undefined {
    const conv = this.runs.get(runId);
    if (!conv) return undefined;
    this.runs.delete(runId);
    conv.inflight = Math.max(0, conv.inflight - 1);
    return conv;
  }

  private safe(op: string, fn: () => void): void {
    try {
      fn();
    } catch (err) {
      this.log(`${op} failed: ${errorMessage(err)}`);
    }
  }
}

/** Process-wide: every Agent Trace node in every workflow shares it. */
export class TraceRegistry {
  private readonly executions = new Map<string, ExecutionTrace>();

  constructor(
    private readonly pool: TracerPool,
    private readonly opts: RegistryOptions,
  ) {}

  /**
   * A router for one agent node run. The execution's tracer is fixed by the
   * first Agent Trace node that runs in it, so a sub-agent always nests in
   * the same trace as the agent that called it.
   */
  router(info: ExecutionInfo, agentNode: string): ModelEventRouter {
    const resolve = (): ExecutionTrace => {
      let e = this.executions.get(info.executionId);
      if (!e) {
        e = new ExecutionTrace(info, this.pool.get(info.settings, info.sessionId), this.opts, (done) => {
          if (this.executions.get(done.info.executionId) === done) this.executions.delete(done.info.executionId);
        });
        this.executions.set(info.executionId, e);
      }
      return e;
    };
    return new ModelEventRouter(resolve, agentNode, this.opts.log);
  }

  /** Executions with agent runs still open (diagnostics / tests). */
  get size(): number {
    return this.executions.size;
  }
}
