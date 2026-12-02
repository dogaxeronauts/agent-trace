/**
 * Blob references inside JSON values (ATF v2).
 *
 * Large attribute values and nested payloads are moved into content-addressed
 * blobs and replaced by a reference object, so a value that appears in several
 * places (a file's content in `toolUseResult`, the same tool output in the next
 * request's `tool_result`) is stored once:
 *
 *   {"$ref": "<hash>"}           the blob body is the string itself
 *   {"$ref": "<hash>", "j": 1}   the blob body is canonical JSON (may hold refs itself)
 *
 * Losslessness: a literal object that happens to have one of the reserved
 * shapes (a ref, or `{"$lit": …}`) is escaped as `{"$lit": <object>}`, whose
 * own keys are taken literally while its values are decoded as usual. JSON
 * Schema `{"$ref": "#/…"}` never needs escaping: a ref's value is always 32 hex.
 */

export const REF_KEY = "$ref";
export const LIT_KEY = "$lit";
/** Values whose serialized size is above this many UTF-8 bytes become blobs. */
export const REF_THRESHOLD = 4096;

const HASH = /^[0-9a-f]{32}$/;

/** Stores a body as a blob and returns its hash; `json` says whether the body is canonical JSON. */
export type RefPut = (body: string, json: boolean) => string;
export type RefGet = (hash: string) => string | undefined;

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** `{"$ref": hash}` or `{"$ref": hash, "j": 1}`; returns the hash and whether the body is JSON. */
export function asRef(v: unknown): { hash: string; json: boolean } | undefined {
  if (!isPlainObject(v)) return undefined;
  const keys = Object.keys(v);
  const hash = v[REF_KEY];
  if (typeof hash !== "string" || !HASH.test(hash)) return undefined;
  if (keys.length === 1) return { hash, json: false };
  if (keys.length === 2 && v.j === 1) return { hash, json: true };
  return undefined;
}

function isLit(v: Record<string, unknown>): boolean {
  const keys = Object.keys(v);
  return keys.length === 1 && keys[0] === LIT_KEY;
}

/** Stable JSON: object keys sorted, `undefined` members dropped. Same value ⇒ same bytes ⇒ same hash. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined || typeof x === "function" ? "null" : canonicalJson(x))).join(",")}]`;
  if (isPlainObject(v)) {
    if (typeof (v as { toJSON?: unknown }).toJSON === "function") return canonicalJson((v as { toJSON: () => unknown }).toJSON());
    const keys = Object.keys(v)
      .filter((k) => v[k] !== undefined && typeof v[k] !== "function")
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

const utf8Bytes = (s: string): number => Buffer.byteLength(s, "utf8");

/**
 * Bottom-up: children are encoded first, then a string or container whose
 * serialized size exceeds `threshold` is replaced by a ref to a new blob.
 * `threshold = Infinity` only escapes (no blobs are created).
 */
export function encodeRefs(value: unknown, put: RefPut, threshold: number = REF_THRESHOLD): unknown {
  if (typeof value === "string") {
    return value.length * 3 > threshold && utf8Bytes(value) > threshold ? { [REF_KEY]: put(value, false) } : value;
  }
  if (Array.isArray(value)) return extract(value.map((x) => (x === undefined ? null : encodeRefs(x, put, threshold))), put, threshold);
  if (isPlainObject(value)) {
    const inner: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(value)) if (x !== undefined) inner[k] = encodeRefs(x, put, threshold);
    const escaped = asRef(value) || isLit(value) ? { [LIT_KEY]: inner } : inner;
    return extract(escaped, put, threshold);
  }
  return value;
}

function extract(container: unknown[] | Record<string, unknown>, put: RefPut, threshold: number): unknown {
  if (threshold === Number.POSITIVE_INFINITY) return container;
  const body = canonicalJson(container);
  return utf8Bytes(body) > threshold ? { [REF_KEY]: put(body, true), j: 1 } : container;
}

/** Escapes reserved shapes without creating blobs: what every non-attr JSON body goes through. */
export function escapeRefs(value: unknown): unknown {
  return encodeRefs(value, () => {
    throw new Error("escapeRefs never creates blobs");
  }, Number.POSITIVE_INFINITY);
}

/**
 * Inverse of `encodeRefs`. A ref whose blob is not available (or whose JSON
 * body does not parse) is left in place, so a partial view still renders.
 */
export function decodeRefs(value: unknown, get: RefGet): unknown {
  if (Array.isArray(value)) return value.map((x) => decodeRefs(x, get));
  if (!isPlainObject(value)) return value;
  const ref = asRef(value);
  if (ref) {
    const body = get(ref.hash);
    if (body === undefined) return value;
    if (!ref.json) return body;
    try {
      return decodeRefs(JSON.parse(body) as unknown, get);
    } catch {
      return value;
    }
  }
  const source = isLit(value) && isPlainObject(value[LIT_KEY]) ? (value[LIT_KEY] as Record<string, unknown>) : value;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(source)) out[k] = decodeRefs(x, get);
  return out;
}

/** Hashes referenced directly by `value` (not those inside the referenced blobs). */
export function collectRefs(value: unknown, into: Set<string> = new Set()): Set<string> {
  if (Array.isArray(value)) {
    for (const x of value) collectRefs(x, into);
  } else if (isPlainObject(value)) {
    const ref = asRef(value);
    if (ref) into.add(ref.hash);
    else for (const x of Object.values(value)) collectRefs(x, into);
  }
  return into;
}

/** Cheap pre-check before parsing a JSON body for refs. */
export function mayHoldRefs(body: string): boolean {
  return body.includes(`"${REF_KEY}"`) || body.includes(`"${LIT_KEY}"`);
}

/**
 * Attributes are encoded value by value (the attrs object itself always stays
 * an object): each top-level value may become a ref, nested values likewise.
 */
export function encodeAttrs(attrs: Record<string, unknown>, put: RefPut, threshold: number = REF_THRESHOLD): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined) out[k] = encodeRefs(v, put, threshold);
  return out;
}

export function decodeAttrs(attrs: Record<string, unknown>, get: RefGet): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(attrs)) out[k] = decodeRefs(v, get);
  return out;
}
