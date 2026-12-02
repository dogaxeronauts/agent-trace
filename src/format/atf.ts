import { createHash } from "node:crypto";
import * as zlib from "node:zlib";
import { renderDerivation, DERIVE_OPS, type DeriveOp } from "./derive.js";

/**
 * ATF — Agent Trace Format.
 *
 * A trace is a tree of spans. Span payloads (prompts, outputs, tool I/O,
 * diffs) are never inlined: each is an ordered list of `[part, blobHash]`
 * refs, and blob bodies travel once, content-addressed. The same file read
 * five times in a session costs one blob.
 *
 * Wire/file records (one JSON array per line):
 *   ["t", traceId, agent, sessionId, turn, cwd|null, userId|null, identity|null]   (identity optional: 7-element records stay valid)
 *   ["s", ts, endTs|null, traceId, spanId, parentId|null, phase, kind, name, model|null, level, statusMsg|null, usage|null, in, out, attrs]
 *   ["b", hash, body]
 *   ["m", hash, length, [chunkHash…]]        (v2) body = concat of the chunk bodies, length in UTF-8 bytes
 *   ["d", hash, op, srcHash, from]            (v2) body = render(op, body(srcHash), from); op ∈ {"cat-n"}
 *
 * v2 also lets attrs and JSON part bodies hold `{"$ref": hash}` values (see refs.ts).
 * Every object (b/m/d) is keyed by the hash of its full logical body, so a
 * reader that resolves m/d gets byte-identical content to a v1 writer's blob.
 */

export const ATF_VERSION = 2;

export const Kind = {
  agent: 0,
  generation: 1,
  tool: 2,
  skill: 3,
  mcp: 4,
  shell: 5,
  file_edit: 6,
  file_read: 7,
  subagent: 8,
  event: 9,
} as const;
export type KindCode = (typeof Kind)[keyof typeof Kind];
export const KIND_NAMES: readonly string[] = Object.keys(Kind);

export const Part = {
  text: 0,
  thinking: 1,
  tool_call: 2,
  tool_result: 3,
  user: 4,
  attachment: 5,
  edit_diff: 6,
  raw: 7,
} as const;
export type PartCode = (typeof Part)[keyof typeof Part];
export const PART_NAMES: readonly string[] = Object.keys(Part);

/** Parts whose blob body is the plain string; all others hold JSON text. */
export const TEXT_PARTS: ReadonlySet<number> = new Set([Part.text, Part.thinking, Part.user]);

export const LevelCode = { DEFAULT: 0, WARNING: 1, ERROR: 2 } as const;
export type LevelValue = (typeof LevelCode)[keyof typeof LevelCode];

/** S = started (still open), F = finished. A span's F record supersedes its S record. */
export type Phase = "S" | "F";

export type PartRef = [part: PartCode, hash: string];
export type UsageTuple = [input: number, output: number, cacheRead: number, cacheWrite: number];

export interface Span {
  ts: number;
  endTs: number | null;
  traceId: string;
  spanId: string;
  parentId: string | null;
  phase: Phase;
  kind: KindCode;
  name: string;
  model: string | null;
  level: LevelValue;
  statusMsg: string | null;
  usage: UsageTuple | null;
  in: PartRef[];
  out: PartRef[];
  attrs: Record<string, unknown>;
}

export interface TraceInfo {
  traceId: string;
  agent: string;
  sessionId: string;
  turn: number;
  cwd: string | null;
  userId: string | null;
  identity: Identity | null;
}

/** Who ran the agent: the account and organization it is signed in with (no e-mail). */
export interface Identity {
  orgId: string | null;
  orgName: string | null;
  accountId: string | null;
  accountName: string | null;
}

const nullableStr = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/** Lenient: anything that is not an identity-shaped object decodes to null. */
export function toIdentity(v: unknown): Identity | null {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const id: Identity = { orgId: nullableStr(o.orgId), orgName: nullableStr(o.orgName), accountId: nullableStr(o.accountId), accountName: nullableStr(o.accountName) };
  return id.orgId || id.orgName || id.accountId || id.accountName ? id : null;
}

export interface Blob {
  hash: string;
  body: string;
}

/** A large body stored as content-defined chunks (each chunk is an ordinary blob). */
export interface Manifest {
  hash: string;
  length: number;
  chunks: string[];
}

/** A body that is a verified rendering of another object. */
export interface Derivation {
  hash: string;
  op: DeriveOp;
  src: string;
  from: number;
}

export interface Batch {
  traces: TraceInfo[];
  spans: Span[];
  blobs: Blob[];
  manifests?: Manifest[];
  derivations?: Derivation[];
}

export type SpanRecord = ["s", number, number | null, string, string, string | null, Phase, KindCode, string, string | null, LevelValue, string | null, UsageTuple | null, PartRef[], PartRef[], Record<string, unknown>];
export type TraceRecord = ["t", string, string, string, number, string | null, string | null, Identity | null];
export type BlobRecord = ["b", string, string];
export type ManifestRecord = ["m", string, number, string[]];
export type DerivationRecord = ["d", string, DeriveOp, string, number];
export type AtfRecord = SpanRecord | TraceRecord | BlobRecord | ManifestRecord | DerivationRecord;

/** 16-byte content address (hex) of an already-masked blob body. */
export function blobHash(body: string): string {
  return createHash("sha256").update(body).digest("hex").slice(0, 32);
}

export function spanToRecord(s: Span): SpanRecord {
  return ["s", s.ts, s.endTs, s.traceId, s.spanId, s.parentId, s.phase, s.kind, s.name, s.model, s.level, s.statusMsg, s.usage, s.in, s.out, s.attrs];
}

export function traceToRecord(t: TraceInfo): TraceRecord {
  return ["t", t.traceId, t.agent, t.sessionId, t.turn, t.cwd, t.userId, t.identity];
}

export function blobToRecord(b: Blob): BlobRecord {
  return ["b", b.hash, b.body];
}

export function manifestToRecord(m: Manifest): ManifestRecord {
  return ["m", m.hash, m.length, m.chunks];
}

export function derivationToRecord(d: Derivation): DerivationRecord {
  return ["d", d.hash, d.op, d.src, d.from];
}

export class AtfFormatError extends Error {}

const HASH_RE = /^[0-9a-f]{32}$/;
export const isHash = (v: unknown): v is string => typeof v === "string" && HASH_RE.test(v);

export function recordToManifest(r: readonly unknown[]): Manifest {
  const [, hash, length, chunks] = r;
  if (r[0] !== "m" || r.length !== 4 || !isHash(hash) || typeof length !== "number" || !Number.isSafeInteger(length) || length < 0 || !Array.isArray(chunks) || !chunks.every(isHash)) {
    throw new AtfFormatError("not a manifest record");
  }
  return { hash, length, chunks: chunks as string[] };
}

export function recordToDerivation(r: readonly unknown[]): Derivation {
  const [, hash, op, src, from] = r;
  if (r[0] !== "d" || r.length !== 5 || !isHash(hash) || typeof op !== "string" || !DERIVE_OPS.has(op) || !isHash(src) || typeof from !== "number" || !Number.isSafeInteger(from)) {
    throw new AtfFormatError("not a derivation record");
  }
  return { hash, op: op as DeriveOp, src, from };
}

export function recordToSpan(r: readonly unknown[]): Span {
  if (r[0] !== "s" || r.length !== 16) throw new AtfFormatError(`not a span record (len ${r.length})`);
  const [, ts, endTs, traceId, spanId, parentId, phase, kind, name, model, level, statusMsg, usage, inRefs, outRefs, attrs] = r as SpanRecord;
  return { ts, endTs, traceId, spanId, parentId, phase, kind, name, model, level, statusMsg, usage, in: inRefs, out: outRefs, attrs };
}

export function recordToTrace(r: readonly unknown[]): TraceInfo {
  if (r[0] !== "t" || (r.length !== 7 && r.length !== 8)) throw new AtfFormatError("not a trace record");
  const [, traceId, agent, sessionId, turn, cwd, userId] = r as TraceRecord;
  return { traceId, agent, sessionId, turn, cwd, userId, identity: toIdentity(r[7]) };
}

/** Objects before the spans that reference them; chunks/sources (b) before the m/d records built on them. */
export function batchToRecords(batch: Batch): AtfRecord[] {
  return [
    ...batch.traces.map(traceToRecord),
    ...batch.blobs.map(blobToRecord),
    ...(batch.manifests ?? []).map(manifestToRecord),
    ...(batch.derivations ?? []).map(derivationToRecord),
    ...batch.spans.map(spanToRecord),
  ];
}

/** Folds records into one batch; the latest record of a span wins, F over S. */
export function recordsToBatch(records: Iterable<readonly unknown[]>): Batch {
  const traces = new Map<string, TraceInfo>();
  const spans = new Map<string, Span>();
  const blobs = new Map<string, Blob>();
  const manifests = new Map<string, Manifest>();
  const derivations = new Map<string, Derivation>();
  for (const r of records) {
    if (r[0] === "t") {
      const t = recordToTrace(r);
      traces.set(t.traceId, t);
    } else if (r[0] === "b") {
      const [, hash, body] = r as BlobRecord;
      blobs.set(hash, { hash, body });
    } else if (r[0] === "m") {
      const m = recordToManifest(r);
      manifests.set(m.hash, m);
    } else if (r[0] === "d") {
      const d = recordToDerivation(r);
      derivations.set(d.hash, d);
    } else if (r[0] === "s") {
      const s = recordToSpan(r);
      const key = `${s.traceId}/${s.spanId}`;
      const prev = spans.get(key);
      if (!prev || !(prev.phase === "F" && s.phase === "S")) spans.set(key, s);
    }
  }
  const batch: Batch = { traces: [...traces.values()], spans: [...spans.values()], blobs: [...blobs.values()] };
  if (manifests.size > 0) batch.manifests = [...manifests.values()];
  if (derivations.size > 0) batch.derivations = [...derivations.values()];
  return batch;
}

/** Hashes an object's body is built from (chunks of a manifest, source of a derivation). */
export function objectChildren(o: Manifest | Derivation): string[] {
  return "chunks" in o ? o.chunks : [o.src];
}

/**
 * Resolves any object hash (b, m or d) to its full body, verifying that the
 * rebuilt body hashes to the requested hash: a reader never sees content that
 * differs from what the writer hashed. Missing or inconsistent objects resolve
 * to undefined. Results are cached; cycles cannot recurse forever.
 */
export class BlobResolver {
  private readonly blobs = new Map<string, string>();
  private readonly manifests = new Map<string, Manifest>();
  private readonly derivations = new Map<string, Derivation>();
  private readonly cache = new Map<string, string>();
  private readonly resolving = new Set<string>();

  constructor(batch?: Pick<Batch, "blobs" | "manifests" | "derivations">) {
    if (batch) this.add(batch);
  }

  add(batch: Pick<Batch, "blobs" | "manifests" | "derivations">): void {
    for (const b of batch.blobs) this.blobs.set(b.hash, b.body);
    for (const m of batch.manifests ?? []) this.manifests.set(m.hash, m);
    for (const d of batch.derivations ?? []) this.derivations.set(d.hash, d);
  }

  addBlob(hash: string, body: string): void {
    this.blobs.set(hash, body);
  }

  addManifest(m: Manifest): void {
    this.manifests.set(m.hash, m);
  }

  addDerivation(d: Derivation): void {
    this.derivations.set(d.hash, d);
  }

  /** True when an object with this hash is known (its parts may still be missing). */
  has(hash: string): boolean {
    return this.blobs.has(hash) || this.manifests.has(hash) || this.derivations.has(hash);
  }

  /** The m/d record for a hash, if it is stored that way. */
  structure(hash: string): Manifest | Derivation | undefined {
    return this.manifests.get(hash) ?? this.derivations.get(hash);
  }

  get(hash: string): string | undefined {
    const direct = this.blobs.get(hash);
    if (direct !== undefined) return direct;
    const cached = this.cache.get(hash);
    if (cached !== undefined) return cached;
    if (this.resolving.has(hash)) return undefined;
    this.resolving.add(hash);
    try {
      const body = this.build(hash);
      if (body === undefined || blobHash(body) !== hash) return undefined;
      this.cache.set(hash, body);
      return body;
    } finally {
      this.resolving.delete(hash);
    }
  }

  private build(hash: string): string | undefined {
    const m = this.manifests.get(hash);
    if (m) {
      const parts: string[] = [];
      for (const c of m.chunks) {
        const body = this.get(c);
        if (body === undefined) return undefined;
        parts.push(body);
      }
      const body = parts.join("");
      return Buffer.byteLength(body, "utf8") === m.length ? body : undefined;
    }
    const d = this.derivations.get(hash);
    if (d) {
      const src = this.get(d.src);
      return src === undefined ? undefined : renderDerivation(d.op, src, d.from);
    }
    return undefined;
  }
}

// ---------------------------------------------------------------- framing

/**
 * File frame: [u32 payloadLen][u32 crc32(payload)][u8 codec][payload].
 * Payload = compressed newline-separated JSON records. A torn trailing frame
 * (crash mid-append) or a corrupt one is skipped; every other frame is read.
 */
export const Codec = { none: 0, zstd: 1, gzip: 2 } as const;
export type CodecValue = (typeof Codec)[keyof typeof Codec];
const HEADER_BYTES = 9;

type ZstdZlib = typeof zlib & {
  zstdCompressSync?: (buf: Buffer) => Buffer;
  zstdDecompressSync?: (buf: Buffer) => Buffer;
  crc32?: (data: Buffer | string, value?: number) => number;
};
const z = zlib as ZstdZlib;

let crcTable: Uint32Array | undefined;
function crc32Fallback(buf: Buffer): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const byte of buf) crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export function crc32(buf: Buffer): number {
  return z.crc32 ? z.crc32(buf) >>> 0 : crc32Fallback(buf);
}

export function preferredCodec(): CodecValue {
  return typeof z.zstdCompressSync === "function" ? Codec.zstd : Codec.gzip;
}

function compress(codec: CodecValue, raw: Buffer): Buffer {
  if (codec === Codec.zstd && z.zstdCompressSync) return z.zstdCompressSync(raw);
  if (codec === Codec.gzip) return zlib.gzipSync(raw);
  return raw;
}

function decompress(codec: number, payload: Buffer): Buffer {
  if (codec === Codec.none) return payload;
  if (codec === Codec.gzip) return zlib.gunzipSync(payload);
  if (codec === Codec.zstd) {
    if (!z.zstdDecompressSync) throw new AtfFormatError("zstd frame but this Node has no zstd support");
    return z.zstdDecompressSync(payload);
  }
  throw new AtfFormatError(`unknown codec ${codec}`);
}

export function encodeFrame(records: readonly AtfRecord[], codec: CodecValue = preferredCodec()): Buffer {
  const raw = Buffer.from(records.map((r) => JSON.stringify(r)).join("\n"), "utf8");
  const payload = compress(codec, raw);
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt32LE(payload.length, 0);
  header.writeUInt32LE(crc32(payload), 4);
  header.writeUInt8(codec, 8);
  return Buffer.concat([header, payload]);
}

export interface DecodeResult {
  records: unknown[][];
  frames: number;
  corruptFrames: number;
  /** Bytes of a torn trailing frame (0 when the file ends cleanly). */
  tornBytes: number;
}

export function decodeFrames(buf: Buffer): DecodeResult {
  const out: DecodeResult = { records: [], frames: 0, corruptFrames: 0, tornBytes: 0 };
  let pos = 0;
  while (pos < buf.length) {
    if (buf.length - pos < HEADER_BYTES) {
      out.tornBytes = buf.length - pos;
      break;
    }
    const len = buf.readUInt32LE(pos);
    const crc = buf.readUInt32LE(pos + 4);
    const codec = buf.readUInt8(pos + 8);
    const start = pos + HEADER_BYTES;
    if (start + len > buf.length) {
      out.tornBytes = buf.length - pos;
      break;
    }
    const payload = buf.subarray(start, start + len);
    pos = start + len;
    if (crc32(payload) !== crc) {
      out.corruptFrames++;
      continue;
    }
    try {
      for (const line of decompress(codec, payload).toString("utf8").split("\n")) {
        if (!line) continue;
        const parsed: unknown = JSON.parse(line);
        if (Array.isArray(parsed)) out.records.push(parsed);
      }
      out.frames++;
    } catch {
      out.corruptFrames++;
    }
  }
  return out;
}
