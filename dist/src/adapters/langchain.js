import { errorMessage } from "../sdk/tracer.js";
const isRec = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GENERIC_CHAIN = /^(LangGraph|chain|Runnable\w*|__start__|__end__)$/;
const isRunId = (v) => typeof v === "string" && RUN_ID.test(v);
const str = (v) => (typeof v === "string" && v !== "" ? v : undefined);
const ROLES = { human: "user", ai: "assistant", system: "system", tool: "tool", function: "tool", developer: "system" };
/** BaseMessage (any LangChain version) → plain, JSON-safe chat message. */
export function toChatMessage(m) {
    if (typeof m === "string")
        return { role: "user", content: m };
    if (!isRec(m))
        return { role: "user", content: m ?? "" };
    const getType = m.getType ?? m._getType;
    let type;
    try {
        type = typeof getType === "function" ? getType.call(m) : undefined;
    }
    catch {
        type = undefined;
    }
    type ??= str(m.type) ?? str(m.role);
    const out = { role: (type && ROLES[type]) ?? (str(m.role) ?? type ?? "user"), content: m.content ?? "" };
    if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
        out.tool_calls = m.tool_calls.map((c) => (isRec(c) ? { id: c.id, name: c.name, args: c.args } : c));
    }
    if (str(m.tool_call_id))
        out.tool_call_id = m.tool_call_id;
    if (str(m.name))
        out.name = m.name;
    return out;
}
function usageOf(message, llmOutput) {
    if (isRec(message) && isRec(message.usage_metadata)) {
        const u = message.usage_metadata;
        const details = isRec(u.input_token_details) ? u.input_token_details : {};
        const cacheRead = Number(details.cache_read ?? 0) || 0;
        const cacheWrite = Number(details.cache_creation ?? 0) || 0;
        return { input: Math.max(0, (Number(u.input_tokens) || 0) - cacheRead - cacheWrite), output: Number(u.output_tokens) || 0, cacheRead, cacheWrite };
    }
    const t = isRec(llmOutput) ? (llmOutput.tokenUsage ?? llmOutput.token_usage ?? llmOutput.usage) : undefined;
    if (isRec(t))
        return { input: Number(t.promptTokens ?? t.prompt_tokens ?? t.input_tokens) || 0, output: Number(t.completionTokens ?? t.completion_tokens ?? t.output_tokens) || 0, cacheRead: 0, cacheWrite: 0 };
    return undefined;
}
function nameOf(serialized, runName, fallback) {
    if (str(runName))
        return runName;
    if (isRec(serialized)) {
        if (str(serialized.name))
            return serialized.name;
        if (Array.isArray(serialized.id) && serialized.id.length > 0)
            return String(serialized.id[serialized.id.length - 1]);
    }
    return fallback;
}
function nsOf(metadata) {
    if (!isRec(metadata))
        return undefined;
    return str(metadata.langgraph_checkpoint_ns) ?? str(metadata.checkpoint_ns);
}
function parseInput(input) {
    if (typeof input !== "string")
        return input;
    const t = input.trim();
    if (t.startsWith("{") || t.startsWith("[")) {
        try {
            return JSON.parse(t);
        }
        catch {
            return input;
        }
    }
    return input;
}
/** Tool results arrive as ToolMessage / Command / plain values. */
function toolOutput(output) {
    if (isRec(output) && "content" in output && (output.tool_call_id !== undefined || typeof output._getType === "function"))
        return output.content;
    return output;
}
function lastAiText(outputs) {
    if (!isRec(outputs))
        return outputs;
    const msgs = outputs.messages;
    if (Array.isArray(msgs)) {
        for (let i = msgs.length - 1; i >= 0; i--) {
            const m = toChatMessage(msgs[i]);
            if (m.role === "assistant" && m.content !== "" && m.content !== undefined)
                return m.content;
        }
    }
    return outputs.output ?? outputs.answer ?? outputs.result ?? outputs;
}
function promptOf(inputs) {
    if (!isRec(inputs))
        return inputs;
    const msgs = inputs.messages;
    if (Array.isArray(msgs)) {
        for (let i = msgs.length - 1; i >= 0; i--) {
            const m = toChatMessage(msgs[i]);
            if (m.role === "user")
                return m.content;
        }
    }
    return inputs.input ?? inputs.question ?? inputs.query ?? inputs;
}
/**
 * The callback handler. One instance is shared by every run in the process;
 * `copy()` returns itself so LangChain's per-run copies keep one run table.
 */
export class AgentTraceCallbackHandler {
    tracers;
    name = "agent_trace";
    lc_serializable = false;
    ignoreLLM = false;
    ignoreChain = false;
    ignoreAgent = false;
    ignoreRetriever = false;
    ignoreCustomEvent = false;
    raiseError = false;
    /** Handlers are synchronous; awaiting them keeps event order exact at ~zero cost. */
    awaitHandlers = true;
    runs = new Map();
    /** Per session: how many history messages earlier turns already stored. */
    sessionSeen = new Map();
    /** tool_call id → generation that requested it. */
    callOwner = new Map();
    constructor(tracers) {
        this.tracers = tracers;
    }
    copy() {
        return this;
    }
    toJSON() {
        return { lc: 1, type: "not_implemented", id: ["agent_trace"] };
    }
    // ------------------------------------------------------------- chains
    /**
     * The declared signature is (…, runId, runType, tags, metadata, runName, parentRunId)
     * but `CallbackManager` calls (…, runId, parentRunId, tags, metadata, runType, runName).
     * Run ids are UUIDs, so both orders resolve unambiguously.
     */
    handleChainStart(serialized, inputs, runId, a3, _tags, metadata, a6, a7) {
        this.safe("chainStart", () => {
            const parentRunId = isRunId(a3) ? a3 : isRunId(a7) ? a7 : undefined;
            const runName = parentRunId !== undefined && parentRunId === a7 ? a6 : typeof a7 === "string" ? a7 : a6;
            const name = nameOf(serialized, runName, "chain");
            const parent = parentRunId ? this.runs.get(parentRunId) : undefined;
            if (!parent) {
                const turn = this.openTurn(name, serialized, inputs, runId, metadata);
                this.runs.set(runId, { id: runId, kind: "chain", name, parent: undefined, turn, ns: nsOf(metadata) });
                return;
            }
            const run = { id: runId, kind: "chain", name, parent, turn: parent.turn, ns: nsOf(metadata) };
            this.runs.set(runId, run);
            this.markSubgraph(run);
        });
    }
    handleChainEnd(outputs, runId) {
        this.safe("chainEnd", () => this.closeRun(runId, { output: outputs }));
    }
    handleChainError(err, runId) {
        this.safe("chainError", () => this.closeRun(runId, { error: err }));
    }
    // ------------------------------------------------------------- models
    handleChatModelStart(serialized, messages, runId, parentRunId, extraParams, _tags, metadata, runName) {
        this.safe("chatModelStart", () => this.startModel(serialized, (messages?.[0] ?? []).map(toChatMessage), runId, parentRunId, extraParams, metadata, runName));
    }
    handleLLMStart(serialized, prompts, runId, parentRunId, extraParams, _tags, metadata, runName) {
        this.safe("llmStart", () => this.startModel(serialized, (prompts ?? []).map((p) => ({ role: "user", content: p })), runId, parentRunId, extraParams, metadata, runName));
    }
    handleLLMEnd(output, runId) {
        this.safe("llmEnd", () => {
            const run = this.runs.get(runId);
            if (!run?.gen)
                return;
            const o = isRec(output) ? output : {};
            const first = Array.isArray(o.generations) && Array.isArray(o.generations[0]) ? o.generations[0][0] : undefined;
            const message = isRec(first) ? first.message : undefined;
            const out = message !== undefined ? toChatMessage(message) : { role: "assistant", content: isRec(first) ? (first.text ?? "") : "" };
            const calls = out.tool_calls;
            if (Array.isArray(calls))
                for (const c of calls)
                    if (isRec(c) && str(c.id))
                        this.callOwner.set(c.id, run.gen);
            const meta = isRec(message) && isRec(message.response_metadata) ? message.response_metadata : {};
            const end = { output: out };
            const model = str(meta.model_name) ?? str(meta.model);
            if (model)
                end.model = model;
            const usage = usageOf(message, o.llmOutput);
            if (usage)
                end.usage = usage;
            const requestId = isRec(message) ? str(message.id) : undefined;
            if (requestId)
                end.requestId = requestId;
            if (str(meta.finish_reason))
                end.extra = { finish_reason: meta.finish_reason };
            run.gen.end(end);
            this.closeRun(runId, {});
        });
    }
    handleLLMError(err, runId) {
        this.safe("llmError", () => {
            this.runs.get(runId)?.gen?.fail(err);
            this.closeRun(runId, { error: err });
        });
    }
    // ------------------------------------------------------------- tools
    handleToolStart(serialized, input, runId, parentRunId, _tags, metadata, runName, toolCallId) {
        this.safe("toolStart", () => {
            const name = nameOf(serialized, runName, "tool");
            const parent = parentRunId ? this.runs.get(parentRunId) : undefined;
            const turn = parent?.turn ?? this.openTurn(name, serialized, input, runId, metadata);
            const run = { id: runId, kind: "tool", name, parent, turn, ns: nsOf(metadata), ...(toolCallId ? { callId: toolCallId } : {}) };
            this.runs.set(runId, run);
            this.markSubgraph(run);
            const scope = this.scopeOf(run);
            const owner = toolCallId ? this.callOwner.get(toolCallId) : undefined;
            run.tool = scope.startTool({ name, input: parseInput(input), ...(toolCallId ? { id: toolCallId } : {}), ...(owner ? { generation: owner } : {}) });
        });
    }
    handleToolEnd(output, runId) {
        this.safe("toolEnd", () => {
            const run = this.runs.get(runId);
            if (!run?.tool)
                return;
            run.sub?.end({ output: toolOutput(output) });
            run.tool.end(toolOutput(output));
            this.closeRun(runId, { output });
        });
    }
    handleToolError(err, runId) {
        this.safe("toolError", () => {
            const run = this.runs.get(runId);
            run?.sub?.end({ error: err });
            const interrupt = isRec(err) && /Interrupt/.test(String(err.name ?? ""));
            run?.tool?.fail(err, interrupt ? { interrupt: true } : {});
            this.closeRun(runId, { error: err });
        });
    }
    handleCustomEvent(eventName, data, runId) {
        this.safe("customEvent", () => {
            const run = this.runs.get(runId);
            if (run)
                this.scopeOf(run).event(eventName, isRec(data) ? data : { data });
        });
    }
    // ------------------------------------------------------------- internals
    startModel(serialized, messages, runId, parentRunId, extraParams, metadata, runName) {
        const parent = parentRunId ? this.runs.get(parentRunId) : undefined;
        const name = nameOf(serialized, runName, "llm");
        const turn = parent?.turn ?? this.openTurn(name, serialized, { messages }, runId, metadata, messages);
        const run = { id: runId, kind: "llm", name, parent, turn, ns: nsOf(metadata) };
        this.runs.set(runId, run);
        this.markSubgraph(run);
        const scope = this.scopeOf(run);
        const params = isRec(extraParams?.invocation_params) ? extraParams.invocation_params : {};
        const model = str(params.model) ?? str(params.model_name) ?? str(params.modelName) ?? str(metadata?.ls_model_name);
        run.gen = scope.startGeneration({ messages, ...(model ? { model } : {}), extra: { provider: str(metadata?.ls_provider) ?? name } });
    }
    openTurn(name, serialized, inputs, runId, metadata, messages) {
        const meta = metadata ?? {};
        const configurable = isRec(meta.configurable) ? meta.configurable : {};
        const thread = str(meta.thread_id) ?? str(configurable.thread_id) ?? str(meta.session_id) ?? str(meta.conversation_id);
        const ids = isRec(serialized) && Array.isArray(serialized.id) ? serialized.id.join(".") : "";
        const graph = thread !== undefined || name === "LangGraph" || /langgraph|Pregel|StateGraph/i.test(ids) || Object.keys(meta).some((k) => k.startsWith("langgraph_"));
        const tracer = graph ? this.tracers.langgraph : this.tracers.langchain;
        const prompt = messages ? [...messages].reverse().find((m) => m.role === "user")?.content ?? "" : promptOf(inputs);
        const turn = tracer.startTurn({ prompt, key: runId, ...(thread ? { sessionId: thread } : {}), metadata: { framework: graph ? "langgraph" : "langchain", root_run: name } });
        turn.seen = this.sessionSeen.get(`${tracer.agent}\u0000${turn.sessionId}`) ?? 0;
        return turn;
    }
    /** A run deeper in LangGraph's checkpoint namespace marks the ancestor chain that hosts its subgraph. */
    markSubgraph(run) {
        if (!run.ns)
            return;
        const parts = run.ns.split("|");
        if (parts.length < 2)
            return;
        const host = parts.slice(0, -1).join("|");
        let top;
        for (let r = run.parent; r; r = r.parent) {
            // A graph invoked inside a tool belongs to that tool (agent-as-tool), not to the node above it.
            if (r.kind === "tool") {
                r.boundary = true;
                return;
            }
            if (r.kind === "chain" && r.ns === host)
                top = r;
        }
        if (top)
            top.boundary = true;
    }
    /** Where a run's generations / tools belong: the turn, a subgraph subagent, or an agent-as-tool subagent. */
    scopeOf(run) {
        let via = run;
        for (let r = run.parent; r; r = r.parent) {
            if (r.kind === "tool" && run.kind === "llm")
                r.boundary = true;
            if (r.boundary)
                return this.subagentOf(r, via);
            via = r;
        }
        return run.turn;
    }
    /** `via` is the host's child on the path down: an agent graph called by a tool names the subagent. */
    subagentOf(host, via) {
        if (host.sub)
            return host.sub;
        const outer = this.scopeOf(host);
        const name = host.kind === "tool" && via.kind === "chain" && !GENERIC_CHAIN.test(via.name) ? via.name : host.name;
        host.sub = outer.startSubagent({ name, id: host.callId ?? host.id, type: host.kind === "tool" ? "agent-as-tool" : "subgraph", ...(host.kind === "tool" && host.tool ? { parentTool: host.tool } : {}) });
        return host.sub;
    }
    /**
     * A subgraph called from a tool hangs under that tool; tool boundaries get
     * their subagent before the scope lookup above so the parent tool is known.
     */
    closeRun(runId, r) {
        const run = this.runs.get(runId);
        if (!run)
            return;
        this.runs.delete(runId);
        if (run.kind === "chain" && run.sub) {
            if (r.error !== undefined)
                run.sub.end({ error: r.error });
            else
                run.sub.end({ output: lastAiText(r.output) });
        }
        if (run.parent)
            return;
        // Root run finished: the turn ends with it.
        const turn = run.turn;
        if (turn.isEnded)
            return;
        this.sessionSeen.set(`${turn.tracer.agent}\u0000${turn.sessionId}`, turn.seen);
        if (r.error !== undefined) {
            const interrupt = isRec(r.error) && /Interrupt/.test(String(r.error.name ?? ""));
            void turn.end(interrupt ? { status: "interrupted", output: errorMessage(r.error) } : { error: r.error });
        }
        else {
            void turn.end({ output: run.kind === "chain" ? lastAiText(r.output) : r.output !== undefined ? r.output : run.gen?.gen.output.content });
        }
        for (const [id, owner] of this.callOwner)
            if (owner.gen && turn.draft.generations.includes(owner.gen))
                this.callOwner.delete(id);
    }
    safe(op, fn) {
        try {
            fn();
        }
        catch (err) {
            this.tracers.langgraph.report(`langchain ${op} failed: ${errorMessage(err)}`);
        }
    }
}
/** Patches one loaded `@langchain/core/callbacks/manager` module so every run gets the handler. */
export function installLangChain(manager, handler) {
    if (!isRec(manager) && typeof manager !== "object")
        return false;
    const CM = manager.CallbackManager;
    if (typeof CM !== "function" || typeof CM._configureSync !== "function")
        return false;
    const MARK = Symbol.for("agent-trace.langchain.patched");
    if (CM[MARK])
        return true;
    const original = CM._configureSync;
    CM._configureSync = function patched(...args) {
        const cm = original.apply(this, args);
        try {
            // No callbacks configured: LangChain returned no manager and skipped tags /
            // metadata (thread_id …). Let it build one around our handler instead.
            if (!cm)
                return original.apply(this, [[handler], ...args.slice(1)]);
            if (!cm.handlers.some((h) => h?.name === handler.name))
                cm.addHandler(handler, true);
        }
        catch {
            // never break the app's callback setup
        }
        return cm;
    };
    CM[MARK] = true;
    return true;
}
