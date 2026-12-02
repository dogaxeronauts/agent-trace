import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
/**
 * The agents' hook config files (`~/.claude/settings.json`, `~/.cursor/hooks.json`):
 * reading them, finding the entries agent-trace added, and writing them back
 * with a backup. Shared by `agent-trace install` and `rota setup` / `rota doctor`.
 */
export class HookConfigError extends Error {
    name = "HookConfigError";
}
/** Exactly this installation's hook script. */
export function scriptMatcher(hookScript) {
    return (command) => command.includes(hookScript);
}
/**
 * Any `agent-trace install` hook, whichever copy of the package wrote it (a
 * global install, a checkout, an older version): `…agent-trace…/dist/src/hook.js`.
 */
export function legacyMatcher(hookScript) {
    const legacy = /agent-trace[^"']*[\\/]dist[\\/]src[\\/]hook\.js/i;
    return (command) => command.includes(hookScript) || legacy.test(command);
}
export function isOurHook(entry, matches) {
    const cmds = [entry.command, ...(Array.isArray(entry.hooks) ? entry.hooks : []).map((h) => h?.command)];
    return cmds.some((c) => typeof c === "string" && matches(c));
}
export function hooksOf(config) {
    const hooks = config["hooks"];
    return (hooks && typeof hooks === "object" && !Array.isArray(hooks) ? hooks : {});
}
export function countOurHooks(config, matches) {
    return Object.values(hooksOf(config))
        .filter(Array.isArray)
        .flat()
        .filter((e) => isOurHook(e, matches)).length;
}
/** A copy of `hooks` without our entries; events left empty are dropped. */
export function withoutOurHooks(hooks, matches) {
    const out = {};
    for (const [event, entries] of Object.entries(hooks)) {
        if (!Array.isArray(entries)) {
            out[event] = entries;
            continue;
        }
        const kept = entries.filter((e) => !isOurHook(e, matches));
        if (kept.length > 0)
            out[event] = kept;
    }
    return out;
}
/** `{}` for a missing file; a file that is not a JSON object is never modified. */
export function readJsonObject(path) {
    if (!existsSync(path))
        return {};
    let value;
    try {
        value = JSON.parse(readFileSync(path, "utf8"));
    }
    catch {
        throw new HookConfigError(`${path} is not valid JSON; refusing to modify it`);
    }
    if (typeof value !== "object" || value === null || Array.isArray(value))
        throw new HookConfigError(`${path} is not a JSON object; refusing to modify it`);
    return value;
}
/** Writes pretty JSON, copying an existing file to `<path>.bak-agent-trace-<ms>` first. Returns the backup path. */
export function writeJsonWithBackup(path, data, now = Date.now()) {
    mkdirSync(dirname(path), { recursive: true });
    let backup;
    if (existsSync(path)) {
        backup = `${path}.bak-agent-trace-${now}`;
        copyFileSync(path, backup);
    }
    writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
    return backup;
}
/** Removes our entries from one config file. Returns how many were removed and the backup, or 0 without touching the file. */
export function removeOurHooks(path, matches) {
    const config = readJsonObject(path);
    const removed = countOurHooks(config, matches);
    if (removed === 0)
        return { removed, backup: undefined };
    config["hooks"] = withoutOurHooks(hooksOf(config), matches);
    return { removed, backup: writeJsonWithBackup(path, config) };
}
