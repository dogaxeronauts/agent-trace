import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { projectAgentName } from "../connect.js";
import { patchInstalled, setDefaultAgent } from "./register.js";
import { loadProjectEnv } from "./remote.js";
/**
 * In-code, one-time integration for ESM agents:
 *
 *   import "@rotaengine/agent-trace/register";   // first line of the agent's entry file
 *
 * Every later `node agent.mjs` / `npm start` is traced, with no `agent-trace run`,
 * NODE_OPTIONS or .env. Importing register.js installs the dispatcher and the
 * load hook (for frameworks loaded later). Because a static import runs only
 * after the whole static graph is linked, the framework copies the app already
 * imported are patched here, before any of the app's own code runs: the
 * top-level await holds the importing module until patching is done.
 *
 * Target, keys, mode and identity come from AGENT_TRACE_* env, then the
 * project's `.env` (only AGENT_TRACE_* keys are read from it, never overriding
 * the environment), then `agent-trace init` (~/.agent-trace/config.json).
 * With AGENT_TRACE_URL set, traces go to the test UI or a RotaEngine API;
 * otherwise they are written in-process. The agent name defaults to the app's
 * package.json name.
 * AGENT_TRACE_DISABLED=1 turns it all off. Safe next to NODE_OPTIONS/`run`:
 * every step is idempotent, so nothing is traced twice.
 */
/** Folder holding the app's package.json, found from the entry script; else the cwd. */
export function appRoot(entry = process.argv[1], cwd = process.cwd()) {
    if (entry) {
        let dir;
        try {
            dir = dirname(realpathSync(entry));
        }
        catch {
            dir = dirname(entry);
        }
        for (;;) {
            if (existsSync(join(dir, "package.json")))
                return dir;
            const parent = dirname(dir);
            if (parent === dir)
                break;
            dir = parent;
        }
    }
    return cwd;
}
const root = appRoot();
loadProjectEnv(root);
if (process.env.AGENT_TRACE_DISABLED !== "1") {
    setDefaultAgent(projectAgentName(root, (path) => (existsSync(path) ? readFileSync(path, "utf8") : undefined)));
    await patchInstalled(root);
}
