import { readFileSync } from "node:fs";
import { join } from "node:path";

import { collectorToken } from "./wire.js";

/**
 * Where an agent ships its traces when it does not write to the sinks itself.
 * One resolution for every entry point (`agent-trace run`, the in-code
 * register, the n8n node), in this order:
 *
 *   1. AGENT_TRACE_URL + AGENT_TRACE_PUBLIC_KEY + AGENT_TRACE_SECRET_KEY
 *      → the test UI (`agent-trace ui`) or a RotaEngine API, e.g.
 *        https://musterirotaengine.sirket.com/agenttrace (the path is kept).
 *   2. AGENT_TRACE_ENDPOINT + AGENT_TRACE_TOKEN / collector.token (legacy).
 *   3. Nothing → in-process (.atf files), like the hooks.
 *
 * The secret never appears in an error message, a log line or `toString()`.
 */

export type RemoteAuth = { readonly kind: "basic"; readonly publicKey: string; readonly secretKey: string } | { readonly kind: "bearer"; readonly token: string };

export interface RemoteTarget {
  /** Base URL including any path prefix, without a trailing slash. */
  readonly url: string;
  readonly auth: RemoteAuth;
}

export const URL_VAR = "AGENT_TRACE_URL";
export const PUBLIC_KEY_VAR = "AGENT_TRACE_PUBLIC_KEY";
export const SECRET_KEY_VAR = "AGENT_TRACE_SECRET_KEY";
export const MODE_VAR = "AGENT_TRACE_MODE";
/** Where `agent-trace ui` (the local viewer and collector) listens by default. */
export const DEFAULT_UI_URL = "http://127.0.0.1:4319";

/** Every variable the SDK reads starts with this; nothing else is taken from a project's .env. */
export const ENV_PREFIX = "AGENT_TRACE_";

export class RemoteConfigError extends Error {
  override readonly name = "RemoteConfigError";
}

function present(v: string | undefined): string | undefined {
  const t = v?.trim();
  return t ? t : undefined;
}

/** Normalizes a base URL: http(s) only, no query/fragment, no trailing slash. Throws RemoteConfigError. */
export function normalizeBaseUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new RemoteConfigError(`${URL_VAR} is not a valid URL`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new RemoteConfigError(`${URL_VAR} must be http(s)`);
  if (u.username || u.password) throw new RemoteConfigError(`${URL_VAR} must not embed credentials; use ${PUBLIC_KEY_VAR}/${SECRET_KEY_VAR}`);
  u.search = "";
  u.hash = "";
  return u.href.replace(/\/+$/, "");
}

/** `{base}/{path}` keeping the base's path prefix: …/agenttrace + v1/turns → …/agenttrace/v1/turns. */
export function endpointUrl(base: string, path: "v1/turns" | "v2/batch" | "v1/ping" | "v1/enroll" | "v1/connect" | "v1/connect/poll" | "cli.tgz" | "install.sh" | "install.ps1"): URL {
  return new URL(path, base.endsWith("/") ? base : `${base}/`);
}

export function authorizationHeader(auth: RemoteAuth): string {
  return auth.kind === "basic" ? `Basic ${Buffer.from(`${auth.publicKey}:${auth.secretKey}`, "utf8").toString("base64")}` : `Bearer ${auth.token}`;
}

/** Safe to log: the public key and the base URL only. */
export function describeTarget(t: RemoteTarget): string {
  return t.auth.kind === "basic" ? `${t.url} (key ${t.auth.publicKey})` : `${t.url} (collector token)`;
}

export function resolveRemote(env: NodeJS.ProcessEnv = process.env): RemoteTarget | undefined {
  const url = present(env[URL_VAR]);
  if (url) {
    const publicKey = present(env[PUBLIC_KEY_VAR]);
    const secretKey = present(env[SECRET_KEY_VAR]);
    if (!publicKey || !secretKey) throw new RemoteConfigError(`${URL_VAR} is set but ${PUBLIC_KEY_VAR} and ${SECRET_KEY_VAR} are both required`);
    if (publicKey.includes(":")) throw new RemoteConfigError(`${PUBLIC_KEY_VAR} must not contain ':'`);
    return { url: normalizeBaseUrl(url), auth: { kind: "basic", publicKey, secretKey } };
  }
  const endpoint = present(env.AGENT_TRACE_ENDPOINT);
  if (!endpoint) return undefined;
  const fromEnv = present(env.AGENT_TRACE_TOKEN);
  const token = fromEnv && fromEnv.length >= 16 ? fromEnv : collectorToken(false);
  if (!token) throw new RemoteConfigError("AGENT_TRACE_ENDPOINT is set but no AGENT_TRACE_TOKEN / collector.token was found");
  return { url: normalizeBaseUrl(endpoint), auth: { kind: "bearer", token } };
}

const DOTENV_ENTRY = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/;

function unquote(raw: string): string {
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) return raw.slice(1, -1).replace(/\\(["\\nrt])/g, (_m, c: string) => ({ n: "\n", r: "\r", t: "\t" })[c] ?? c);
  if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) return raw.slice(1, -1);
  const hash = raw.search(/\s#/);
  return hash >= 0 ? raw.slice(0, hash).trimEnd() : raw;
}

/** Parses dotenv text, keeping only keys that start with one of `prefixes` (anything else is never read). */
export function parseDotenv(text: string, prefixes: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = DOTENV_ENTRY.exec(line);
    if (!m || !prefixes.some((p) => m[1]!.startsWith(p))) continue;
    out[m[1]!] = unquote(m[2]!);
  }
  return out;
}

/** Parses dotenv text, keeping only `AGENT_TRACE_*` keys (an app's other secrets are never read). */
export function parseAgentTraceDotenv(text: string): Record<string, string> {
  return parseDotenv(text, [ENV_PREFIX]);
}

/**
 * Copies `AGENT_TRACE_*` from `<root>/.env` into `env` without overriding what
 * is already set, so the agent does not depend on when (or whether) it loads
 * dotenv itself. Returns the keys it applied.
 */
export function loadProjectEnv(root: string, env: NodeJS.ProcessEnv = process.env, read: (path: string) => string | undefined = readOptional): string[] {
  const text = read(join(root, ".env"));
  if (text === undefined) return [];
  const applied: string[] = [];
  for (const [k, v] of Object.entries(parseAgentTraceDotenv(text))) {
    if (env[k] !== undefined) continue;
    env[k] = v;
    applied.push(k);
  }
  return applied;
}

function readOptional(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}
