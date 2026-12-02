import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { batchToRecords, decodeFrames, encodeFrame, recordsToBatch } from "./format/atf.js";
import { projectTurn } from "./project.js";
import { commitDiff, diffProjection, forgetTrace, isEmptyDiff, objectHashes } from "./ship.js";
import { FileSink } from "./sinks/file.js";
import { errorText } from "./sinks/sink.js";
/** Local (no-server) delivery writes portable `.atf` files, one per session. */
export function createSink(cfg, agent, sessionId) {
    return FileSink.forSession(cfg.fileDir, agent, sessionId);
}
function spoolDir(store) {
    return join(store.dir, "spool");
}
function spool(store, batch) {
    const dir = spoolDir(store);
    mkdirSync(dir, { recursive: true });
    const name = `${Date.now().toString().padStart(15, "0")}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.atfb`;
    writeFileSync(join(dir, name), encodeFrame(batchToRecords(batch)));
}
/** Writes spooled batches oldest first; stops at the first failure. Returns how many were flushed. */
export async function flushSpool(store, sink) {
    let files;
    try {
        files = readdirSync(spoolDir(store)).filter((f) => f.endsWith(".atfb")).sort();
    }
    catch {
        return 0;
    }
    let flushed = 0;
    for (const file of files) {
        const path = join(spoolDir(store), file);
        const decoded = decodeFrames(readFileSync(path));
        if (decoded.records.length > 0)
            await sink.write(recordsToBatch(decoded.records));
        rmSync(path, { force: true });
        flushed++;
    }
    return flushed;
}
export async function shipTurns(cfg, store, state, agent, sessionId, turns) {
    const t0 = performance.now();
    const report = { spans: 0, blobs: 0, spooled: 0, flushed: 0, summary: "" };
    const sink = createSink(cfg, agent, sessionId);
    let sinkError;
    let projectMs = 0;
    let writeMs = 0;
    try {
        try {
            report.flushed = await flushSpool(store, sink);
        }
        catch (err) {
            sinkError = errorText(err);
        }
        for (const turn of turns) {
            const p0 = performance.now();
            const proj = projectTurn(turn);
            const diff = diffProjection(proj, state.ship);
            projectMs += performance.now() - p0;
            if (!isEmptyDiff(diff)) {
                report.spans += diff.batch.spans.length;
                report.blobs += objectHashes(diff.batch).length;
                const w0 = performance.now();
                if (sinkError === undefined) {
                    try {
                        await sink.write(diff.batch);
                    }
                    catch (err) {
                        sinkError = errorText(err);
                    }
                }
                // Once the sink failed in this hook, later batches queue behind it to keep order.
                if (sinkError !== undefined) {
                    spool(store, diff.batch);
                    report.spooled++;
                }
                writeMs += performance.now() - w0;
                commitDiff(state.ship, diff);
            }
            if (turn.closed)
                forgetTrace(state.ship, proj.trace.traceId);
        }
    }
    finally {
        await sink.close();
    }
    report.summary = [
        `sink=${sink.name}`,
        `turns=${turns.length}`,
        `spans=${report.spans}`,
        `blobs=${report.blobs}`,
        report.flushed ? `flushed=${report.flushed}` : "",
        report.spooled ? `spooled=${report.spooled} (${sinkError})` : "",
        `project=${projectMs.toFixed(1)}ms`,
        `write=${writeMs.toFixed(1)}ms`,
        `total=${(performance.now() - t0).toFixed(1)}ms`,
    ]
        .filter(Boolean)
        .join(" ");
    return report;
}
