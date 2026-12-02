import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Cursor transcript reader (port of the Langfuse plugin's `transcript.ts`).
 *
 * `~/.cursor/projects/<project>/agent-transcripts/<id>[/<id>].jsonl`:
 *   {"role":"user","message":{"content":[{"type":"text","text":"<timestamp>…</timestamp>\n<user_query>…</user_query>"}]}}
 *   {"role":"assistant","message":{"content":[{"type":"text","text":"…"},{"type":"tool_use","name":"Shell","input":{…}}]}}
 *   {"type":"turn_ended","status":"success"}
 *
 * No timestamps, results or usage: the hook log supplies those. The transcript
 * supplies assistant message boundaries and history. Kept apart from the
 * adapter so `assembleCursorTurn` stays a pure function.
 */

export interface TranscriptToolUse {
  id?: string;
  name: string;
  input: unknown;
}

export interface TranscriptAssistantRow {
  text: string;
  toolUses: TranscriptToolUse[];
  /** Blocks that are neither text nor tool_use, verbatim. */
  otherBlocks: Record<string, unknown>[];
}

export interface TranscriptTurn {
  userText: string;
  userTimestamp?: string;
  assistantRows: TranscriptAssistantRow[];
  endedStatus?: string;
}

type Row = Record<string, unknown>;
type Block = Record<string, unknown>;

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

export function parseTranscriptRows(data: string): Row[] {
  const rows: Row[] = [];
  for (const line of data.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) rows.push(parsed);
    } catch {
      // a malformed line must not cost the whole transcript
    }
  }
  return rows;
}

const TIMESTAMP_RE = /^\s*<timestamp>([\s\S]*?)<\/timestamp>\s*/;
const USER_QUERY_RE = /<user_query>\s*([\s\S]*?)\s*<\/user_query>/;

export function cleanUserText(raw: string): { text: string; timestamp?: string } {
  let text = raw;
  let timestamp: string | undefined;
  const ts = TIMESTAMP_RE.exec(text);
  if (ts) {
    timestamp = ts[1]?.trim();
    text = text.slice(ts[0].length);
  }
  const query = USER_QUERY_RE.exec(text);
  if (query) text = query[1] ?? "";
  return timestamp ? { text: text.trim(), timestamp } : { text: text.trim() };
}

function rowRole(row: Row): string | undefined {
  if (typeof row.role === "string") return row.role;
  if (row.type === "user" || row.type === "assistant") return row.type;
  return undefined;
}

function rowBlocks(row: Row): Block[] {
  const message = row.message;
  if (isRecord(message)) {
    const content = message.content;
    if (Array.isArray(content)) return content.filter(isRecord);
    if (typeof content === "string") return [{ type: "text", text: content }];
  }
  if (typeof row.text === "string") return [{ type: "text", text: row.text }];
  return [];
}

function toAssistantRow(blocks: Block[]): TranscriptAssistantRow {
  const texts: string[] = [];
  const toolUses: TranscriptToolUse[] = [];
  const otherBlocks: Block[] = [];
  for (const block of blocks) {
    if (block.type === "text") {
      if (typeof block.text === "string" && block.text.length > 0) texts.push(block.text);
    } else if (block.type === "tool_use") {
      toolUses.push({
        name: typeof block.name === "string" ? block.name : "tool",
        input: block.input,
        ...(typeof block.id === "string" ? { id: block.id } : {}),
      });
    } else {
      otherBlocks.push(block);
    }
  }
  return { text: texts.join("\n"), toolUses, otherBlocks };
}

export function splitTranscriptTurns(rows: Row[]): TranscriptTurn[] {
  const turns: TranscriptTurn[] = [];
  let current: TranscriptTurn | undefined;
  for (const row of rows) {
    if (row.type === "turn_ended") {
      if (current) {
        current.endedStatus = typeof row.status === "string" ? row.status : "unknown";
        turns.push(current);
        current = undefined;
      }
      continue;
    }
    const role = rowRole(row);
    if (role === "user") {
      if (current) turns.push(current);
      const text = rowBlocks(row)
        .map((b) => (b.type === "text" && typeof b.text === "string" ? b.text : ""))
        .filter(Boolean)
        .join("\n");
      const cleaned = cleanUserText(text);
      current = { userText: cleaned.text, ...(cleaned.timestamp ? { userTimestamp: cleaned.timestamp } : {}), assistantRows: [] };
    } else if (role === "assistant") {
      // Assistant row with no preceding user row (truncated/resumed transcript).
      current ??= { userText: "", assistantRows: [] };
      current.assistantRows.push(toAssistantRow(rowBlocks(row)));
    }
  }
  if (current) turns.push(current);
  return turns;
}

export function readTranscriptTurns(file: string): TranscriptTurn[] | undefined {
  try {
    return splitTranscriptTurns(parseTranscriptRows(readFileSync(file, "utf8")));
  } catch {
    return undefined;
  }
}

/**
 * Cursor fires `stop` before the transcript is guaranteed flushed: re-read
 * until the last turn carries `turn_ended` or the budget is spent.
 */
export async function readTranscriptTurnsSettled(file: string, options: { budgetMs?: number; intervalMs?: number } = {}): Promise<TranscriptTurn[] | undefined> {
  const budgetMs = options.budgetMs ?? 1_500;
  const intervalMs = options.intervalMs ?? 150;
  const deadline = Date.now() + budgetMs;
  let turns = readTranscriptTurns(file);
  while (Date.now() < deadline) {
    if (turns?.[turns.length - 1]?.endedStatus !== undefined) break;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
    turns = readTranscriptTurns(file);
  }
  return turns;
}

/**
 * Prompt match from the end first (the transcript may predate our hooks), the
 * positional match only when there is no prompt, else the last turn.
 */
export function selectTranscriptTurn(turns: TranscriptTurn[], turnNumber: number, prompt: string | undefined): { turn: TranscriptTurn; index: number } | undefined {
  if (turns.length === 0) return undefined;
  if (prompt) {
    const wanted = prompt.trim();
    for (let i = turns.length - 1; i >= 0; i--) {
      if (turns[i]!.userText.trim() === wanted) return { turn: turns[i]!, index: i };
    }
  } else if (turnNumber >= 1 && turnNumber <= turns.length) {
    return { turn: turns[turnNumber - 1]!, index: turnNumber - 1 };
  }
  const index = turns.length - 1;
  return { turn: turns[index]!, index };
}

function sanitizeProjectPath(p: string): string {
  return p.replace(/^[\\/]+/, "").replace(/[^A-Za-z0-9]/g, "-");
}

export function guessTranscriptPath(home: string, workspaceRoot: string | undefined, conversationId: string): string | undefined {
  if (!workspaceRoot) return undefined;
  const dir = join(home, ".cursor", "projects", sanitizeProjectPath(workspaceRoot), "agent-transcripts");
  const nested = join(dir, conversationId, `${conversationId}.jsonl`);
  if (existsSync(nested)) return nested;
  const flat = join(dir, `${conversationId}.jsonl`);
  return existsSync(flat) ? flat : undefined;
}
