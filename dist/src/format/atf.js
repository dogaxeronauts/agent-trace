import { createHash } from "node:crypto";
import * as zlib from "node:zlib";
import { renderDerivation, DERIVE_OPS } from "./derive.js";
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
};
export const KIND_NAMES = Object.keys(Kind);
export const Part = {
    text: 0,
    thinking: 1,
    tool_call: 2,
    tool_result: 3,
    user: 4,
    attachment: 5,
    edit_diff: 6,
    raw: 7,
};
export const PART_NAMES = Object.keys(Part);
/** Parts whose blob body is the plain string; all others hold JSON text. */
export const TEXT_PARTS = new Set([Part.text, Part.thinking, Part.user]);
export const LevelCode = { DEFAULT: 0, WARNING: 1, ERROR: 2 };
const nullableStr = (v) => (typeof v === "string" && v !== "" ? v : null);
/** Lenient: anything that is not an identity-shaped object decodes to null. */
export function toIdentity(v) {
    if (v === null || typeof v !== "object" || Array.isArray(v))
        return null;
    const o = v;
    const id = { orgId: nullableStr(o.orgId), orgName: nullableStr(o.orgName), accountId: nullableStr(o.accountId), accountName: nullableStr(o.accountName) };
    return id.orgId || id.orgName || id.accountId || id.accountName ? id : null;
}
/** 16-byte content address (hex) of an already-masked blob body. */
export function blobHash(body) {
    return createHash("sha256").update(body).digest("hex").slice(0, 32);
}
export function spanToRecord(s) {
    return ["s", s.ts, s.endTs, s.traceId, s.spanId, s.parentId, s.phase, s.kind, s.name, s.model, s.level, s.statusMsg, s.usage, s.in, s.out, s.attrs];
}
export function traceToRecord(t) {
    return ["t", t.traceId, t.agent, t.sessionId, t.turn, t.cwd, t.userId, t.identity];
}
export function blobToRecord(b) {
    return ["b", b.hash, b.body];
}
export function manifestToRecord(m) {
    return ["m", m.hash, m.length, m.chunks];
}
export function derivationToRecord(d) {
    return ["d", d.hash, d.op, d.src, d.from];
}
export class AtfFormatError extends Error {
}
const HASH_RE = /^[0-9a-f]{32}$/;
export const isHash = (v) => typeof v === "string" && HASH_RE.test(v);
export function recordToManifest(r) {
    const [, hash, length, chunks] = r;
    if (r[0] !== "m" || r.length !== 4 || !isHash(hash) || typeof length !== "number" || !Number.isSafeInteger(length) || length < 0 || !Array.isArray(chunks) || !chunks.every(isHash)) {
        throw new AtfFormatError("not a manifest record");
    }
    return { hash, length, chunks: chunks };
}
export function recordToDerivation(r) {
    const [, hash, op, src, from] = r;
    if (r[0] !== "d" || r.length !== 5 || !isHash(hash) || typeof op !== "string" || !DERIVE_OPS.has(op) || !isHash(src) || typeof from !== "number" || !Number.isSafeInteger(from)) {
        throw new AtfFormatError("not a derivation record");
    }
    return { hash, op: op, src, from };
}
export function recordToSpan(r) {
    if (r[0] !== "s" || r.length !== 16)
        throw new AtfFormatError(`not a span record (len ${r.length})`);
    const [, ts, endTs, traceId, spanId, parentId, phase, kind, name, model, level, statusMsg, usage, inRefs, outRefs, attrs] = r;
    return { ts, endTs, traceId, spanId, parentId, phase, kind, name, model, level, statusMsg, usage, in: inRefs, out: outRefs, attrs };
}
export function recordToTrace(r) {
    if (r[0] !== "t" || (r.length !== 7 && r.length !== 8))
        throw new AtfFormatError("not a trace record");
    const [, traceId, agent, sessionId, turn, cwd, userId] = r;
    return { traceId, agent, sessionId, turn, cwd, userId, identity: toIdentity(r[7]) };
}
/** Objects before the spans that reference them; chunks/sources (b) before the m/d records built on them. */
export function batchToRecords(batch) {
    return [
        ...batch.traces.map(traceToRecord),
        ...batch.blobs.map(blobToRecord),
        ...(batch.manifests ?? []).map(manifestToRecord),
        ...(batch.derivations ?? []).map(derivationToRecord),
        ...batch.spans.map(spanToRecord),
    ];
}
/** Folds records into one batch; the latest record of a span wins, F over S. */
export function recordsToBatch(records) {
    const traces = new Map();
    const spans = new Map();
    const blobs = new Map();
    const manifests = new Map();
    const derivations = new Map();
    for (const r of records) {
        if (r[0] === "t") {
            const t = recordToTrace(r);
            traces.set(t.traceId, t);
        }
        else if (r[0] === "b") {
            const [, hash, body] = r;
            blobs.set(hash, { hash, body });
        }
        else if (r[0] === "m") {
            const m = recordToManifest(r);
            manifests.set(m.hash, m);
        }
        else if (r[0] === "d") {
            const d = recordToDerivation(r);
            derivations.set(d.hash, d);
        }
        else if (r[0] === "s") {
            const s = recordToSpan(r);
            const key = `${s.traceId}/${s.spanId}`;
            const prev = spans.get(key);
            if (!prev || !(prev.phase === "F" && s.phase === "S"))
                spans.set(key, s);
        }
    }
    const batch = { traces: [...traces.values()], spans: [...spans.values()], blobs: [...blobs.values()] };
    if (manifests.size > 0)
        batch.manifests = [...manifests.values()];
    if (derivations.size > 0)
        batch.derivations = [...derivations.values()];
    return batch;
}
/** Hashes an object's body is built from (chunks of a manifest, source of a derivation). */
export function objectChildren(o) {
    return "chunks" in o ? o.chunks : [o.src];
}
/**
 * Resolves any object hash (b, m or d) to its full body, verifying that the
 * rebuilt body hashes to the requested hash: a reader never sees content that
 * differs from what the writer hashed. Missing or inconsistent objects resolve
 * to undefined. Results are cached; cycles cannot recurse forever.
 */
export class BlobResolver {
    blobs = new Map();
    manifests = new Map();
    derivations = new Map();
    cache = new Map();
    resolving = new Set();
    constructor(batch) {
        if (batch)
            this.add(batch);
    }
    add(batch) {
        for (const b of batch.blobs)
            this.blobs.set(b.hash, b.body);
        for (const m of batch.manifests ?? [])
            this.manifests.set(m.hash, m);
        for (const d of batch.derivations ?? [])
            this.derivations.set(d.hash, d);
    }
    addBlob(hash, body) {
        this.blobs.set(hash, body);
    }
    addManifest(m) {
        this.manifests.set(m.hash, m);
    }
    addDerivation(d) {
        this.derivations.set(d.hash, d);
    }
    /** True when an object with this hash is known (its parts may still be missing). */
    has(hash) {
        return this.blobs.has(hash) || this.manifests.has(hash) || this.derivations.has(hash);
    }
    /** The m/d record for a hash, if it is stored that way. */
    structure(hash) {
        return this.manifests.get(hash) ?? this.derivations.get(hash);
    }
    get(hash) {
        const direct = this.blobs.get(hash);
        if (direct !== undefined)
            return direct;
        const cached = this.cache.get(hash);
        if (cached !== undefined)
            return cached;
        if (this.resolving.has(hash))
            return undefined;
        this.resolving.add(hash);
        try {
            const body = this.build(hash);
            if (body === undefined || blobHash(body) !== hash)
                return undefined;
            this.cache.set(hash, body);
            return body;
        }
        finally {
            this.resolving.delete(hash);
        }
    }
    build(hash) {
        const m = this.manifests.get(hash);
        if (m) {
            const parts = [];
            for (const c of m.chunks) {
                const body = this.get(c);
                if (body === undefined)
                    return undefined;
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
export const Codec = { none: 0, zstd: 1, gzip: 2 };
const HEADER_BYTES = 9;
const z = zlib;
let crcTable;
function crc32Fallback(buf) {
    if (!crcTable) {
        crcTable = new Uint32Array(256);
        for (let n = 0; n < 256; n++) {
            let c = n;
            for (let k = 0; k < 8; k++)
                c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
            crcTable[n] = c >>> 0;
        }
    }
    let crc = 0xffffffff;
    for (const byte of buf)
        crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
}
export function crc32(buf) {
    return z.crc32 ? z.crc32(buf) >>> 0 : crc32Fallback(buf);
}
export function preferredCodec() {
    return typeof z.zstdCompressSync === "function" ? Codec.zstd : Codec.gzip;
}
function compress(codec, raw) {
    if (codec === Codec.zstd && z.zstdCompressSync)
        return z.zstdCompressSync(raw);
    if (codec === Codec.gzip)
        return zlib.gzipSync(raw);
    return raw;
}
function decompress(codec, payload) {
    if (codec === Codec.none)
        return payload;
    if (codec === Codec.gzip)
        return zlib.gunzipSync(payload);
    if (codec === Codec.zstd) {
        if (!z.zstdDecompressSync)
            throw new AtfFormatError("zstd frame but this Node has no zstd support");
        return z.zstdDecompressSync(payload);
    }
    throw new AtfFormatError(`unknown codec ${codec}`);
}
export function encodeFrame(records, codec = preferredCodec()) {
    const raw = Buffer.from(records.map((r) => JSON.stringify(r)).join("\n"), "utf8");
    const payload = compress(codec, raw);
    const header = Buffer.alloc(HEADER_BYTES);
    header.writeUInt32LE(payload.length, 0);
    header.writeUInt32LE(crc32(payload), 4);
    header.writeUInt8(codec, 8);
    return Buffer.concat([header, payload]);
}
export function decodeFrames(buf) {
    const out = { records: [], frames: 0, corruptFrames: 0, tornBytes: 0 };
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
                if (!line)
                    continue;
                const parsed = JSON.parse(line);
                if (Array.isArray(parsed))
                    out.records.push(parsed);
            }
            out.frames++;
        }
        catch {
            out.corruptFrames++;
        }
    }
    return out;
}
