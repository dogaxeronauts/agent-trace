#!/usr/bin/env node
/**
 * Writes site/index.html, the static copy of the setup page, from
 * ui/setup.html (the same template `GET /setup` serves). The static copy has
 * no server URL in it: the page asks for one (or takes `#url=`). The CSP hash
 * is computed by setuppage.ts, so nothing here is edited by hand.
 *
 *   node scripts/build-site.mjs           write site/index.html
 *   node scripts/build-site.mjs --check   exit 1 when site/index.html is stale
 *
 * Run after `tsc` (it imports dist/src/ui/setuppage.js).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { loadSetupPage } = await import(pathToFileURL(join(ROOT, "dist", "src", "ui", "setuppage.js")).href);

const target = join(ROOT, "site", "index.html");
const { html } = loadSetupPage(join(ROOT, "ui", "setup.html")).render(undefined);

if (process.argv.includes("--check")) {
  let current = "";
  try {
    current = readFileSync(target, "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  if (current !== html) {
    process.stderr.write("site/index.html is stale: run `node scripts/build-site.mjs`\n");
    process.exitCode = 1;
  }
} else {
  writeFileSync(target, html);
  process.stdout.write(`wrote ${target}\n`);
}
