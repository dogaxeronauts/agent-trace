#!/usr/bin/env node
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { parseClaudeTurns, readTranscript, readTranscriptSettled, turnComplete } from "./adapters/claude.js";
import { readTranscriptTurns, readTranscriptTurnsSettled } from "./adapters/cursor-transcript.js";
import { assembleCursorTurn, type CursorCloser, type StoredEvent } from "./adapters/cursor.js";
import { assembleHookTurn, hasTurnContent as hookHasContent, isHookEventAgent, normalize, type HookEventAgent, type RawHookEvent } from "./adapters/hookevents.js";
import { loadConfig, type Config } from "./core/config.js";
import { recordHealth } from "./core/health.js";
import type { AgentKind, Turn } from "./core/model.js";
import { SessionStore, type SessionState } from "./core/store.js";
import { hookDelivery, type Delivery } from "./hookremote.js";
import { readClaudeIdentity } from "./identity.js";
import { applyPluginOptions } from "./pluginoptions.js";
import { traceStatus } from "./statusbadge.js";
import { cursorSubagentTranscripts, cursorTranscriptPath } from "./sources.js";

/**
 * Hook entry: `node hook.js <agent> [event]`, payload on stdin. Agents:
 * claude-code, cursor, codex, gemini, copilot, devin, opencode, cline. The event
 * comes from the payload's `hook_event_name`, else from argv (Copilot does not
 * name it).
 *
 *   stop mode    work only when a turn closes: merge, project, write once.
 *   stream mode  after every hook: re-assemble the open turn, write only the
 *                spans that changed since the last write (LangSmith-style parts).
 *
 * Fail-open: the agent always gets its passthrough answer and exit code 0.
 */

/** Cursor requires an answer from permission-style hooks; everything else accepts {}. */
const CURSOR_RESPONSES: Record<string, object> = {
  beforeSubmitPrompt: { continue: true },
  preToolUse: { permission: "allow" },
  beforeShellExecution: { permission: "allow" },
  beforeMCPExecution: { permission: "allow" },
  beforeReadFile: { permission: "allow" },
  beforeTabFileRead: { permission: "allow" },
  subagentStart: { permission: "allow" },
};

const CURSOR_CLOSERS = new Set<string>(["stop", "sessionEnd"]);
const CURSOR_LIFECYCLE = new Set<string>(["sessionStart", "sessionEnd"]);
const CLAUDE_CLOSERS = new Set<string>(["Stop", "SessionEnd"]);

function readStdin(timeoutMs = 3_000): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const done = (): void => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const timer = setTimeout(done, timeoutMs);
    process.stdin.on("data", (c: Buffer) => chunks.push(c));
    process.stdin.on("end", done);
    process.stdin.on("error", done);
  });
}

function log(cfg: Config, line: string): void {
  try {
    mkdirSync(cfg.home, { recursive: true });
    appendFileSync(join(cfg.home, "hook.log"), `${new Date().toISOString()} ${line}\n`);
  } catch {
    // logging must never break the hook
  }
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

/** Everything one hook run needs: config, where turns go, and the project folder the target was resolved from. */
interface HookCtx {
  cfg: Config;
  delivery: Delivery;
  cwd: string;
}

function hookCtx(cfg: Config, cwd: string): HookCtx {
  const { delivery, problem } = hookDelivery(cfg, cwd, { log: (line) => log(cfg, `remote ${line}`) });
  if (problem) log(cfg, `remote off (${problem}); writing local files`);
  return { cfg, delivery, cwd };
}

// ---------------------------------------------------------------- Claude Code

/**
 * Claude Code buffers transcript writes and flushes the turn's last lines only
 * after the Stop hooks have returned, so waiting inside Stop can never see them.
 * An incomplete turn is therefore shipped as still open, its start offset is kept
 * (nothing can leak into the next turn), and a detached finalizer closes it once
 * the transcript is complete. If the finalizer never runs, the next hook re-reads
 * from the same offset and ships the turn closed anyway.
 */
async function onClaude(ctx: HookCtx, store: SessionStore, sessionId: string, event: string, payload: Record<string, unknown>, force = false): Promise<string> {
  const closer = CLAUDE_CLOSERS.has(event);
  if (ctx.cfg.mode === "stop" && !closer) return "skip";
  const transcriptPath = str(payload.transcript_path);
  if (!transcriptPath) return "no transcript_path";
  const state = store.loadState();
  const slice = readTranscript(transcriptPath, state.turnStartOffset);
  // SessionEnd and the finalizer close regardless: there is no later chance.
  const closing = closer && (force || event === "SessionEnd" || turnComplete(slice.lines));
  const turns = parseClaudeTurns(slice.lines, { sessionId, firstTurnNumber: state.turnNumber + 1, transcriptPath, lastOpen: !closing });
  if (state.identity === undefined) state.identity = readClaudeIdentity();
  if (state.identity) for (const t of turns) t.identity = state.identity;
  const report = await ctx.delivery.ship(store, state, "claude-code", sessionId, turns);
  // The open turn keeps its start offset so the next hook re-reads it whole.
  if (closing) {
    state.turnNumber += turns.length;
    state.turnStartOffset = slice.nextOffset;
  }
  store.saveState(state);
  if (closer && !closing) {
    spawnFinalizer(sessionId, transcriptPath, state.turnStartOffset, ctx.cwd);
    return `${report.summary} deferred=finalizer`;
  }
  return report.summary;
}

const FINALIZE_FLAG = "--finalize";

function spawnFinalizer(sessionId: string, transcriptPath: string, offset: number, cwd: string): void {
  const script = fileURLToPath(import.meta.url);
  const child = spawn(process.execPath, [script, "claude-code", FINALIZE_FLAG, sessionId, transcriptPath, String(offset), cwd], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.on("error", () => undefined); // the next hook still closes the turn
  child.unref();
}

/** Detached: waits (outside the lock) for the turn to be flushed, then closes it unless a newer hook already did. */
async function finalizeClaude(ctx: HookCtx, sessionId: string, transcriptPath: string, offset: number): Promise<string> {
  await readTranscriptSettled(transcriptPath, offset, { budgetMs: 10_000, intervalMs: 150 });
  const store = new SessionStore(ctx.delivery.stateHome, "claude-code", sessionId);
  return store.withLock(async () => {
    if (store.loadState().turnStartOffset !== offset) return "skip"; // a later hook moved on
    // A new prompt already started: forcing would close it half-done; its own Stop closes both.
    const pending = parseClaudeTurns(readTranscript(transcriptPath, offset).lines, { sessionId, firstTurnNumber: 1, transcriptPath, lastOpen: true });
    if (pending.length > 1) return "skip";
    return onClaude(ctx, store, sessionId, "Stop", { transcript_path: transcriptPath }, true);
  });
}

// ---------------------------------------------------------------- Cursor

function hasTurnContent(events: readonly StoredEvent[]): boolean {
  return events.some((e) => !CURSOR_LIFECYCLE.has(e.event));
}

async function assembleCursor(state: SessionState, sessionId: string, events: StoredEvent[], closedBy: CursorCloser | undefined): Promise<Turn | undefined> {
  if (!hasTurnContent(events)) return undefined;
  const path = cursorTranscriptPath(events, sessionId);
  // Only a closing turn waits for the transcript to settle; stream updates take what is there.
  const transcriptTurns = path ? (closedBy === "stop" ? await readTranscriptTurnsSettled(path) : readTranscriptTurns(path)) : undefined;
  return assembleCursorTurn(events, {
    sessionId,
    turnNumber: state.turnNumber + 1,
    ...(closedBy ? { closedBy } : {}),
    ...(transcriptTurns ? { transcriptTurns } : {}),
    ...(path ? { transcriptPath: path } : {}),
    subagentTranscripts: cursorSubagentTranscripts(events),
    ...(state.openTurn ? { openTurn: state.openTurn } : {}),
    ...(state.session ? { session: state.session } : {}),
    now: Date.now(),
  });
}

async function onCursor(ctx: HookCtx, store: SessionStore, sessionId: string, current: StoredEvent): Promise<string> {
  const state = store.loadState();
  const reports: string[] = [];

  if (current.event === "sessionStart") {
    state.session = {};
    if (str(current.payload.composer_mode)) state.session.composerMode = str(current.payload.composer_mode)!;
    if (typeof current.payload.is_background_agent === "boolean") state.session.isBackgroundAgent = current.payload.is_background_agent;
  }

  if (current.event === "beforeSubmitPrompt") {
    // A new prompt closes a turn that never saw `stop` (e.g. the user re-submitted).
    const previous = store.readEvents() as unknown as StoredEvent[];
    const turn = await assembleCursor(state, sessionId, previous, "beforeSubmitPrompt");
    if (turn) {
      reports.push((await ctx.delivery.ship(store, state, "cursor", sessionId, [turn])).summary);
      state.turnNumber += 1;
    }
    store.resetEvents([current as unknown as Record<string, unknown>]);
    state.openTurn = { startedAt: current.ts };
    const generationId = str(current.payload.generation_id);
    if (generationId) state.openTurn.generationId = generationId;
  } else {
    store.appendEvent(current as unknown as Record<string, unknown>);
  }

  const closing = CURSOR_CLOSERS.has(current.event);
  if (closing || ctx.cfg.mode === "stream") {
    const events = store.readEvents() as unknown as StoredEvent[];
    const turn = await assembleCursor(state, sessionId, events, closing ? (current.event as CursorCloser) : undefined);
    if (turn) reports.push((await ctx.delivery.ship(store, state, "cursor", sessionId, [turn])).summary);
    if (closing) {
      if (turn) state.turnNumber += 1;
      store.resetEvents();
      delete state.openTurn;
    }
  }
  store.saveState(state);
  return reports.join(" | ") || "buffered";
}

// ---------------------------------------------------------------- Codex, Gemini, Copilot, Devin

async function onHookEvents(ctx: HookCtx, store: SessionStore, agent: HookEventAgent, sessionId: string, current: RawHookEvent): Promise<string> {
  const state = store.loadState();
  const reports: string[] = [];
  const kind = normalize(agent, current);
  const ship = async (events: RawHookEvent[], closedBy: string | undefined): Promise<boolean> => {
    const turn = assembleHookTurn(agent, events, {
      sessionId,
      turnNumber: state.turnNumber + 1,
      ...(closedBy ? { closedBy } : {}),
      ...(state.openTurn?.startedAt !== undefined ? { startedAt: state.openTurn.startedAt } : {}),
      now: Date.now(),
    });
    if (!turn) return false;
    reports.push((await ctx.delivery.ship(store, state, agent, sessionId, [turn])).summary);
    return true;
  };

  if (kind === "prompt") {
    // A new prompt closes a turn that never saw its stop event.
    const previous = store.readEvents() as unknown as RawHookEvent[];
    if (hookHasContent(previous) && (await ship(previous, "prompt"))) state.turnNumber += 1;
    store.resetEvents([current as unknown as Record<string, unknown>]);
    state.openTurn = { startedAt: current.ts };
  } else {
    store.appendEvent(current as unknown as Record<string, unknown>);
  }

  const closing = kind === "stop" || kind === "sessionEnd";
  if (closing || ctx.cfg.mode === "stream") {
    const events = store.readEvents() as unknown as RawHookEvent[];
    const shipped = await ship(events, closing ? current.event : undefined);
    if (closing) {
      if (shipped) state.turnNumber += 1;
      store.resetEvents();
      delete state.openTurn;
    }
  }
  store.saveState(state);
  return reports.join(" | ") || "buffered";
}

/**
 * What each agent expects on stdout. Gemini parses every hook's stdout as JSON;
 * Codex requires JSON from Stop / SubagentStop; Copilot and Devin accept nothing.
 */
function hookAnswer(agent: HookEventAgent, event: string, payload: Record<string, unknown>): string {
  if (agent === "gemini") return event === "SessionStart" ? geminiGreeting(payload) : "{}";
  if (agent === "codex" && (event === "Stop" || event === "SubagentStop")) return "{}";
  return "";
}

/** Gemini has no status line: its session starts with a one-time "● Rota Trace aktif · <target>" message. */
function geminiGreeting(payload: Record<string, unknown>): string {
  try {
    const cfg = loadConfig();
    if (!cfg.enabled) return "{}";
    return JSON.stringify({ systemMessage: traceStatus({ cfg, agent: "gemini", cwd: hookCwd(payload) }).text });
  } catch {
    return "{}";
  }
}

/**
 * Devin runs Claude Code's hooks too. Its process has DEVIN_PROJECT_DIR and its payloads
 * carry `prompt_id` but no `transcript_path`. Claude Code itself sends `prompt_id` since 2.1.x,
 * always with a `transcript_path`, so `prompt_id` alone must not mark a payload as Devin's.
 */
function isDevinPayload(payload: Record<string, unknown>): boolean {
  if (process.env["DEVIN_PROJECT_DIR"]) return true;
  return payload.prompt_id !== undefined && payload.transcript_path === undefined;
}

// ---------------------------------------------------------------- entry

function agentOf(arg: string | undefined): AgentKind | undefined {
  if (arg === "cursor") return "cursor";
  if (arg === "claude-code" || arg === "claude") return "claude-code";
  if (isHookEventAgent(arg)) return arg;
  return undefined;
}

function sessionIdOf(agent: AgentKind, payload: Record<string, unknown>): string {
  const id = agent === "cursor" ? payload.conversation_id : (payload.session_id ?? payload.sessionId);
  return str(id) ?? "unknown";
}

async function finalizeMain(args: string[]): Promise<void> {
  const [sessionId, transcriptPath, offsetText, cwd] = args;
  const offset = Number(offsetText);
  const cfg = loadConfig();
  if (!cfg.enabled || !sessionId || !transcriptPath || !Number.isInteger(offset) || offset < 0) return;
  const started = performance.now();
  try {
    const msg = await finalizeClaude(hookCtx(cfg, cwd ?? process.cwd()), sessionId, transcriptPath, offset);
    if (msg !== "skip") log(cfg, `claude-code finalize ${cfg.mode} ok ${(performance.now() - started).toFixed(1)}ms ${msg}`);
  } catch (err) {
    log(cfg, `claude-code finalize error ${(performance.now() - started).toFixed(1)}ms ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The project the agent works in: most agents send `cwd`, Cursor `workspace_roots`, Devin also DEVIN_PROJECT_DIR. */
function hookCwd(payload: Record<string, unknown>): string {
  const roots = Array.isArray(payload.workspace_roots) ? payload.workspace_roots : [];
  return str(payload.cwd) ?? str(roots[0]) ?? str(process.env["DEVIN_PROJECT_DIR"]) ?? process.cwd();
}

async function main(): Promise<void> {
  applyPluginOptions();
  if (process.argv[3] === FINALIZE_FLAG) return finalizeMain(process.argv.slice(4));
  const agent = agentOf(process.argv[2]);
  const raw = await readStdin();
  let payload: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>;
  } catch {
    // empty or malformed payload: still answer
  }
  const event = str(payload.hook_event_name) ?? str(process.argv[3]) ?? "unknown";
  // Answer first so the agent is never blocked by our work.
  if (agent === "cursor") process.stdout.write(JSON.stringify(CURSOR_RESPONSES[event] ?? {}));
  else if (isHookEventAgent(agent)) process.stdout.write(hookAnswer(agent, event, payload));

  const cfg = loadConfig();
  if (!cfg.enabled || !agent) return;
  // Devin's run of Claude Code's hooks: Devin is traced by its own hooks, never as Claude.
  if (agent === "claude-code" && isDevinPayload(payload)) return;
  const started = performance.now();
  try {
    const sessionId = sessionIdOf(agent, payload);
    const ctx = hookCtx(cfg, hookCwd(payload));
    const store = new SessionStore(ctx.delivery.stateHome, agent, sessionId);
    const msg = await store.withLock(() =>
      agent === "cursor"
        ? onCursor(ctx, store, sessionId, { ts: Date.now(), event, payload })
        : isHookEventAgent(agent)
          ? onHookEvents(ctx, store, agent, sessionId, { ts: Date.now(), event, payload })
          : onClaude(ctx, store, sessionId, event, payload),
    );
    if (msg !== "skip" && msg !== "buffered") log(cfg, `${agent} ${event} ${cfg.mode} ok ${(performance.now() - started).toFixed(1)}ms ${msg}`);
    // Every hook that ran without error clears an earlier failure, not only the ones that ship a turn.
    recordHealth(cfg.home, agent, { ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(cfg, `${agent} ${event} error ${(performance.now() - started).toFixed(1)}ms ${message}`);
    recordHealth(cfg.home, agent, { ok: false, error: message });
  }
}

main().finally(() => process.exit(0));
