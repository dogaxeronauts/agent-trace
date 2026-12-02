import { AsyncLocalStorage } from "node:async_hooks";
import { errorMessage } from "../sdk/tracer.js";
import { isRec, str, textOfContent, toolUse, usageFrom } from "./sdk-common.js";
const SESSION_KEYS = ["conversationId", "conversation_id", "sessionId", "session_id", "threadId", "thread_id"];
function sessionOf(event) {
    const ctx = isRec(event.runtimeContext) ? event.runtimeContext : {};
    const meta = isRec(event.metadata) ? event.metadata : {};
    for (const k of SESSION_KEYS) {
        const v = str(ctx[k]) ?? str(meta[k]);
        if (v)
            return v;
    }
    return undefined;
}
/** Tool result output (`{type:"text"|"json", value}` or raw) → its value. */
function resultValue(output) {
    return isRec(output) && typeof output.type === "string" && "value" in output ? output.value : output;
}
/** AI SDK model messages (+ instructions) → chat-shaped messages. One message per tool result. */
export function chatMessages(instructions, messages) {
    const out = [];
    const system = typeof instructions === "string" ? instructions : Array.isArray(instructions) ? textOfContent(instructions) : undefined;
    if (system)
        out.push({ role: "system", content: system });
    if (!Array.isArray(messages))
        return out;
    for (const m of messages) {
        if (!isRec(m))
            continue;
        const role = str(m.role) ?? "user";
        const content = m.content;
        if (role === "tool" && Array.isArray(content)) {
            for (const part of content) {
                if (!isRec(part))
                    continue;
                out.push({ role: "tool", content: resultValue(part.output), ...(str(part.toolCallId) ? { tool_call_id: part.toolCallId } : {}), ...(str(part.toolName) ? { name: part.toolName } : {}) });
            }
            continue;
        }
        if (role === "assistant" && Array.isArray(content)) {
            out.push({ role, content: content.map((p) => (isRec(p) && p.type === "tool-call" ? toolUse(str(p.toolCallId), str(p.toolName) ?? "tool", p.input) : p)) });
            continue;
        }
        if ((role === "user" || role === "system") && Array.isArray(content) && content.every((p) => isRec(p) && p.type === "text")) {
            out.push({ role, content: textOfContent(content) });
            continue;
        }
        out.push({ role, content });
    }
    return out;
}
/** Model call content parts → our assistant output message. */
function outputOf(content) {
    if (!Array.isArray(content))
        return { role: "assistant", content: "" };
    const calls = content.filter((p) => isRec(p) && p.type === "tool-call");
    if (calls.length === 0)
        return { role: "assistant", content: textOfContent(content) };
    const blocks = [];
    for (const p of content) {
        if (!isRec(p))
            continue;
        if (p.type === "text" && typeof p.text === "string" && p.text !== "")
            blocks.push({ type: "text", text: p.text });
        else if (p.type === "tool-call")
            blocks.push(toolUse(str(p.toolCallId), str(p.toolName) ?? "tool", p.input));
    }
    return { role: "assistant", content: blocks };
}
function lastUserText(messages) {
    if (typeof messages === "string")
        return messages;
    if (!Array.isArray(messages))
        return undefined;
    for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (isRec(m) && m.role === "user")
            return typeof m.content === "string" ? m.content : textOfContent(m.content);
    }
    return undefined;
}
/** The telemetry integration: one instance per process, registered globally. */
export class VercelAITelemetry {
    tracer;
    calls = new Map();
    frames = new AsyncLocalStorage();
    /** Per session: history messages earlier turns already stored. */
    sessionSeen = new Map();
    constructor(tracer) {
        this.tracer = tracer;
    }
    onStart(event) {
        this.safe("start", () => this.start(event));
    }
    onLanguageModelCallStart(event) {
        this.safe("modelCallStart", () => {
            if (!isRec(event))
                return;
            const c = this.calls.get(str(event.callId) ?? "");
            if (!c)
                return;
            if (c.gen)
                c.gen.end({});
            const model = str(event.modelId);
            const provider = str(event.provider);
            c.gen = c.scope.startGeneration({ messages: chatMessages(event.instructions, event.messages), ...(model ? { model } : {}), extra: { provider: provider ?? "vercel-ai" } });
        });
    }
    onLanguageModelCallEnd(event) {
        this.safe("modelCallEnd", () => {
            if (!isRec(event))
                return;
            const c = this.calls.get(str(event.callId) ?? "");
            const gen = c?.gen;
            if (!c || !gen)
                return;
            c.gen = undefined;
            const usage = usageFrom(event.usage);
            const model = str(event.modelId);
            const requestId = str(event.responseId);
            const finish = str(event.finishReason);
            gen.end({
                output: outputOf(event.content),
                ...(model ? { model } : {}),
                ...(usage ? { usage } : {}),
                ...(requestId ? { requestId } : {}),
                ...(finish ? { extra: { finish_reason: finish } } : {}),
            });
            if (Array.isArray(event.content)) {
                for (const p of event.content) {
                    const id = isRec(p) && p.type === "tool-call" ? str(p.toolCallId) : undefined;
                    if (id)
                        c.asked.set(id, gen);
                }
                const text = textOfContent(event.content);
                if (text)
                    c.lastText = text;
            }
        });
    }
    onToolExecutionStart(event) {
        this.safe("toolStart", () => {
            if (!isRec(event) || !isRec(event.toolCall))
                return;
            const c = this.calls.get(str(event.callId) ?? "");
            if (!c)
                return;
            const id = str(event.toolCall.toolCallId);
            const gen = id ? c.asked.get(id) : undefined;
            const tool = c.scope.startTool({ name: str(event.toolCall.toolName) ?? "tool", input: event.toolCall.input, ...(id ? { id } : {}), ...(gen ? { generation: gen } : {}) });
            if (id)
                c.tools.set(id, tool);
        });
    }
    onToolExecutionEnd(event) {
        this.safe("toolEnd", () => {
            if (!isRec(event) || !isRec(event.toolCall))
                return;
            const c = this.calls.get(str(event.callId) ?? "");
            const id = str(event.toolCall.toolCallId);
            const tool = c && id ? c.tools.get(id) : undefined;
            if (!c || !id || !tool)
                return;
            c.tools.delete(id);
            const out = isRec(event.toolOutput) ? event.toolOutput : {};
            if (out.type === "tool-error")
                tool.fail(out.error ?? "tool error");
            else
                tool.end(out.output);
        });
    }
    onEnd(event) {
        this.safe("end", () => {
            if (!isRec(event))
                return;
            const text = typeof event.text === "string" ? event.text : undefined;
            this.finish(str(event.callId) ?? "", text !== undefined ? { output: text } : {});
        });
    }
    onError(event) {
        this.safe("error", () => {
            const callId = isRec(event) ? str(event.callId) : undefined;
            const error = isRec(event) && "error" in event ? event.error : event;
            if (callId)
                this.finish(callId, { error: errorMessage(error) });
        });
    }
    onAbort(event) {
        this.safe("abort", () => {
            const callId = isRec(event) ? str(event.callId) : undefined;
            if (callId)
                this.finish(callId, { status: "interrupted" });
        });
    }
    /** Runs a tool's execute inside a frame, so a call started from it nests under that tool. */
    executeTool(event) {
        const callId = str(event.callId);
        const toolCallId = str(event.toolCallId);
        if (!callId || !toolCallId)
            return event.execute();
        return this.frames.run({ callId, toolCallId }, event.execute);
    }
    // ------------------------------------------------------------- internals
    start(event) {
        if (!isRec(event))
            return;
        const callId = str(event.callId);
        if (!callId || this.calls.has(callId))
            return;
        const base = { callId, asked: new Map(), tools: new Map() };
        const frame = this.frames.getStore();
        const parent = frame ? this.calls.get(frame.callId) : undefined;
        const parentTool = frame ? parent?.tools.get(frame.toolCallId) : undefined;
        const name = str(event.functionId) ?? str(event.modelId) ?? "generateText";
        const task = lastUserText(event.messages) ?? (typeof event.prompt === "string" ? event.prompt : undefined);
        if (parent && parentTool && frame) {
            const model = str(event.modelId);
            const sub = parent.scope.startSubagent({
                name,
                type: "agent-as-tool",
                id: frame.toolCallId,
                parentTool,
                ...(model ? { model } : {}),
                ...(task !== undefined ? { task } : {}),
            });
            this.calls.set(callId, { ...base, scope: sub, sub });
            return;
        }
        const sessionId = sessionOf(event);
        const functionId = str(event.functionId);
        const turn = this.tracer.startTurn({
            prompt: task ?? "",
            key: callId,
            ...(sessionId ? { sessionId } : {}),
            metadata: { framework: "vercel-ai", ...(str(event.operationId) ? { operation: event.operationId } : {}), ...(functionId ? { functionId } : {}) },
        });
        turn.seen = this.sessionSeen.get(turn.sessionId) ?? 0;
        this.calls.set(callId, { ...base, scope: turn, turn });
    }
    finish(callId, e) {
        const c = this.calls.get(callId);
        if (!c)
            return;
        this.calls.delete(callId);
        if (c.gen) {
            if (e.error !== undefined)
                c.gen.fail(e.error);
            else
                c.gen.end({});
        }
        for (const tool of c.tools.values()) {
            if (e.error !== undefined)
                tool.fail(e.error);
            else
                tool.fail("interrupted", { interrupt: true });
        }
        const output = e.output ?? c.lastText;
        const end = { ...(output !== undefined ? { output } : {}), ...(e.error !== undefined ? { error: e.error } : {}), ...(e.status ? { status: e.status } : {}) };
        if (c.sub)
            c.sub.end(end);
        if (c.turn) {
            this.sessionSeen.set(c.turn.sessionId, c.turn.seen);
            void c.turn.end(end);
        }
    }
    safe(op, fn) {
        try {
            fn();
        }
        catch (err) {
            this.tracer.report(`vercel-ai ${op} failed: ${errorMessage(err)}`);
        }
    }
}
/** Registers the integration through the SDK's own `registerTelemetry`, once per process. */
export function installVercelAI(ai, integration) {
    if (ai === null || typeof ai !== "object")
        return false;
    const register = ai.registerTelemetry;
    if (typeof register !== "function")
        return false;
    const MARK = Symbol.for("agent-trace.vercel-ai.integration");
    const g = globalThis;
    // The SDK keeps its integrations on a global, shared by every copy of `ai`.
    if (g[MARK] === integration)
        return true;
    register(integration);
    g[MARK] = integration;
    return true;
}
