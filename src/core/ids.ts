import { createHash } from "node:crypto";

import type { AgentKind } from "./model.js";

export function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Deterministic ids: the same turn always maps to the same trace id and every
 * observation inside it to the same span id. Re-exporting a turn (retry, spool
 * replay, manual backfill) therefore upserts in Langfuse instead of duplicating.
 */
export function traceIdFor(agent: AgentKind, sessionId: string, turnNumber: number): string {
  return sha256Hex(`${agent}:${sessionId}:${turnNumber}`).slice(0, 32);
}

export function spanIdFor(traceId: string, label: string): string {
  return sha256Hex(`${traceId}:${label}`).slice(0, 16);
}
