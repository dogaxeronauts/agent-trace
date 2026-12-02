import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { emptyShipState, type ShipState } from "../ship.js";
import { toIdentity, type Identity } from "../format/atf.js";
import type { AgentKind } from "./model.js";

/**
 * Per-session state on local disk:
 *   events.jsonl  append-only hook events of the open turn (Cursor), one JSON per line
 *   state.json    turn counter, transcript offsets, ship state — atomic tmp+rename
 *   .lock/        mkdir lock; hooks of one session never assemble concurrently
 */
export interface OpenTurnState {
  startedAt?: number;
  generationId?: string;
}

export interface SessionMeta {
  composerMode?: string;
  isBackgroundAgent?: boolean;
}

export interface SessionState {
  /** Number of turns already closed. The open turn is `turnNumber + 1`. */
  turnNumber: number;
  /** Claude: byte offset where the open turn starts (= end of the last closed turn). */
  turnStartOffset: number;
  ship: ShipState;
  openTurn?: OpenTurnState;
  session?: SessionMeta;
  /** Signed-in account, read once per session; null = looked up, none found. */
  identity?: Identity | null;
}

const LOCK_WAIT_MS = 5_000;
const LOCK_STALE_MS = 60_000;

function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128) || "unknown";
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

export class SessionStore {
  readonly dir: string;

  constructor(home: string, agent: AgentKind, sessionId: string) {
    this.dir = join(home, "sessions", agent, safeName(sessionId));
    mkdirSync(this.dir, { recursive: true });
  }

  appendEvent(event: Record<string, unknown>): void {
    appendFileSync(join(this.dir, "events.jsonl"), `${JSON.stringify(event)}\n`);
  }

  readEvents(): Array<Record<string, unknown>> {
    let raw: string;
    try {
      raw = readFileSync(join(this.dir, "events.jsonl"), "utf8");
    } catch {
      return [];
    }
    const out: Array<Record<string, unknown>> = [];
    for (const line of raw.split("\n")) {
      if (!line) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (isRecord(parsed)) out.push(parsed);
      } catch {
        // a torn line from a crashed writer is skipped, never fatal
      }
    }
    return out;
  }

  /** Replaces the event log with `keep` (events that belong to the next turn). */
  resetEvents(keep: ReadonlyArray<Record<string, unknown>> = []): void {
    const target = join(this.dir, "events.jsonl");
    if (keep.length === 0) {
      rmSync(target, { force: true });
      return;
    }
    const tmp = `${target}.${process.pid}.tmp`;
    writeFileSync(tmp, keep.map((e) => `${JSON.stringify(e)}\n`).join(""));
    renameSync(tmp, target);
  }

  loadState(): SessionState {
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(this.dir, "state.json"), "utf8"));
      if (!isRecord(parsed)) throw new Error("bad state");
      const ship = isRecord(parsed.ship) ? (parsed.ship as unknown as ShipState) : emptyShipState();
      const state: SessionState = {
        turnNumber: typeof parsed.turnNumber === "number" ? parsed.turnNumber : 0,
        turnStartOffset: typeof parsed.turnStartOffset === "number" ? parsed.turnStartOffset : 0,
        ship: { traces: isRecord(ship.traces) ? ship.traces : {}, spans: isRecord(ship.spans) ? ship.spans : {}, blobs: Array.isArray(ship.blobs) ? ship.blobs : [] },
      };
      if (isRecord(parsed.openTurn)) state.openTurn = parsed.openTurn as OpenTurnState;
      if (isRecord(parsed.session)) state.session = parsed.session as SessionMeta;
      if ("identity" in parsed) state.identity = toIdentity(parsed.identity);
      return state;
    } catch {
      return { turnNumber: 0, turnStartOffset: 0, ship: emptyShipState() };
    }
  }

  saveState(state: SessionState): void {
    const target = join(this.dir, "state.json");
    const tmp = `${target}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(state));
    renameSync(tmp, target);
  }

  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const lock = join(this.dir, ".lock");
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        mkdirSync(lock);
        break;
      } catch {
        if (isStale(lock)) {
          rmSync(lock, { recursive: true, force: true });
          continue;
        }
        if (Date.now() > deadline) throw new Error(`session lock busy: ${this.dir}`);
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    try {
      return await fn();
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  }
}

function isStale(path: string): boolean {
  try {
    return Date.now() - statSync(path).mtimeMs > LOCK_STALE_MS;
  } catch {
    return true;
  }
}
