import { spanIdFor, traceIdFor } from "./ids.js";
import { addUsage, emptyUsage } from "./model.js";
const AGENT_LABEL = { "claude-code": "Claude Code", cursor: "Cursor" };
function str(key, value) {
    return { key, value: { stringValue: value } };
}
function attr(key, value) {
    if (typeof value === "boolean")
        return { key, value: { boolValue: value } };
    if (typeof value === "number") {
        return Number.isInteger(value) ? { key, value: { intValue: String(value) } } : { key, value: { doubleValue: value } };
    }
    return str(key, value);
}
function json(value) {
    return typeof value === "string" ? value : JSON.stringify(value ?? null);
}
function nanos(ms) {
    return `${BigInt(Math.max(0, Math.round(ms))) * 1000000n}`;
}
function usageDetails(u) {
    return JSON.stringify({
        input: u.input,
        output: u.output,
        cache_read_input_tokens: u.cacheRead,
        cache_creation_input_tokens: u.cacheWrite,
        total: u.input + u.output + u.cacheRead + u.cacheWrite,
    });
}
/** Explicit zeros stop Langfuse from inferring tokens from text and double counting. */
const ZERO_USAGE = usageDetails(emptyUsage());
export function projectTurn(turn, shaper) {
    const traceId = traceIdFor(turn.agent, turn.sessionId, turn.turnNumber);
    const rootId = spanIdFor(traceId, "root");
    const label = AGENT_LABEL[turn.agent];
    const spans = [];
    // Trace-level attributes ride on every span so any span can open the trace in Langfuse.
    const traceAttrs = [
        str("langfuse.trace.name", `${label} Turn`),
        str("session.id", turn.sessionId),
        str("langfuse.trace.tags", JSON.stringify([turn.agent])),
    ];
    if (turn.userId)
        traceAttrs.push(str("user.id", turn.userId));
    const shaped = (value, spanId) => json(shaper.shape(value, `${traceId}/${spanId}`));
    const push = (spanId, parent, name, startMs, endMs, attrs, level = "DEFAULT", statusMessage) => {
        const all = [...traceAttrs, ...attrs, str("langfuse.observation.level", level)];
        if (statusMessage)
            all.push(str("langfuse.observation.status_message", statusMessage));
        const span = {
            traceId,
            spanId,
            name,
            kind: 1,
            startTimeUnixNano: nanos(startMs),
            endTimeUnixNano: nanos(Math.max(startMs, endMs)),
            attributes: all,
            status: level === "ERROR" ? { code: 2, ...(statusMessage ? { message: statusMessage } : {}) } : { code: 0 },
        };
        if (parent)
            span.parentSpanId = parent;
        spans.push(span);
    };
    let total = emptyUsage();
    const emitGeneration = (gen, labelPrefix, parent) => {
        const spanId = spanIdFor(traceId, labelPrefix);
        if (gen.usage)
            total = addUsage(total, gen.usage);
        const attrs = [
            str("langfuse.observation.type", "generation"),
            str("langfuse.observation.input", shaped(gen.input, spanId)),
            str("langfuse.observation.output", shaped(gen.output, spanId)),
            str("langfuse.observation.usage_details", gen.usage ? usageDetails(gen.usage) : ZERO_USAGE),
            str("langfuse.observation.metadata.request_id", gen.requestId),
            str("langfuse.observation.metadata.input_scope", "delta-since-previous-generation"),
        ];
        const model = gen.model ?? turn.model;
        if (model)
            attrs.push(str("langfuse.observation.model.name", model));
        if (gen.thinking)
            attrs.push(str("langfuse.observation.metadata.thinking", shaped(gen.thinking, spanId)));
        push(spanId, parent, "LLM", gen.startMs, gen.endMs, attrs);
        gen.toolCalls.forEach((call) => {
            const toolSpan = spanIdFor(traceId, `${labelPrefix}:tool:${call.id}`);
            const toolAttrs = [
                str("langfuse.observation.type", "tool"),
                str("langfuse.observation.input", shaped(call.input, toolSpan)),
                str("gen_ai.tool.name", call.name),
                str("gen_ai.tool.call.id", call.id),
            ];
            if (call.output !== undefined)
                toolAttrs.push(str("langfuse.observation.output", shaped(call.output, toolSpan)));
            push(toolSpan, parent, call.name, call.startMs, call.endMs, toolAttrs, call.level, call.statusMessage);
        });
    };
    turn.generations.forEach((gen, i) => emitGeneration(gen, `gen:${i}`, rootId));
    turn.subagents.forEach((run) => {
        const spanId = spanIdFor(traceId, `sub:${run.id}`);
        const parentTool = run.parentToolCallId ? findToolSpan(turn, traceId, run.parentToolCallId) : undefined;
        const attrs = [str("langfuse.observation.type", "agent")];
        if (run.task)
            attrs.push(str("langfuse.observation.input", shaped(run.task, spanId)));
        if (run.output)
            attrs.push(str("langfuse.observation.output", shaped(run.output, spanId)));
        if (run.status)
            attrs.push(str("langfuse.observation.metadata.status", run.status));
        push(spanId, parentTool ?? rootId, run.name, run.startMs, run.endMs, attrs, run.status === "error" ? "ERROR" : "DEFAULT");
        run.generations.forEach((gen, i) => emitGeneration(gen, `sub:${run.id}:gen:${i}`, spanId));
    });
    turn.compactions.forEach((c, k) => {
        const spanId = spanIdFor(traceId, `compact:${k}`);
        const attrs = [str("langfuse.observation.type", "event")];
        if (c.trigger)
            attrs.push(str("langfuse.observation.metadata.trigger", c.trigger));
        if (c.detail)
            attrs.push(str("langfuse.observation.metadata.detail", JSON.stringify(c.detail)));
        push(spanId, rootId, "Context compaction", c.ts, c.ts, attrs);
    });
    // Root last: its metadata carries the turn totals computed above.
    const rootAttrs = [
        str("langfuse.observation.type", "agent"),
        str("langfuse.observation.input", shaped(turn.userPrompt, rootId)),
        attr("langfuse.trace.metadata.turn_number", turn.turnNumber),
        attr("langfuse.trace.metadata.generation_count", turn.generations.length),
        attr("langfuse.trace.metadata.tool_count", turn.generations.reduce((n, g) => n + g.toolCalls.length, 0)),
        attr("langfuse.trace.metadata.subagent_count", turn.subagents.length),
        str("langfuse.trace.metadata.status", turn.status),
        str("langfuse.trace.metadata.total_usage", usageDetails(total)),
    ];
    if (turn.finalOutput !== undefined)
        rootAttrs.push(str("langfuse.observation.output", shaped(turn.finalOutput, rootId)));
    if (turn.cwd)
        rootAttrs.push(str("langfuse.trace.metadata.cwd", turn.cwd));
    if (turn.model)
        rootAttrs.push(str("langfuse.trace.metadata.model", turn.model));
    for (const [k, v] of Object.entries(turn.metadata))
        rootAttrs.push(attr(`langfuse.trace.metadata.${k}`, v));
    push(rootId, undefined, `${label} Turn`, turn.startMs, turn.endMs, rootAttrs, turn.status === "error" ? "ERROR" : "DEFAULT");
    return { traceId, spans, totalUsage: total };
}
function findToolSpan(turn, traceId, toolCallId) {
    for (let i = 0; i < turn.generations.length; i++) {
        if (turn.generations[i].toolCalls.some((c) => c.id === toolCallId)) {
            return spanIdFor(traceId, `gen:${i}:tool:${toolCallId}`);
        }
    }
    return undefined;
}
/**
 * Packs spans into OTLP request bodies under `maxBytes` (Langfuse rejects
 * requests over 5 MB). Greedy in emission order: spans of one trace stay
 * together as long as they fit, which keeps the parent-before-child order
 * Langfuse handles best.
 */
export function packRequests(spans, serviceName, maxBytes = 4_500_000) {
    const envelope = (encoded) => `{"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":${JSON.stringify(serviceName)}}}]},"scopeSpans":[{"scope":{"name":"agent-trace","version":"0.1.0"},"spans":[${encoded.join(",")}]}]}]}`;
    const overhead = envelope([]).length;
    const requests = [];
    let batch = [];
    let size = overhead;
    for (const span of spans) {
        const encoded = JSON.stringify(span);
        const add = Buffer.byteLength(encoded) + 1;
        if (batch.length > 0 && size + add > maxBytes) {
            requests.push({ body: envelope(batch), spanCount: batch.length });
            batch = [];
            size = overhead;
        }
        batch.push(encoded);
        size += add;
    }
    if (batch.length > 0)
        requests.push({ body: envelope(batch), spanCount: batch.length });
    return requests;
}
