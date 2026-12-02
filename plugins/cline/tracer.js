/**
 * The Cline SDK plugin → claude-like hook-event translator behind index.js.
 * Pure apart from `send`, so it is tested without Cline.
 *
 * Cline's per-hook `snapshot.usage` is the run's running total; each model call's
 * usage is the difference from the previous call's total.
 */
const isRec = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v) => (typeof v === "string" && v.length > 0 ? v : undefined);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => (isRec(b) && b.type === "text" && typeof b.text === "string" ? b.text : "")).join("");
}

function lastUserText(messages) {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (isRec(m) && m.role === "user") return contentText(m.content);
  }
  return "";
}

function errorText(err) {
  if (str(err)) return err;
  if (isRec(err)) return str(err.message) ?? str(err.name);
  return undefined;
}

const USAGE_KEYS = {
  input: ["inputTokens", "input_tokens"],
  output: ["outputTokens", "output_tokens"],
  cacheRead: ["cacheReadTokens", "cacheReadInputTokens", "cache_read_input_tokens"],
  cacheWrite: ["cacheWriteTokens", "cacheCreationInputTokens", "cache_creation_input_tokens"],
};

function usageOf(raw) {
  if (!isRec(raw)) return undefined;
  const pick = (keys) => num(raw[keys.find((k) => raw[k] !== undefined) ?? keys[0]]);
  return { input: pick(USAGE_KEYS.input), output: pick(USAGE_KEYS.output), cacheRead: pick(USAGE_KEYS.cacheRead), cacheWrite: pick(USAGE_KEYS.cacheWrite) };
}

const ZERO = Object.freeze({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

/**
 * @param {{ send: (payload: Record<string, unknown>) => unknown, cwd?: string, sessionId?: string }} deps
 */
export function createClineTracer({ send, cwd, sessionId }) {
  const dir = str(cwd) ?? process.cwd();
  let total = ZERO;

  const sessionOf = (c) => {
    const s = isRec(c) && isRec(c.snapshot) ? c.snapshot : {};
    return str(sessionId) ?? str(s.conversationId) ?? str(s.sessionId) ?? str(s.agentId);
  };
  const emit = (event, c, fields = {}) => {
    const id = sessionOf(c);
    if (!id) return;
    try {
      send({ hook_event_name: event, session_id: id, cwd: dir, ...fields });
    } catch {
      // fail-open
    }
  };
  const callOf = (c) => (isRec(c) && isRec(c.toolCall) ? c.toolCall : {});
  const modelOf = (c) => str(c?.request?.model) ?? str(c?.model);

  return {
    beforeRun(c) {
      total = ZERO;
      emit("UserPromptSubmit", c, { prompt: str(c?.input) ?? str(c?.prompt) ?? lastUserText(c?.snapshot?.messages) });
    },
    beforeModel(c) {
      const model = modelOf(c);
      emit("PreModelRequest", c, model ? { model } : {});
    },
    afterModel(c) {
      const model = modelOf(c);
      const message = c?.assistantMessage;
      const text = contentText(isRec(message) ? message.content : message);
      const now = usageOf(c?.snapshot?.usage);
      let tokenUsage;
      if (now) {
        const d = { input: now.input - total.input, output: now.output - total.output, cacheRead: now.cacheRead - total.cacheRead, cacheWrite: now.cacheWrite - total.cacheWrite };
        total = now;
        const valid = d.input >= 0 && d.output >= 0 && d.cacheRead >= 0 && d.cacheWrite >= 0;
        if (valid && d.input + d.output + d.cacheRead + d.cacheWrite > 0) {
          // The hook subtracts cached_input_tokens from input_tokens.
          tokenUsage = { input_tokens: d.input + d.cacheRead, cached_input_tokens: d.cacheRead, cache_creation_input_tokens: d.cacheWrite, output_tokens: d.output };
        }
      }
      const error = errorText(c?.error) ?? (c?.finishReason === "error" ? "model error" : undefined);
      emit("PostModelRequest", c, {
        ...(model ? { model } : {}),
        ...(text ? { response_text: text } : {}),
        ...(tokenUsage ? { token_usage: tokenUsage } : {}),
        ...(error ? { error } : {}),
      });
    },
    beforeTool(c) {
      const call = callOf(c);
      emit("PreToolUse", c, { tool_name: str(call.name) ?? "tool", ...(str(call.id) ? { tool_use_id: call.id } : {}), tool_input: c?.input ?? call.input });
    },
    afterTool(c) {
      const call = callOf(c);
      const r = c?.result;
      const failed = isRec(r) && (r.isError === true || r.success === false);
      const error = errorText(c?.error) ?? (failed ? (errorText(r.error) ?? (contentText(r.content) || "tool failed")) : undefined);
      emit("PostToolUse", c, {
        tool_name: str(call.name) ?? "tool",
        ...(str(call.id) ? { tool_use_id: call.id } : {}),
        tool_input: c?.input ?? call.input,
        tool_response: r,
        ...(error ? { error } : {}),
      });
    },
    afterRun(c) {
      const output = str(c?.result?.outputText);
      emit("Stop", c, output ? { last_assistant_message: output } : {});
    },
  };
}
