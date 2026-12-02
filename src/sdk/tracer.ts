import { randomUUID } from "node:crypto";

import { loadConfig, type Config, type DeliveryMode } from "../core/config.js";
import { newToolCall, type ChatMessage, type Generation, type SubagentRun, type ToolCall, type ToolFailure, type TurnStatus, type Usage } from "../core/model.js";
import type { Identity } from "../format/atf.js";
import { resolveIdentity } from "../identity.js";
import { logLine, shipSnapshot, type TurnDraft } from "./session.js";

/**
 * In-process tracer for agent frameworks. Framework adapters translate their
 * own callbacks into these calls; the tracer builds our `Turn` model and ships
 * it through `shipSnapshot` — the same SessionStore / shipTurns path as the
 * Claude Code and Cursor hooks.
 *
 *   stream  every change schedules a diff write (coalesced, never concurrent)
 *   stop    one write when the turn ends
 *
 * Every public method is fail-open: a tracing failure is logged, never thrown
 * into the traced agent.
 */

export interface TraceTransport {
  ship(agent: string, sessionId: string, key: string, draft: TurnDraft): Promise<string>;
}

/** Writes straight to the local sinks (.atf files). */
export class LocalTransport implements TraceTransport {
  constructor(private readonly cfg: Config) {}

  async ship(agent: string, sessionId: string, key: string, draft: TurnDraft): Promise<string> {
    const { turnNumber, report } = await shipSnapshot(this.cfg, agent, sessionId, key, draft);
    return `turn=${turnNumber} ${report.summary}`;
  }
}

export interface TracerOptions {
  agent: string;
  /** Default session for turns that do not name one. */
  sessionId?: string;
  mode?: DeliveryMode;
  config?: Config;
  transport?: TraceTransport;
  identity?: Identity | null;
  cwd?: string;
  userId?: string;
  metadata?: Record<string, unknown>;
}

export interface GenerationStart {
  model?: string;
  /** Full message history sent to the model; only the part new to this scope is stored. */
  messages?: ChatMessage[];
  requestId?: string;
  startMs?: number;
  extra?: Record<string, unknown>;
}

export interface GenerationEnd {
  output?: ChatMessage | string;
  model?: string;
  usage?: Usage;
  thinking?: string[];
  requestId?: string;
  endMs?: number;
  extra?: Record<string, unknown>;
}

export interface ToolStart {
  name: string;
  input: unknown;
  /** The framework's tool-call id; also used to find the generation that asked for it. */
  id?: string;
  server?: string;
  startMs?: number;
  generation?: GenerationHandle;
  extra?: Record<string, unknown>;
}

export interface SubagentStart {
  name: string;
  task?: string;
  model?: string;
  type?: string;
  id?: string;
  startMs?: number;
  /** The tool call that handed work to this subagent (handoff, agent-as-tool). */
  parentTool?: ToolHandle;
  extra?: Record<string, unknown>;
}

export interface TurnStart {
  prompt: unknown;
  sessionId?: string;
  /** Stable turn identity (framework run id). Defaults to a fresh uuid. */
  key?: string;
  startMs?: number;
  attachments?: unknown[];
  model?: string;
  metadata?: Record<string, unknown>;
}

export interface TurnEnd {
  output?: unknown;
  status?: TurnStatus;
  endMs?: number;
  error?: unknown;
}

const now = (): number => Date.now();

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function textOf(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

const toMessage = (o: ChatMessage | string | undefined): ChatMessage => (o === undefined ? { role: "assistant", content: "" } : typeof o === "string" ? { role: "assistant", content: o } : o);

export class GenerationHandle {
  constructor(
    readonly gen: Generation,
    private readonly scope: Scope,
  ) {}

  end(e: GenerationEnd = {}): void {
    this.scope.guard("generation.end", () => {
      const g = this.gen;
      g.endMs = e.endMs ?? now();
      g.output = toMessage(e.output);
      if (e.model) g.model = e.model;
      if (e.usage) g.usage = e.usage;
      if (e.thinking?.length) g.thinking = e.thinking;
      if (e.extra) Object.assign(g.extra, e.extra);
      // The request id keys the span; one learned only at the end must not re-key a
      // span stream mode already wrote (that would leave the streamed copy orphaned).
      if (e.requestId && !g.requestId) g.extra.requestId = e.requestId;
      // The framework appends this answer to the history: the next request's delta starts after it.
      this.scope.seen += 1;
    });
  }

  fail(err: unknown, endMs?: number): void {
    this.scope.guard("generation.fail", () => {
      this.gen.endMs = endMs ?? now();
      this.gen.extra.error = errorMessage(err);
      this.scope.turn.noteError();
    });
  }
}

export class ToolHandle {
  constructor(
    readonly call: ToolCall,
    private readonly scope: Scope,
  ) {}

  end(output?: unknown, endMs?: number): void {
    this.scope.guard("tool.end", () => {
      this.call.open = false;
      this.call.endMs = endMs ?? now();
      if (output !== undefined) this.call.output = output;
    });
  }

  fail(err: unknown, failure: Omit<ToolFailure, "message"> = {}, endMs?: number): void {
    this.scope.guard("tool.fail", () => {
      this.call.open = false;
      this.call.endMs = endMs ?? now();
      this.call.failure = { message: errorMessage(err), ...failure };
    });
  }
}

/** A place generations, tools and subagents hang off: the turn root or a subagent. */
export abstract class Scope {
  /** Messages of the history already stored in this scope (delta bookkeeping). */
  seen = 0;
  abstract readonly turn: TurnHandle;
  protected abstract get generations(): Generation[];

  guard(op: string, fn: () => void): void {
    this.turn.guardOp(op, fn);
  }

  startGeneration(s: GenerationStart = {}): GenerationHandle {
    const gen: Generation = { startMs: s.startMs ?? now(), endMs: s.startMs ?? now(), input: [], output: { role: "assistant", content: "" }, thinking: [], toolCalls: [], extra: { ...s.extra } };
    const handle = new GenerationHandle(gen, this);
    this.guard("generation.start", () => {
      const messages = s.messages ?? [];
      gen.input = messages.length >= this.seen ? messages.slice(this.seen) : messages;
      this.seen = messages.length;
      if (s.model) gen.model = s.model;
      if (s.requestId) gen.requestId = s.requestId;
      this.generations.push(gen);
    });
    return handle;
  }

  startTool(s: ToolStart): ToolHandle {
    const call = newToolCall({ name: s.name, startMs: s.startMs ?? now(), endMs: s.startMs ?? now(), input: s.input, open: true, sources: ["sdk"] });
    const handle = new ToolHandle(call, this);
    this.guard("tool.start", () => {
      if (s.id) call.id = s.id;
      if (s.server) call.server = s.server;
      if (s.extra) Object.assign(call.extra, s.extra);
      this.ownerOf(s).toolCalls.push(call);
    });
    return handle;
  }

  startSubagent(s: SubagentStart): SubagentScope {
    const run: SubagentRun = { name: s.name, startMs: s.startMs ?? now(), endMs: s.startMs ?? now(), status: "running", generations: [], extra: { ...s.extra } };
    if (s.id) run.id = s.id;
    if (s.type) run.type = s.type;
    if (s.model) run.model = s.model;
    if (s.task !== undefined) run.task = s.task;
    const scope = new SubagentScope(run, this.turn);
    this.guard("subagent.start", () => {
      if (s.parentTool) s.parentTool.call.subagents.push(run);
      else this.turn.draft.subagents.push(run);
    });
    return scope;
  }

  event(name: string, detail: Record<string, unknown> = {}, ts?: number): void {
    this.guard("event", () => {
      this.turn.draft.events.push({ ts: ts ?? now(), name, detail });
    });
  }

  /** The generation a tool call belongs to: explicit → by tool-call id → latest in scope → placeholder. */
  private ownerOf(s: ToolStart): Generation {
    if (s.generation) return s.generation.gen;
    const gens = this.generations;
    if (s.id) {
      const byId = [...gens].reverse().find((g) => JSON.stringify(g.output.content ?? "").includes(s.id!) || JSON.stringify(g.extra.tool_calls ?? "").includes(s.id!));
      if (byId) return byId;
    }
    const last = gens[gens.length - 1];
    if (last) return last;
    // A tool run before any model call (pre-step, direct tool node): keep it, marked as such.
    const holder: Generation = { startMs: s.startMs ?? now(), endMs: s.startMs ?? now(), input: [], output: { role: "assistant", content: "" }, thinking: [], toolCalls: [], extra: { synthetic: "tool calls without a model request" } };
    gens.push(holder);
    return holder;
  }
}

export class SubagentScope extends Scope {
  constructor(
    readonly run: SubagentRun,
    readonly turn: TurnHandle,
  ) {
    super();
  }

  protected get generations(): Generation[] {
    return this.run.generations;
  }

  end(e: TurnEnd = {}): void {
    this.guard("subagent.end", () => {
      this.run.endMs = e.endMs ?? now();
      const out = textOf(e.output);
      if (out !== undefined) this.run.output = out;
      this.run.status = e.error !== undefined ? "error" : (e.status ?? "completed");
      if (e.error !== undefined) this.run.extra.error = errorMessage(e.error);
    });
  }
}

export class TurnHandle extends Scope {
  readonly turn: TurnHandle = this;
  private ended = false;
  private hadError = false;

  constructor(
    readonly tracer: Tracer,
    readonly sessionId: string,
    readonly key: string,
    readonly draft: TurnDraft,
  ) {
    super();
  }

  protected get generations(): Generation[] {
    return this.draft.generations;
  }

  get isEnded(): boolean {
    return this.ended;
  }

  guardOp(op: string, fn: () => void): void {
    try {
      fn();
    } catch (err) {
      this.tracer.report(`${op} failed: ${errorMessage(err)}`);
      return;
    }
    if (!this.ended) this.tracer.changed(this);
  }

  noteError(): void {
    this.hadError = true;
  }

  end(e: TurnEnd = {}): Promise<void> {
    if (this.ended) return this.tracer.settled(this);
    try {
      const d = this.draft;
      d.endMs = e.endMs ?? now();
      const out = textOf(e.output);
      if (out !== undefined) d.finalOutput = out;
      d.status = e.error !== undefined ? "error" : (e.status ?? (this.hadError ? "error" : "completed"));
      if (e.error !== undefined) d.metadata.error = errorMessage(e.error);
      d.closed = true;
      // Anything still open at turn end is closed with it, never left dangling.
      const closeOpen = (calls: ToolCall[]): void => {
        for (const c of calls) {
          if (c.open) {
            c.open = false;
            c.endMs = d.endMs;
            c.failure ??= { type: "incomplete", message: "no completion observed before the turn ended" };
          }
          for (const run of c.subagents) closeRun(run);
        }
      };
      const closeRun = (run: SubagentRun): void => {
        if (run.status === "running") {
          run.status = "completed";
          run.missingStop = true;
          run.endMs = d.endMs;
        }
        for (const g of run.generations) closeOpen(g.toolCalls);
      };
      for (const g of d.generations) closeOpen(g.toolCalls);
      for (const run of d.subagents) closeRun(run);
    } catch (err) {
      this.tracer.report(`turn.end failed: ${errorMessage(err)}`);
    }
    this.ended = true;
    return this.tracer.finish(this);
  }
}

export class Tracer {
  readonly agent: string;
  readonly mode: DeliveryMode;
  readonly defaultSession: string;
  private readonly cfg: Config;
  private readonly transport: TraceTransport;
  private readonly identity: Identity | null;
  private readonly opts: TracerOptions;
  private readonly open = new Set<TurnHandle>();
  /** Per-turn write chain: writes of one turn never overlap and stay in order. */
  private readonly chains = new Map<TurnHandle, { running: Promise<void>; queued: boolean }>();
  private exitHooked = false;

  constructor(opts: TracerOptions) {
    this.opts = opts;
    this.agent = opts.agent;
    this.cfg = opts.config ?? loadConfig();
    this.mode = opts.mode ?? this.cfg.mode;
    this.transport = opts.transport ?? new LocalTransport(this.cfg);
    this.identity = opts.identity === undefined ? resolveIdentity() : opts.identity;
    this.defaultSession = opts.sessionId ?? process.env.AGENT_TRACE_SESSION ?? `run-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}-${process.pid}`;
  }

  get enabled(): boolean {
    return this.cfg.enabled;
  }

  startTurn(s: TurnStart): TurnHandle {
    const startMs = s.startMs ?? now();
    const draft: TurnDraft = {
      startMs,
      endMs: startMs,
      userPrompt: typeof s.prompt === "string" ? s.prompt : (textOf(s.prompt) ?? ""),
      attachments: s.attachments ?? [],
      status: "running",
      closed: false,
      generations: [],
      subagents: [],
      compactions: [],
      events: [],
      metadata: { ...this.opts.metadata, ...s.metadata },
    };
    if (s.model) draft.model = s.model;
    const cwd = this.opts.cwd ?? process.cwd();
    if (cwd) draft.cwd = cwd;
    if (this.opts.userId) draft.userId = this.opts.userId;
    if (this.identity) draft.identity = this.identity;
    const turn = new TurnHandle(this, s.sessionId ?? this.defaultSession, s.key ?? randomUUID(), draft);
    this.open.add(turn);
    this.hookExit();
    this.changed(turn);
    return turn;
  }

  /** Called after every mutation. Stream mode schedules a coalesced write. */
  changed(turn: TurnHandle): void {
    if (this.mode === "stream" && this.cfg.enabled) this.enqueue(turn);
  }

  finish(turn: TurnHandle): Promise<void> {
    this.open.delete(turn);
    if (!this.cfg.enabled) return Promise.resolve();
    return this.enqueue(turn, true);
  }

  settled(turn: TurnHandle): Promise<void> {
    return this.chains.get(turn)?.running ?? Promise.resolve();
  }

  /** Ends every open turn (process shutdown) and waits for all writes. */
  async shutdown(status: TurnStatus = "interrupted"): Promise<void> {
    await Promise.all([...this.open].map((t) => t.end({ status })));
    await Promise.all([...this.chains.values()].map((c) => c.running));
  }

  report(line: string): void {
    logLine(this.cfg, `${this.agent} sdk ${line}`);
  }

  private enqueue(turn: TurnHandle, final = false): Promise<void> {
    let chain = this.chains.get(turn);
    if (!chain) {
      chain = { running: Promise.resolve(), queued: false };
      this.chains.set(turn, chain);
    }
    // A write that has not started yet will snapshot the latest state anyway.
    if (chain.queued && !final) return chain.running;
    const c = chain;
    c.queued = true;
    const write = async (): Promise<void> => {
      c.queued = false;
      const t0 = performance.now();
      try {
        const summary = await this.transport.ship(this.agent, turn.sessionId, turn.key, turn.draft);
        if (turn.isEnded || this.mode === "stop") this.report(`${this.mode} ok ${(performance.now() - t0).toFixed(1)}ms session=${turn.sessionId} ${summary}`);
      } catch (err) {
        this.report(`${this.mode} error session=${turn.sessionId} ${errorMessage(err)}`);
      }
    };
    const running = c.running.then(write);
    c.running = running;
    void running.then(() => {
      if (c.running === running && turn.isEnded) this.chains.delete(turn);
    });
    return running;
  }

  /** Turns the process leaves open are closed as interrupted, so stop mode never loses them. */
  private hookExit(): void {
    if (this.exitHooked) return;
    this.exitHooked = true;
    process.once("beforeExit", () => {
      if (this.open.size > 0) void this.shutdown("interrupted");
    });
  }
}
