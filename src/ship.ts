import { blobHash, spanToRecord, type Batch, type Blob, type Derivation, type Manifest, type Span } from "./format/atf.js";
import { collectRefs } from "./format/refs.js";
import type { Projection } from "./project.js";

/**
 * Diff shipping. Both modes go through here: stop mode simply has nothing
 * shipped yet. A span is (re)sent when its record changed since the last
 * successful write; an object (blob, manifest, derivation) only when no earlier
 * write carried it — including everything it transitively needs (chunks,
 * derivation sources, refs inside JSON bodies and attrs).
 *
 * `ShipState` is persisted per session by the store; it is only committed after
 * the sink acknowledged the batch, so a failed write is retried next hook.
 */

export interface ShipState {
  /** traceId → shipped (trace info was written). */
  traces: Record<string, true>;
  /** `${traceId}/${spanId}` → signature of the last shipped record. */
  spans: Record<string, string>;
  /** Recently shipped object hashes, oldest first (bounded LRU). */
  blobs: string[];
}

export const KNOWN_BLOBS_MAX = 4096;

export function emptyShipState(): ShipState {
  return { traces: {}, spans: {}, blobs: [] };
}

export function spanSignature(span: Span): string {
  return blobHash(JSON.stringify(spanToRecord(span)));
}

export interface Diff {
  batch: Batch;
  /** Signatures to commit once the batch is written. */
  signatures: Record<string, string>;
}

/** Hashes a span references directly: its parts and the refs in its attrs. */
export function spanRefs(span: Span): Set<string> {
  const out = collectRefs(span.attrs);
  for (const [, hash] of span.in) out.add(hash);
  for (const [, hash] of span.out) out.add(hash);
  return out;
}

interface ObjectIndex {
  blobs: Map<string, Blob>;
  manifests: Map<string, Manifest>;
  derivations: Map<string, Derivation>;
}

function indexObjects(proj: Projection): ObjectIndex {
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
export function collectObjects(proj: Projection, roots: Iterable<string>, known: ReadonlySet<string>): { blobs: Blob[]; manifests: Manifest[]; derivations: Derivation[] } {
  const index = indexObjects(proj);
  const blobs: Blob[] = [];
  const manifests: Manifest[] = [];
  const derivations: Derivation[] = [];
  const seen = new Set<string>();
  const stack = [...roots];
  while (stack.length > 0) {
    const hash = stack.pop()!;
    if (seen.has(hash) || known.has(hash)) continue;
    seen.add(hash);
    const blob = index.blobs.get(hash);
    if (blob) blobs.push(blob);
    const manifest = index.manifests.get(hash);
    if (manifest) manifests.push(manifest);
    const derivation = index.derivations.get(hash);
    if (derivation) derivations.push(derivation);
    for (const dep of proj.deps.get(hash) ?? []) stack.push(dep);
  }
  return { blobs, manifests, derivations };
}

export function diffProjection(proj: Projection, state: ShipState): Diff {
  const known = new Set(state.blobs);
  const spans: Span[] = [];
  const signatures: Record<string, string> = {};
  const roots = new Set<string>();
  for (const span of proj.spans) {
    const key = `${span.traceId}/${span.spanId}`;
    const sig = spanSignature(span);
    if (state.spans[key] === sig) continue;
    spans.push(span);
    signatures[key] = sig;
    for (const hash of spanRefs(span)) roots.add(hash);
  }
  const objects = collectObjects(proj, roots, known);
  const traces = state.traces[proj.trace.traceId] ? [] : [proj.trace];
  const batch: Batch = { traces, spans, blobs: objects.blobs };
  if (objects.manifests.length > 0) batch.manifests = objects.manifests;
  if (objects.derivations.length > 0) batch.derivations = objects.derivations;
  return { batch, signatures };
}

/** The whole projection as one batch (what a fresh receiver needs). */
export function fullBatch(proj: Projection): Batch {
  const batch: Batch = { traces: [proj.trace], spans: proj.spans, blobs: proj.blobs };
  if (proj.manifests.length > 0) batch.manifests = proj.manifests;
  if (proj.derivations.length > 0) batch.derivations = proj.derivations;
  return batch;
}

export function objectHashes(batch: Batch): string[] {
  return [...batch.blobs.map((b) => b.hash), ...(batch.manifests ?? []).map((m) => m.hash), ...(batch.derivations ?? []).map((d) => d.hash)];
}

export function isEmptyDiff(diff: Diff): boolean {
  return diff.batch.spans.length === 0 && diff.batch.traces.length === 0 && objectHashes(diff.batch).length === 0;
}

/** Marks a written diff as shipped. Mutates and returns `state`. */
export function commitDiff(state: ShipState, diff: Diff): ShipState {
  for (const t of diff.batch.traces) state.traces[t.traceId] = true;
  Object.assign(state.spans, diff.signatures);
  const hashes = objectHashes(diff.batch);
  if (hashes.length > 0) {
    const fresh = new Set(hashes);
    state.blobs = [...state.blobs.filter((h) => !fresh.has(h)), ...fresh].slice(-KNOWN_BLOBS_MAX);
  }
  return state;
}

/** Drops span signatures of finished traces (their spans will not change again). */
export function forgetTrace(state: ShipState, traceId: string): void {
  const prefix = `${traceId}/`;
  for (const key of Object.keys(state.spans)) if (key.startsWith(prefix)) delete state.spans[key];
  delete state.traces[traceId];
}
