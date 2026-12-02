import { closeSync, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";

import { BlobResolver, Kind, LevelCode, decodeFrames, recordToDerivation, recordToManifest, recordToSpan, recordToTrace, type BlobRecord, type Identity, type Span, type TraceInfo } from "../format/atf.js";
import { logicalBlobs, logicalSpan } from "../format/view.js";

/**
 * In-memory view over a directory of .atf files, fed incrementally:
 * each file is read from the last complete frame onwards, so a refresh costs
 * only the bytes appended since the previous one. Same merge rule as
 * `recordsToBatch`: the latest record of a span wins, but F is never replaced by S.
 */

export interface TraceSummary {
  traceId: string;
  agent: string;
  sessionId: string;
  turn: number;
  cwd: string | null;
  identity: Identity | null;
  name: string;
  model: string | null;
  startTs: number;
  endTs: number | null;
  tokens: number;
  spans: number;
  open: number;
  errors: number;
  warnings: number;
  updatedAt: number;
}

export interface TraceDetail {
  trace: TraceInfo;
  summary: TraceSummary;
  spans: Span[];
  blobs: Record<string, string>;
}

/** All turns of one agent session, as one tree: each turn root hangs under the session. */
export interface SessionDetail {
  agent: string;
  sessionId: string;
  cwd: string | null;
  identity: Identity | null;
  startTs: number;
  endTs: number | null;
  tokens: number;
  open: number;
  /** Oldest turn first. */
  traces: TraceSummary[];
  spans: Span[];
  blobs: Record<string, string>;
}

interface FileCursor {
  offset: number;
  size: number;
}

export class TraceIndex {
  private readonly files = new Map<string, FileCursor>();
  private readonly traces = new Map<string, TraceInfo>();
  private readonly spans = new Map<string, Map<string, Span>>();
  /** All objects (b/m/d) seen so far; resolves v2 manifests/derivations, passes v1 blobs through. */
  private readonly objects = new BlobResolver();
  private readonly updatedAt = new Map<string, number>();

  constructor(readonly dir: string) {}

  /** Reads whatever is new in the directory; returns the ids of traces that changed. */
  refresh(now = Date.now()): string[] {
    let names: string[];
    try {
      names = readdirSync(this.dir).filter((n) => n.endsWith(".atf"));
    } catch {
      return []; // directory not created yet: nothing traced so far
    }
    const changed = new Set<string>();
    for (const name of names) for (const id of this.ingest(join(this.dir, name))) changed.add(id);
    for (const id of changed) this.updatedAt.set(id, now);
    return [...changed];
  }

  list(): TraceSummary[] {
    const out: TraceSummary[] = [];
    for (const id of this.spans.keys()) {
      const s = this.summary(id);
      if (s) out.push(s);
    }
    return out.sort((a, b) => b.startTs - a.startTs);
  }

  get(traceId: string): TraceDetail | undefined {
    const trace = this.traces.get(traceId);
    const summary = this.summary(traceId);
    const spans = this.spans.get(traceId);
    if (!trace || !summary || !spans) return undefined;
    const list = [...spans.values()].sort((a, b) => a.ts - b.ts).map((s) => logicalSpan(s, this.objects));
    return { trace, summary, spans: list, blobs: this.blobsOf(list) };
  }

  session(agent: string, sessionId: string): SessionDetail | undefined {
    const traces = this.list()
      .filter((t) => t.agent === agent && t.sessionId === sessionId)
      .sort((a, b) => a.turn - b.turn || a.startTs - b.startTs);
    if (traces.length === 0) return undefined;
    const spans = traces.flatMap((t) => [...(this.spans.get(t.traceId)?.values() ?? [])]).sort((a, b) => a.ts - b.ts).map((s) => logicalSpan(s, this.objects));
    const last = traces[traces.length - 1]!;
    const open = traces.reduce((n, t) => n + t.open, 0);
    return {
      agent,
      sessionId,
      cwd: [...traces].reverse().find((t) => t.cwd)?.cwd ?? null,
      identity: [...traces].reverse().find((t) => t.identity)?.identity ?? null,
      startTs: traces[0]!.startTs,
      endTs: open === 0 && last.endTs !== null ? Math.max(...traces.map((t) => t.endTs ?? t.startTs)) : null,
      tokens: traces.reduce((n, t) => n + t.tokens, 0),
      open,
      traces,
      spans,
      blobs: this.blobsOf(spans),
    };
  }

  /** Logical part bodies (manifests/derivations resolved, refs in JSON bodies decoded). */
  private blobsOf(spans: readonly Span[]): Record<string, string> {
    return logicalBlobs(spans, this.objects);
  }

  private ingest(path: string): string[] {
    const cursor = this.files.get(path) ?? { offset: 0, size: 0 };
    let fd: number;
    try {
      fd = openSync(path, "r");
    } catch {
      return [];
    }
    let buf: Buffer;
    try {
      const size = fstatSync(fd).size;
      // A shrunken file was rewritten (torn-tail repair or replaced): start over.
      if (size < cursor.offset) cursor.offset = 0;
      if (size === cursor.offset) {
        this.files.set(path, { offset: cursor.offset, size });
        return [];
      }
      buf = Buffer.alloc(size - cursor.offset);
      let read = 0;
      while (read < buf.length) {
        const n = readSync(fd, buf, read, buf.length - read, cursor.offset + read);
        if (n === 0) break;
        read += n;
      }
      buf = buf.subarray(0, read);
    } finally {
      closeSync(fd);
    }
    const decoded = decodeFrames(buf);
    // A torn tail is a frame still being written: re-read it next time.
    const consumed = buf.length - decoded.tornBytes;
    this.files.set(path, { offset: cursor.offset + consumed, size: cursor.offset + buf.length });
    return this.merge(decoded.records);
  }

  private merge(records: readonly unknown[][]): string[] {
    const changed = new Set<string>();
    for (const r of records) {
      try {
        if (r[0] === "t") {
          const t = recordToTrace(r);
          this.traces.set(t.traceId, t);
          if (!this.spans.has(t.traceId)) this.spans.set(t.traceId, new Map());
          changed.add(t.traceId);
        } else if (r[0] === "b") {
          const [, hash, body] = r as BlobRecord;
          if (typeof hash === "string" && typeof body === "string") this.objects.addBlob(hash, body);
        } else if (r[0] === "m") {
          this.objects.addManifest(recordToManifest(r));
        } else if (r[0] === "d") {
          this.objects.addDerivation(recordToDerivation(r));
        } else if (r[0] === "s") {
          const s = recordToSpan(r);
          let bucket = this.spans.get(s.traceId);
          if (!bucket) {
            bucket = new Map();
            this.spans.set(s.traceId, bucket);
          }
          const prev = bucket.get(s.spanId);
          if (!prev || !(prev.phase === "F" && s.phase === "S")) bucket.set(s.spanId, s);
          changed.add(s.traceId);
        }
      } catch {
        // a malformed record never takes the view down
      }
    }
    return [...changed];
  }

  private summary(traceId: string): TraceSummary | undefined {
    const trace = this.traces.get(traceId);
    const bucket = this.spans.get(traceId);
    if (!trace || !bucket || bucket.size === 0) return undefined;
    let root: Span | undefined;
    let startTs = Number.POSITIVE_INFINITY;
    let tokens = 0;
    let open = 0;
    let errors = 0;
    let warnings = 0;
    for (const s of bucket.values()) {
      if (s.parentId === null && (!root || s.kind === Kind.agent)) root = s;
      startTs = Math.min(startTs, s.ts);
      if (s.kind === Kind.generation && s.usage) tokens += s.usage[0] + s.usage[1] + s.usage[2] + s.usage[3];
      if (s.phase === "S") open++;
      if (s.level === LevelCode.ERROR) errors++;
      else if (s.level === LevelCode.WARNING) warnings++;
    }
    return {
      traceId,
      agent: trace.agent,
      sessionId: trace.sessionId,
      turn: trace.turn,
      cwd: trace.cwd,
      identity: trace.identity,
      name: root?.name ?? `Turn #${trace.turn}`,
      model: root?.model ?? null,
      startTs,
      endTs: root && root.phase === "F" ? root.endTs : null,
      tokens,
      spans: bucket.size,
      open,
      errors,
      warnings,
      updatedAt: this.updatedAt.get(traceId) ?? startTs,
    };
  }
}
