import { BlobResolver, TEXT_PARTS, type Span } from "./atf.js";
import { collectRefs, decodeAttrs, decodeRefs, mayHoldRefs } from "./refs.js";

/**
 * Logical (v1-shaped) view of stored ATF: what a reader shows. Manifests and
 * derivations are resolved to whole bodies, refs in attrs and in JSON part
 * bodies are replaced by the values they point to. Data stored by a v1 writer
 * passes through unchanged, so one reader handles both versions.
 */

/** A span with its attrs decoded (unresolvable refs stay as ref objects). */
export function logicalSpan(span: Span, resolver: BlobResolver): Span {
  if (!mayHoldRefs(JSON.stringify(span.attrs))) return span;
  return { ...span, attrs: decodeAttrs(span.attrs, (h) => resolver.get(h)) };
}

/** The full body of a part, with refs inside a JSON body decoded. */
export function logicalBody(part: number, hash: string, resolver: BlobResolver): string | undefined {
  const body = resolver.get(hash);
  if (body === undefined || TEXT_PARTS.has(part) || !mayHoldRefs(body)) return body;
  try {
    return JSON.stringify(decodeRefs(JSON.parse(body) as unknown, (h) => resolver.get(h)));
  } catch {
    return body;
  }
}

/** Part bodies of the given spans, keyed by hash. */
export function logicalBlobs(spans: readonly Span[], resolver: BlobResolver): Record<string, string> {
  const out: Record<string, string> = {};
  for (const s of spans) {
    for (const [part, hash] of [...s.in, ...s.out]) {
      if (hash in out) continue;
      const body = logicalBody(part, hash, resolver);
      if (body !== undefined) out[hash] = body;
    }
  }
  return out;
}

/** Every object hash the span needs, transitively (parts, attr refs, refs in JSON bodies, m/d children). */
export function referencedObjects(span: Span, resolver: BlobResolver): Set<string> {
  const out = new Set<string>();
  const stack = [...collectRefs(span.attrs), ...span.in.map(([, h]) => h), ...span.out.map(([, h]) => h)];
  while (stack.length > 0) {
    const hash = stack.pop()!;
    if (out.has(hash)) continue;
    out.add(hash);
    const structure = resolver.structure(hash);
    if (structure) stack.push(...("chunks" in structure ? structure.chunks : [structure.src]));
    const body = resolver.get(hash);
    if (body !== undefined && mayHoldRefs(body)) {
      try {
        stack.push(...collectRefs(JSON.parse(body) as unknown));
      } catch {
        // text body that merely mentions "$ref": no refs
      }
    }
  }
  return out;
}
