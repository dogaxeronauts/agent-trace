import { sha256Hex } from "./ids.js";
export const DEFAULT_SHAPER_OPTIONS = {
    dedupMinChars: 1024,
    maxChars: 20_000,
    maxEntries: 4096,
};
const SECRET_PATTERNS = [
    /\b(?:sk|pk)-lf-[0-9a-zA-Z-]{8,}\b/g, // Langfuse
    /\bsk-ant-[0-9A-Za-z_-]{16,}\b/g, // Anthropic
    /\bsk-(?:proj-)?[0-9A-Za-z_-]{20,}\b/g, // OpenAI-style
    /\bgh[pousr]_[0-9A-Za-z]{30,}\b/g, // GitHub
    /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
    /\bxox[abprs]-[0-9A-Za-z-]{10,}\b/g, // Slack
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];
export class PayloadShaper {
    seen;
    opts;
    stats = { strings: 0, dedupHits: 0, bytesIn: 0, bytesOut: 0, masked: 0, clipped: 0 };
    constructor(seen = [], opts = {}) {
        this.opts = { ...DEFAULT_SHAPER_OPTIONS, ...opts };
        this.seen = new Map(seen);
    }
    /** Returns a shaped deep copy; `location` is recorded for first occurrences. */
    shape(value, location) {
        if (typeof value === "string")
            return this.shapeString(value, location);
        if (Array.isArray(value))
            return value.map((v) => this.shape(v, location));
        if (value && typeof value === "object") {
            const out = {};
            for (const [k, v] of Object.entries(value))
                out[k] = this.shape(v, location);
            return out;
        }
        return value;
    }
    /** Remembered hashes, ready to persist in session state. */
    entries() {
        return [...this.seen.entries()];
    }
    shapeString(raw, location) {
        this.stats.strings++;
        this.stats.bytesIn += raw.length;
        const masked = this.mask(raw);
        let out = masked;
        if (masked.length >= this.opts.dedupMinChars) {
            const hash = sha256Hex(masked).slice(0, 16);
            const first = this.seen.get(hash);
            if (first !== undefined && first !== location) {
                this.stats.dedupHits++;
                out = `⟪dup ${hash} · ${formatSize(masked.length)} · first seen in ${first}⟫`;
            }
            else if (first === undefined) {
                this.remember(hash, location);
            }
        }
        if (out.length > this.opts.maxChars) {
            this.stats.clipped++;
            out = clipHeadTail(out, this.opts.maxChars);
        }
        this.stats.bytesOut += out.length;
        return out;
    }
    mask(value) {
        let out = value;
        for (const re of SECRET_PATTERNS) {
            out = out.replace(re, () => {
                this.stats.masked++;
                return "[REDACTED]";
            });
        }
        return out;
    }
    remember(hash, location) {
        this.seen.set(hash, location);
        while (this.seen.size > this.opts.maxEntries) {
            const oldest = this.seen.keys().next().value;
            if (oldest === undefined)
                break;
            this.seen.delete(oldest);
        }
    }
}
/** Keeps 70% head and 30% tail: errors and final results usually live at the end. */
export function clipHeadTail(value, maxChars) {
    if (value.length <= maxChars)
        return value;
    const head = Math.floor(maxChars * 0.7);
    const tail = maxChars - head;
    const dropped = value.length - head - tail;
    return `${value.slice(0, head)}\n…[${dropped} chars clipped]…\n${value.slice(value.length - tail)}`;
}
function formatSize(chars) {
    return chars >= 1024 ? `${(chars / 1024).toFixed(1)} KB` : `${chars} B`;
}
