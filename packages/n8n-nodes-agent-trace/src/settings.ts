import { createHash } from "node:crypto";

import type { DeliveryMode } from "../../../src/core/config.js";
import { toIdentity, type Identity } from "../../../src/format/atf.js";
import { envIdentity } from "../../../src/identity.js";
import { normalizeBaseUrl, RemoteConfigError, type RemoteTarget } from "../../../src/sdk/remote.js";

/**
 * Where and how one n8n execution is traced. Resolution order for every
 * field: the "Agent Trace API" credential → environment → default.
 *
 *   1. Trace URL + public key + secret key (AGENT_TRACE_URL / _PUBLIC_KEY /
 *      _SECRET_KEY): the test UI or a RotaEngine API, path prefix kept.
 *   2. Collector endpoint + token (AGENT_TRACE_ENDPOINT / _TOKEN), legacy.
 *   3. Neither: write locally like the hooks.
 *
 * Secrets are kept only in memory; they never appear in a log line, a trace,
 * an error message or a cache key (only a short hash does).
 */
export interface TraceSettings {
  mode: DeliveryMode;
  /** Remote target. Absent: write locally like the hooks. */
  target?: RemoteTarget;
  identity: Identity | null;
}

/** The node's "Delivery" option. */
export type ModeOption = "env" | DeliveryMode;

/** Fields of the `agentTraceApi` credential, as n8n hands them over. */
export interface CredentialFields {
  url?: unknown;
  publicKey?: unknown;
  secretKey?: unknown;
  endpoint?: unknown;
  token?: unknown;
  orgId?: unknown;
  orgName?: unknown;
  accountId?: unknown;
  accountName?: unknown;
}

export type SettingsResult = { ok: true; settings: TraceSettings } | { ok: false; reason: string };

/** Minimum length the collector accepts for a bearer token. */
const MIN_TOKEN = 16;

const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);

export function envMode(env: NodeJS.ProcessEnv = process.env): DeliveryMode {
  return text(env.AGENT_TRACE_MODE) === "stream" ? "stream" : "stop";
}

export function resolveMode(option: unknown, env: NodeJS.ProcessEnv = process.env): DeliveryMode {
  return option === "stream" || option === "stop" ? option : envMode(env);
}

function baseUrl(raw: string, what: string): string | { reason: string } {
  try {
    return normalizeBaseUrl(raw);
  } catch (err) {
    return { reason: err instanceof RemoteConfigError ? `the ${what} must be a valid http(s) URL without credentials` : `the ${what} is not a valid URL` };
  }
}

function resolveTarget(cred: CredentialFields | undefined, env: NodeJS.ProcessEnv): RemoteTarget | undefined | { reason: string } {
  const url = text(cred?.url) ?? text(env.AGENT_TRACE_URL);
  if (url !== undefined) {
    const publicKey = text(cred?.publicKey) ?? text(env.AGENT_TRACE_PUBLIC_KEY);
    const secretKey = text(cred?.secretKey) ?? text(env.AGENT_TRACE_SECRET_KEY);
    if (publicKey === undefined || secretKey === undefined) return { reason: "a trace URL is set but the public key and the secret key are both required" };
    if (publicKey.includes(":")) return { reason: "the public key must not contain ':'" };
    const base = baseUrl(url, "trace URL");
    return typeof base === "string" ? { url: base, auth: { kind: "basic", publicKey, secretKey } } : base;
  }
  const endpoint = text(cred?.endpoint) ?? text(env.AGENT_TRACE_ENDPOINT);
  if (endpoint === undefined) return undefined;
  const base = baseUrl(endpoint, "collector endpoint");
  if (typeof base !== "string") return base;
  const token = text(cred?.token) ?? text(env.AGENT_TRACE_TOKEN);
  if (token === undefined || token.length < MIN_TOKEN) return { reason: `a collector endpoint is set but no token of at least ${MIN_TOKEN} characters was given` };
  return { url: base, auth: { kind: "bearer", token } };
}

/**
 * Credential fields win; each identity field falls back to its
 * `AGENT_TRACE_ORG_ID` / `AGENT_TRACE_ORG` / `AGENT_TRACE_ACCOUNT_ID` /
 * `AGENT_TRACE_ACCOUNT` variable. The n8n server's own Claude login is never
 * read: a workflow server is not the person who owns the trace. With a
 * public/secret key pair the target stamps the identity from the key anyway.
 */
export function resolveSettings(mode: DeliveryMode, cred: CredentialFields | undefined, env: NodeJS.ProcessEnv = process.env): SettingsResult {
  const fromEnv = envIdentity(env);
  const identity = toIdentity({
    orgId: text(cred?.orgId) ?? fromEnv?.orgId,
    orgName: text(cred?.orgName) ?? fromEnv?.orgName,
    accountId: text(cred?.accountId) ?? fromEnv?.accountId,
    accountName: text(cred?.accountName) ?? fromEnv?.accountName,
  });
  const target = resolveTarget(cred, env);
  if (target !== undefined && "reason" in target) return { ok: false, reason: target.reason };
  return { ok: true, settings: target === undefined ? { mode, identity } : { mode, target, identity } };
}

/** Stable key for sharing tracers; holds a hash of the secret, never the secret. */
export function settingsKey(s: TraceSettings): string {
  const auth = s.target?.auth;
  const secret = auth === undefined ? undefined : auth.kind === "basic" ? `${auth.publicKey}:${auth.secretKey}` : auth.token;
  const secretHash = secret === undefined ? "-" : createHash("sha256").update(secret).digest("hex").slice(0, 16);
  return JSON.stringify([s.mode, s.target?.url ?? "local", secretHash, s.identity]);
}
