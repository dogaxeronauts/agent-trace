/**
 * The OpenCode → claude-like hook-event translator behind index.js.
 */
const isRec = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v) => (typeof v === "string" && v.length > 0 ? v : undefined);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function textOf(parts) {
  if (!Array.isArray(parts)) return "";
  return parts
    .filter((p) => isRec(p) && p.type === "text" && typeof p.text === "string" && p.synthetic !== true)
    .map((p) => p.text)
    .join("");
}

function errorText(err) {
  if (str(err)) return err;
  if (!isRec(err)) return undefined;
  if (isRec(err.data) && str(err.data.message)) return err.data.message;
  return str(err.message) ?? str(err.name);
}

/**
 * The OpenCode → hook-event translator. Pure apart from `send`, so it is tested
 * without OpenCode: feed it the callbacks' arguments, assert on the payloads.
 *
 * @param {{ send: (payload: Record<string, unknown>) => unknown, directory?: string }} deps
 */
export function createOpenCodeTracer({ send, directory }) {
  const cwd = str(directory) ?? process.cwd();
  /** messageID → partID → text (part updates carry the whole text so far). */
  const texts = new Map();
  const assistants = new Map(); // messageID → { started, finished }
  const lastText = new Map(); // sessionID → last assistant text
  const toolsDone = new Set(); // callIDs whose PostToolUse was sent
  const busy = new Set(); // sessionIDs with an open turn

  const emit = (event, sessionId, fields = {}) => {
    if (!str(sessionId)) return;
    try {
      send({ hook_event_name: event, session_id: sessionId, cwd, ...fields });
    } catch {
      // fail-open
    }
  };

  function messageText(messageId) {
    const parts = texts.get(messageId);
    return parts ? [...parts.values()].join("") : "";
  }

  function onPart(part) {
    if (!isRec(part)) return;
    if (part.type === "text" && str(part.messageID) && str(part.id) && typeof part.text === "string" && part.synthetic !== true) {
      if (!texts.has(part.messageID)) texts.set(part.messageID, new Map());
      texts.get(part.messageID).set(part.id, part.text);
      return;
    }
    // A failed tool never reaches tool.execute.after: its part carries the error.
    if (part.type === "tool" && isRec(part.state) && part.state.status === "error" && str(part.callID) && !toolsDone.has(part.callID)) {
      toolsDone.add(part.callID);
      emit("PostToolUse", part.sessionID, {
        tool_name: str(part.tool) ?? "tool",
        tool_use_id: part.callID,
        tool_input: part.state.input,
        error: errorText(part.state.error) ?? "tool failed",
      });
    }
  }

  function onMessage(info) {
    if (!isRec(info) || info.role !== "assistant" || !str(info.id) || !str(info.sessionID)) return;
    const state = assistants.get(info.id) ?? { started: false, finished: false };
    assistants.set(info.id, state);
    const model = str(info.modelID);
    if (!state.started) {
      state.started = true;
      emit("PreModelRequest", info.sessionID, model ? { model } : {});
    }
    const completed = isRec(info.time) && info.time.completed !== undefined;
    if (state.finished || (!completed && info.error === undefined)) return;
    state.finished = true;
    const tokens = isRec(info.tokens) ? info.tokens : {};
    const cache = isRec(tokens.cache) ? tokens.cache : {};
    const cacheRead = num(cache.read);
    const text = messageText(info.id);
    texts.delete(info.id);
    if (text) lastText.set(info.sessionID, text);
    const error = errorText(info.error);
    emit("PostModelRequest", info.sessionID, {
      ...(model ? { model } : {}),
      ...(text ? { response_text: text } : {}),
      // OpenCode's `input` excludes cache reads; the hook's usage takes input_tokens with them included.
      token_usage: {
        input_tokens: num(tokens.input) + cacheRead,
        cached_input_tokens: cacheRead,
        cache_creation_input_tokens: num(cache.write),
        output_tokens: num(tokens.output) + num(tokens.reasoning),
      },
      ...(error ? { error } : {}),
    });
  }

  function stop(sessionId) {
    if (!str(sessionId) || !busy.has(sessionId)) return;
    busy.delete(sessionId);
    const output = lastText.get(sessionId);
    emit("Stop", sessionId, output ? { last_assistant_message: output } : {});
  }

  return {
    prompt(sessionId, parts) {
      if (!str(sessionId)) return;
      busy.add(sessionId);
      emit("UserPromptSubmit", sessionId, { prompt: textOf(parts) });
    },
    toolBefore(sessionId, tool, callId, args) {
      emit("PreToolUse", sessionId, { tool_name: str(tool) ?? "tool", ...(str(callId) ? { tool_use_id: callId } : {}), tool_input: args });
    },
    toolAfter(sessionId, tool, callId, result, error) {
      if (str(callId)) {
        if (toolsDone.has(callId)) return;
        toolsDone.add(callId);
      }
      const message = errorText(error);
      emit("PostToolUse", sessionId, {
        tool_name: str(tool) ?? "tool",
        ...(str(callId) ? { tool_use_id: callId } : {}),
        tool_response: result,
        ...(message ? { error: message } : {}),
      });
    },
    event(event) {
      if (!isRec(event) || !str(event.type)) return;
      const props = isRec(event.properties) ? event.properties : {};
      switch (event.type) {
        case "message.part.updated":
          onPart(props.part);
          return;
        case "message.updated":
          onMessage(props.info);
          return;
        case "session.idle":
          stop(props.sessionID);
          return;
        case "session.status":
          if (isRec(props.status) && props.status.type === "idle") stop(props.sessionID);
          return;
        case "session.compacted":
          emit("PreCompact", props.sessionID);
          return;
        case "session.deleted": {
          const id = isRec(props.info) ? props.info.id : props.sessionID;
          stop(id);
          emit("SessionEnd", id);
          lastText.delete(id);
          return;
        }
        default:
          return;
      }
    },
  };
}

