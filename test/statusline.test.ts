import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";

import { legacyMatcher } from "../src/hookconfig.js";
import { readHealth, recordHealth } from "../src/core/health.js";
import { ClaudeInstaller, CopilotInstaller, type RunResult, type Runner, type SetupContext } from "../src/setup.js";
import { isOurStatusLine, StatusLineInstaller, stableStatusLinePath } from "../src/statusline-install.js";
import { readStatusLineState } from "../src/statuslinestate.js";
import { isolatedEnv } from "./fixtures.js";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function scratch(): string {
  const r = mkdtempSync(join(tmpdir(), "atf-statusline-"));
  roots.push(r);
  return r;
}

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "..", "src", "statusline.js");
const HOOK = join(HERE, "..", "src", "hook.js");
const SECRET = "sk-at-statuslinesecret-0123456789abcdef";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const GREY = "\x1b[90m";

interface Machine {
  root: string;
  traceHome: string;
  project: string;
}

function machine(): Machine {
  const root = scratch();
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  return { root, traceHome: join(root, ".agent-trace"), project };
}

function runStatusLine(m: Machine, agent: string, stdin: string, extraEnv: Record<string, string> = {}) {
  const env = { ...isolatedEnv(m.root), AGENT_TRACE_HOME: m.traceHome, ...extraEnv };
  return spawnSync(process.execPath, [SCRIPT, agent], { env, input: stdin, encoding: "utf8", timeout: 10_000, cwd: m.project });
}

const session = (m: Machine) => JSON.stringify({ cwd: m.project, workspace: { current_dir: m.project } });

function remoteProject(m: Machine): void {
  writeFileSync(
    join(m.project, "rotaengine.env"),
    `AGENT_TRACE_URL=https://trace.example.com:8443/api/public\nAGENT_TRACE_PUBLIC_KEY=pk-at-statusline\nAGENT_TRACE_SECRET_KEY=${SECRET}\n`,
  );
}

function saveState(m: Machine, state: unknown): void {
  mkdirSync(m.traceHome, { recursive: true });
  writeFileSync(join(m.traceHome, "statusline.json"), JSON.stringify(state));
}

describe("status line badge", () => {
  it("is green with 'yerel' for local traces", () => {
    const m = machine();
    const r = runStatusLine(m, "claude", session(m));
    assert.equal(r.status, 0);
    assert.equal(r.stdout, `${GREEN}● Rota Trace aktif · yerel\x1b[0m\n`);
  });

  it("shows only the remote host, never a key", () => {
    const m = machine();
    remoteProject(m);
    const r = runStatusLine(m, "claude", session(m));
    assert.equal(r.status, 0);
    assert.match(r.stdout, /^\x1b\[32m● Rota Trace aktif · trace\.example\.com:8443\x1b\[0m\n$/);
    assert.ok(!r.stdout.includes(SECRET) && !r.stdout.includes("pk-at-statusline") && !r.stdout.includes("/api"), "no key and no path");
  });

  it("is yellow while remote turns wait in the outbox", () => {
    const m = machine();
    remoteProject(m);
    mkdirSync(join(m.traceHome, "outbox"), { recursive: true });
    writeFileSync(join(m.traceHome, "outbox", "0000000000001-a.json"), "{}");
    writeFileSync(join(m.traceHome, "outbox", "0000000000002-b.json"), "{}");
    const r = runStatusLine(m, "claude", session(m));
    assert.equal(r.stdout, `${YELLOW}● Rota Trace · 2 bekliyor\x1b[0m\n`);
  });

  it("is yellow when this agent's last hook failed, and green again after a success", () => {
    const m = machine();
    recordHealth(m.traceHome, "claude-code", { ok: false, error: `boom ${SECRET}` });
    assert.equal(runStatusLine(m, "claude", session(m)).stdout, `${YELLOW}● Rota Trace hata · hook.log\x1b[0m\n`);
    assert.ok(!readFileSync(join(m.traceHome, "status", "claude-code.json"), "utf8").includes(SECRET), "the stored error is masked");
    assert.match(runStatusLine(m, "copilot", session(m)).stdout, /aktif/, "another agent's failure is not shown");
    recordHealth(m.traceHome, "claude-code", { ok: true });
    assert.match(runStatusLine(m, "claude", session(m)).stdout, /^\x1b\[32m/);
  });

  it("is grey when tracing is disabled", () => {
    const m = machine();
    const r = runStatusLine(m, "claude", session(m), { AGENT_TRACE_DISABLED: "1" });
    assert.equal(r.stdout, `${GREY}○ Rota Trace kapalı\x1b[0m\n`);
  });

  it("runs the user's own status line with the same stdin and appends the badge to its last line", () => {
    const m = machine();
    saveState(m, { claude: { previous: { type: "command", command: `"${process.execPath}" -e "process.stdin.pipe(process.stdout)"` } } });
    const input = session(m);
    const r = runStatusLine(m, "claude", input);
    assert.equal(r.status, 0);
    assert.equal(r.stdout, `${input}  ${GREEN}● Rota Trace aktif · yerel\x1b[0m\n`);
  });

  it("prints only the badge when the user's status line fails, and never runs itself", () => {
    const m = machine();
    saveState(m, { claude: { previous: { type: "command", command: "exit 3" } } });
    const failing = runStatusLine(m, "claude", session(m));
    assert.equal(failing.status, 0);
    assert.equal(failing.stdout, `${GREEN}● Rota Trace aktif · yerel\x1b[0m\n`);
    saveState(m, { claude: { previous: { type: "command", command: `node "${m.traceHome}/bin/statusline.mjs" claude` } } });
    assert.equal(runStatusLine(m, "claude", session(m)).stdout, `${GREEN}● Rota Trace aktif · yerel\x1b[0m\n`);
  });

  it("exits 0 with no stdin, malformed stdin and a broken state file", () => {
    const m = machine();
    mkdirSync(m.traceHome, { recursive: true });
    writeFileSync(join(m.traceHome, "statusline.json"), "{not json");
    writeFileSync(join(m.traceHome, "config.json"), "{not json");
    for (const input of ["", "not json", "[]"]) {
      const r = runStatusLine(m, "claude", input);
      assert.equal(r.status, 0, JSON.stringify(input));
      assert.match(r.stdout, /Rota Trace/);
    }
  });

  it("answers fast enough for a status line (p95 under 150 ms of script time, plus node start-up)", () => {
    const m = machine();
    const base: number[] = [];
    const ours: number[] = [];
    for (let i = 0; i < 12; i++) {
      let t = performance.now();
      spawnSync(process.execPath, ["-e", ""], { encoding: "utf8" });
      base.push(performance.now() - t);
      t = performance.now();
      runStatusLine(m, "claude", session(m));
      ours.push(performance.now() - t);
    }
    const p95 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length * 0.95) - 1]!;
    assert.ok(p95(ours) - p95(base) < 150, `p95 ${p95(ours).toFixed(0)} ms vs node ${p95(base).toFixed(0)} ms`);
  });
});

// ---------------------------------------------------------------- installer (scratch HOME)

const ok = (): RunResult => ({ code: 0, stdout: "", stderr: "" });
const okRunner: Runner = { run: async () => ok() };

function context(overrides: Partial<SetupContext> = {}): SetupContext {
  const home = scratch();
  const pkg = join(home, "pkg", "hooks");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "hook.mjs"), "// hook\n");
  writeFileSync(join(pkg, "statusline.mjs"), "// status line\n");
  return {
    home,
    cwd: home,
    platform: "linux",
    env: {},
    claudeDir: join(home, ".claude"),
    traceHome: join(home, ".agent-trace"),
    config: undefined,
    runner: okRunner,
    fetch: (async () => {
      throw new Error("no network in tests");
    }) as typeof fetch,
    log: () => undefined,
    confirm: async () => false,
    bundle: { hookScript: join(pkg, "hook.mjs"), statuslineScript: join(pkg, "statusline.mjs"), cursorPlugin: join(home, "pkg", "cursor"), geminiExtension: join(home, "pkg", "gemini") },
    legacyHooks: legacyMatcher("C:/opt/agent-trace/dist/src/hook.js"),
    connect: async () => 0,
    ...overrides,
  };
}

const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const backups = (path: string) => readdirSync(dirname(path)).filter((f) => f.startsWith("settings.json.bak-agent-trace-"));

describe("status line installer", () => {
  it("claude: installs into a fresh settings file, is idempotent, and removes the key", () => {
    const ctx = context();
    const settings = join(ctx.claudeDir, "settings.json");
    const line = new StatusLineInstaller(ctx, { agent: "claude", settingsPath: settings });
    assert.equal(line.status().level, "warn");
    assert.equal(line.install().level, "ok");
    assert.deepEqual(readJson(settings).statusLine, { type: "command", command: `node "${stableStatusLinePath(ctx)}" claude`, padding: 0 });
    assert.equal(readFileSync(stableStatusLinePath(ctx), "utf8"), "// status line\n");
    assert.equal(line.status().level, "ok");
    assert.match(line.install().detail, /already installed/);
    assert.equal(backups(settings).length, 0, "a fresh file needs no backup, a no-op writes nothing");
    assert.equal(line.remove().level, "ok");
    assert.equal("statusLine" in readJson(settings), false);
    assert.equal(line.remove().level, "skip");
  });

  it("claude: wraps the user's status line, keeps the other settings, and restores it exactly", () => {
    const ctx = context();
    const settings = join(ctx.claudeDir, "settings.json");
    const own = { type: "command", command: "bash ~/.claude/my-line.sh", padding: 2, refreshInterval: 5 };
    mkdirSync(ctx.claudeDir, { recursive: true });
    writeFileSync(settings, JSON.stringify({ theme: "dark", statusLine: own }));
    const line = new StatusLineInstaller(ctx, { agent: "claude", settingsPath: settings });
    assert.match(line.install().detail, /your own status line is kept/);
    const after = readJson(settings);
    assert.equal(after.theme, "dark");
    assert.ok(isOurStatusLine(after.statusLine));
    assert.equal(after.statusLine.refreshInterval, 5, "the user's refresh interval is kept");
    assert.deepEqual(readStatusLineState(ctx.traceHome).claude?.previous, own);
    assert.equal(backups(settings).length, 1);
    assert.match(line.status().detail, /with your own status line/);
    line.install();
    assert.deepEqual(readStatusLineState(ctx.traceHome).claude?.previous, own, "a reinstall never saves our own line as the user's");
    assert.match(line.remove().detail, /restored/);
    assert.deepEqual(readJson(settings), { theme: "dark", statusLine: own });
    assert.equal(readStatusLineState(ctx.traceHome).claude, undefined);
  });

  it("copilot: turns footer.showCustom on, and off again only when it did so", () => {
    const ctx = context();
    const settings = join(ctx.home, ".copilot", "settings.json");
    mkdirSync(dirname(settings), { recursive: true });
    writeFileSync(settings, JSON.stringify({ footer: { showModel: true } }));
    const line = new StatusLineInstaller(ctx, { agent: "copilot", settingsPath: settings });
    line.install();
    assert.deepEqual(readJson(settings).footer, { showModel: true, showCustom: true });
    assert.equal(line.status().level, "ok");
    line.remove();
    assert.deepEqual(readJson(settings), { footer: { showModel: true } });

    writeFileSync(settings, JSON.stringify({ footer: { showCustom: true } }));
    line.install();
    line.remove();
    assert.deepEqual(readJson(settings), { footer: { showCustom: true } }, "the user's own showCustom stays");
  });

  it("refuses a settings file that is not JSON", () => {
    const ctx = context();
    const settings = join(ctx.claudeDir, "settings.json");
    mkdirSync(ctx.claudeDir, { recursive: true });
    writeFileSync(settings, "{ broken");
    assert.throws(() => new StatusLineInstaller(ctx, { agent: "claude", settingsPath: settings }).install(), /not valid JSON/);
    assert.equal(readFileSync(settings, "utf8"), "{ broken");
  });

  it("is part of `setup claude` / `setup copilot`, skipped with --no-statusline, and removed with them", async () => {
    const ctx = context();
    const claude = new ClaudeInstaller(ctx);
    const check = await claude.install();
    assert.equal(check.level, "ok");
    assert.match(check.detail, /status line: badge/);
    assert.ok(isOurStatusLine(readJson(join(ctx.claudeDir, "settings.json")).statusLine));
    assert.match((await claude.remove()).detail, /status line removed/);

    const skipped = context({ statusLine: false });
    await new ClaudeInstaller(skipped).install();
    assert.equal(existsSync(join(skipped.claudeDir, "settings.json")), false);

    const copilot = new CopilotInstaller(ctx);
    mkdirSync(join(ctx.home, ".copilot"), { recursive: true });
    assert.match((await copilot.install()).detail, /status line: badge/);
    const statuses = await copilot.status();
    assert.deepEqual(statuses.map((c) => [c.label, c.level]), [["copilot hooks", "ok"], ["copilot status", "ok"]]);
    await copilot.remove();
    assert.equal("statusLine" in readJson(join(ctx.home, ".copilot", "settings.json")), false);
  });

  it("turns the agent's check into a warning when the status line cannot be written", async () => {
    const ctx = context();
    mkdirSync(ctx.claudeDir, { recursive: true });
    writeFileSync(join(ctx.claudeDir, "settings.json"), "{ broken");
    const check = await new ClaudeInstaller(ctx).install();
    assert.equal(check.level, "warn");
    assert.match(check.detail, /installed .*status line not installed/);
  });
});

// ---------------------------------------------------------------- hook health + Gemini greeting

function runHook(home: string, args: string[], payload: Record<string, unknown>, extraEnv: Record<string, string> = {}) {
  const env = { ...isolatedEnv(home), AGENT_TRACE_HOME: home, AGENT_TRACE_FILE_DIR: join(home, "traces"), AGENT_TRACE_MODE: "stop", ...extraEnv };
  return spawnSync(process.execPath, [HOOK, ...args], { env, input: JSON.stringify(payload), encoding: "utf8", timeout: 10_000 });
}

describe("hook health and Gemini's session-start message", () => {
  it("records the outcome of each traced hook per agent", () => {
    const home = scratch();
    assert.equal(runHook(home, ["codex"], { hook_event_name: "UserPromptSubmit", session_id: "s1", prompt: "hi", cwd: home }).status, 0);
    const health = readHealth(home, "codex");
    assert.equal(health?.ok, true);
    assert.equal(readHealth(home, "gemini"), undefined);
  });

  it("greets Gemini with the plain-text badge at SessionStart only, and not when disabled", () => {
    const home = scratch();
    const start = runHook(home, ["gemini"], { hook_event_name: "SessionStart", session_id: "g1", cwd: home });
    assert.equal(start.status, 0);
    assert.deepEqual(JSON.parse(start.stdout), { systemMessage: "● Rota Trace aktif · yerel" });
    assert.equal(runHook(home, ["gemini"], { hook_event_name: "BeforeTool", session_id: "g1" }).stdout, "{}");
    assert.equal(runHook(home, ["gemini"], { hook_event_name: "SessionStart", session_id: "g2" }, { AGENT_TRACE_DISABLED: "1" }).stdout, "{}");
  });
});
