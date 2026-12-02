import { readFileSync } from "node:fs";
import { join } from "node:path";
/**
 * What `agent-trace setup` remembers about each agent's status line in
 * `<traceHome>/statusline.json`, read by the status line script and by setup.
 */
export const OUR_STATUSLINE = /agent-trace[\\/]+bin[\\/]+statusline\.mjs/i;
export function statusLineStateFile(traceHome) {
    return join(traceHome, "statusline.json");
}
export function readStatusLineState(traceHome) {
    try {
        const value = JSON.parse(readFileSync(statusLineStateFile(traceHome), "utf8"));
        return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    }
    catch {
        return {};
    }
}
/** The command of a saved `statusLine`, unless it is missing or (by mistake) ours, which would loop. */
export function previousCommand(saved) {
    const prev = saved?.previous;
    if (!prev || typeof prev !== "object")
        return undefined;
    const command = prev["command"];
    return typeof command === "string" && command.trim() && !OUR_STATUSLINE.test(command) ? command : undefined;
}
