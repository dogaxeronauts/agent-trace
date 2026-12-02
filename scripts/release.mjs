#!/usr/bin/env node
/**
 * Publishes the public packages:
 *
 *   @rotaengine/agent-trace      (this folder)            → npm
 *   @rotaengine/opencode-trace   (plugins/opencode)        → npm
 *   @rotaengine/cline-trace      (plugins/cline)           → npm
 *   rotaengine-agent-trace       (packages/python)         → PyPI
 *
 * Defaults are the public indexes (registry.npmjs.org, upload.pypi.org); NPM_REGISTRY
 * and PYPI_URL point a release at a mirror or private index instead.
 *
 * Credentials come from the environment only and are never printed or written to
 * disk: npm gets a throw-away userconfig that *references* ${NPM_TOKEN} (npm expands
 * it itself); twine reads TWINE_USERNAME / TWINE_PASSWORD (`__token__` + a PyPI API
 * token for pypi.org).
 *
 *   NPM_TOKEN=… TWINE_USERNAME=__token__ TWINE_PASSWORD=… \
 *   node scripts/release.mjs [--only npm|pypi] [--skip-tests] [--dry-run]
 *
 * Every version must match (package.json files, pyproject.toml, agent_trace.__version__)
 * before anything is published: a half-published, mismatched release is worse than none.
 * PYTHON selects the interpreter (needs `build` and `twine`); default `py -3` on
 * Windows, `python3` elsewhere.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PY_PKG = join(ROOT, "packages", "python");
const NPM_PACKAGES = [ROOT, join(ROOT, "plugins", "opencode"), join(ROOT, "plugins", "cline")];
const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org/";
const DEFAULT_PYPI_URL = "https://upload.pypi.org/legacy/";

class ReleaseError extends Error {}

function parseArgs(argv) {
  const opts = { only: null, skipTests: false, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--skip-tests") opts.skipTests = true;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--only") {
      const v = argv[++i];
      if (v !== "npm" && v !== "pypi") throw new ReleaseError("--only takes npm or pypi");
      opts.only = v;
    } else throw new ReleaseError(`unknown argument ${a}`);
  }
  return opts;
}

/** A registry URL: https (http only on loopback), no embedded credentials, trailing slash. */
function registryUrl(name, raw, fallback) {
  const value = raw?.trim() || fallback;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new ReleaseError(`${name} is not a URL`);
  }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new ReleaseError(`${name} must be https (http only on loopback)`);
  if (url.username || url.password) throw new ReleaseError(`${name} must not embed credentials; use NPM_TOKEN / TWINE_PASSWORD`);
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url;
}

function run(cmd, args, opts = {}) {
  process.stdout.write(`\n$ ${[cmd, ...args].join(" ")}\n`);
  const res = spawnSync(cmd, args, { stdio: "inherit", shell: process.platform === "win32", ...opts });
  if (res.error) throw new ReleaseError(`${cmd}: ${res.error.message}`);
  if (res.status !== 0) throw new ReleaseError(`${[cmd, ...args].join(" ")} exited with ${res.status}`);
}

function python() {
  const configured = process.env.PYTHON?.trim();
  if (configured) return configured.split(/\s+/);
  return process.platform === "win32" ? ["py", "-3"] : ["python3"];
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function npmPackages() {
  return NPM_PACKAGES.map((dir) => {
    const file = join(dir, "package.json");
    if (!existsSync(file)) throw new ReleaseError(`missing ${file}`);
    const pkg = readJson(file);
    if (!pkg.name?.startsWith("@rotaengine/")) throw new ReleaseError(`package name ${pkg.name} is not in the @rotaengine scope`);
    if (pkg.private) throw new ReleaseError(`${pkg.name} is marked private`);
    if (pkg.publishConfig?.access !== "public") throw new ReleaseError(`${pkg.name}: publishConfig.access must be "public"`);
    return { dir, name: pkg.name, version: pkg.version };
  });
}

function pythonVersions() {
  const pyproject = readFileSync(join(PY_PKG, "pyproject.toml"), "utf8").match(/^version\s*=\s*"([^"]+)"/m)?.[1];
  const module = readFileSync(join(PY_PKG, "src", "agent_trace", "__init__.py"), "utf8").match(/^__version__\s*=\s*"([^"]+)"/m)?.[1];
  return { pyproject, module };
}

/** Every artifact of one release carries the same version. */
function checkVersions(packages) {
  const { pyproject, module } = pythonVersions();
  const seen = new Map(packages.map((p) => [p.name, p.version]));
  seen.set("pyproject.toml", pyproject);
  seen.set("agent_trace.__version__", module);
  const versions = new Set(seen.values());
  if (versions.size !== 1 || versions.has(undefined)) {
    throw new ReleaseError(`versions differ: ${[...seen].map(([k, v]) => `${k}=${v ?? "?"}`).join(", ")}`);
  }
  return [...versions][0];
}

function publishNpm(opts, scratch, packages) {
  const registry = registryUrl("NPM_REGISTRY", process.env.NPM_REGISTRY, DEFAULT_NPM_REGISTRY);
  if (!opts.dryRun && !process.env.NPM_TOKEN) throw new ReleaseError("NPM_TOKEN is not set");
  const authKey = `//${registry.host}${registry.pathname}:_authToken`;
  const userconfig = join(scratch, "npmrc");
  // The literal ${NPM_TOKEN} is expanded by npm at run time; the token never lands on disk.
  writeFileSync(userconfig, `@rotaengine:registry=${registry.href}\n${authKey}=\${NPM_TOKEN}\n`, { mode: 0o600 });
  const done = [];
  for (const pkg of packages) {
    const args = ["publish", "--access", "public", "--registry", registry.href, "--userconfig", userconfig];
    if (opts.dryRun) args.push("--dry-run");
    run("npm", args, { cwd: pkg.dir });
    done.push(`${pkg.name}@${pkg.version} → ${registry.href}`);
  }
  return done;
}

function publishPypi(opts, scratch) {
  const url = registryUrl("PYPI_URL", process.env.PYPI_URL, DEFAULT_PYPI_URL);
  if (!opts.dryRun && (!process.env.TWINE_USERNAME || !process.env.TWINE_PASSWORD)) throw new ReleaseError("TWINE_USERNAME and TWINE_PASSWORD must be set");
  const [py, ...pyArgs] = python();
  const out = join(scratch, "py-dist");
  run(py, [...pyArgs, "-m", "build", "--outdir", out, PY_PKG]);
  const built = readdirSync(out).filter((f) => f.endsWith(".whl") || f.endsWith(".tar.gz"));
  const wheel = built.find((f) => f.endsWith(".whl"));
  if (!wheel || !wheel.startsWith("rotaengine_agent_trace-")) throw new ReleaseError(`unexpected build output: ${built.join(", ") || "nothing"}`);
  run(py, [...pyArgs, "-m", "twine", "check", "--strict", ...built.map((f) => join(out, f))]);
  if (!opts.dryRun) run(py, [...pyArgs, "-m", "twine", "upload", "--non-interactive", "--repository-url", url.href, ...built.map((f) => join(out, f))]);
  return [`${built.join(", ")} → ${url.href}${opts.dryRun ? " (dry run: not uploaded)" : ""}`];
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const targets = opts.only ? [opts.only] : ["npm", "pypi"];
  // Validate everything up front: a half-published release is worse than none.
  const packages = npmPackages();
  const version = checkVersions(packages);
  if (targets.includes("npm")) registryUrl("NPM_REGISTRY", process.env.NPM_REGISTRY, DEFAULT_NPM_REGISTRY);
  if (targets.includes("pypi")) registryUrl("PYPI_URL", process.env.PYPI_URL, DEFAULT_PYPI_URL);

  if (!opts.skipTests) run("npm", ["test"], { cwd: ROOT });
  const scratch = mkdtempSync(join(tmpdir(), "agent-trace-release-"));
  const done = [];
  try {
    if (targets.includes("npm")) done.push(...publishNpm(opts, scratch, packages));
    if (targets.includes("pypi")) done.push(...publishPypi(opts, scratch));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  process.stdout.write(`\nreleased ${version}${opts.dryRun ? " (dry run)" : ""}:\n${done.map((d) => `  ${d}`).join("\n")}\n`);
}

try {
  main();
} catch (err) {
  process.stderr.write(`release: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
