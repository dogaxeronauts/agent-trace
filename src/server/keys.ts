import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";

import { toIdentity, type Identity } from "../format/atf.js";
import { OwnerJsonFile } from "./ownerfile.js";

/**
 * Ingest keys of the test UI, the reference implementation of the ingest API
 * (docs/ingest-api.md). A key is a public/secret pair:
 *
 *   pk-at-…  public: identifies the key, safe to log and show
 *   sk-at-…  secret: shown once at creation, stored only as sha256
 *
 * Every snapshot accepted with a key is stamped with the key's organization
 * and account, so a client can never write in another organization's name.
 * The store is a single owner-only JSON file; changes made by
 * `agent-trace keys …` are picked up by a running server on the next request.
 */

export interface KeyRecord {
  publicKey: string;
  /** sha256(secret), hex. */
  secretHash: string;
  name: string;
  orgId: string | null;
  orgName: string | null;
  accountId: string | null;
  accountName: string | null;
  createdAt: string;
  revokedAt: string | null;
}

export interface NewKey {
  name: string;
  orgId?: string | undefined;
  orgName?: string | undefined;
  accountId?: string | undefined;
  accountName?: string | undefined;
}

export interface CreatedKey {
  record: KeyRecord;
  /** Returned exactly once; never persisted. */
  secretKey: string;
}

export class KeyStoreError extends Error {
  override readonly name = "KeyStoreError";
}

const PUBLIC_PREFIX = "pk-at-";
const SECRET_PREFIX = "sk-at-";
const NAME = /^[\w.@ -]{1,64}$/u;

const sha256 = (s: string): Buffer => createHash("sha256").update(s, "utf8").digest();
const clean = (v: string | undefined): string | null => (v !== undefined && v.trim() !== "" ? v.trim() : null);

export function keyIdentity(k: KeyRecord): Identity | null {
  return toIdentity({ orgId: k.orgId, orgName: k.orgName, accountId: k.accountId, accountName: k.accountName });
}

/** Splits an `Authorization: Basic base64(pk:sk)` header; undefined if it is not one. */
export function parseBasic(header: string | undefined): { publicKey: string; secretKey: string } | undefined {
  const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header ?? "");
  if (!m) return undefined;
  const decoded = Buffer.from(m[1]!, "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  if (colon <= 0 || colon === decoded.length - 1) return undefined;
  return { publicKey: decoded.slice(0, colon), secretKey: decoded.slice(colon + 1) };
}

export class KeyStore {
  private records: KeyRecord[] = [];
  private readonly file: OwnerJsonFile<KeyRecord[]>;

  constructor(readonly path: string) {
    this.file = new OwnerJsonFile(path, () => [], (parsed) => {
      const keys = typeof parsed === "object" && parsed !== null ? (parsed as { keys?: unknown }).keys : undefined;
      if (!Array.isArray(keys)) throw new KeyStoreError(`key store ${path} has no "keys" array`);
      return keys.filter(isRecord);
    });
  }

  static at(home: string): KeyStore {
    return new KeyStore(join(home, "keys.json"));
  }

  list(): readonly KeyRecord[] {
    this.reload();
    return this.records;
  }

  create(input: NewKey): CreatedKey {
    const name = input.name.trim();
    if (!NAME.test(name)) throw new KeyStoreError("key name: 1-64 letters, digits, spaces, '.', '_', '-', '@'");
    this.reload();
    const secretKey = `${SECRET_PREFIX}${randomBytes(24).toString("base64url")}`;
    const record: KeyRecord = {
      publicKey: `${PUBLIC_PREFIX}${randomBytes(9).toString("base64url")}`,
      secretHash: sha256(secretKey).toString("hex"),
      name,
      orgId: clean(input.orgId),
      orgName: clean(input.orgName),
      accountId: clean(input.accountId),
      accountName: clean(input.accountName),
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };
    this.save([...this.records, record]);
    return { record, secretKey };
  }

  /** Marks the key revoked; false if no active key has that public key. */
  revoke(publicKey: string): boolean {
    this.reload();
    const i = this.records.findIndex((r) => r.publicKey === publicKey && r.revokedAt === null);
    if (i < 0) return false;
    const next = this.records.slice();
    next[i] = { ...next[i]!, revokedAt: new Date().toISOString() };
    this.save(next);
    return true;
  }

  /** The active key matching pk + sk, compared in constant time; undefined otherwise. */
  verify(publicKey: string, secretKey: string): KeyRecord | undefined {
    this.reload();
    const given = sha256(secretKey);
    const record = this.records.find((r) => r.publicKey === publicKey);
    const stored = record ? Buffer.from(record.secretHash, "hex") : sha256(`${SECRET_PREFIX}absent`);
    const match = stored.length === given.length && timingSafeEqual(stored, given);
    return match && record && record.revokedAt === null ? record : undefined;
  }

  private reload(): void {
    try {
      this.records = this.file.read();
    } catch (err) {
      if (err instanceof KeyStoreError) throw err;
      throw new KeyStoreError(`unreadable key store ${this.path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private save(records: KeyRecord[]): void {
    this.file.write(records, (keys) => ({ keys }));
    this.records = records;
  }
}

function isRecord(v: unknown): v is KeyRecord {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return typeof r.publicKey === "string" && typeof r.secretHash === "string" && /^[0-9a-f]{64}$/.test(r.secretHash) && typeof r.name === "string";
}
