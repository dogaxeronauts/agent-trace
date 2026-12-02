import { existsSync, readFileSync, realpathSync } from "node:fs";
import * as nodeModule from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadConfig } from "../core/config.js";
import { AgentTraceCallbackHandler, installLangChain } from "../adapters/langchain.js";
import { MastraTracer, installMastra } from "../adapters/mastra.js";
import { OpenAIAgentsProcessor, installOpenAIAgents } from "../adapters/openai-agents.js";
import { VercelAITelemetry, installVercelAI } from "../adapters/vercel-ai.js";
import { Tracer, errorMessage } from "./tracer.js";
import { Outbox } from "./outbox.js";
import { describeTarget, loadProjectEnv, resolveRemote } from "./remote.js";
import { HttpTransport } from "./wire.js";
import { logLine } from "./session.js";
/** Module URL suffix → adapter id. Paths are matched with either slash. */
const TARGETS = [
    { id: "langchain-manager", pattern: /[\\/]@langchain[\\/]core[\\/]dist[\\/]callbacks[\\/]manager\.(?:c?js)$/ },
    { id: "openai-agents-core", pattern: /[\\/]@openai[\\/]agents-core[\\/]dist[\\/]index\.(?:m?js)$/ },
    { id: "vercel-ai", pattern: /[\\/]node_modules[\\/]ai[\\/]dist[\\/]index\.m?js$/ },
    { id: "mastra-agent", pattern: /[\\/]@mastra[\\/]core[\\/]dist[\\/]agent[\\/]index\.(?:c?js)$/ },
];
const HOOK = Symbol.for("agent-trace.hook");
const STATE = Symbol.for("agent-trace.state");
function state() {
    const g = globalThis;
    return (g[STATE] ??= { installed: new Set(), tracers: new Map() });
}
/**
 * The process-wide remote transport (see `resolveRemote`), or undefined for
 * in-process delivery. Snapshots the target does not take in time go to
 * `<home>/outbox` and are replayed by this process. Throws RemoteConfigError on
 * a half-configured target, so a typo is logged instead of silently writing locally.
 */
export function remoteTransport() {
    const s = state();
    if (s.transport === undefined) {
        const target = resolveRemote();
        if (target) {
            const cfg = loadConfig();
            const log = (line) => logLine(cfg, `remote ${line}`);
            s.transport = new HttpTransport(target, { outbox: new Outbox(join(cfg.home, "outbox")), log });
            log(`target ${describeTarget(target)} pid=${process.pid}`);
        }
        else {
            s.transport = null;
        }
    }
    return s.transport ?? undefined;
}
/** One tracer per agent name, shared by every adapter in the process. */
export function tracerFor(agent) {
    const s = state();
    const name = process.env.AGENT_TRACE_AGENT ?? s.defaultAgent ?? agent;
    let t = s.tracers.get(name);
    if (!t) {
        const tr = remoteTransport();
        t = new Tracer({ agent: name, ...(tr ? { transport: tr } : {}) });
        s.tracers.set(name, t);
    }
    return t;
}
const INSTALLERS = {
    "langchain-manager": (exports) => installLangChain(exports, langchainHandler()),
    "openai-agents-core": (exports) => installOpenAIAgents(exports, (oaProcessor ??= new OpenAIAgentsProcessor(tracerFor("openai-agents")))),
    "vercel-ai": (exports) => installVercelAI(exports, (vercelIntegration ??= new VercelAITelemetry(tracerFor("vercel-ai")))),
    "mastra-agent": (exports) => installMastra(exports, (mastraTracer ??= new MastraTracer(tracerFor("mastra")))),
};
let oaProcessor;
let vercelIntegration;
let mastraTracer;
let lcHandler;
function langchainHandler() {
    lcHandler ??= new AgentTraceCallbackHandler({ langgraph: tracerFor("langgraph"), langchain: tracerFor("langchain") });
    return lcHandler;
}
function dispatch(id, exports) {
    const s = state();
    try {
        const install = INSTALLERS[id];
        // Several copies of a framework (nested node_modules) each get patched once.
        if (install?.(exports)) {
            if (!s.installed.has(id))
                logLine(loadConfig(), `register ${id} installed pid=${process.pid}`);
            s.installed.add(id);
        }
    }
    catch (err) {
        logLine(loadConfig(), `register ${id} failed: ${errorMessage(err)}`);
    }
}
function sourceText(source, url) {
    if (typeof source === "string")
        return source;
    if (source instanceof Uint8Array)
        return Buffer.from(source).toString("utf8");
    if (source instanceof ArrayBuffer)
        return Buffer.from(source).toString("utf8");
    // CommonJS through the sync hooks may come back without a source.
    try {
        return readFileSync(fileURLToPath(url), "utf8");
    }
    catch {
        return undefined;
    }
}
function tail(id, url, format) {
    const call = `globalThis[Symbol.for("agent-trace.hook")]?.(${JSON.stringify(id)}`;
    if (format === "module")
        return `\n;import * as __agent_trace_self from ${JSON.stringify(url)};\n${call}, __agent_trace_self);\n`;
    return `\n;${call}, module.exports);\n`;
}
function installLoadHook() {
    const registerHooks = nodeModule.registerHooks;
    if (typeof registerHooks !== "function")
        return false;
    registerHooks({
        load(url, context, next) {
            const result = next(url, context);
            const target = TARGETS.find((t) => t.pattern.test(url.split("?")[0]));
            if (!target)
                return result;
            try {
                const format = result.format ?? (url.endsWith(".cjs") ? "commonjs" : "module");
                const src = sourceText(result.source, url);
                if (src === undefined)
                    return result;
                return { ...result, format, source: src + tail(target.id, url, format) };
            }
            catch {
                return result;
            }
        },
    });
    return true;
}
/** Framework entry the app imports → adapter id; what the eager patch loads. */
const EAGER = [
    ["langchain-manager", "@langchain/core/callbacks/manager"],
    ["openai-agents-core", "@openai/agents-core"],
    ["vercel-ai", "ai"],
    ["mastra-agent", "@mastra/core/agent"],
];
/** First target an `exports` entry yields for an ESM importer on Node, in the package's own key order. */
export function pickExportTarget(entry) {
    if (typeof entry === "string")
        return entry;
    if (Array.isArray(entry)) {
        for (const e of entry) {
            const hit = pickExportTarget(e);
            if (hit)
                return hit;
        }
        return undefined;
    }
    if (entry && typeof entry === "object") {
        for (const [cond, value] of Object.entries(entry)) {
            if (cond !== "node" && cond !== "import" && cond !== "default")
                continue;
            const hit = pickExportTarget(value);
            if (hit)
                return hit;
        }
    }
    return undefined;
}
/**
 * File an ESM `import(specifier)` from `baseDir` would load: the package is found
 * in the nearest node_modules (realpath, as Node keys modules), then its
 * `exports` map is read with ESM conditions. A CommonJS `require.resolve`
 * would pick `manager.cjs`, a separate instance from the one the app uses.
 */
export function resolveImport(specifier, baseDir) {
    const parts = specifier.split("/");
    const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
    const sub = `.${specifier.slice(name.length)}`;
    for (let dir = resolve(baseDir);;) {
        const pkgJson = join(dir, "node_modules", name, "package.json");
        if (existsSync(pkgJson)) {
            const root = realpathSync(dirname(pkgJson));
            const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
            if (pkg.exports === undefined)
                return nodeModule.createRequire(join(root, "package.json")).resolve(specifier);
            const exp = pkg.exports;
            const map = exp && typeof exp === "object" && !Array.isArray(exp) && Object.keys(exp).some((k) => k.startsWith(".")) ? exp : { ".": exp };
            const target = pickExportTarget(map[sub]);
            return target ? join(root, target) : undefined;
        }
        const parent = dirname(dir);
        if (parent === dir)
            return undefined;
        dir = parent;
    }
}
/**
 * Patches the framework copies already installed for the app at `baseDir`.
 * Needed when the static import graph was linked before the load hook existed
 * (`import "@rotaengine/agent-trace/register"` in code, Node < 22.15). Frameworks that are
 * not installed are skipped; installers are idempotent, so a copy the load hook
 * already saw is left as it is.
 */
export async function patchInstalled(baseDir) {
    const patched = [];
    for (const [id, specifier] of EAGER) {
        let file;
        try {
            file = resolveImport(specifier, baseDir);
        }
        catch {
            file = undefined;
        }
        if (!file)
            continue;
        try {
            dispatch(id, await import(pathToFileURL(file).href));
            if (state().installed.has(id))
                patched.push(id);
        }
        catch (err) {
            logLine(loadConfig(), `register ${id} eager import failed: ${errorMessage(err)}`);
        }
    }
    return patched;
}
/** Agent name used when AGENT_TRACE_AGENT is unset (the in-code entry sets the app's package name). */
export function setDefaultAgent(name) {
    if (name)
        state().defaultAgent ??= name;
}
/** Installs the dispatcher and load hook once per process; false when disabled or already active. */
export function activate() {
    const g = globalThis;
    if (g[HOOK])
        return false;
    // `agent-trace run` / NODE_OPTIONS start here, without auto.ts: the project's
    // AGENT_TRACE_* keys in ./.env (written by `connect`) must still apply.
    loadProjectEnv(process.cwd());
    if (process.env.AGENT_TRACE_DISABLED === "1")
        return false;
    g[HOOK] = dispatch;
    try {
        if (!installLoadHook())
            void patchInstalled(process.cwd());
    }
    catch (err) {
        logLine(loadConfig(), `register failed: ${errorMessage(err)}`);
    }
    return true;
}
activate();
