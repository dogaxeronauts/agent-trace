import { join, resolve } from "node:path";

import { KEY_VALUE, PUBLIC_PREFIX, saveKeyPair } from "./login.js";
import { ConnectError, ENROLL_TOKEN_VAR, type EnrolledKey, type PingResult } from "./quickconnect.js";
import { CONFIG_DIR, CONFIG_FILE, parseRotaConfig, removeEnvKeys, RotaConfigError, type RotaConfig } from "./rotaconfig.js";
import { normalizeBaseUrl, PUBLIC_KEY_VAR, RemoteConfigError, SECRET_KEY_VAR, URL_VAR, type RemoteTarget } from "./sdk/remote.js";
import { ENROLL_TOKEN } from "./server/enroll.js";

/**
 * The first part of `rota setup`: where traces go. Asked once, in the user's own
 * terminal, and remembered in rotaengine.env:
 *
 *   1. trace server URL        Enter = keep traces on this machine
 *   2. enroll token (hidden)   single-use, traded for a key pair
 *   3. otherwise               public key, then secret key (hidden)
 *
 * The pair is checked against the server before it is saved (an enroll token is
 * spent by the trade, so that pair is saved first and checked after). Tokens and
 * secrets are never printed and never taken as arguments. Without a terminal
 * (CI, an agent's tool call) nothing is asked and setup goes on as before.
 */

export class OnboardError extends Error {
  override readonly name = "OnboardError";
}

export type OnboardResult = "configured" | "saved" | "local" | "skipped";

export interface OnboardIO {
  out(line: string): void;
  env: Readonly<Record<string, string | undefined>>;
  home: string;
  cwd: string;
  /** False when stdin is not a terminal: nothing is asked. */
  interactive: boolean;
  /** One visible line, trimmed. */
  ask(question: string): Promise<string>;
  /** One line without echo, trimmed. */
  askSecret(question: string): Promise<string>;
  ping(target: RemoteTarget): Promise<PingResult>;
  enroll(url: string, token: string): Promise<EnrolledKey>;
  read(path: string): string | undefined;
  write(path: string, text: string): void;
}

const ATTEMPTS = 3;
const LOCAL_WORDS = new Set(["local", "none", "-"]);
const present = (v: string | undefined): string | undefined => (v === undefined || v.trim() === "" ? undefined : v.trim());

/** `--config <file>`, else ./rotaengine.env when it exists, else ~/.rotaengine/rotaengine.env (findRotaConfig's order). */
export function onboardConfigPath(flag: string | undefined, io: Pick<OnboardIO, "cwd" | "home" | "read">): string {
  if (flag !== undefined) return resolve(io.cwd, flag);
  const local = join(io.cwd, CONFIG_FILE);
  return io.read(local) !== undefined ? local : join(io.home, CONFIG_DIR, CONFIG_FILE);
}

function parse(path: string, text: string): RotaConfig {
  try {
    return parseRotaConfig(text, path);
  } catch (err) {
    if (err instanceof RotaConfigError) throw new OnboardError(`${path}: ${err.message}`);
    throw err;
  }
}

const hostOf = (url: string): string => new URL(url).host;

function describe(ping: PingResult): string {
  const who = [ping.org ? `org ${ping.org}` : undefined, ping.keyName ? `key ${ping.keyName}` : undefined].filter(Boolean).join(", ");
  return who ? ` (${who})` : "";
}

export async function onboard(io: OnboardIO, configFlag?: string): Promise<OnboardResult> {
  const envUrl = present(io.env[URL_VAR]);
  if (envUrl !== undefined && present(io.env[PUBLIC_KEY_VAR]) !== undefined && present(io.env[SECRET_KEY_VAR]) !== undefined) {
    io.out(`traces    → ${safeHost(envUrl)} (${URL_VAR} and keys from the environment)`);
    return "configured";
  }

  const path = onboardConfigPath(configFlag, io);
  const text = io.read(path) ?? "";
  const current = parse(path, text);
  if (current.url !== undefined && current.publicKey !== undefined && current.secretKey !== undefined) {
    io.out(`traces    → ${safeHost(current.url)} (saved key ${current.publicKey} in ${path}; \`rota trace login\` changes it)`);
    return "configured";
  }

  const knownUrl = envUrl ?? current.url;
  if (!io.interactive) {
    if (knownUrl === undefined) io.out("traces    stay on this machine; run `rota setup` in your own terminal to send them to a RotaEngine server");
    return "skipped";
  }

  io.out("Where should traces go? Your RotaEngine admin gives you the server URL and an enroll token (or a key pair).");
  const url = await askUrl(io, knownUrl);
  if (url === undefined) {
    if (current.url !== undefined) {
      io.write(path, removeEnvKeys(text, [URL_VAR, PUBLIC_KEY_VAR, SECRET_KEY_VAR]));
      io.out(`traces    stay on this machine (${URL_VAR} removed from ${path})`);
    } else {
      io.out("traces    stay on this machine; run `rota setup` again any time to add a server");
    }
    return "local";
  }

  const enrolled = await tryEnroll(io, url);
  if (enrolled !== undefined) {
    saveKeyPair(path, text, { url, publicKey: enrolled.publicKey, secretKey: enrolled.secretKey }, io.write);
    let check = "";
    try {
      check = describe(await io.ping({ url, auth: { kind: "basic", publicKey: enrolled.publicKey, secretKey: enrolled.secretKey } }));
    } catch (err) {
      if (!(err instanceof ConnectError)) throw err;
      io.out(`warn      the new key was saved but the check failed: ${err.message}`);
    }
    io.out(`ok        enrolled ${enrolled.publicKey} on ${hostOf(url)}${check}`);
    io.out(`saved     ${path}`);
    return "saved";
  }

  for (let attempt = 1; ; attempt++) {
    const publicKey = await io.ask(`Public key (${PUBLIC_PREFIX}…): `);
    if (!publicKey.startsWith(PUBLIC_PREFIX) || !KEY_VALUE.test(publicKey)) {
      retryOrFail(io, attempt, `the public key must look like ${PUBLIC_PREFIX}…`);
      continue;
    }
    const secretKey = await io.askSecret("Secret key (input hidden): ");
    if (!KEY_VALUE.test(secretKey)) {
      retryOrFail(io, attempt, "the secret key is empty or has characters a key never has");
      continue;
    }
    let ping: PingResult;
    try {
      ping = await io.ping({ url, auth: { kind: "basic", publicKey, secretKey } });
    } catch (err) {
      if (!(err instanceof ConnectError)) throw err;
      retryOrFail(io, attempt, err.message);
      continue;
    }
    saveKeyPair(path, text, { url, publicKey, secretKey }, io.write);
    io.out(`ok        ${publicKey} accepted by ${hostOf(url)}${describe(ping)}`);
    io.out(`saved     ${path}`);
    return "saved";
  }
}

/** The normalized URL, or undefined for "keep traces on this machine". */
async function askUrl(io: OnboardIO, known: string | undefined): Promise<string | undefined> {
  const hint = known !== undefined ? ` [${known}] (Enter = keep it, "local" = this machine only)` : " (Enter = keep traces on this machine)";
  for (let attempt = 1; ; attempt++) {
    const answer = await io.ask(`Trace server URL${hint}: `);
    if (LOCAL_WORDS.has(answer.toLowerCase())) return undefined;
    const raw = answer === "" ? known : answer;
    if (raw === undefined) return undefined;
    try {
      return normalizeBaseUrl(raw);
    } catch (err) {
      if (!(err instanceof RemoteConfigError)) throw err;
      retryOrFail(io, attempt, err.message.replace(URL_VAR, "the URL"));
    }
  }
}

/** A key pair from an enroll token, or undefined when the user has a key pair instead. */
async function tryEnroll(io: OnboardIO, url: string): Promise<EnrolledKey | undefined> {
  const fromEnv = present(io.env[ENROLL_TOKEN_VAR]);
  for (let attempt = 1; ; attempt++) {
    const token = fromEnv ?? (await io.askSecret("Enroll token (et-…, input hidden; Enter if you have a public/secret key pair): "));
    if (token === "") return undefined;
    if (!ENROLL_TOKEN.test(token)) {
      if (fromEnv !== undefined) throw new OnboardError(`${ENROLL_TOKEN_VAR} does not look like an enroll token (et- followed by 32 characters); nothing was saved`);
      retryOrFail(io, attempt, "that is not an enroll token (et- followed by 32 characters)");
      continue;
    }
    try {
      return await io.enroll(url, token);
    } catch (err) {
      if (!(err instanceof ConnectError)) throw err;
      if (fromEnv !== undefined) throw new OnboardError(`${err.message}; nothing was saved`);
      retryOrFail(io, attempt, err.message);
    }
  }
}

function retryOrFail(io: OnboardIO, attempt: number, message: string): void {
  if (attempt >= ATTEMPTS) throw new OnboardError(`${message}; nothing was saved (run \`rota setup\` again, or \`rota trace login\`)`);
  io.out(`error     ${message}; try again`);
}

function safeHost(url: string): string {
  try {
    return hostOf(normalizeBaseUrl(url));
  } catch {
    return "the configured server";
  }
}
