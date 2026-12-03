import { readFileSync } from "node:fs";
import { join } from "node:path";
import { collectorToken } from "./wire.js";
export const URL_VAR = "AGENT_TRACE_URL";
export const PUBLIC_KEY_VAR = "AGENT_TRACE_PUBLIC_KEY";
export const SECRET_KEY_VAR = "AGENT_TRACE_SECRET_KEY";
export const MODE_VAR = "AGENT_TRACE_MODE";
/** Where `agent-trace ui` (the local viewer and collector) listens by default. */
export const DEFAULT_UI_URL = "http://127.0.0.1:4319";
/** Every variable the SDK reads starts with this; nothing else is taken from a project's .env. */
export const ENV_PREFIX = "AGENT_TRACE_";
export class RemoteConfigError extends Error {
    name = "RemoteConfigError";
}
function present(v) {
    const t = v?.trim();
    return t ? t : undefined;
}
/** Normalizes a base URL: http(s) only, no query/fragment, no trailing slash. Throws RemoteConfigError. */
export function normalizeBaseUrl(raw) {
    let u;
    try {
        u = new URL(raw.trim());
    }
    catch {
        throw new RemoteConfigError(`${URL_VAR} is not a valid URL`);
    }
    if (u.protocol !== "http:" && u.protocol !== "https:")
        throw new RemoteConfigError(`${URL_VAR} must be http(s)`);
    if (u.username || u.password)
        throw new RemoteConfigError(`${URL_VAR} must not embed credentials; use ${PUBLIC_KEY_VAR}/${SECRET_KEY_VAR}`);
    u.search = "";
    u.hash = "";
    return u.href.replace(/\/+$/, "");
}
/** `{base}/{path}` keeping the base's path prefix: …/agenttrace + v1/turns → …/agenttrace/v1/turns. */
export function endpointUrl(base, path) {
    return new URL(path, base.endsWith("/") ? base : `${base}/`);
}
export function authorizationHeader(auth) {
    return auth.kind === "basic" ? `Basic ${Buffer.from(`${auth.publicKey}:${auth.secretKey}`, "utf8").toString("base64")}` : `Bearer ${auth.token}`;
}
/** Safe to log: the public key and the base URL only. */
export function describeTarget(t) {
    return t.auth.kind === "basic" ? `${t.url} (key ${t.auth.publicKey})` : `${t.url} (collector token)`;
}
export function resolveRemote(env = process.env) {
    const url = present(env[URL_VAR]);
    if (url) {
        const publicKey = present(env[PUBLIC_KEY_VAR]);
        const secretKey = present(env[SECRET_KEY_VAR]);
        if (!publicKey || !secretKey)
            throw new RemoteConfigError(`${URL_VAR} is set but ${PUBLIC_KEY_VAR} and ${SECRET_KEY_VAR} are both required`);
        if (publicKey.includes(":"))
            throw new RemoteConfigError(`${PUBLIC_KEY_VAR} must not contain ':'`);
        return { url: normalizeBaseUrl(url), auth: { kind: "basic", publicKey, secretKey } };
    }
    const endpoint = present(env.AGENT_TRACE_ENDPOINT);
    if (!endpoint)
        return undefined;
    const fromEnv = present(env.AGENT_TRACE_TOKEN);
    const token = fromEnv && fromEnv.length >= 16 ? fromEnv : collectorToken(false);
    if (!token)
        throw new RemoteConfigError("AGENT_TRACE_ENDPOINT is set but no AGENT_TRACE_TOKEN / collector.token was found");
    return { url: normalizeBaseUrl(endpoint), auth: { kind: "bearer", token } };
}
const DOTENV_ENTRY = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/;
function unquote(raw) {
    if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2)
        return raw.slice(1, -1).replace(/\\(["\\nrt])/g, (_m, c) => ({ n: "\n", r: "\r", t: "\t" })[c] ?? c);
    if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2)
        return raw.slice(1, -1);
    const hash = raw.search(/\s#/);
    return hash >= 0 ? raw.slice(0, hash).trimEnd() : raw;
}
/** Parses dotenv text, keeping only keys that start with one of `prefixes` (anything else is never read). */
export function parseDotenv(text, prefixes) {
    const out = {};
    for (const line of text.split(/\r?\n/)) {
        const m = DOTENV_ENTRY.exec(line);
        if (!m || !prefixes.some((p) => m[1].startsWith(p)))
            continue;
        out[m[1]] = unquote(m[2]);
    }
    return out;
}
/** Parses dotenv text, keeping only `AGENT_TRACE_*` keys (an app's other secrets are never read). */
export function parseAgentTraceDotenv(text) {
    return parseDotenv(text, [ENV_PREFIX]);
}
/**
 * Copies `AGENT_TRACE_*` from `<root>/.env` into `env` without overriding what
 * is already set, so the agent does not depend on when (or whether) it loads
 * dotenv itself. Returns the keys it applied.
 */
export function loadProjectEnv(root, env = process.env, read = readOptional) {
    const text = read(join(root, ".env"));
    if (text === undefined)
        return [];
    const applied = [];
    for (const [k, v] of Object.entries(parseAgentTraceDotenv(text))) {
        if (env[k] !== undefined)
            continue;
        env[k] = v;
        applied.push(k);
    }
    return applied;
}
function readOptional(path) {
    try {
        return readFileSync(path, "utf8");
    }
    catch {
        return undefined;
    }
}
