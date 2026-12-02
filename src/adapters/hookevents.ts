import { collectExtra, newToolCall, type Compaction, type Generation, type ToolCall, type Turn, type TurnEvent, type Usage } from "../core/model.js";
import { isRec, num, parseJson, str, textOfContent, usageFrom, type Rec } from "./sdk-common.js";

/**
 * Turns the command-hook events of Codex, Gemini CLI, Copilot CLI and Devin (and
 * the claude-style events the OpenCode and Cline plugins forward) into
 * one `Turn`. Every hook run appends its raw payload to the session's event log
 * (`SessionStore.appendEvent`); assembling is a pure function of that log, so a
 * stream-mode update and the closing write see exactly the same input.
 *
 * Each agent speaks its own dialect (event names, payload casing); a dialect
 * maps one raw event to a normalized one. Payload keys a dialect does not read
 * are kept verbatim in the `extra` of the object they belong to.
 */

export const HOOK_EVENT_AGENTS = ["codex", "gemini", "copilot", "devin", "opencode", "cline"] as const;
export type HookEventAgent = (typeof HOOK_EVENT_AGENTS)[number];

export function isHookEventAgent(v: string | undefined): v is HookEventAgent {
  return (HOOK_EVENT_AGENTS as readonly string[]).includes(v ?? "");
}

export interface RawHookEvent {
  ts: number;
  event: string;
  payload: Rec;
}

type Norm =
  | { k: "prompt"; prompt: string }
  | { k: "modelStart"; model?: string }
  /** `chunk`: a streamed piece of the open generation (Gemini); otherwise one complete response. */
  | { k: "modelEnd"; model?: string; text?: string; usage?: Usage; error?: string; chunk: boolean }
  | { k: "toolStart"; id?: string; name: string; input: unknown }
  | { k: "toolEnd"; id?: string; name: string; output: unknown; error?: string }
  | { k: "stop"; output?: string }
  | { k: "sessionEnd" }
  | { k: "compact" }
  | { k: "event" };

/** Payload keys every dialect lifts into the turn (not repeated in each event's extra). */
const SESSION_KEYS = new Set(["session_id", "sessionId", "hook_event_name", "cwd", "transcript_path", "transcriptPath", "timestamp", "turn_id", "prompt_id", "model"]);

const errorText = (v: unknown): string | undefined => str(v) ?? (isRec(v) ? (str(v.message) ?? JSON.stringify(v)) : undefined);

/**
 * Codex `token_usage`: `input_tokens` includes `cached_input_tokens`. The OpenCode
 * and Cline plugins send the same shape, plus `cache_creation_input_tokens`.
 */
function codexUsage(raw: unknown): Usage | undefined {
  if (!isRec(raw)) return undefined;
  if (raw.input_tokens === undefined && raw.output_tokens === undefined) return usageFrom(raw);
  const cacheRead = num(raw.cached_input_tokens);
  return { input: Math.max(0, num(raw.input_tokens) - cacheRead), output: num(raw.output_tokens), cacheRead, cacheWrite: num(raw.cache_creation_input_tokens) };
}

/** Gemini `usageMetadata`: `promptTokenCount` includes `cachedContentTokenCount`; thoughts count as output. */
function geminiUsage(raw: unknown): Usage | undefined {
  if (!isRec(raw) || (raw.promptTokenCount === undefined && raw.candidatesTokenCount === undefined)) return undefined;
  const cacheRead = num(raw.cachedContentTokenCount);
  return { input: Math.max(0, num(raw.promptTokenCount) - cacheRead), output: num(raw.candidatesTokenCount) + num(raw.thoughtsTokenCount), cacheRead, cacheWrite: 0 };
}

function geminiText(response: unknown): string {
  if (!isRec(response) || !Array.isArray(response.candidates)) return "";
  return response.candidates
    .map((c) => (isRec(c) && isRec(c.content) && Array.isArray(c.content.parts) ? c.content.parts.map((p) => (isRec(p) && typeof p.text === "string" && p.thought !== true ? p.text : "")).join("") : ""))
    .join("");
}

/** Claude-style payloads (Codex, Devin, OpenCode, Cline): snake_case, PascalCase event names. */
function claudeLike(e: RawHookEvent): Norm {
  const p = e.payload;
  switch (e.event) {
    case "UserPromptSubmit":
      return { k: "prompt", prompt: str(p.prompt) ?? "" };
    case "PreModelRequest":
      return { k: "modelStart", ...(str(p.model) ? { model: str(p.model)! } : {}) };
    case "PostModelRequest": {
      const usage = codexUsage(p.token_usage);
      const error = errorText(p.error) ?? (str(p.status) && !/^(ok|success|completed)$/i.test(str(p.status)!) ? str(p.status) : undefined);
      const text = str(p.response_text);
      return { k: "modelEnd", chunk: false, ...(str(p.model) ? { model: str(p.model)! } : {}), ...(text ? { text } : {}), ...(usage ? { usage } : {}), ...(error ? { error } : {}) };
    }
    case "PreToolUse":
      return { k: "toolStart", ...(str(p.tool_use_id) ? { id: str(p.tool_use_id)! } : {}), name: str(p.tool_name) ?? "tool", input: p.tool_input };
    case "PostToolUse": {
      const r = p.tool_response;
      // Devin: {success, output, error}; the OpenCode and Cline plugins: a top-level `error`.
      const error = isRec(r) && r.success === false ? (errorText(r.error) ?? "tool failed") : errorText(p.error);
      return { k: "toolEnd", ...(str(p.tool_use_id) ? { id: str(p.tool_use_id)! } : {}), name: str(p.tool_name) ?? "tool", output: r, ...(error ? { error } : {}) };
    }
    case "Stop":
      return { k: "stop", ...(str(p.last_assistant_message) ? { output: str(p.last_assistant_message)! } : {}) };
    case "SessionEnd":
      return { k: "sessionEnd" };
    case "PreCompact":
    case "PostCompact":
    case "PostCompaction":
      return { k: "compact" };
    default:
      return { k: "event" };
  }
}

function gemini(e: RawHookEvent): Norm {
  const p = e.payload;
  const request = isRec(p.llm_request) ? p.llm_request : undefined;
  switch (e.event) {
    case "BeforeAgent":
      return { k: "prompt", prompt: str(p.prompt) ?? "" };
    case "BeforeModel":
      return { k: "modelStart", ...(str(request?.model) ? { model: str(request?.model)! } : {}) };
    case "AfterModel": {
      const res = isRec(p.llm_response) ? p.llm_response : undefined;
      const usage = geminiUsage(res?.usageMetadata);
      const text = geminiText(res);
      const model = str(request?.model) ?? str(res?.modelVersion);
      return { k: "modelEnd", chunk: true, ...(model ? { model } : {}), ...(text ? { text } : {}), ...(usage ? { usage } : {}) };
    }
    case "BeforeTool":
      return { k: "toolStart", name: str(p.tool_name) ?? "tool", input: p.tool_input };
    case "AfterTool": {
      const r = p.tool_response;
      const error = isRec(r) ? errorText(r.error) : undefined;
      return { k: "toolEnd", name: str(p.tool_name) ?? "tool", output: r, ...(error ? { error } : {}) };
    }
    case "AfterAgent":
      return { k: "stop", ...(str(p.prompt_response) ? { output: str(p.prompt_response)! } : {}) };
    case "SessionEnd":
      return { k: "sessionEnd" };
    case "PreCompress":
      return { k: "compact" };
    default:
      return { k: "event" };
  }
}

/** Copilot: camelCase events and payloads; `toolArgs` arrives as JSON text. */
function copilot(e: RawHookEvent): Norm {
  const p = e.payload;
  switch (e.event) {
    case "userPromptSubmitted":
      return { k: "prompt", prompt: str(p.prompt) ?? "" };
    case "preToolUse":
      return { k: "toolStart", name: str(p.toolName) ?? "tool", input: parseJson(p.toolArgs) };
    case "postToolUse":
    case "postToolUseFailure": {
      const r = p.toolResult;
      const failed = e.event === "postToolUseFailure" || (isRec(r) && /^(failure|error|denied|rejected)$/i.test(str(r.resultType) ?? ""));
      const error = failed ? (errorText(p.error) ?? (isRec(r) ? str(r.textResultForLlm) : undefined) ?? "tool failed") : undefined;
      return { k: "toolEnd", name: str(p.toolName) ?? "tool", output: r ?? p.error, ...(error ? { error } : {}) };
    }
    case "agentStop":
      return { k: "stop" };
    case "sessionEnd":
      return { k: "sessionEnd" };
    default:
      return { k: "event" };
  }
}

const DIALECTS: Record<HookEventAgent, (e: RawHookEvent) => Norm> = { codex: claudeLike, devin: claudeLike, opencode: claudeLike, cline: claudeLike, gemini, copilot };

export function normalize(agent: HookEventAgent, e: RawHookEvent): Norm["k"] {
  return DIALECTS[agent](e).k;
}

/** Events that carry no turn content of their own. */
const LIFECYCLE = new Set(["SessionStart", "SessionEnd", "sessionStart", "sessionEnd"]);

export function hasTurnContent(events: readonly RawHookEvent[]): boolean {
  return events.some((e) => !LIFECYCLE.has(e.event));
}

/** Known payload keys of each normalized kind: everything else lands in `extra`. */
const KNOWN: Record<Norm["k"], ReadonlySet<string>> = {
  prompt: new Set(["prompt"]),
  modelStart: new Set(),
  modelEnd: new Set(["token_usage", "response_text", "error", "status"]),
  toolStart: new Set(["tool_use_id", "tool_name", "tool_input", "toolName", "toolArgs"]),
  toolEnd: new Set(["tool_use_id", "tool_name", "tool_input", "tool_response", "toolName", "toolArgs", "toolResult", "error"]),
  stop: new Set(["last_assistant_message", "prompt_response"]),
  sessionEnd: new Set(),
  compact: new Set(),
  event: new Set(),
};

function remainder(e: RawHookEvent, kind: Norm["k"]): Rec {
  const out: Rec = {};
  collectExtra(out, e.payload, new Set([...SESSION_KEYS, ...KNOWN[kind]]));
  return out;
}

function attach(extra: Rec, e: RawHookEvent, kind: Norm["k"]): void {
  const rest = remainder(e, kind);
  if (Object.keys(rest).length > 0) ((extra.hookEvents ??= []) as unknown[]).push({ event: e.event, ts: e.ts, ...rest });
}

export interface HookTurnInput {
  sessionId: string;
  turnNumber: number;
  /** Set when the turn is closed, to the normalized kind or event that closed it. */
  closedBy?: string;
  startedAt?: number;
  now: number;
}

function newGeneration(startMs: number, model: string | undefined): Generation {
  return { startMs, endMs: startMs, ...(model ? { model } : {}), input: [], output: { role: "assistant", content: "" }, thinking: [], toolCalls: [], extra: {} };
}

/** The open call a completion belongs to: same id, else the oldest open call of that name. */
function findOpen(calls: readonly ToolCall[], id: string | undefined, name: string): ToolCall | undefined {
  if (id) {
    const byId = calls.find((c) => c.open && c.id === id);
    if (byId) return byId;
  }
  return calls.find((c) => c.open && c.name === name && (!id || !c.id));
}

/**
 * One turn from the event log of one prompt. Returns undefined when the log
 * holds nothing but session lifecycle events.
 */
export function assembleHookTurn(agent: HookEventAgent, events: readonly RawHookEvent[], input: HookTurnInput): Turn | undefined {
  if (!hasTurnContent(events)) return undefined;
  const dialect = DIALECTS[agent];
  const closed = input.closedBy !== undefined;
  const startMs = input.startedAt ?? events[0]!.ts;
  const lastTs = events[events.length - 1]!.ts;
  const endMs = Math.max(startMs, closed ? lastTs : Math.max(input.now, lastTs));

  const metadata: Rec = {};
  const turnEvents: TurnEvent[] = [];
  const compactions: Compaction[] = [];
  const generations: Generation[] = [];
  const calls: ToolCall[] = [];
  let open: Generation | undefined;
  let prompt = "";
  let finalOutput: string | undefined;
  let error: string | undefined;

  for (const e of events) {
    for (const key of SESSION_KEYS) if (e.payload[key] !== undefined && metadata[key] === undefined && key !== "hook_event_name") metadata[key] = e.payload[key];
    const n = dialect(e);
    switch (n.k) {
      case "prompt":
        prompt = n.prompt;
        attach(metadata, e, n.k);
        break;
      case "modelStart":
        open = newGeneration(e.ts, n.model);
        generations.push(open);
        attach(open.extra, e, n.k);
        break;
      case "modelEnd": {
        if (!open) {
          open = newGeneration(e.ts, n.model);
          generations.push(open);
        }
        const gen = open;
        gen.endMs = Math.max(gen.endMs, e.ts);
        if (n.model) gen.model = n.model;
        if (n.text) gen.output = { role: "assistant", content: `${textOfContent(gen.output.content)}${n.text}` };
        // A streamed response reports running totals: the last chunk wins.
        if (n.usage) gen.usage = n.usage;
        if (n.error) {
          gen.extra.error = n.error;
          error = n.error;
        }
        if (n.chunk) {
          ((gen.extra.chunks ??= []) as unknown[]).push(e.ts);
          const rest = remainder(e, n.k);
          // Gemini repeats the whole request on every chunk; keep the first copy only.
          if (gen.extra.request === undefined && rest.llm_request !== undefined) gen.extra.request = rest.llm_request;
          delete rest.llm_request;
          if (Object.keys(rest).length > 0) ((gen.extra.hookEvents ??= []) as unknown[]).push({ event: e.event, ts: e.ts, ...rest });
        } else {
          attach(gen.extra, e, n.k);
          open = undefined;
        }
        break;
      }
      case "toolStart": {
        const call = newToolCall({ name: n.name, startMs: e.ts, endMs: e.ts, input: n.input, open: true, sources: [e.event], ...(n.id ? { id: n.id } : {}) });
        attach(call.extra, e, n.k);
        calls.push(call);
        // A tool call ends the model response that requested it.
        if (open && dialect === gemini) open = undefined;
        break;
      }
      case "toolEnd": {
        let call = findOpen(calls, n.id, n.name);
        if (!call) {
          call = newToolCall({ name: n.name, startMs: e.ts, endMs: e.ts, input: e.payload.tool_input ?? parseJson(e.payload.toolArgs), ...(n.id ? { id: n.id } : {}) });
          calls.push(call);
        }
        call.open = false;
        call.endMs = Math.max(call.startMs, e.ts);
        call.output = n.output;
        call.sources.push(e.event);
        if (n.error) call.errorText = n.error;
        attach(call.extra, e, n.k);
        break;
      }
      case "stop":
        if (n.output) finalOutput = n.output;
        attach(metadata, e, n.k);
        break;
      case "compact":
        compactions.push({ ts: e.ts, ...(str(e.payload.trigger) ? { trigger: str(e.payload.trigger)! } : {}), detail: { event: e.event, ...remainder(e, n.k) } });
        break;
      case "sessionEnd":
      case "event":
        turnEvents.push({ ts: e.ts, name: e.event, detail: remainder(e, n.k), ...(LIFECYCLE.has(e.event) ? { quiet: true } : {}) });
        break;
    }
  }

  // Calls never completed: still running while the turn is open, incomplete once it closed.
  for (const c of calls) {
    if (!c.open) continue;
    if (closed) {
      c.open = false;
      c.endMs = endMs;
      c.failure = { type: "incomplete", message: "no completion hook observed" };
    }
  }

  // Agents without model hooks (Copilot, Devin): one generation carries the turn's tools and answer.
  if (generations.length === 0) {
    const gen = newGeneration(startMs, undefined);
    gen.endMs = endMs;
    gen.extra.synthetic = "no model hooks: one generation per turn";
    generations.push(gen);
  }
  // Each call belongs to the last generation that started before it.
  for (const c of calls) {
    const owner = [...generations].reverse().find((g) => g.startMs <= c.startMs) ?? generations[0]!;
    owner.toolCalls.push(c);
  }
  generations[0]!.input = prompt ? [{ role: "user", content: prompt }] : [];
  const last = generations[generations.length - 1]!;
  if (finalOutput && !textOfContent(last.output.content)) last.output = { role: "assistant", content: finalOutput };
  if (finalOutput === undefined) {
    const text = textOfContent(last.output.content);
    if (text) finalOutput = text;
  }

  const model = [...generations].reverse().find((g) => g.model)?.model ?? str(metadata.model);
  const cwd = str(metadata.cwd);
  delete metadata.cwd;
  return {
    agent,
    sessionId: input.sessionId,
    turnNumber: input.turnNumber,
    startMs,
    endMs,
    userPrompt: prompt,
    attachments: [],
    ...(finalOutput !== undefined ? { finalOutput } : {}),
    ...(model ? { model } : {}),
    status: !closed ? "running" : error ? "error" : "completed",
    ...(input.closedBy ? { closedBy: input.closedBy } : {}),
    closed,
    generations,
    subagents: [],
    compactions,
    events: turnEvents,
    ...(cwd ? { cwd } : {}),
    metadata,
  };
}
