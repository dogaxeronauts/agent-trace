import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  ConnectError,
  detectProject,
  findNodeEntry,
  gitignoreWith,
  insertRegister,
  installCommand,
  moduleStyle,
  quickConnect,
  readOptional,
  renderInsertDiff,
  REGISTER_SPECIFIER,
  type ConnectIO,
  type QuickConnectOptions,
} from "../src/quickconnect.js";

const PK = "pk-at-abcdefghijkl";
const SK = `sk-at-${"s".repeat(32)}`;

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "at-qc-"));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

const mem = (files: Record<string, string>) => (path: string): string | undefined => {
  const key = Object.keys(files).find((k) => path.replace(/\\/g, "/").endsWith(`/${k}`));
  return key === undefined ? undefined : files[key];
};

describe("quick-connect detection", () => {
  it("finds the entry from main, bin, scripts.start and common names", () => {
    const d = "/p";
    assert.equal(findNodeEntry(d, { main: "server.js" }, mem({ "server.js": "" })), join(d, "server.js"));
    assert.equal(findNodeEntry(d, { bin: { x: "./cli.mjs" } }, mem({ "cli.mjs": "" })), join(d, "cli.mjs"));
    assert.equal(findNodeEntry(d, { scripts: { start: "node --env-file=.env agent.mjs" } }, mem({ "agent.mjs": "" })), join(d, "agent.mjs"));
    assert.equal(findNodeEntry(d, { scripts: { start: "tsx watch src/app.ts" } }, mem({ "src/app.ts": "" })), join(d, "src/app.ts"));
    assert.equal(findNodeEntry(d, {}, mem({ "index.js": "" })), join(d, "index.js"));
    assert.equal(findNodeEntry(d, { main: "missing.js" }, mem({})), undefined);
  });

  it("swaps a build output for its source file", () => {
    assert.equal(findNodeEntry("/p", { main: "dist/index.js" }, mem({ "dist/index.js": "", "src/index.ts": "" })), join("/p", "src/index.ts"));
    assert.equal(findNodeEntry("/p", { main: "dist/index.js" }, mem({ "dist/index.js": "" })), join("/p", "dist/index.js"));
  });

  it("detects node package manager, frameworks and an existing install", () => {
    const p = detectProject("/p", mem({ "package.json": JSON.stringify({ main: "a.js", dependencies: { "@langchain/langgraph": "1", "@rotaengine/agent-trace": "1" } }), "a.js": "", "pnpm-lock.yaml": "" }));
    assert.equal(p.kind, "node");
    if (p.kind !== "node") return;
    assert.equal(p.packageManager, "pnpm");
    assert.deepEqual(p.frameworks, ["LangChain / LangGraph"]);
    assert.equal(p.installed, true);
    assert.deepEqual(installCommand(p), { cmd: "pnpm", args: ["add", "@rotaengine/agent-trace"] });
  });

  it("detects python with its venv; no venv means no install command", () => {
    const withVenv = detectProject("/p", mem({ "requirements.txt": "crewai==0.80\nlanggraph", ".venv/pyvenv.cfg": "" }), "linux", {});
    assert.equal(withVenv.kind, "python");
    assert.deepEqual(withVenv.frameworks, ["LangGraph", "CrewAI"]);
    assert.deepEqual(installCommand(withVenv), { cmd: join("/p", ".venv", "bin", "python"), args: ["-m", "pip", "install", "--upgrade", "rotaengine-agent-trace"] });
    const bare = detectProject("/p", mem({ "pyproject.toml": "[project]" }), "linux", {});
    assert.equal(installCommand(bare), undefined);
    assert.deepEqual(installCommand(bare, "python3"), { cmd: "python3", args: ["-m", "pip", "install", "--upgrade", "rotaengine-agent-trace"] });
  });

  it("refuses a folder that is not a project", () => {
    assert.throws(() => detectProject("/p", mem({})), ConnectError);
  });
});

describe("quick-connect code change", () => {
  it("picks ESM or CJS from extension, package type and syntax", () => {
    assert.equal(moduleStyle("a.mjs", "", undefined), "esm");
    assert.equal(moduleStyle("a.cjs", "", "module"), "cjs");
    assert.equal(moduleStyle("a.ts", "", undefined), "esm");
    assert.equal(moduleStyle("a.js", "const x = require('x')", "module"), "esm");
    assert.equal(moduleStyle("a.js", "import x from 'x';", undefined), "esm");
    assert.equal(moduleStyle("a.js", "const x = require('x')", undefined), "cjs");
  });

  it("inserts first, after a shebang and use strict, and is idempotent", () => {
    const esm = insertRegister("#!/usr/bin/env node\nimport x from 'x';\n", "esm");
    assert.equal(esm.line, 2);
    assert.match(esm.text, new RegExp(`^#!/usr/bin/env node\\nimport "${REGISTER_SPECIFIER}";`));
    assert.equal(insertRegister(esm.text, "esm").changed, false);

    const cjs = insertRegister('"use strict";\r\nconst a = require("a");\r\n', "cjs");
    assert.equal(cjs.line, 2);
    assert.ok(cjs.text.startsWith(`"use strict";\r\nrequire("${REGISTER_SPECIFIER}");`), "keeps CRLF");
    assert.equal(insertRegister('import "agent-trace/register";\n', "esm").changed, false, "old unscoped name counts");
  });

  it("renders a diff with the added line", () => {
    const before = "import a from 'a';\nrun();\n";
    const diff = renderInsertDiff("agent.mjs", before, insertRegister(before, "esm"));
    assert.match(diff, /^--- a\/agent\.mjs\n\+\+\+ b\/agent\.mjs\n@@ -1,2 \+1,3 @@\n\+import "@rotaengine\/agent-trace\/register";.*\n import a from 'a';\n run\(\);$/);
  });

  it("adds .env and the backup to .gitignore once", () => {
    const entries = [".env", "*.agent-trace.bak"];
    assert.equal(gitignoreWith(undefined, entries), "# agent-trace: keys live in .env\n.env\n*.agent-trace.bak\n");
    const next = gitignoreWith("node_modules", entries)!;
    assert.match(next, /^node_modules\n\n# agent-trace.*\n\.env\n\*\.agent-trace\.bak\n$/);
    assert.equal(gitignoreWith(next, entries), undefined);
    assert.equal(gitignoreWith(".env*\n*.agent-trace.bak\n", entries), undefined);
  });
});

interface Fake {
  io: ConnectIO;
  lines: string[];
  calls: Array<{ path: string; auth: string | null; body?: string }>;
  runs: string[];
}

function fake(opts: { pingStatus?: number; installCode?: number; confirm?: boolean; ui?: boolean; tarball?: boolean } = {}): Fake {
  const lines: string[] = [];
  const calls: Fake["calls"] = [];
  const runs: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const headers = new Headers(init?.headers);
    calls.push({ path: url.pathname, auth: headers.get("authorization"), ...(typeof init?.body === "string" ? { body: init.body } : {}) });
    if (url.pathname.endsWith("/v1/ping")) {
      const status = opts.pingStatus ?? 200;
      return new Response(JSON.stringify(status === 200 ? { ok: true, org: "Acme", keyName: "ops", publicKey: PK, ...(opts.ui ? { ui: true } : {}) } : { error: "x" }), { status, headers: { "content-type": "application/json" } });
    }
    if (url.pathname.endsWith("/cli.tgz")) {
      return opts.tarball ? new Response(new Uint8Array([0x1f, 0x8b]), { status: 200, headers: { "content-type": "application/gzip" } }) : new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ accepted: 1, results: [{ turn: 1 }] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const io: ConnectIO = {
    out: (l) => lines.push(l),
    secretKey: async () => SK,
    confirm: async () => opts.confirm ?? true,
    run: async (cmd, args) => {
      runs.push([cmd, ...args].join(" "));
      return opts.installCode ?? 0;
    },
    read: readOptional,
    write: (p, t) => writeFileSync(p, t),
    fetch: fetchImpl,
    now: () => 1_700_000_000_000,
  };
  return { io, lines, calls, runs };
}

const base = (dir: string, extra: Partial<QuickConnectOptions> = {}): QuickConnectOptions => ({
  dir,
  url: "https://rotaengine.example.com/agenttrace",
  publicKey: PK,
  mode: "stream",
  noCode: false,
  noInstall: false,
  yes: false,
  print: false,
  shell: "dotenv",
  ...extra,
});

describe("quick-connect flow", () => {
  it("ping → install → import (confirmed) → .env + .gitignore → check turn, under the URL prefix", async () => {
    const dir = project({ "package.json": JSON.stringify({ name: "ops-agent", type: "module", main: "agent.mjs", dependencies: { "@langchain/langgraph": "1" } }), "agent.mjs": "import { x } from 'y';\nx();\n" });
    try {
      const f = fake();
      const r = await quickConnect(base(dir), f.io);
      assert.deepEqual(f.calls.map((c) => c.path), ["/agenttrace/v1/ping", "/agenttrace/cli.tgz", "/agenttrace/v1/turns"]);
      assert.equal(f.calls[0]!.auth, `Basic ${Buffer.from(`${PK}:${SK}`).toString("base64")}`);
      assert.deepEqual(f.runs, ["npm install @rotaengine/agent-trace"]);
      assert.ok(readFileSync(join(dir, "agent.mjs"), "utf8").startsWith(`import "${REGISTER_SPECIFIER}";`));
      const env = readFileSync(join(dir, ".env"), "utf8");
      for (const k of ["AGENT_TRACE_URL=https://rotaengine.example.com/agenttrace", "AGENT_TRACE_MODE=stream", `AGENT_TRACE_PUBLIC_KEY=${PK}`, `AGENT_TRACE_SECRET_KEY=${SK}`, "AGENT_TRACE_AGENT=ops-agent"]) assert.ok(env.includes(k), k);
      assert.match(readFileSync(join(dir, ".gitignore"), "utf8"), /^\.env$/m);
      const sent = JSON.parse(f.calls[2]!.body!) as { agent: string; sessionId: string };
      assert.equal(sent.agent, "ops-agent");
      assert.match(sent.sessionId, /^connect-check-/);
      assert.equal(r.checkTurn, true);
      assert.ok(!f.lines.join("\n").includes(SK), "the secret is never printed");
      assert.ok(!f.lines.some((l) => l.includes("→ open")), "an API without a viewer gets no 'open' link");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("installs the SDK from the server's own tarball when no npm registry is configured", async () => {
    const dir = project({ "package.json": JSON.stringify({ name: "ops-agent", type: "module", main: "agent.mjs" }), "agent.mjs": "x();\n" });
    try {
      const f = fake({ tarball: true });
      await quickConnect({ ...base(dir), yes: true }, f.io);
      assert.deepEqual(f.runs, ["npm install https://rotaengine.example.com/agenttrace/cli.tgz"]);
      assert.ok(f.lines.some((l) => l.includes("from the server, no registry needed")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a configured npm registry wins over the server tarball, which is then not even probed", async () => {
    const dir = project({ "package.json": JSON.stringify({ name: "ops-agent", type: "module", main: "agent.mjs" }), "agent.mjs": "x();\n" });
    try {
      const f = fake({ tarball: true });
      await quickConnect({ ...base(dir), yes: true, registry: { npm: { registry: "https://npm.example.com/", token: undefined } } }, f.io);
      assert.deepEqual(f.runs, ["npm install @rotaengine/agent-trace"]);
      assert.ok(!f.calls.some((c) => c.path.endsWith("/cli.tgz")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("links the viewer only when the server says it has one (test UI: ui=true)", async () => {
    const dir = project({ "package.json": JSON.stringify({ name: "ops-agent", type: "module", main: "agent.mjs" }), "agent.mjs": "x();\n" });
    try {
      const f = fake({ ui: true });
      const r = await quickConnect({ ...base(dir), noInstall: true }, f.io);
      assert.equal(r.ping?.viewer, true);
      assert.ok(f.lines.some((l) => l.includes("→ open https://rotaengine.example.com/agenttrace")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a rejected key changes nothing", async () => {
    const dir = project({ "package.json": JSON.stringify({ main: "a.js" }), "a.js": "require('x');\n" });
    try {
      const f = fake({ pingStatus: 401 });
      await assert.rejects(quickConnect(base(dir), f.io), /401 — the public\/secret key pair was rejected/);
      assert.deepEqual(f.runs, []);
      assert.equal(existsSync(join(dir, ".env")), false);
      assert.equal(readFileSync(join(dir, "a.js"), "utf8"), "require('x');\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a failed install stops before the code and .env", async () => {
    const dir = project({ "package.json": JSON.stringify({ main: "a.js" }), "a.js": "require('x');\n" });
    try {
      await assert.rejects(quickConnect(base(dir), fake({ installCode: 1 }).io), /exited with 1.*Nothing else was changed/s);
      assert.equal(existsSync(join(dir, ".env")), false);
      assert.equal(readFileSync(join(dir, "a.js"), "utf8"), "require('x');\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("declined diff and --no-code leave the code alone but still write .env", async () => {
    for (const extra of [{}, { noCode: true }] as const) {
      const dir = project({ "package.json": JSON.stringify({ main: "a.js", dependencies: { "@rotaengine/agent-trace": "1" } }), "a.js": "require('x');\n" });
      try {
        const f = fake({ confirm: false });
        const r = await quickConnect(base(dir, extra), f.io);
        assert.equal(readFileSync(join(dir, "a.js"), "utf8"), "require('x');\n");
        assert.equal(r.codeChanged, undefined);
        assert.ok(existsSync(join(dir, ".env")));
        assert.deepEqual(f.runs, [], "already a dependency");
        assert.match(f.lines.join("\n"), /agent-trace run/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("--print pings, prints a masked block and writes nothing", async () => {
    const dir = project({ "package.json": JSON.stringify({ main: "a.js" }), "a.js": "" });
    try {
      const f = fake();
      await quickConnect(base(dir, { print: true }), f.io);
      const text = f.lines.join("\n");
      assert.match(text, /AGENT_TRACE_SECRET_KEY="?sk-at-…\(38 chars/);
      assert.ok(!text.includes(SK));
      assert.deepEqual(f.runs, []);
      assert.equal(existsSync(join(dir, ".env")), false);
      assert.deepEqual(f.calls.map((c) => c.path), ["/agenttrace/v1/ping"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("local mode (no URL): installs from npm and adds the import, but asks for no key, calls no server, writes no .env", async () => {
    const dir = project({ "package.json": JSON.stringify({ name: "ops-agent", type: "module", main: "agent.mjs" }), "agent.mjs": "x();\n" });
    try {
      const f = fake({ tarball: true });
      f.io.secretKey = async () => assert.fail("local mode must not ask for a secret");
      const r = await quickConnect({ ...base(dir), url: undefined, publicKey: undefined, yes: true }, f.io);
      assert.deepEqual(f.calls, [], "no ping, no tarball probe, no check turn");
      assert.deepEqual(f.runs, ["npm install @rotaengine/agent-trace"]);
      assert.ok(readFileSync(join(dir, "agent.mjs"), "utf8").startsWith(`import "${REGISTER_SPECIFIER}";`));
      assert.equal(existsSync(join(dir, ".env")), false);
      assert.equal(existsSync(join(dir, ".gitignore")), false);
      assert.equal(r.ping, undefined);
      assert.equal(r.checkTurn, false);
      assert.ok(f.lines.some((l) => l.startsWith("target    local")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("local mode: python is one pip install; --print needs a URL; a URL needs its public key", async () => {
    const dir = project({ "pyproject.toml": '[project]\nname = "py"\n', ".venv/pyvenv.cfg": "home = x\n" });
    try {
      const f = fake();
      await quickConnect({ ...base(dir), url: undefined, publicKey: undefined }, f.io);
      assert.equal(f.runs.length, 1);
      assert.match(f.runs[0]!, /-m pip install --upgrade rotaengine-agent-trace$/);
      assert.equal(existsSync(join(dir, ".env")), false);
      await assert.rejects(quickConnect({ ...base(dir), url: undefined, publicKey: undefined, print: true }, fake().io), ConnectError);
      await assert.rejects(quickConnect({ ...base(dir), publicKey: undefined }, fake().io), /AGENT_TRACE_PUBLIC_KEY is required/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("python: pip in the venv, no code change, project name pinned for the SDK", async () => {
    const dir = project({ "pyproject.toml": '[project]\nname = "Py Ops"\n', "requirements.txt": "langgraph\n", ".venv/pyvenv.cfg": "home = x\n" });
    try {
      const f = fake();
      const r = await quickConnect(base(dir), f.io);
      assert.equal(f.runs.length, 1);
      assert.match(f.runs[0]!, /-m pip install --upgrade rotaengine-agent-trace$/);
      assert.equal(r.codeChanged, undefined);
      // The Python adapters would otherwise name turns after the framework ("langgraph").
      assert.match(readFileSync(join(dir, ".env"), "utf8"), /^AGENT_TRACE_AGENT=py-ops$/m);
      assert.equal((JSON.parse(f.calls[1]!.body!) as { agent: string }).agent, "py-ops");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("quick-connect with rotaengine.env registry settings", () => {
  const TOKEN = "npm-token-SECRET-0123456789";

  it("hands the registry to the install child env only; nothing reaches .env, .npmrc or the log", async () => {
    const dir = project({ "package.json": JSON.stringify({ name: "ops-agent", type: "module", main: "agent.mjs" }), "agent.mjs": "x();\n" });
    try {
      const f = fake();
      let seen: Record<string, string> = {};
      let npmrc = "";
      const io: ConnectIO = {
        ...f.io,
        run: async (_cmd, _args, _cwd, env) => {
          seen = Object.fromEntries(env);
          npmrc = readFileSync(seen.npm_config_globalconfig!, "utf8");
          return 0;
        },
      };
      await quickConnect({ ...base(dir), yes: true, registry: { npm: { registry: "https://npm.example.com/", token: TOKEN } } }, io);
      assert.equal(seen.ROTAENGINE_NPM_TOKEN, TOKEN);
      assert.ok(npmrc.includes("@rotaengine:registry=https://npm.example.com/") && !npmrc.includes(TOKEN));
      assert.equal(existsSync(seen.npm_config_globalconfig!), false, "the throwaway npmrc is removed after the install");
      assert.equal(existsSync(join(dir, ".npmrc")), false);
      const env = readFileSync(join(dir, ".env"), "utf8");
      assert.ok(!env.includes("ROTAENGINE_") && !env.includes(TOKEN));
      const log = f.lines.join("\n");
      assert.ok(!log.includes(TOKEN) && !log.includes(SK));
      assert.ok(log.includes("[@rotaengine → https://npm.example.com/ (token from config)]"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("removes the throwaway npmrc even when the install fails, and names the config keys, not values", async () => {
    const dir = project({ "package.json": JSON.stringify({ name: "ops-agent", type: "module", main: "agent.mjs" }), "agent.mjs": "x();\n" });
    try {
      const f = fake();
      let rc = "";
      const io: ConnectIO = { ...f.io, run: async (_c, _a, _d, env) => ((rc = Object.fromEntries(env).npm_config_globalconfig!), 1) };
      await assert.rejects(
        quickConnect({ ...base(dir), yes: true, registry: { npm: { registry: "https://npm.example.com/", token: TOKEN } } }, io),
        (err: unknown) => err instanceof ConnectError && err.message.includes("ROTAENGINE_") && !err.message.includes(TOKEN),
      );
      assert.equal(existsSync(rc), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
