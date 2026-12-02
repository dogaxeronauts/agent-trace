import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { Config } from "../src/core/config.js";
import { ConnectError, quickConnect, readOptional, redeemEnroll, type ConnectIO } from "../src/quickconnect.js";
import { ENROLL_TOKEN, EnrollError, EnrollStore, INVALID_ENROLL, parseDuration } from "../src/server/enroll.js";
import { KeyStore } from "../src/server/keys.js";
import { embeddableBaseUrl, InstallScriptError, loadInstallScripts, renderInstallScript } from "../src/ui/installscripts.js";
import { RateLimiter, startUiServer } from "../src/ui/server.js";

const HTML = join(process.cwd(), "ui", "index.html");
const INSTALL_DIR = join(process.cwd(), "ui", "install");

function scratch(): Config {
  const home = mkdtempSync(join(tmpdir(), "atf-enroll-"));
  return { enabled: true, mode: "stop", fileDir: join(home, "traces"), home };
}

const basic = (pk: string, sk: string): string => `Basic ${Buffer.from(`${pk}:${sk}`).toString("base64")}`;

describe("enroll store", () => {
  it("creates a single-use token, stores only its hash and mints a key on redeem", () => {
    const home = scratch().home;
    const store = EnrollStore.at(home);
    const keys = KeyStore.at(home);
    const { token, expiresAt } = store.create({ name: "ops", orgName: "Acme" });
    assert.match(token, ENROLL_TOKEN);
    assert.ok(Date.parse(expiresAt) > Date.now());
    assert.ok(!readFileSync(store.path, "utf8").includes(token), "the token never reaches disk");

    const { key, secretKey } = store.redeem(token, keys);
    assert.equal(key.name, "ops");
    assert.equal(key.orgName, "Acme");
    assert.ok(keys.verify(key.publicKey, secretKey));
    assert.equal(store.list()[0]!.publicKey, key.publicKey);
    assert.ok(store.list()[0]!.usedAt);

    assert.throws(() => store.redeem(token, keys), (e: unknown) => e instanceof EnrollError && e.message === INVALID_ENROLL, "second redeem fails");
    assert.equal(keys.list().length, 1, "no second key");
  });

  it("rejects expired, unknown and malformed tokens with the same message", () => {
    const home = scratch().home;
    let now = 1_700_000_000_000;
    const store = EnrollStore.at(home, () => now);
    const keys = KeyStore.at(home);
    const { token } = store.create({ name: "ops", ttlMs: 60_000 });
    now += 60_000;
    for (const t of [token, `et-${"A".repeat(32)}`, "et-short", "nope"]) {
      assert.throws(() => store.redeem(t, keys), (e: unknown) => e instanceof EnrollError && e.message === INVALID_ENROLL);
    }
    assert.equal(keys.list().length, 0);
  });

  it("validates name and ttl, and purges closed records after 24h", () => {
    const home = scratch().home;
    let now = 1_700_000_000_000;
    const store = EnrollStore.at(home, () => now);
    assert.throws(() => store.create({ name: "a/b" }), EnrollError);
    assert.throws(() => store.create({ name: "ops", ttlMs: 1_000 }), EnrollError);
    assert.throws(() => store.create({ name: "ops", ttlMs: 25 * 3_600_000 }), EnrollError);
    store.create({ name: "old", ttlMs: 60_000 });
    now += 60_000 + 24 * 3_600_000;
    store.create({ name: "new" });
    assert.deepEqual(store.list().map((r) => r.name), ["new"]);
  });

  it("parses durations", () => {
    assert.equal(parseDuration("90s"), 90_000);
    assert.equal(parseDuration("15m"), 900_000);
    assert.equal(parseDuration("2h"), 7_200_000);
    assert.equal(parseDuration("1d"), 86_400_000);
    for (const bad of ["", "15", "m", "1.5h", "-1m", "15 minutes"]) assert.equal(parseDuration(bad), undefined, bad);
  });
});

describe("install scripts", () => {
  it("embeds a safe base URL and rejects anything that could break the quoted literal", () => {
    assert.equal(embeddableBaseUrl("https://rota.example.com/agenttrace/"), "https://rota.example.com/agenttrace");
    assert.equal(renderInstallScript("U='__ROTA_URL__'", "http://127.0.0.1:4319"), "U='http://127.0.0.1:4319'");
    for (const bad of ["https://x.com/'; rm -rf ~; '", "https://x.com/$(id)", "https://x.com/a'b", "ftp://x.com"]) {
      assert.throws(() => embeddableBaseUrl(bad), InstallScriptError, bad);
    }
    // The URL parser percent-encodes backticks and spaces; what remains is inert.
    for (const encoded of ["https://x.com/`id`", "https://x.com/a b"]) {
      const url = embeddableBaseUrl(encoded);
      assert.ok(!/[`\s'"$]/.test(url), url);
    }
  });

  it("both templates load and render without placeholders left", () => {
    const scripts = loadInstallScripts(INSTALL_DIR);
    for (const shell of ["sh", "ps1"] as const) {
      const text = scripts.render(shell, "https://rota.example.com");
      assert.ok(!text.includes("__ROTA_URL__") && !text.includes("__ROTA_CLI__"));
      assert.ok(text.includes("'https://rota.example.com'"));
      assert.ok(text.includes("'https://rota.example.com/cli.tgz'"), "bare CLI spec without a version");
      assert.ok(!/sk-at-|pk-at-[\w-]{12}/.test(text), "scripts carry no keys");
      assert.ok(scripts.render(shell, "https://rota.example.com", "0123abcd0123abcd").includes("'https://rota.example.com/cli.tgz?v=0123abcd0123abcd'"));
    }
  });

  it("accepts only a lowercase hex CLI version", () => {
    const tpl = "C='__ROTA_CLI__'";
    assert.equal(renderInstallScript(tpl, "http://h:1", "deadbeef"), "C='http://h:1/cli.tgz?v=deadbeef'");
    for (const bad of ["", "abc", "DEADBEEF", "dead'beef", "deadbeef$(id)", "f".repeat(65)]) {
      assert.throws(() => renderInstallScript(tpl, "http://h:1", bad), InstallScriptError, bad);
    }
  });

  it("rate limiter allows `limit` attempts per window", () => {
    let now = 0;
    const rl = new RateLimiter(2, 1_000, () => now);
    assert.equal(rl.allow("a"), true);
    assert.equal(rl.allow("a"), true);
    assert.equal(rl.allow("a"), false);
    assert.equal(rl.allow("b"), true);
    now = 1_000;
    assert.equal(rl.allow("a"), true);
  });
});

describe("enroll + install endpoints", () => {
  async function serve(extra: { publicUrl?: string } = {}) {
    const cfg = scratch();
    const keys = KeyStore.at(cfg.home);
    const enroll = EnrollStore.at(cfg.home);
    const server = await startUiServer({
      fileDir: cfg.fileDir,
      port: 0,
      htmlPath: HTML,
      pollMs: 50,
      ingest: { cfg, token: "t".repeat(32), keys, enroll },
      installScripts: loadInstallScripts(INSTALL_DIR),
      ...extra,
    });
    const post = (body: string, type = "application/json") => fetch(`${server.url}/v1/enroll`, { method: "POST", headers: { "Content-Type": type }, body });
    return { cfg, keys, enroll, server, post };
  }

  it("redeems a token once; the minted key passes /v1/ping", async () => {
    const { enroll, server, post, cfg } = await serve();
    try {
      const { token } = enroll.create({ name: "ops", orgName: "Acme" });
      const res = await post(JSON.stringify({ token }));
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("cache-control"), "no-store");
      const body = (await res.json()) as { publicKey: string; secretKey: string; org: string; keyName: string };
      assert.equal(body.org, "Acme");
      assert.equal(body.keyName, "ops");
      const ping = await fetch(`${server.url}/v1/ping`, { headers: { Authorization: basic(body.publicKey, body.secretKey) } });
      assert.equal(ping.status, 200);

      assert.equal((await post(JSON.stringify({ token }))).status, 401, "single use");
      const log = readOptional(join(cfg.home, "agent-trace.log")) ?? "";
      assert.ok(!log.includes(body.secretKey) && !log.includes(token), "neither secret nor token is logged");
    } finally {
      await server.close();
    }
  });

  it("answers 400 / 401 / 413 / 415 / 429", async () => {
    const { server, post } = await serve();
    try {
      assert.equal((await post("{not json")).status, 400);
      assert.equal((await post(JSON.stringify({ token: 1 }))).status, 400);
      assert.equal((await post(JSON.stringify({ token: `et-${"x".repeat(32)}` }))).status, 401);
      assert.equal((await post(JSON.stringify({ token: "x".repeat(5_000) }))).status, 413);
      assert.equal((await post("{}", "text/plain")).status, 415);
      let last = 0;
      for (let i = 0; i < 10; i++) last = (await post("{}")).status;
      assert.equal(last, 429, "rate limited per address");
    } finally {
      await server.close();
    }
  });

  it("is 404 without an enroll store", async () => {
    const cfg = scratch();
    const server = await startUiServer({ fileDir: cfg.fileDir, port: 0, htmlPath: HTML, ingest: { cfg, token: "t".repeat(32), keys: KeyStore.at(cfg.home) } });
    try {
      const res = await fetch(`${server.url}/v1/enroll`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      assert.equal(res.status, 404);
      assert.equal((await fetch(`${server.url}/install.sh`)).status, 404);
    } finally {
      await server.close();
    }
  });

  it("serves the install scripts with the server's own URL, never the Host header", async () => {
    const { server } = await serve();
    try {
      for (const shell of ["sh", "ps1"]) {
        const res = await fetch(`${server.url}/install.${shell}`, { headers: { Host: "evil.example.com" } });
        assert.equal(res.status, 200);
        assert.match(res.headers.get("content-type") ?? "", /^text\/plain/);
        const text = await res.text();
        assert.ok(text.includes(`'${server.url}'`));
        assert.ok(!text.includes("evil.example.com"));
      }
    } finally {
      await server.close();
    }
  });

  it("versions the CLI spec by the tarball's content, so npx cannot reuse an older cached CLI", async () => {
    let bytes = "v1";
    const cfg = scratch();
    const start = () =>
      startUiServer({
        fileDir: cfg.fileDir,
        port: 0,
        htmlPath: HTML,
        installScripts: loadInstallScripts(INSTALL_DIR),
        cliTarball: { get: async () => ({ name: "cli.tgz", bytes: Buffer.from(bytes), etag: `"${createHash("sha256").update(bytes).digest("hex")}"` }) },
      });
    const specOf = async (url: string, shell: string) => /'(http[^']*\/cli\.tgz[^']*)'/.exec(await (await fetch(`${url}/install.${shell}`)).text())?.[1];
    const a = await start();
    let v1: string | undefined;
    try {
      v1 = await specOf(a.url, "sh");
      assert.match(v1 ?? "", /\/cli\.tgz\?v=[0-9a-f]{16}$/);
      assert.equal(await specOf(a.url, "ps1"), v1, "both shells name the same package");
    } finally {
      await a.close();
    }
    bytes = "v2";
    const b = await start();
    try {
      const v2 = await specOf(b.url, "sh");
      assert.match(v2 ?? "", /\/cli\.tgz\?v=[0-9a-f]{16}$/);
      assert.notEqual(v2?.split("?")[1], v1?.split("?")[1], "a new package means a new spec");
    } finally {
      await b.close();
    }
  });

  it("falls back to the bare cli.tgz spec when packing fails", async () => {
    const cfg = scratch();
    const server = await startUiServer({
      fileDir: cfg.fileDir,
      port: 0,
      htmlPath: HTML,
      installScripts: loadInstallScripts(INSTALL_DIR),
      cliTarball: { get: () => Promise.reject(new Error("npm pack exited with 1")) },
    });
    try {
      const res = await fetch(`${server.url}/install.sh`);
      assert.equal(res.status, 200);
      assert.ok((await res.text()).includes(`'${server.url}/cli.tgz'`));
    } finally {
      await server.close();
    }
  });

  it("uses --public-url when given and refuses an unsafe one at startup", async () => {
    const { server } = await serve({ publicUrl: "https://rota.example.com/agenttrace/" });
    try {
      assert.ok((await (await fetch(`${server.url}/install.sh`)).text()).includes("'https://rota.example.com/agenttrace'"));
    } finally {
      await server.close();
    }
    await assert.rejects(serve({ publicUrl: "https://x.com/'$(id)'" }), InstallScriptError);
  });
});

describe("connect with an enroll token", () => {
  const TOKEN = `et-${"T".repeat(32)}`;
  const PK = "pk-at-enrolledkey1";
  const SK = `sk-at-${"e".repeat(32)}`;

  function fakeFetch(enrollStatus = 200) {
    const paths: string[] = [];
    const impl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      paths.push(url.pathname);
      const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      if (url.pathname.endsWith("/v1/enroll")) {
        assert.equal(init?.method, "POST");
        assert.deepEqual(JSON.parse(String(init?.body)), { token: TOKEN });
        return enrollStatus === 200 ? json(200, { publicKey: PK, secretKey: SK, org: "Acme", keyName: "ops" }) : json(enrollStatus, { error: "x" });
      }
      if (url.pathname.endsWith("/v1/ping")) return json(200, { ok: true, org: "Acme", keyName: "ops", publicKey: PK });
      if (url.pathname.endsWith("/cli.tgz")) return json(404, { error: "not found" });
      return json(200, { accepted: 1, results: [{ turn: 1 }] });
    }) as typeof fetch;
    return { impl, paths };
  }

  it("redeemEnroll returns the pair and maps failures to readable errors without secrets", async () => {
    const ok = await redeemEnroll("https://rota.example.com/at", TOKEN, fakeFetch().impl);
    assert.deepEqual(ok, { publicKey: PK, secretKey: SK, org: "Acme", keyName: "ops" });
    await assert.rejects(redeemEnroll("https://rota.example.com", TOKEN, fakeFetch(401).impl), (e: unknown) => e instanceof ConnectError && /invalid, expired or already used/.test(e.message) && !e.message.includes(TOKEN));
    await assert.rejects(redeemEnroll("https://rota.example.com", TOKEN, fakeFetch(429).impl), /too many attempts/);
    await assert.rejects(redeemEnroll("https://rota.example.com", TOKEN, fakeFetch(404).impl), /does not enroll/);
    const down = (async () => {
      throw new TypeError("fetch failed", { cause: new Error("ECONNREFUSED") });
    }) as typeof fetch;
    await assert.rejects(redeemEnroll("https://rota.example.com", TOKEN, down), (e: unknown) => e instanceof ConnectError && /cannot reach https:\/\/rota\.example\.com\/v1\/enroll/.test(e.message) && !e.message.includes(TOKEN));
  });

  it("enrolled: .env is written before the install, so a failed install keeps the key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "at-enr-"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ main: "a.js" }));
    writeFileSync(join(dir, "a.js"), "require('x');\n");
    const lines: string[] = [];
    const io: ConnectIO = {
      out: (l) => lines.push(l),
      secretKey: async () => SK,
      confirm: async () => true,
      run: async () => 1,
      read: readOptional,
      write: (p, t) => writeFileSync(p, t),
      fetch: fakeFetch().impl,
      now: () => 1_700_000_000_000,
    };
    try {
      await assert.rejects(
        quickConnect({ dir, url: "https://rota.example.com", publicKey: PK, mode: "stream", noCode: false, noInstall: false, yes: true, print: false, shell: "dotenv", enrolled: true }, io),
        /key is saved in \.env/,
      );
      const env = readFileSync(join(dir, ".env"), "utf8");
      assert.ok(env.includes(PK) && env.includes(SK));
      assert.ok(existsSync(join(dir, ".gitignore")));
      assert.equal(readFileSync(join(dir, "a.js"), "utf8"), "require('x');\n", "code untouched");
      assert.ok(!lines.join("\n").includes(SK), "the secret is never printed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
