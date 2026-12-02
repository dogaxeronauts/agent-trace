import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Masker } from "./mask.js";
const ERROR_LIMIT = 200;
export function healthFile(home, agent) {
    return join(home, "status", `${agent.replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
}
/** Atomic (tmp file + rename). Never throws: health is a hint, it must not break the hook. */
export function recordHealth(home, agent, outcome, now = Date.now()) {
    try {
        const health = { at: now, ok: outcome.ok };
        if (!outcome.ok && outcome.error)
            health.error = new Masker().text(outcome.error).slice(0, ERROR_LIMIT);
        const path = healthFile(home, agent);
        mkdirSync(join(home, "status"), { recursive: true });
        const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
        writeFileSync(tmp, JSON.stringify(health));
        renameSync(tmp, path);
    }
    catch {
        // a status hint must never break the hook
    }
}
/** The last recorded outcome, or undefined when there is none or the file is unreadable. */
export function readHealth(home, agent) {
    try {
        const value = JSON.parse(readFileSync(healthFile(home, agent), "utf8"));
        if (!value || typeof value !== "object")
            return undefined;
        const v = value;
        if (typeof v["at"] !== "number" || typeof v["ok"] !== "boolean")
            return undefined;
        const health = { at: v["at"], ok: v["ok"] };
        if (typeof v["error"] === "string")
            health.error = v["error"];
        return health;
    }
    catch {
        return undefined;
    }
}
