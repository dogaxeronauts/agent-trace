import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionStore } from "../core/store.js";
import { shipTurns } from "../deliver.js";
const LEDGER_FILE = "turns.json";
const LEDGER_KEYS_MAX = 1024;
function readLedger(dir) {
    try {
        const parsed = JSON.parse(readFileSync(join(dir, LEDGER_FILE), "utf8"));
        if (parsed && typeof parsed === "object") {
            const p = parsed;
            const keys = Array.isArray(p.keys) ? p.keys.filter((e) => Array.isArray(e) && typeof e[0] === "string" && typeof e[1] === "number") : [];
            return { last: typeof p.last === "number" ? p.last : 0, keys };
        }
    }
    catch {
        // first turn of the session
    }
    return { last: 0, keys: [] };
}
function writeLedger(dir, ledger) {
    const target = join(dir, LEDGER_FILE);
    const tmp = `${target}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ last: ledger.last, keys: ledger.keys.slice(-LEDGER_KEYS_MAX) }));
    renameSync(tmp, target);
}
export async function shipSnapshot(cfg, agent, sessionId, key, draft) {
    const store = new SessionStore(cfg.home, agent, sessionId);
    return store.withLock(async () => {
        const ledger = readLedger(store.dir);
        const state = store.loadState();
        let turnNumber = ledger.keys.find(([k]) => k === key)?.[1];
        if (turnNumber === undefined) {
            turnNumber = Math.max(ledger.last, state.turnNumber) + 1;
            ledger.last = turnNumber;
            ledger.keys.push([key, turnNumber]);
            writeLedger(store.dir, ledger);
        }
        const turn = { ...draft, agent, sessionId, turnNumber };
        const report = await shipTurns(cfg, store, state, agent, sessionId, [turn]);
        if (turn.closed)
            state.turnNumber = Math.max(state.turnNumber, turnNumber);
        store.saveState(state);
        return { turnNumber, report };
    });
}
/** Same log as the hooks, so one file explains every write. Never throws. */
export function logLine(cfg, line) {
    try {
        mkdirSync(cfg.home, { recursive: true });
        appendFileSync(join(cfg.home, "hook.log"), `${new Date().toISOString()} ${line}\n`);
    }
    catch {
        // logging must never break the traced agent
    }
}
