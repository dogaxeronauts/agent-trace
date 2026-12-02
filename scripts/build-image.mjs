#!/usr/bin/env node
/**
 * Builds the agent-trace package registry image (npm + PyPI SDKs baked in):
 *
 *   node scripts/build-image.mjs            → rotaengine/agent-trace-registry:<version>
 *   node scripts/build-image.mjs --save     → also dist-image/agent-trace-registry-<version>.tar.gz
 *                                             (for `docker load` on an offline customer host)
 *
 * <version> comes from package.json and must equal packages/python/pyproject.toml:
 * one image tag = one SDK version on both ecosystems.
 *
 *   IMAGE_REPO   image name (default rotaengine/agent-trace-registry)
 *   DOCKER       docker binary (default docker)
 */
import { spawn, spawnSync } from "node:child_process";
import { createWriteStream, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createGzip } from "node:zlib";
import { pipeline } from "node:stream/promises";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DOCKER = process.env.DOCKER || "docker";
const REPO = process.env.IMAGE_REPO || "rotaengine/agent-trace-registry";

class ImageError extends Error {}

function parseArgs(argv) {
  const opts = { save: false };
  for (const a of argv) {
    if (a === "--save") opts.save = true;
    else throw new ImageError(`unknown argument ${a} (only --save)`);
  }
  return opts;
}

export function versions(root = ROOT) {
  const npm = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
  const toml = readFileSync(join(root, "packages", "python", "pyproject.toml"), "utf8");
  const project = /^\[project\][\s\S]*?^version\s*=\s*"([^"]+)"/m.exec(toml);
  if (typeof npm !== "string" || !project) throw new ImageError("cannot read the version from package.json / pyproject.toml");
  return { npm, pypi: project[1] };
}

function run(args) {
  const r = spawnSync(DOCKER, args, { cwd: ROOT, stdio: "inherit" });
  if (r.error) throw new ImageError(`${DOCKER}: ${r.error.message}`);
  if (r.status !== 0) throw new ImageError(`${DOCKER} ${args[0]} failed (exit ${r.status})`);
}

async function save(tag, file) {
  mkdirSync(dirname(file), { recursive: true });
  const partial = `${file}.partial`;
  const child = spawn(DOCKER, ["save", tag], { cwd: ROOT, stdio: ["ignore", "pipe", "inherit"] });
  const exited = new Promise((ok, fail) => {
    child.on("error", (e) => fail(new ImageError(`${DOCKER}: ${e.message}`)));
    child.on("close", (code) => (code === 0 ? ok() : fail(new ImageError(`${DOCKER} save failed (exit ${code})`))));
  });
  try {
    await Promise.all([pipeline(child.stdout, createGzip({ level: 9 }), createWriteStream(partial)), exited]);
    renameSync(partial, file);
  } catch (err) {
    rmSync(partial, { force: true });
    throw err;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const v = versions();
  if (v.npm !== v.pypi) throw new ImageError(`version mismatch: package.json ${v.npm} vs pyproject.toml ${v.pypi}`);
  const tag = `${REPO}:${v.npm}`;
  run(["build", "-f", "deploy/registry-image/Dockerfile", "--build-arg", `VERSION=${v.npm}`, "-t", tag, "."]);
  process.stdout.write(`\nbuilt ${tag}\n`);
  if (opts.save) {
    const file = join(ROOT, "dist-image", `agent-trace-registry-${v.npm}.tar.gz`);
    await save(tag, file);
    process.stdout.write(`saved ${file}\n  on the customer host: docker load -i ${basename(file)}\n`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`image: ${err instanceof ImageError ? err.message : err?.stack ?? err}\n`);
    process.exit(1);
  });
}
