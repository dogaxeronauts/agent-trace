import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
/** A server upgraded to v2 is picked up within this long. */
export const V2_RECHECK_MS = 6 * 60 * 60 * 1000;
/** Per process: long-lived SDK transports. */
export class MemoryCapabilityStore {
    caps = {};
    load() {
        return { ...this.caps };
    }
    save(caps) {
        this.caps = { ...caps };
    }
}
const isRec = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
function sanitize(v) {
    if (!isRec(v))
        return {};
    const out = {};
    if (typeof v.v2 === "boolean")
        out.v2 = v.v2;
    if (typeof v.zstd === "boolean")
        out.zstd = v.zstd;
    if (typeof v.gzip === "boolean")
        out.gzip = v.gzip;
    if (typeof v.checkedAt === "number" && Number.isFinite(v.checkedAt))
        out.checkedAt = v.checkedAt;
    return out;
}
/**
 * Shared by short-lived processes (hooks): one JSON file, entries keyed by
 * target URL. Best effort: an unreadable file means "nothing known", a failed
 * save only costs one fallback round-trip next time.
 */
export class FileCapabilityStore {
    path;
    targetUrl;
    constructor(path, targetUrl) {
        this.path = path;
        this.targetUrl = targetUrl;
    }
    load() {
        return sanitize(this.readAll()[this.targetUrl]);
    }
    save(caps) {
        try {
            const all = this.readAll();
            all[this.targetUrl] = sanitize(caps);
            mkdirSync(dirname(this.path), { recursive: true });
            const tmp = `${this.path}.${process.pid}.tmp`;
            writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 });
            renameSync(tmp, this.path);
        }
        catch {
            // best effort, see class doc
        }
    }
    readAll() {
        try {
            const parsed = JSON.parse(readFileSync(this.path, "utf8"));
            return isRec(parsed) ? parsed : {};
        }
        catch {
            return {};
        }
    }
}
