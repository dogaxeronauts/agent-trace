import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { newToolCall, type ChatMessage, type Compaction, type Generation, type SubagentRun, type ToolCall, type Turn, type TurnEvent } from "../core/model.js";
import { usageFromAnthropic, UsageLedger } from "../core/usage.js";

/**
 * Claude Code adapter. The transcript is the source of truth: it carries
 * timestamps, request ids, usage and every tool result. Hooks only tell us
 * *when* to read it and where the current turn starts (byte offset).
 *
 * Lossless: message content maps to generations/tool calls; every other field
 * of a line lands in the owning item's `extra` (assistant lines → `gen.extra.lines`,
 * tool results → `call.extra.toolUseResult` / `resultLines`). Fields common to the
 * session (cwd, version, gitBranch, …) live once on the turn. Lines nothing
 * understands become quiet TurnEvents, bundled on the root span.
 */

export type Line = Record<string, unknown> & { type?: string; timestamp?: string };

export interface TranscriptSlice {
  lines: Line[];
  nextOffset: number;
}

/** Reads complete lines from `offset`; a trailing partial line is left for the next read. */
export function readTranscript(path: string, offset = 0): TranscriptSlice {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (err) {
    // Claude Code creates the transcript lazily: SessionStart / the first prompt can fire before it exists.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { lines: [], nextOffset: offset };
    throw err;
  }
  try {
    const size = fstatSync(fd).size;
    const start = offset <= size ? offset : 0; // file replaced/truncated → restart
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    const end = buf.lastIndexOf(0x0a) + 1;
    const lines: Line[] = [];
    for (const raw of buf.subarray(0, end).toString("utf8").split("\n")) {
      if (!raw) continue;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) lines.push(parsed as Line);
      } catch {
        // malformed line: skip, never fail the hook
      }
    }
    return { lines, nextOffset: start + end };
  } finally {
    closeSync(fd);
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

function ts(line: Line): number | undefined {
  const t = typeof line.timestamp === "string" ? Date.parse(line.timestamp) : NaN;
  return Number.isFinite(t) ? t : undefined;
}

function message(line: Line): Record<string, unknown> {
  return isRecord(line.message) ? line.message : {};
}

function blocks(content: unknown): Array<Record<string, unknown>> {
  return Array.isArray(content) ? content.filter(isRecord) : [];
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  return blocks(content)
    .map((b) => (b.type === "text" && typeof b.text === "string" ? b.text : ""))
    .filter(Boolean)
    .join("\n");
}

/** Session-wide fields, stored once on the turn and repeated on a line only when they differ. */
const COMMON = ["sessionId", "cwd", "version", "gitBranch", "userType", "entrypoint", "slug"] as const;

/** A line minus `message.content` (captured elsewhere) and minus unchanged session fields. */
function lineRemainder(line: Line, base: Record<string, unknown>, drop: readonly string[] = []): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(line)) {
    if (v === undefined || drop.includes(k)) continue;
    if ((COMMON as readonly string[]).includes(k) && JSON.stringify(v) === JSON.stringify(base[k])) continue;
    if (k === "message" && isRecord(v)) {
      const { content: _content, ...rest } = v;
      if (Object.keys(rest).length > 0) out.message = rest;
      continue;
    }
    out[k] = v;
  }
  return out;
}

const INTERRUPT = "[Request interrupted by user";

type UserKind = "prompt" | "tool_result" | "interrupt" | "context";

function classifyUser(line: Line): UserKind {
  const content = message(line).content;
  if (blocks(content).some((b) => b.type === "tool_result")) return "tool_result";
  if (line.isMeta === true || line.isCompactSummary === true) return "context";
  const text = textOf(content);
  if (text.startsWith(INTERRUPT)) return "interrupt";
  if (text.startsWith("<local-command-") || text.startsWith("<command-") || text.trim() === "") return "context";
  return "prompt";
}

/**
 * True once the turn in `lines` has its final answer: the last assistant line
 * after the latest prompt carries a non-thinking block of a message that ended
 * for a reason other than `tool_use`, or the user interrupted. A slice without a
 * prompt has nothing to wait for.
 */
export function turnComplete(lines: readonly Line[]): boolean {
  let sawPrompt = false;
  let final = false;
  for (const line of lines) {
    if (line.type === "user") {
      const kind = classifyUser(line);
      if (kind === "prompt") {
        sawPrompt = true;
        final = false;
      } else if (kind === "interrupt") final = true;
      else if (kind === "tool_result") final = false;
    } else if (line.type === "assistant") {
      // Every content block is its own line and each carries the message's stop_reason,
      // so a thinking line saying end_turn does not mean the answer text is there yet.
      const reason = message(line).stop_reason;
      const answers = blocks(message(line).content).some((b) => b.type !== "thinking" && b.type !== "redacted_thinking");
      final = typeof reason === "string" && reason !== "tool_use" && answers;
    }
  }
  return !sawPrompt || final;
}

/**
 * Claude Code calls Stop before it has necessarily flushed the turn's last
 * assistant lines (one line per content block, written as they finish). Waits
 * until the turn is complete and the file stopped growing for one interval, or
 * the budget runs out — then returns whatever is there (fail-open).
 */
export async function readTranscriptSettled(path: string, offset: number, options: { budgetMs?: number; intervalMs?: number } = {}): Promise<TranscriptSlice> {
  const budgetMs = options.budgetMs ?? 2_000;
  const intervalMs = options.intervalMs ?? 100;
  const deadline = Date.now() + budgetMs;
  let slice = readTranscript(path, offset);
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
    const next = readTranscript(path, offset);
    const stable = next.nextOffset === slice.nextOffset;
    slice = next;
    if (stable && turnComplete(slice.lines)) break;
  }
  return slice;
}

function requestKey(line: Line, fallback: number): string {
  const m = message(line);
  const key = line.requestId ?? m.id ?? line.uuid;
  return typeof key === "string" ? key : `line:${fallback}`;
}

function pushTo(target: Record<string, unknown>, key: string, value: unknown): void {
  ((target[key] ??= []) as unknown[]).push(value);
}

/**
 * Folds transcript lines into generations. One generation per API request
 * (lines are written one content block at a time, all sharing the request
 * key); input is the delta since the previous generation only.
 */
class GenerationBuilder {
  readonly generations: Generation[] = [];
  readonly compactions: Compaction[] = [];
  readonly events: TurnEvent[] = [];
  readonly attachments: unknown[] = [];
  readonly tools = new Map<string, ToolCall>();
  private readonly byKey = new Map<string, Generation>();
  private readonly ledger = new UsageLedger();
  private pending: ChatMessage[];
  private lastTs: number;
  private lineNo = 0;
  firstTs: number;

  constructor(
    initialInput: ChatMessage[],
    startTs: number,
    private readonly base: Record<string, unknown>,
  ) {
    this.pending = initialInput;
    this.lastTs = startTs;
    this.firstTs = startTs;
  }

  get lastTimestamp(): number {
    return this.lastTs;
  }

  at(line: Line): number {
    return ts(line) ?? this.lastTs;
  }

  addContext(line: Line): void {
    const content = message(line).content;
    this.pending.push({ role: "user", content: content ?? "" });
    this.events.push({ ts: this.at(line), name: "user.context", detail: lineRemainder(line, this.base), quiet: true });
    this.touch(ts(line));
  }

  addAssistant(line: Line): void {
    const at = this.at(line);
    const m = message(line);
    const key = requestKey(line, this.lineNo++);
    let gen = this.byKey.get(key);
    if (!gen) {
      gen = { requestId: key, startMs: this.lastTs || at, endMs: at, input: this.pending, output: { role: "assistant", content: [] }, thinking: [], toolCalls: [], extra: {} };
      if (typeof m.model === "string" && m.model !== "<synthetic>") gen.model = m.model;
      this.pending = [];
      this.byKey.set(key, gen);
      this.generations.push(gen);
    }
    gen.endMs = Math.max(gen.endMs, at);
    const usage = usageFromAnthropic(m.usage);
    if (usage) {
      this.ledger.record(key, usage);
      const merged = this.ledger.get(key);
      if (merged) gen.usage = merged;
    }
    pushTo(gen.extra, "lines", lineRemainder(line, this.base));
    const out = gen.output.content as unknown[];
    for (const b of blocks(m.content)) {
      if (b.type === "thinking" && typeof b.thinking === "string") {
        gen.thinking.push(b.thinking);
        const { thinking: _t, type: _ty, ...rest } = b;
        if (Object.keys(rest).length > 0) pushTo(gen.extra, "thinking_meta", rest);
      } else if (b.type === "tool_use" && typeof b.id === "string") {
        out.push(b);
        const call = newToolCall({ id: b.id, name: typeof b.name === "string" ? b.name : "tool", startMs: at, endMs: at, input: b.input, open: true, sources: ["tool_use"] });
        gen.toolCalls.push(call);
        this.tools.set(b.id, call);
      } else {
        out.push(b); // text, redacted_thinking, server tool blocks, future types: verbatim
      }
    }
    this.touch(at);
  }

  addToolResults(line: Line): void {
    const at = this.at(line);
    const rest = lineRemainder(line, this.base, ["toolUseResult"]);
    const results = blocks(message(line).content).filter((b) => b.type === "tool_result");
    for (const b of results) {
      const id = typeof b.tool_use_id === "string" ? b.tool_use_id : undefined;
      const call = id ? this.tools.get(id) : undefined;
      if (call) {
        call.endMs = Math.max(call.startMs, at);
        call.open = false;
        call.sources.push("tool_result");
        call.output = b.content;
        if (b.is_error === true) call.errorText = textOf(b.content) || "tool error";
        const { type: _t, tool_use_id: _id, content: _c, is_error: _e, ...blockRest } = b;
        if (Object.keys(blockRest).length > 0) call.extra.resultBlock = blockRest;
        // One toolUseResult per line; it belongs to the line's (single) result.
        if (line.toolUseResult !== undefined && results.length === 1) call.extra.toolUseResult = line.toolUseResult;
        pushTo(call.extra, "resultLines", rest);
      }
      this.pending.push({ role: "tool", content: { tool_use_id: id, content: b.content, ...(b.is_error === true ? { is_error: true } : {}) } });
    }
    if (line.toolUseResult !== undefined && results.length !== 1) {
      this.events.push({ ts: at, name: "toolUseResult", detail: { toolUseResult: line.toolUseResult, ...rest }, quiet: true });
    }
    this.touch(at);
  }

  addCompaction(line: Line): void {
    const meta = isRecord(line.compactMetadata) ? line.compactMetadata : undefined;
    const c: Compaction = { ts: this.at(line), detail: lineRemainder(line, this.base) };
    if (typeof meta?.trigger === "string") c.trigger = meta.trigger;
    this.compactions.push(c);
    this.touch(ts(line));
  }

  addEvent(line: Line, quiet: boolean): void {
    const name = line.type === "system" && typeof line.subtype === "string" ? `system.${line.subtype}` : String(line.type ?? "unknown");
    this.events.push({ ts: this.at(line), name, detail: lineRemainder(line, this.base), quiet });
    this.touch(ts(line));
  }

  addAttachment(line: Line): void {
    this.attachments.push(lineRemainder(line, this.base));
    this.touch(ts(line));
  }

  /** Closes the builder: unanswered tool calls stay open while running, are flagged incomplete otherwise. */
  finish(closed: boolean): void {
    for (const call of this.tools.values()) {
      if (!call.open) continue;
      if (closed) {
        call.open = false;
        call.failure = { type: "incomplete", message: "no tool_result in transcript" };
      }
    }
  }

  private touch(at: number | undefined): void {
    if (at !== undefined) {
      this.lastTs = Math.max(this.lastTs, at);
      if (!this.firstTs) this.firstTs = at;
    }
  }
}

function finalText(gens: Generation[]): string | undefined {
  for (let i = gens.length - 1; i >= 0; i--) {
    const text = blocks(gens[i]!.output.content)
      .filter((b) => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text as string)
      .join("\n");
    if (text) return text;
  }
  return undefined;
}

export interface ClaudeTurnContext {
  sessionId: string;
  firstTurnNumber: number;
  transcriptPath: string;
  /** Stream mode: the last turn is still running (no Stop yet). */
  lastOpen?: boolean;
}

interface OpenTurn {
  builder: GenerationBuilder;
  prompt: string;
  promptLine?: Line;
  startMs: number;
  interrupted: boolean;
  base: Record<string, unknown>;
}

/** Splits lines into turns at real user prompts and folds each into a `Turn`. */
export function parseClaudeTurns(lines: Line[], ctx: ClaudeTurnContext): Turn[] {
  const opened: OpenTurn[] = [];
  let current: OpenTurn | undefined;
  /** Lines before the first prompt of the slice (snapshots, attachments): they belong to that prompt's turn. */
  let preamble: Line[] = [];

  const baseOf = (line: Line): Record<string, unknown> => {
    const base: Record<string, unknown> = {};
    for (const k of COMMON) if (line[k] !== undefined) base[k] = line[k];
    return base;
  };

  const route = (line: Line): void => {
    const b = current!.builder;
    if (line.type === "user") {
      const kind = classifyUser(line);
      if (kind === "tool_result") b.addToolResults(line);
      else if (kind === "interrupt") {
        current!.interrupted = true;
        b.addEvent(line, true);
      } else b.addContext(line);
    } else if (line.type === "assistant") b.addAssistant(line);
    else if (line.type === "system" && line.subtype === "compact_boundary") b.addCompaction(line);
    else if (line.type === "system") b.addEvent(line, false);
    else if (line.type === "attachment") b.addAttachment(line);
    else b.addEvent(line, true);
  };

  const start = (prompt: string, at: number, line: Line, promptLine?: Line): void => {
    const base = baseOf(line);
    current = {
      builder: new GenerationBuilder(promptLine ? [{ role: "user", content: message(promptLine).content ?? prompt }] : [], at, base),
      prompt,
      startMs: at,
      interrupted: false,
      base,
      ...(promptLine ? { promptLine } : {}),
    };
    opened.push(current);
    const early = preamble;
    preamble = [];
    for (const l of early) route(l);
  };

  for (const line of lines) {
    const at = ts(line);
    if (line.type === "user" && classifyUser(line) === "prompt") {
      start(textOf(message(line).content), at ?? current?.builder.lastTimestamp ?? 0, line, line);
      continue;
    }
    const needsTurn = line.type === "assistant" || (line.type === "user" && classifyUser(line) === "tool_result");
    if (!current && !needsTurn) {
      preamble.push(line);
      continue;
    }
    if (!current) start("", at ?? 0, line);
    route(line);
  }
  if (!current && preamble.length > 0) start("", ts(preamble[0]!) ?? 0, preamble[0]!);

  return opened.map((o, i) => {
    const closed = !(ctx.lastOpen && i === opened.length - 1);
    return buildTurn(o, ctx, ctx.firstTurnNumber + i, closed);
  });
}

function buildTurn(o: OpenTurn, ctx: ClaudeTurnContext, turnNumber: number, closed: boolean): Turn {
  const { builder } = o;
  builder.finish(closed);
  const metadata: Record<string, unknown> = { source: "transcript", ...o.base };
  if (o.promptLine) {
    const rest = lineRemainder(o.promptLine, o.base);
    for (const [k, v] of Object.entries(rest)) metadata[`prompt.${k}`] = v;
  }
  const generations = builder.generations;
  const turn: Turn = {
    agent: "claude-code",
    sessionId: ctx.sessionId,
    turnNumber,
    startMs: o.startMs,
    endMs: Math.max(o.startMs, builder.lastTimestamp),
    userPrompt: o.prompt,
    attachments: builder.attachments,
    status: !closed ? "running" : o.interrupted ? "interrupted" : "completed",
    ...(closed ? { closedBy: "stop" } : {}),
    closed,
    generations,
    subagents: [],
    compactions: builder.compactions,
    events: builder.events,
    metadata,
  };
  const model = generations.map((g) => g.model).filter((m): m is string => !!m).at(-1);
  if (model) turn.model = model;
  const out = finalText(generations);
  if (out !== undefined) turn.finalOutput = out;
  if (typeof o.base.cwd === "string") turn.cwd = o.base.cwd;
  turn.subagents = attachSubagents(loadSubagents(ctx.transcriptPath, builder.tools, closed), builder.tools);
  return turn;
}

function attachSubagents(runs: SubagentRun[], tools: Map<string, ToolCall>): SubagentRun[] {
  const orphans: SubagentRun[] = [];
  for (const run of runs) {
    const call = run.parentToolCallId ? tools.get(run.parentToolCallId) : undefined;
    if (call) {
      call.subagents.push(run);
      call.endMs = Math.max(call.endMs, run.endMs);
    } else orphans.push(run);
  }
  return orphans;
}

/**
 * Subagents live next to the session transcript:
 *   <session>/subagents/agent-<id>.jsonl + agent-<id>.meta.json { toolUseId, agentType, description }
 * Only runs spawned by a tool call of this turn are loaded.
 */
function loadSubagents(transcriptPath: string, tools: Map<string, ToolCall>, closed: boolean): SubagentRun[] {
  const dir = join(dirname(transcriptPath), basename(transcriptPath, ".jsonl"), "subagents");
  if (!existsSync(dir)) return [];
  const runs: SubagentRun[] = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".meta.json")) continue;
    let meta: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(dir, file), "utf8"));
      if (!isRecord(parsed)) continue;
      meta = parsed;
    } catch {
      continue;
    }
    const toolUseId = typeof meta.toolUseId === "string" ? meta.toolUseId : undefined;
    if (!toolUseId || !tools.has(toolUseId)) continue;
    const jsonl = join(dir, file.replace(/\.meta\.json$/, ".jsonl"));
    if (!existsSync(jsonl)) continue;
    const { lines } = readTranscript(jsonl);
    const builder = new GenerationBuilder([], 0, lines[0] ? Object.fromEntries(COMMON.filter((k) => lines[0]![k] !== undefined).map((k) => [k, lines[0]![k]])) : {});
    let task: string | undefined;
    for (const line of lines) {
      if (line.type === "user") {
        const kind = classifyUser(line);
        if (kind === "tool_result") builder.addToolResults(line);
        else {
          if (task === undefined && kind === "prompt") task = textOf(message(line).content);
          builder.addContext(line);
        }
      } else if (line.type === "assistant") builder.addAssistant(line);
      else if (line.type === "attachment") builder.addAttachment(line);
      else builder.addEvent(line, line.type !== "system");
    }
    const parentOpen = tools.get(toolUseId)?.open === true;
    builder.finish(closed && !parentOpen);
    const id = file.replace(/\.meta\.json$/, "");
    const agentType = typeof meta.agentType === "string" ? meta.agentType : undefined;
    const run: SubagentRun = {
      id,
      name: agentType ? `Subagent: ${agentType}` : "Subagent",
      startMs: builder.firstTs,
      endMs: builder.lastTimestamp,
      generations: builder.generations,
      parentToolCallId: toolUseId,
      status: meta.finished === false || parentOpen ? "running" : "completed",
      extra: { meta },
    };
    if (agentType) run.type = agentType;
    if (typeof meta.description === "string") run.description = meta.description;
    const model = builder.generations.map((g) => g.model).find((m): m is string => !!m);
    if (model) run.model = model;
    if (task) run.task = task;
    const finalOut = finalText(builder.generations);
    if (finalOut) run.output = finalOut;
    if (builder.events.length) run.extra.events = builder.events;
    if (builder.attachments.length) run.extra.attachments = builder.attachments;
    if (builder.compactions.length) run.extra.compactions = builder.compactions;
    runs.push(run);
  }
  return runs.sort((a, b) => a.startMs - b.startMs);
}
