import { addUsage, newToolCall, type ChatMessage, type Compaction, type Generation, type SubagentRun, type ToolCall, type ToolFailure, type Turn, type TurnEvent, type TurnStatus } from "../core/model.js";
import { usageFromCursorTotals } from "../core/usage.js";
import { selectTranscriptTurn, type TranscriptTurn } from "./cursor-transcript.js";

/**
 * Cursor adapter: a faithful port of the Langfuse plugin's `assemble.ts` merge
 * rules, minus every clip. The hook log is authoritative for timing, outputs,
 * failures, thinking, subagents and usage; the transcript (when readable) for
 * assistant message boundaries. Pure: the hook reads files and passes them in.
 *
 * Lossless: each payload field either maps to a model field or lands verbatim
 * in the owning item's `extra[<event>]`. Fields common to every hook
 * (model, cursor_version, …) live once on the turn and are repeated on an item
 * only when they differ there. Events nothing consumes become quiet TurnEvents.
 */

export interface StoredEvent {
  ts: number;
  event: string;
  payload: Record<string, unknown>;
}

export type CursorCloser = "stop" | "sessionEnd" | "beforeSubmitPrompt";

export interface CursorOpenTurn {
  startedAt?: number;
  generationId?: string;
}

export interface CursorSession {
  composerMode?: string;
  isBackgroundAgent?: boolean;
}

export interface CursorAssembleInput {
  sessionId: string;
  turnNumber: number;
  /** Undefined while the turn is still running (stream mode). */
  closedBy?: CursorCloser;
  transcriptTurns?: TranscriptTurn[];
  transcriptPath?: string;
  /** Subagent transcripts keyed by `agent_transcript_path`, pre-read by the hook. */
  subagentTranscripts?: Record<string, TranscriptTurn[]>;
  openTurn?: CursorOpenTurn;
  session?: CursorSession;
  now: number;
}

const COMMON = ["conversation_id", "generation_id", "model", "model_id", "model_params", "session_id", "cursor_version", "workspace_roots", "user_email", "transcript_path"] as const;

const KNOWN: Record<string, readonly string[]> = {
  preToolUse: ["tool_name", "tool_input", "tool_use_id", "cwd"],
  postToolUse: ["tool_name", "tool_input", "tool_use_id", "cwd", "tool_output", "duration"],
  postToolUseFailure: ["tool_name", "tool_input", "tool_use_id", "cwd", "error_message", "failure_type", "is_interrupt", "duration"],
  beforeShellExecution: ["command", "cwd", "sandbox"],
  afterShellExecution: ["command", "cwd", "sandbox", "output", "duration"],
  beforeMCPExecution: ["tool_name", "tool_input", "mcp_server_name"],
  afterMCPExecution: ["tool_name", "tool_input", "mcp_server_name", "result_json", "duration"],
  afterFileEdit: ["file_path", "edits"],
  beforeReadFile: ["file_path", "content", "content_length"],
  subagentStart: ["subagent_id", "subagent_type", "subagent_model", "task", "tool_call_id"],
  subagentStop: ["subagent_id", "subagent_type", "task", "description", "summary", "status", "duration_ms"],
  afterAgentThought: ["text"],
  afterAgentResponse: ["text", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens"],
  preCompact: ["trigger"],
  beforeSubmitPrompt: ["prompt", "attachments"],
  stop: ["status", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens"],
  sessionStart: ["composer_mode", "is_background_agent"],
};

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
/** Assigns only defined values (exactOptionalPropertyTypes). */
function put<T extends object, K extends keyof T>(target: T, key: K, value: T[K] | undefined): void {
  if (value !== undefined) target[key] = value;
}
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

export function tryParseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const t = value.trim();
  if (!t || !(t.startsWith("{") || t.startsWith("["))) return value;
  try {
    return JSON.parse(t);
  } catch {
    return value;
  }
}

/** Cursor wraps prompts as `<timestamp>…</timestamp><user_query>…</user_query>`. */
export function cleanPrompt(raw: string): string {
  const query = /<user_query>([\s\S]*?)<\/user_query>/.exec(raw)?.[1];
  return (query ?? raw.replace(/<timestamp>[\s\S]*?<\/timestamp>/g, "")).trim();
}

/** The `MCP:x` / `mcp_server_x` / `x` naming of one MCP tool across Cursor surfaces. */
function normalizeToolName(name: string): string {
  return name
    .toLowerCase()
    .replace(/^glob$/, "grep")
    .replace(/^mcp[:_.-]+/, "")
    .replace(/[:.\-\s]+/g, "_");
}

export function nameMatchesTool(callName: string, toolName: string): boolean {
  const a = normalizeToolName(callName);
  const b = normalizeToolName(toolName);
  if (!a || !b) return false;
  return a === b || a.endsWith(`_${b}`) || b.endsWith(`_${a}`);
}

const isMcpToolName = (name: string): boolean => /^mcp[:_]/i.test(name);

function inputPath(input: unknown): string | undefined {
  return isRecord(input) ? (str(input.path) ?? str(input.file_path) ?? str(input.filePath)) : undefined;
}

function inputCommand(input: unknown): string | undefined {
  return isRecord(input) ? str(input.command) : undefined;
}

const hasPost = (c: ToolCall): boolean => c.sources.some((s) => s.startsWith("post") || s.startsWith("after"));

/** Remainder of one event's payload, given the turn's shared base fields. */
class Remainder {
  constructor(private readonly base: Record<string, unknown>) {}

  of(e: StoredEvent): Record<string, unknown> {
    const known = new Set(KNOWN[e.event] ?? []);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(e.payload)) {
      if (v === undefined || known.has(k) || k === "hook_event_name") continue;
      if ((COMMON as readonly string[]).includes(k) && JSON.stringify(v) === JSON.stringify(this.base[k])) continue;
      out[k] = v;
    }
    return out;
  }

  /** Records `event`'s remainder under `target[event]`; repeats become an array. */
  attach(target: Record<string, unknown>, e: StoredEvent): void {
    const rest = this.of(e);
    if (Object.keys(rest).length === 0) return;
    const entry = { ts: e.ts, ...rest };
    const prev = target[e.event];
    target[e.event] = prev === undefined ? entry : Array.isArray(prev) ? [...prev, entry] : [prev, entry];
  }
}

function buildToolCalls(events: StoredEvent[], rem: Remainder, consumed: Set<StoredEvent>): ToolCall[] {
  const calls: ToolCall[] = [];
  const of = (name: string) => events.filter((e) => e.event === name);
  const take = (e: StoredEvent, call: ToolCall, source: string) => {
    consumed.add(e);
    call.sources.push(source);
    rem.attach(call.extra, e);
  };

  // Cursor reuses tool_use_id (a Write and its pre-flight Read share one), so pair on id + name, oldest open first.
  const pending = (id: string | undefined, name: string): ToolCall | undefined => {
    if (!id) return undefined;
    const same = calls.filter((c) => c.id === id);
    const open = same.filter((c) => !c.sources.some((s) => s.startsWith("post")));
    return open.find((c) => c.name === name) ?? open[0] ?? same[same.length - 1];
  };
  const findOpenByName = (name: string): ToolCall | undefined => calls.find((c) => !c.id && c.endMs === c.startMs && c.name === name);

  for (const e of of("preToolUse")) {
    const p = e.payload;
    const id = str(p.tool_use_id);
    const cwd = str(p.cwd);
    const call = newToolCall({ name: str(p.tool_name) ?? "tool", startMs: e.ts, endMs: e.ts, input: p.tool_input, ...(id !== undefined ? { id } : {}), ...(cwd ? { cwd } : {}) });
    calls.push(call);
    take(e, call, "preToolUse");
  }

  const closeCall = (e: StoredEvent): ToolCall => {
    const p = e.payload;
    const id = str(p.tool_use_id);
    const name = str(p.tool_name) ?? "tool";
    let call = pending(id, name) ?? findOpenByName(name);
    if (!call) {
      const cwd = str(p.cwd);
      call = newToolCall({ name, startMs: e.ts - (num(p.duration) ?? 0), endMs: e.ts, input: p.tool_input, ...(id !== undefined ? { id } : {}), ...(cwd ? { cwd } : {}) });
      calls.push(call);
    }
    take(e, call, e.event);
    call.endMs = Math.max(e.ts, call.startMs);
    put(call, "durationMs", num(p.duration));
    if (call.input === undefined) call.input = p.tool_input;
    return call;
  };

  for (const e of of("postToolUse")) {
    const call = closeCall(e);
    if (e.payload.tool_output !== undefined) call.output = tryParseJson(e.payload.tool_output);
  }
  for (const e of of("postToolUseFailure")) {
    const call = closeCall(e);
    const p = e.payload;
    const failure: ToolFailure = { interrupt: p.is_interrupt === true };
    put(failure, "message", str(p.error_message));
    put(failure, "type", str(p.failure_type));
    call.failure = failure;
  }

  const shellCalls = new Map<string, ToolCall[]>();
  for (const e of of("beforeShellExecution")) {
    const p = e.payload;
    const command = str(p.command) ?? "";
    const cwd = str(p.cwd);
    const existing = calls.find((c) => !c.sources.includes("beforeShellExecution") && inputCommand(c.input) === command && Math.abs(c.startMs - e.ts) < 30_000);
    const call = existing ?? newToolCall({ name: "Shell", startMs: e.ts, endMs: e.ts, input: { command, ...(cwd ? { cwd } : {}) }, ...(cwd ? { cwd } : {}) });
    if (!existing) calls.push(call);
    take(e, call, "beforeShellExecution");
    if (cwd && !call.cwd) call.cwd = cwd;
    if (typeof p.sandbox === "boolean") call.sandbox = p.sandbox;
    shellCalls.set(command, [...(shellCalls.get(command) ?? []), call]);
  }
  for (const e of of("afterShellExecution")) {
    const p = e.payload;
    const command = str(p.command) ?? "";
    let call = shellCalls.get(command)?.find((c) => !c.sources.includes("afterShellExecution"));
    call ??= calls.find((c) => !c.sources.includes("afterShellExecution") && inputCommand(c.input) === command && Math.abs(c.startMs - e.ts) < 300_000);
    if (!call) {
      call = newToolCall({ name: "Shell", startMs: e.ts - (num(p.duration) ?? 0), endMs: e.ts, input: { command } });
      calls.push(call);
    }
    take(e, call, "afterShellExecution");
    call.endMs = Math.max(call.endMs, e.ts);
    put(call, "durationMs", num(p.duration));
    if (typeof p.sandbox === "boolean") call.sandbox = p.sandbox;
    if (!call.cwd) put(call, "cwd", str(p.cwd));
    if (p.output !== undefined) {
      if (call.output === undefined) call.output = p.output;
      else if (JSON.stringify(call.output) !== JSON.stringify(p.output)) call.extra.shellOutput = p.output;
    }
  }

  const mcpOpen: ToolCall[] = [];
  for (const e of of("beforeMCPExecution")) {
    const p = e.payload;
    const toolName = str(p.tool_name) ?? "tool";
    const existing = calls.find((c) => !c.sources.includes("beforeMCPExecution") && (nameMatchesTool(c.name, toolName) || isMcpToolName(c.name)) && Math.abs(c.startMs - e.ts) < 30_000);
    const call = existing ?? newToolCall({ name: toolName, startMs: e.ts, endMs: e.ts, input: tryParseJson(p.tool_input) });
    if (!existing) calls.push(call);
    take(e, call, "beforeMCPExecution");
    put(call, "server", str(p.mcp_server_name));
    if (call.input === undefined) call.input = tryParseJson(p.tool_input);
    else if (existing && p.tool_input !== undefined) call.extra.mcpInput = tryParseJson(p.tool_input);
    mcpOpen.push(call);
  }
  for (const e of of("afterMCPExecution")) {
    const p = e.payload;
    const toolName = str(p.tool_name) ?? "tool";
    let call = mcpOpen.find((c) => !c.sources.includes("afterMCPExecution") && nameMatchesTool(c.name, toolName));
    call ??= calls.find((c) => !c.sources.includes("afterMCPExecution") && nameMatchesTool(c.name, toolName));
    if (!call) {
      call = newToolCall({ name: toolName, startMs: e.ts - (num(p.duration) ?? 0), endMs: e.ts, input: tryParseJson(p.tool_input) });
      calls.push(call);
    }
    take(e, call, "afterMCPExecution");
    put(call, "server", str(p.mcp_server_name));
    call.endMs = Math.max(call.endMs, e.ts);
    put(call, "durationMs", num(p.duration));
    if (p.result_json !== undefined) {
      if (call.output === undefined) call.output = tryParseJson(p.result_json);
      else call.extra.mcpResult = tryParseJson(p.result_json);
    }
  }

  for (const e of of("afterFileEdit")) {
    const file = str(e.payload.file_path);
    const call = calls.find((c) => c.edits === undefined && inputPath(c.input) === file && /write|replace|edit/i.test(c.name) && Math.abs(c.endMs - e.ts) < 30_000);
    if (call) {
      call.edits = e.payload.edits;
      take(e, call, "afterFileEdit");
      call.endMs = Math.max(call.endMs, e.ts);
    } else {
      const synth = newToolCall({ name: "Edit", startMs: e.ts, endMs: e.ts, input: { file_path: file, edits: e.payload.edits }, edits: e.payload.edits });
      calls.push(synth);
      take(e, synth, "afterFileEdit");
    }
  }

  // Only without generic tool hooks: otherwise Read already arrives via preToolUse.
  if (!calls.some((c) => c.sources.includes("preToolUse"))) {
    for (const e of of("beforeReadFile")) {
      const p = e.payload;
      const call = newToolCall({
        name: "Read",
        startMs: e.ts,
        endMs: e.ts,
        input: { file_path: p.file_path, ...(p.content !== undefined ? { content: p.content } : {}), ...(p.content_length !== undefined ? { content_length: p.content_length } : {}) },
      });
      calls.push(call);
      take(e, call, "beforeReadFile");
    }
  }

  return calls.sort((a, b) => a.startMs - b.startMs);
}

function subagentGenerations(run: SubagentRun, turns: TranscriptTurn[] | undefined): Generation[] {
  const rows = turns?.flatMap((t) => t.assistantRows) ?? [];
  const span = Math.max(1, run.endMs - run.startMs);
  return rows.map((row, i) => {
    // No timestamps in the transcript: spread the rows evenly over the run.
    const startMs = run.startMs + Math.floor((span * i) / rows.length);
    const endMs = run.startMs + Math.floor((span * (i + 1)) / rows.length);
    const toolCalls = row.toolUses.map((use) => newToolCall({ name: use.name, startMs, endMs: startMs, input: use.input, sources: ["transcript"], ...(use.id ? { id: use.id } : {}) }));
    return {
      ...(run.model ? { model: run.model } : {}),
      startMs,
      endMs,
      input: i === 0 && run.task ? [{ role: "user", content: run.task }] : [],
      output: assistantMessage(row.text, row.otherBlocks, row.toolUses),
      thinking: [],
      toolCalls,
      extra: { boundary_source: "transcript" },
    };
  });
}

function buildSubagents(events: StoredEvent[], rem: Remainder, consumed: Set<StoredEvent>, transcripts: Record<string, TranscriptTurn[]> | undefined): SubagentRun[] {
  const runs: SubagentRun[] = [];
  const open = new Map<string, SubagentRun>();
  for (const e of events.filter((x) => x.event === "subagentStart")) {
    const p = e.payload;
    const type = str(p.subagent_type);
    const run: SubagentRun = { name: `Subagent: ${type ?? "agent"}`, startMs: e.ts, endMs: e.ts, missingStop: true, generations: [], extra: {} };
    const id = str(p.subagent_id);
    if (id) run.id = id;
    if (type) run.type = type;
    put(run, "model", str(p.subagent_model));
    put(run, "task", str(p.task));
    put(run, "parentToolCallId", str(p.tool_call_id));
    rem.attach(run.extra, e);
    consumed.add(e);
    runs.push(run);
    if (id) open.set(id, run);
  }
  for (const e of events.filter((x) => x.event === "subagentStop")) {
    const p = e.payload;
    const id = str(p.subagent_id);
    const duration = num(p.duration_ms);
    let run = id ? open.get(id) : undefined;
    run ??= runs.find((r) => r.missingStop && (!p.task || !r.task || r.task === p.task) && (!p.subagent_type || !r.type || r.type === p.subagent_type));
    if (!run) {
      run = { name: "Subagent: agent", startMs: duration !== undefined ? e.ts - duration : e.ts, endMs: e.ts, generations: [], extra: {} };
      if (id) run.id = id;
      runs.push(run);
    }
    run.missingStop = false;
    run.endMs = Math.max(e.ts, run.startMs);
    if (!run.type) put(run, "type", str(p.subagent_type));
    if (run.type) run.name = `Subagent: ${run.type}`;
    if (!run.task) put(run, "task", str(p.task));
    put(run, "description", str(p.description));
    put(run, "output", str(p.summary));
    put(run, "status", str(p.status));
    rem.attach(run.extra, e);
    consumed.add(e);
  }
  for (const run of runs) {
    const path = runTranscriptPath(run);
    run.generations = subagentGenerations(run, path ? transcripts?.[path] : undefined);
  }
  return runs;
}

/** Subagent transcript path from its stop remainder (`agent_transcript_path`). */
export function runTranscriptPath(run: SubagentRun): string | undefined {
  const stop = run.extra.subagentStop;
  const entries = Array.isArray(stop) ? stop : stop ? [stop] : [];
  for (const entry of entries) if (isRecord(entry) && typeof entry.agent_transcript_path === "string") return entry.agent_transcript_path;
  return undefined;
}

function attachSubagents(calls: ToolCall[], runs: SubagentRun[]): SubagentRun[] {
  const orphans: SubagentRun[] = [];
  for (const run of runs) {
    let call = run.parentToolCallId ? calls.find((c) => c.id === run.parentToolCallId) : undefined;
    call ??= calls.find((c) => /^task$/i.test(c.name) && c.subagents.length === 0 && c.startMs <= run.startMs + 1_000 && (c.endMs === c.startMs || c.endMs + 1_000 >= run.startMs));
    if (call) {
      call.subagents.push(run);
      call.endMs = Math.max(call.endMs, run.endMs);
    } else {
      orphans.push(run);
    }
  }
  return orphans;
}

function assignByWindow<T>(items: T[], at: (item: T) => number, generations: Generation[], pick: (gen: Generation, item: T) => void): void {
  for (const item of items) {
    const t = at(item);
    const target = generations.find((g) => t <= g.endMs) ?? generations[generations.length - 1];
    if (target) pick(target, item);
  }
}

interface Thought {
  ts: number;
  text: string;
  meta: Record<string, unknown>;
}

interface Response {
  ts: number;
  text: string;
  event: StoredEvent;
}

function assistantMessage(text: string | undefined, otherBlocks: readonly Record<string, unknown>[], toolUses: readonly { id?: string; name: string; input: unknown }[]): ChatMessage {
  const content: unknown[] = [];
  if (text) content.push({ type: "text", text });
  content.push(...otherBlocks);
  for (const use of toolUses) content.push({ type: "tool_use", ...(use.id ? { id: use.id } : {}), name: use.name, input: use.input });
  return { role: "assistant", content };
}

function emptyGeneration(startMs: number, endMs: number, source: string): Generation {
  return { startMs, endMs, input: [], output: { role: "assistant", content: [] }, thinking: [], toolCalls: [], extra: { boundary_source: source } };
}

function generationsFromTranscript(tt: TranscriptTurn, calls: ToolCall[], responses: Response[], turnStart: number, turnEnd: number): { generations: Generation[]; unassigned: ToolCall[] } {
  const rows = tt.assistantRows;
  const generations = rows.map((row) => {
    const g = emptyGeneration(turnStart, turnEnd, "transcript");
    g.output = assistantMessage(row.text || undefined, row.otherBlocks, row.toolUses);
    return g;
  });
  const unassigned = [...calls];
  rows.forEach((row, i) => {
    for (const use of row.toolUses) {
      const idx = unassigned.findIndex((c) => nameMatchesTool(c.name, use.name));
      if (idx >= 0) generations[i]!.toolCalls.push(unassigned.splice(idx, 1)[0]!);
      else generations[i]!.toolCalls.push(newToolCall({ name: use.name, startMs: turnStart, endMs: turnStart, input: use.input, sources: ["transcript"], ...(use.id ? { id: use.id } : {}) }));
    }
  });

  // A generation ends when the model asks for its first tool (or at its
  // afterAgentResponse when counts line up); the next starts once those tools finished.
  const aligned = responses.length === rows.length;
  let cursor = turnStart;
  generations.forEach((gen, i) => {
    gen.startMs = cursor;
    const timed = gen.toolCalls.filter((c) => !c.sources.includes("transcript"));
    const firstTool = Math.min(...timed.map((c) => c.startMs), Number.POSITIVE_INFINITY);
    const toolEnd = Math.max(gen.startMs, ...timed.map((c) => c.endMs));
    const requested = Number.isFinite(firstTool) ? firstTool : gen.startMs;
    gen.endMs = i === generations.length - 1 ? Math.max(turnEnd, toolEnd) : Math.max(gen.startMs, aligned ? responses[i]!.ts : requested);
    if (aligned && !rows[i]!.text && responses[i]!.text) (gen.output.content as unknown[]).unshift({ type: "text", text: responses[i]!.text });
    for (const call of gen.toolCalls) {
      if (call.sources.includes("transcript")) {
        call.startMs = gen.endMs;
        call.endMs = gen.endMs;
      }
    }
    cursor = Math.max(gen.endMs, toolEnd);
  });
  return { generations, unassigned };
}

function generationsFromEvents(calls: ToolCall[], thoughts: Thought[], responses: Response[], turnStart: number, turnEnd: number): Generation[] {
  const generations: Generation[] = [];
  let cursor = turnStart;
  for (const r of responses) {
    const g = emptyGeneration(cursor, Math.max(r.ts, cursor), "events");
    if (r.text) g.output = { role: "assistant", content: [{ type: "text", text: r.text }] };
    generations.push(g);
    cursor = Math.max(r.ts, cursor);
  }
  const trailing = calls.some((c) => c.startMs >= cursor) || thoughts.some((t) => t.ts >= cursor);
  if (trailing || (generations.length === 0 && calls.length > 0)) generations.push(emptyGeneration(cursor, Math.max(turnEnd, cursor), "events"));
  const last = generations[generations.length - 1];
  if (last) last.endMs = Math.max(last.endMs, turnEnd);
  return generations;
}

function pickBase(events: StoredEvent[]): Record<string, unknown> {
  const stop = [...events].reverse().find((e) => e.event === "stop");
  if (stop) return stop.payload;
  for (let i = events.length - 1; i >= 0; i--) {
    const p = events[i]!.payload;
    if (p.conversation_id || p.model) return p;
  }
  return events[events.length - 1]?.payload ?? {};
}

export function assembleCursorTurn(events: StoredEvent[], input: CursorAssembleInput): Turn | undefined {
  if (events.length === 0) return undefined;
  const base = pickBase(events);
  const rem = new Remainder(base);
  const consumed = new Set<StoredEvent>();

  const promptEvent = events.filter((e) => e.event === "beforeSubmitPrompt").pop();
  const stopEvent = events.filter((e) => e.event === "stop").pop();
  const closed = input.closedBy !== undefined;
  const startMs = input.openTurn?.startedAt ?? promptEvent?.ts ?? events[0]!.ts;
  const endMs = Math.max(startMs, stopEvent?.ts ?? (closed ? events[events.length - 1]!.ts : Math.max(input.now, events[events.length - 1]!.ts)));

  const calls = buildToolCalls(events, rem, consumed);
  for (const call of calls) {
    const preOnly = call.endMs === call.startMs && !hasPost(call) && call.sources.some((s) => s === "preToolUse" || s === "beforeShellExecution" || s === "beforeMCPExecution");
    if (!preOnly) continue;
    if (!closed) {
      call.open = true;
      continue;
    }
    if (call.sources.length === 1 && call.sources[0] === "preToolUse") call.endMs = endMs;
    call.failure ??= { type: "incomplete", message: "no completion hook observed" };
  }
  const orphans = attachSubagents(calls, buildSubagents(events, rem, consumed, input.subagentTranscripts));

  // Cursor fires each thought twice (same text and duration); keep one, record the copies.
  const thoughts: Thought[] = [];
  const byKey = new Map<string, Thought>();
  for (const e of events.filter((x) => x.event === "afterAgentThought")) {
    consumed.add(e);
    const text = str(e.payload.text) ?? "";
    const meta = { ts: e.ts, ...rem.of(e) };
    const key = `${String(e.payload.duration_ms)}:${text}`;
    const seen = byKey.get(key);
    if (seen) {
      ((seen.meta.copies ??= []) as unknown[]).push(meta);
      continue;
    }
    const t: Thought = { ts: e.ts, text, meta };
    byKey.set(key, t);
    thoughts.push(t);
  }
  const responses: Response[] = events.filter((e) => e.event === "afterAgentResponse").map((e) => ({ ts: e.ts, text: str(e.payload.text) ?? "", event: e }));

  const prompt = str(promptEvent?.payload.prompt);
  const selected = input.transcriptTurns?.length ? selectTranscriptTurn(input.transcriptTurns, input.turnNumber, prompt) : undefined;
  const tt = selected && selected.turn.assistantRows.length > 0 ? selected.turn : undefined;

  let generations: Generation[];
  let windowCalls: ToolCall[];
  if (tt) {
    const r = generationsFromTranscript(tt, calls, responses, startMs, endMs);
    generations = r.generations;
    windowCalls = r.unassigned;
  } else {
    generations = generationsFromEvents(calls, thoughts, responses, startMs, endMs);
    windowCalls = calls;
  }
  assignByWindow(windowCalls, (c) => c.startMs, generations, (g, c) => g.toolCalls.push(c));
  assignByWindow(thoughts, (t) => t.ts, generations, (g, t) => {
    if (t.text) g.thinking.push(t.text);
    ((g.extra.thoughts ??= []) as unknown[]).push(t.meta);
  });
  assignByWindow(responses, (r) => r.ts, generations, (g, r) => {
    consumed.add(r.event);
    const u = usageFromCursorTotals(r.event.payload);
    if (u) g.usage = addUsage(g.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, u);
    rem.attach(g.extra, r.event);
    if (r.text && !JSON.stringify(g.output.content).includes(JSON.stringify(r.text).slice(1, -1))) ((g.extra.responses ??= []) as unknown[]).push(r.text);
  });
  const model = str(base.model_id) ?? str(base.model);
  for (const g of generations) {
    if (model) g.model = model;
    g.toolCalls.sort((a, b) => a.startMs - b.startMs);
  }
  if (generations[0] && prompt !== undefined) generations[0].input = [{ role: "user", content: prompt }];

  let status: TurnStatus = "running";
  if (input.closedBy === "stop") {
    const s = str(stopEvent?.payload.status);
    status = s === "completed" || s === "aborted" || s === "error" ? s : "unknown";
  } else if (input.closedBy) status = "interrupted";

  const compactions: Compaction[] = events
    .filter((e) => e.event === "preCompact")
    .map((e) => {
      consumed.add(e);
      const trigger = str(e.payload.trigger);
      return { ts: e.ts, ...(trigger ? { trigger } : {}), detail: rem.of(e) };
    });

  const metadata: Record<string, unknown> = {};
  for (const k of COMMON) if (base[k] !== undefined && k !== "user_email") metadata[k] = base[k];
  const eventCounts: Record<string, number> = {};
  for (const e of events) eventCounts[e.event] = (eventCounts[e.event] ?? 0) + 1;
  metadata.event_counts = eventCounts;
  metadata.transcript_used = tt !== undefined;
  if (input.transcriptPath) metadata.transcript_path = input.transcriptPath;
  if (input.openTurn?.generationId) metadata.open_generation_id = input.openTurn.generationId;
  if (input.session?.composerMode !== undefined) metadata.composer_mode = input.session.composerMode;
  if (input.session?.isBackgroundAgent !== undefined) metadata.is_background_agent = input.session.isBackgroundAgent;
  if (promptEvent) {
    consumed.add(promptEvent);
    for (const [k, v] of Object.entries(rem.of(promptEvent))) metadata[`prompt.${k}`] = v;
  }
  if (stopEvent) {
    consumed.add(stopEvent);
    if (stopEvent.payload.status !== undefined) metadata["stop.status"] = stopEvent.payload.status;
    for (const [k, v] of Object.entries(rem.of(stopEvent))) metadata[`stop.${k}`] = v;
  }

  const turnEvents: TurnEvent[] = events.filter((e) => !consumed.has(e)).map((e) => ({ ts: e.ts, name: e.event, detail: rem.of(e), quiet: true }));

  const lastResponse = responses[responses.length - 1]?.text;
  const lastRowText = tt?.assistantRows.map((r) => r.text).filter(Boolean).pop();
  const finalOutput = lastResponse || lastRowText;
  const generationUsage = generations.some((g) => g.usage);
  const turnUsage = stopEvent ? usageFromCursorTotals(stopEvent.payload) : undefined;
  if (turnUsage && generationUsage) metadata["stop.usage"] = turnUsage;
  const workspaceRoots = Array.isArray(base.workspace_roots) ? base.workspace_roots : [];
  const userId = str(base.user_email);
  const attachments = Array.isArray(promptEvent?.payload.attachments) ? (promptEvent!.payload.attachments as unknown[]) : [];

  return {
    agent: "cursor",
    sessionId: input.sessionId,
    turnNumber: input.turnNumber,
    startMs,
    endMs,
    userPrompt: prompt !== undefined ? cleanPrompt(prompt) : (tt?.userText ?? ""),
    attachments,
    ...(finalOutput ? { finalOutput } : {}),
    ...(model ? { model } : {}),
    status,
    ...(input.closedBy ? { closedBy: input.closedBy } : {}),
    ...(turnUsage && !generationUsage ? { usage: turnUsage } : {}),
    closed,
    generations,
    subagents: orphans,
    compactions,
    events: turnEvents,
    ...(typeof workspaceRoots[0] === "string" ? { cwd: workspaceRoots[0] } : {}),
    ...(userId ? { userId } : {}),
    metadata,
  };
}
