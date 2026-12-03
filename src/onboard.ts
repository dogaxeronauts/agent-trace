import { join, resolve } from "node:path";

import { KEY_VALUE, PUBLIC_PREFIX, saveKeyPair } from "./login.js";
import { ConnectError, ConnectUnsupportedError, ENROLL_TOKEN_VAR, type ApprovalPoll, type EnrolledKey, type PingResult, type StartedApproval } from "./quickconnect.js";
import { CONFIG_DIR, CONFIG_FILE, parseRotaConfig, removeEnvKeys, RotaConfigError, type RotaConfig } from "./rotaconfig.js";
import { DEFAULT_UI_URL, normalizeBaseUrl, PUBLIC_KEY_VAR, RemoteConfigError, SECRET_KEY_VAR, URL_VAR, type RemoteTarget } from "./sdk/remote.js";
import { ENROLL_TOKEN } from "./server/enroll.js";

/**
 * The first part of `rota setup`: where traces go. Asked once, in the user's own
 * terminal, and remembered in rotaengine.env:
 *
 *   1. trace server URL        Enter = just you: traces stay on this machine
 *   2. a server on this host   setup creates the key itself (same user, same files)
 *   3. a team server           Enter = show a code the admin approves in the trace UI;
 *                              or an enroll token (et-…); or "key" for a key pair
 *
 * A key pair that is typed in is checked against the server before it is saved; a
 * handed-over pair (approval, enroll token) is saved first, since it exists only
 * once, and checked after. Tokens and secrets are never printed and never taken as
 * arguments. Without a terminal (CI, an agent's tool call) nothing is asked.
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
  /** What the admin sees next to the approval code, e.g. "ada@laptop". */
  clientName: string;
  /** A key pair from this machine's own key store (only for a server on this host). */
  createLocalKey(name: string): { publicKey: string; secretKey: string };
  revokeLocalKey(publicKey: string): void;
  startApproval(url: string, name: string): Promise<StartedApproval>;
  pollApproval(url: string, deviceCode: string): Promise<ApprovalPoll>;
  sleep(ms: number): Promise<void>;
  read(path: string): string | undefined;
  write(path: string, text: string): void;
}

const ATTEMPTS = 3;
const KEY_WORDS = new Set(["key", "keys", "pair"]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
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

  io.out("Where should traces go?");
  io.out("  · Just you, on this machine: press Enter. Traces stay here; view them with `rota trace ui`.");
  io.out("  · A team server: paste its URL (ask whoever runs it).");
  const url = await askUrl(io, knownUrl);
  if (url === undefined) {
    if (current.url !== undefined) {
      io.write(path, removeEnvKeys(text, [URL_VAR, PUBLIC_KEY_VAR, SECRET_KEY_VAR]));
      io.out(`traces    stay on this machine (${URL_VAR} removed from ${path})`);
    } else {
      io.out("traces    stay on this machine; run `rota setup` again any time to add a server");
    }
    io.out(`view      rota trace ui → ${DEFAULT_UI_URL}`);
    return "local";
  }

  if (present(io.env[ENROLL_TOKEN_VAR]) === undefined && isLoopback(url) && (await tryLocalKey(io, path, text, url))) return "saved";

  const handed = await askForKey(io, url);
  if (handed !== undefined) {
    saveKeyPair(path, text, { url, publicKey: handed.key.publicKey, secretKey: handed.key.secretKey }, io.write);
    let check = "";
    try {
      check = describe(await io.ping({ url, auth: { kind: "basic", publicKey: handed.key.publicKey, secretKey: handed.key.secretKey } }));
    } catch (err) {
      if (!(err instanceof ConnectError)) throw err;
      io.out(`warn      the new key was saved but the check failed: ${err.message}`);
    }
    io.out(`ok        ${handed.how} → key ${handed.key.publicKey} on ${hostOf(url)}${check}`);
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

/** http(s)://127.0.0.1, localhost or [::1]: a server this user runs on this machine. */
export function isLoopback(url: string): boolean {
  try {
    return LOOPBACK_HOSTS.has(new URL(url).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * A server on this machine shares this user's key store: create the key here, no
 * token. When the server does not take it (it runs with another AGENT_TRACE_HOME,
 * or as another user) the key is revoked and the remote path is used.
 */
async function tryLocalKey(io: OnboardIO, path: string, text: string, url: string): Promise<boolean> {
  let key: { publicKey: string; secretKey: string };
  try {
    key = io.createLocalKey(io.clientName);
  } catch (err) {
    io.out(`note      could not create a key on this machine (${err instanceof Error ? err.message : String(err)}); asking the server instead`);
    return false;
  }
  let ping: PingResult;
  try {
    ping = await io.ping({ url, auth: { kind: "basic", publicKey: key.publicKey, secretKey: key.secretKey } });
  } catch (err) {
    revokeQuietly(io, key.publicKey);
    if (!(err instanceof ConnectError)) throw err;
    io.out(`note      the server on ${hostOf(url)} does not use this machine's key store (${err.message}); asking it instead`);
    return false;
  }
  saveKeyPair(path, text, { url, publicKey: key.publicKey, secretKey: key.secretKey }, io.write);
  io.out(`ok        server on this machine → created key ${key.publicKey} (no token needed)${describe(ping)}`);
  io.out(`saved     ${path}`);
  return true;
}

function revokeQuietly(io: OnboardIO, publicKey: string): void {
  try {
    io.revokeLocalKey(publicKey);
  } catch (err) {
    io.out(`warn      could not revoke the unused key ${publicKey} (${err instanceof Error ? err.message : String(err)}); \`rota trace keys revoke ${publicKey}\` removes it`);
  }
}

type HandedKey = { key: EnrolledKey; how: "approved" | "enrolled" };

/**
 * A key pair handed over by the server: approved by an admin (Enter) or traded for
 * an enroll token. Undefined when the user has a public/secret key pair to type.
 */
async function askForKey(io: OnboardIO, url: string): Promise<HandedKey | undefined> {
  const fromEnv = present(io.env[ENROLL_TOKEN_VAR]);
  let approvalOffered = fromEnv === undefined;
  for (let attempt = 1; ; attempt++) {
    const question = approvalOffered
      ? 'Enter = ask the admin to approve this machine (recommended) · paste an enroll token (et-…) · or type "key" for a public/secret key pair (input hidden): '
      : 'Enroll token (et-…, input hidden; Enter or "key" if you have a public/secret key pair): ';
    const answer = fromEnv ?? (await io.askSecret(question));
    if (answer === "" && approvalOffered) {
      try {
        return { key: await waitForApproval(io, url), how: "approved" };
      } catch (err) {
        if (!(err instanceof ConnectUnsupportedError)) throw err;
        io.out(`note      ${err.message}; use an enroll token or a key pair`);
        approvalOffered = false;
        attempt--;
        continue;
      }
    }
    if (answer === "" || KEY_WORDS.has(answer.toLowerCase())) return undefined;
    if (!ENROLL_TOKEN.test(answer)) {
      if (fromEnv !== undefined) throw new OnboardError(`${ENROLL_TOKEN_VAR} does not look like an enroll token (et- followed by 32 characters); nothing was saved`);
      retryOrFail(io, attempt, "that is not an enroll token (et- followed by 32 characters)");
      continue;
    }
    try {
      return { key: await io.enroll(url, answer), how: "enrolled" };
    } catch (err) {
      if (!(err instanceof ConnectError)) throw err;
      if (fromEnv !== undefined) throw new OnboardError(`${err.message}; nothing was saved`);
      retryOrFail(io, attempt, err.message);
    }
  }
}

/** Shows an approval code and polls until the admin approves it (or denies, or it expires). */
async function waitForApproval(io: OnboardIO, url: string): Promise<EnrolledKey> {
  let started: StartedApproval;
  try {
    started = await io.startApproval(url, io.clientName);
  } catch (err) {
    if (err instanceof ConnectUnsupportedError || !(err instanceof ConnectError)) throw err;
    throw new OnboardError(`${err.message}; nothing was saved`);
  }
  const expiresMs = Date.parse(started.expiresAt);
  const lifetimeMs = Number.isFinite(expiresMs) ? Math.max(expiresMs - Date.now(), 0) : 10 * 60_000;
  const minutes = Math.max(Math.round(lifetimeMs / 60_000), 1);
  io.out(`approval  code ${started.userCode}   (${io.clientName} · expires in ${minutes} min)`);
  io.out(`          Tell your admin this code; they approve it in the trace UI → "Connect requests"`);
  io.out(`          (or on the server: rota trace keys approve ${started.userCode}).`);
  io.out("waiting   for approval… (Ctrl-C to cancel)");
  const intervalMs = started.interval * 1000;
  const maxPolls = Math.ceil(lifetimeMs / intervalMs) + 2;
  for (let poll = 0; poll < maxPolls; poll++) {
    await io.sleep(intervalMs);
    let result: ApprovalPoll;
    try {
      result = await io.pollApproval(url, started.deviceCode);
    } catch (err) {
      if (!(err instanceof ConnectError)) throw err;
      throw new OnboardError(`${err.message}; nothing was saved`);
    }
    if (result.status === "approved") return result.key;
  }
  throw new OnboardError("the approval code expired before anyone approved it; nothing was saved (run `rota setup` again for a new code)");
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
