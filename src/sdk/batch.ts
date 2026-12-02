import * as zlib from "node:zlib";

import { batchToRecords, type Batch } from "../format/atf.js";
import type { Projection } from "../project.js";
import { collectObjects, diffProjection, emptyShipState, type Diff, type ShipState } from "../ship.js";

/**
 * `POST /v2/batch` body codec, shared by the client (hooks) and the reference
 * collector. A body is ATF records as NDJSON (one JSON array per line, the same
 * records a `.atf` frame holds), optionally compressed with zstd or gzip.
 */

/** Hard cap for a v2 body, compressed and decompressed alike (zip-bomb guard). */
export const MAX_BATCH_BYTES = 16 * 1024 * 1024;
export const NDJSON_TYPE = "application/x-ndjson";

export type BodyEncoding = "zstd" | "gzip" | "identity";

type ZstdZlib = typeof zlib & {
  zstdCompressSync?: (buf: Buffer, opts?: object) => Buffer;
  zstdDecompressSync?: (buf: Buffer, opts?: { maxOutputLength?: number }) => Buffer;
};
const z = zlib as ZstdZlib;

/** zstd ships with Node ≥ 22.15 / 23.8; older runtimes fall back to gzip. */
export const HAS_ZSTD = typeof z.zstdCompressSync === "function" && typeof z.zstdDecompressSync === "function";

/** A request body the receiver refuses; `status` is the HTTP answer. Never carries body content. */
export class BodyError extends Error {
  override readonly name = "BodyError";
  constructor(
    message: string,
    readonly status: 400 | 413 | 415,
  ) {
    super(message);
  }
}

export function encodeBody(raw: Buffer, encoding: BodyEncoding): Buffer {
  if (encoding === "zstd") {
    if (!z.zstdCompressSync) throw new Error("zstd is not available in this Node runtime");
    return z.zstdCompressSync(raw);
  }
  if (encoding === "gzip") return zlib.gzipSync(raw);
  return raw;
}

/** `Content-Encoding` header value → encoding; undefined for one this receiver cannot decode. */
export function parseEncoding(header: string | undefined): BodyEncoding | undefined {
  const value = (header ?? "").trim().toLowerCase();
  if (value === "" || value === "identity") return "identity";
  if (value === "gzip" || value === "x-gzip") return "gzip";
  if (value === "zstd" && HAS_ZSTD) return "zstd";
  return undefined;
}

/** Decompresses a request body, never producing more than `max` bytes. */
export function decodeBody(buf: Buffer, header: string | undefined, max = MAX_BATCH_BYTES): Buffer {
  const encoding = parseEncoding(header);
  if (encoding === undefined) throw new BodyError(`unsupported content-encoding: ${String(header).slice(0, 32)}`, 415);
  if (encoding === "identity") {
    if (buf.length > max) throw new BodyError("body too large", 413);
    return buf;
  }
  try {
    return encoding === "gzip" ? zlib.gunzipSync(buf, { maxOutputLength: max }) : z.zstdDecompressSync!(buf, { maxOutputLength: max });
  } catch (err) {
    if ((err as { code?: unknown }).code === "ERR_BUFFER_TOO_LARGE" || err instanceof RangeError) throw new BodyError("body too large after decompression", 413);
    throw new BodyError(`body is not valid ${encoding}`, 400);
  }
}

export function batchToNdjson(batch: Batch): string {
  return batchToRecords(batch)
    .map((r) => JSON.stringify(r))
    .join("\n")
    .concat("\n");
}

/** NDJSON → raw records (arrays); shape checks per record type are the receiver's job. */
export function parseNdjson(text: string): unknown[][] {
  const out: unknown[][] = [];
  let lineNo = 0;
  for (const line of text.split("\n")) {
    lineNo++;
    if (line.trim() === "") continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new BodyError(`line ${lineNo}: not JSON`, 400);
    }
    if (!Array.isArray(value) || typeof value[0] !== "string") throw new BodyError(`line ${lineNo}: not an ATF record`, 400);
    out.push(value);
  }
  return out;
}

// ---------------------------------------------------------------- diffs

/**
 * What one v2 POST carries for a projected turn: the spans that changed since
 * the last acknowledged batch and the objects the receiver has not acked yet.
 * The trace record always travels along, so the receiver can file every span
 * of the batch under its session without any other state.
 */
export function batchDiff(proj: Projection, ship: ShipState): Diff {
  const diff = diffProjection(proj, ship);
  diff.batch.traces = [proj.trace];
  return diff;
}

/** Everything the turn has: what a receiver that lost its objects needs. */
export function fullDiff(proj: Projection): Diff {
  return diffProjection(proj, emptyShipState());
}

/** Adds the objects behind `hashes` (transitively) to the diff's batch; returns the diff. */
export function withObjects(diff: Diff, proj: Projection, hashes: readonly string[]): Diff {
  const extra = collectObjects(proj, hashes, new Set());
  const batch = diff.batch;
  const have = new Set([...batch.blobs.map((b) => b.hash), ...(batch.manifests ?? []).map((m) => m.hash), ...(batch.derivations ?? []).map((d) => d.hash)]);
  for (const b of extra.blobs) if (!have.has(b.hash)) batch.blobs.push(b);
  // m/d go after their parts in the record order (batchToRecords), so appending keeps it valid.
  const manifests = extra.manifests.filter((m) => !have.has(m.hash));
  const derivations = extra.derivations.filter((d) => !have.has(d.hash));
  if (manifests.length > 0) batch.manifests = [...(batch.manifests ?? []), ...manifests];
  if (derivations.length > 0) batch.derivations = [...(batch.derivations ?? []), ...derivations];
  return diff;
}
