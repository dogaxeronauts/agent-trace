import { AsyncLocalStorage } from "node:async_hooks";

import type { ChatMessage } from "../core/model.js";
import { errorMessage, type GenerationHandle, type Scope, type SubagentScope, type ToolHandle, type Tracer, type TurnHandle } from "../sdk/tracer.js";
import { chatCompletionMessages, isRec, parseJson, str, textOfContent, toolUse, usageFrom, type Rec } from "./sdk-common.js";

/**
 * Mastra → our Turn model. Mastra's own tracing only runs inside a `Mastra`
 * instance configured with an observability exporter, so for zero-code use we
 * wrap `Agent.prototype.generate` / `stream` and listen through the callbacks
 * those methods already accept (`onChunk`, `onStepFinish`, `onFinish`,
 * `onError`), chaining the caller's own:
 *
 *   top-level generate / stream            → turn
 *   model step (onStepFinish)               → generation (model, usage, request messages, output)
 *   tool-call … tool-result chunks          → tool, owned by the step's generation
 *   generate / stream inside a running tool → subagent under that tool (agent-as-tool)
 *
 * A step's generation opens when the step starts (run start / previous step
 * end) and its model call is taken to end at the step's first tool-call chunk.
 * Session = `memory.thread` (or `threadId`), else the tracer's default.
 */

export interface MastraCallbacks {
  onChunk?: (chunk: unknown) => unknown;
  onStepFinish?: (step: unknown) => unknown;
  onFinish?: (result: unknown) => unknown;
  onError?: (event: unknown) => unknown;
}

interface Run {
  agent: string;
  scope: Scope;
  turn?: TurnHandle;
  sub?: SubagentScope;
  stepStartMs: number;
  /** The step's model call, opened at its first tool call (or at its finish). */
  gen?: GenerationHandle | undefined;
  /** History length the scope had stored before the open generation. */
  seenBefore: number;
  modelEndMs?: number | undefined;
  tools: Map<string, ToolHandle>;
  /** Open tools in start order: a nested run belongs to the latest one. */
  openTools: ToolHandle[];
  lastText?: string;
  ended: boolean;
}

function stepOutput(step: Rec): ChatMessage {
  const content = Array.isArray(step.content) ? step.content : [];
  const blocks: Rec[] = [];
  for (const p of content) {
    if (!isRec(p)) continue;
    if (p.type === "text" && typeof p.text === "string" && p.text !== "") blocks.push({ type: "text", text: p.text });
    else if (p.type === "tool-call") blocks.push(toolUse(str(p.toolCallId), str(p.toolName) ?? "tool", p.input ?? p.args));
  }
  const text = typeof step.text === "string" ? step.text : "";
  if (!blocks.some((b) => b.type === "tool_use")) return { role: "assistant", content: text || textOfContent(blocks) };
  if (text && !blocks.some((b) => b.type === "text")) blocks.unshift({ type: "text", text });
  return { role: "assistant", content: blocks };
}

function promptOf(messages: unknown): string {
  if (typeof messages === "string") return messages;
  if (Array.isArray(messages)) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m: unknown = messages[i];
      if (typeof m === "string") return m;
      if (isRec(m) && (m.role === undefined || m.role === "user")) return typeof m.content === "string" ? m.content : textOfContent(m.content);
    }
    return "";
  }
  if (isRec(messages)) return typeof messages.content === "string" ? messages.content : textOfContent(messages.content);
  return "";
}

function sessionOf(options: Rec): string | undefined {
  const memory = isRec(options.memory) ? options.memory : {};
  const thread = memory.thread;
  return str(thread) ?? (isRec(thread) ? str(thread.id) : undefined) ?? str(options.threadId);
}

/** One per process: folds every wrapped Agent call into turns. */
export class MastraTracer {
  private readonly frames = new AsyncLocalStorage<Run>();
  /** Per session: history messages earlier turns already stored. */
  private readonly sessionSeen = new Map<string, number>();

  constructor(private readonly tracer: Tracer) {}

  /**
   * Starts a run for one generate / stream call and returns the options to pass
   * on (the caller's callbacks chained after ours) plus a runner that keeps the
   * run current while the agent executes.
   */
  begin(agent: string, messages: unknown, options: unknown): { options: Rec; run: <T>(fn: () => T) => T; settle: (result: unknown, error?: unknown) => void } {
    const opts: Rec = isRec(options) ? options : {};
    let run: Run | undefined;
    try {
      run = this.open(agent, messages, opts);
    } catch (err) {
      this.tracer.report(`mastra begin failed: ${errorMessage(err)}`);
    }
    if (!run) return { options: opts, run: (fn) => fn(), settle: () => undefined };
    const r = run;
    const user = opts as MastraCallbacks;
    const chain =
      (mine: (v: unknown) => void, theirs: ((v: unknown) => unknown) | undefined) =>
      (v: unknown): unknown => {
        this.safe("callback", () => mine(v));
        return theirs?.(v);
      };
    const wrapped: Rec = {
      ...opts,
      onChunk: chain((c) => this.chunk(r, c), typeof user.onChunk === "function" ? user.onChunk.bind(opts) : undefined),
      onStepFinish: chain((s) => this.step(r, s), typeof user.onStepFinish === "function" ? user.onStepFinish.bind(opts) : undefined),
      onFinish: chain((f) => this.end(r, isRec(f) && typeof f.text === "string" ? { output: f.text } : {}), typeof user.onFinish === "function" ? user.onFinish.bind(opts) : undefined),
      onError: chain((e) => this.end(r, { error: isRec(e) && "error" in e ? e.error : e }), typeof user.onError === "function" ? user.onError.bind(opts) : undefined),
    };
    return {
      options: wrapped,
      run: (fn) => this.frames.run(r, fn),
      settle: (result, error) =>
        this.safe("settle", () => {
          if (error !== undefined) this.end(r, { error });
          else if (isRec(result) && typeof result.text === "string") this.end(r, { output: result.text });
        }),
    };
  }

  // ------------------------------------------------------------- internals

  private open(agent: string, messages: unknown, opts: Rec): Run {
    const parent = this.frames.getStore();
    const base = { agent, stepStartMs: Date.now(), seenBefore: 0, tools: new Map<string, ToolHandle>(), openTools: [] as ToolHandle[], ended: false };
    if (parent && !parent.ended) {
      const parentTool = parent.openTools[parent.openTools.length - 1];
      const task = promptOf(messages);
      const sub = parent.scope.startSubagent({
        name: agent,
        type: "agent-as-tool",
        ...(parentTool?.call.id ? { id: parentTool.call.id } : {}),
        ...(parentTool ? { parentTool } : {}),
        ...(task ? { task } : {}),
      });
      return { ...base, scope: sub, sub };
    }
    const sessionId = sessionOf(opts);
    const runId = str(opts.runId);
    const turn = this.tracer.startTurn({
      prompt: promptOf(messages),
      ...(runId ? { key: runId } : {}),
      ...(sessionId ? { sessionId } : {}),
      metadata: { framework: "mastra", agent },
    });
    turn.seen = this.sessionSeen.get(turn.sessionId) ?? 0;
    return { ...base, scope: turn, turn };
  }

  /** Opens the step's generation without consuming history; its input is set when the step finishes. */
  private openGeneration(r: Run): GenerationHandle {
    if (r.gen) return r.gen;
    const seen = r.scope.seen;
    r.gen = r.scope.startGeneration({ startMs: r.stepStartMs, extra: { provider: "mastra", agent: r.agent } });
    r.scope.seen = seen;
    r.seenBefore = seen;
    return r.gen;
  }

  private chunk(r: Run, c: unknown): void {
    if (!isRec(c) || r.ended) return;
    const p = isRec(c.payload) ? c.payload : {};
    const id = str(p.toolCallId);
    switch (c.type) {
      case "tool-call": {
        if (id && r.tools.has(id)) return;
        const now = Date.now();
        r.modelEndMs ??= now;
        const gen = this.openGeneration(r);
        const tool = r.scope.startTool({ name: str(p.toolName) ?? "tool", input: p.args, startMs: now, generation: gen, ...(id ? { id } : {}) });
        if (id) r.tools.set(id, tool);
        r.openTools.push(tool);
        return;
      }
      case "tool-result":
      case "tool-error": {
        const tool = id ? r.tools.get(id) : undefined;
        if (!tool || !tool.call.open) return;
        if (c.type === "tool-error" || p.isError === true) tool.fail(p.error ?? p.result ?? "tool error");
        else tool.end(p.result);
        r.openTools = r.openTools.filter((t) => t !== tool);
        return;
      }
      default:
        return;
    }
  }

  private step(r: Run, s: unknown): void {
    if (!isRec(s) || r.ended) return;
    const now = Date.now();
    const gen = this.openGeneration(r);
    const request = isRec(s.request) ? s.request : {};
    const body = isRec(request.body) ? request.body : isRec(parseJson(request.body)) ? (parseJson(request.body) as Rec) : {};
    const messages = chatCompletionMessages(body.messages);
    const scope = r.scope;
    scope.guard("generation.input", () => {
      gen.gen.input = messages.length >= r.seenBefore ? messages.slice(r.seenBefore) : messages;
      scope.seen = messages.length;
    });
    const model = isRec(s.model) ? str(s.model.modelId) : undefined;
    const response = isRec(s.response) ? s.response : {};
    const usage = usageFrom(s.usage);
    const requestId = str(response.id);
    const finish = str(s.finishReason);
    gen.end({
      output: stepOutput(s),
      endMs: r.modelEndMs ?? now,
      ...((model ?? str(response.modelId)) ? { model: (model ?? str(response.modelId))! } : {}),
      ...(usage ? { usage } : {}),
      ...(requestId ? { requestId } : {}),
      ...(finish ? { extra: { finish_reason: finish } } : {}),
    });
    if (typeof s.text === "string" && s.text !== "") r.lastText = s.text;
    r.gen = undefined;
    r.modelEndMs = undefined;
    r.stepStartMs = now;
  }

  private end(r: Run, e: { output?: string; error?: unknown }): void {
    if (r.ended) return;
    r.ended = true;
    const error = e.error !== undefined ? errorMessage(e.error) : undefined;
    if (r.gen) {
      if (error !== undefined) r.gen.fail(error);
      else r.gen.end({});
      r.gen = undefined;
    }
    for (const tool of r.openTools) tool.fail(error ?? "no result observed", error !== undefined ? {} : { type: "incomplete" });
    r.openTools = [];
    const output = e.output ?? r.lastText;
    const end = { ...(output !== undefined ? { output } : {}), ...(error !== undefined ? { error } : {}) };
    if (r.sub) r.sub.end(end);
    if (r.turn) {
      this.sessionSeen.set(r.turn.sessionId, r.turn.seen);
      void r.turn.end(end);
    }
  }

  private safe(op: string, fn: () => void): void {
    try {
      fn();
    } catch (err) {
      this.tracer.report(`mastra ${op} failed: ${errorMessage(err)}`);
    }
  }
}

type AgentMethod = (this: unknown, messages: unknown, options?: unknown) => unknown;

const isThenable = (v: unknown): v is PromiseLike<unknown> => v !== null && (typeof v === "object" || typeof v === "function") && typeof (v as { then?: unknown }).then === "function";

/** Wraps one Agent method: begin a run, call through inside it, settle on the returned promise. */
function wrapMethod(original: AgentMethod, mt: MastraTracer, method: "generate" | "stream"): AgentMethod {
  return function traced(this: unknown, messages: unknown, options?: unknown): unknown {
    const agent = isRec(this) ? (str(this.name) ?? str(this.id) ?? "agent") : "agent";
    const { options: opts, run, settle } = mt.begin(agent, messages, options);
    let result: unknown;
    try {
      result = run(() => original.call(this, messages, opts));
    } catch (err) {
      settle(undefined, err);
      throw err;
    }
    if (isThenable(result)) {
      // generate resolves with the final result; stream resolves with a live
      // stream object, whose end arrives through onFinish / onError.
      result.then(
        (value) => {
          if (method === "generate") settle(value);
        },
        (err: unknown) => settle(undefined, err),
      );
    }
    return result;
  };
}

/** Patches `Agent.prototype.generate` / `stream` of one copy of `@mastra/core`, once. */
export function installMastra(mod: unknown, mt: MastraTracer): boolean {
  if (mod === null || typeof mod !== "object") return false;
  const Agent = (mod as { Agent?: unknown }).Agent;
  if (typeof Agent !== "function") return false;
  const proto = (Agent as { prototype?: unknown }).prototype as Record<string | symbol, unknown> | undefined;
  if (!proto || typeof proto.generate !== "function") return false;
  const MARK = Symbol.for("agent-trace.mastra.patched");
  if (proto[MARK]) return true;
  for (const method of ["generate", "stream"] as const) {
    const original = proto[method];
    if (typeof original === "function") proto[method] = wrapMethod(original as AgentMethod, mt, method);
  }
  proto[MARK] = true;
  return true;
}
