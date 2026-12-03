#!/usr/bin/env node
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./core/config.js";
import { decodeFrames, KIND_NAMES, recordsToBatch } from "./format/atf.js";
import { configIdentity, readClaudeIdentity } from "./identity.js";
import { projectTurn } from "./project.js";
import { commitDiff, diffProjection, emptyShipState, objectHashes } from "./ship.js";
import { countOurHooks, HookConfigError, hooksOf, readJsonObject, scriptMatcher, withoutOurHooks, writeJsonWithBackup } from "./hookconfig.js";
import { FileSink } from "./sinks/file.js";
import { claudeTurnsFromTranscript, cursorTurnsFromEventLog } from "./sources.js";
import { renderBatch } from "./tree.js";
import { startUiServer } from "./ui/server.js";
import { cliTarball } from "./ui/clitarball.js";
import { collectorToken } from "./sdk/wire.js";
import { KeyStore } from "./server/keys.js";
import { DEFAULT_UI_URL, parseAgentTraceDotenv, PUBLIC_KEY_VAR, SECRET_KEY_VAR, URL_VAR } from "./sdk/remote.js";
import { adminToken, ConnectStore, USER_CODE } from "./server/connect.js";
import { DEFAULT_ENROLL_TTL_MS, ENROLL_TOKEN, EnrollError, EnrollStore, parseDuration } from "./server/enroll.js";
import { embeddableBaseUrl, InstallScriptError, loadInstallScripts } from "./ui/installscripts.js";
import { loadSetupPage } from "./ui/setuppage.js";
import { CONFIG_DIR, CONFIG_FILE, findRotaConfig, loadRotaConfig, modeFromFlags, RotaConfigError } from "./rotaconfig.js";
import { NoTerminalError, promptHidden as readHidden } from "./prompt.js";
import { ConnectError, ENROLL_TOKEN_VAR, quickConnect, readOptional, redeemEnroll, writeText } from "./quickconnect.js";
import { defaultPing, login, LoginError, logout, readIfExists, writeOwnerOnly } from "./login.js";
import { IDENTITY_VARS, PROFILE_FLAGS, RUNTIMES, SHELLS, applyDotenv, envBlock, hintFor, maskSecrets, mergeProfile, projectAgentName, renderEnv, runWith, splitRunArgs } from "./connect.js";
const USAGE = `agent-trace — lossless agent observability in the ATF format

connect a running agent (run in the agent's project folder):
  rota trace connect --stream | --stop          settings from rotaengine.env (--config <file>, ./rotaengine.env, ~/.rotaengine/rotaengine.env)
  agent-trace connect --url https://rotaengine.sirket.com/agenttrace --public-key pk-at-… [--mode stream|stop]
          per field: flag > environment > rotaengine.env; ROTAENGINE_* registry settings are used for the install only
          secret key: AGENT_TRACE_SECRET_KEY, rotaengine.env or a hidden prompt (never an argument)
          checks the key → installs the SDK (private registry) → adds one import (diff + confirm) → .env → test turn
          [--yes] [--no-code] [--no-install] [--entry <file>] [--python <exe>] [--dir <project>] [--agent <name>]
          [--print [--shell powershell|bash|cmd|dotenv]] [--apply <file>]   env block only, for containers / CI

save the RotaEngine key for every agent on this machine (~/.rotaengine/rotaengine.env, owner-only):
  rota trace login --url https://rotaengine.sirket.com/agenttrace --public-key pk-at-… [--config <file>]
          secret key: AGENT_TRACE_SECRET_KEY or a hidden prompt (never an argument); checked with the server before saving
  rota trace logout [--config <file>]           remove the key (the URL stays)
  setup page: GET {server}/setup                the same steps with this server's URL filled in

connect every coding agent on this machine (Claude, Cursor, Codex, Gemini, Copilot, Devin, OpenCode, Cline, the SDK project here):
  agent-trace setup [agent…] [--only a,b] [--skip a,b] [--remove] [--yes]   each agent through its own plugin system
  agent-trace update [agent…]                                               update the agents already set up to the newest plugin
  agent-trace doctor                                                        check the trace target and every agent

quick start (local):
  agent-trace init --org "Acme" --account "Jane" [--mode stream]   once per machine
  agent-trace ui                                                   viewer + collector on http://127.0.0.1:4319
  agent-trace run node agent.mjs                                   trace any Node agent, no code change

  replay <file|dir>... [--out <file.atf>] [--identity]   Claude transcripts (*.jsonl) / Cursor event logs (events.jsonl) → ATF
  tree <file.atf> [--trace <prefix>]               ASCII trace tree from a file
  cat <file.atf>                                   records as JSON lines (+ frame report on stderr)
  stats <file.atf>...                              span counts per kind, blob bytes, frame health
  install <claude|cursor|cursor-plugin>            hook into the agent (backs up the config first)
  install claude --project <dir>                   only for one project: <dir>/.claude/settings.local.json
  uninstall <claude|cursor|cursor-plugin> [--project <dir>]
  connect <claude|cursor>                          same as install
  connect <node|python|n8n> [--mode stream|stop] [--shell powershell|bash|cmd|dotenv]
          [--endpoint <url>] [--agent <name>] [--org <n>] [--org-id <id>] [--account <n>] [--account-id <id>]
          [--apply <.env>]                         env block that traces an existing agent with no code change
  init [--org <n>] [--org-id <id>] [--account <n>] [--account-id <id>] [--mode stream|stop]
                                                   save who you are + default mode in ~/.agent-trace/config.json
  run [--mode stream|stop] [--agent <name>] [--] <cmd> [args…]   run one Node agent with tracing attached
                                                   (agent name defaults to ./package.json name, else the folder)
  ui [--port 4319] [--dir <fileDir>] [--public-url <base>]
                                                   live web viewer over the .atf files (http://127.0.0.1:4319)
  keys create --name <n> [--org <n>] [--org-id <id>] [--account <n>] [--account-id <id>] [--apply <.env>]
                                                   ingest key pair for the test UI (secret shown once / written to --apply)
  keys list | keys revoke <pk-at-…>                ingest keys (~/.agent-trace/keys.json, secrets stored as sha256)
  keys enroll --name <n> [--org <n>] [--org-id <id>] [--account <n>] [--account-id <id>] [--ttl 15m] [--url <base>]
                                                   one-time enroll token + the connect commands (single use, 1m-24h)
  keys requests | keys approve <code> | keys deny <code> [--url <ui>]
                                                   approve the code \`rota setup\` shows (same as the UI's Connect requests)
  status                                           config and install state

config: ~/.agent-trace/config.json {"mode":"stop|stream","fileDir":"…"}
env:    AGENT_TRACE_MODE, AGENT_TRACE_FILE_DIR, AGENT_TRACE_HOME, AGENT_TRACE_DISABLED=1
`;
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const HOOK_SCRIPT = join(ROOT, "dist", "src", "hook.js").replace(/\\/g, "/");
const PLUGIN_SRC = join(ROOT, "plugins", "cursor");
const PLUGIN_DEST = join(homedir(), ".cursor", "plugins", "local", "agent-trace");
const TARGETS = {
    claude: { config: join(homedir(), ".claude", "settings.json"), template: join(ROOT, "hooks", "claude.hooks.json") },
    cursor: { config: join(homedir(), ".cursor", "hooks.json"), template: join(ROOT, "hooks", "cursor.hooks.json") },
};
class CliError extends Error {
}
function fail(msg) {
    throw new CliError(msg);
}
function out(text) {
    process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
}
function kb(bytes) {
    return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(2)} MB` : `${(bytes / 1024).toFixed(1)} KB`;
}
function flagValue(args, flag) {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
}
function positional(args, valueFlags) {
    return args.filter((a, i) => !a.startsWith("--") && !valueFlags.includes(args[i - 1] ?? ""));
}
function readAtf(file) {
    const buf = readFileSync(file);
    const d = decodeFrames(buf);
    return { batch: recordsToBatch(d.records), frames: d.frames, corrupt: d.corruptFrames, torn: d.tornBytes, bytes: buf.length };
}
// ---------------------------------------------------------------- replay
function collectSources(paths) {
    const found = [];
    const walk = (p) => {
        const st = statSync(p);
        if (st.isFile()) {
            if (basename(p) === "events.jsonl")
                found.push({ file: p, kind: "cursor" });
            else if (p.endsWith(".jsonl"))
                found.push({ file: p, kind: "claude" });
            return;
        }
        for (const name of readdirSync(p)) {
            if (name === "subagents")
                continue; // attached to their parent turn, never replayed alone
            walk(join(p, name));
        }
    };
    for (const p of paths)
        walk(resolve(p));
    return found;
}
async function replay(args) {
    const paths = positional(args, ["--out"]);
    if (paths.length === 0)
        fail("replay needs at least one transcript, event log or directory");
    const cfg = loadConfig();
    const outFile = flagValue(args, "--out") ?? join(cfg.fileDir, `replay-${Date.now()}.atf`);
    const fileSink = new FileSink(outFile);
    // Transcripts do not record the account; --identity stamps the one signed in now.
    const identity = args.includes("--identity") ? readClaudeIdentity() : null;
    const rows = [["source", "kind", "raw", "turns", "spans", "blobs", "atf", "ms"]];
    const totals = { raw: 0, turns: 0, spans: 0, blobs: 0, ms: 0 };
    const before = existsSync(outFile) ? statSync(outFile).size : 0;
    for (const src of collectSources(paths)) {
        const t0 = performance.now();
        const turns = src.kind === "claude" ? claudeTurnsFromTranscript(src.file) : cursorTurnsFromEventLog(src.file);
        if (turns.length === 0)
            continue;
        if (identity && src.kind === "claude")
            for (const t of turns)
                t.identity = identity;
        const state = emptyShipState();
        const sizeBefore = existsSync(outFile) ? statSync(outFile).size : 0;
        let spans = 0;
        let blobs = 0;
        for (const turn of turns) {
            const diff = diffProjection(projectTurn(turn), state);
            await fileSink.write(diff.batch);
            commitDiff(state, diff);
            spans += diff.batch.spans.length;
            blobs += objectHashes(diff.batch).length;
        }
        const ms = performance.now() - t0;
        const raw = statSync(src.file).size;
        const label = src.kind === "cursor" ? basename(dirname(src.file)) : basename(src.file, ".jsonl");
        rows.push([label.slice(0, 8), src.kind, kb(raw), String(turns.length), String(spans), String(blobs), kb(statSync(outFile).size - sizeBefore), ms.toFixed(0)]);
        totals.raw += raw;
        totals.turns += turns.length;
        totals.spans += spans;
        totals.blobs += blobs;
        totals.ms += ms;
    }
    if (rows.length === 1)
        fail("no turns found");
    const atfBytes = statSync(outFile).size - before;
    rows.push(["TOTAL", "", kb(totals.raw), String(totals.turns), String(totals.spans), String(totals.blobs), kb(atfBytes), totals.ms.toFixed(0)]);
    const widths = rows[0].map((_, c) => Math.max(...rows.map((r) => r[c].length)));
    for (const r of rows)
        out(r.map((v, c) => (c < 2 ? v.padEnd(widths[c]) : v.padStart(widths[c]))).join("  "));
    out(`\nraw/atf = ${(totals.raw / Math.max(1, atfBytes)).toFixed(1)}x · written to ${outFile}`);
}
// ---------------------------------------------------------------- read side
async function tree(args) {
    const [target] = positional(args, ["--trace"]);
    if (!target)
        fail("tree needs a .atf file");
    if (existsSync(target)) {
        const { batch } = readAtf(target);
        out(renderBatch(batch, flagValue(args, "--trace")) || "no spans");
        return;
    }
    fail(`${target}: no such file`);
}
function cat(args) {
    const [file] = positional(args, []);
    if (!file)
        fail("cat needs a .atf file");
    const d = decodeFrames(readFileSync(file));
    for (const r of d.records)
        out(JSON.stringify(r));
    process.stderr.write(`frames=${d.frames} corrupt=${d.corruptFrames} torn=${d.tornBytes}B records=${d.records.length}\n`);
}
function stats(args) {
    const files = positional(args, []);
    if (files.length === 0)
        fail("stats needs at least one .atf file");
    for (const file of files) {
        const r = readAtf(file);
        const byKind = new Map();
        for (const s of r.batch.spans)
            byKind.set(KIND_NAMES[s.kind] ?? String(s.kind), (byKind.get(KIND_NAMES[s.kind] ?? String(s.kind)) ?? 0) + 1);
        const blobBytes = r.batch.blobs.reduce((n, b) => n + Buffer.byteLength(b.body), 0);
        const open = r.batch.spans.filter((s) => s.phase === "S").length;
        const errors = r.batch.spans.filter((s) => s.level === 2).length;
        out(`${file}\n  file ${kb(r.bytes)} · frames ${r.frames} · corrupt ${r.corrupt} · torn ${r.torn}B`);
        out(`  traces ${r.batch.traces.length} · spans ${r.batch.spans.length} (open ${open}, errors ${errors}) · blobs ${r.batch.blobs.length} (${kb(blobBytes)} uncompressed) · manifests ${r.batch.manifests?.length ?? 0} · derivations ${r.batch.derivations?.length ?? 0}`);
        out(`  ${[...byKind.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(" · ")}`);
    }
}
// ---------------------------------------------------------------- install
const ours = scriptMatcher(HOOK_SCRIPT);
function readJsonFile(path) {
    try {
        return readJsonObject(path);
    }
    catch (err) {
        if (err instanceof HookConfigError)
            fail(err.message);
        throw err;
    }
}
/**
 * `--project <dir>` (claude only) scopes the hooks to one project: they go to
 * `<dir>/.claude/settings.local.json`, which Claude Code merges with the user
 * settings and which is not meant to be committed.
 */
function hookConfigPath(target, projectDir) {
    if (projectDir === undefined)
        return TARGETS[target].config;
    if (target !== "claude")
        fail("--project is only supported for claude (Cursor reads project hooks from .cursor/hooks.json with different semantics)");
    const dir = resolve(projectDir);
    if (!existsSync(dir))
        fail(`--project directory does not exist: ${dir}`);
    return join(dir, ".claude", "settings.local.json");
}
function installHooks(target, remove, projectDir) {
    const { template } = TARGETS[target];
    const config = hookConfigPath(target, projectDir);
    if (!remove && !existsSync(HOOK_SCRIPT))
        fail(`build first: ${HOOK_SCRIPT} not found (npm run build)`);
    const current = readJsonFile(config);
    // Drop our previous entries first so install is idempotent and uninstall is exact.
    const hooks = withoutOurHooks(hooksOf(current), ours);
    if (!remove) {
        const tpl = JSON.parse(readFileSync(template, "utf8").replaceAll("${AGENT_TRACE_HOOK}", HOOK_SCRIPT));
        for (const [event, entries] of Object.entries(tpl.hooks))
            hooks[event] = [...(hooks[event] ?? []), ...entries];
        if (target === "cursor" && current.version === undefined)
            current.version = tpl.version ?? 1;
    }
    current.hooks = hooks;
    const backup = writeJsonWithBackup(config, current);
    out(`${remove ? "removed from" : "installed into"} ${config}${backup ? ` (backup: ${backup})` : ""}`);
}
function installPlugin(remove) {
    if (remove) {
        rmSync(PLUGIN_DEST, { recursive: true, force: true });
        out(`removed ${PLUGIN_DEST} (restart Cursor)`);
        return;
    }
    const bundle = join(PLUGIN_SRC, "dist", "hook.mjs");
    if (!existsSync(bundle))
        fail(`build first: ${bundle} not found (npm run build:plugin)`);
    rmSync(PLUGIN_DEST, { recursive: true, force: true });
    mkdirSync(PLUGIN_DEST, { recursive: true });
    for (const entry of [".cursor-plugin", "hooks", "dist", "README.md"]) {
        const from = join(PLUGIN_SRC, entry);
        if (existsSync(from))
            cpSync(from, join(PLUGIN_DEST, entry), { recursive: true });
    }
    out(`installed ${PLUGIN_DEST} (restart Cursor; disable other tracing plugins to avoid duplicate traces)`);
}
async function ui(args) {
    const cfg = loadConfig();
    const portText = flagValue(args, "--port") ?? "4319";
    const port = Number(portText);
    if (!Number.isInteger(port) || port < 0 || port > 65_535)
        fail(`bad --port: ${portText}`);
    const fileDir = resolve(flagValue(args, "--dir") ?? cfg.fileDir);
    const token = collectorToken(true) ?? fail("could not create the collector token");
    const keys = KeyStore.at(cfg.home);
    const publicUrl = flagValue(args, "--public-url");
    const admin = adminToken(true) ?? fail("could not create the admin token");
    const server = await startUiServer({
        fileDir,
        port,
        htmlPath: join(ROOT, "ui", "index.html"),
        ingest: { cfg: { ...cfg, fileDir }, token, keys, enroll: EnrollStore.at(cfg.home), connect: new ConnectStore(keys) },
        adminToken: admin,
        cliTarball: cliTarball({ packageRoot: ROOT, outDir: join(cfg.home, "cli") }),
        installScripts: loadInstallScripts(join(ROOT, "ui", "install")),
        setupPage: loadSetupPage(join(ROOT, "ui", "setup.html")),
        ...(publicUrl !== undefined ? { publicUrl } : {}),
    });
    out(`agent-trace ui → ${server.url}  (setup page ${server.url}/setup; watching ${fileDir}, ${server.index.list().length} traces; collector POST ${server.url}/v1/turns; Ctrl+C to stop)`);
    out(`admin    ${(publicUrl ?? server.url).replace(/\/+$/, "")}/#admin=${admin}   (approve connect requests; keep this link private)`);
    const stop = () => {
        void server.close().finally(() => process.exit(0));
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
}
// ---------------------------------------------------------------- keys
const KEY_FLAGS = ["--name", "--org", "--org-id", "--account", "--account-id", "--apply"];
const ENROLL_FLAGS = ["--name", "--org", "--org-id", "--account", "--account-id", "--ttl", "--url"];
/** `keys enroll`: a one-time token; the only place it is ever shown. */
function enrollCommand(rest) {
    const unknown = rest.filter((a) => a.startsWith("--") && !ENROLL_FLAGS.includes(a));
    if (unknown.length)
        fail(`unknown flag ${unknown[0]} for keys enroll`);
    const name = flagValue(rest, "--name") ?? fail("usage: agent-trace keys enroll --name <name> [--org <n>] [--org-id <id>] [--account <n>] [--account-id <id>] [--ttl 15m] [--url <base>]");
    const ttlText = flagValue(rest, "--ttl");
    const ttlMs = ttlText === undefined ? DEFAULT_ENROLL_TTL_MS : (parseDuration(ttlText) ?? fail(`bad --ttl: ${ttlText} (e.g. 90s, 15m, 2h, 1d)`));
    let base;
    try {
        base = embeddableBaseUrl(flagValue(rest, "--url") ?? process.env[URL_VAR] ?? DEFAULT_UI_URL);
    }
    catch (err) {
        if (err instanceof InstallScriptError)
            fail(err.message);
        throw err;
    }
    let created;
    try {
        created = EnrollStore.at(loadConfig().home).create({
            name,
            orgName: flagValue(rest, "--org"),
            orgId: flagValue(rest, "--org-id"),
            accountName: flagValue(rest, "--account"),
            accountId: flagValue(rest, "--account-id"),
            ttlMs,
        });
    }
    catch (err) {
        if (err instanceof EnrollError)
            fail(err.message);
        throw err;
    }
    out(`enroll token for key "${name.trim()}", single use, expires ${created.expiresAt}

  install rota once:    curl -fsSL ${base}/install.sh | sh
                        irm ${base}/install.ps1 | iex          (powershell)

  in the agent folder:  ROTAENGINE_ENROLL_TOKEN=${created.token} rota trace connect --stream
                        $env:ROTAENGINE_ENROLL_TOKEN='${created.token}'; rota trace connect --stream

The token is shown only now; the server keeps its sha256.`);
}
function describeKey(k) {
    const who = [k.orgName ?? k.orgId, k.accountName ?? k.accountId].filter((v) => v !== null).join(" / ") || "no identity";
    return `${k.publicKey}  ${k.name.padEnd(16)}  ${who.padEnd(32)}  ${k.revokedAt ? `revoked ${k.revokedAt}` : `created ${k.createdAt}`}`;
}
const REQUEST_FLAGS = ["--url"];
/** `keys requests|approve|deny`: the running UI's admin endpoints, for a server without a browser. */
async function connectRequestsCommand(sub, rest) {
    const unknown = rest.filter((a) => a.startsWith("--") && !REQUEST_FLAGS.includes(a));
    if (unknown.length)
        fail(`unknown flag ${unknown[0]} for keys ${sub}`);
    const base = (flagValue(rest, "--url") ?? DEFAULT_UI_URL).replace(/\/+$/, "");
    const token = adminToken(false) ?? fail("no admin token yet (~/.agent-trace/admin-token); start the trace UI once: agent-trace ui");
    const code = sub === "requests" ? "" : (rest.find((a, i) => !a.startsWith("--") && rest[i - 1] !== "--url") ?? "").trim().toUpperCase();
    if (sub !== "requests" && !USER_CODE.test(code))
        fail(`usage: agent-trace keys ${sub} <code> [--url <ui>]   (the code setup shows, like WDJB-MJHT)`);
    const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
    let res;
    try {
        res =
            sub === "requests"
                ? await fetch(`${base}/api/connect/requests`, { headers, signal: AbortSignal.timeout(10_000) })
                : await fetch(`${base}/api/connect/${sub}`, {
                    method: "POST",
                    headers: { ...headers, "Content-Type": "application/json" },
                    body: JSON.stringify({ userCode: code }),
                    signal: AbortSignal.timeout(10_000),
                });
    }
    catch (err) {
        fail(`cannot reach the trace UI at ${base} (${err instanceof Error ? err.message : String(err)}); is \`agent-trace ui\` running? (--url <ui>)`);
    }
    let body = {};
    try {
        const parsed = await res.json();
        if (typeof parsed === "object" && parsed !== null)
            body = parsed;
    }
    catch {
        // the status in the message below says enough
    }
    const error = typeof body.error === "string" ? body.error : `status ${res.status}`;
    if (res.status === 401)
        fail(`${base} did not accept the admin token (another AGENT_TRACE_HOME, or another machine): ${error}`);
    if (!res.ok)
        fail(`${sub}: ${error}`);
    if (sub === "requests") {
        const list = Array.isArray(body.requests) ? body.requests : [];
        out(list.length ? list.map((r) => `${r.userCode}  ${r.name.padEnd(24)}  from ${r.from.padEnd(16)}  expires ${r.expiresAt}`).join("\n") : "no pending connect requests");
        return;
    }
    const name = typeof body.name === "string" ? body.name : "";
    if (sub === "approve")
        out(`approved ${code} (${name}) → key ${typeof body.publicKey === "string" ? body.publicKey : "?"}; the machine picks it up within a few seconds`);
    else
        out(`denied ${code} (${name})`);
}
function keysCommand(args) {
    const store = KeyStore.at(loadConfig().home);
    const [sub, ...rest] = args;
    switch (sub) {
        case "create": {
            const unknown = rest.filter((a) => a.startsWith("--") && !KEY_FLAGS.includes(a));
            if (unknown.length)
                fail(`unknown flag ${unknown[0]} (secrets are never taken as arguments)`);
            const name = flagValue(rest, "--name") ?? fail("usage: agent-trace keys create --name <name> [--org <n>] [--org-id <id>] [--account <n>] [--account-id <id>] [--apply <.env>]");
            const { record, secretKey } = store.create({
                name,
                orgName: flagValue(rest, "--org"),
                orgId: flagValue(rest, "--org-id"),
                accountName: flagValue(rest, "--account"),
                accountId: flagValue(rest, "--account-id"),
            });
            out(`created ${describeKey(record)}`);
            const env = [
                [PUBLIC_KEY_VAR, record.publicKey],
                [SECRET_KEY_VAR, secretKey],
            ];
            const apply = flagValue(rest, "--apply");
            if (apply) {
                const backup = applyDotenv(resolve(apply), env);
                out(`wrote ${PUBLIC_KEY_VAR} and ${SECRET_KEY_VAR} to ${resolve(apply)}${backup ? ` (backup ${backup})` : ""}`);
                return;
            }
            out(renderEnv(env, "dotenv"));
            out(`the secret key is shown only now; ${store.path} keeps its sha256`);
            return;
        }
        case "list": {
            const all = store.list();
            out(all.length ? all.map(describeKey).join("\n") : `no keys yet (${store.path}); create one with: agent-trace keys create --name <name>`);
            return;
        }
        case "enroll":
            return enrollCommand(rest);
        case "requests":
        case "approve":
        case "deny":
            return connectRequestsCommand(sub, rest);
        case "revoke": {
            const pk = rest[0] ?? fail("usage: agent-trace keys revoke <pk-at-…>");
            if (!store.revoke(pk))
                fail(`no active key ${pk}`);
            out(`revoked ${pk}; clients using it now get 401`);
            return;
        }
        default:
            fail("usage: agent-trace keys create|enroll|list|revoke|requests|approve|deny");
    }
}
// ---------------------------------------------------------------- connect / run
const CONNECT_FLAGS = ["--mode", "--shell", "--endpoint", "--agent", "--org", "--org-id", "--account", "--account-id", "--apply", "--project"];
const IDENTITY_FLAGS = { "--org": "AGENT_TRACE_ORG", "--org-id": "AGENT_TRACE_ORG_ID", "--account": "AGENT_TRACE_ACCOUNT", "--account-id": "AGENT_TRACE_ACCOUNT_ID" };
function modeFlag(args) {
    const m = flagValue(args, "--mode") ?? loadConfig().mode;
    if (m !== "stream" && m !== "stop")
        fail(`bad --mode: ${m} (stream | stop)`);
    return m;
}
function identityFlags(args) {
    const id = {};
    for (const k of IDENTITY_VARS)
        if (process.env[k])
            id[k] = process.env[k];
    for (const [flag, k] of Object.entries(IDENTITY_FLAGS)) {
        const v = flagValue(args, flag);
        if (v)
            id[k] = v;
    }
    return id;
}
const QUICK_FLAGS = ["--url", "--public-key", "--mode", "--agent", "--entry", "--python", "--dir", "--shell", "--apply", "--config"];
const QUICK_SWITCHES = ["--yes", "-y", "--no-code", "--no-install", "--print", "--stream", "--stop"];
/** Any of these means the customer quick-connect flow, not the legacy `connect <runtime>`. */
const QUICK_MARKERS = ["--url", "--public-key", "--config", "--stream", "--stop", "--dir", "--entry", "--python", "--no-install", "--print", "--secret-key", "--secret"];
function modeFromArgs(args) {
    try {
        return modeFromFlags({ stream: args.includes("--stream"), stop: args.includes("--stop"), mode: flagValue(args, "--mode") });
    }
    catch (err) {
        if (err instanceof RotaConfigError)
            fail(err.message);
        throw err;
    }
}
/** The hidden prompt, with the CLI's own message when there is no terminal. */
function promptHidden(question) {
    return readHidden(question).catch((err) => {
        if (err instanceof NoTerminalError)
            throw new CliError(`${SECRET_KEY_VAR} is not set and there is no terminal to ask on; set it in the environment (never as an argument)`);
        throw err;
    });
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
/** `connect` / `rota trace connect`: the customer quick-connect wizard (src/quickconnect.ts). */
async function quickConnectCommand(args) {
    const known = new Set([...QUICK_FLAGS, ...QUICK_SWITCHES]);
    for (const [i, a] of args.entries()) {
        if (a.startsWith("-") && !known.has(a)) {
            if (a === "--secret-key" || a === "--secret")
                fail(`secrets are never taken as arguments (shell history); set ${SECRET_KEY_VAR} in the environment or ${CONFIG_FILE}, or enter it at the prompt`);
            fail(`unknown flag ${a} for connect`);
        }
        if (QUICK_FLAGS.includes(a) && (args[i + 1] === undefined || args[i + 1].startsWith("--")))
            fail(`${a} needs a value`);
    }
    const extra = positional(args, QUICK_FLAGS).filter((a) => a !== "-y");
    if (extra.length)
        fail(`unexpected argument ${extra[0]}; connect takes only flags`);
    // Per field: flag > variable already set in the environment > rotaengine.env > default.
    const dir = flagValue(args, "--dir") ?? process.cwd();
    let file;
    try {
        const path = findRotaConfig({ flag: flagValue(args, "--config"), cwd: resolve(dir), home: homedir() });
        file = path ? loadRotaConfig(path, (line) => process.stderr.write(`${line}
`)) : undefined;
    }
    catch (err) {
        if (err instanceof RotaConfigError)
            fail(err.message);
        throw err;
    }
    if (file)
        out(`config    ${file.path}`);
    // Lowest precedence: what an earlier connect wrote to the project's .env, so a rerun needs no token.
    const projectEnv = parseAgentTraceDotenv(readOptional(join(resolve(dir), ".env")) ?? "");
    // No URL anywhere: local mode (install + code line only; traces stay in ~/.agent-trace).
    const url = flagValue(args, "--url") ?? (process.env[URL_VAR]?.trim() || undefined) ?? file?.url ?? projectEnv[URL_VAR];
    // One-time enroll token (install one-liners): handed over in the environment only, never argv.
    const enrollToken = process.env[ENROLL_TOKEN_VAR]?.trim() || undefined;
    delete process.env[ENROLL_TOKEN_VAR];
    let enrolled;
    if (enrollToken !== undefined) {
        if (url === undefined)
            fail(`${ENROLL_TOKEN_VAR} needs the server it was issued by: pass --url, or put ${URL_VAR} in ${CONFIG_FILE} (./${CONFIG_FILE} or ~/${CONFIG_DIR}/${CONFIG_FILE})`);
        if (!ENROLL_TOKEN.test(enrollToken))
            fail(`${ENROLL_TOKEN_VAR} does not look like an enroll token (et- followed by 32 characters)`);
        try {
            enrolled = await redeemEnroll(url, enrollToken, fetch);
        }
        catch (err) {
            if (err instanceof ConnectError)
                fail(err.message);
            throw err;
        }
        out(`enroll    token redeemed → ${enrolled.publicKey}${enrolled.keyName ? ` (${enrolled.keyName}${enrolled.org ? `, ${enrolled.org}` : ""})` : ""}`);
    }
    const publicKey = enrolled?.publicKey ??
        flagValue(args, "--public-key") ??
        process.env[PUBLIC_KEY_VAR] ??
        file?.publicKey ??
        projectEnv[PUBLIC_KEY_VAR] ??
        (url === undefined ? undefined : fail(`--public-key is required with a target URL (or ${PUBLIC_KEY_VAR} in the environment / ${CONFIG_FILE}), or an enroll token in ${ENROLL_TOKEN_VAR}`));
    const mode = modeFromArgs(args) ?? process.env.AGENT_TRACE_MODE ?? file?.mode ?? "stream";
    if (mode !== "stream" && mode !== "stop")
        fail(`bad AGENT_TRACE_MODE: ${mode} (stream | stop)`);
    const shell = (flagValue(args, "--shell") ?? (process.platform === "win32" ? "powershell" : "bash"));
    if (!SHELLS.includes(shell))
        fail(`bad --shell: ${shell} (${SHELLS.join(" | ")})`);
    const has = (s) => args.includes(s);
    const io = {
        out,
        secretKey: async () => enrolled?.secretKey ?? process.env[SECRET_KEY_VAR] ?? file?.secretKey ?? projectEnv[SECRET_KEY_VAR] ?? (await promptHidden(`${SECRET_KEY_VAR} (input hidden): `)),
        confirm: promptYesNo,
        run: (cmd, cmdArgs, cwd, env) => runWith(cmd, cmdArgs, env, cwd),
        read: readOptional,
        write: writeText,
        fetch,
        now: () => Date.now(),
    };
    try {
        await quickConnect({
            dir,
            url,
            publicKey,
            mode,
            agent: flagValue(args, "--agent") ?? file?.agent,
            entry: flagValue(args, "--entry"),
            python: flagValue(args, "--python"),
            noCode: has("--no-code"),
            noInstall: has("--no-install"),
            yes: has("--yes") || has("-y"),
            print: has("--print"),
            apply: flagValue(args, "--apply"),
            shell,
            registry: { npm: file?.npm, pypi: file?.pypi },
            enrolled: enrolled !== undefined,
        }, io);
    }
    catch (err) {
        if (err instanceof ConnectError)
            fail(err.message);
        throw err;
    }
}
/** `login` / `logout`: the RotaEngine key pair in ~/.rotaengine/rotaengine.env (src/login.ts). */
async function loginCommand(cmd, args) {
    const io = {
        out,
        env: process.env,
        home: homedir(),
        cwd: process.cwd(),
        promptSecret: promptHidden,
        ping: defaultPing,
        read: readIfExists,
        write: (path, text) => writeOwnerOnly(path, text),
    };
    try {
        if (cmd === "login")
            await login(args, io);
        else
            logout(args, io);
    }
    catch (err) {
        if (err instanceof LoginError)
            fail(err.message);
        throw err;
    }
}
async function connect(args) {
    const [target] = positional(args, CONNECT_FLAGS);
    if (target === undefined || QUICK_MARKERS.some((m) => args.includes(m)))
        return quickConnectCommand(args);
    if (target === "claude" || target === "cursor")
        return installHooks(target, false, flagValue(args, "--project"));
    if (!RUNTIMES.includes(target))
        fail(`connect needs a target: claude | cursor | ${RUNTIMES.join(" | ")}`);
    const runtime = target;
    const shell = (flagValue(args, "--shell") ?? (process.platform === "win32" ? "powershell" : "bash"));
    if (!SHELLS.includes(shell))
        fail(`bad --shell: ${shell} (${SHELLS.join(" | ")})`);
    const endpoint = flagValue(args, "--endpoint");
    const agent = flagValue(args, "--agent");
    const needsToken = runtime === "n8n" || endpoint !== undefined;
    const token = needsToken ? (collectorToken(true) ?? fail("could not create the collector token")) : undefined;
    const env = envBlock({ runtime, mode: modeFlag(args), root: ROOT, identity: identityFlags(args), ...(endpoint ? { endpoint } : {}), ...(token ? { token } : {}), ...(agent ? { agent } : {}) });
    const apply = flagValue(args, "--apply");
    if (apply) {
        const path = resolve(apply);
        const backup = applyDotenv(path, env);
        out(`wrote ${env.length} vars to ${path}${backup ? ` (backup: ${backup})` : ""}`);
    }
    out(renderEnv(maskSecrets(env), apply ? "dotenv" : shell));
    out(`
# ${hintFor(runtime)}`);
}
function init(args) {
    const path = join(loadConfig().home, "config.json");
    const identity = {};
    for (const [flag, field] of Object.entries(PROFILE_FLAGS)) {
        const v = flagValue(args, flag)?.trim();
        if (v)
            identity[field] = v;
    }
    const modeText = flagValue(args, "--mode");
    if (modeText !== undefined && modeText !== "stream" && modeText !== "stop")
        fail(`bad --mode: ${modeText} (stream | stop)`);
    const next = mergeProfile(readJsonFile(path), identity, modeText);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(next, null, 2)}
`);
    const id = configIdentity(path);
    out(`saved ${path}`);
    out(`  identity: ${id ? [id.orgName ?? id.orgId, id.accountName ?? id.accountId].filter(Boolean).join(" - ") : "none (falls back to the signed-in Claude account)"}`);
    out(`  mode:     ${loadConfig().mode}`);
    out(`
next: agent-trace ui   then   agent-trace run <your agent command>`);
}
async function run(args) {
    const { own, command } = splitRunArgs(args);
    if (command.length === 0)
        fail("usage: agent-trace run [--mode stream|stop] [--agent <name>] [--] <cmd> [args…]");
    const [cmd, ...cmdArgs] = command;
    const agent = flagValue(own, "--agent") ?? process.env.AGENT_TRACE_AGENT ?? projectAgentName(process.cwd(), (path) => (existsSync(path) ? readFileSync(path, "utf8") : undefined));
    const env = envBlock({ runtime: "node", mode: modeFlag(own), root: ROOT, identity: identityFlags(own), ...(process.env.NODE_OPTIONS ? { nodeOptions: process.env.NODE_OPTIONS } : {}), ...(agent ? { agent } : {}) });
    process.exitCode = await runWith(cmd, cmdArgs, env);
}
function status() {
    const cfg = loadConfig();
    out(`enabled: ${cfg.enabled}\nmode: ${cfg.mode}\nfileDir: ${cfg.fileDir}\nhome: ${cfg.home}\nhook: ${HOOK_SCRIPT}`);
    for (const [name, t] of Object.entries(TARGETS)) {
        const count = countOurHooks(readJsonFile(t.config), ours);
        out(`${name}: ${count > 0 ? `installed (${count} hooks)` : "not installed"} — ${t.config}`);
    }
    out(`cursor-plugin: ${existsSync(join(PLUGIN_DEST, "dist", "hook.mjs")) ? "installed" : "not installed"} — ${PLUGIN_DEST}`);
}
// ---------------------------------------------------------------- entry
async function main() {
    const [cmd, ...rest] = process.argv.slice(2);
    switch (cmd) {
        case "replay":
            return replay(rest);
        case "tree":
            return tree(rest);
        case "cat":
            return cat(rest);
        case "stats":
            return stats(rest);
        case "install":
        case "uninstall": {
            const target = rest[0];
            const remove = cmd === "uninstall";
            if (target === "cursor-plugin")
                return installPlugin(remove);
            if (target !== "claude" && target !== "cursor")
                fail(`${cmd} needs a target: claude | cursor | cursor-plugin`);
            return installHooks(target, remove, flagValue(rest, "--project"));
        }
        case "connect":
            return connect(rest);
        case "init":
            return init(rest);
        case "run":
            return run(rest);
        case "ui":
            return ui(rest);
        case "status":
            return status();
        case "keys":
            return keysCommand(rest);
        case "login":
        case "logout":
            return loginCommand(cmd, rest);
        case "setup":
        case "update":
        case "doctor": {
            const { runSetupCommand } = await import("./setupcli.js");
            process.exitCode = await runSetupCommand(cmd, rest);
            return;
        }
        default:
            out(USAGE);
    }
}
main().catch((err) => {
    process.stderr.write(`agent-trace: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
});
