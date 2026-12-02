import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Resolution order: environment → ~/.agent-trace/config.json → defaults.
 * Nothing from any third-party tool is read.
 */
export type DeliveryMode = "stop" | "stream";

export interface Config {
  enabled: boolean;
  /** stop: one merged write per turn. stream: a diff after every hook. */
  mode: DeliveryMode;
  /** Directory for portable `.atf` files. */
  fileDir: string;
  home: string;
}

interface FileConfig {
  enabled?: unknown;
  mode?: unknown;
  fileDir?: unknown;
}

export function agentTraceHome(): string {
  return process.env.AGENT_TRACE_HOME ?? join(homedir(), ".agent-trace");
}

function readJson(path: string): FileConfig {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as FileConfig) : {};
  } catch {
    return {};
  }
}

function text(...candidates: unknown[]): string | undefined {
  for (const c of candidates) if (typeof c === "string" && c.trim() !== "") return c.trim();
  return undefined;
}

export function loadConfig(): Config {
  const home = agentTraceHome();
  const own = readJson(join(home, "config.json"));
  const env = process.env;
  const mode = text(env.AGENT_TRACE_MODE, own.mode) === "stream" ? "stream" : "stop";
  const cfg: Config = {
    enabled: !(env.AGENT_TRACE_DISABLED === "1" || own.enabled === false),
    mode,
    fileDir: text(env.AGENT_TRACE_FILE_DIR, own.fileDir) ?? join(home, "traces"),
    home,
  };
  return cfg;
}
