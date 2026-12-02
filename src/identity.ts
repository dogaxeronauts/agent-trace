import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { toIdentity, type Identity } from "./format/atf.js";

/**
 * Claude Code keeps the signed-in account in `~/.claude.json` (or
 * `$CLAUDE_CONFIG_DIR/.claude.json`) under `oauthAccount`. Only ids and
 * display names are taken: the e-mail address never enters a trace.
 */
export function claudeConfigPath(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const dir = env.CLAUDE_CONFIG_DIR;
  return dir ? join(dir, ".claude.json") : join(home, ".claude.json");
}

export function claudeIdentityFrom(config: unknown): Identity | null {
  if (config === null || typeof config !== "object") return null;
  const account = (config as Record<string, unknown>).oauthAccount;
  if (account === null || typeof account !== "object") return null;
  const a = account as Record<string, unknown>;
  return toIdentity({ orgId: a.organizationUuid, orgName: a.organizationName, accountId: a.accountUuid, accountName: a.displayName ?? a.fullName });
}

/** Never throws: a missing or unreadable config just means no identity (API-key logins have none). */
export function readClaudeIdentity(path: string = claudeConfigPath()): Identity | null {
  try {
    return claudeIdentityFrom(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return null;
  }
}

/**
 * Identity for SDK / collector agents: `AGENT_TRACE_ORG_ID`, `AGENT_TRACE_ORG`,
 * `AGENT_TRACE_ACCOUNT_ID`, `AGENT_TRACE_ACCOUNT`. When none is set, the
 * machine's signed-in Claude account is used (ids and names only).
 */
export function envIdentity(env: NodeJS.ProcessEnv = process.env): Identity | null {
  return toIdentity({ orgId: env.AGENT_TRACE_ORG_ID, orgName: env.AGENT_TRACE_ORG, accountId: env.AGENT_TRACE_ACCOUNT_ID, accountName: env.AGENT_TRACE_ACCOUNT });
}

/** The `identity` saved by `agent-trace init` in `~/.agent-trace/config.json`. Never throws. */
export function configIdentity(path: string): Identity | null {
  try {
    return toIdentity((JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown> | null)?.identity);
  } catch {
    return null;
  }
}

/**
 * Field by field: env var → `agent-trace init` profile → nothing. When neither
 * sets any field, the machine's signed-in Claude account is used.
 */
export function resolveIdentity(env: NodeJS.ProcessEnv = process.env, profilePath: string = join(env.AGENT_TRACE_HOME ?? join(homedir(), ".agent-trace"), "config.json")): Identity | null {
  const fromEnv = envIdentity(env);
  const saved = configIdentity(profilePath);
  if (!fromEnv && !saved) return readClaudeIdentity(claudeConfigPath(env));
  return toIdentity({
    orgId: fromEnv?.orgId ?? saved?.orgId,
    orgName: fromEnv?.orgName ?? saved?.orgName,
    accountId: fromEnv?.accountId ?? saved?.accountId,
    accountName: fromEnv?.accountName ?? saved?.accountName,
  });
}
