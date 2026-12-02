import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Masker } from "./mask.js";

/**
 * The outcome of each agent's last traced hook, written to
 * `<home>/status/<agent>.json` for status lines and doctor. One file per agent,
 * so agents running at the same time never write the same file.
 */
export interface Health {
  /** Epoch ms of the hook run. */
  at: number;
  ok: boolean;
  /** Masked, at most ERROR_LIMIT characters. */
  error?: string;
}

const ERROR_LIMIT = 200;

export function healthFile(home: string, agent: string): string {
  return join(home, "status", `${agent.replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
}

/** Atomic (tmp file + rename). Never throws: health is a hint, it must not break the hook. */
export function recordHealth(home: string, agent: string, outcome: { ok: boolean; error?: string }, now: number = Date.now()): void {
  try {
    const health: Health = { at: now, ok: outcome.ok };
    if (!outcome.ok && outcome.error) health.error = new Masker().text(outcome.error).slice(0, ERROR_LIMIT);
    const path = healthFile(home, agent);
    mkdirSync(join(home, "status"), { recursive: true });
    const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, JSON.stringify(health));
    renameSync(tmp, path);
  } catch {
    // a status hint must never break the hook
  }
}

/** The last recorded outcome, or undefined when there is none or the file is unreadable. */
export function readHealth(home: string, agent: string): Health | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(healthFile(home, agent), "utf8"));
    if (!value || typeof value !== "object") return undefined;
    const v = value as Record<string, unknown>;
    if (typeof v["at"] !== "number" || typeof v["ok"] !== "boolean") return undefined;
    const health: Health = { at: v["at"], ok: v["ok"] };
    if (typeof v["error"] === "string") health.error = v["error"];
    return health;
  } catch {
    return undefined;
  }
}
