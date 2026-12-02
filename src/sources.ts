import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname } from "node:path";

import { parseClaudeTurns, readTranscript } from "./adapters/claude.js";
import { guessTranscriptPath, readTranscriptTurns, type TranscriptTurn } from "./adapters/cursor-transcript.js";
import { assembleCursorTurn, type CursorCloser, type StoredEvent } from "./adapters/cursor.js";
import type { Turn } from "./core/model.js";

/** Disk loaders shared by the hook, `replay` and the tests. */

const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

export function cursorTranscriptPath(events: readonly StoredEvent[], sessionId: string): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const p = str(events[i]!.payload.transcript_path);
    if (p) return p;
  }
  const roots = events.find((e) => Array.isArray(e.payload.workspace_roots))?.payload.workspace_roots as unknown[] | undefined;
  return guessTranscriptPath(homedir(), str(roots?.[0]), sessionId);
}

export function cursorSubagentTranscripts(events: readonly StoredEvent[]): Record<string, TranscriptTurn[]> {
  const out: Record<string, TranscriptTurn[]> = {};
  for (const e of events) {
    const path = str(e.payload.agent_transcript_path);
    if (!path || out[path]) continue;
    const turns = readTranscriptTurns(path);
    if (turns) out[path] = turns;
  }
  return out;
}

export function readEventLog(file: string): StoredEvent[] {
  const out: StoredEvent[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    try {
      const e = JSON.parse(line) as Partial<StoredEvent>;
      if (typeof e.ts === "number" && typeof e.event === "string" && e.payload && typeof e.payload === "object") out.push(e as StoredEvent);
    } catch {
      // torn line
    }
  }
  return out;
}

/** Splits a Cursor event log into turns exactly like the live hook does. */
export function splitCursorTurns(events: readonly StoredEvent[]): Array<{ events: StoredEvent[]; closedBy: CursorCloser }> {
  const out: Array<{ events: StoredEvent[]; closedBy: CursorCloser }> = [];
  let current: StoredEvent[] = [];
  const content = (list: StoredEvent[]): boolean => list.some((e) => e.event !== "sessionStart" && e.event !== "sessionEnd");
  for (const e of events) {
    if (e.event === "beforeSubmitPrompt" && content(current)) {
      out.push({ events: current, closedBy: "beforeSubmitPrompt" });
      current = [];
    }
    current.push(e);
    if (e.event === "stop" || e.event === "sessionEnd") {
      if (content(current)) out.push({ events: current, closedBy: e.event });
      current = [];
    }
  }
  if (content(current)) out.push({ events: current, closedBy: "sessionEnd" });
  return out;
}

export function cursorTurnsFromEventLog(file: string, sessionId?: string): Turn[] {
  const events = readEventLog(file);
  const id = sessionId ?? str(events.find((e) => str(e.payload.conversation_id))?.payload.conversation_id) ?? basename(dirname(file));
  const path = cursorTranscriptPath(events, id);
  const transcriptTurns = path ? readTranscriptTurns(path) : undefined;
  const turns: Turn[] = [];
  for (const [i, seg] of splitCursorTurns(events).entries()) {
    const turn = assembleCursorTurn(seg.events, {
      sessionId: id,
      turnNumber: i + 1,
      closedBy: seg.closedBy,
      ...(transcriptTurns ? { transcriptTurns } : {}),
      ...(path ? { transcriptPath: path } : {}),
      subagentTranscripts: cursorSubagentTranscripts(seg.events),
      now: seg.events[seg.events.length - 1]!.ts,
    });
    if (turn) turns.push(turn);
  }
  return turns;
}

export function claudeTurnsFromTranscript(file: string): Turn[] {
  const { lines } = readTranscript(file);
  return parseClaudeTurns(lines, { sessionId: basename(file, ".jsonl"), firstTurnNumber: 1, transcriptPath: file });
}
