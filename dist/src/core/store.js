import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { emptyShipState } from "../ship.js";
import { toIdentity } from "../format/atf.js";
const LOCK_WAIT_MS = 5_000;
const LOCK_STALE_MS = 60_000;
function safeName(value) {
    return value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128) || "unknown";
}
const isRecord = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
export class SessionStore {
    dir;
    constructor(home, agent, sessionId) {
        this.dir = join(home, "sessions", agent, safeName(sessionId));
        mkdirSync(this.dir, { recursive: true });
    }
    appendEvent(event) {
        appendFileSync(join(this.dir, "events.jsonl"), `${JSON.stringify(event)}\n`);
    }
    readEvents() {
        let raw;
        try {
            raw = readFileSync(join(this.dir, "events.jsonl"), "utf8");
        }
        catch {
            return [];
        }
        const out = [];
        for (const line of raw.split("\n")) {
            if (!line)
                continue;
            try {
                const parsed = JSON.parse(line);
                if (isRecord(parsed))
                    out.push(parsed);
            }
            catch {
                // a torn line from a crashed writer is skipped, never fatal
            }
        }
        return out;
    }
    /** Replaces the event log with `keep` (events that belong to the next turn). */
    resetEvents(keep = []) {
        const target = join(this.dir, "events.jsonl");
        if (keep.length === 0) {
            rmSync(target, { force: true });
            return;
        }
        const tmp = `${target}.${process.pid}.tmp`;
        writeFileSync(tmp, keep.map((e) => `${JSON.stringify(e)}\n`).join(""));
        renameSync(tmp, target);
    }
    loadState() {
        try {
            const parsed = JSON.parse(readFileSync(join(this.dir, "state.json"), "utf8"));
            if (!isRecord(parsed))
                throw new Error("bad state");
            const ship = isRecord(parsed.ship) ? parsed.ship : emptyShipState();
            const state = {
                turnNumber: typeof parsed.turnNumber === "number" ? parsed.turnNumber : 0,
                turnStartOffset: typeof parsed.turnStartOffset === "number" ? parsed.turnStartOffset : 0,
                ship: { traces: isRecord(ship.traces) ? ship.traces : {}, spans: isRecord(ship.spans) ? ship.spans : {}, blobs: Array.isArray(ship.blobs) ? ship.blobs : [] },
            };
            if (isRecord(parsed.openTurn))
                state.openTurn = parsed.openTurn;
            if (isRecord(parsed.session))
                state.session = parsed.session;
            if ("identity" in parsed)
                state.identity = toIdentity(parsed.identity);
            return state;
        }
        catch {
            return { turnNumber: 0, turnStartOffset: 0, ship: emptyShipState() };
        }
    }
    saveState(state) {
        const target = join(this.dir, "state.json");
        const tmp = `${target}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify(state));
        renameSync(tmp, target);
    }
    async withLock(fn) {
        const lock = join(this.dir, ".lock");
        const deadline = Date.now() + LOCK_WAIT_MS;
        for (;;) {
            try {
                mkdirSync(lock);
                break;
            }
            catch {
                if (isStale(lock)) {
                    rmSync(lock, { recursive: true, force: true });
                    continue;
                }
                if (Date.now() > deadline)
                    throw new Error(`session lock busy: ${this.dir}`);
                await new Promise((r) => setTimeout(r, 25));
            }
        }
        try {
            return await fn();
        }
        finally {
            rmSync(lock, { recursive: true, force: true });
        }
    }
}
function isStale(path) {
    try {
        return Date.now() - statSync(path).mtimeMs > LOCK_STALE_MS;
    }
    catch {
        return true;
    }
}
