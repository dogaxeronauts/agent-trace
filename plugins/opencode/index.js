/**
 * agent-trace for OpenCode: turns OpenCode plugin callbacks into the claude-like
 * hook events `hook.mjs opencode` understands (UserPromptSubmit, Pre/PostModelRequest,
 * Pre/PostToolUse, PreCompact, Stop, SessionEnd). The hook writes the turn to the
 * local .atf store or sends it to RotaEngine, per the usual agent-trace settings.
 *
 * One default-exported object serves both plugin APIs (OpenCode >= 1.18.29):
 *   V1  `"plugin": ["@rotaengine/opencode-trace"]`   → `server()` returns the hook object
 *   V2  `"plugins": [...]` / `opencode plugin add`    → `setup(ctx)`
 * No function is exported by name: V1 would load each one as another plugin.
 *
 * Every callback is fail-open: it never throws into OpenCode and never waits for
 * the trace to be written.
 */
import { createRunner } from "./dist/runner.js";
import { createOpenCodeTracer } from "./tracer.js";

const isRec = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/** V1 plugin API: `async ({ directory, ... }) => hooks`. */
async function server(input = {}) {
  const runner = createRunner("opencode");
  const tracer = createOpenCodeTracer({ send: runner.send, directory: isRec(input) ? input.directory : undefined });
  return {
    event: async ({ event } = {}) => tracer.event(event),
    "chat.message": async (inp, out) => tracer.prompt(inp?.sessionID ?? out?.message?.sessionID, out?.parts),
    "tool.execute.before": async (inp, out) => tracer.toolBefore(inp?.sessionID, inp?.tool, inp?.callID, out?.args),
    "tool.execute.after": async (inp, out) => tracer.toolAfter(inp?.sessionID, inp?.tool, inp?.callID, out, out?.metadata?.error),
  };
}

/** V2 plugin API (`Plugin.define` shape, without depending on @opencode/plugin). */
async function setup(ctx) {
  const runner = createRunner("opencode");
  const tracer = createOpenCodeTracer({ send: runner.send, directory: ctx?.directory ?? ctx?.cwd });
  const sid = (e) => e?.sessionID ?? e?.sessionId ?? e?.session?.id;
  ctx?.session?.hook?.("prompt", (e) => tracer.prompt(sid(e), e?.prompt?.parts ?? [{ type: "text", text: e?.prompt?.text ?? "" }]));
  ctx?.tool?.hook?.("execute.before", (e) => tracer.toolBefore(sid(e), e?.tool, e?.callID ?? e?.id, e?.input));
  ctx?.tool?.hook?.("execute.after", (e) => tracer.toolAfter(sid(e), e?.tool, e?.callID ?? e?.id, e?.result, e?.status === "error" ? (e?.error ?? "tool failed") : undefined));
  const abort = new AbortController();
  if (typeof ctx?.event?.subscribe === "function") {
    (async () => {
      try {
        for await (const ev of ctx.event.subscribe({ signal: abort.signal })) tracer.event(ev);
      } catch {
        // subscription ended
      }
    })();
  }
  return () => abort.abort();
}

export default { id: "agent-trace", setup, server };
