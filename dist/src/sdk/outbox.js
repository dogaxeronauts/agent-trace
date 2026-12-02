import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const SUFFIX = ".json";
function outboxId(agent, sessionId, key) {
    return createHash("sha256").update(`${agent}\0${sessionId}\0${key}`).digest("hex").slice(0, 24);
}
export const DEFAULT_MAX_TURNS = 1_000;
export class Outbox {
    dir;
    maxTurns;
    names = new Map();
    seq = 0;
    draining;
    constructor(dir, maxTurns = DEFAULT_MAX_TURNS) {
        this.dir = dir;
        this.maxTurns = maxTurns;
        if (!Number.isInteger(maxTurns) || maxTurns < 1)
            throw new RangeError(`maxTurns must be a positive integer, got ${maxTurns}`);
    }
    /** Writes (or replaces) the turn's latest snapshot. Atomic: tmp file + rename. */
    put(agent, sessionId, key, body) {
        const id = outboxId(agent, sessionId, key);
        let name = this.names.get(id) ?? this.existing(id);
        const added = !name;
        if (!name) {
            name = `${Date.now().toString().padStart(13, "0")}-${id}${SUFFIX}`;
        }
        this.names.set(id, name);
        mkdirSync(this.dir, { recursive: true });
        const tmp = join(this.dir, `${name}.${process.pid}.${++this.seq}.tmp`);
        writeFileSync(tmp, body, { mode: 0o600 });
        renameSync(tmp, join(this.dir, name));
        if (added)
            this.evictOverflow();
        return name;
    }
    /** Whether a snapshot of this turn is waiting for replay (later ones must queue behind it). */
    has(agent, sessionId, key) {
        const id = outboxId(agent, sessionId, key);
        return this.names.has(id) || this.existing(id) !== undefined;
    }
    /** Removes the oldest turns beyond `maxTurns` (names sort by first-spool time). */
    evictOverflow() {
        const files = this.pending();
        for (const name of files.slice(0, Math.max(0, files.length - this.maxTurns))) {
            try {
                unlinkSync(join(this.dir, name));
            }
            catch {
                // already replayed or evicted by another process
            }
            for (const [id, n] of this.names)
                if (n === name)
                    this.names.delete(id);
        }
    }
    pending() {
        try {
            return readdirSync(this.dir)
                .filter((f) => f.endsWith(SUFFIX))
                .sort();
        }
        catch {
            return [];
        }
    }
    /**
     * Sends every spooled snapshot in order. Stops at the first `retry` (the
     * target is still unavailable); `drop` removes a file the target will never
     * accept. A file rewritten while it was being sent is kept for the next round.
     * Concurrent calls share one run.
     */
    replay(send) {
        this.draining ??= this.run(send).finally(() => {
            this.draining = undefined;
        });
        return this.draining;
    }
    async run(send) {
        const files = this.pending();
        const result = { sent: 0, dropped: 0, remaining: files.length };
        for (const name of files) {
            const path = join(this.dir, name);
            let body;
            try {
                body = readFileSync(path, "utf8");
            }
            catch {
                result.remaining--;
                continue; // replayed by another process meanwhile
            }
            const verdict = await send(body);
            if (verdict === "retry")
                break;
            result.remaining--;
            if (verdict === "sent")
                result.sent++;
            else
                result.dropped++;
            this.removeIfUnchanged(path, name, body);
        }
        return result;
    }
    removeIfUnchanged(path, name, body) {
        try {
            if (readFileSync(path, "utf8") !== body)
                return;
            unlinkSync(path);
            for (const [id, n] of this.names)
                if (n === name)
                    this.names.delete(id);
        }
        catch {
            // already gone
        }
    }
    existing(id) {
        return this.pending().find((f) => f.endsWith(`-${id}${SUFFIX}`));
    }
}
