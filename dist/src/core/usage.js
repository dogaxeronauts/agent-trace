function nonNegative(value) {
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}
/** Anthropic usage block: `input_tokens` already excludes both cache buckets. */
export function usageFromAnthropic(raw) {
    if (!raw || typeof raw !== "object")
        return undefined;
    const u = raw;
    return {
        input: nonNegative(u.input_tokens),
        output: nonNegative(u.output_tokens),
        cacheRead: nonNegative(u.cache_read_input_tokens),
        cacheWrite: nonNegative(u.cache_creation_input_tokens),
    };
}
/** Cursor `stop` usage: `input_tokens` is the total and includes both cache buckets. */
export function usageFromCursorTotals(raw) {
    if (raw.input_tokens === undefined && raw.output_tokens === undefined)
        return undefined;
    const cacheRead = nonNegative(raw.cache_read_tokens);
    const cacheWrite = nonNegative(raw.cache_write_tokens);
    return {
        input: Math.max(0, nonNegative(raw.input_tokens) - cacheRead - cacheWrite),
        output: nonNegative(raw.output_tokens),
        cacheRead,
        cacheWrite,
    };
}
/**
 * One entry per request id. Claude Code writes one transcript line per content
 * block and repeats the full usage on each of them (measured: 1,315 lines for
 * 581 requests), so summing lines over-counts by ~2.3×. Merging takes the
 * per-bucket maximum, which is also correct if an early streamed line carried a
 * partial output count.
 */
export class UsageLedger {
    byRequest = new Map();
    record(requestId, usage) {
        const prev = this.byRequest.get(requestId);
        this.byRequest.set(requestId, prev
            ? {
                input: Math.max(prev.input, usage.input),
                output: Math.max(prev.output, usage.output),
                cacheRead: Math.max(prev.cacheRead, usage.cacheRead),
                cacheWrite: Math.max(prev.cacheWrite, usage.cacheWrite),
            }
            : { ...usage });
    }
    get(requestId) {
        return this.byRequest.get(requestId);
    }
    get size() {
        return this.byRequest.size;
    }
}
