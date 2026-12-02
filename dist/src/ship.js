import { blobHash, spanToRecord } from "./format/atf.js";
import { collectRefs } from "./format/refs.js";
export const KNOWN_BLOBS_MAX = 4096;
export function emptyShipState() {
    return { traces: {}, spans: {}, blobs: [] };
}
export function spanSignature(span) {
    return blobHash(JSON.stringify(spanToRecord(span)));
}
/** Hashes a span references directly: its parts and the refs in its attrs. */
export function spanRefs(span) {
    const out = collectRefs(span.attrs);
    for (const [, hash] of span.in)
        out.add(hash);
    for (const [, hash] of span.out)
        out.add(hash);
    return out;
}
function indexObjects(proj) {
    return {
        blobs: new Map(proj.blobs.map((b) => [b.hash, b])),
        manifests: new Map(proj.manifests.map((m) => [m.hash, m])),
        derivations: new Map(proj.derivations.map((d) => [d.hash, d])),
    };
}
/**
 * Objects a set of root hashes needs, minus those already known to the
 * receiver. A known object is assumed complete (its parts were sent with it),
 * so the walk stops there.
 */
export function collectObjects(proj, roots, known) {
    const index = indexObjects(proj);
    const blobs = [];
    const manifests = [];
    const derivations = [];
    const seen = new Set();
    const stack = [...roots];
    while (stack.length > 0) {
        const hash = stack.pop();
        if (seen.has(hash) || known.has(hash))
            continue;
        seen.add(hash);
        const blob = index.blobs.get(hash);
        if (blob)
            blobs.push(blob);
        const manifest = index.manifests.get(hash);
        if (manifest)
            manifests.push(manifest);
        const derivation = index.derivations.get(hash);
        if (derivation)
            derivations.push(derivation);
        for (const dep of proj.deps.get(hash) ?? [])
            stack.push(dep);
    }
    return { blobs, manifests, derivations };
}
export function diffProjection(proj, state) {
    const known = new Set(state.blobs);
    const spans = [];
    const signatures = {};
    const roots = new Set();
    for (const span of proj.spans) {
        const key = `${span.traceId}/${span.spanId}`;
        const sig = spanSignature(span);
        if (state.spans[key] === sig)
            continue;
        spans.push(span);
        signatures[key] = sig;
        for (const hash of spanRefs(span))
            roots.add(hash);
    }
    const objects = collectObjects(proj, roots, known);
    const traces = state.traces[proj.trace.traceId] ? [] : [proj.trace];
    const batch = { traces, spans, blobs: objects.blobs };
    if (objects.manifests.length > 0)
        batch.manifests = objects.manifests;
    if (objects.derivations.length > 0)
        batch.derivations = objects.derivations;
    return { batch, signatures };
}
/** The whole projection as one batch (what a fresh receiver needs). */
export function fullBatch(proj) {
    const batch = { traces: [proj.trace], spans: proj.spans, blobs: proj.blobs };
    if (proj.manifests.length > 0)
        batch.manifests = proj.manifests;
    if (proj.derivations.length > 0)
        batch.derivations = proj.derivations;
    return batch;
}
export function objectHashes(batch) {
    return [...batch.blobs.map((b) => b.hash), ...(batch.manifests ?? []).map((m) => m.hash), ...(batch.derivations ?? []).map((d) => d.hash)];
}
export function isEmptyDiff(diff) {
    return diff.batch.spans.length === 0 && diff.batch.traces.length === 0 && objectHashes(diff.batch).length === 0;
}
/** Marks a written diff as shipped. Mutates and returns `state`. */
export function commitDiff(state, diff) {
    for (const t of diff.batch.traces)
        state.traces[t.traceId] = true;
    Object.assign(state.spans, diff.signatures);
    const hashes = objectHashes(diff.batch);
    if (hashes.length > 0) {
        const fresh = new Set(hashes);
        state.blobs = [...state.blobs.filter((h) => !fresh.has(h)), ...fresh].slice(-KNOWN_BLOBS_MAX);
    }
    return state;
}
/** Drops span signatures of finished traces (their spans will not change again). */
export function forgetTrace(state, traceId) {
    const prefix = `${traceId}/`;
    for (const key of Object.keys(state.spans))
        if (key.startsWith(prefix))
            delete state.spans[key];
    delete state.traces[traceId];
}
