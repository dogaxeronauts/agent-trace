import { randomBytes } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  AGENTS,
  claudeStyleHooks,
  CLINE_PACKAGE,
  CODEX_EVENTS,
  COPILOT_EVENTS,
  copilotHooks,
  DEVIN_EVENTS,
  hookCommand,
  isAgentName,
  MARKETPLACE,
  MARKETPLACE_REPO,
  OPENCODE_PACKAGE,
  PLUGIN_NAME,
  type AgentName,
  type HookEventSpec,
} from "./agents/catalog.js";
import { countOurHooks, HookConfigError, hooksOf, isOurHook, readJsonObject, removeOurHooks, withoutOurHooks, writeJsonWithBackup, type HookMap, type HookMatcher } from "./hookconfig.js";
import { ConnectError, detectProject, pingTarget, readOptional } from "./quickconnect.js";
import type { RotaConfig } from "./rotaconfig.js";
import { StatusLineInstaller } from "./statusline-install.js";

/**
 * `agent-trace setup` / `agent-trace doctor`: connects every agent on this
 * machine the way that agent installs its other plugins.
 *
 *   claude    Claude Code's plugin system, from the public GitHub marketplace
 *   cursor    this package's Cursor plugin → ~/.cursor/plugins/local/agent-trace
 *   codex     command hooks in ~/.codex/hooks.json
 *   gemini    `gemini extensions install` (the bundled extension, or the GitHub repo)
 *   copilot   our own hook file ~/.copilot/hooks/agent-trace.json
 *   devin     command hooks in Devin's config.json
 *   opencode  the npm plugin in opencode.json's `plugin` list
 *   cline     `cline plugin install` of the npm plugin
 *   sdk       the agent project in the current folder, through `connect`
 *
 * Every side effect goes through `SetupContext` (process runner, fetch, home,
 * environment), so the installers run against scratch directories in tests.
 * Nothing here needs or handles a token: the packages are public.
 */
export class SetupError extends Error {
  override readonly name = "SetupError";
}

export { AGENTS, MARKETPLACE, PLUGIN_NAME, type AgentName };

// ---------------------------------------------------------------- dependencies

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  cwd?: string;
  /** Stream to the terminal instead of capturing (stdout/stderr come back empty). */
  inherit?: boolean;
  timeoutMs?: number;
}

/** Starts processes. A command that cannot be started resolves with code 127, it does not throw. */
export interface Runner {
  run(cmd: string, args: readonly string[], opts?: RunOptions): Promise<RunResult>;
}

/** Files this package ships, which setup copies or points the agents at. */
export interface Bundle {
  /** The self-contained hook (`hooks/hook.mjs`), copied to `<traceHome>/bin/hook.mjs`. */
  hookScript: string;
  /** The status line badge (`hooks/statusline.mjs`), copied to `<traceHome>/bin/statusline.mjs`. */
  statuslineScript: string;
  cursorPlugin: string;
  geminiExtension: string;
}

export interface SetupContext {
  home: string;
  cwd: string;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  /** Claude Code's config directory (CLAUDE_CONFIG_DIR, else ~/.claude). */
  claudeDir: string;
  /** AGENT_TRACE_HOME, else ~/.agent-trace. */
  traceHome: string;
  config: RotaConfig | undefined;
  runner: Runner;
  fetch: typeof fetch;
  log: (line: string) => void;
  confirm: (question: string) => Promise<boolean>;
  bundle: Bundle;
  /** Recognises `agent-trace install` hooks, which would trace every turn twice next to the plugin. */
  legacyHooks: HookMatcher;
  /** False (`--no-statusline`): install no "● Rota Trace" status line in Claude Code / Copilot CLI. */
  statusLine?: boolean;
  /** Runs `connect` in `cwd` with the terminal attached; resolves with its exit code. */
  connect: () => Promise<number>;
}

// ---------------------------------------------------------------- checks

export type StatusLevel = "ok" | "warn" | "fail" | "skip";

export interface Check {
  level: StatusLevel;
  label: string;
  detail: string;
  /** What to do about it; only for warn / fail. */
  fix?: string;
}

export interface AgentInstaller {
  readonly name: AgentName;
  /** Is this agent on the machine (or, for the SDK, is this folder an agent project)? */
  detect(): Promise<boolean>;
  install(): Promise<Check>;
  /**
   * Brings an installed agent to the newest version. Installers without it re-run
   * install(), which writes the files of the agent-trace package that is running.
   */
  update?(): Promise<Check>;
  remove(): Promise<Check>;
  status(): Promise<Check[]>;
}

function firstLine(text: string): string {
  return text.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] ?? "";
}

const failure = (r: RunResult): string => firstLine(r.stderr || r.stdout) || `exit ${r.code}`;

// ---------------------------------------------------------------- the shared hook script

/** Where command-hook agents run the hook from: stable across package upgrades and npx caches. */
export function stableHookPath(ctx: SetupContext): string {
  return join(ctx.traceHome, "bin", "hook.mjs").replace(/\\/g, "/");
}

/** Our command hooks, wherever AGENT_TRACE_HOME pointed when they were written. */
export function ourHookMatcher(ctx: SetupContext): HookMatcher {
  const stable = stableHookPath(ctx);
  const anyCopy = /agent-trace[\\/]+bin[\\/]+hook\.mjs/i;
  return (command) => command.includes(stable) || anyCopy.test(command);
}

/** Copies the bundled hook to its stable path (write, then rename: an agent never runs half a file). */
export function installHookScript(ctx: SetupContext): string {
  const from = ctx.bundle.hookScript;
  if (!existsSync(from)) throw new SetupError(`the bundled hook ${from} is missing; reinstall @rotaengine/agent-trace`);
  const to = stableHookPath(ctx);
  mkdirSync(dirname(to), { recursive: true });
  const tmp = `${to}.tmp-${randomBytes(6).toString("hex")}`;
  copyFileSync(from, tmp);
  renameSync(tmp, to);
  return to;
}

// ---------------------------------------------------------------- legacy hooks

/** Offers to remove `agent-trace install` hooks from one config file; never removes without a yes. */
async function offerLegacyRemoval(ctx: SetupContext, agent: string, path: string): Promise<void> {
  let count: number;
  try {
    count = countOurHooks(readJsonObject(path), ctx.legacyHooks);
  } catch (err) {
    ctx.log(`  ! ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  if (count === 0) return;
  ctx.log(`  ! ${path} still has ${count} agent-trace hook(s) from \`agent-trace install ${agent}\`; with the plugin every turn would be traced twice`);
  if (!(await ctx.confirm(`  remove them from ${path}? (a backup is kept)`))) {
    ctx.log(`    kept; remove later with \`agent-trace uninstall ${agent}\``);
    return;
  }
  const { removed, backup } = removeOurHooks(path, ctx.legacyHooks);
  ctx.log(`    removed ${removed} hook(s)${backup ? ` (backup: ${backup})` : ""}`);
}

function legacyCheck(ctx: SetupContext, label: string, path: string, pluginInstalled: boolean, agent: string): Check {
  let count: number;
  try {
    count = countOurHooks(readJsonObject(path), ctx.legacyHooks);
  } catch (err) {
    return { level: "warn", label, detail: err instanceof Error ? err.message : String(err) };
  }
  if (count === 0) return { level: "ok", label, detail: "no hooks from `agent-trace install`" };
  if (pluginInstalled) return { level: "warn", label, detail: `${count} hook(s) from \`agent-trace install\` next to the plugin: turns are traced twice`, fix: `agent-trace uninstall ${agent}` };
  return { level: "ok", label, detail: `${count} hook(s) from \`agent-trace install\` (manual setup)` };
}

// ---------------------------------------------------------------- status line badge

/** Installs the status line after the agent itself; its failure turns the agent's check into a warning. */
function withStatusLine(ctx: SetupContext, installer: StatusLineInstaller, check: Check): Check {
  if (check.level !== "ok" || ctx.statusLine === false) return check;
  let line: Check;
  try {
    line = installer.install();
  } catch (err) {
    line = { level: "fail", label: installer.label, detail: err instanceof Error ? err.message : String(err) };
  }
  if (line.level === "ok") return { ...check, detail: `${check.detail}; status line: ${line.detail}` };
  return { level: "warn", label: check.label, detail: `${check.detail}; status line not installed: ${line.detail}`, fix: line.fix ?? "agent-trace doctor" };
}

/** Removes our status line next to the agent; a broken settings file never stops the agent's removal. */
function withoutStatusLine(installer: StatusLineInstaller, check: Check): Check {
  let line: Check;
  try {
    line = installer.remove();
  } catch (err) {
    return { ...check, detail: `${check.detail}; status line left in place: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (line.level !== "ok") return check;
  return { ...check, level: "ok", detail: check.level === "ok" ? `${check.detail}; ${line.detail}` : line.detail };
}

// ---------------------------------------------------------------- claude

export class ClaudeInstaller implements AgentInstaller {
  readonly name = "claude" as const;

  constructor(private readonly ctx: SetupContext) {}

  private claude(args: readonly string[], opts: RunOptions = {}): Promise<RunResult> {
    return this.ctx.runner.run("claude", args, opts);
  }

  get statusLine(): StatusLineInstaller {
    return new StatusLineInstaller(this.ctx, { agent: "claude", settingsPath: join(this.ctx.claudeDir, "settings.json") });
  }

  /** AGENT_TRACE_MARKETPLACE: a fork, a local checkout or a pinned ref instead of the public repo. */
  get source(): string {
    return this.ctx.env["AGENT_TRACE_MARKETPLACE"]?.trim() || MARKETPLACE_REPO;
  }

  async detect(): Promise<boolean> {
    return (await this.claude(["--version"], { timeoutMs: 15_000 })).code === 0;
  }

  async install(): Promise<Check> {
    const add = await this.claude(["plugin", "marketplace", "add", this.source]);
    if (add.code !== 0 && !/already/i.test(add.stdout + add.stderr)) {
      return { level: "fail", label: "claude", detail: `marketplace add ${this.source} failed: ${failure(add)}`, fix: `claude plugin marketplace add ${this.source}` };
    }
    // Attached: Claude Code asks for the plugin's optional RotaEngine settings itself.
    const r = await this.claude(["plugin", "install", `${PLUGIN_NAME}@${MARKETPLACE}`, "--scope", "user"], { inherit: true });
    if (r.code !== 0) {
      return { level: "fail", label: "claude", detail: `plugin install failed (exit ${r.code})`, fix: `claude plugin install ${PLUGIN_NAME}@${MARKETPLACE}` };
    }
    await offerLegacyRemoval(this.ctx, "claude", join(this.ctx.claudeDir, "settings.json"));
    return withStatusLine(this.ctx, this.statusLine, { level: "ok", label: "claude", detail: `${PLUGIN_NAME}@${MARKETPLACE} installed (new Claude Code sessions pick it up)` });
  }

  /**
   * Refreshes the marketplace clone, then updates the plugin. Claude Code compares
   * plugin versions, so a release must bump plugins/claude/.claude-plugin/plugin.json.
   */
  async update(): Promise<Check> {
    const refresh = await this.claude(["plugin", "marketplace", "update", MARKETPLACE], { timeoutMs: 120_000 });
    if (refresh.code !== 0) {
      if (/not found|no marketplace|unknown marketplace/i.test(refresh.stdout + refresh.stderr)) return this.install();
      return { level: "fail", label: "claude", detail: `marketplace update failed: ${failure(refresh)}`, fix: `claude plugin marketplace update ${MARKETPLACE}` };
    }
    const r = await this.claude(["plugin", "update", `${PLUGIN_NAME}@${MARKETPLACE}`, "--scope", "user"], { timeoutMs: 120_000 });
    const out = r.stdout + r.stderr;
    if (r.code !== 0) {
      if (/not installed|not found/i.test(out)) return this.install();
      return { level: "fail", label: "claude", detail: `plugin update failed: ${failure(r)}`, fix: `claude plugin update ${PLUGIN_NAME}@${MARKETPLACE}` };
    }
    const version = /\(v?(\d+\.\d+\.\d+[^)]*)\)/.exec(out)?.[1];
    if (/already at the latest/i.test(out)) {
      return { level: "ok", label: "claude", detail: `${PLUGIN_NAME} already up to date${version ? ` (${version})` : ""}` };
    }
    return { level: "ok", label: "claude", detail: `${PLUGIN_NAME} updated${version ? ` to ${version}` : ""}; restart open Claude Code sessions to use it` };
  }

  async remove(): Promise<Check> {
    const r = await this.claude(["plugin", "uninstall", `${PLUGIN_NAME}@${MARKETPLACE}`, "--scope", "user"]);
    const m = await this.claude(["plugin", "marketplace", "remove", MARKETPLACE]);
    const plugin: Check =
      r.code !== 0 && m.code !== 0 ? { level: "warn", label: "claude", detail: `plugin: nothing removed: ${failure(r)}` } : { level: "ok", label: "claude", detail: `${PLUGIN_NAME}@${MARKETPLACE} removed` };
    return withoutStatusLine(this.statusLine, plugin);
  }

  async status(): Promise<Check[]> {
    if (!(await this.detect())) return [{ level: "skip", label: "claude", detail: "claude not found on PATH" }];
    const list = await this.claude(["plugin", "list"], { timeoutMs: 30_000 });
    const installed = list.code === 0 && new RegExp(`\\b${PLUGIN_NAME}\\b`).test(list.stdout);
    return [
      installed
        ? { level: "ok", label: "claude plugin", detail: `${PLUGIN_NAME} installed` }
        : { level: "warn", label: "claude plugin", detail: `${PLUGIN_NAME} not installed`, fix: "agent-trace setup claude" },
      legacyCheck(this.ctx, "claude hooks", join(this.ctx.claudeDir, "settings.json"), installed, "claude"),
      this.statusLine.status(),
    ];
  }
}

// ---------------------------------------------------------------- cursor

function manifestVersion(path: string): string | undefined {
  try {
    const v = (JSON.parse(readFileSync(path, "utf8")) as { version?: unknown }).version;
    return typeof v === "string" ? v : undefined;
  } catch {
    return undefined;
  }
}

export class CursorInstaller implements AgentInstaller {
  readonly name = "cursor" as const;

  constructor(private readonly ctx: SetupContext) {}

  get dest(): string {
    return join(this.ctx.home, ".cursor", "plugins", "local", PLUGIN_NAME);
  }

  async detect(): Promise<boolean> {
    return existsSync(join(this.ctx.home, ".cursor"));
  }

  async install(): Promise<Check> {
    const bundle = this.ctx.bundle.cursorPlugin;
    if (!existsSync(join(bundle, "dist", "hook.mjs"))) {
      return { level: "fail", label: "cursor", detail: `the bundled Cursor plugin is incomplete (${bundle})`, fix: "reinstall @rotaengine/agent-trace" };
    }
    const version = manifestVersion(join(bundle, ".cursor-plugin", "plugin.json")) ?? "?";
    this.stage((dir) => {
      for (const entry of [".cursor-plugin", "hooks", "dist", "README.md"]) {
        const from = join(bundle, entry);
        if (existsSync(from)) cpSync(from, join(dir, entry), { recursive: true });
      }
    });
    await offerLegacyRemoval(this.ctx, "cursor", join(this.ctx.home, ".cursor", "hooks.json"));
    return { level: "ok", label: "cursor", detail: `${PLUGIN_NAME} ${version} → ${this.dest}; run "Developer: Reload Window" in Cursor` };
  }

  /** Fills a sibling temp folder, then swaps it in with renames: Cursor never sees a half-written plugin. */
  private stage(fill: (dir: string) => void): void {
    const dest = this.dest;
    const parent = dirname(dest);
    mkdirSync(parent, { recursive: true });
    const suffix = randomBytes(6).toString("hex");
    const tmp = join(parent, `.${PLUGIN_NAME}.tmp-${suffix}`);
    const old = join(parent, `.${PLUGIN_NAME}.old-${suffix}`);
    mkdirSync(tmp);
    try {
      fill(tmp);
      if (existsSync(dest)) renameSync(dest, old);
      try {
        renameSync(tmp, dest);
      } catch (err) {
        if (existsSync(old)) renameSync(old, dest);
        throw err;
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
      rmSync(old, { recursive: true, force: true });
    }
  }

  async remove(): Promise<Check> {
    if (!existsSync(this.dest)) return { level: "skip", label: "cursor", detail: `${this.dest} not present` };
    rmSync(this.dest, { recursive: true, force: true });
    return { level: "ok", label: "cursor", detail: `removed ${this.dest}; run "Developer: Reload Window" in Cursor` };
  }

  async status(): Promise<Check[]> {
    if (!(await this.detect())) return [{ level: "skip", label: "cursor", detail: "~/.cursor not found" }];
    const version = manifestVersion(join(this.dest, ".cursor-plugin", "plugin.json"));
    const installed = version !== undefined && existsSync(join(this.dest, "dist", "hook.mjs"));
    return [
      installed
        ? { level: "ok", label: "cursor plugin", detail: `${PLUGIN_NAME} ${version} in ${this.dest}` }
        : { level: "warn", label: "cursor plugin", detail: `not installed (${this.dest})`, fix: "agent-trace setup cursor" },
      legacyCheck(this.ctx, "cursor hooks", join(this.ctx.home, ".cursor", "hooks.json"), installed, "cursor"),
    ];
  }
}

// ---------------------------------------------------------------- claude-style command hooks (codex, devin)

interface CommandHookSpec {
  name: "codex" | "devin";
  /** The agent's config file holding a claude-style `hooks` map. */
  file: string;
  events: readonly HookEventSpec[];
  /** Printed after a successful install: a step only the user can take. */
  note?: string;
}

/** Are our entries in `current` exactly `ours`, event by event (wherever the user's own entries sit)? */
function sameOurHooks(current: HookMap, ours: Record<string, unknown[]>, matches: HookMatcher): boolean {
  for (const event of new Set([...Object.keys(ours), ...Object.keys(current)])) {
    const entries = current[event];
    const have = Array.isArray(entries) ? entries.filter((e) => isOurHook(e, matches)) : [];
    if (JSON.stringify(have) !== JSON.stringify(ours[event] ?? [])) return false;
  }
  return true;
}

/**
 * Merges our entries into a claude-style `hooks` map: the user's own hooks and
 * every other key of the file are kept, and a reinstall that changes nothing
 * leaves the file (and its backups) alone.
 */
export class CommandHookInstaller implements AgentInstaller {
  readonly name: "codex" | "devin";

  constructor(
    private readonly ctx: SetupContext,
    private readonly spec: CommandHookSpec,
  ) {
    this.name = spec.name;
  }

  get file(): string {
    return this.spec.file;
  }

  async detect(): Promise<boolean> {
    return existsSync(dirname(this.spec.file));
  }

  async install(): Promise<Check> {
    const script = installHookScript(this.ctx);
    const config = readJsonObject(this.spec.file);
    const matches = ourHookMatcher(this.ctx);
    const current = hooksOf(config);
    const ours = claudeStyleHooks(this.spec.events, hookCommand(script, this.spec.name)).hooks;
    const note = this.spec.note ? `; ${this.spec.note}` : "";
    if (sameOurHooks(current, ours, matches)) return { level: "ok", label: this.name, detail: `already installed in ${this.spec.file}${note}` };
    const merged: HookMap = withoutOurHooks(current, matches);
    for (const [event, entries] of Object.entries(ours)) merged[event] = [...(merged[event] ?? []), ...(entries as HookMap[string])];
    const next = { ...config, hooks: merged };
    const backup = writeJsonWithBackup(this.spec.file, next);
    return { level: "ok", label: this.name, detail: `${Object.keys(ours).length} hooks → ${this.spec.file}${backup ? ` (backup: ${backup})` : ""}${note}` };
  }

  async remove(): Promise<Check> {
    const { removed, backup } = removeOurHooks(this.spec.file, ourHookMatcher(this.ctx));
    if (removed === 0) return { level: "skip", label: this.name, detail: `no agent-trace hooks in ${this.spec.file}` };
    return { level: "ok", label: this.name, detail: `removed ${removed} hook(s) from ${this.spec.file}${backup ? ` (backup: ${backup})` : ""}` };
  }

  async status(): Promise<Check[]> {
    if (!(await this.detect())) return [{ level: "skip", label: this.name, detail: `${dirname(this.spec.file)} not found` }];
    const count = countOurHooks(readJsonObject(this.spec.file), ourHookMatcher(this.ctx));
    const scriptOk = existsSync(stableHookPath(this.ctx));
    if (count === 0) return [{ level: "warn", label: `${this.name} hooks`, detail: `not installed (${this.spec.file})`, fix: `agent-trace setup ${this.name}` }];
    if (!scriptOk) return [{ level: "fail", label: `${this.name} hooks`, detail: `${count} hooks point at ${stableHookPath(this.ctx)}, which is missing`, fix: `agent-trace setup ${this.name}` }];
    return [{ level: "ok", label: `${this.name} hooks`, detail: `${count} hooks in ${this.spec.file}` }];
  }
}

export function codexConfigFile(ctx: SetupContext): string {
  return join(ctx.env["CODEX_HOME"]?.trim() || join(ctx.home, ".codex"), "hooks.json");
}

export function devinConfigFile(ctx: SetupContext): string {
  if (ctx.platform === "win32") return join(ctx.env["APPDATA"]?.trim() || join(ctx.home, "AppData", "Roaming"), "devin", "config.json");
  return join(ctx.env["XDG_CONFIG_HOME"]?.trim() || join(ctx.home, ".config"), "devin", "config.json");
}

// ---------------------------------------------------------------- copilot

/** Copilot reads every file in ~/.copilot/hooks: ours is a file of its own, so removal is a delete. */
export class CopilotInstaller implements AgentInstaller {
  readonly name = "copilot" as const;

  constructor(private readonly ctx: SetupContext) {}

  get file(): string {
    return join(this.ctx.home, ".copilot", "hooks", `${PLUGIN_NAME}.json`);
  }

  get statusLine(): StatusLineInstaller {
    return new StatusLineInstaller(this.ctx, { agent: "copilot", settingsPath: join(this.ctx.home, ".copilot", "settings.json") });
  }

  async detect(): Promise<boolean> {
    return existsSync(join(this.ctx.home, ".copilot"));
  }

  async install(): Promise<Check> {
    const script = installHookScript(this.ctx);
    const content = `${JSON.stringify(copilotHooks(COPILOT_EVENTS, (event) => hookCommand(script, "copilot", event)), null, 2)}\n`;
    if (readOptional(this.file) === content) return withStatusLine(this.ctx, this.statusLine, { level: "ok", label: "copilot", detail: `already installed (${this.file})` });
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, content);
    return withStatusLine(this.ctx, this.statusLine, { level: "ok", label: "copilot", detail: `${COPILOT_EVENTS.length} hooks → ${this.file} (new Copilot sessions pick them up)` });
  }

  async remove(): Promise<Check> {
    let hooks: Check = { level: "skip", label: "copilot", detail: `${this.file} not present` };
    if (existsSync(this.file)) {
      rmSync(this.file, { force: true });
      hooks = { level: "ok", label: "copilot", detail: `removed ${this.file}` };
    }
    return withoutStatusLine(this.statusLine, hooks);
  }

  async status(): Promise<Check[]> {
    if (!(await this.detect())) return [{ level: "skip", label: "copilot", detail: "~/.copilot not found" }];
    if (!existsSync(this.file)) return [{ level: "warn", label: "copilot hooks", detail: `not installed (${this.file})`, fix: "agent-trace setup copilot" }];
    if (!existsSync(stableHookPath(this.ctx))) return [{ level: "fail", label: "copilot hooks", detail: `${stableHookPath(this.ctx)} is missing`, fix: "agent-trace setup copilot" }];
    return [{ level: "ok", label: "copilot hooks", detail: this.file }, this.statusLine.status()];
  }
}

// ---------------------------------------------------------------- gemini

export class GeminiInstaller implements AgentInstaller {
  readonly name = "gemini" as const;

  constructor(private readonly ctx: SetupContext) {}

  private gemini(args: readonly string[], opts: RunOptions = {}): Promise<RunResult> {
    return this.ctx.runner.run("gemini", args, { timeoutMs: 120_000, ...opts });
  }

  /** AGENT_TRACE_GEMINI_SOURCE: the GitHub repo (or a fork) instead of the extension in this package. */
  get source(): string {
    return this.ctx.env["AGENT_TRACE_GEMINI_SOURCE"]?.trim() || this.ctx.bundle.geminiExtension;
  }

  async detect(): Promise<boolean> {
    return existsSync(join(this.ctx.home, ".gemini")) || (await this.gemini(["--version"], { timeoutMs: 15_000 })).code === 0;
  }

  async install(): Promise<Check> {
    const source = this.source;
    if (source === this.ctx.bundle.geminiExtension && !existsSync(join(source, "gemini-extension.json"))) {
      return { level: "fail", label: "gemini", detail: `the bundled Gemini extension is incomplete (${source})`, fix: `gemini extensions install https://github.com/${MARKETPLACE_REPO} --consent` };
    }
    let r = await this.gemini(["extensions", "install", source, "--consent"]);
    if (r.code !== 0 && /already/i.test(r.stdout + r.stderr)) {
      // A reinstall replaces the copy: `update` only works for extensions installed from git.
      await this.gemini(["extensions", "uninstall", PLUGIN_NAME]);
      r = await this.gemini(["extensions", "install", source, "--consent"]);
    }
    if (r.code === 127) return { level: "fail", label: "gemini", detail: "gemini not found on PATH", fix: "install Gemini CLI, then `agent-trace setup gemini`" };
    if (r.code !== 0) return { level: "fail", label: "gemini", detail: `extensions install failed: ${failure(r)}`, fix: `gemini extensions install ${source} --consent` };
    return { level: "ok", label: "gemini", detail: `extension ${PLUGIN_NAME} installed from ${source} (new Gemini sessions pick it up)` };
  }

  async remove(): Promise<Check> {
    const r = await this.gemini(["extensions", "uninstall", PLUGIN_NAME]);
    if (r.code !== 0) return { level: "warn", label: "gemini", detail: `nothing removed: ${failure(r)}` };
    return { level: "ok", label: "gemini", detail: `extension ${PLUGIN_NAME} removed` };
  }

  async status(): Promise<Check[]> {
    if (!(await this.detect())) return [{ level: "skip", label: "gemini", detail: "Gemini CLI not found" }];
    const list = await this.gemini(["extensions", "list"], { timeoutMs: 30_000 });
    if (list.code !== 0) return [{ level: "warn", label: "gemini extension", detail: `\`gemini extensions list\` failed: ${failure(list)}` }];
    return [
      new RegExp(`\\b${PLUGIN_NAME}\\b`).test(list.stdout)
        ? { level: "ok", label: "gemini extension", detail: `${PLUGIN_NAME} installed` }
        : { level: "warn", label: "gemini extension", detail: `${PLUGIN_NAME} not installed`, fix: "agent-trace setup gemini" },
    ];
  }
}

// ---------------------------------------------------------------- opencode

export class OpenCodeInstaller implements AgentInstaller {
  readonly name = "opencode" as const;

  constructor(private readonly ctx: SetupContext) {}

  get dir(): string {
    return join(this.ctx.env["XDG_CONFIG_HOME"]?.trim() || join(this.ctx.home, ".config"), "opencode");
  }

  get file(): string {
    return join(this.dir, "opencode.json");
  }

  async detect(): Promise<boolean> {
    return existsSync(this.dir) || existsSync(join(this.ctx.home, ".opencode"));
  }

  private plugins(config: Record<string, unknown>): unknown[] {
    const list = config["plugin"];
    if (list === undefined) return [];
    if (!Array.isArray(list)) throw new HookConfigError(`${this.file}: "plugin" is not a list; refusing to modify it`);
    return list;
  }

  private manual(): string {
    return `add "${OPENCODE_PACKAGE}" to the "plugin" list of your opencode config`;
  }

  async install(): Promise<Check> {
    if (!existsSync(this.file) && existsSync(join(this.dir, "opencode.jsonc"))) {
      return { level: "warn", label: "opencode", detail: `${join(this.dir, "opencode.jsonc")} has comments; not edited`, fix: this.manual() };
    }
    const config = readJsonObject(this.file);
    const plugins = this.plugins(config);
    if (plugins.some((p) => typeof p === "string" && (p === OPENCODE_PACKAGE || p.startsWith(`${OPENCODE_PACKAGE}@`)))) {
      return { level: "ok", label: "opencode", detail: `already in ${this.file}` };
    }
    const next = { ...(existsSync(this.file) ? {} : { $schema: "https://opencode.ai/config.json" }), ...config, plugin: [...plugins, OPENCODE_PACKAGE] };
    const backup = writeJsonWithBackup(this.file, next);
    return { level: "ok", label: "opencode", detail: `${OPENCODE_PACKAGE} → ${this.file}${backup ? ` (backup: ${backup})` : ""}; OpenCode installs it on next start` };
  }

  async remove(): Promise<Check> {
    const config = readJsonObject(this.file);
    const plugins = this.plugins(config);
    const kept = plugins.filter((p) => !(typeof p === "string" && (p === OPENCODE_PACKAGE || p.startsWith(`${OPENCODE_PACKAGE}@`))));
    if (kept.length === plugins.length) return { level: "skip", label: "opencode", detail: `${OPENCODE_PACKAGE} not in ${this.file}` };
    const backup = writeJsonWithBackup(this.file, { ...config, plugin: kept });
    return { level: "ok", label: "opencode", detail: `removed ${OPENCODE_PACKAGE} from ${this.file}${backup ? ` (backup: ${backup})` : ""}` };
  }

  async status(): Promise<Check[]> {
    if (!(await this.detect())) return [{ level: "skip", label: "opencode", detail: `${this.dir} not found` }];
    const plugins = this.plugins(readJsonObject(this.file));
    return [
      plugins.some((p) => typeof p === "string" && p.startsWith(OPENCODE_PACKAGE))
        ? { level: "ok", label: "opencode plugin", detail: `${OPENCODE_PACKAGE} in ${this.file}` }
        : { level: "warn", label: "opencode plugin", detail: `not in ${this.file}`, fix: "agent-trace setup opencode" },
    ];
  }
}

// ---------------------------------------------------------------- cline

export class ClineInstaller implements AgentInstaller {
  readonly name = "cline" as const;

  constructor(private readonly ctx: SetupContext) {}

  private cline(args: readonly string[], opts: RunOptions = {}): Promise<RunResult> {
    return this.ctx.runner.run("cline", args, { timeoutMs: 120_000, ...opts });
  }

  async detect(): Promise<boolean> {
    return existsSync(join(this.ctx.home, ".cline")) || (await this.cline(["--version"], { timeoutMs: 15_000 })).code === 0;
  }

  async install(): Promise<Check> {
    const r = await this.cline(["plugin", "install", CLINE_PACKAGE]);
    if (r.code === 127) return { level: "fail", label: "cline", detail: "cline CLI not found on PATH", fix: `cline plugin install ${CLINE_PACKAGE}` };
    if (r.code !== 0 && !/already/i.test(r.stdout + r.stderr)) return { level: "fail", label: "cline", detail: `plugin install failed: ${failure(r)}`, fix: `cline plugin install ${CLINE_PACKAGE}` };
    return { level: "ok", label: "cline", detail: `${CLINE_PACKAGE} installed (new Cline runs pick it up)` };
  }

  async remove(): Promise<Check> {
    const r = await this.cline(["plugin", "uninstall", CLINE_PACKAGE]);
    if (r.code !== 0) return { level: "warn", label: "cline", detail: `nothing removed: ${failure(r)}`, fix: `cline plugin uninstall ${CLINE_PACKAGE}` };
    return { level: "ok", label: "cline", detail: `${CLINE_PACKAGE} removed` };
  }

  async status(): Promise<Check[]> {
    if (!(await this.detect())) return [{ level: "skip", label: "cline", detail: "Cline CLI not found" }];
    const list = await this.cline(["plugin", "list"], { timeoutMs: 30_000 });
    if (list.code !== 0) return [{ level: "warn", label: "cline plugin", detail: `\`cline plugin list\` failed: ${failure(list)}` }];
    return [
      list.stdout.includes(CLINE_PACKAGE)
        ? { level: "ok", label: "cline plugin", detail: `${CLINE_PACKAGE} installed` }
        : { level: "warn", label: "cline plugin", detail: `${CLINE_PACKAGE} not installed`, fix: "agent-trace setup cline" },
    ];
  }
}

// ---------------------------------------------------------------- sdk

export class SdkInstaller implements AgentInstaller {
  readonly name = "sdk" as const;

  constructor(private readonly ctx: SetupContext) {}

  async detect(): Promise<boolean> {
    try {
      detectProject(this.ctx.cwd);
      return true;
    } catch (err) {
      if (err instanceof ConnectError) return false;
      throw err;
    }
  }

  async install(): Promise<Check> {
    const code = await this.ctx.connect();
    return code === 0
      ? { level: "ok", label: "sdk", detail: `agent project in ${this.ctx.cwd} connected` }
      : { level: "fail", label: "sdk", detail: `connect exited with ${code}`, fix: "agent-trace connect (see the messages above)" };
  }

  async remove(): Promise<Check> {
    return { level: "skip", label: "sdk", detail: "the SDK is part of the project: remove the agent-trace import line and the package with your package manager" };
  }

  async status(): Promise<Check[]> {
    if (!(await this.detect())) return [{ level: "skip", label: "sdk", detail: "this folder is not a Node / Python agent project" }];
    const env = readOptional(join(this.ctx.cwd, ".env")) ?? "";
    const connected = /^\s*AGENT_TRACE_URL\s*=/m.test(env);
    return [
      connected
        ? { level: "ok", label: "sdk", detail: `.env in ${this.ctx.cwd} points at an agent-trace server` }
        : { level: "ok", label: "sdk", detail: `agent project in ${this.ctx.cwd}: traces stay local until AGENT_TRACE_URL is set` },
    ];
  }
}

export function installers(ctx: SetupContext): Record<AgentName, AgentInstaller> {
  return {
    claude: new ClaudeInstaller(ctx),
    cursor: new CursorInstaller(ctx),
    codex: new CommandHookInstaller(ctx, { name: "codex", file: codexConfigFile(ctx), events: CODEX_EVENTS, note: "open Codex and approve the agent-trace hooks once in /hooks" }),
    gemini: new GeminiInstaller(ctx),
    copilot: new CopilotInstaller(ctx),
    devin: new CommandHookInstaller(ctx, { name: "devin", file: devinConfigFile(ctx), events: DEVIN_EVENTS }),
    opencode: new OpenCodeInstaller(ctx),
    cline: new ClineInstaller(ctx),
    sdk: new SdkInstaller(ctx),
  };
}

// ---------------------------------------------------------------- commands

/** A comma list of agent names (`--only claude,codex`); undefined when the flag is absent. */
export function parseAgents(raw: string | undefined, flag = "--only"): AgentName[] | undefined {
  if (raw === undefined) return undefined;
  const names = raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (names.length === 0) throw new SetupError(`${flag} needs a list: ${AGENTS.join(",")}`);
  for (const n of names) if (!isAgentName(n)) throw new SetupError(`unknown agent ${n} (${AGENTS.join(", ")})`);
  return [...new Set(names)] as AgentName[];
}

const MARK: Record<StatusLevel, string> = { ok: "✓", warn: "!", fail: "✗", skip: "-" };

export function formatCheck(c: Check): string {
  return `${MARK[c.level]} ${c.label.padEnd(16)} ${c.detail}${c.fix ? `\n  → ${c.fix}` : ""}`;
}

export interface SetupOptions {
  /** Only these agents; undefined: every detected one. */
  agents: AgentName[] | undefined;
  /** Never these, even when detected or named. */
  skip?: AgentName[] | undefined;
  remove: boolean;
  /** Update instead of install; without named agents only the ones already set up. */
  update?: boolean;
}

/** An agent counts as set up when its first status check is ok, or failed (installed but broken). */
async function isSetUp(installer: AgentInstaller): Promise<boolean> {
  const first = (await installer.status())[0];
  return first?.level === "ok" || first?.level === "fail";
}

/**
 * Installs (or removes) the named agents, or every detected one, then prints
 * one line per agent. An agent that fails does not stop the others; the result
 * is false when any failed.
 */
export async function setup(ctx: SetupContext, opts: SetupOptions): Promise<boolean> {
  const all = installers(ctx);
  const skip = new Set(opts.skip ?? []);
  let chosen = opts.agents?.filter((a) => !skip.has(a));
  if (chosen === undefined && opts.update) {
    chosen = [];
    // sdk is a per-project connect, not a plugin: it has nothing to update and must never
    // rewrite the .env / package.json of whatever folder `rota update` happens to run in.
    for (const name of AGENTS) if (name !== "sdk" && !skip.has(name) && (await isSetUp(all[name]))) chosen.push(name);
    if (chosen.length === 0) {
      ctx.log("no agent is set up yet: run rota setup first");
      return false;
    }
    ctx.log(`agents set up: ${chosen.join(", ")}`);
  }
  if (chosen === undefined) {
    chosen = [];
    for (const name of AGENTS) if (!skip.has(name) && (await all[name].detect())) chosen.push(name);
    if (chosen.length === 0) {
      ctx.log("no agent found on this machine, and this folder is not an agent project");
      ctx.log(`name them explicitly: agent-trace setup ${AGENTS.join(" | ")}`);
      return false;
    }
    ctx.log(`agents found: ${chosen.join(", ")}`);
  }
  const results: Check[] = [];
  for (const name of chosen) {
    ctx.log(`${opts.remove ? "removing" : opts.update ? "updating" : "setting up"} ${name}…`);
    const installer = all[name];
    let check: Check;
    try {
      if (opts.remove) check = await installer.remove();
      else if (opts.update) check = installer.update ? await installer.update() : await installer.install();
      else check = await installer.install();
    } catch (err) {
      if (!(err instanceof SetupError) && !(err instanceof HookConfigError)) throw err;
      check = { level: "fail", label: name, detail: err.message, fix: "agent-trace doctor" };
    }
    results.push(check);
  }
  ctx.log("");
  for (const c of results) ctx.log(formatCheck(c));
  if (!opts.remove && results.some((c) => c.level === "ok")) ctx.log(`\ntraces: ${targetSummary(ctx)}`);
  return !results.some((c) => c.level === "fail");
}

interface Target {
  url: string | undefined;
  publicKey: string | undefined;
  secretKey: string | undefined;
}

/** Same precedence as the hook: environment first, then rotaengine.env. */
function target(ctx: SetupContext): Target {
  const pick = (name: string, fromFile: string | undefined) => ctx.env[name]?.trim() || fromFile;
  return {
    url: pick("AGENT_TRACE_URL", ctx.config?.url),
    publicKey: pick("AGENT_TRACE_PUBLIC_KEY", ctx.config?.publicKey),
    secretKey: pick("AGENT_TRACE_SECRET_KEY", ctx.config?.secretKey),
  };
}

function targetSummary(ctx: SetupContext): string {
  const t = target(ctx);
  return t.url ? `sent to ${t.url}` : `written locally under ${ctx.env["AGENT_TRACE_FILE_DIR"]?.trim() || ctx.traceHome} (set AGENT_TRACE_URL + keys, or rotaengine.env, to send them to RotaEngine)`;
}

async function targetCheck(ctx: SetupContext): Promise<Check> {
  const t = target(ctx);
  if (!t.url) return { level: "ok", label: "target", detail: targetSummary(ctx) };
  if (!t.publicKey || !t.secretKey) {
    return { level: "warn", label: "target", detail: `${t.url} set without both AGENT_TRACE_PUBLIC_KEY and AGENT_TRACE_SECRET_KEY`, fix: "add the key pair to the environment or rotaengine.env" };
  }
  try {
    const p = await pingTarget({ url: t.url, auth: { kind: "basic", publicKey: t.publicKey, secretKey: t.secretKey } }, ctx.fetch);
    return { level: "ok", label: "target", detail: `${t.url} accepted key ${t.publicKey}${p.org ? ` (org ${p.org})` : ""}` };
  } catch (err) {
    return { level: "fail", label: "target", detail: err instanceof Error ? err.message : String(err) };
  }
}

/** Config, target and every agent's install state. Prints no secret: keys are shown by their public half only. */
export async function doctor(ctx: SetupContext): Promise<Check[]> {
  const checks: Check[] = [ctx.config ? { level: "ok", label: "config", detail: ctx.config.path } : { level: "ok", label: "config", detail: "no rotaengine.env (not needed for local traces)" }];
  checks.push(await targetCheck(ctx));
  const all = installers(ctx);
  for (const name of AGENTS) checks.push(...(await all[name].status()));
  return checks;
}
