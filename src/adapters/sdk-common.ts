import type { ChatMessage, Usage } from "../core/model.js";

/** Small, dependency-free guards shared by the duck-typed framework adapters. */

export type Rec = Record<string, unknown>;

export const isRec = (v: unknown): v is Rec => v !== null && typeof v === "object" && !Array.isArray(v);

/** A non-empty string, else undefined. */
export const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

/** A finite number (numeric strings included), else 0. */
export const num = (v: unknown): number => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : 0;
};

/** JSON text that looks like an object / array is parsed; anything else is returned unchanged. */
export function parseJson(v: unknown): unknown {
  if (typeof v !== "string") return v;
  const t = v.trim();
  if (!(t.startsWith("{") || t.startsWith("["))) return v;
  try {
    return JSON.parse(t) as unknown;
  } catch {
    return v;
  }
}

/** Epoch ms of an ISO timestamp / Date / epoch number, else undefined. */
export function msOf(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.getTime() : undefined;
  if (typeof v === "string") {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : undefined;
  }
  return undefined;
}

/** Usage from the token-count shapes of Chat Completions, Responses and the AI SDK. */
export function usageFrom(u: unknown): Usage | undefined {
  if (!isRec(u)) return undefined;
  const inDetails = isRec(u.inputTokenDetails) ? u.inputTokenDetails : isRec(u.input_tokens_details) ? u.input_tokens_details : isRec(u.prompt_tokens_details) ? u.prompt_tokens_details : {};
  const rawInput = u.inputTokens ?? u.input_tokens ?? u.prompt_tokens ?? u.promptTokens;
  const rawOutput = u.outputTokens ?? u.output_tokens ?? u.completion_tokens ?? u.completionTokens;
  if (rawInput === undefined && rawOutput === undefined) return undefined;
  const input = isRec(rawInput) ? num(rawInput.total) : num(rawInput);
  const output = isRec(rawOutput) ? num(rawOutput.total) : num(rawOutput);
  const cacheRead = num(inDetails.cacheReadTokens ?? inDetails.cached_tokens ?? u.cachedInputTokens ?? (isRec(rawInput) ? rawInput.cacheRead : undefined));
  const cacheWrite = num(inDetails.cacheWriteTokens ?? inDetails.cache_creation_tokens);
  return { input: Math.max(0, input - cacheRead - cacheWrite), output, cacheRead, cacheWrite };
}

/** Text of a message content value: strings as-is, text parts joined. */
export function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((p) => (typeof p === "string" ? p : isRec(p) && typeof p.text === "string" && (p.type === undefined || p.type === "text" || p.type === "input_text" || p.type === "output_text") ? p.text : ""))
    .join("");
}

/** A tool_use content block, the shape our projection maps to a tool-call part. */
export const toolUse = (id: string | undefined, name: string, input: unknown): Rec => ({ type: "tool_use", ...(id ? { id } : {}), name, input });

/** Chat Completions request messages → our chat messages (assistant tool calls as tool_use blocks). */
export function chatCompletionMessages(messages: unknown): ChatMessage[] {
  if (!Array.isArray(messages)) return [];
  const out: ChatMessage[] = [];
  for (const m of messages) {
    if (!isRec(m)) continue;
    const role = str(m.role) ?? "user";
    if (role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      const text = textOfContent(m.content);
      const blocks: Rec[] = text ? [{ type: "text", text }] : [];
      for (const tc of m.tool_calls) {
        if (!isRec(tc)) continue;
        const fn = isRec(tc.function) ? tc.function : tc;
        blocks.push(toolUse(str(tc.id), str(fn.name) ?? "tool", parseJson(fn.arguments)));
      }
      out.push({ role, content: blocks });
      continue;
    }
    if (role === "tool") {
      out.push({ role, content: m.content ?? "", ...(str(m.tool_call_id) ? { tool_call_id: m.tool_call_id } : {}) } as ChatMessage);
      continue;
    }
    const content = Array.isArray(m.content) && m.content.every((p) => isRec(p) && (p.type === "text" || p.type === undefined)) ? textOfContent(m.content) : (m.content ?? "");
    out.push({ role, content });
  }
  return out;
}
