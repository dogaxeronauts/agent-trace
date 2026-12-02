import { readFileSync, statSync } from "node:fs";

import { traceIdFor } from "../core/ids.js";
import { isAgentName, type AgentKind } from "../core/model.js";
import {
  AtfFormatError,
  BlobResolver,
  blobHash,
  decodeFrames,
  isHash,
  KIND_NAMES,
  objectChildren,
  recordsToBatch,
  type Batch,
  type Identity,
} from "../format/atf.js";
import { BodyError } from "../sdk/batch.js";
import { objectHashes, spanRefs } from "../ship.js";

/**
 * Receiver side of `POST /v2/batch`: validates a batch of ATF records before
 * anything is written, and answers which referenced objects the receiver does
 * not hold yet. Every failure is a `BodyError` carrying the HTTP status.
 */

export interface ValidBatch {
  agent: AgentKind;
  sessionId: string;
  batch: Batch;
}

const MAX_SESSION_ID = 256;
const MAX_SPAN_ID = 64;

const isNullableString = (v: unknown): boolean => v === null || typeof v === "string";
const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function isPartRefList(v: unknown): boolean {
  return Array.isArray(v) && v.every((p) => Array.isArray(p) && p.length === 2 && Number.isSafeInteger(p[0]) && isHash(p[1]));
}

/** Shape check of a span record (`recordToSpan` only checks the arity). */
function checkSpanRecord(r: readonly unknown[], line: number): void {
  const fail = (what: string): never => {
    throw new BodyError(`record ${line}: span ${what}`, 400);
  };
  if (r.length !== 16) fail("has the wrong arity");
  const [, ts, endTs, traceId, spanId, parentId, phase, kind, name, model, level, statusMsg, usage, inRefs, outRefs, attrs] = r;
  if (!isFiniteNumber(ts) || !(endTs === null || isFiniteNumber(endTs))) fail("timestamps are invalid");
  if (!isHash(traceId)) fail("traceId is invalid");
  if (typeof spanId !== "string" || spanId === "" || spanId.length > MAX_SPAN_ID) fail("spanId is invalid");
  if (!(parentId === null || (typeof parentId === "string" && parentId.length <= MAX_SPAN_ID))) fail("parentId is invalid");
  if (phase !== "S" && phase !== "F") fail("phase is invalid");
  if (!Number.isSafeInteger(kind) || (kind as number) < 0 || (kind as number) >= KIND_NAMES.length) fail("kind is invalid");
  if (typeof name !== "string" || !isNullableString(model) || !isNullableString(statusMsg)) fail("name/model/statusMsg are invalid");
  if (level !== 0 && level !== 1 && level !== 2) fail("level is invalid");
  if (!(usage === null || (Array.isArray(usage) && usage.length === 4 && usage.every(isFiniteNumber)))) fail("usage is invalid");
  if (!isPartRefList(inRefs) || !isPartRefList(outRefs)) fail("part refs are invalid");
  if (!isPlainObject(attrs)) fail("attrs is not an object");
}

function checkTraceRecord(r: readonly unknown[], line: number): void {
  const [, traceId, agent, sessionId, turn, cwd, userId] = r;
  const ok =
    (r.length === 7 || r.length === 8) &&
    isHash(traceId) &&
    isAgentName(agent) &&
    typeof sessionId === "string" &&
    sessionId !== "" &&
    sessionId.length <= MAX_SESSION_ID &&
    Number.isSafeInteger(turn) &&
    (turn as number) >= 0 &&
    isNullableString(cwd) &&
    isNullableString(userId);
  if (!ok) throw new BodyError(`record ${line}: trace record is invalid`, 400);
}

/**
 * Parses and validates the records of one batch:
 *  - every record has a known type and a valid shape; blob bodies hash to their id;
 *  - every trace belongs to one session and its id is the deterministic id of its turn;
 *  - every span belongs to a trace the batch declares;
 *  - m/d records whose parts are all in the batch rebuild to their own hash.
 */
export function validateBatch(records: readonly unknown[][]): ValidBatch {
  records.forEach((r, i) => {
    const line = i + 1;
    switch (r[0]) {
      case "t":
        return checkTraceRecord(r, line);
      case "s":
        return checkSpanRecord(r, line);
      case "b": {
        const [, hash, body] = r;
        if (r.length !== 3 || !isHash(hash) || typeof body !== "string") throw new BodyError(`record ${line}: blob record is invalid`, 400);
        if (blobHash(body) !== hash) throw new BodyError(`record ${line}: blob body does not match its hash ${hash}`, 400);
        return;
      }
      case "m":
      case "d":
        return; // shape checked by recordsToBatch below
      default:
        throw new BodyError(`record ${line}: unknown record type ${JSON.stringify(String(r[0]).slice(0, 8))}`, 400);
    }
  });

  let batch: Batch;
  try {
    batch = recordsToBatch(records);
  } catch (err) {
    if (err instanceof AtfFormatError) throw new BodyError(err.message, 400);
    throw err;
  }

  const [first] = batch.traces;
  if (!first) throw new BodyError("batch declares no trace", 400);
  const agent = first.agent;
  const sessionId = first.sessionId;
  const traceIds = new Set<string>();
  for (const t of batch.traces) {
    if (t.agent !== agent || t.sessionId !== sessionId) throw new BodyError("all traces of a batch must belong to one session", 400);
    if (t.traceId !== traceIdFor(t.agent, t.sessionId, t.turn)) throw new BodyError(`trace ${t.traceId} is not the id of turn ${t.turn}`, 400);
    traceIds.add(t.traceId);
  }
  for (const s of batch.spans) if (!traceIds.has(s.traceId)) throw new BodyError(`span ${s.spanId} belongs to an undeclared trace`, 400);

  verifyStructures(batch);
  return { agent, sessionId, batch };
}

/** m/d records that the batch alone can rebuild must rebuild to their hash. */
function verifyStructures(batch: Batch): void {
  const structures = [...(batch.manifests ?? []), ...(batch.derivations ?? [])];
  if (structures.length === 0) return;
  const blobs = new Set(batch.blobs.map((b) => b.hash));
  const byHash = new Map(structures.map((o) => [o.hash, o]));
  const memo = new Map<string, boolean>();
  const complete = (hash: string, depth: number): boolean => {
    if (blobs.has(hash)) return true;
    const known = memo.get(hash);
    if (known !== undefined) return known;
    const o = byHash.get(hash);
    memo.set(hash, false); // cycles are incomplete
    const ok = o !== undefined && depth < 64 && objectChildren(o).every((c) => complete(c, depth + 1));
    memo.set(hash, ok);
    return ok;
  };
  const resolver = new BlobResolver(batch);
  for (const o of structures) {
    if (complete(o.hash, 0) && resolver.get(o.hash) === undefined) throw new BodyError(`object ${o.hash} does not rebuild to its hash`, 400);
  }
}

/**
 * Hashes the batch needs but neither carries nor finds in `known`: parts and
 * attr refs of its spans, children of its m/d records. Refs inside JSON blob
 * bodies are the sender's responsibility (it ships a body with its deps).
 */
export function missingObjects(batch: Batch, known: ReadonlySet<string>): string[] {
  const carried = new Set(objectHashes(batch));
  const needed = new Set<string>();
  for (const s of batch.spans) for (const h of spanRefs(s)) needed.add(h);
  for (const o of [...(batch.manifests ?? []), ...(batch.derivations ?? [])]) for (const h of objectChildren(o)) needed.add(h);
  return [...needed].filter((h) => !carried.has(h) && !known.has(h)).sort();
}

/** Replaces whatever identity the client sent with the authenticated key's (or none). */
export function stampIdentity(batch: Batch, identity: Identity | null): Batch {
  return { ...batch, traces: batch.traces.map((t) => ({ ...t, identity })) };
}

interface IndexEntry {
  size: number;
  mtimeMs: number;
  hashes: Set<string>;
}

/**
 * Object hashes (b/m/d) each session file already holds. Built from the file
 * once, then kept current by `afterWrite`; a size or mtime change made by
 * anyone else triggers a rebuild. Bounded LRU over sessions.
 */
export class ObjectIndex {
  private readonly entries = new Map<string, IndexEntry>();

  constructor(private readonly maxSessions = 64) {
    if (!(maxSessions > 0)) throw new RangeError("maxSessions must be positive");
  }

  known(path: string): ReadonlySet<string> {
    const stat = statOrUndefined(path);
    if (!stat) {
      this.entries.delete(path);
      return new Set();
    }
    const cached = this.entries.get(path);
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
      this.touch(path, cached);
      return cached.hashes;
    }
    const hashes = new Set<string>();
    for (const r of decodeFrames(readFileSync(path)).records) {
      if ((r[0] === "b" || r[0] === "m" || r[0] === "d") && isHash(r[1])) hashes.add(r[1]);
    }
    this.touch(path, { size: stat.size, mtimeMs: stat.mtimeMs, hashes });
    return hashes;
  }

  /** Records what the caller just appended to `path` (call under the session lock). */
  afterWrite(path: string, hashes: readonly string[]): void {
    const stat = statOrUndefined(path);
    const entry = this.entries.get(path);
    if (!stat || !entry) {
      this.entries.delete(path);
      return;
    }
    for (const h of hashes) entry.hashes.add(h);
    entry.size = stat.size;
    entry.mtimeMs = stat.mtimeMs;
  }

  private touch(path: string, entry: IndexEntry): void {
    this.entries.delete(path);
    this.entries.set(path, entry);
    while (this.entries.size > this.maxSessions) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}

function statOrUndefined(path: string): { size: number; mtimeMs: number } | undefined {
  try {
    const s = statSync(path);
    return { size: s.size, mtimeMs: s.mtimeMs };
  } catch {
    return undefined;
  }
}
