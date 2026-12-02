import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
const MAX_ATTEMPTS = 3;
const REQUEST_TIMEOUT_MS = 10_000;
/** POSTs gzip'd OTLP JSON to Langfuse; anything that still fails is spooled for the next run. */
export class LangfuseExporter {
    spoolDir;
    endpoint;
    auth;
    constructor(cfg, spoolDir) {
        this.spoolDir = spoolDir;
        this.endpoint = `${cfg.baseUrl}/api/public/otel/v1/traces`;
        this.auth = `Basic ${Buffer.from(`${cfg.publicKey}:${cfg.secretKey}`).toString("base64")}`;
    }
    async send(requests) {
        const started = performance.now();
        const result = { requests: 0, spans: 0, rawBytes: 0, wireBytes: 0, ms: 0, spooled: 0, errors: [] };
        for (const req of requests) {
            const gz = gzipSync(req.body);
            result.rawBytes += Buffer.byteLength(req.body);
            result.wireBytes += gz.length;
            try {
                await this.post(gz);
                result.requests++;
                result.spans += req.spanCount;
            }
            catch (err) {
                spool(this.spoolDir, gz);
                result.spooled++;
                result.errors.push(err instanceof Error ? err.message : String(err));
            }
        }
        result.ms = performance.now() - started;
        return result;
    }
    /** Re-sends spooled bodies; deterministic ids make a duplicate delivery an upsert. */
    async flushSpool() {
        let sent = 0;
        let left = 0;
        for (const file of listSpool(this.spoolDir)) {
            const path = join(this.spoolDir, file);
            try {
                await this.post(readFileSync(path));
                rmSync(path, { force: true });
                sent++;
            }
            catch {
                left++;
            }
        }
        return { sent, left };
    }
    async post(gz) {
        for (let attempt = 1;; attempt++) {
            const res = await fetch(this.endpoint, {
                method: "POST",
                headers: {
                    Authorization: this.auth,
                    "Content-Type": "application/json",
                    "Content-Encoding": "gzip",
                    "x-langfuse-ingestion-version": "4",
                },
                body: gz,
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
            if (res.ok) {
                await res.arrayBuffer();
                return;
            }
            const retryable = res.status === 429 || res.status >= 500;
            const detail = (await res.text()).slice(0, 300);
            if (!retryable || attempt >= MAX_ATTEMPTS)
                throw new Error(`Langfuse OTLP ${res.status}: ${detail}`);
            const retryAfter = Number(res.headers.get("retry-after"));
            const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 5_000) : 250 * 2 ** attempt;
            await new Promise((r) => setTimeout(r, waitMs));
        }
    }
}
/** Writes request bodies to disk instead of sending them (inspection, benchmarks, tests). */
export class FileExporter {
    dir;
    seq = 0;
    constructor(dir) {
        this.dir = dir;
        mkdirSync(dir, { recursive: true });
    }
    async send(requests) {
        const started = performance.now();
        const result = { requests: 0, spans: 0, rawBytes: 0, wireBytes: 0, ms: 0, spooled: 0, errors: [] };
        for (const req of requests) {
            const gz = gzipSync(req.body);
            writeFileSync(join(this.dir, `${Date.now()}-${process.pid}-${this.seq++}.json`), req.body);
            result.requests++;
            result.spans += req.spanCount;
            result.rawBytes += Buffer.byteLength(req.body);
            result.wireBytes += gz.length;
        }
        result.ms = performance.now() - started;
        return result;
    }
}
function spool(dir, gz) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.json.gz`), gz);
}
function listSpool(dir) {
    try {
        return readdirSync(dir).filter((f) => f.endsWith(".json.gz")).sort();
    }
    catch {
        return [];
    }
}
export function createExporter(cfg) {
    if (cfg.dryRunDir)
        return new FileExporter(cfg.dryRunDir);
    if (!cfg.publicKey || !cfg.secretKey) {
        throw new Error("Langfuse credentials missing: set LANGFUSE_PUBLIC_KEY/LANGFUSE_SECRET_KEY or ~/.agent-trace/config.json");
    }
    return new LangfuseExporter({ publicKey: cfg.publicKey, secretKey: cfg.secretKey, baseUrl: cfg.baseUrl }, join(cfg.home, "spool"));
}
