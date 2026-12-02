import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { Config } from "../src/core/config.js";
import { defaultPing, login, LoginError, logout, parseLoginArgs, readIfExists, writeOwnerOnly, type LoginIO } from "../src/login.js";
import { removeEnvKeys, RotaConfigError, upsertEnv } from "../src/rotaconfig.js";
import { KeyStore } from "../src/server/keys.js";
import { startUiServer } from "../src/ui/server.js";
import { loadSetupPage, SETUP_URL_PLACEHOLDER, SetupPageError, setupPageFrom } from "../src/ui/setuppage.js";

const HTML = join(process.cwd(), "ui", "index.html");
const SETUP = join(process.cwd(), "ui", "setup.html");

function scratch(): Config {
  const home = mkdtempSync(join(tmpdir(), "atf-login-"));
  return { enabled: true, mode: "stop", fileDir: join(home, "traces"), home };
}

async function serve(extra: { publicUrl?: string; setup?: boolean } = {}) {
  const cfg = scratch();
  const keys = KeyStore.at(cfg.home);
  const server = await startUiServer({
    fileDir: cfg.fileDir,
    port: 0,
    htmlPath: HTML,
    pollMs: 50,
    ingest: { cfg, token: "t".repeat(32), keys },
    ...(extra.setup === false ? {} : { setupPage: loadSetupPage(SETUP) }),
    ...(extra.publicUrl !== undefined ? { publicUrl: extra.publicUrl } : {}),
  });
  return { cfg, keys, server };
}

/** A LoginIO on a scratch home with the real file writer and the real ping. */
function io(home: string, opts: { env?: Record<string, string>; secret?: string } = {}) {
  const lines: string[] = [];
  const value: LoginIO = {
    out: (l) => lines.push(l),
    env: opts.env ?? {},
    home,
    cwd: home,
    promptSecret: async () => {
      if (opts.secret === undefined) throw new Error("stdin is not a terminal");
      return opts.secret;
    },
    ping: defaultPing,
    read: readIfExists,
    write: (path, text) => writeOwnerOnly(path, text),
  };
  return { io: value, lines };
}

const envPath = (home: string): string => join(home, ".rotaengine", "rotaengine.env");

describe("rotaengine.env editing", () => {
  it("upsertEnv replaces in place, drops duplicates, appends, keeps comments and CRLF", () => {
    const text = "# keep me\r\nAGENT_TRACE_URL=http://old\r\nOTHER=1\r\nAGENT_TRACE_URL=http://dup\r\n";
    const next = upsertEnv(text, [["AGENT_TRACE_URL", "http://new"], ["AGENT_TRACE_PUBLIC_KEY", "pk-at-abc12345"]]);
    assert.equal(next, "# keep me\r\nAGENT_TRACE_URL=http://new\r\nOTHER=1\r\nAGENT_TRACE_PUBLIC_KEY=pk-at-abc12345\r\n");
    assert.equal(upsertEnv("", [["A", "1"]]), "A=1\n");
    assert.equal(upsertEnv("export A=0\n", [["A", "1"]]), "A=1\n");
  });

  it("upsertEnv rejects values that would not read back, without echoing them", () => {
    assert.throws(() => upsertEnv("", [["A", "has space"]]), (e: unknown) => e instanceof RotaConfigError && !e.message.includes("has space"));
    assert.throws(() => upsertEnv("", [["A", "x#y"]]), RotaConfigError);
    assert.throws(() => upsertEnv("", [["1BAD", "x"]]), RotaConfigError);
  });

  it("removeEnvKeys drops only the named keys", () => {
    assert.equal(removeEnvKeys("# c\nA=1\nB=2\nexport A=3\n", ["A"]), "# c\nB=2\n");
    assert.equal(removeEnvKeys("A=1\r\nB=2\r\n", ["B"]), "A=1\r\n");
  });
});

describe("rota trace login / logout", () => {
  it("never takes the secret as an argument, nor unknown flags or words", () => {
    for (const bad of [["--secret-key", "sk-at-x"], ["--secret-key=sk-at-x"], ["--sk", "x"], ["--secret", "x"]]) {
      assert.throws(() => parseLoginArgs("login", bad), (e: unknown) => e instanceof LoginError && /never taken as an argument/.test(e.message) && !e.message.includes("sk-at-x"));
    }
    assert.throws(() => parseLoginArgs("login", ["--nope", "1"]), /unknown flag/);
    assert.throws(() => parseLoginArgs("login", ["word"]), /unexpected argument/);
    assert.throws(() => parseLoginArgs("login", ["--url"]), /needs a value/);
    assert.throws(() => parseLoginArgs("login", ["--url", "a", "--url", "b"]), /given twice/);
    assert.throws(() => parseLoginArgs("logout", ["--url", "a"]), /unknown flag/);
    assert.deepEqual(parseLoginArgs("login", ["--url=http://h", "--public-key", "pk-at-x"]), { "--url": "http://h", "--public-key": "pk-at-x" });
  });

  it("saves an accepted key pair owner-only and never prints the secret", async () => {
    const { keys, server } = await serve();
    try {
      const { record, secretKey } = keys.create({ name: "laptop", orgName: "Acme" });
      const home = scratch().home;
      const { io: x, lines } = io(home, { secret: secretKey });
      await login(["--url", server.url, "--public-key", record.publicKey], x);

      const saved = readFileSync(envPath(home), "utf8");
      assert.match(saved, new RegExp(`^AGENT_TRACE_URL=${server.url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
      assert.match(saved, new RegExp(`^AGENT_TRACE_PUBLIC_KEY=${record.publicKey}$`, "m"));
      assert.ok(saved.includes(`AGENT_TRACE_SECRET_KEY=${secretKey}`));
      if (process.platform !== "win32") assert.equal(statSync(envPath(home)).mode & 0o777, 0o600);

      const out = lines.join("\n");
      assert.ok(!out.includes(secretKey), "the secret is never printed");
      assert.match(out, /accepted by .*\(org Acme, key laptop\)/);
      assert.match(out, /^view /m, "the test server has a viewer");
    } finally {
      await server.close();
    }
  });

  it("leaves the file untouched when the server rejects the pair", async () => {
    const { keys, server } = await serve();
    try {
      const { record } = keys.create({ name: "laptop", orgName: "Acme" });
      const home = scratch().home;
      const before = upsertEnv("# mine\n", [["AGENT_TRACE_URL", server.url]]);
      writeOwnerOnly(envPath(home), before);
      const wrong = `sk-at-${"w".repeat(40)}`;
      const { io: x, lines } = io(home, { secret: wrong });
      await assert.rejects(login(["--public-key", record.publicKey], x), (e: unknown) => e instanceof LoginError && /nothing was saved/.test(e.message) && !e.message.includes(wrong));
      assert.equal(readFileSync(envPath(home), "utf8"), before);
      assert.deepEqual(lines, []);
    } finally {
      await server.close();
    }
  });

  it("reuses the saved URL, takes the secret from the environment, and logout keeps the URL", async () => {
    const { keys, server } = await serve();
    try {
      const { record, secretKey } = keys.create({ name: "ci", orgName: "Acme" });
      const home = scratch().home;
      writeOwnerOnly(envPath(home), `# team server\nAGENT_TRACE_URL=${server.url}\n`);
      const { io: x } = io(home, { env: { AGENT_TRACE_SECRET_KEY: secretKey } });
      await login(["--public-key", record.publicKey], x);
      assert.ok(readFileSync(envPath(home), "utf8").includes(record.publicKey));

      const { io: y, lines } = io(home);
      logout([], y);
      assert.equal(readFileSync(envPath(home), "utf8"), `# team server\nAGENT_TRACE_URL=${server.url}\n`);
      assert.match(lines[0]!, /^removed /);
      logout([], y);
      assert.match(lines[1]!, /^nothing to remove/);
    } finally {
      await server.close();
    }
  });

  it("fails clearly with no terminal and no environment, writing nothing", async () => {
    const home = scratch().home;
    const { io: x } = io(home);
    await assert.rejects(login(["--url", "http://127.0.0.1:9", "--public-key", "pk-at-abcdefgh"], x), /no terminal to ask on.*never paste/);
    await assert.rejects(login(["--public-key", "pk-at-abcdefgh"], x), /--url is required/);
    await assert.rejects(login(["--url", "http://127.0.0.1:9", "--public-key", "sk-at-abcdefgh"], x), /--public-key must look like pk-at-/);
    assert.equal(existsSync(envPath(home)), false);
  });
});

describe("setup page", () => {
  const scriptHash = (html: string): string => createHash("sha256").update(/<script>([\s\S]*?)<\/script>/.exec(html)![1]!, "utf8").digest("base64");

  it("GET /setup fills in the server's own URL, never the Host header, with a matching CSP", async () => {
    const { server } = await serve();
    try {
      const res = await fetch(`${server.url}/setup`, { headers: { Host: "evil.example.com" } });
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-type") ?? "", /^text\/html/);
      const html = await res.text();
      assert.ok(html.includes(`<meta name="rota-url" content="${server.url}">`));
      assert.ok(!html.includes("evil.example.com"));
      assert.ok(!html.includes(SETUP_URL_PLACEHOLDER) && !html.includes("__CSP__"));
      const csp = res.headers.get("content-security-policy") ?? "";
      assert.ok(csp.includes(`'sha256-${scriptHash(html)}'`), "header CSP allows exactly the inline script");
      assert.ok(csp.includes("frame-ancestors 'none'"));
      assert.ok(html.includes(`script-src 'sha256-${scriptHash(html)}'`), "meta CSP too");
      assert.equal((await fetch(`${server.url}/setup/`)).status, 200);
    } finally {
      await server.close();
    }
  });

  it("uses publicUrl when the server sits behind a proxy", async () => {
    const { server } = await serve({ publicUrl: "https://rota.example.com/agenttrace" });
    try {
      const html = await (await fetch(`${server.url}/setup`)).text();
      assert.ok(html.includes('content="https://rota.example.com/agenttrace"'));
    } finally {
      await server.close();
    }
  });

  it("is 404 when not configured", async () => {
    const { server } = await serve({ setup: false });
    try {
      assert.equal((await fetch(`${server.url}/setup`)).status, 404);
    } finally {
      await server.close();
    }
  });

  it("rejects bad templates and unsafe URLs", () => {
    const ok = '<meta content="__CSP__"><meta content="__ROTA_URL__"><script>1</script>';
    assert.throws(() => setupPageFrom(ok.replace("<script>1</script>", "")), SetupPageError);
    assert.throws(() => setupPageFrom(`${ok}<script>2</script>`), SetupPageError);
    assert.throws(() => setupPageFrom(ok.replace("<script>1", "<script>'__ROTA_URL__'")), SetupPageError);
    assert.throws(() => setupPageFrom(`${ok}__ROTA_URL__`), SetupPageError);
    const page = setupPageFrom(ok);
    assert.throws(() => page.render('http://x"><script>alert(1)</script>'), SetupPageError);
    assert.ok(page.render(undefined).html.includes('<meta content="">'));
  });

  it("site/index.html is the current static render of ui/setup.html", () => {
    const { html } = loadSetupPage(SETUP).render(undefined);
    assert.equal(readFileSync(join(process.cwd(), "site", "index.html"), "utf8"), html, "run `node scripts/build-site.mjs`");
  });
});
