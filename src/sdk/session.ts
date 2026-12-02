import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Config } from "../core/config.js";
import type { AgentKind, Turn } from "../core/model.js";
import { SessionStore } from "../core/store.js";
import { shipTurns, type ShipReport } from "../deliver.js";

/**
 * The one entry point every non-hook source ships through (in-process SDK and
 * the collector alike): a turn draft identified by a caller-chosen key is
 * numbered once per session, then goes down exactly the Claude/Cursor path —
 * SessionStore lock + state, `shipTurns` diff, the configured sinks.
 *
 * Shipping the same key again (stream mode, late snapshot, retry) re-uses its
 * turn number, so deterministic span ids make every write an idempotent upsert.
 */
export type TurnDraft = Omit<Turn, "turnNumber" | "agent" | "sessionId">;

interface Ledger {
  /** Highest turn number handed out in this session. */
  last: number;
  /** key → turn number, oldest first (bounded). */
  keys: Array<[string, number]>;
}

const LEDGER_FILE = "turns.json";
const LEDGER_KEYS_MAX = 1024;

function readLedger(dir: string): Ledger {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, LEDGER_FILE), "utf8"));
    if (parsed && typeof parsed === "object") {
      const p = parsed as Record<string, unknown>;
      const keys = Array.isArray(p.keys) ? p.keys.filter((e): e is [string, number] => Array.isArray(e) && typeof e[0] === "string" && typeof e[1] === "number") : [];
      return { last: typeof p.last === "number" ? p.last : 0, keys };
    }
  } catch {
    // first turn of the session
  }
  return { last: 0, keys: [] };
}

function writeLedger(dir: string, ledger: Ledger): void {
  const target = join(dir, LEDGER_FILE);
  const tmp = `${target}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ last: ledger.last, keys: ledger.keys.slice(-LEDGER_KEYS_MAX) }));
  renameSync(tmp, target);
}

export interface SnapshotResult {
  turnNumber: number;
  report: ShipReport;
}

export async function shipSnapshot(cfg: Config, agent: AgentKind, sessionId: string, key: string, draft: TurnDraft): Promise<SnapshotResult> {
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
    const turn: Turn = { ...draft, agent, sessionId, turnNumber };
    const report = await shipTurns(cfg, store, state, agent, sessionId, [turn]);
    if (turn.closed) state.turnNumber = Math.max(state.turnNumber, turnNumber);
    store.saveState(state);
    return { turnNumber, report };
  });
}

/** Same log as the hooks, so one file explains every write. Never throws. */
export function logLine(cfg: Config, line: string): void {
  try {
    mkdirSync(cfg.home, { recursive: true });
    appendFileSync(join(cfg.home, "hook.log"), `${new Date().toISOString()} ${line}\n`);
  } catch {
    // logging must never break the traced agent
  }
}
