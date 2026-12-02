import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { shipTurns } from "./deliver.js";
import { findRotaConfig, loadRotaConfig } from "./rotaconfig.js";
import { forgetTrace } from "./ship.js";
import { traceIdFor } from "./core/ids.js";
import { FileCapabilityStore } from "./sdk/capabilities.js";
import { Outbox } from "./sdk/outbox.js";
import { parseAgentTraceDotenv, PUBLIC_KEY_VAR, resolveRemote, SECRET_KEY_VAR, URL_VAR, describeTarget } from "./sdk/remote.js";
import { HttpTransport } from "./sdk/wire.js";
const VARS = [URL_VAR, PUBLIC_KEY_VAR, SECRET_KEY_VAR, "AGENT_TRACE_ENDPOINT", "AGENT_TRACE_TOKEN"];
function readOptional(path) {
    try {
        return readFileSync(path, "utf8");
    }
    catch {
        return undefined;
    }
}
/** Merges the target variables from every source (env wins), then validates them once. */
export function resolveHookTarget(input) {
    const env = input.env ?? process.env;
    const read = input.read ?? readOptional;
    const merged = {};
    const layers = [env];
    const dotenv = read(join(input.cwd, ".env"));
    if (dotenv !== undefined)
        layers.push(parseAgentTraceDotenv(dotenv));
    let problem;
    try {
        const path = findRotaConfig({ cwd: input.cwd, home: input.home ?? homedir() }, (p) => read(p) !== undefined);
        if (path) {
            const rc = loadRotaConfig(path, () => undefined, (p) => read(p) ?? "");
            layers.push({ [URL_VAR]: rc.url, [PUBLIC_KEY_VAR]: rc.publicKey, [SECRET_KEY_VAR]: rc.secretKey });
        }
    }
    catch (err) {
        problem = err instanceof Error ? err.message : String(err);
    }
    for (const name of VARS) {
        for (const layer of layers) {
            const v = layer[name]?.trim();
            if (v) {
                merged[name] = v;
                break;
            }
        }
    }
    try {
        return { target: resolveRemote(merged), problem };
    }
    catch (err) {
        return { target: undefined, problem: err instanceof Error ? err.message : String(err) };
    }
}
/** The hook's local delivery: projection diff → `.atf` files (unchanged behaviour). */
export function fileDelivery(cfg) {
    return {
        stateHome: cfg.home,
        describe: "file",
        ship: (store, state, agent, sessionId, turns) => shipTurns(cfg, store, state, agent, sessionId, turns),
    };
}
/** Hooks block the agent while they run: short timeouts, few retries, a bounded replay. */
export const HOOK_TRANSPORT = { timeoutMs: 2_500, attempts: 2, backoffMs: 200 };
export const HOOK_REPLAY_BUDGET_MS = 2_000;
export function turnKey(turn) {
    return `turn-${turn.turnNumber}`;
}
export function toDraft(turn) {
    const { agent: _agent, sessionId: _sessionId, turnNumber: _turnNumber, ...draft } = turn;
    return draft;
}
export function remoteDelivery(cfg, target, opts = {}) {
    const capabilities = new FileCapabilityStore(join(cfg.home, "remote", "capabilities.json"), target.url);
    const transport = new HttpTransport(target, { ...HOOK_TRANSPORT, ...opts, outbox: new Outbox(join(cfg.home, "outbox")), replayEveryMs: 0, capabilities });
    const describe = `remote ${describeTarget(target)}`;
    return {
        // Kept apart from `sessions/`: a collector on this machine (`agent-trace ui`) numbers
        // the same sessions in its own store, and the two must never share a lock or a state file.
        stateHome: join(cfg.home, "remote"),
        describe,
        async ship(_store, state, agent, sessionId, turns) {
            const t0 = performance.now();
            // Older turns first, so the target sees them in order.
            await transport.replay(HOOK_REPLAY_BUDGET_MS);
            let sent = 0;
            let spooled = 0;
            let unchanged = 0;
            const failed = [];
            for (const turn of turns) {
                try {
                    const r = await transport.shipTurn(agent, sessionId, turnKey(turn), turn, state.ship);
                    if (r.outcome === "spooled")
                        spooled++;
                    else if (r.outcome === "unchanged")
                        unchanged++;
                    else
                        sent++;
                }
                catch (err) {
                    // A final 4xx (400/413/415): the target will never take this turn.
                    failed.push(err instanceof Error ? err.message : String(err));
                }
                // A closed turn's spans never change again; a spooled one is replayed whole.
                if (turn.closed)
                    forgetTrace(state.ship, traceIdFor(agent, sessionId, turn.turnNumber));
            }
            const summary = [
                `sink=${describe}`,
                `turns=${turns.length}`,
                `sent=${sent}`,
                spooled ? `spooled=${spooled}` : "",
                unchanged ? `unchanged=${unchanged}` : "",
                failed.length ? `rejected=${failed.length} (${failed[0]})` : "",
                `total=${(performance.now() - t0).toFixed(1)}ms`,
            ]
                .filter(Boolean)
                .join(" ");
            return { summary };
        },
    };
}
/** Remote when a target is fully configured, otherwise the local files; `problem` is for the hook log. */
export function hookDelivery(cfg, cwd, opts = {}) {
    const { target, problem } = resolveHookTarget({ cwd });
    return { delivery: target ? remoteDelivery(cfg, target, opts) : fileDelivery(cfg), problem };
}
