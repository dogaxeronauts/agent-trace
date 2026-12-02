import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Read tokens for the package registry.
 *
 *   npm  sends `Authorization: Bearer <token>` (`//host/:_authToken=` in .npmrc)
 *   pip  sends `Authorization: Basic base64(<any user>:<token>)`
 *
 * Only sha256 digests are kept in memory and every candidate is compared against
 * every digest in constant time. Tokens are never logged.
 */
export class AuthConfigError extends Error {
  override readonly name = "AuthConfigError";
}

export interface Authorizer {
  /** True when the request may read. */
  allows(authorization: string | undefined): boolean;
  readonly anonymous: boolean;
}

export const MIN_TOKEN_LENGTH = 24;

const sha256 = (text: string): Buffer => createHash("sha256").update(text, "utf8").digest();

/** The secret a client presented, from a Bearer or Basic header; undefined otherwise. */
export function presentedSecret(authorization: string | undefined): string | undefined {
  if (!authorization) return undefined;
  const m = /^(Bearer|Basic)\s+(\S+)\s*$/i.exec(authorization);
  if (!m) return undefined;
  if (m[1]!.toLowerCase() === "bearer") return m[2];
  const decoded = Buffer.from(m[2]!, "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  return colon === -1 ? undefined : decoded.slice(colon + 1);
}

/** Parses a tokens file: one token per line, `#` comments and blank lines ignored. */
export function parseTokens(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));
}

export class TokenAuth implements Authorizer {
  private readonly digests: readonly Buffer[];

  private constructor(tokens: readonly string[], readonly anonymous: boolean) {
    this.digests = tokens.map(sha256);
  }

  static anonymousAccess(): TokenAuth {
    return new TokenAuth([], true);
  }

  static fromTokens(tokens: readonly string[]): TokenAuth {
    if (tokens.length === 0) throw new AuthConfigError("no read token configured: set REGISTRY_TOKEN or mount REGISTRY_TOKENS_FILE (or REGISTRY_ALLOW_ANONYMOUS=1)");
    for (const [i, t] of tokens.entries()) {
      if (t.length < MIN_TOKEN_LENGTH) throw new AuthConfigError(`token #${i + 1} is shorter than ${MIN_TOKEN_LENGTH} characters`);
      if (/[\s:]/.test(t)) throw new AuthConfigError(`token #${i + 1} contains whitespace or ':'`);
    }
    return new TokenAuth([...new Set(tokens)], false);
  }

  allows(authorization: string | undefined): boolean {
    if (this.anonymous) return true;
    const secret = presentedSecret(authorization);
    if (secret === undefined) return false;
    const candidate = sha256(secret);
    let ok = false;
    for (const d of this.digests) ok = timingSafeEqual(candidate, d) || ok;
    return ok;
  }
}
