import { errorMessage } from "../sdk/tracer.js";
import { chatCompletionMessages, isRec, msOf, parseJson, str, textOfContent, toolUse, usageFrom } from "./sdk-common.js";
/** Chat Completions response(s), assistant messages or Responses output items → text + tool calls. */
export function completionOf(output, response) {
    const c = { text: "", calls: [] };
    const takeMessage = (m) => {
        if (!isRec(m))
            return;
        c.text += textOfContent(m.content);
        if (Array.isArray(m.tool_calls)) {
            for (const tc of m.tool_calls) {
                if (!isRec(tc))
                    continue;
                const fn = isRec(tc.function) ? tc.function : tc;
                const name = str(fn.name);
                if (name)
                    c.calls.push({ id: str(tc.id) ?? "", name, args: typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {}) });
            }
        }
    };
    const items = Array.isArray(output) ? output : output === undefined || output === null ? [] : [output];
    for (const item of items) {
        if (!isRec(item))
            continue;
        if (Array.isArray(item.choices)) {
            const choice = item.choices[0];
            if (isRec(choice)) {
                takeMessage(choice.message);
                const finish = str(choice.finish_reason);
                if (finish)
                    c.finishReason = finish;
            }
            const model = str(item.model);
            if (model)
                c.model = model;
            const usage = usageFrom(item.usage);
            if (usage)
                c.usage = usage;
            const id = str(item.id);
            if (id)
                c.requestId = id;
        }
        else if (item.type === "function_call") {
            const name = str(item.name);
            if (name)
                c.calls.push({ id: str(item.call_id) ?? str(item.id) ?? "", name, args: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {}) });
        }
        else if (item.type === "message" || item.role === "assistant") {
            takeMessage(item);
        }
    }
    if (isRec(response)) {
        const model = str(response.model);
        if (model)
            c.model = model;
        const usage = usageFrom(response.usage);
        if (usage)
            c.usage = usage;
        const id = str(response.id);
        if (id)
            c.requestId = id;
    }
    return c;
}
/** Responses API input (string or item list) → chat-shaped messages. */
function responsesInput(input) {
    if (typeof input === "string")
        return [{ role: "user", content: input }];
    if (!Array.isArray(input))
        return [];
    return input.map((item) => {
        if (!isRec(item))
            return { role: "user", content: item };
        if (item.type === "function_call_output")
            return { role: "tool", content: item.output };
        const role = str(item.role);
        if (role)
            return { role, content: role === "user" && Array.isArray(item.content) ? textOfContent(item.content) : item.content };
        return { role: "assistant", content: item };
    });
}
function lastUserText(messages) {
    for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (m.role === "user")
            return typeof m.content === "string" ? m.content : textOfContent(m.content);
    }
    return undefined;
}
function outputMessage(c) {
    if (c.calls.length === 0)
        return { role: "assistant", content: c.text };
    const blocks = c.text ? [{ type: "text", text: c.text }] : [];
    for (const call of c.calls)
        blocks.push(toolUse(call.id || undefined, call.name, parseJson(call.args)));
    return { role: "assistant", content: blocks };
}
/** The processor: one instance per process, registered on the SDK's global trace provider. */
export class OpenAIAgentsProcessor {
    tracer;
    traces = new Map();
    nodes = new Map();
    /** Per session: history messages earlier turns already stored. */
    sessionSeen = new Map();
    constructor(tracer) {
        this.tracer = tracer;
    }
    start() {
        // nothing to start: spans are folded synchronously
    }
    onTraceStart(trace) {
        this.safe("traceStart", () => {
            this.openTrace(trace);
        });
        return Promise.resolve();
    }
    onTraceEnd(trace) {
        this.safe("traceEnd", () => {
            const t = this.traces.get(trace.traceId);
            if (!t)
                return;
            this.traces.delete(trace.traceId);
            for (const [id, n] of this.nodes)
                if (n.trace === t)
                    this.nodes.delete(id);
            this.sessionSeen.set(t.turn.sessionId, t.turn.seen);
            void t.turn.end(t.error !== undefined ? { error: t.error, ...(t.final !== undefined ? { output: t.final } : {}) } : { ...(t.final !== undefined ? { output: t.final } : {}) });
        });
        return Promise.resolve();
    }
    onSpanStart(span) {
        this.safe("spanStart", () => this.spanStart(span));
        return Promise.resolve();
    }
    onSpanEnd(span) {
        this.safe("spanEnd", () => this.spanEnd(span));
        return Promise.resolve();
    }
    shutdown() {
        return Promise.resolve();
    }
    forceFlush() {
        return Promise.resolve();
    }
    // ------------------------------------------------------------- internals
    openTrace(trace) {
        const existing = this.traces.get(trace.traceId);
        if (existing)
            return existing;
        const sessionId = str(trace.groupId) ?? str(isRec(trace.metadata) ? trace.metadata.conversation_id : undefined);
        const turn = this.tracer.startTurn({
            prompt: "",
            key: trace.traceId,
            ...(sessionId ? { sessionId } : {}),
            metadata: { framework: "openai-agents", ...(str(trace.name) ? { workflow: trace.name } : {}) },
        });
        turn.seen = this.sessionSeen.get(turn.sessionId) ?? 0;
        const t = { turn, promptSet: false, handoffs: new Map() };
        this.traces.set(trace.traceId, t);
        return t;
    }
    spanStart(span) {
        const trace = this.traces.get(span.traceId) ?? this.openTrace({ traceId: span.traceId });
        const parent = span.parentId ? this.nodes.get(span.parentId) : undefined;
        const data = isRec(span.spanData) ? span.spanData : {};
        const type = str(data.type) ?? "custom";
        const node = { id: span.spanId, type, parent, trace, startMs: msOf(span.startedAt) ?? Date.now() };
        this.nodes.set(span.spanId, node);
        switch (type) {
            case "agent":
                node.agent = this.agentCtx(node, str(data.name) ?? "agent");
                return;
            case "generation": {
                const ctx = this.agentOf(node);
                if (ctx && Array.isArray(data.input))
                    this.startGeneration(node, ctx, chatCompletionMessages(data.input), str(data.model));
                return;
            }
            case "function": {
                const ctx = this.agentOf(node);
                if (!ctx)
                    return;
                const name = str(data.name) ?? "tool";
                const call = this.claim(ctx, (c) => c.name === name && c.args === data.input) ?? this.claim(ctx, (c) => c.name === name);
                node.callId = call?.id || undefined;
                node.toolScope = ctx.scope;
                const extra = isRec(data.mcp_data) ? { mcp: data.mcp_data } : {};
                node.tool = ctx.scope.startTool({
                    name,
                    input: parseJson(data.input),
                    startMs: node.startMs,
                    ...(node.callId ? { id: node.callId } : {}),
                    ...(call ? { generation: call.gen } : {}),
                    ...(Object.keys(extra).length ? { extra } : {}),
                });
                return;
            }
            case "handoff": {
                const ctx = this.agentOf(node);
                if (!ctx)
                    return;
                const call = this.claim(ctx, (c) => c.name.startsWith("transfer_to_"));
                const callId = call?.id || undefined;
                const tool = ctx.scope.startTool({
                    name: call?.name ?? "handoff",
                    input: call ? parseJson(call.args) : { from_agent: data.from_agent },
                    startMs: node.startMs,
                    ...(callId ? { id: callId } : {}),
                    ...(call ? { generation: call.gen } : {}),
                    extra: { handoff: true, ...(str(data.from_agent) ? { from_agent: data.from_agent } : {}) },
                });
                node.tool = tool;
                trace.handoffs.set(this.taskOf(node)?.id ?? "", { tool, scope: ctx.scope, callId, main: ctx.main });
                return;
            }
            default:
                return;
        }
    }
    spanEnd(span) {
        const node = this.nodes.get(span.spanId);
        if (!node)
            return;
        this.nodes.delete(span.spanId);
        const data = isRec(span.spanData) ? span.spanData : {};
        const endMs = msOf(span.endedAt) ?? Date.now();
        const err = span.error ? (str(span.error.message) ?? "error") : undefined;
        switch (node.type) {
            case "generation":
            case "response": {
                const ctx = this.agentOf(node);
                if (!ctx)
                    return;
                const isResponse = node.type === "response";
                if (!node.gen) {
                    const messages = isResponse ? responsesInput(data._input) : chatCompletionMessages(data.input);
                    this.startGeneration(node, ctx, messages, str(data.model));
                }
                const gen = node.gen;
                if (!gen)
                    return;
                if (err !== undefined) {
                    gen.fail(err, endMs);
                    return;
                }
                const response = isRec(data._response) ? data._response : undefined;
                const c = isResponse ? completionOf(response?.output, response) : completionOf(data.output);
                const usage = c.usage ?? usageFrom(data.usage);
                const extra = {};
                if (c.finishReason)
                    extra.finish_reason = c.finishReason;
                gen.end({
                    output: outputMessage(c),
                    endMs,
                    ...(c.model ? { model: c.model } : {}),
                    ...(usage ? { usage } : {}),
                    ...(c.requestId ? { requestId: c.requestId } : str(data.response_id) ? { requestId: str(data.response_id) } : {}),
                    ...(Object.keys(extra).length ? { extra } : {}),
                });
                for (const call of c.calls)
                    ctx.pending.push({ ...call, gen, claimed: false });
                if (c.text) {
                    ctx.lastText = c.text;
                    if (ctx.main)
                        node.trace.final = c.text;
                }
                return;
            }
            case "function": {
                if (!node.tool)
                    return;
                if (err !== undefined)
                    node.tool.fail(err, {}, endMs);
                else
                    node.tool.end(data.output, endMs);
                return;
            }
            case "handoff": {
                if (!node.tool)
                    return;
                const to = str(data.to_agent);
                if (err !== undefined)
                    node.tool.fail(err, {}, endMs);
                else
                    node.tool.end(to ? `handoff to ${to}` : "handoff", endMs);
                if (to)
                    node.tool.call.extra.to_agent = to;
                return;
            }
            case "agent": {
                const ctx = node.agent;
                if (ctx?.sub)
                    ctx.sub.end({ endMs, ...(ctx.lastText !== undefined ? { output: ctx.lastText } : {}), ...(err !== undefined ? { error: err } : {}) });
                return;
            }
            case "task": {
                if (!node.parent && err !== undefined)
                    node.trace.error = err;
                return;
            }
            case "guardrail": {
                this.scopeOf(node).event("guardrail", { name: data.name, triggered: data.triggered === true }, endMs);
                return;
            }
            case "custom": {
                this.scopeOf(node).event(str(data.name) ?? "custom", isRec(data.data) ? data.data : {}, endMs);
                return;
            }
            case "mcp_tools": {
                this.scopeOf(node).event("mcp_tools", { server: data.server, result: data.result }, endMs);
                return;
            }
            case "turn":
                return;
            default: {
                this.scopeOf(node).event(node.type, err !== undefined ? { error: err } : {}, endMs);
            }
        }
    }
    startGeneration(node, ctx, messages, model) {
        const t = node.trace;
        if (!t.promptSet && ctx.main) {
            const prompt = lastUserText(messages);
            if (prompt !== undefined) {
                t.promptSet = true;
                t.turn.guard("turn.prompt", () => {
                    t.turn.draft.userPrompt = prompt;
                });
            }
        }
        node.gen = ctx.scope.startGeneration({ messages, startMs: node.startMs, ...(model ? { model } : {}), extra: { provider: "openai-agents", agent: ctx.name } });
    }
    /**
     * Where an agent's work goes: a handoff opened in its task makes it a subagent
     * under that handoff; the first agent of a task run inside a function span is
     * an agent-as-tool subagent under that tool; otherwise it is the turn itself.
     */
    agentCtx(node, name) {
        const t = node.trace;
        const task = this.taskOf(node);
        const key = task?.id ?? "";
        const handoff = t.handoffs.get(key);
        if (handoff) {
            t.handoffs.delete(key);
            const sub = handoff.scope.startSubagent({ name, type: "handoff", parentTool: handoff.tool, startMs: node.startMs, ...(handoff.callId ? { id: handoff.callId } : { id: node.id }) });
            return { name, scope: sub, main: handoff.main, pending: [], sub };
        }
        const fn = task?.parent;
        if (task && !task.hosted && fn?.type === "function" && fn.tool && fn.toolScope) {
            task.hosted = true;
            const input = fn.tool.call.input;
            const taskText = isRec(input) ? (str(input.input) ?? JSON.stringify(input)) : typeof input === "string" ? input : undefined;
            const sub = fn.toolScope.startSubagent({ name, type: "agent-as-tool", parentTool: fn.tool, startMs: node.startMs, id: fn.callId ?? fn.id, ...(taskText !== undefined ? { task: taskText } : {}) });
            return { name, scope: sub, main: false, pending: [], sub };
        }
        return { name, scope: t.turn, main: true, pending: [] };
    }
    taskOf(node) {
        for (let n = node.parent; n; n = n.parent)
            if (n.type === "task")
                return n;
        return undefined;
    }
    agentOf(node) {
        for (let n = node; n; n = n.parent)
            if (n.agent)
                return n.agent;
        return undefined;
    }
    scopeOf(node) {
        return this.agentOf(node)?.scope ?? node.trace.turn;
    }
    claim(ctx, match) {
        const call = ctx.pending.find((c) => !c.claimed && match(c));
        if (call)
            call.claimed = true;
        return call;
    }
    safe(op, fn) {
        try {
            fn();
        }
        catch (err) {
            this.tracer.report(`openai-agents ${op} failed: ${errorMessage(err)}`);
        }
    }
}
/**
 * Adds the processor to the SDK's global trace provider (shared by every copy of
 * agents-core through a global symbol). `setTraceProcessors()` replaces the
 * list, as `@openai/agents` does on import for its own exporter, so the
 * provider keeps our processor across replacements.
 */
export function installOpenAIAgents(core, processor) {
    if (!isRec(core) && typeof core !== "object")
        return false;
    const getProvider = core.getGlobalTraceProvider;
    if (typeof getProvider !== "function")
        return false;
    const provider = getProvider();
    if (!provider || typeof provider !== "object" || typeof provider.registerProcessor !== "function")
        return false;
    const MARK = Symbol.for("agent-trace.openai-agents.processor");
    if (provider[MARK])
        return true;
    const original = provider.setProcessors;
    if (typeof original === "function") {
        provider.setProcessors = function patched(processors) {
            const list = Array.isArray(processors) ? processors.filter((p) => p !== processor) : [];
            original.call(this, [...list, processor]);
        };
    }
    provider.registerProcessor(processor);
    provider[MARK] = true;
    return true;
}
