import { join } from "node:path";
import { readHealth } from "./core/health.js";
import { resolveHookTarget } from "./hookremote.js";
import { Outbox } from "./sdk/outbox.js";
const NAME = "Rota Trace";
/** "local" or the target's host. */
export function targetLabel(input) {
    const resolved = resolveHookTarget({ cwd: input.cwd, ...(input.env ? { env: input.env } : {}), ...(input.home ? { home: input.home } : {}) });
    if (!resolved.target)
        return "yerel";
    try {
        return new URL(resolved.target.url).host;
    }
    catch {
        return "remote";
    }
}
export function traceStatus(input) {
    if (!input.cfg.enabled)
        return { state: "off", text: `○ ${NAME} kapalı` };
    const health = readHealth(input.cfg.home, input.agent);
    if (health && !health.ok)
        return { state: "error", text: `● ${NAME} hata · hook.log` };
    const label = targetLabel(input);
    if (label !== "yerel") {
        const waiting = new Outbox(join(input.cfg.home, "outbox")).pending().length;
        if (waiting > 0)
            return { state: "pending", text: `● ${NAME} · ${waiting} bekliyor` };
    }
    return { state: "active", text: `● ${NAME} aktif · ${label}` };
}
const COLOUR = { active: "\x1b[32m", pending: "\x1b[33m", error: "\x1b[33m", off: "\x1b[90m" };
export function colourise(status) {
    return `${COLOUR[status.state]}${status.text}\x1b[0m`;
}
