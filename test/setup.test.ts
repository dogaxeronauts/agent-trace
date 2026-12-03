import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { CODEX_EVENTS, COPILOT_EVENTS, DEVIN_EVENTS } from "../src/agents/catalog.js";
import { legacyMatcher } from "../src/hookconfig.js";
import { applyPluginOptions } from "../src/pluginoptions.js";
import type { RotaConfig } from "../src/rotaconfig.js";
import {
  ClaudeInstaller,
  ClineInstaller,
  codexConfigFile,
  CopilotInstaller,
  CursorInstaller,
  devinConfigFile,
  doctor,
  formatCheck,
  GeminiInstaller,
  installers,
  OpenCodeInstaller,
  ourHookMatcher,
  parseAgents,
  setup,
  SetupError,
  stableHookPath,
  type RunResult,
  type Runner,
  type SetupContext,
} from "../src/setup.js";
import { checkArgs, chosenAgents } from "../src/setupcli.js";

const root = mkdtempSync(join(tmpdir(), "atf-setup-"));
after(() => rmSync(root, { recursive: true, force: true }));

const SECRET = "sk-at-setupsecret-0123456789abcdef";
const LEGACY_SCRIPT = "C:/opt/agent-trace/dist/src/hook.js";
const HOOK_CODE = "// bundled hook\n";
let n = 0;

function scratch(): string {
  const dir = join(root, `case${n++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function config(overrides: Partial<RotaConfig> = {}): RotaConfig {
  return {
    path: "/scratch/rotaengine.env",
    url: "https://rota.example/agenttrace",
    mode: undefined,
    publicKey: "pk-at-public",
    secretKey: SECRET,
    agent: undefined,
    ...overrides,
  };
}

interface Call {
  cmd: string;
  args: readonly string[];
  inherit: boolean;
}

/** Answers commands from a script keyed by `cmd args…`; anything unscripted is "not found". */
function fakeRunner(script: Record<string, RunResult | RunResult[]>): Runner & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async run(cmd, args, opts = {}) {
      calls.push({ cmd, args, inherit: opts.inherit === true });
      const answer = script[[cmd, ...args].join(" ")];
      if (Array.isArray(answer)) return answer.shift() ?? { code: 1, stdout: "", stderr: "exhausted" };
      return answer ?? { code: 127, stdout: "", stderr: "not found" };
    },
  };
}

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });
const failed = (stderr: string): RunResult => ({ code: 1, stdout: "", stderr });
const noFetch = (async () => {
  throw new TypeError("fetch failed");
}) as unknown as typeof fetch;
const jsonResponse = (value: unknown): Response => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });

/** A package install as setup sees it: the bundled hook, the Cursor plugin and the Gemini extension. */
function bundle(dir: string): SetupContext["bundle"] {
  const hookScript = join(dir, "hooks", "hook.mjs");
  mkdirSync(join(dir, "hooks"), { recursive: true });
  writeFileSync(hookScript, HOOK_CODE);
  const cursorPlugin = join(dir, "plugins", "cursor");
  mkdirSync(join(cursorPlugin, ".cursor-plugin"), { recursive: true });
  mkdirSync(join(cursorPlugin, "dist"), { recursive: true });
  mkdirSync(join(cursorPlugin, "hooks"), { recursive: true });
  writeFileSync(join(cursorPlugin, ".cursor-plugin", "plugin.json"), JSON.stringify({ name: "agent-trace", version: "0.1.2" }));
  writeFileSync(join(cursorPlugin, "dist", "hook.mjs"), HOOK_CODE);
  writeFileSync(join(cursorPlugin, "hooks", "hooks.json"), "{}");
  const geminiExtension = join(dir, "plugins", "gemini");
  mkdirSync(geminiExtension, { recursive: true });
  writeFileSync(join(geminiExtension, "gemini-extension.json"), JSON.stringify({ name: "agent-trace", version: "0.1.2" }));
  const statuslineScript = join(dir, "hooks", "statusline.mjs");
  writeFileSync(statuslineScript, "// bundled status line\n");
  return { hookScript, statuslineScript, cursorPlugin, geminiExtension };
}

function context(overrides: Partial<SetupContext> = {}): SetupContext & { lines: string[] } {
  const home = scratch();
  const lines: string[] = [];
  return {
    home,
    cwd: home,
    platform: "linux",
    env: {},
    claudeDir: join(home, ".claude"),
    traceHome: join(home, ".agent-trace"),
    config: undefined,
    runner: fakeRunner({}),
    fetch: noFetch,
    log: (line) => lines.push(line),
    confirm: async () => false,
    bundle: bundle(join(home, "pkg")),
    legacyHooks: legacyMatcher(LEGACY_SCRIPT),
    connect: async () => 0,
    ...overrides,
    lines,
  };
}

function legacySettings(path: string, command = `node "${LEGACY_SCRIPT}" claude-code`): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({
      theme: "dark",
      hooks: {
        Stop: [{ matcher: "", hooks: [{ type: "command", command }] }],
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo mine" }] }],
      },
    }),
  );
}

const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const backups = (dir: string, name: string) => readdirSync(dir).filter((f) => f.startsWith(`${name}.bak-agent-trace-`));

describe("arguments", () => {
  it("parses agent lists, rejecting unknown names", () => {
    assert.equal(parseAgents(undefined), undefined);
    assert.deepEqual(parseAgents("Claude, codex,claude"), ["claude", "codex"]);
    assert.throws(() => parseAgents("claude,vim"), SetupError);
    assert.throws(() => parseAgents(" , "), SetupError);
  });

  it("takes positional agent names and merges them with --only / --agents", () => {
    const args = ["cursor", "--only", "codex", "--agents", "gemini,cursor", "--yes"];
    const named = checkArgs("setup", args);
    assert.deepEqual(named, ["cursor"]);
    assert.deepEqual(chosenAgents(args, named), ["cursor", "codex", "gemini"]);
    assert.equal(chosenAgents(["--yes"], []), undefined);
    assert.throws(() => checkArgs("setup", ["vim"]), /unknown argument vim/);
    assert.throws(() => checkArgs("doctor", ["cursor"]), SetupError);
    assert.throws(() => checkArgs("setup", ["--registry", "x"]), SetupError);
  });
});

describe("Claude Code plugin settings", () => {
  it("fill AGENT_TRACE_* only where unset, ignoring empty options", () => {
    const env: NodeJS.ProcessEnv = {
      CLAUDE_PLUGIN_OPTION_URL: "https://rota.example/agenttrace",
      CLAUDE_PLUGIN_OPTION_PUBLIC_KEY: "pk-at-plugin",
      CLAUDE_PLUGIN_OPTION_SECRET_KEY: "  ",
      AGENT_TRACE_PUBLIC_KEY: "pk-at-env",
    };
    applyPluginOptions(env);
    assert.equal(env["AGENT_TRACE_URL"], "https://rota.example/agenttrace");
    assert.equal(env["AGENT_TRACE_PUBLIC_KEY"], "pk-at-env", "the environment wins");
    assert.equal(env["AGENT_TRACE_SECRET_KEY"], undefined);
  });
});

describe("Claude Code installer", () => {
  it("adds the public marketplace, then installs with the terminal attached", async () => {
    const runner = fakeRunner({
      "claude plugin marketplace add dogaxeronauts/agent-trace": ok(),
      "claude plugin install agent-trace@rotaengine --scope user": ok(),
    });
    const check = await new ClaudeInstaller(context({ runner })).install();
    assert.equal(check.level, "ok");
    assert.deepEqual(
      runner.calls.map((c) => [c.args.join(" "), c.inherit]),
      [
        ["plugin marketplace add dogaxeronauts/agent-trace", false],
        ["plugin install agent-trace@rotaengine --scope user", true],
      ],
    );
  });

  it("tolerates an existing marketplace and honours AGENT_TRACE_MARKETPLACE", async () => {
    const runner = fakeRunner({
      "claude plugin marketplace add ./my-fork": failed("Marketplace 'rotaengine' is already installed"),
      "claude plugin install agent-trace@rotaengine --scope user": ok(),
    });
    assert.equal((await new ClaudeInstaller(context({ runner, env: { AGENT_TRACE_MARKETPLACE: "./my-fork" } })).install()).level, "ok");
  });

  it("reports the failing step with its fix", async () => {
    const add = await new ClaudeInstaller(context({ runner: fakeRunner({ "claude plugin marketplace add dogaxeronauts/agent-trace": failed("network down") }) })).install();
    assert.equal(add.level, "fail");
    assert.match(add.detail, /network down/);
    assert.match(add.fix ?? "", /claude plugin marketplace add dogaxeronauts\/agent-trace/);
    const install = await new ClaudeInstaller(
      context({ runner: fakeRunner({ "claude plugin marketplace add dogaxeronauts/agent-trace": ok(), "claude plugin install agent-trace@rotaengine --scope user": failed("") }) }),
    ).install();
    assert.equal(install.level, "fail");
    assert.match(install.fix ?? "", /claude plugin install agent-trace@rotaengine/);
  });

  it("update refreshes the marketplace, then updates the plugin and reports the new version", async () => {
    const runner = fakeRunner({
      "claude plugin marketplace update rotaengine": ok("✔ Successfully updated marketplace: rotaengine"),
      "claude plugin update agent-trace@rotaengine --scope user": ok('✔ Plugin "agent-trace" updated from 0.1.2 to 0.1.3 (0.1.3). Restart to apply.'),
    });
    const check = await new ClaudeInstaller(context({ runner })).update();
    assert.equal(check.level, "ok");
    assert.match(check.detail, /updated to 0\.1\.3; restart/);
    assert.deepEqual(runner.calls.map((c) => c.args.join(" ")), ["plugin marketplace update rotaengine", "plugin update agent-trace@rotaengine --scope user"]);
  });

  it("update says when the plugin is already current, and installs it when missing", async () => {
    const current = await new ClaudeInstaller(
      context({
        runner: fakeRunner({
          "claude plugin marketplace update rotaengine": ok(),
          "claude plugin update agent-trace@rotaengine --scope user": ok("✔ agent-trace is already at the latest version (0.1.3)."),
        }),
      }),
    ).update();
    assert.equal(current.level, "ok");
    assert.match(current.detail, /already up to date \(0\.1\.3\)/);

    const runner = fakeRunner({
      "claude plugin marketplace update rotaengine": failed("Marketplace 'rotaengine' not found"),
      "claude plugin marketplace add dogaxeronauts/agent-trace": ok(),
      "claude plugin install agent-trace@rotaengine --scope user": ok(),
    });
    const installed = await new ClaudeInstaller(context({ runner, statusLine: false })).update();
    assert.equal(installed.level, "ok");
    assert.ok(runner.calls.some((c) => c.args.join(" ") === "plugin install agent-trace@rotaengine --scope user"));
  });

  it("update reports a failing step with its fix", async () => {
    const check = await new ClaudeInstaller(
      context({
        runner: fakeRunner({
          "claude plugin marketplace update rotaengine": ok(),
          "claude plugin update agent-trace@rotaengine --scope user": failed("network down"),
        }),
      }),
    ).update();
    assert.equal(check.level, "fail");
    assert.match(check.detail, /network down/);
    assert.match(check.fix ?? "", /claude plugin update agent-trace@rotaengine/);
  });

  it("removes legacy hooks only after a yes, keeping a backup and the user's own hooks", async () => {
    const script = { "claude plugin marketplace add dogaxeronauts/agent-trace": ok(), "claude plugin install agent-trace@rotaengine --scope user": ok() };
    // The status line writes settings.json too; it has its own tests, so it is left out here.
    const ctx = context({ runner: fakeRunner(script), statusLine: false });
    const settings = join(ctx.claudeDir, "settings.json");
    legacySettings(settings, 'node "D:/other/node_modules/@dogaxeronauts/agent-trace/dist/src/hook.js" claude-code');

    await new ClaudeInstaller(ctx).install();
    assert.match(readFileSync(settings, "utf8"), /agent-trace/, "a no keeps the hooks");

    await new ClaudeInstaller({ ...ctx, runner: fakeRunner(script), confirm: async () => true }).install();
    const after = readJson(settings);
    assert.equal(after.theme, "dark");
    assert.equal(after.hooks.Stop, undefined);
    assert.equal(after.hooks.PreToolUse[0].hooks[0].command, "echo mine");
    assert.equal(backups(ctx.claudeDir, "settings.json").length, 1);
  });

  it("uninstalls the plugin and the marketplace", async () => {
    const runner = fakeRunner({ "claude plugin uninstall agent-trace@rotaengine --scope user": ok(), "claude plugin marketplace remove rotaengine": ok() });
    assert.equal((await new ClaudeInstaller(context({ runner })).remove()).level, "ok");
    assert.equal((await new ClaudeInstaller(context()).remove()).level, "warn");
  });
});

describe("Cursor installer", () => {
  it("copies the bundled plugin and replaces it on reinstall", async () => {
    const ctx = context();
    const cursor = new CursorInstaller(ctx);
    assert.equal((await cursor.install()).level, "ok");
    assert.equal(readFileSync(join(cursor.dest, "dist", "hook.mjs"), "utf8"), HOOK_CODE);
    writeFileSync(join(cursor.dest, "stale.txt"), "old");
    await cursor.install();
    assert.equal(existsSync(join(cursor.dest, "stale.txt")), false);
    assert.deepEqual(readdirSync(join(cursor.dest, "..")), ["agent-trace"], "no temp folders left behind");
    assert.equal((await cursor.remove()).level, "ok");
    assert.equal(existsSync(cursor.dest), false);
  });

  it("fails cleanly when the bundle is incomplete", async () => {
    const ctx = context();
    rmSync(join(ctx.bundle.cursorPlugin, "dist"), { recursive: true });
    assert.equal((await new CursorInstaller(ctx).install()).level, "fail");
  });
});

describe("Codex / Devin hook installer", () => {
  it("merges our hooks next to the user's, writes nothing on a repeat run, and removes only ours", async () => {
    const ctx = context();
    const codex = installers(ctx).codex;
    const file = codexConfigFile(ctx);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }] }, other: 1 }));

    const first = await codex.install();
    assert.equal(first.level, "ok");
    assert.match(first.detail, /\/hooks/, "the one-time trust step is printed");
    const cfg = readJson(file);
    assert.equal(cfg.other, 1);
    assert.equal(Object.keys(cfg.hooks).length, CODEX_EVENTS.length);
    assert.equal(cfg.hooks.Stop[0].hooks[0].command, "echo mine");
    assert.equal(cfg.hooks.Stop[1].hooks[0].command, `node "${stableHookPath(ctx)}" codex`);
    assert.equal(cfg.hooks.Stop[1].hooks[0].timeout, 60);
    assert.equal(readFileSync(stableHookPath(ctx), "utf8"), HOOK_CODE);
    assert.equal(backups(join(file, ".."), "hooks.json").length, 1);

    const again = await codex.install();
    assert.match(again.detail, /already installed/);
    assert.equal(backups(join(file, ".."), "hooks.json").length, 1, "a repeat run keeps the file and makes no backup");

    assert.equal((await codex.remove()).level, "ok");
    const left = readJson(file);
    assert.deepEqual(left.hooks, { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }] });
    assert.equal((await codex.remove()).level, "skip");
  });

  it("honours CODEX_HOME and finds Devin's config per platform", () => {
    const ctx = context({ env: { CODEX_HOME: "/x/codex", XDG_CONFIG_HOME: "/x/cfg", APPDATA: "C:/Users/u/AppData/Roaming" } });
    assert.equal(codexConfigFile(ctx), join("/x/codex", "hooks.json"));
    assert.equal(devinConfigFile(ctx), join("/x/cfg", "devin", "config.json"));
    assert.equal(devinConfigFile({ ...ctx, platform: "win32" }), join("C:/Users/u/AppData/Roaming", "devin", "config.json"));
  });

  it("installs Devin's events into a fresh config", async () => {
    const ctx = context();
    const devin = installers(ctx).devin;
    await devin.install();
    const cfg = readJson(devinConfigFile(ctx));
    assert.deepEqual(Object.keys(cfg.hooks), DEVIN_EVENTS.map((e) => e.event));
    assert.match(cfg.hooks.SessionStart[0].hooks[0].command, / devin$/);
  });

  it("recognises our hooks from any AGENT_TRACE_HOME, not the user's", () => {
    const matches = ourHookMatcher(context());
    assert.ok(matches('node "D:/elsewhere/.agent-trace/bin/hook.mjs" codex'));
    assert.ok(matches('node "C:\\Users\\u\\.agent-trace\\bin\\hook.mjs" devin'));
    assert.ok(!matches("node my-hook.mjs"));
  });

  it("refuses to touch a config that is not JSON", async () => {
    const ctx = context();
    const file = codexConfigFile(ctx);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "{ not json");
    const ok = await setup(ctx, { agents: ["codex"], remove: false });
    assert.equal(ok, false);
    assert.equal(readFileSync(file, "utf8"), "{ not json");
    assert.match(ctx.lines.join("\n"), /✗ codex .*not valid JSON/);
  });
});

describe("Copilot installer", () => {
  it("writes its own hook file with the event in each command, and deletes it on remove", async () => {
    const ctx = context();
    const copilot = new CopilotInstaller(ctx);
    await copilot.install();
    const cfg = readJson(copilot.file);
    assert.equal(cfg.version, 1);
    assert.deepEqual(Object.keys(cfg.hooks), COPILOT_EVENTS.map((e) => e.event));
    assert.equal(cfg.hooks.agentStop[0].bash, `node "${stableHookPath(ctx)}" copilot agentStop`);
    assert.equal(cfg.hooks.agentStop[0].powershell, cfg.hooks.agentStop[0].bash);
    assert.match((await copilot.install()).detail, /already installed/);
    assert.equal((await copilot.remove()).level, "ok");
    assert.equal(existsSync(copilot.file), false);
  });
});

describe("Gemini installer", () => {
  it("installs the bundled extension, reinstalling over an existing one", async () => {
    const ctx = context();
    const src = ctx.bundle.geminiExtension;
    const runner = fakeRunner({
      [`gemini extensions install ${src} --consent`]: [failed("Extension agent-trace is already installed"), ok()],
      "gemini extensions uninstall agent-trace": ok(),
    });
    assert.equal((await new GeminiInstaller({ ...ctx, runner }).install()).level, "ok");
    assert.deepEqual(
      runner.calls.map((c) => c.args.join(" ")),
      [`extensions install ${src} --consent`, "extensions uninstall agent-trace", `extensions install ${src} --consent`],
    );
  });

  it("explains a missing gemini and honours AGENT_TRACE_GEMINI_SOURCE", async () => {
    const missing = await new GeminiInstaller(context()).install();
    assert.equal(missing.level, "fail");
    assert.match(missing.detail, /not found on PATH/);
    const runner = fakeRunner({ "gemini extensions install https://github.com/fork/agent-trace --consent": ok() });
    assert.equal((await new GeminiInstaller(context({ runner, env: { AGENT_TRACE_GEMINI_SOURCE: "https://github.com/fork/agent-trace" } })).install()).level, "ok");
  });
});

describe("OpenCode installer", () => {
  it("adds the npm plugin once, keeps other plugins, and removes only ours", async () => {
    const ctx = context();
    const opencode = new OpenCodeInstaller(ctx);
    mkdirSync(opencode.dir, { recursive: true });
    writeFileSync(opencode.file, JSON.stringify({ theme: "x", plugin: ["other-plugin"] }));
    assert.equal((await opencode.install()).level, "ok");
    assert.deepEqual(readJson(opencode.file).plugin, ["other-plugin", "@rotaengine/opencode-trace"]);
    assert.match((await opencode.install()).detail, /already/);
    assert.equal((await opencode.remove()).level, "ok");
    assert.deepEqual(readJson(opencode.file), { theme: "x", plugin: ["other-plugin"] });
  });

  it("creates a config with a schema, and leaves a commented .jsonc alone", async () => {
    const fresh = new OpenCodeInstaller(context());
    await fresh.install();
    assert.equal(readJson(fresh.file).$schema, "https://opencode.ai/config.json");

    const ctx = context();
    const jsonc = new OpenCodeInstaller(ctx);
    mkdirSync(jsonc.dir, { recursive: true });
    writeFileSync(join(jsonc.dir, "opencode.jsonc"), "// mine\n{}");
    const check = await jsonc.install();
    assert.equal(check.level, "warn");
    assert.match(check.fix ?? "", /@rotaengine\/opencode-trace/);
    assert.equal(existsSync(jsonc.file), false);
  });

  it("refuses a plugin value that is not a list", async () => {
    const ctx = context();
    const opencode = new OpenCodeInstaller(ctx);
    mkdirSync(opencode.dir, { recursive: true });
    writeFileSync(opencode.file, JSON.stringify({ plugin: "x" }));
    assert.equal(await setup(ctx, { agents: ["opencode"], remove: false }), false);
    assert.deepEqual(readJson(opencode.file), { plugin: "x" });
  });
});

describe("Cline installer", () => {
  it("installs through cline's plugin command, tolerating an existing install", async () => {
    const runner = fakeRunner({ "cline plugin install @rotaengine/cline-trace": [ok(), failed("already installed")], "cline plugin uninstall @rotaengine/cline-trace": ok() });
    const cline = new ClineInstaller(context({ runner }));
    assert.equal((await cline.install()).level, "ok");
    assert.equal((await cline.install()).level, "ok");
    assert.equal((await cline.remove()).level, "ok");
    assert.equal((await new ClineInstaller(context()).install()).level, "fail");
  });
});

describe("setup / doctor", () => {
  it("returns false when nothing is detected", async () => {
    const ctx = context();
    assert.equal(await setup(ctx, { agents: undefined, remove: false }), false);
    assert.match(ctx.lines.join("\n"), /no agent found/);
  });

  it("sets up the detected agents except the skipped ones, and says where traces go", async () => {
    const ctx = context();
    mkdirSync(join(ctx.home, ".cursor"));
    mkdirSync(join(ctx.home, ".codex"));
    mkdirSync(join(ctx.home, ".copilot"));
    assert.equal(await setup(ctx, { agents: undefined, skip: ["copilot"], remove: false }), true);
    const out = ctx.lines.join("\n");
    assert.match(out, /agents found: cursor, codex\n/);
    assert.match(out, /traces: written locally/);
    assert.equal(existsSync(new CopilotInstaller(ctx).file), false);
  });

  it("update touches only the agents already set up, never a merely detected one", async () => {
    const ctx = context({ statusLine: false });
    mkdirSync(join(ctx.home, ".codex"));
    mkdirSync(join(ctx.home, ".copilot"));
    assert.equal(await setup(ctx, { agents: ["codex"], remove: false }), true);
    ctx.lines.length = 0;
    assert.equal(await setup(ctx, { agents: undefined, remove: false, update: true }), true);
    const out = ctx.lines.join("\n");
    assert.match(out, /agents set up: codex\n/);
    assert.match(out, /updating codex…/);
    assert.equal(existsSync(new CopilotInstaller(ctx).file), false, "copilot was detected but never set up");
  });

  it("update never connects the agent project in the current folder", async () => {
    let connects = 0;
    const ctx = context({ statusLine: false, connect: async () => (connects++, 0) });
    writeFileSync(join(ctx.cwd, "package.json"), JSON.stringify({ name: "some-agent", dependencies: { openai: "1.0.0" } }));
    mkdirSync(join(ctx.home, ".codex"));
    assert.equal(await setup(ctx, { agents: ["codex"], remove: false }), true);
    assert.equal(await setup(ctx, { agents: undefined, remove: false, update: true }), true);
    assert.equal(connects, 0);
    assert.doesNotMatch(ctx.lines.join("\n"), /agents set up:.*sdk/);
  });

  it("update says to run setup first when nothing is set up", async () => {
    const ctx = context();
    mkdirSync(join(ctx.home, ".codex"));
    assert.equal(await setup(ctx, { agents: undefined, remove: false, update: true }), false);
    assert.match(ctx.lines.join("\n"), /run rota setup first/);
  });

  it("keeps going after a failing agent and reports the failure", async () => {
    const ctx = context();
    const result = await setup(ctx, { agents: ["gemini", "copilot"], remove: false });
    assert.equal(result, false);
    const out = ctx.lines.join("\n");
    assert.match(out, /✗ gemini/);
    assert.match(out, /✓ copilot/);
  });

  it("prints no secret in the doctor report", async () => {
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get("authorization");
      return String(input).endsWith("/v1/ping") && auth?.startsWith("Basic ") ? jsonResponse({ ok: true, org: "acme" }) : new Response("{}", { status: 401 });
    }) as typeof globalThis.fetch;
    const runner = fakeRunner({ "claude --version": ok("2.1.300"), "claude plugin list": ok("  ❯ agent-trace@rotaengine\n    Version: 0.1.2") });
    const ctx = context({ runner, fetch, config: config() });
    mkdirSync(join(ctx.home, ".cursor"));
    legacySettings(join(ctx.claudeDir, "settings.json"));

    const checks = await doctor(ctx);
    const report = checks.map(formatCheck).join("\n");
    assert.doesNotMatch(report, new RegExp(SECRET));
    const level = (label: string) => checks.find((c) => c.label === label)?.level;
    assert.equal(level("target"), "ok");
    assert.equal(level("claude plugin"), "ok");
    assert.equal(level("claude hooks"), "warn", "legacy hooks next to the plugin double-trace");
    assert.equal(level("cursor plugin"), "warn");
  });

  it("reports local traces without any config, and a URL without keys", async () => {
    const local = await doctor(context());
    assert.equal(local.find((c) => c.label === "target")?.level, "ok");
    assert.match(local.find((c) => c.label === "target")!.detail, /locally/);
    const half = await doctor(context({ env: { AGENT_TRACE_URL: "https://rota.example/agenttrace" } }));
    assert.equal(half.find((c) => c.label === "target")?.level, "warn");
  });
});
