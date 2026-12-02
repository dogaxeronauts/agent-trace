import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";

import { ConnectError, pingTarget, type PingResult } from "./quickconnect.js";
import { CONFIG_DIR, CONFIG_FILE, parseRotaConfig, removeEnvKeys, RotaConfigError, upsertEnv } from "./rotaconfig.js";
import { normalizeBaseUrl, PUBLIC_KEY_VAR, RemoteConfigError, SECRET_KEY_VAR, URL_VAR, type RemoteTarget } from "./sdk/remote.js";

/**
 * `rota trace login` / `rota trace logout`: store (or forget) the RotaEngine key
 * pair in `~/.rotaengine/rotaengine.env`, where every hook, plugin and SDK
 * already looks for it.
 *
 *   login   --url <base> --public-key pk-at-…   secret: AGENT_TRACE_SECRET_KEY or a hidden prompt
 *   logout                                      removes the key lines, keeps the URL
 *
 * The secret is never an argument (shell history, process lists), never
 * printed, and written only after the server accepted the pair. The file is
 * replaced atomically and is owner-only on POSIX.
 */

export class LoginError extends Error {
  override readonly name = "LoginError";
}

export interface LoginIO {
  out(line: string): void;
  env: Readonly<Record<string, string | undefined>>;
  home: string;
  cwd: string;
  /** Reads one line without echo; rejects when there is no terminal to ask on. */
  promptSecret(question: string): Promise<string>;
  ping(target: RemoteTarget): Promise<PingResult>;
  read(path: string): string | undefined;
  /** Replaces the file atomically, owner-only. */
  write(path: string, text: string): void;
}

const VALUE_FLAGS = ["--url", "--public-key", "--config"] as const;
type ValueFlag = (typeof VALUE_FLAGS)[number];
const SECRET_FLAGS = new Set(["--secret-key", "--secret", "--sk"]);
export const PUBLIC_PREFIX = "pk-at-";
export const KEY_VALUE = /^[A-Za-z0-9._~\-]{8,256}$/;

/** Flag values by name; rejects secrets on the command line, unknown flags and stray words. */
export function parseLoginArgs(command: "login" | "logout", args: readonly string[]): Partial<Record<ValueFlag, string>> {
  const allowed: readonly string[] = command === "login" ? VALUE_FLAGS : ["--config"];
  const values: Partial<Record<ValueFlag, string>> = {};
  for (let i = 0; i < args.length; i++) {
    const raw = args[i]!;
    const eq = raw.indexOf("=");
    const flag = raw.startsWith("--") && eq > 0 ? raw.slice(0, eq) : raw;
    if (SECRET_FLAGS.has(flag)) throw new LoginError(`the secret key is never taken as an argument (shell history); set ${SECRET_KEY_VAR} in the environment or type it at the hidden prompt`);
    if (!flag.startsWith("-")) throw new LoginError(`unexpected argument ${flag}; ${command} takes only flags`);
    if (!allowed.includes(flag)) throw new LoginError(`unknown flag ${flag} for ${command}`);
    const value = eq > 0 && flag !== raw ? raw.slice(eq + 1) : args[++i];
    if (value === undefined || value === "" || value.startsWith("--")) throw new LoginError(`${flag} needs a value`);
    if (values[flag as ValueFlag] !== undefined) throw new LoginError(`${flag} given twice`);
    values[flag as ValueFlag] = value;
  }
  return values;
}

/** `--config <file>` (relative to cwd) or the per-user `~/.rotaengine/rotaengine.env`. */
export function loginConfigPath(flag: string | undefined, io: Pick<LoginIO, "home" | "cwd">): string {
  return flag !== undefined ? resolve(io.cwd, flag) : join(io.home, CONFIG_DIR, CONFIG_FILE);
}

const present = (v: string | undefined): string | undefined => (v === undefined || v.trim() === "" ? undefined : v.trim());

function readConfig(path: string, io: LoginIO): { text: string; url: string | undefined; publicKey: string | undefined } {
  const text = io.read(path) ?? "";
  try {
    const parsed = parseRotaConfig(text, path);
    return { text, url: parsed.url, publicKey: parsed.publicKey };
  } catch (err) {
    if (err instanceof RotaConfigError) throw new LoginError(`${path}: ${err.message}`);
    throw err;
  }
}

export async function login(args: readonly string[], io: LoginIO): Promise<void> {
  const flags = parseLoginArgs("login", args);
  const path = loginConfigPath(flags["--config"], io);
  const current = readConfig(path, io);

  const rawUrl = flags["--url"] ?? present(io.env[URL_VAR]) ?? current.url;
  if (rawUrl === undefined) throw new LoginError(`--url is required (the RotaEngine trace server, e.g. https://rotaengine.sirket.com/agenttrace), or ${URL_VAR} in the environment / ${path}`);
  let url: string;
  try {
    url = normalizeBaseUrl(rawUrl);
  } catch (err) {
    if (err instanceof RemoteConfigError) throw new LoginError(err.message.replace(URL_VAR, "--url"));
    throw err;
  }

  const publicKey = flags["--public-key"] ?? present(io.env[PUBLIC_KEY_VAR]) ?? current.publicKey;
  if (publicKey === undefined) throw new LoginError(`--public-key is required (${PUBLIC_PREFIX}…, from your RotaEngine admin)`);
  if (!publicKey.startsWith(PUBLIC_PREFIX) || !KEY_VALUE.test(publicKey)) throw new LoginError(`--public-key must look like ${PUBLIC_PREFIX}…`);

  const fromEnv = present(io.env[SECRET_KEY_VAR]);
  let secretKey: string;
  try {
    secretKey = (fromEnv ?? (await io.promptSecret(`${SECRET_KEY_VAR} for ${publicKey} (input hidden): `))).trim();
  } catch (err) {
    if (err instanceof LoginError) throw err;
    throw new LoginError(`${SECRET_KEY_VAR} is not set and there is no terminal to ask on; run \`rota trace login\` in your own terminal (never paste the secret key into an agent chat)`);
  }
  if (secretKey === "") throw new LoginError("no secret key entered; nothing was saved");
  if (!KEY_VALUE.test(secretKey)) throw new LoginError(`${SECRET_KEY_VAR} has characters a key never has; nothing was saved`);

  let ping: PingResult;
  try {
    ping = await io.ping({ url, auth: { kind: "basic", publicKey, secretKey } });
  } catch (err) {
    if (err instanceof ConnectError) throw new LoginError(`${err.message}; nothing was saved`);
    throw err;
  }

  saveKeyPair(path, current.text, { url, publicKey, secretKey }, io.write);

  const who = [ping.org ? `org ${ping.org}` : undefined, ping.keyName ? `key ${ping.keyName}` : undefined].filter(Boolean).join(", ");
  io.out(`ok        ${publicKey} accepted by ${new URL(url).host}${who ? ` (${who})` : ""}`);
  io.out(`saved     ${path}  (${URL_VAR}, ${PUBLIC_KEY_VAR}, ${SECRET_KEY_VAR})`);
  if (ping.viewer) io.out(`view      ${url}`);
  io.out("next      restart your coding agent; `rota doctor` checks every agent");
}

/** Writes URL + key pair into `text` (other lines kept) and replaces `path` with it. */
export function saveKeyPair(path: string, text: string, pair: { url: string; publicKey: string; secretKey: string }, write: LoginIO["write"]): void {
  let next: string;
  try {
    next = upsertEnv(text, [
      [URL_VAR, pair.url],
      [PUBLIC_KEY_VAR, pair.publicKey],
      [SECRET_KEY_VAR, pair.secretKey],
    ]);
  } catch (err) {
    if (err instanceof RotaConfigError) throw new LoginError(err.message);
    throw err;
  }
  write(path, next);
}

export function logout(args: readonly string[], io: Pick<LoginIO, "out" | "home" | "cwd" | "read" | "write">): void {
  const flags = parseLoginArgs("logout", args);
  const path = loginConfigPath(flags["--config"], io);
  const text = io.read(path);
  const next = text === undefined ? undefined : removeEnvKeys(text, [PUBLIC_KEY_VAR, SECRET_KEY_VAR]);
  if (text === undefined || next === text) {
    io.out(`nothing to remove: no key in ${path}`);
    return;
  }
  io.write(path, next!);
  io.out(`removed   ${PUBLIC_KEY_VAR}, ${SECRET_KEY_VAR} from ${path} (${URL_VAR} kept); traces stay local until you log in again`);
}

// ---------------------------------------------------------------- real machine

/** The file, or undefined when it does not exist; other read errors are reported by code only. */
export function readIfExists(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new LoginError(`cannot read ${path}: ${(err as NodeJS.ErrnoException).code ?? String(err)}`);
  }
}

/**
 * Writes `text` to a temp file next to `path` (created owner-only, never an
 * existing file) and renames it over `path`, so a crash leaves either the old
 * or the new file, never half of one.
 */
export function writeOwnerOnly(path: string, text: string, platform: NodeJS.Platform = process.platform): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw new LoginError(`cannot write ${path}: ${(err as NodeJS.ErrnoException).code ?? String(err)}`);
  }
  if (platform !== "win32") chmodSync(path, 0o600);
}

export const defaultPing = (target: RemoteTarget): Promise<PingResult> => pingTarget(target, fetch);
