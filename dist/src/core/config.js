import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
export function agentTraceHome() {
    return process.env.AGENT_TRACE_HOME ?? join(homedir(), ".agent-trace");
}
function readJson(path) {
    try {
        const parsed = JSON.parse(readFileSync(path, "utf8"));
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    }
    catch {
        return {};
    }
}
function text(...candidates) {
    for (const c of candidates)
        if (typeof c === "string" && c.trim() !== "")
            return c.trim();
    return undefined;
}
export function loadConfig() {
    const home = agentTraceHome();
    const own = readJson(join(home, "config.json"));
    const env = process.env;
    const mode = text(env.AGENT_TRACE_MODE, own.mode) === "stream" ? "stream" : "stop";
    const cfg = {
        enabled: !(env.AGENT_TRACE_DISABLED === "1" || own.enabled === false),
        mode,
        fileDir: text(env.AGENT_TRACE_FILE_DIR, own.fileDir) ?? join(home, "traces"),
        home,
    };
    return cfg;
}
