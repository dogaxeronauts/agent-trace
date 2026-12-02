import { AgentTraceCallbackHandler } from "../../../src/adapters/langchain.js";
import { HttpTransport } from "../../../src/sdk/wire.js";
import { Tracer, type TraceTransport, type TracerOptions, type TurnHandle, type TurnStart } from "../../../src/sdk/tracer.js";
import { settingsKey, type TraceSettings } from "./settings.js";

/** Agent name of every n8n trace: sessions land in `n8n-<session>.atf`. */
export const AGENT = "n8n";

/**
 * A Tracer that remembers the turn it opened for each key, so the node can
 * wait for a turn's final write before n8n moves on (or the CLI exits).
 */
export class N8nTracer extends Tracer {
  private readonly turns = new Map<string, TurnHandle>();
  private readonly notes = new Map<string, Record<string, unknown>>();

  /** Metadata for the turn that will open under `key` (workflow, execution, agent node). */
  annotate(key: string, metadata: Record<string, unknown>): void {
    this.notes.set(key, metadata);
  }

  override startTurn(s: TurnStart): TurnHandle {
    const note = s.key !== undefined ? this.notes.get(s.key) : undefined;
    if (s.key !== undefined) this.notes.delete(s.key);
    const turn = super.startTurn(note ? { ...s, metadata: { ...note, ...s.metadata } } : s);
    this.turns.set(turn.key, turn);
    return turn;
  }

  /** Resolves once the turn's last write finished (or at once if unknown). Never rejects. */
  async flush(key: string, timeoutMs: number): Promise<void> {
    const turn = this.turns.get(key);
    if (!turn) return;
    if (turn.isEnded) this.turns.delete(key);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref();
    });
    try {
      await Promise.race([this.settled(turn).catch(() => undefined), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  get openTurns(): number {
    let n = 0;
    for (const t of this.turns.values()) if (!t.isEnded) n++;
    return n;
  }
}

export interface Traced {
  tracer: N8nTracer;
  handler: AgentTraceCallbackHandler;
}

interface Entry extends Traced {
  lastUsed: number;
}

export type TransportFactory = (settings: TraceSettings) => TraceTransport | undefined;

const httpTransport: TransportFactory = (s) => (s.target !== undefined ? new HttpTransport(s.target) : undefined);

/**
 * One tracer + LangChain handler per (settings, session). Sharing them across
 * executions of the same chat session keeps the handler's "history already
 * stored" counter, so each turn stores only its new messages — exactly what
 * the Claude / Cursor hooks do.
 */
export class TracerPool {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly transportFor: TransportFactory = httpTransport,
    private readonly maxIdle = 64,
    private readonly idleMs = 60 * 60_000,
  ) {}

  get(settings: TraceSettings, sessionId: string): Traced {
    const key = `${settingsKey(settings)}\u0000${sessionId}`;
    let e = this.entries.get(key);
    if (!e) {
      const transport = this.transportFor(settings);
      const opts: TracerOptions = { agent: AGENT, sessionId, mode: settings.mode, identity: settings.identity, metadata: { integration: "n8n" } };
      if (transport) opts.transport = transport;
      const tracer = new N8nTracer(opts);
      e = { tracer, handler: new AgentTraceCallbackHandler({ langgraph: tracer, langchain: tracer }), lastUsed: Date.now() };
      this.entries.set(key, e);
      this.evict();
    }
    e.lastUsed = Date.now();
    return e;
  }

  /** Drops long-idle entries without open turns once the pool grows past its soft cap. */
  private evict(): void {
    if (this.entries.size <= this.maxIdle) return;
    const cutoff = Date.now() - this.idleMs;
    for (const [k, e] of this.entries) if (e.lastUsed < cutoff && e.tracer.openTurns === 0) this.entries.delete(k);
  }
}
