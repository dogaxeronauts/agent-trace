/**
 * Agent-neutral turn model. Adapters (Claude Code transcript, Cursor hook log)
 * produce a `Turn`; `project.ts` turns it into ATF spans. Nothing in here is
 * clipped: every field an adapter does not understand travels in `extra`.
 */
const AGENT_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export function isAgentName(v) {
    return typeof v === "string" && AGENT_NAME.test(v);
}
export function emptyUsage() {
    return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}
export function addUsage(a, b) {
    if (!b)
        return a;
    return { input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite };
}
export function newToolCall(init) {
    return { open: false, sources: [], subagents: [], extra: {}, ...init };
}
/** Copies every key of `payload` not in `known` into `target` (lossless remainder). */
export function collectExtra(target, payload, known, prefix = "") {
    for (const [k, v] of Object.entries(payload)) {
        if (known.has(k) || v === undefined)
            continue;
        const key = `${prefix}${k}`;
        if (!(key in target))
            target[key] = v;
        else if (JSON.stringify(target[key]) !== JSON.stringify(v))
            target[`${key}#${Object.keys(target).length}`] = v;
    }
}
