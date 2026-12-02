import { spawn } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";

import type { DeliveryMode } from "./core/config.js";

/**
 * `agent-trace connect <runtime>` / `agent-trace run -- <cmd>`.
 *
 * Connecting an existing agent is an env block and nothing else:
 *  - node:   NODE_OPTIONS loads our register hook in-process; spans go straight to
 *            the local .atf files, exactly like the Claude / Cursor hooks.
 *  - python: the agent-trace package autoloads (.pth) and posts turns to the
 *            local collector, which ships them through the same path.
 *  - n8n:    the community node posts to the collector from inside Docker.
 */

export type Runtime = "node" | "python" | "n8n";
export type ShellKind = "powershell" | "bash" | "cmd" | "dotenv";

export const RUNTIMES: readonly Runtime[] = ["node", "python", "n8n"];
export const SHELLS: readonly ShellKind[] = ["powershell", "bash", "cmd", "dotenv"];

export interface ConnectOptions {
  runtime: Runtime;
  mode: DeliveryMode;
  /** agent-trace install root (holds dist/). */
  root: string;
  /** Collector URL; defaults per runtime. Node runs in-process unless one is given. */
  endpoint?: string;
  /** Collector token, only placed in the block when the runtime cannot read ~/.agent-trace itself. */
  token?: string;
  /** Overrides the agent name the adapters derive from the framework. */
  agent?: string;
  identity: Partial<Record<IdentityVar, string>>;
  /** Existing NODE_OPTIONS to keep. */
  nodeOptions?: string;
}

export const IDENTITY_VARS = ["AGENT_TRACE_ORG", "AGENT_TRACE_ORG_ID", "AGENT_TRACE_ACCOUNT", "AGENT_TRACE_ACCOUNT_ID"] as const;
export type IdentityVar = (typeof IDENTITY_VARS)[number];

export const TOKEN_VAR = "AGENT_TRACE_TOKEN";
export { SECRET_KEY_VAR } from "./sdk/remote.js";
import { SECRET_KEY_VAR } from "./sdk/remote.js";

export function registerUrl(root: string): string {
  return pathToFileURL(join(root, "dist", "src", "sdk", "register.js")).href;
}

/** `--import <register>` added to whatever NODE_OPTIONS already holds, once. */
export function withRegister(nodeOptions: string | undefined, root: string): string {
  const flag = `--import ${registerUrl(root)}`;
  const current = (nodeOptions ?? "").trim();
  if (current.includes(registerUrl(root))) return current;
  return current ? `${current} ${flag}` : flag;
}

export function defaultEndpoint(runtime: Runtime, port = 4319): string | undefined {
  if (runtime === "n8n") return `http://host.docker.internal:${port}`;
  if (runtime === "python") return `http://127.0.0.1:${port}`;
  return undefined;
}

/** Ordered env block for a runtime. Values are raw; rendering quotes them. */
export function envBlock(o: ConnectOptions): Array<[string, string]> {
  const env: Array<[string, string]> = [];
  if (o.runtime === "node") env.push(["NODE_OPTIONS", withRegister(o.nodeOptions, o.root)]);
  env.push(["AGENT_TRACE_MODE", o.mode]);
  const endpoint = o.endpoint ?? defaultEndpoint(o.runtime);
  if (endpoint) env.push(["AGENT_TRACE_ENDPOINT", endpoint]);
  // In Docker the token file on the host is out of reach; elsewhere the SDKs read it from ~/.agent-trace.
  if (o.token && (o.runtime === "n8n" || o.endpoint)) env.push([TOKEN_VAR, o.token]);
  if (o.agent) env.push(["AGENT_TRACE_AGENT", o.agent]);
  for (const k of IDENTITY_VARS) {
    const v = o.identity[k];
    if (v) env.push([k, v]);
  }
  return env;
}

function quote(shell: ShellKind, v: string): string {
  switch (shell) {
    case "powershell":
      return `'${v.replace(/'/g, "''")}'`;
    case "bash":
      return `'${v.replace(/'/g, `'\\''`)}'`;
    case "dotenv":
      return /^[\w./:@+-]*$/.test(v) ? v : `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
    case "cmd":
      return v;
  }
}

export function renderEnv(env: ReadonlyArray<[string, string]>, shell: ShellKind): string {
  return env
    .map(([k, v]) => {
      switch (shell) {
        case "powershell":
          return `$env:${k} = ${quote(shell, v)}`;
        case "bash":
          return `export ${k}=${quote(shell, v)}`;
        case "cmd":
          return `set "${k}=${v}"`;
        case "dotenv":
          return `${k}=${quote(shell, v)}`;
      }
    })
    .join("\n");
}

/** What is shown on screen: the token is never printed in full. */
export function maskSecrets(env: ReadonlyArray<[string, string]>): Array<[string, string]> {
  // Only the non-secret head is kept: 4 chars of a token, the `sk-at-` prefix of a secret key.
  const head: Record<string, number> = { [TOKEN_VAR]: 4, [SECRET_KEY_VAR]: 6 };
  return env.map(([k, v]) => [k, head[k] !== undefined ? `${v.slice(0, head[k])}…(${v.length} chars, written by --apply)` : v]);
}

const DOTENV_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;

/** Replace or append keys in dotenv text, leaving every other line untouched. */
export function upsertDotenv(text: string, env: ReadonlyArray<[string, string]>): string {
  const values = new Map(env);
  const done = new Set<string>();
  const lines = text.length ? text.replace(/\r?\n$/, "").split(/\r?\n/) : [];
  const updated = lines.map((line) => {
    const key = DOTENV_LINE.exec(line)?.[1];
    if (!key || !values.has(key)) return line;
    done.add(key);
    return `${key}=${quote("dotenv", values.get(key)!)}`;
  });
  for (const [k, v] of env) if (!done.has(k)) updated.push(`${k}=${quote("dotenv", v)}`);
  return `${updated.join("\n")}\n`;
}

/** Writes the block into a dotenv file; returns the backup path when one was made. */
export function applyDotenv(path: string, env: ReadonlyArray<[string, string]>): string | undefined {
  let backup: string | undefined;
  let text = "";
  if (existsSync(path)) {
    text = readFileSync(path, "utf8");
    backup = `${path}.agent-trace.bak`;
    copyFileSync(path, backup);
  }
  writeFileSync(path, upsertDotenv(text, env), { mode: 0o600 });
  return backup;
}

export function hintFor(runtime: Runtime): string {
  switch (runtime) {
    case "node":
      return "Start the agent from a shell with these set (or `agent-trace run -- <cmd>`). In a .env, use `node --env-file=.env` or docker compose `env_file:`; a dotenv loaded inside the app is too late for NODE_OPTIONS.";
    case "python":
      return "Then `pip install <agent-trace>/packages/python` in the agent's venv once and keep `agent-trace ui` running (it is the collector).";
    case "n8n":
      return "Add these to the n8n container env, install the n8n-nodes-agent-trace community node, and keep `agent-trace ui` running on the host.";
  }
}

/** One argv element quoted for CreateProcess, then cmd.exe metacharacters escaped. */
export function quoteWinArg(arg: string): string {
  const argv = /[\s"]/.test(arg) || arg === "" ? `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"` : arg;
  return argv.replace(/[()%!^"<>&|]/g, "^$&");
}

/** Runs one command with the block applied; resolves with its exit code. */
export function runWith(cmd: string, args: string[], env: ReadonlyArray<[string, string]>, cwd?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const childEnv = { ...process.env, ...Object.fromEntries(env) };
    const where = cwd ? { cwd } : {};
    // Windows: go through cmd.exe so npm / npx / *.cmd shims resolve, with every argument quoted.
    const child =
      process.platform === "win32"
        ? spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${[cmd, ...args].map(quoteWinArg).join(" ")}"`], { stdio: "inherit", env: childEnv, windowsVerbatimArguments: true, ...where })
        : spawn(cmd, args, { stdio: "inherit", env: childEnv, ...where });
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve(code ?? (signal ? 128 : 1)));
  });
}

/** Flags `agent-trace run` itself takes; each one consumes the next argument as its value. */
export const RUN_FLAGS = ["--mode", "--agent", "--org", "--org-id", "--account", "--account-id"] as const;

/**
 * Splits `run` argv into its own flags and the agent command. `--` is optional:
 * without it the command starts at the first argument that is not a run flag.
 */
export function splitRunArgs(args: readonly string[]): { own: string[]; command: string[] } {
  const dash = args.indexOf("--");
  if (dash >= 0) return { own: args.slice(0, dash), command: args.slice(dash + 1) };
  let i = 0;
  while (i < args.length && (RUN_FLAGS as readonly string[]).includes(args[i]!)) i += 2;
  return { own: args.slice(0, Math.min(i, args.length)), command: args.slice(i) };
}

/** Profile fields `agent-trace init` writes to config.json, keyed by flag. */
export const PROFILE_FLAGS = { "--org": "orgName", "--org-id": "orgId", "--account": "accountName", "--account-id": "accountId" } as const;

/**
 * config.json after `agent-trace init`: identity fields and mode are merged in,
 * every other key (fileDir, enabled…) is kept as it was.
 */
export function mergeProfile(current: Record<string, unknown>, identity: Partial<Record<(typeof PROFILE_FLAGS)[keyof typeof PROFILE_FLAGS], string>>, mode?: "stream" | "stop"): Record<string, unknown> {
  const prev = current.identity && typeof current.identity === "object" && !Array.isArray(current.identity) ? (current.identity as Record<string, unknown>) : {};
  const next: Record<string, unknown> = { ...current };
  const merged = { ...prev, ...identity };
  if (Object.keys(merged).length > 0) next.identity = merged;
  if (mode) next.mode = mode;
  return next;
}

/**
 * Default agent name for `agent-trace run`: the `name` in ./package.json or
 * ./pyproject.toml, else the folder name, lowercased into the ATF agent-name
 * alphabet. `undefined` when nothing usable is left (the framework name is used).
 */
export function projectAgentName(dir: string, read: (path: string) => string | undefined): string | undefined {
  let name: string | undefined;
  try {
    const pkg = read(join(dir, "package.json"));
    if (pkg) name = (JSON.parse(pkg) as { name?: unknown }).name as string | undefined;
  } catch {
    name = undefined;
  }
  if (typeof name !== "string" || !name) name = /^\s*name\s*=\s*["']([^"']+)["']/m.exec(read(join(dir, "pyproject.toml")) ?? "")?.[1];
  if (!name) name = basename(dir);
  const clean = name.replace(/^@[^/]+\//, "").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 64);
  return clean || undefined;
}
