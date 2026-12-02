import { join } from "node:path";

import type { Config } from "./core/config.js";
import { readHealth } from "./core/health.js";
import { resolveHookTarget } from "./hookremote.js";
import { Outbox } from "./sdk/outbox.js";

/**
 * The one-line tracing status shown in agent status lines (Claude Code,
 * Copilot CLI, OpenCode) and in Gemini's session-start message. Reads local
 * files only: no network, and of the target only its host, never a key.
 */
export type TraceState = "active" | "pending" | "error" | "off";

export interface TraceStatus {
  state: TraceState;
  /** Plain text, without colour. */
  text: string;
}

export interface StatusInput {
  cfg: Config;
  /** The hook's agent name (`claude-code`, `copilot`, `gemini`, `opencode`, …). */
  agent: string;
  /** The project folder: the target is resolved per project, like the hook does. */
  cwd: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

const NAME = "Rota Trace";

/** "local" or the target's host. */
export function targetLabel(input: Pick<StatusInput, "cwd" | "env" | "home">): string {
  const resolved = resolveHookTarget({ cwd: input.cwd, ...(input.env ? { env: input.env } : {}), ...(input.home ? { home: input.home } : {}) });
  if (!resolved.target) return "yerel";
  try {
    return new URL(resolved.target.url).host;
  } catch {
    return "remote";
  }
}

export function traceStatus(input: StatusInput): TraceStatus {
  if (!input.cfg.enabled) return { state: "off", text: `○ ${NAME} kapalı` };
  const health = readHealth(input.cfg.home, input.agent);
  if (health && !health.ok) return { state: "error", text: `● ${NAME} hata · hook.log` };
  const label = targetLabel(input);
  if (label !== "yerel") {
    const waiting = new Outbox(join(input.cfg.home, "outbox")).pending().length;
    if (waiting > 0) return { state: "pending", text: `● ${NAME} · ${waiting} bekliyor` };
  }
  return { state: "active", text: `● ${NAME} aktif · ${label}` };
}

const COLOUR: Record<TraceState, string> = { active: "\x1b[32m", pending: "\x1b[33m", error: "\x1b[33m", off: "\x1b[90m" };

export function colourise(status: TraceStatus): string {
  return `${COLOUR[status.state]}${status.text}\x1b[0m`;
}
