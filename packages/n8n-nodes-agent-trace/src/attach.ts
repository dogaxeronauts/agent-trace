import { errorMessage } from "../../../src/sdk/tracer.js";
import { AGENT, TracerPool } from "./pool.js";
import { ModelEventRouter, TraceRegistry, type ExecutionInfo } from "./registry.js";
import type { TraceSettings } from "./settings.js";

type Named = { name?: unknown };
interface CallbackManagerLike {
  handlers: Named[];
  addHandler(handler: unknown, inherit?: boolean): void;
  removeHandler(handler: unknown): void;
}

const isManager = (v: unknown): v is CallbackManagerLike =>
  v !== null && typeof v === "object" && Array.isArray((v as CallbackManagerLike).handlers) && typeof (v as CallbackManagerLike).addHandler === "function" && typeof (v as CallbackManagerLike).removeHandler === "function";

/**
 * Puts `router` on the model's own (local, non-inheritable) callbacks, ahead
 * of n8n's `N8nLlmTracing`. A router left there by an earlier run is replaced,
 * so a model instance never reports one call twice. Returns false when the
 * supplied object is not a LangChain model this node can observe.
 *
 * Order matters: LangChain calls handlers in list order, each synchronously up
 * to its first await, and `N8nLlmTracing.handleLLMEnd` replaces
 * `output.generations` with `{text, generationInfo}` copies, dropping the
 * message and its tool calls. Running first, the router sees the full reply.
 *
 * Some models rebuild themselves from their constructor fields when the agent
 * binds tools (`@langchain/openai` v1: `withConfig` = `new ChatOpenAI(this.fields)`),
 * so the router must also be in `fields.callbacks`, or the clone that actually
 * runs is untraced. The callbacks list is therefore edited in place (it is the
 * same array as `fields.callbacks`) and `fields` is kept in step.
 */
export function attachRouter(model: unknown, router: ModelEventRouter): boolean {
  if (model === null || typeof model !== "object") return false;
  const m = model as { callbacks?: unknown; fields?: unknown };
  const cbs = m.callbacks;
  const ours = (h: unknown): boolean => h !== null && typeof h === "object" && (h as Named).name === ModelEventRouter.NAME;
  if (cbs === undefined || cbs === null) {
    m.callbacks = [router];
  } else if (Array.isArray(cbs)) {
    const next: unknown[] = [router, ...cbs.filter((h) => !ours(h))];
    cbs.splice(0, cbs.length, ...next);
  } else if (isManager(cbs)) {
    for (const h of [...cbs.handlers]) if (ours(h)) cbs.removeHandler(h);
    cbs.addHandler(router, false);
    const i = cbs.handlers.indexOf(router);
    if (i > 0) cbs.handlers.unshift(...cbs.handlers.splice(i, 1));
  } else {
    return false;
  }
  const fields = m.fields;
  if (fields !== null && typeof fields === "object" && !Array.isArray(fields)) {
    const f = fields as { callbacks?: unknown };
    if (f.callbacks !== m.callbacks && (f.callbacks === undefined || f.callbacks === null || Array.isArray(f.callbacks))) f.callbacks = m.callbacks;
  }
  return true;
}

const envMs = (name: string, fallback: number): number => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

const LOG_PREFIX = "[agent-trace]";
let logSink: (line: string) => void = (line) => console.warn(`${LOG_PREFIX} ${line}`);

/** Lets the node route diagnostics to n8n's logger (last writer wins; lines never hold secrets). */
export function setLogSink(sink: (line: string) => void): void {
  logSink = sink;
}

const REGISTRY = Symbol.for("agent-trace.n8n.registry");

/**
 * The process-wide registry. Kept on `globalThis` so two copies of this
 * package (community install + custom folder) still share one run tree.
 */
export function registry(): TraceRegistry {
  const g = globalThis as unknown as Record<symbol, TraceRegistry | undefined>;
  g[REGISTRY] ??= new TraceRegistry(new TracerPool(), {
    idleMs: envMs("AGENT_TRACE_N8N_IDLE_MS", 10 * 60_000),
    flushMs: envMs("AGENT_TRACE_N8N_FLUSH_MS", 6_000),
    log: (line) => {
      try {
        logSink(line);
      } catch {
        // diagnostics must never fail a workflow
      }
    },
  });
  return g[REGISTRY];
}

export interface TraceRequest {
  model: unknown;
  agentNode: string;
  execution: ExecutionInfo;
}

/** Fail-open entry point: on any problem the model is returned untraced. */
export function traceModel(req: TraceRequest): { model: unknown; close?: () => Promise<void> } {
  try {
    const router = registry().router(req.execution, req.agentNode);
    if (!attachRouter(req.model, router)) return { model: req.model };
    return { model: req.model, close: () => router.close() };
  } catch (err) {
    logSink(`could not attach tracing: ${errorMessage(err)}`);
    return { model: req.model };
  }
}

export { AGENT };
export type { TraceSettings };
