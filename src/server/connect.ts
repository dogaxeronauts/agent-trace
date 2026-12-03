import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

import { ownerToken } from "../sdk/wire.js";
import type { KeyStore } from "./keys.js";

/**
 * Connect requests: a machine asks for a key, an admin approves it in the trace
 * UI, the key lands on the machine. Nobody copies a token or a secret.
 *
 *   machine  POST /v1/connect        → deviceCode (its own secret) + userCode (shown on screen)
 *   admin    approves the userCode   → a key pair is created
 *   machine  POST /v1/connect/poll   → the pair, exactly once
 *
 * State lives in memory only: a pending request and an approved, not yet
 * collected secret never touch the disk, and a restart forgets them. Only
 * sha256(deviceCode) is held. An approved key that is never collected is revoked
 * when the request expires, so no orphan keys are left behind.
 */

export const CONNECT_TTL_MS = 10 * 60_000;
export const CONNECT_POLL_INTERVAL_S = 2;
export const MAX_PENDING_CONNECTS = 50;
export const INVALID_CONNECT = "invalid or expired connect request";
export const DEVICE_CODE = /^dc-[A-Za-z0-9_-]{32}$/;
/** Eight characters, no 0/O/1/I/L, grouped 4-4: easy to read out loud. */
export const USER_CODE = /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/;
const USER_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const NAME = /^[\w.@ -]{1,64}$/u;

export class ConnectRequestError extends Error {
  override readonly name = "ConnectRequestError";
}

export interface StartedConnect {
  /** The machine's own secret for polling; returned once, only its hash is kept. */
  deviceCode: string;
  userCode: string;
  expiresAt: string;
  interval: number;
}

/** What an admin sees: never the device code, never a secret. */
export interface PendingConnect {
  userCode: string;
  name: string;
  from: string;
  createdAt: string;
  expiresAt: string;
}

export interface ApprovedConnect {
  publicKey: string;
  /** Handed to the machine exactly once; never logged. */
  secretKey: string;
  org: string | null;
  keyName: string;
}

export type PollResult = { status: "pending" } | { status: "denied" } | { status: "approved"; key: ApprovedConnect } | { status: "invalid" };

interface Request extends PendingConnect {
  deviceHash: Buffer;
  expiresMs: number;
  state: "pending" | "denied" | "approved";
  key: ApprovedConnect | undefined;
}

const sha256 = (s: string): Buffer => createHash("sha256").update(s, "utf8").digest();

/** A key name from whatever the machine sent: letters, digits and . _ - @ space, at most 64. */
export function connectName(raw: unknown): string {
  const cleaned = (typeof raw === "string" ? raw : "")
    .replace(/[^\w.@ -]/gu, "-")
    .trim()
    .slice(0, 64)
    .trim();
  return NAME.test(cleaned) ? cleaned : "unnamed machine";
}

function userCode(): string {
  let code = "";
  for (let i = 0; i < 8; i++) code += USER_ALPHABET[randomInt(USER_ALPHABET.length)];
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

export class ConnectStore {
  private readonly requests: Request[] = [];

  constructor(
    private readonly keys: KeyStore,
    private readonly now: () => number = Date.now,
    private readonly ttlMs: number = CONNECT_TTL_MS,
  ) {}

  start(name: unknown, from: string): StartedConnect {
    this.sweep();
    if (this.requests.filter((r) => r.state === "pending").length >= MAX_PENDING_CONNECTS) throw new ConnectRequestError("too many pending connect requests; try again later");
    const deviceCode = `dc-${randomBytes(24).toString("base64url")}`;
    let code = userCode();
    while (this.requests.some((r) => r.userCode === code)) code = userCode();
    const now = this.now();
    const expiresMs = now + this.ttlMs;
    const request: Request = {
      userCode: code,
      name: connectName(name),
      from: from.slice(0, 64),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(expiresMs).toISOString(),
      deviceHash: sha256(deviceCode),
      expiresMs,
      state: "pending",
      key: undefined,
    };
    this.requests.push(request);
    return { deviceCode, userCode: code, expiresAt: request.expiresAt, interval: CONNECT_POLL_INTERVAL_S };
  }

  /** The machine's poll. An approved key is returned once and the request is dropped. */
  poll(deviceCode: unknown): PollResult {
    this.sweep();
    if (typeof deviceCode !== "string" || !DEVICE_CODE.test(deviceCode)) return { status: "invalid" };
    const given = sha256(deviceCode);
    let found: Request | undefined;
    for (const r of this.requests) if (timingSafeEqual(r.deviceHash, given)) found = r;
    if (found === undefined) return { status: "invalid" };
    if (found.state === "pending") return { status: "pending" };
    const { state, key } = found; // drop() clears the key, so read it first
    this.drop(found);
    if (state === "denied" || key === undefined) return { status: "denied" };
    return { status: "approved", key };
  }

  /** Pending requests, oldest first. */
  list(): PendingConnect[] {
    this.sweep();
    return this.requests
      .filter((r) => r.state === "pending")
      .map(({ userCode: code, name, from, createdAt, expiresAt }) => ({ userCode: code, name, from, createdAt, expiresAt }));
  }

  /** Creates the key for a pending request; the machine collects it on its next poll. */
  approve(code: unknown): { publicKey: string; name: string } {
    const request = this.pending(code);
    const created = this.keys.create({ name: request.name });
    request.state = "approved";
    request.key = { publicKey: created.record.publicKey, secretKey: created.secretKey, org: created.record.orgName ?? created.record.orgId, keyName: created.record.name };
    return { publicKey: created.record.publicKey, name: request.name };
  }

  deny(code: unknown): { name: string } {
    const request = this.pending(code);
    request.state = "denied";
    return { name: request.name };
  }

  private pending(code: unknown): Request {
    this.sweep();
    const normalized = typeof code === "string" ? code.trim().toUpperCase() : "";
    const request = USER_CODE.test(normalized) ? this.requests.find((r) => r.userCode === normalized && r.state === "pending") : undefined;
    if (request === undefined) throw new ConnectRequestError(INVALID_CONNECT);
    return request;
  }

  /** Drops expired requests; an approved key nobody collected is revoked. */
  private sweep(): void {
    const now = this.now();
    for (const r of [...this.requests]) {
      if (r.expiresMs > now) continue;
      if (r.state === "approved" && r.key !== undefined) this.keys.revoke(r.key.publicKey);
      this.drop(r);
    }
  }

  private drop(request: Request): void {
    const i = this.requests.indexOf(request);
    if (i >= 0) this.requests.splice(i, 1);
    request.key = undefined;
  }
}

/** The admin token file in ~/.agent-trace: whoever can read it may approve connect requests. */
export const ADMIN_TOKEN_FILE = "admin-token";

/** `~/.agent-trace/admin-token`, created owner-only on first use when `create`. */
export function adminToken(create = false): string | undefined {
  return ownerToken(ADMIN_TOKEN_FILE, create);
}
