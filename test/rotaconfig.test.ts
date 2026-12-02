import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import { CONFIG_DIR, CONFIG_FILE, findRotaConfig, installEnv, loadRotaConfig, modeFromFlags, NPM_TOKEN_VAR, parseRotaConfig, RotaConfigError } from "../src/rotaconfig.js";

const TOKEN = "npm-token-SECRET-0123456789";
const PASSWORD = "p@ss:w/rd SECRET";

const FULL = `
# from the RotaEngine admin
AGENT_TRACE_URL=https://rotaengine.example.com/agenttrace
AGENT_TRACE_PUBLIC_KEY=pk-at-abcdefghijkl
AGENT_TRACE_SECRET_KEY="sk-at-${"s".repeat(32)}"
AGENT_TRACE_MODE=stop
AGENT_TRACE_AGENT=ops
ROTAENGINE_NPM_REGISTRY=https://npm.example.com/private
${NPM_TOKEN_VAR}=${TOKEN}
ROTAENGINE_PYPI_URL=https://pypi.example.com/simple/
ROTAENGINE_PYPI_USER=customer
ROTAENGINE_PYPI_PASSWORD='${PASSWORD}'
OPENAI_API_KEY=sk-not-ours
`;

describe("rotaengine.env lookup", () => {
  const exists = (set: string[]) => (p: string) => set.includes(p);
  const cwd = resolve("/w", "proj");
  const home = resolve("/h");
  const local = join(cwd, CONFIG_FILE);
  const global = join(home, CONFIG_DIR, CONFIG_FILE);

  it("--config wins over ./ and ~/", () => {
    const flagged = join(cwd, "other.env");
    assert.equal(findRotaConfig({ flag: "other.env", cwd, home }, exists([flagged, local, global])), flagged);
  });
  it("./rotaengine.env wins over ~/.rotaengine/rotaengine.env", () => {
    assert.equal(findRotaConfig({ cwd, home }, exists([local, global])), local);
    assert.equal(findRotaConfig({ cwd, home }, exists([global])), global);
  });
  it("nothing found → undefined; a missing --config is an error, not a fallthrough", () => {
    assert.equal(findRotaConfig({ cwd, home }, exists([])), undefined);
    assert.throws(() => findRotaConfig({ flag: "nope.env", cwd, home }, exists([global])), RotaConfigError);
  });
});

describe("rotaengine.env parsing", () => {
  it("reads only AGENT_TRACE_* and ROTAENGINE_*, normalizes registry URLs", () => {
    const c = parseRotaConfig(FULL, "/x/rotaengine.env");
    assert.equal(c.url, "https://rotaengine.example.com/agenttrace");
    assert.equal(c.publicKey, "pk-at-abcdefghijkl");
    assert.equal(c.secretKey, `sk-at-${"s".repeat(32)}`);
    assert.equal(c.mode, "stop");
    assert.equal(c.agent, "ops");
    assert.deepEqual(c.npm, { registry: "https://npm.example.com/private/", token: TOKEN });
    assert.deepEqual(c.pypi, { indexUrl: "https://pypi.example.com/simple/", user: "customer", password: PASSWORD });
    assert.ok(!JSON.stringify(c).includes("sk-not-ours"), "other keys are never read");
  });

  it("rejects bad registry URLs by key name, never echoing the value", () => {
    const cases = [
      `ROTAENGINE_NPM_REGISTRY=ftp://npm.example.com/`,
      `ROTAENGINE_NPM_REGISTRY=https://u:${TOKEN}@npm.example.com/`,
      `ROTAENGINE_NPM_REGISTRY=https://npm.example.com/?t=${TOKEN}`,
      `ROTAENGINE_PYPI_URL=not a url ${TOKEN}`,
    ];
    for (const text of cases) {
      assert.throws(
        () => parseRotaConfig(text, "f"),
        (err: unknown) => err instanceof RotaConfigError && /ROTAENGINE_(NPM_REGISTRY|PYPI_URL)/.test(err.message) && !err.message.includes(TOKEN),
        text,
      );
    }
  });

  it("rejects half-configured registries", () => {
    assert.throws(() => parseRotaConfig(`${NPM_TOKEN_VAR}=${TOKEN}`, "f"), /ROTAENGINE_NPM_REGISTRY/);
    assert.throws(() => parseRotaConfig(`ROTAENGINE_PYPI_USER=c`, "f"), /ROTAENGINE_PYPI_URL/);
    assert.throws(() => parseRotaConfig(`ROTAENGINE_PYPI_URL=https://p.example.com/simple/\nROTAENGINE_PYPI_PASSWORD=x`, "f"), /ROTAENGINE_PYPI_USER/);
  });

  it("an empty file is a valid config with nothing set", () => {
    const c = parseRotaConfig("", "f");
    assert.equal(c.url, undefined);
    assert.equal(c.npm, undefined);
    assert.equal(c.pypi, undefined);
  });

  it("warns about a group/other-readable file on POSIX only, naming the path only", () => {
    const dir = mkdtempSync(join(tmpdir(), "at-rc-"));
    try {
      const path = join(dir, CONFIG_FILE);
      writeFileSync(path, FULL, { mode: 0o644 });
      const warnings: string[] = [];
      loadRotaConfig(path, (l) => warnings.push(l), undefined, "linux");
      if (process.platform !== "win32") {
        assert.equal(warnings.length, 1);
        assert.ok(warnings[0]!.includes(path) && !warnings[0]!.includes(TOKEN));
      }
      const none: string[] = [];
      loadRotaConfig(path, (l) => none.push(l), undefined, "win32");
      assert.deepEqual(none, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an unreadable file is a RotaConfigError", () => {
    assert.throws(() => loadRotaConfig(join(tmpdir(), "does-not-exist-rotaengine.env"), () => undefined), RotaConfigError);
  });
});

describe("--stream / --stop / --mode", () => {
  it("shorthands map to the mode; none given → undefined", () => {
    assert.equal(modeFromFlags({ stream: true, stop: false, mode: undefined }), "stream");
    assert.equal(modeFromFlags({ stream: false, stop: true, mode: undefined }), "stop");
    assert.equal(modeFromFlags({ stream: false, stop: false, mode: "stop" }), "stop");
    assert.equal(modeFromFlags({ stream: false, stop: false, mode: undefined }), undefined);
  });
  it("the mode may be said once, and must be valid", () => {
    assert.throws(() => modeFromFlags({ stream: true, stop: true, mode: undefined }), RotaConfigError);
    assert.throws(() => modeFromFlags({ stream: true, stop: false, mode: "stream" }), RotaConfigError);
    assert.throws(() => modeFromFlags({ stream: false, stop: false, mode: "fast" }), /bad --mode/);
  });
});

describe("install environment", () => {
  const registry = parseRotaConfig(FULL, "f");

  it("npm: a throwaway global npmrc with a token reference (never the token), 0600, removed by cleanup", () => {
    const root = mkdtempSync(join(tmpdir(), "at-rc-"));
    try {
      const r = installEnv("npm", registry, root);
      const env = Object.fromEntries(r.env);
      const file = env.npm_config_globalconfig!;
      assert.ok(file.startsWith(root));
      const text = readFileSync(file, "utf8");
      assert.equal(text, `@rotaengine:registry=https://npm.example.com/private/\n//npm.example.com/private/:_authToken=\${${NPM_TOKEN_VAR}}\n`);
      assert.ok(!text.includes(TOKEN), "the token itself is never written to disk");
      assert.equal(env[NPM_TOKEN_VAR], TOKEN, "the token travels in the child env");
      if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
      assert.ok(r.note && !r.note.includes(TOKEN));
      r.cleanup();
      assert.equal(existsSync(file), false);
      r.cleanup(); // idempotent
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("pnpm uses the same npmrc; a registry without a token injects no token", () => {
    const root = mkdtempSync(join(tmpdir(), "at-rc-"));
    try {
      const r = installEnv("pnpm", { npm: { registry: "https://npm.example.com/", token: undefined } }, root);
      assert.deepEqual(r.env.map(([k]) => k), ["npm_config_globalconfig"]);
      assert.equal(readFileSync(r.env[0]![1], "utf8"), "@rotaengine:registry=https://npm.example.com/\n");
      r.cleanup();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("pip: PIP_INDEX_URL with URL-encoded credentials; the note shows no password", () => {
    const r = installEnv("pip", registry);
    assert.equal(r.env.length, 1);
    const [key, value] = r.env[0]!;
    assert.equal(key, "PIP_INDEX_URL");
    const u = new URL(value);
    assert.equal(decodeURIComponent(u.username), "customer");
    assert.equal(decodeURIComponent(u.password), PASSWORD);
    assert.equal(`${u.protocol}//${u.host}${u.pathname}`, "https://pypi.example.com/simple/");
    assert.ok(r.note && !r.note.includes(PASSWORD) && !r.note.includes(encodeURIComponent(PASSWORD)));
  });

  it("yarn / bun / no registry configured: nothing injected", () => {
    for (const kind of ["yarn", "bun"] as const) assert.deepEqual(installEnv(kind, registry).env, []);
    assert.deepEqual(installEnv("npm", {}).env, []);
    assert.deepEqual(installEnv("pip", {}).env, []);
    assert.equal(installEnv("npm", {}).note, undefined);
  });
});

describe("rotaengine.env on disk", () => {
  it("found under ~/.rotaengine when the project has none", () => {
    const home = mkdtempSync(join(tmpdir(), "at-rc-home-"));
    const cwd = mkdtempSync(join(tmpdir(), "at-rc-cwd-"));
    try {
      mkdirSync(join(home, CONFIG_DIR));
      writeFileSync(join(home, CONFIG_DIR, CONFIG_FILE), FULL);
      const path = findRotaConfig({ cwd, home });
      assert.equal(path, join(home, CONFIG_DIR, CONFIG_FILE));
      assert.equal(loadRotaConfig(path!, () => undefined, undefined, "win32").publicKey, "pk-at-abcdefghijkl");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
