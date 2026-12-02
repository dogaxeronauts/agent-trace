#!/usr/bin/env node
import { spawnSync } from "node:child_process";

import { loadConfig } from "./core/config.js";
import { applyPluginOptions } from "./pluginoptions.js";
import { colourise, traceStatus } from "./statusbadge.js";
import { previousCommand, readStatusLineState } from "./statuslinestate.js";

/**
 * The status line command `agent-trace setup` registers in Claude Code and
 * Copilot CLI:
 *
 *   node <traceHome>/bin/statusline.mjs <claude|copilot>
 *
 * It prints the coloured tracing badge. When the user had a status line of
 * their own, setup kept it in `<traceHome>/statusline.json`; it is run with the
 * same stdin and the badge goes at the end of its last line. Always exits 0
 * and prints something: a broken status line must never show up as an error.
 */

/** Our argument → the agent name the hook records its health under. */
const HEALTH_AGENT: Record<string, string> = { claude: "claude-code", copilot: "copilot" };

const STDIN_TIMEOUT_MS = 2_000;
const PREVIOUS_TIMEOUT_MS = 2_000;

function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return Promise.resolve("");
  return new Promise((done) => {
    let data = "";
    const finish = () => {
      clearTimeout(timer);
      process.stdin.removeAllListeners();
      process.stdin.destroy();
      done(data);
    };
    const timer = setTimeout(finish, STDIN_TIMEOUT_MS);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => (data += chunk));
    process.stdin.once("end", finish);
    process.stdin.once("error", finish);
  });
}

function cwdOf(raw: string): string {
  try {
    const p = JSON.parse(raw) as Record<string, unknown>;
    const ws = p["workspace"] && typeof p["workspace"] === "object" ? (p["workspace"] as Record<string, unknown>) : {};
    for (const v of [ws["current_dir"], p["cwd"]]) if (typeof v === "string" && v.trim()) return v;
  } catch {
    // no or malformed session JSON
  }
  return process.cwd();
}

/** The user's own status line output without trailing blank lines, or undefined when it failed. */
function runPrevious(command: string, input: string): string | undefined {
  const r = spawnSync(command, { shell: true, input, encoding: "utf8", timeout: PREVIOUS_TIMEOUT_MS, windowsHide: true });
  if (r.error || r.status !== 0 || typeof r.stdout !== "string") return undefined;
  const out = r.stdout.replace(/\s+$/, "");
  return out || undefined;
}

/** The full status line text for one agent. */
function render(agentArg: string, raw: string): string {
  const cfg = loadConfig();
  const agent = HEALTH_AGENT[agentArg] ?? agentArg;
  const badge = colourise(traceStatus({ cfg, agent, cwd: cwdOf(raw) }));
  const key = agentArg === "copilot" ? "copilot" : "claude";
  const command = previousCommand(readStatusLineState(cfg.home)[key]);
  const own = command ? runPrevious(command, raw) : undefined;
  return own ? `${own}  ${badge}` : badge;
}

async function main(): Promise<void> {
  try {
    applyPluginOptions();
    const raw = await readStdin();
    process.stdout.write(`${render(process.argv[2] ?? "claude", raw)}\n`);
  } catch {
    process.stdout.write("Rota Trace\n");
  }
  process.exitCode = 0;
}

void main();
