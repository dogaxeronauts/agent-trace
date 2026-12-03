import { spawn } from "node:child_process";
import { homedir, hostname, userInfo } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { quoteWinArg } from "./connect.js";
import { agentTraceHome } from "./core/config.js";
import { legacyMatcher } from "./hookconfig.js";
import { defaultPing, LoginError, readIfExists, writeOwnerOnly } from "./login.js";
import { onboard, OnboardError } from "./onboard.js";
import { promptHidden, promptLine } from "./prompt.js";
import { pollApproval, redeemEnroll, startApproval } from "./quickconnect.js";
import { connectName } from "./server/connect.js";
import { KeyStore } from "./server/keys.js";
import { findRotaConfig, loadRotaConfig, RotaConfigError } from "./rotaconfig.js";
import { AGENTS, doctor, formatCheck, parseAgents, setup, SetupError } from "./setup.js";
import { isAgentName } from "./agents/catalog.js";
/** Wires `agent-trace setup` / `agent-trace doctor` (also `rota setup` / `rota doctor`) to the real machine. */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const HOOK_SCRIPT = join(ROOT, "dist", "src", "hook.js").replace(/\\/g, "/");
const CLI = join(ROOT, "dist", "src", "cli.js");
const OUTPUT_LIMIT = 1024 * 1024;
export const SETUP_USAGE = `usage:
  agent-trace setup [agent…] [--only a,b] [--skip a,b] [--yes] [--no-statusline] [--config <file>]
             connect every agent found on this machine (or the named ones):
               claude    Claude Code plugin from the rotaengine marketplace
               cursor    Cursor plugin → ~/.cursor/plugins/local/agent-trace
               codex     hooks in ~/.codex/hooks.json (approve once in Codex /hooks)
               gemini    Gemini CLI extension (gemini extensions install)
               copilot   hook file ~/.copilot/hooks/agent-trace.json
               devin     hooks in Devin's config.json
               opencode  @rotaengine/opencode-trace in opencode.json
               cline     cline plugin install @rotaengine/cline-trace
               sdk       the Node / Python agent project in this folder (agent-trace connect)
             claude and copilot also get a green "● Rota Trace aktif" status line
             (your own status line is kept); --no-statusline skips it
  agent-trace setup --remove [agent…]   undo it
  agent-trace update [agent…]           update the agents already set up to the newest plugin
                                        (restart open agent sessions afterwards)
  agent-trace doctor [--config <file>]  check the trace target and every agent

in a terminal, setup first asks where traces go: the trace server URL (Enter keeps
them on this machine), then an enroll token, or a public key + secret key (hidden).
The answer is saved in ~/.rotaengine/rotaengine.env and not asked again; change it with
rota trace login. Without a terminal (or with --yes) nothing is asked; set
AGENT_TRACE_URL, AGENT_TRACE_PUBLIC_KEY and AGENT_TRACE_SECRET_KEY (or
ROTAENGINE_ENROLL_TOKEN) in the environment or rotaengine.env instead.
`;
/** Runs commands with captured output; on Windows bare names go through cmd.exe so *.cmd shims resolve. */
export const processRunner = {
    run(cmd, args, opts = {}) {
        return new Promise((done) => {
            const viaShell = process.platform === "win32" && !isAbsolute(cmd);
            const stdio = opts.inherit ? "inherit" : "pipe";
            const where = opts.cwd ? { cwd: opts.cwd } : {};
            const child = viaShell
                ? spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${[cmd, ...args].map(quoteWinArg).join(" ")}"`], { stdio, windowsVerbatimArguments: true, windowsHide: true, ...where })
                : spawn(cmd, [...args], { stdio, windowsHide: true, ...where });
            let stdout = "";
            let stderr = "";
            const take = (into) => (chunk) => {
                if (into === "out" && stdout.length < OUTPUT_LIMIT)
                    stdout += chunk.toString("utf8");
                if (into === "err" && stderr.length < OUTPUT_LIMIT)
                    stderr += chunk.toString("utf8");
            };
            child.stdout?.on("data", take("out"));
            child.stderr?.on("data", take("err"));
            const timer = opts.timeoutMs ? setTimeout(() => child.kill(), opts.timeoutMs) : undefined;
            child.once("error", (err) => {
                if (timer)
                    clearTimeout(timer);
                done({ code: err.code === "ENOENT" ? 127 : 1, stdout, stderr: stderr || err.message });
            });
            child.once("close", (code, signal) => {
                if (timer)
                    clearTimeout(timer);
                // cmd.exe reports a missing command as 9009; treat it like ENOENT.
                const exit = code ?? (signal ? 128 : 1);
                done({ code: viaShell && exit === 9009 ? 127 : exit, stdout, stderr });
            });
        });
    },
};
function flagValue(args, flag) {
    const i = args.indexOf(flag);
    if (i < 0)
        return undefined;
    const v = args[i + 1];
    if (v === undefined || v.startsWith("--"))
        throw new SetupError(`${flag} needs a value`);
    return v;
}
function loadConfig(flag, cwd, home) {
    const path = findRotaConfig({ flag, cwd, home });
    return path ? loadRotaConfig(path, (line) => process.stderr.write(`${line}\n`)) : undefined;
}
async function promptYesNo(question) {
    if (!process.stdin.isTTY)
        return false;
    const { createInterface } = await import("node:readline/promises");
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
        return /^y(?:es)?$|^e(?:vet)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
    }
    finally {
        rl.close();
    }
}
/** The real terminal, network and file system for `onboard`. */
/** "user@host" for the approval request and the key name; the server cleans it again. */
function clientName() {
    let user = "";
    try {
        user = userInfo().username;
    }
    catch {
        // no passwd entry (some containers): the host alone names the machine
    }
    return connectName(user ? `${user}@${hostname()}` : hostname());
}
function onboardIO() {
    return {
        out: (line) => process.stdout.write(`${line}
`),
        env: process.env,
        home: homedir(),
        cwd: process.cwd(),
        interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
        ask: promptLine,
        askSecret: async (q) => (await promptHidden(q)).trim(),
        ping: defaultPing,
        enroll: (url, token) => redeemEnroll(url, token, fetch),
        clientName: clientName(),
        createLocalKey: (name) => {
            const { record, secretKey } = KeyStore.at(agentTraceHome()).create({ name });
            return { publicKey: record.publicKey, secretKey };
        },
        revokeLocalKey: (publicKey) => {
            KeyStore.at(agentTraceHome()).revoke(publicKey);
        },
        startApproval: (url, name) => startApproval(url, name, fetch),
        pollApproval: (url, deviceCode) => pollApproval(url, deviceCode, fetch),
        sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
        read: readIfExists,
        write: (path, text) => writeOwnerOnly(path, text),
    };
}
function context(args, yes) {
    const home = homedir();
    const cwd = process.cwd();
    const configFlag = flagValue(args, "--config");
    const config = loadConfig(configFlag, cwd, home);
    const connectArgs = [CLI, "connect", ...(configFlag ? ["--config", resolve(cwd, configFlag)] : []), ...(yes ? ["--yes"] : [])];
    return {
        home,
        cwd,
        platform: process.platform,
        env: process.env,
        claudeDir: process.env["CLAUDE_CONFIG_DIR"]?.trim() || join(home, ".claude"),
        traceHome: process.env["AGENT_TRACE_HOME"]?.trim() || join(home, ".agent-trace"),
        config,
        runner: processRunner,
        fetch,
        log: (line) => process.stdout.write(`${line}
`),
        confirm: yes ? async () => true : promptYesNo,
        bundle: {
            hookScript: join(ROOT, "hooks", "hook.mjs"),
            statuslineScript: join(ROOT, "hooks", "statusline.mjs"),
            cursorPlugin: join(ROOT, "plugins", "cursor"),
            geminiExtension: join(ROOT, "plugins", "gemini"),
        },
        legacyHooks: legacyMatcher(HOOK_SCRIPT),
        statusLine: !args.includes("--no-statusline"),
        connect: async () => (await processRunner.run(process.execPath, connectArgs, { cwd, inherit: true })).code,
    };
}
const KNOWN = {
    setup: { flags: ["--only", "--agents", "--skip", "--config"], switches: ["--remove", "--yes", "-y", "--no-statusline"], positional: true },
    update: { flags: ["--only", "--agents", "--skip", "--config"], switches: ["--yes", "-y", "--no-statusline"], positional: true },
    doctor: { flags: ["--config"], switches: [], positional: false },
};
/** Validates the arguments and returns the positional agent names (`setup cursor codex`). */
export function checkArgs(command, args) {
    const { flags, switches, positional } = KNOWN[command];
    const named = [];
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (flags.includes(a)) {
            i++;
            continue;
        }
        if (switches.includes(a))
            continue;
        const lower = a.toLowerCase();
        if (positional && !a.startsWith("-") && isAgentName(lower)) {
            named.push(lower);
            continue;
        }
        throw new SetupError(`unknown argument ${a} for ${command}${positional && !a.startsWith("-") ? ` (agents: ${AGENTS.join(", ")})` : ""}
${SETUP_USAGE}`);
    }
    return named;
}
/** Positional names and --only / --agents together; undefined means "every detected agent". */
export function chosenAgents(args, named) {
    const fromOnly = parseAgents(flagValue(args, "--only"), "--only");
    const fromAgents = parseAgents(flagValue(args, "--agents"), "--agents");
    const all = [...named, ...(fromOnly ?? []), ...(fromAgents ?? [])];
    return all.length > 0 ? [...new Set(all)] : undefined;
}
/** `agent-trace setup …` / `agent-trace doctor …`; resolves with the process exit code. */
export async function runSetupCommand(command, args) {
    if (args.includes("--help") || args.includes("-h")) {
        process.stdout.write(SETUP_USAGE);
        return 0;
    }
    try {
        const named = checkArgs(command, args);
        const yes = args.includes("--yes") || args.includes("-y");
        if (command === "setup" && !yes && !args.includes("--remove"))
            await onboard(onboardIO(), flagValue(args, "--config"));
        const ctx = context(args, yes);
        if (command === "doctor") {
            const checks = await doctor(ctx);
            for (const c of checks)
                ctx.log(formatCheck(c));
            return checks.some((c) => c.level === "fail") ? 1 : 0;
        }
        const skip = parseAgents(flagValue(args, "--skip"), "--skip");
        const update = command === "update";
        return (await setup(ctx, { agents: chosenAgents(args, named), skip, remove: !update && args.includes("--remove"), update })) ? 0 : 1;
    }
    catch (err) {
        if (err instanceof SetupError || err instanceof RotaConfigError || err instanceof OnboardError || err instanceof LoginError) {
            process.stderr.write(`agent-trace ${command}: ${err.message}\n`);
            return 1;
        }
        throw err;
    }
}
