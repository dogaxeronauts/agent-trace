import { closeSync, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import { BlobResolver, Kind, LevelCode, decodeFrames, recordToDerivation, recordToManifest, recordToSpan, recordToTrace } from "../format/atf.js";
import { logicalBlobs, logicalSpan } from "../format/view.js";
export class TraceIndex {
    dir;
    files = new Map();
    traces = new Map();
    spans = new Map();
    /** All objects (b/m/d) seen so far; resolves v2 manifests/derivations, passes v1 blobs through. */
    objects = new BlobResolver();
    updatedAt = new Map();
    constructor(dir) {
        this.dir = dir;
    }
    /** Reads whatever is new in the directory; returns the ids of traces that changed. */
    refresh(now = Date.now()) {
        let names;
        try {
            names = readdirSync(this.dir).filter((n) => n.endsWith(".atf"));
        }
        catch {
            return []; // directory not created yet: nothing traced so far
        }
        const changed = new Set();
        for (const name of names)
            for (const id of this.ingest(join(this.dir, name)))
                changed.add(id);
        for (const id of changed)
            this.updatedAt.set(id, now);
        return [...changed];
    }
    list() {
        const out = [];
        for (const id of this.spans.keys()) {
            const s = this.summary(id);
            if (s)
                out.push(s);
        }
        return out.sort((a, b) => b.startTs - a.startTs);
    }
    get(traceId) {
        const trace = this.traces.get(traceId);
        const summary = this.summary(traceId);
        const spans = this.spans.get(traceId);
        if (!trace || !summary || !spans)
            return undefined;
        const list = [...spans.values()].sort((a, b) => a.ts - b.ts).map((s) => logicalSpan(s, this.objects));
        return { trace, summary, spans: list, blobs: this.blobsOf(list) };
    }
    session(agent, sessionId) {
        const traces = this.list()
            .filter((t) => t.agent === agent && t.sessionId === sessionId)
            .sort((a, b) => a.turn - b.turn || a.startTs - b.startTs);
        if (traces.length === 0)
            return undefined;
        const spans = traces.flatMap((t) => [...(this.spans.get(t.traceId)?.values() ?? [])]).sort((a, b) => a.ts - b.ts).map((s) => logicalSpan(s, this.objects));
        const last = traces[traces.length - 1];
        const open = traces.reduce((n, t) => n + t.open, 0);
        return {
            agent,
            sessionId,
            cwd: [...traces].reverse().find((t) => t.cwd)?.cwd ?? null,
            identity: [...traces].reverse().find((t) => t.identity)?.identity ?? null,
            startTs: traces[0].startTs,
            endTs: open === 0 && last.endTs !== null ? Math.max(...traces.map((t) => t.endTs ?? t.startTs)) : null,
            tokens: traces.reduce((n, t) => n + t.tokens, 0),
            open,
            traces,
            spans,
            blobs: this.blobsOf(spans),
        };
    }
    /** Logical part bodies (manifests/derivations resolved, refs in JSON bodies decoded). */
    blobsOf(spans) {
        return logicalBlobs(spans, this.objects);
    }
    ingest(path) {
        const cursor = this.files.get(path) ?? { offset: 0, size: 0 };
        let fd;
        try {
            fd = openSync(path, "r");
        }
        catch {
            return [];
        }
        let buf;
        try {
            const size = fstatSync(fd).size;
            // A shrunken file was rewritten (torn-tail repair or replaced): start over.
            if (size < cursor.offset)
                cursor.offset = 0;
            if (size === cursor.offset) {
                this.files.set(path, { offset: cursor.offset, size });
                return [];
            }
            buf = Buffer.alloc(size - cursor.offset);
            let read = 0;
            while (read < buf.length) {
                const n = readSync(fd, buf, read, buf.length - read, cursor.offset + read);
                if (n === 0)
                    break;
                read += n;
            }
            buf = buf.subarray(0, read);
        }
        finally {
            closeSync(fd);
        }
        const decoded = decodeFrames(buf);
        // A torn tail is a frame still being written: re-read it next time.
        const consumed = buf.length - decoded.tornBytes;
        this.files.set(path, { offset: cursor.offset + consumed, size: cursor.offset + buf.length });
        return this.merge(decoded.records);
    }
    merge(records) {
        const changed = new Set();
        for (const r of records) {
            try {
                if (r[0] === "t") {
                    const t = recordToTrace(r);
                    this.traces.set(t.traceId, t);
                    if (!this.spans.has(t.traceId))
                        this.spans.set(t.traceId, new Map());
                    changed.add(t.traceId);
                }
                else if (r[0] === "b") {
                    const [, hash, body] = r;
                    if (typeof hash === "string" && typeof body === "string")
                        this.objects.addBlob(hash, body);
                }
                else if (r[0] === "m") {
                    this.objects.addManifest(recordToManifest(r));
                }
                else if (r[0] === "d") {
                    this.objects.addDerivation(recordToDerivation(r));
                }
                else if (r[0] === "s") {
                    const s = recordToSpan(r);
                    let bucket = this.spans.get(s.traceId);
                    if (!bucket) {
                        bucket = new Map();
                        this.spans.set(s.traceId, bucket);
                    }
                    const prev = bucket.get(s.spanId);
                    if (!prev || !(prev.phase === "F" && s.phase === "S"))
                        bucket.set(s.spanId, s);
                    changed.add(s.traceId);
                }
            }
            catch {
                // a malformed record never takes the view down
            }
        }
        return [...changed];
    }
    summary(traceId) {
        const trace = this.traces.get(traceId);
        const bucket = this.spans.get(traceId);
        if (!trace || !bucket || bucket.size === 0)
            return undefined;
        let root;
        let startTs = Number.POSITIVE_INFINITY;
        let tokens = 0;
        let open = 0;
        let errors = 0;
        let warnings = 0;
        for (const s of bucket.values()) {
            if (s.parentId === null && (!root || s.kind === Kind.agent))
                root = s;
            startTs = Math.min(startTs, s.ts);
            if (s.kind === Kind.generation && s.usage)
                tokens += s.usage[0] + s.usage[1] + s.usage[2] + s.usage[3];
            if (s.phase === "S")
                open++;
            if (s.level === LevelCode.ERROR)
                errors++;
            else if (s.level === LevelCode.WARNING)
                warnings++;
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
