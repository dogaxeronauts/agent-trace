import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";

import type { KeyRecord, KeyStore } from "./keys.js";
import { OwnerJsonFile } from "./ownerfile.js";

/**
 * One-time enroll tokens: the credential an install one-liner carries.
 *
 *   et-…  192 random bits, single use, short-lived (15 min by default)
 *
 * An admin mints one with `agent-trace keys enroll`. The agent machine trades
 * it once at POST /v1/enroll for a new ingest key pair (docs/ingest-api.md).
 * Only sha256(token) is stored. Every failure (unknown, expired, already used)
 * returns the same error, so a caller cannot tell which tokens exist.
 */

export interface EnrollRecord {
  /** sha256(token), hex. */
  tokenHash: string;
  /** Name of the key the token creates. */
  name: string;
  orgId: string | null;
  orgName: string | null;
  accountId: string | null;
  accountName: string | null;
  createdAt: string;
  expiresAt: string;
  usedAt: string | null;
  /** Public key created on redemption. */
  publicKey: string | null;
}

export interface NewEnroll {
  name: string;
  orgId?: string | undefined;
  orgName?: string | undefined;
  accountId?: string | undefined;
  accountName?: string | undefined;
  ttlMs?: number | undefined;
}

export interface CreatedEnroll {
  /** Returned exactly once; never persisted. */
  token: string;
  expiresAt: string;
}

export interface RedeemedEnroll {
  key: KeyRecord;
  /** Returned exactly once; never persisted. */
  secretKey: string;
}

export class EnrollError extends Error {
  override readonly name = "EnrollError";
}

export const ENROLL_PREFIX = "et-";
export const ENROLL_TOKEN = /^et-[A-Za-z0-9_-]{32}$/;
export const DEFAULT_ENROLL_TTL_MS = 15 * 60_000;
export const MAX_ENROLL_TTL_MS = 24 * 60 * 60_000;
export const INVALID_ENROLL = "invalid or expired enroll token";
/** Used and expired records are kept this long for audit, then dropped. */
const RETAIN_MS = 24 * 60 * 60_000;
const NAME = /^[\w.@ -]{1,64}$/u;

const sha256 = (s: string): Buffer => createHash("sha256").update(s, "utf8").digest();
const clean = (v: string | undefined): string | null => (v !== undefined && v.trim() !== "" ? v.trim() : null);

/** "15m", "2h", "90s", "1d" → milliseconds; undefined if malformed. */
export function parseDuration(raw: string): number | undefined {
  const m = /^(\d{1,6})(s|m|h|d)$/.exec(raw.trim());
  if (!m) return undefined;
  const unit = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "s" | "m" | "h" | "d"];
  return Number(m[1]) * unit;
}

export class EnrollStore {
  private readonly file: OwnerJsonFile<EnrollRecord[]>;

  constructor(
    readonly path: string,
    private readonly now: () => number = Date.now,
  ) {
    this.file = new OwnerJsonFile(path, () => [], parseRecords(path));
  }

  static at(home: string, now?: () => number): EnrollStore {
    return new EnrollStore(join(home, "enroll.json"), now);
  }

  list(): readonly EnrollRecord[] {
    return this.file.read();
  }

  create(input: NewEnroll): CreatedEnroll {
    const name = input.name.trim();
    if (!NAME.test(name)) throw new EnrollError("key name: 1-64 letters, digits, spaces, '.', '_', '-', '@'");
    const ttl = input.ttlMs ?? DEFAULT_ENROLL_TTL_MS;
    if (!Number.isInteger(ttl) || ttl < 60_000 || ttl > MAX_ENROLL_TTL_MS) throw new EnrollError("ttl: between 1m and 24h");
    const token = `${ENROLL_PREFIX}${randomBytes(24).toString("base64url")}`;
    const now = this.now();
    const expiresAt = new Date(now + ttl).toISOString();
    const record: EnrollRecord = {
      tokenHash: sha256(token).toString("hex"),
      name,
      orgId: clean(input.orgId),
      orgName: clean(input.orgName),
      accountId: clean(input.accountId),
      accountName: clean(input.accountName),
      createdAt: new Date(now).toISOString(),
      expiresAt,
      usedAt: null,
      publicKey: null,
    };
    this.save([...this.retained(now, this.file.read()), record]);
    return { token, expiresAt };
  }

  /**
   * Trades a token for a new key pair. The token is marked used before the
   * key is created, so a crash in between burns the token instead of letting
   * it mint a second key.
   */
  redeem(token: string, keys: KeyStore): RedeemedEnroll {
    if (!ENROLL_TOKEN.test(token)) throw new EnrollError(INVALID_ENROLL);
    const now = this.now();
    const records = this.file.read();
    const given = sha256(token);
    let index = -1;
    records.forEach((r, i) => {
      const stored = Buffer.from(r.tokenHash, "hex");
      if (stored.length === given.length && timingSafeEqual(stored, given)) index = i;
    });
    const record = records[index];
    if (record === undefined || record.usedAt !== null || Date.parse(record.expiresAt) <= now) throw new EnrollError(INVALID_ENROLL);

    const next = records.slice();
    next[index] = { ...record, usedAt: new Date(now).toISOString() };
    this.save(next);

    const created = keys.create({
      name: record.name,
      orgId: record.orgId ?? undefined,
      orgName: record.orgName ?? undefined,
      accountId: record.accountId ?? undefined,
      accountName: record.accountName ?? undefined,
    });
    next[index] = { ...next[index]!, publicKey: created.record.publicKey };
    this.save(this.retained(now, next));
    return { key: created.record, secretKey: created.secretKey };
  }

  private save(records: EnrollRecord[]): void {
    this.file.write(records, (tokens) => ({ tokens }));
  }

  /** Drops records that closed (used or expired) more than RETAIN_MS ago. */
  private retained(now: number, records: readonly EnrollRecord[]): EnrollRecord[] {
    return records.filter((r) => {
      const closedAt = Date.parse(r.usedAt ?? r.expiresAt);
      return closedAt > now || now - closedAt < RETAIN_MS;
    });
  }
}

function parseRecords(path: string): (raw: unknown) => EnrollRecord[] {
  return (raw) => {
    const tokens = typeof raw === "object" && raw !== null ? (raw as { tokens?: unknown }).tokens : undefined;
    if (!Array.isArray(tokens)) throw new EnrollError(`enroll store ${path} has no "tokens" array`);
    return tokens.filter(isRecord);
  };
}

function isRecord(v: unknown): v is EnrollRecord {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.tokenHash === "string" &&
    /^[0-9a-f]{64}$/.test(r.tokenHash) &&
    typeof r.name === "string" &&
    typeof r.expiresAt === "string" &&
    (r.usedAt === null || typeof r.usedAt === "string")
  );
}
