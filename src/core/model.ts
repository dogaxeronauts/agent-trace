/**
 * Agent-neutral turn model. Adapters (Claude Code transcript, Cursor hook log)
 * produce a `Turn`; `project.ts` turns it into ATF spans. Nothing in here is
 * clipped: every field an adapter does not understand travels in `extra`.
 */

import type { Identity } from "../format/atf.js";

/**
 * Hook-based agents plus any framework traced through the SDK / collector
 * (`langgraph`, `n8n`, `openai-agents`, `crewai`, …). Agent names are validated
 * by `isAgentName` wherever they arrive from outside the process.
 */
export type AgentKind = "claude-code" | "cursor" | (string & {});

const AGENT_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function isAgentName(v: unknown): v is AgentKind {
  return typeof v === "string" && AGENT_NAME.test(v);
}

export type Level = "DEFAULT" | "WARNING" | "ERROR";

/** Exclusive token buckets: `input` excludes both cache buckets. */
export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ChatMessage {
  role: string;
  content: unknown;
}

export interface ToolFailure {
  message?: string;
  type?: string;
  interrupt?: boolean;
}

export interface ToolCall {
  /** Agent-side tool_use id, when the agent reports one. */
  id?: string;
  name: string;
  startMs: number;
  endMs: number;
  input: unknown;
  output?: unknown;
  /** Started but no completion observed yet. */
  open: boolean;
  failure?: ToolFailure;
  /** Set for tool results the agent itself flagged as an error (Claude `is_error`). */
  errorText?: string;
  server?: string;
  cwd?: string;
  sandbox?: boolean;
  durationMs?: number;
  edits?: unknown;
  /** Hook events / transcript sources merged into this call. */
  sources: string[];
  subagents: SubagentRun[];
  /** Unrecognised fields of every source event, verbatim. */
  extra: Record<string, unknown>;
}

export interface Generation {
  requestId?: string;
  model?: string;
  startMs: number;
  endMs: number;
  /** Messages added since the previous generation (delta, not full history). */
  input: ChatMessage[];
  output: ChatMessage;
  thinking: string[];
  usage?: Usage;
  toolCalls: ToolCall[];
  extra: Record<string, unknown>;
}

export interface SubagentRun {
  id?: string;
  type?: string;
  name: string;
  model?: string;
  startMs: number;
  endMs: number;
  task?: string;
  description?: string;
  output?: string;
  status?: string;
  missingStop?: boolean;
  /** Claude: id of the Agent/Task tool call that spawned it (attachment key). */
  parentToolCallId?: string;
  generations: Generation[];
  extra: Record<string, unknown>;
}

export interface Compaction {
  ts: number;
  trigger?: string;
  detail: Record<string, unknown>;
}

export interface TurnEvent {
  ts: number;
  name: string;
  detail: Record<string, unknown>;
  /** Bookkeeping records (mode switches, titles, snapshots): kept, but bundled on the root instead of one span each. */
  quiet?: boolean;
}

export type TurnStatus = "completed" | "aborted" | "error" | "interrupted" | "running" | "unknown";

export interface Turn {
  agent: AgentKind;
  sessionId: string;
  turnNumber: number;
  startMs: number;
  endMs: number;
  userPrompt: string;
  attachments: unknown[];
  finalOutput?: string;
  model?: string;
  status: TurnStatus;
  /** Which event closed the turn (Cursor: stop | sessionEnd | beforeSubmitPrompt). */
  closedBy?: string;
  /** Agent-reported turn totals, set only when generations carry no usage of their own (Cursor). */
  usage?: Usage;
  /** False while the turn is still running (stream mode before Stop). */
  closed: boolean;
  generations: Generation[];
  /** Subagents that could not be attached to a spawning tool call. */
  subagents: SubagentRun[];
  compactions: Compaction[];
  events: TurnEvent[];
  cwd?: string;
  userId?: string;
  identity?: Identity;
  metadata: Record<string, unknown>;
}

export function emptyUsage(): Usage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

export function addUsage(a: Usage, b: Usage | undefined): Usage {
  if (!b) return a;
  return { input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite };
}

export function newToolCall(init: Pick<ToolCall, "name" | "startMs" | "endMs" | "input"> & Partial<ToolCall>): ToolCall {
  return { open: false, sources: [], subagents: [], extra: {}, ...init };
}

/** Copies every key of `payload` not in `known` into `target` (lossless remainder). */
export function collectExtra(target: Record<string, unknown>, payload: Record<string, unknown>, known: ReadonlySet<string>, prefix = ""): void {
  for (const [k, v] of Object.entries(payload)) {
    if (known.has(k) || v === undefined) continue;
    const key = `${prefix}${k}`;
    if (!(key in target)) target[key] = v;
    else if (JSON.stringify(target[key]) !== JSON.stringify(v)) target[`${key}#${Object.keys(target).length}`] = v;
  }
}
