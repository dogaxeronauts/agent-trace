import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";

import type { DeliveryMode } from "./core/config.js";
import { applyDotenv, maskSecrets, projectAgentName, renderEnv, type ShellKind } from "./connect.js";
import { MODE_VAR, PUBLIC_KEY_VAR, SECRET_KEY_VAR, URL_VAR, authorizationHeader, endpointUrl, resolveRemote, type RemoteTarget } from "./sdk/remote.js";
import { installEnv, type RegistrySettings } from "./rotaconfig.js";
import type { TurnDraft } from "./sdk/session.js";
import { HttpTransport } from "./sdk/wire.js";

/**
 * `agent-trace connect --url … --public-key …`: connects a customer's running
 * agent to the test UI or a RotaEngine API in one command.
 *
 *   detect → ping (nothing is changed if it fails) → install the SDK from the
 *   customer's private registry → one import line in the entry file (diff +
 *   confirm; Node only, Python autoloads) → project .env → a check turn
 *
 * Everything that touches the outside world goes through `ConnectIO`, so the
 * whole flow runs in tests against fakes.
 */

export const NPM_PACKAGE = "@rotaengine/agent-trace";
export const PYPI_PACKAGE = "rotaengine-agent-trace";
export const REGISTER_SPECIFIER = `${NPM_PACKAGE}/register`;
/** Any of these already in a file means it is instrumented (old unscoped name included). */
const REGISTER_MARKERS = [REGISTER_SPECIFIER, `"agent-trace/register"`, `'agent-trace/register'`];
/** Ignored next to the project .env: the dotenv backup holds the same secret. */
export const GITIGNORE_ENTRIES = [".env", "*.agent-trace.bak"] as const;

export class ConnectError extends Error {
  override readonly name: string = "ConnectError";
}

/** The server answered 404: it predates (or disabled) approval requests. */
export class ConnectUnsupportedError extends ConnectError {
  override readonly name = "ConnectUnsupportedError";
}

// ---------------------------------------------------------------- detection

export type ProjectKind = "node" | "python";
export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";
export type ModuleStyle = "esm" | "cjs";

export interface NodeProject {
  kind: "node";
  dir: string;
  packageManager: PackageManager;
  /** Absolute entry file, when one could be found. */
  entry: string | undefined;
  frameworks: string[];
  /** The SDK is already a dependency. */
  installed: boolean;
}

export interface PythonProject {
  kind: "python";
  dir: string;
  /** The project's virtualenv interpreter, when there is one. */
  python: string | undefined;
  frameworks: string[];
}

export type Project = NodeProject | PythonProject;

/** File system reads the detector needs; `undefined` = missing. */
export type ReadFile = (path: string) => string | undefined;

export const readOptional: ReadFile = (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

const NODE_FRAMEWORKS: ReadonlyArray<[RegExp, string]> = [
  [/^(?:langchain|@langchain\/(?:core|langgraph|openai|anthropic))$/, "LangChain / LangGraph"],
  [/^@openai\/agents(?:-core)?$/, "OpenAI Agents"],
  [/^ai$/, "Vercel AI SDK"],
  [/^@mastra\/core$/, "Mastra"],
];

const PYTHON_FRAMEWORKS: ReadonlyArray<[RegExp, string]> = [
  [/\blanggraph\b/i, "LangGraph"],
  [/\blangchain(?:[-_]core)?\b/i, "LangChain"],
  [/\bopenai[-_]agents\b/i, "OpenAI Agents"],
  [/\bcrewai\b/i, "CrewAI"],
  [/\bllama[-_]index\b/i, "LlamaIndex"],
  [/\bpydantic[-_]ai\b/i, "Pydantic AI"],
  [/\bautogen(?:[-_]agentchat)?\b/i, "AutoGen"],
  [/\bsemantic[-_]kernel\b/i, "Semantic Kernel"],
];

interface PackageJson {
  name?: unknown;
  type?: unknown;
  main?: unknown;
  bin?: unknown;
  scripts?: Record<string, unknown>;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
}

function parsePackageJson(text: string): PackageJson {
  try {
    const v = JSON.parse(text) as unknown;
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as PackageJson) : {};
  } catch {
    throw new ConnectError("package.json is not valid JSON");
  }
}

export function detectPackageManager(dir: string, read: ReadFile): PackageManager {
  if (read(join(dir, "pnpm-lock.yaml")) !== undefined) return "pnpm";
  if (read(join(dir, "yarn.lock")) !== undefined) return "yarn";
  if (read(join(dir, "bun.lockb")) !== undefined || read(join(dir, "bun.lock")) !== undefined) return "bun";
  return "npm";
}

const SOURCE_EXT = /\.(?:[cm]?[jt]s)$/;
const BUILD_DIR = /^(?:dist|build|out|lib)[\\/]/;
const START_SCRIPT = /(?:^|[\s;&|])(?:node|tsx|ts-node|bun)\s+(?:(?:watch|run)\s+)?(?:-{1,2}[\w-]+(?:[= ](?!\S+\.[cm]?[jt]s\b)\S+)?\s+)*([^\s;&|"']+\.[cm]?[jt]s)\b/;

/**
 * The file the app starts from: package.json `main`, then `bin`, then the file
 * `scripts.start` runs, then common names. A build output (dist/…) is swapped
 * for its source when one exists: an import added to compiled code is lost on
 * the next build.
 */
export function findNodeEntry(dir: string, pkg: PackageJson, read: ReadFile): string | undefined {
  const exists = (rel: string): boolean => read(join(dir, rel)) !== undefined;
  const candidates: string[] = [];
  if (typeof pkg.main === "string") candidates.push(pkg.main);
  if (typeof pkg.bin === "string") candidates.push(pkg.bin);
  else if (pkg.bin && typeof pkg.bin === "object") candidates.push(...Object.values(pkg.bin).filter((v): v is string => typeof v === "string"));
  const start = pkg.scripts?.start;
  if (typeof start === "string") {
    const m = START_SCRIPT.exec(start);
    if (m) candidates.push(m[1]!);
  }
  candidates.push("index.mjs", "index.js", "index.ts", "agent.mjs", "agent.js", "main.js", "src/index.ts", "src/index.js", "src/main.ts");

  for (const raw of candidates) {
    const rel = raw.replace(/^\.\//, "");
    if (!SOURCE_EXT.test(rel) || !exists(rel)) continue;
    if (BUILD_DIR.test(rel)) {
      const stem = rel.replace(BUILD_DIR, "").replace(SOURCE_EXT, "");
      const source = [".ts", ".mts", ".js", ".mjs"].map((ext) => `src/${stem}${ext}`).find(exists);
      if (source) return join(dir, source);
    }
    return join(dir, rel);
  }
  return undefined;
}

export function detectProject(dir: string, read: ReadFile = readOptional, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): Project {
  const pkgText = read(join(dir, "package.json"));
  if (pkgText !== undefined) {
    const pkg = parsePackageJson(pkgText);
    const deps = { ...(pkg.devDependencies ?? {}), ...(pkg.dependencies ?? {}) };
    const names = Object.keys(deps);
    return {
      kind: "node",
      dir,
      packageManager: detectPackageManager(dir, read),
      entry: findNodeEntry(dir, pkg, read),
      frameworks: [...new Set(names.flatMap((n) => NODE_FRAMEWORKS.filter(([re]) => re.test(n)).map(([, label]) => label)))],
      installed: names.includes(NPM_PACKAGE),
    };
  }
  const pyText = ["pyproject.toml", "requirements.txt", "setup.py", "setup.cfg", "Pipfile"].map((f) => read(join(dir, f))).filter((t): t is string => t !== undefined);
  if (pyText.length > 0) {
    const all = pyText.join("\n");
    return {
      kind: "python",
      dir,
      python: findVenvPython(dir, read, platform, env),
      frameworks: PYTHON_FRAMEWORKS.filter(([re]) => re.test(all)).map(([, label]) => label),
    };
  }
  throw new ConnectError(`no package.json, pyproject.toml or requirements.txt in ${dir}; run connect from the agent's project folder (or pass --dir)`);
}

/** `.venv` / `venv` in the project, else an activated VIRTUAL_ENV. */
export function findVenvPython(dir: string, read: ReadFile, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string | undefined {
  const rel = platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"];
  const roots = [join(dir, ".venv"), join(dir, "venv"), ...(env.VIRTUAL_ENV ? [env.VIRTUAL_ENV] : [])];
  for (const root of roots) {
    if (read(join(root, "pyvenv.cfg")) !== undefined) return join(root, ...rel);
  }
  return undefined;
}

// ---------------------------------------------------------------- code change

export function moduleStyle(file: string, source: string, pkgType: string | undefined): ModuleStyle {
  const ext = extname(file);
  if (ext === ".mjs" || ext === ".mts") return "esm";
  if (ext === ".cjs" || ext === ".cts") return "cjs";
  if (ext === ".ts") return "esm"; // TypeScript source: import syntax either way
  if (pkgType === "module") return "esm";
  return /^\s*(?:import\s[\s\S]*?from\s|import\s*["']|export\s)/m.test(source) ? "esm" : "cjs";
}

export function registerLine(style: ModuleStyle): string {
  return style === "esm" ? `import "${REGISTER_SPECIFIER}"; // agent-trace: traces every run (config: .env AGENT_TRACE_*)` : `require("${REGISTER_SPECIFIER}"); // agent-trace: traces every run (config: .env AGENT_TRACE_*)`;
}

export interface CodeChange {
  changed: boolean;
  text: string;
  /** 1-based line number of the inserted line. */
  line: number;
}

/**
 * Puts the register line first, so it runs before any framework import. Kept
 * after a shebang and a "use strict" directive. Idempotent.
 */
export function insertRegister(source: string, style: ModuleStyle): CodeChange {
  if (REGISTER_MARKERS.some((m) => source.includes(m))) return { changed: false, text: source, line: 0 };
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source.split(/\r?\n/);
  let at = 0;
  if (lines[0]?.startsWith("#!")) at = 1;
  if (style === "cjs" && /^\s*["']use strict["'];?\s*$/.test(lines[at] ?? "")) at += 1;
  lines.splice(at, 0, registerLine(style));
  return { changed: true, text: lines.join(eol), line: at + 1 };
}

/** A small unified diff of one inserted line, with up to 2 lines of context. */
export function renderInsertDiff(displayPath: string, before: string, change: CodeChange): string {
  const after = change.text.split(/\r?\n/);
  const old = before.split(/\r?\n/);
  const i = change.line - 1;
  const from = Math.max(0, i - 2);
  const ctxAfter = old.slice(i, i + 2);
  const head = `--- a/${displayPath}\n+++ b/${displayPath}\n@@ -${from + 1},${i - from + ctxAfter.length} +${from + 1},${i - from + ctxAfter.length + 1} @@`;
  const body = [...old.slice(from, i).map((l) => ` ${l}`), `+${after[i]}`, ...ctxAfter.map((l) => ` ${l}`)];
  return [head, ...body].join("\n");
}

/** Adds the entries a .gitignore is missing; `undefined` when nothing changes. */
export function gitignoreWith(text: string | undefined, entries: readonly string[]): string | undefined {
  const lines = (text ?? "").split(/\r?\n/).map((l) => l.trim());
  const covered = (e: string): boolean => lines.includes(e) || lines.includes(`/${e}`) || (e === ".env" && (lines.includes(".env*") || lines.includes("*.env")));
  const missing = entries.filter((e) => !covered(e));
  if (missing.length === 0) return undefined;
  const base = text ?? "";
  const sep = base.length === 0 || base.endsWith("\n") ? "" : "\n";
  return `${base}${sep}${base.length ? "\n" : ""}# agent-trace: keys live in .env\n${missing.join("\n")}\n`;
}

// ---------------------------------------------------------------- target

export interface PingResult {
  org: string | null;
  keyName: string | null;
  /** The server also serves a trace viewer at its base URL (the test UI says so with `ui: true`). */
  viewer: boolean;
}

/** GET {url}/v1/ping: proves URL + keys before anything is changed. */
export async function pingTarget(target: RemoteTarget, fetchImpl: typeof fetch = fetch, timeoutMs = 5_000): Promise<PingResult> {
  const url = endpointUrl(target.url, "v1/ping");
  let res: Response;
  try {
    res = await fetchImpl(url, { headers: { Authorization: authorizationHeader(target.auth), Accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const cause = err instanceof Error ? (err.cause instanceof Error ? err.cause.message : err.message) : String(err);
    throw new ConnectError(`cannot reach ${url.origin}${url.pathname} (${cause}); check the URL and that the server is running`);
  }
  if (res.status === 401 || res.status === 403) throw new ConnectError(`${url.pathname}: ${res.status} — the public/secret key pair was rejected (wrong, revoked or for another server)`);
  if (res.status === 404) throw new ConnectError(`${url.pathname}: 404 — no agent-trace ingest API at this URL; it should be the base, e.g. https://rotaengine.sirket.com/agenttrace`);
  if (!res.ok) throw new ConnectError(`${url.pathname}: unexpected status ${res.status}`);
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new ConnectError(`${url.pathname}: the response is not JSON; is this an agent-trace ingest API?`);
  }
  const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  if (b.ok !== true) throw new ConnectError(`${url.pathname}: the server did not confirm the key`);
  return { org: typeof b.org === "string" ? b.org : null, keyName: typeof b.keyName === "string" ? b.keyName : null, viewer: b.ui === true };
}

/** Env var the install one-liners hand the enroll token over in (never argv). */
export const ENROLL_TOKEN_VAR = "ROTAENGINE_ENROLL_TOKEN";

export interface EnrolledKey {
  publicKey: string;
  /** Never print or log. */
  secretKey: string;
  org: string | null;
  keyName: string | null;
}

/**
 * POST {url}/v1/enroll: trades a one-time enroll token for a new key pair.
 * The token is spent by this call whatever happens afterwards, so the caller
 * must persist the returned pair before anything else can fail.
 */
export async function redeemEnroll(url: string, token: string, fetchImpl: typeof fetch = fetch, timeoutMs = 10_000): Promise<EnrolledKey> {
  const { endpoint, res } = await postJson(url, "v1/enroll", { token }, fetchImpl, timeoutMs);
  if (res.status === 401) throw new ConnectError("the enroll token is invalid, expired or already used; ask your RotaEngine admin for a new one (agent-trace keys enroll)");
  if (res.status === 429) throw new ConnectError(`${endpoint.pathname}: too many attempts; wait a minute and retry`);
  if (res.status === 404) throw new ConnectError(`${endpoint.pathname}: 404 — this server does not enroll tokens; use a key pair (${PUBLIC_KEY_VAR} / ${SECRET_KEY_VAR}) instead`);
  if (!res.ok) throw new ConnectError(`${endpoint.pathname}: unexpected status ${res.status}`);
  return keyPairFrom(endpoint, await jsonOf(endpoint, res));
}

/** An approval request the machine shows to the admin (POST /v1/connect). */
export interface StartedApproval {
  /** The machine's own polling secret; never print or log. */
  deviceCode: string;
  /** Shown on screen, read out to the admin. */
  userCode: string;
  expiresAt: string;
  /** Seconds between polls. */
  interval: number;
}

export type ApprovalPoll = { status: "pending" } | { status: "approved"; key: EnrolledKey };

/** POST {url}/v1/connect: asks the server for a key an admin approves in the trace UI. */
export async function startApproval(url: string, name: string, fetchImpl: typeof fetch = fetch, timeoutMs = 10_000): Promise<StartedApproval> {
  const { endpoint, res } = await postJson(url, "v1/connect", { name }, fetchImpl, timeoutMs);
  if (res.status === 404) throw new ConnectUnsupportedError(`${endpoint.pathname}: this server can't take approval requests (it needs a newer agent-trace)`);
  if (res.status === 429) throw new ConnectError(`${endpoint.pathname}: too many requests; wait a minute and retry`);
  if (!res.ok) throw new ConnectError(`${endpoint.pathname}: unexpected status ${res.status}`);
  const b = await jsonOf(endpoint, res);
  const { deviceCode, userCode, expiresAt, interval } = b;
  if (typeof deviceCode !== "string" || typeof userCode !== "string" || typeof expiresAt !== "string") throw new ConnectError(`${endpoint.pathname}: the response is not an approval request`);
  const seconds = typeof interval === "number" && Number.isFinite(interval) ? Math.min(Math.max(interval, 1), 30) : 2;
  return { deviceCode, userCode, expiresAt, interval: seconds };
}

/** POST {url}/v1/connect/poll: pending, or the approved key pair (handed over exactly once). */
export async function pollApproval(url: string, deviceCode: string, fetchImpl: typeof fetch = fetch, timeoutMs = 10_000): Promise<ApprovalPoll> {
  const { endpoint, res } = await postJson(url, "v1/connect/poll", { deviceCode }, fetchImpl, timeoutMs);
  if (res.status === 202) return { status: "pending" };
  if (res.status === 403) throw new ConnectError("the admin denied this request");
  if (res.status === 401) throw new ConnectError("the approval request expired (10 minutes) or the server restarted; run setup again for a new code");
  if (res.status === 429) throw new ConnectError(`${endpoint.pathname}: polling too fast; wait a minute and retry`);
  if (!res.ok) throw new ConnectError(`${endpoint.pathname}: unexpected status ${res.status}`);
  return { status: "approved", key: keyPairFrom(endpoint, await jsonOf(endpoint, res)) };
}

async function postJson(url: string, path: "v1/enroll" | "v1/connect" | "v1/connect/poll", payload: Record<string, string>, fetchImpl: typeof fetch, timeoutMs: number): Promise<{ endpoint: URL; res: Response }> {
  const endpoint = endpointUrl(url, path);
  try {
    const res = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { endpoint, res };
  } catch (err) {
    const cause = err instanceof Error ? (err.cause instanceof Error ? err.cause.message : err.message) : String(err);
    throw new ConnectError(`cannot reach ${endpoint.origin}${endpoint.pathname} (${cause}); check the URL and that the server is running`);
  }
}

async function jsonOf(endpoint: URL, res: Response): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new ConnectError(`${endpoint.pathname}: the response is not JSON`);
  }
  return (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
}

function keyPairFrom(endpoint: URL, b: Record<string, unknown>): EnrolledKey {
  if (typeof b.publicKey !== "string" || typeof b.secretKey !== "string" || !b.publicKey || !b.secretKey) throw new ConnectError(`${endpoint.pathname}: the response has no key pair`);
  return { publicKey: b.publicKey, secretKey: b.secretKey, org: typeof b.org === "string" ? b.org : null, keyName: typeof b.keyName === "string" ? b.keyName : null };
}

export function checkTurn(now: number, cwd: string): TurnDraft {
  return {
    startMs: now,
    endMs: now,
    userPrompt: "agent-trace connect check",
    attachments: [],
    finalOutput: "connected",
    status: "completed",
    closed: true,
    generations: [],
    subagents: [],
    compactions: [],
    events: [],
    cwd,
    metadata: { source: "agent-trace connect" },
  };
}


// ---------------------------------------------------------------- flow

export interface QuickConnectOptions {
  dir: string;
  /** RotaEngine / test UI base URL. Undefined: local mode (traces go to ~/.agent-trace, no key, no .env). */
  url: string | undefined;
  /** Required with `url`. */
  publicKey: string | undefined;
  mode: DeliveryMode;
  agent?: string | undefined;
  /** Entry file override (Node). */
  entry?: string | undefined;
  /** Interpreter override (Python). */
  python?: string | undefined;
  noCode: boolean;
  noInstall: boolean;
  yes: boolean;
  /** Only print the env block (masked); change nothing. */
  print: boolean;
  /** Write the env block to this file instead of the project .env. */
  apply?: string | undefined;
  shell: ShellKind;
  /** Private registries from rotaengine.env; without them the project's .npmrc / pip.conf is used. */
  registry?: RegistrySettings | undefined;
  /**
   * The key pair was just minted from a one-time enroll token and exists nowhere
   * else: .env is written right after the ping, before the install can fail.
   */
  enrolled?: boolean | undefined;
}

export interface ConnectIO {
  out(line: string): void;
  /** The secret key: env or a hidden prompt; never an argument. */
  secretKey(): Promise<string>;
  /** y/N question; false when there is no terminal to ask on. */
  confirm(question: string): Promise<boolean>;
  /** Runs a command in `cwd` with inherited stdio and `env` added for the child only; resolves with the exit code. */
  run(cmd: string, args: string[], cwd: string, env: ReadonlyArray<[string, string]>): Promise<number>;
  read: ReadFile;
  write(path: string, text: string): void;
  fetch: typeof fetch;
  now(): number;
}

export interface QuickConnectResult {
  project: Project;
  /** Undefined in local mode. */
  ping: PingResult | undefined;
  installed: boolean;
  codeChanged: string | undefined;
  envFile: string | undefined;
  checkTurn: boolean;
}

export function envFor(o: { url: string; mode: DeliveryMode; publicKey: string; agent?: string | undefined }, secretKey: string): Array<[string, string]> {
  const env: Array<[string, string]> = [
    [URL_VAR, o.url],
    [MODE_VAR, o.mode],
    [PUBLIC_KEY_VAR, o.publicKey],
    [SECRET_KEY_VAR, secretKey],
  ];
  if (o.agent) env.push(["AGENT_TRACE_AGENT", o.agent]);
  return env;
}

/**
 * `{url}/cli.tgz` when the server serves the package itself (docs/ingest-api.md), else undefined.
 * Installing from it needs no registry and can never resolve a look-alike public package.
 */
export async function serverTarball(target: RemoteTarget, fetchImpl: typeof fetch = fetch, timeoutMs = 5_000): Promise<string | undefined> {
  const url = endpointUrl(target.url, "cli.tgz");
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    await res.body?.cancel();
    const type = res.headers.get("content-type") ?? "";
    return res.ok && /gzip/i.test(type) ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** `spec` overrides the package name, e.g. with the server's tarball URL (Node only). */
export function installCommand(p: Project, pythonOverride?: string, spec: string = NPM_PACKAGE): { cmd: string; args: string[] } | undefined {
  if (p.kind === "node") {
    const verb = p.packageManager === "npm" ? "install" : "add";
    return { cmd: p.packageManager, args: [verb, spec] };
  }
  const py = pythonOverride ?? p.python;
  return py ? { cmd: py, args: ["-m", "pip", "install", "--upgrade", PYPI_PACKAGE] } : undefined;
}

export async function quickConnect(o: QuickConnectOptions, io: ConnectIO): Promise<QuickConnectResult> {
  const dir = resolve(o.dir);
  const project = detectProject(dir, io.read);
  const fw = project.frameworks.length ? project.frameworks.join(", ") : "no known framework found (traced as soon as one is used)";
  io.out(`project   ${dir}  [${project.kind}${project.kind === "node" ? `, ${project.packageManager}` : ""}]  ${fw}`);

  // Pinned in the env: the check turn and every real turn then carry the same name, whatever
  // each SDK would infer (Python adapters otherwise name the tracer after the framework).
  const agent = o.agent ?? projectAgentName(dir, io.read) ?? "agent";

  // 1. The target. Without a URL it is local: nothing to validate, nothing for .env.
  //    With one, validate locally and then against the server; nothing is written before this passes.
  let target: RemoteTarget | undefined;
  let env: Array<[string, string]> = [];
  let ping: PingResult | undefined;
  if (o.url === undefined) {
    if (o.print || o.apply) throw new ConnectError(`--print / --apply produce the RotaEngine env block and need a target URL (--url or ${URL_VAR})`);
    if (o.enrolled) throw new ConnectError(`an enrolled key needs its target URL (--url or ${URL_VAR})`);
    io.out(`target    local: traces are written under ~/.agent-trace (set ${URL_VAR} and a key pair to send them to RotaEngine)`);
  } else {
    if (!o.publicKey) throw new ConnectError(`${PUBLIC_KEY_VAR} is required with ${URL_VAR}`);
    const secretKey = (await io.secretKey()).trim();
    if (!secretKey) throw new ConnectError(`${SECRET_KEY_VAR} is empty`);
    env = envFor({ url: o.url, mode: o.mode, publicKey: o.publicKey, agent }, secretKey);
    try {
      target = resolveRemote(Object.fromEntries(env));
    } catch (err) {
      throw new ConnectError(err instanceof Error ? err.message : String(err));
    }
    if (!target) throw new ConnectError(`${URL_VAR} is required`);
    ping = await pingTarget(target, io.fetch);
    io.out(`target    ${target.url}  ✓ key "${ping.keyName ?? "?"}"${ping.org ? ` · org ${ping.org}` : ""}`);
  }

  const result: QuickConnectResult = { project, ping, installed: false, codeChanged: undefined, envFile: undefined, checkTurn: false };

  /** Project .env (+ .gitignore): read by the SDK itself, whatever loads dotenv when. */
  const writeProjectEnv = (): void => {
    const envPath = join(dir, ".env");
    const backup = applyDotenv(envPath, env);
    result.envFile = envPath;
    io.out(`env       .env ← ${env.map(([k]) => k).join(", ")}${backup ? ` (backup ${basename(backup)})` : ""}`);
    const gi = join(dir, ".gitignore");
    const nextIgnore = gitignoreWith(io.read(gi), GITIGNORE_ENTRIES);
    if (nextIgnore !== undefined) {
      io.write(gi, nextIgnore);
      io.out(`env       .gitignore ← ${GITIGNORE_ENTRIES.join(", ")}`);
    }
  };

  if (o.print || o.apply) {
    if (o.apply) {
      const path = resolve(dir, o.apply);
      const backup = applyDotenv(path, env);
      result.envFile = path;
      io.out(`env       wrote ${env.length} vars to ${path}${backup ? ` (backup ${basename(backup)})` : ""}`);
    }
    io.out("");
    io.out(renderEnv(maskSecrets(env), o.apply ? "dotenv" : o.shell));
    io.out("");
    io.out(project.kind === "node" ? `next: add the env to the container / deployment and \`${REGISTER_SPECIFIER}\` to the image (npm i ${NPM_PACKAGE})` : `next: add the env to the container / deployment and \`pip install ${PYPI_PACKAGE}\` to the image`);
    return result;
  }

  // An enrolled key exists only in memory until it is written: persist it before anything can fail.
  if (o.enrolled) writeProjectEnv();

  // 2. Install the SDK: the registry in rotaengine.env, else the server's own tarball, else npm / PyPI
  //    as the project's .npmrc / pip.conf resolve them (the public registries by default).
  if (o.noInstall) io.out("install   skipped (--no-install)");
  else if (project.kind === "node" && project.installed) io.out(`install   ${NPM_PACKAGE} already a dependency`);
  else {
    const tarball = target && project.kind === "node" && !o.registry?.npm ? await serverTarball(target, io.fetch) : undefined;
    const cmd = installCommand(project, o.python, tarball);
    if (!cmd) {
      io.out(`install   no virtualenv found (.venv / venv / VIRTUAL_ENV): run \`pip install ${PYPI_PACKAGE}\` in the agent's environment, or pass --python <interpreter>`);
    } else {
      const reg = installEnv(project.kind === "node" ? project.packageManager : "pip", o.registry ?? {});
      io.out(`install   ${cmd.cmd} ${cmd.args.join(" ")}${reg.note ? `  [${reg.note}]` : tarball ? "  [from the server, no registry needed]" : ""}`);
      let code: number;
      try {
        code = await io.run(cmd.cmd, cmd.args, dir, reg.env);
      } finally {
        reg.cleanup();
      }
      if (code !== 0) {
        const where = reg.note
          ? "the ROTAENGINE_* registry settings in rotaengine.env (URL, token / user / password)"
          : tarball
            ? `that ${tarball} downloads`
            : project.kind === "node"
            ? `the network and the npm registry your .npmrc points at (a ${NPM_PACKAGE.split("/")[0]}:registry=… mirror needs the package), or ROTAENGINE_NPM_* in rotaengine.env`
            : "the network and pip.conf / PIP_INDEX_URL, or ROTAENGINE_PYPI_* in rotaengine.env";
        throw new ConnectError(
          o.enrolled
            ? `${cmd.cmd} exited with ${code}; check ${where}. The new key is saved in .env; once fixed, rerun connect without the token (it reads .env).`
            : `${cmd.cmd} exited with ${code}; check ${where}. Nothing else was changed.`,
        );
      }
      result.installed = true;
    }
  }

  // 3. One line in the entry file (Node). Python autoloads through its .pth.
  if (project.kind === "node" && !o.noCode) {
    const entry = o.entry ? (isAbsolute(o.entry) ? o.entry : join(dir, o.entry)) : project.entry;
    const source = entry ? io.read(entry) : undefined;
    if (!entry || source === undefined) {
      io.out(`code      no entry file found${o.entry ? ` (${o.entry})` : ""}; pass --entry <file>, or use --no-code and start with \`npx agent-trace run -- <cmd>\``);
    } else {
      const pkg = parsePackageJson(io.read(join(dir, "package.json")) ?? "{}");
      const change = insertRegister(source, moduleStyle(entry, source, typeof pkg.type === "string" ? pkg.type : undefined));
      const display = relative(dir, entry).replace(/\\/g, "/");
      if (!change.changed) io.out(`code      ${display} already imports the register`);
      else {
        io.out("");
        io.out(renderInsertDiff(display, source, change));
        io.out("");
        if (o.yes || (await io.confirm(`apply this change to ${display}?`))) {
          io.write(entry, change.text);
          result.codeChanged = entry;
          io.out(`code      ${display}:${change.line} added (remove that line to disconnect)`);
        } else {
          io.out(`code      not changed; start the agent with \`npx agent-trace run -- <cmd>\` instead (or rerun with --yes)`);
        }
      }
    }
  } else if (project.kind === "node") {
    io.out(`code      skipped (--no-code): start the agent with \`npx agent-trace run -- <cmd>\` (reads .env)`);
  } else {
    io.out("code      none needed (Python: the package autoloads at interpreter start; AGENT_TRACE_DISABLED=1 turns it off)");
  }

  if (target && ping) {
    // 4. Project .env (+ .gitignore), unless already written for an enrolled key.
    if (!o.enrolled) writeProjectEnv();

    // 5. A check turn through the same transport the SDK uses.
    const transport = new HttpTransport(target, { attempts: 2, backoffMs: 200, replayEveryMs: 0, fetchImpl: io.fetch });
    try {
      await transport.ship(agent, `connect-check-${io.now()}`, "connect-check", checkTurn(io.now(), dir));
      result.checkTurn = true;
      io.out(`check     test turn delivered as agent "${agent}"${ping.viewer ? ` → open ${target.url}` : ""}`);
    } catch (err) {
      io.out(`check     test turn failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      transport.close();
    }
  } else {
    io.out("env       nothing to write (local mode)");
    io.out("view      npx agent-trace ui  (http://127.0.0.1:4319)");
  }

  io.out("");
  io.out(project.kind === "node" ? (result.codeChanged || (project.entry && !o.noCode) ? "done: start the agent as usual; every run is traced" : "done: start the agent with `npx agent-trace run -- <cmd>`") : "done: start the agent as usual (from this folder, so .env is found); every run is traced");
  return result;
}

/** Writes a text file (helper for the CLI's ConnectIO). */
export function writeText(path: string, text: string): void {
  if (!existsSync(dirname(path))) throw new ConnectError(`folder does not exist: ${dirname(path)}`);
  writeFileSync(path, text);
}
