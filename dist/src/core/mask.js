/**
 * Secret masking: the only transformation applied to captured data. Runs on
 * every string before it is hashed, stored or sent, and counts what it hid so
 * a trace shows that it was altered.
 */
const SECRET_PATTERNS = [
    /\b(?:sk|pk)-lf-[0-9a-zA-Z-]{8,}\b/g, // Langfuse
    /\bsk-ant-[0-9A-Za-z_-]{16,}\b/g, // Anthropic
    /\bsk-(?:proj-)?[0-9A-Za-z_-]{20,}\b/g, // OpenAI-style
    /\bgh[pousr]_[0-9A-Za-z]{30,}\b/g, // GitHub
    /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
    /\bxox[abprs]-[0-9A-Za-z-]{10,}\b/g, // Slack
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];
export const REDACTED = "[REDACTED]";
export class Masker {
    /** Number of secrets replaced so far. */
    count = 0;
    text(value) {
        let out = value;
        for (const re of SECRET_PATTERNS) {
            re.lastIndex = 0;
            if (!re.test(out))
                continue;
            re.lastIndex = 0;
            out = out.replace(re, () => {
                this.count++;
                return REDACTED;
            });
        }
        return out;
    }
    /** Deep copy with every string (keys included) masked. */
    deep(value) {
        return this.walk(value);
    }
    walk(value) {
        if (typeof value === "string")
            return this.text(value);
        if (Array.isArray(value))
            return value.map((v) => this.walk(v));
        if (value !== null && typeof value === "object") {
            const out = {};
            for (const [k, v] of Object.entries(value))
                out[this.text(k)] = this.walk(v);
            return out;
        }
        return value;
    }
}
