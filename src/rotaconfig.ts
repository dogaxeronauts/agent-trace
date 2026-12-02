import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { ENV_PREFIX, parseDotenv } from "./sdk/remote.js";

/**
 * `rotaengine.env`: everything a customer needs to connect an agent, in one
 * file handed out by the RotaEngine admin.
 *
 *   AGENT_TRACE_URL / _MODE / _PUBLIC_KEY / _SECRET_KEY / _AGENT   the target
 *   ROTAENGINE_NPM_REGISTRY / _NPM_TOKEN                           private npm
 *   ROTAENGINE_PYPI_URL / _PYPI_USER / _PYPI_PASSWORD              private PyPI
 *
 * Looked up as `--config <file>` → `./rotaengine.env` → `~/.rotaengine/rotaengine.env`.
 * Only those two prefixes are read. Registry credentials reach the install
 * command through the child process environment only; they are never written
 * into the project, put on a command line or printed.
 */

export const CONFIG_FILE = "rotaengine.env";
export const CONFIG_DIR = ".rotaengine";
export const NPM_TOKEN_VAR = "ROTAENGINE_NPM_TOKEN";
const ROTA_PREFIX = "ROTAENGINE_";
/** The scope the SDK is published under; the only one the injected registry config touches. */
const NPM_SCOPE = "@rotaengine";

export class RotaConfigError extends Error {
  override readonly name = "RotaConfigError";
}

export interface NpmRegistry {
  /** Normalized, always ends with `/`. */
  registry: string;
  token: string | undefined;
}

export interface PypiIndex {
  /** The `/simple/` index URL, without credentials. */
  indexUrl: string;
  user: string | undefined;
  password: string | undefined;
}

export interface RegistrySettings {
  npm?: NpmRegistry | undefined;
  pypi?: PypiIndex | undefined;
}

export interface RotaConfig extends RegistrySettings {
  path: string;
  url: string | undefined;
  mode: string | undefined;
  publicKey: string | undefined;
  secretKey: string | undefined;
  agent: string | undefined;
}

/** `--stream` / `--stop` are shorthands for `--mode <stream|stop>`; the mode may be said only once. */
export function modeFromFlags(f: { stream: boolean; stop: boolean; mode: string | undefined }): "stream" | "stop" | undefined {
  const said = [f.stream ? "stream" : undefined, f.stop ? "stop" : undefined, f.mode].filter((m): m is string => m !== undefined);
  if (said.length > 1) throw new RotaConfigError("give the mode once: --stream, --stop or --mode <stream|stop>");
  const m = said[0];
  if (m !== undefined && m !== "stream" && m !== "stop") throw new RotaConfigError(`bad --mode: ${m} (stream | stop)`);
  return m;
}

/** Where the config comes from, in order. `--config` that does not exist is an error, not a fallthrough. */
export function findRotaConfig(o: { flag?: string | undefined; cwd: string; home: string }, exists: (path: string) => boolean = isFile): string | undefined {
  if (o.flag !== undefined) {
    const path = resolve(o.cwd, o.flag);
    if (!exists(path)) throw new RotaConfigError(`--config ${o.flag}: file not found`);
    return path;
  }
  return [join(o.cwd, CONFIG_FILE), join(o.home, CONFIG_DIR, CONFIG_FILE)].find(exists);
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** http(s), no credentials, no query/fragment. The key name is reported, never the value. */
function registryUrl(key: string, raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new RotaConfigError(`${key} is not a valid URL`);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new RotaConfigError(`${key} must be an http(s) URL`);
  if (u.username || u.password) throw new RotaConfigError(`${key} must not embed credentials; use the separate token / user / password keys`);
  if (u.search || u.hash) throw new RotaConfigError(`${key} must not have a query string or fragment`);
  if (!u.pathname.endsWith("/")) u.pathname += "/";
  return u;
}

const nonEmpty = (v: string | undefined): string | undefined => (v === undefined || v.trim() === "" ? undefined : v.trim());

/** Parses the file text into a typed config (pure; `path` is only carried along for messages). */
export function parseRotaConfig(text: string, path: string): RotaConfig {
  const v = parseDotenv(text, [ENV_PREFIX, ROTA_PREFIX]);
  const npmRegistry = nonEmpty(v.ROTAENGINE_NPM_REGISTRY);
  const pypiUrl = nonEmpty(v.ROTAENGINE_PYPI_URL);
  if (!npmRegistry && nonEmpty(v[NPM_TOKEN_VAR])) throw new RotaConfigError(`${NPM_TOKEN_VAR} is set but ROTAENGINE_NPM_REGISTRY is not`);
  if (!pypiUrl && (nonEmpty(v.ROTAENGINE_PYPI_USER) || nonEmpty(v.ROTAENGINE_PYPI_PASSWORD))) throw new RotaConfigError("ROTAENGINE_PYPI_USER / _PASSWORD are set but ROTAENGINE_PYPI_URL is not");
  const pypiUser = nonEmpty(v.ROTAENGINE_PYPI_USER);
  const pypiPassword = nonEmpty(v.ROTAENGINE_PYPI_PASSWORD);
  if (pypiPassword && !pypiUser) throw new RotaConfigError("ROTAENGINE_PYPI_PASSWORD needs ROTAENGINE_PYPI_USER");
  return {
    path,
    url: nonEmpty(v.AGENT_TRACE_URL),
    mode: nonEmpty(v.AGENT_TRACE_MODE),
    publicKey: nonEmpty(v.AGENT_TRACE_PUBLIC_KEY),
    secretKey: nonEmpty(v.AGENT_TRACE_SECRET_KEY),
    agent: nonEmpty(v.AGENT_TRACE_AGENT),
    npm: npmRegistry ? { registry: registryUrl("ROTAENGINE_NPM_REGISTRY", npmRegistry).href, token: nonEmpty(v[NPM_TOKEN_VAR]) } : undefined,
    pypi: pypiUrl ? { indexUrl: registryUrl("ROTAENGINE_PYPI_URL", pypiUrl).href, user: pypiUser, password: pypiPassword } : undefined,
  };
}

/**
 * Reads and parses the config. On POSIX a file that group/others can read is
 * reported through `warn` (it holds the secret key); the path is the only
 * thing that is ever printed.
 */
export function loadRotaConfig(path: string, warn: (line: string) => void, read: (path: string) => string = readText, platform: NodeJS.Platform = process.platform): RotaConfig {
  const config = parseRotaConfig(read(path), path);
  if (platform !== "win32") {
    try {
      if ((statSync(path).mode & 0o077) !== 0) warn(`warning: ${path} is readable by other users; run \`chmod 600 ${path}\``);
    } catch {
      // unreadable mode: the read above already succeeded, nothing to report
    }
  }
  return config;
}

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    throw new RotaConfigError(`cannot read ${path}: ${err instanceof Error ? (err as NodeJS.ErrnoException).code ?? err.message : String(err)}`);
  }
}

// ---------------------------------------------------------------- install environment

export type InstallerKind = "npm" | "pnpm" | "yarn" | "bun" | "pip";

export interface InstallEnv {
  /** Extra variables for the install child process only. */
  env: Array<[string, string]>;
  /** Short, credential-free description of what was injected (for the log line). */
  note: string | undefined;
  /** Removes anything written for this install. Safe to call twice. */
  cleanup(): void;
}

const NONE: InstallEnv = { env: [], note: undefined, cleanup: () => undefined };

/**
 * The child-process environment that points one install at the private
 * registry from the config.
 *
 * - npm / pnpm: a throwaway npmrc used as the *global* config layer, so the
 *   project `.npmrc` and the user's `~/.npmrc` keep precedence and keep working.
 *   It holds the scope mapping and a `${ROTAENGINE_NPM_TOKEN}` reference; the
 *   token itself travels in the child env and is never written to disk.
 * - pip: `PIP_INDEX_URL` with the credentials URL-encoded (one index: no
 *   dependency confusion; pypiserver falls back to pypi.org for the rest).
 * - yarn / bun: their own config formats; nothing is injected.
 */
export function installEnv(kind: InstallerKind, registry: RegistrySettings, tmpRoot: string = tmpdir()): InstallEnv {
  if ((kind === "npm" || kind === "pnpm") && registry.npm) {
    const { registry: url, token } = registry.npm;
    const u = new URL(url);
    const lines = [`${NPM_SCOPE}:registry=${url}`];
    if (token) lines.push(`//${u.host}${u.pathname}:_authToken=\${${NPM_TOKEN_VAR}}`);
    const dir = mkdtempSync(join(tmpRoot, "rotaengine-npmrc-"));
    const file = join(dir, "npmrc");
    writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
    const env: Array<[string, string]> = [["npm_config_globalconfig", file]];
    if (token) env.push([NPM_TOKEN_VAR, token]);
    return {
      env,
      note: `${NPM_SCOPE} → ${url}${token ? " (token from config)" : ""}`,
      cleanup: () => rmSync(dir, { recursive: true, force: true }),
    };
  }
  if (kind === "pip" && registry.pypi) {
    const { indexUrl, user, password } = registry.pypi;
    const u = new URL(indexUrl);
    if (user) u.username = encodeURIComponent(user);
    if (password) u.password = encodeURIComponent(password);
    return { env: [["PIP_INDEX_URL", u.href]], note: `index → ${indexUrl}${user ? ` (user ${user})` : ""}`, cleanup: () => undefined };
  }
  return NONE;
}

// ---------------------------------------------------------------- editing the file

const ENV_LINE_KEY = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;
/** Written unquoted, so the value must not need quoting or carry a comment marker. */
const PLAIN_VALUE = /^[A-Za-z0-9._~:/\-+=@%[\]]+$/;

function lineEnding(text: string): string {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

/**
 * Sets `KEY=value` lines in dotenv text (pure). The first line of a key is
 * replaced in place, later duplicates are dropped, missing keys are appended;
 * comments, other keys and the file's line ending are kept. Values the parser
 * would read back differently (spaces, quotes, `#`) are rejected; the key name
 * is reported, never the value.
 */
export function upsertEnv(text: string, entries: ReadonlyArray<readonly [string, string]>): string {
  for (const [key, value] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new RotaConfigError(`bad variable name: ${key}`);
    if (!PLAIN_VALUE.test(value)) throw new RotaConfigError(`${key} has characters that cannot be stored in ${CONFIG_FILE}`);
  }
  const eol = lineEnding(text);
  const wanted = new Map(entries.map(([k, v]) => [k, v]));
  const written = new Set<string>();
  const lines = text === "" ? [] : text.split(/\r?\n/);
  const trailing = lines.length > 0 && lines[lines.length - 1] === "";
  if (trailing) lines.pop();
  const out: string[] = [];
  for (const line of lines) {
    const key = ENV_LINE_KEY.exec(line)?.[1];
    if (key === undefined || !wanted.has(key)) {
      out.push(line);
      continue;
    }
    if (written.has(key)) continue;
    out.push(`${key}=${wanted.get(key)!}`);
    written.add(key);
  }
  for (const [key, value] of wanted) if (!written.has(key)) out.push(`${key}=${value}`);
  return out.length === 0 ? "" : `${out.join(eol)}${eol}`;
}

/** Removes every `KEY=` line of the given keys (pure); everything else is kept. */
export function removeEnvKeys(text: string, keys: readonly string[]): string {
  const drop = new Set(keys);
  const eol = lineEnding(text);
  const kept = text.split(/\r?\n/).filter((line) => {
    const key = ENV_LINE_KEY.exec(line)?.[1];
    return key === undefined || !drop.has(key);
  });
  return kept.join(eol);
}
