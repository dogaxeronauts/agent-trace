import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { crc32, deflateRawSync, gzipSync } from "node:zlib";

import { readFromTarGz, readFromZip } from "../src/registry/archive.js";
import { AuthConfigError, parseTokens, presentedSecret, TokenAuth } from "../src/registry/auth.js";
import { Catalog, CatalogError, compareSemver, normalizePyName, requiresPython } from "../src/registry/catalog.js";
import { loadAuth, StartupError } from "../src/registry/main.js";
import { createRegistryServer, PublicUrlError, registryBaseUrl } from "../src/registry/server.js";

const tmp = mkdtempSync(join(tmpdir(), "atf-registry-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

const TOKEN = "regtok-0123456789abcdefghijklmnop";
const OTHER = "regtok-zyxwvutsrqponmlkjihgfedcba";

// ── synthetic artefacts ────────────────────────────────────────────────────

function tarEntry(name: string, body: Buffer, type = "0"): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100, "ascii");
  header.write("0000000\0", 108, "ascii");
  header.write("0000000\0", 116, "ascii");
  header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124, "ascii");
  header.write("00000000000\0", 136, "ascii");
  header.write("        ", 148, "ascii");
  header.write(type, 156, "ascii");
  header.write("ustar\0", 257, "ascii");
  header.write("00", 263, "ascii");
  let sum = 0;
  for (const b of header) sum += b;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  const pad = Buffer.alloc((512 - (body.length % 512)) % 512);
  return Buffer.concat([header, body, pad]);
}

function tgz(entries: Array<[string, string, string?]>): Buffer {
  const parts = entries.map(([name, body, type]) => tarEntry(name, Buffer.from(body), type));
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
}

function paxRecord(key: string, value: string): string {
  const tail = ` ${key}=${value}\n`;
  let len = tail.length + 1;
  while (`${len}${tail}`.length !== len) len = `${len}${tail}`.length;
  return `${len}${tail}`;
}

function zip(entries: Array<[string, string, boolean]>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text, deflate] of entries) {
    const raw = Buffer.from(text);
    const data = deflate ? deflateRawSync(raw) : raw;
    const n = Buffer.from(name);
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(n.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(deflate ? 8 : 0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(n.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, n, data);
    centrals.push(central, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const npmTgz = (version: string): Buffer =>
  tgz([
    ["package/README.md", "# readme"],
    [
      "package/package.json",
      JSON.stringify({
        name: "@rotaengine/agent-trace", version, type: "module", bin: { "rota": "dist/src/cli.js" },
        engines: { node: ">=18" }, scripts: { prepack: "secret-step" }, devDependencies: { typescript: "5" },
      }),
    ],
  ]);

const METADATA = "Metadata-Version: 2.1\nName: rotaengine-agent-trace\nVersion: 0.1.2\nRequires-Python: >=3.9\n\nRequires-Python: <2 (body, ignored)\n";
const wheel = zip([
  ["agent_trace/__init__.py", "", false],
  ["agent_trace.pth", "import agent_trace", false],
  ["rotaengine_agent_trace-0.1.2.dist-info/METADATA", METADATA, true],
]);
const sdist = tgz([["rotaengine_agent_trace-0.1.2/PKG-INFO", METADATA]]);

const sha = (alg: string, data: Buffer, enc: "hex" | "base64"): string => createHash(alg).update(data).digest(enc);

function packageDir(name: string, files: Record<string, Buffer>): string {
  const dir = join(tmp, name);
  mkdirSync(dir, { recursive: true });
  for (const [file, data] of Object.entries(files)) writeFileSync(join(dir, file), data);
  return dir;
}

const NPM_011 = npmTgz("0.1.1");
const NPM_012 = npmTgz("0.1.2");
const PKGS = packageDir("pkgs", {
  "rotaengine-agent-trace-0.1.1.tgz": NPM_011,
  "rotaengine-agent-trace-0.1.2.tgz": NPM_012,
  "rotaengine_agent_trace-0.1.2-py3-none-any.whl": wheel,
  "rotaengine_agent_trace-0.1.2.tar.gz": sdist,
});

// ── units ──────────────────────────────────────────────────────────────────

describe("registry archive readers", () => {
  it("reads a file under the top-level directory of a tar.gz, including pax paths", () => {
    assert.equal(readFromTarGz(NPM_012, "README.md")?.toString(), "# readme");
    const longName = `package/${"d/".repeat(60)}x.txt`;
    const pax = tgz([["package/PaxHeader", paxRecord("path", longName), "x"], ["package/short", "via pax"]]);
    assert.equal(readFromTarGz(pax, `${"d/".repeat(60)}x.txt`)?.toString(), "via pax");
    assert.equal(readFromTarGz(NPM_012, "missing"), undefined);
  });

  it("reads stored and deflated zip entries", () => {
    assert.equal(readFromZip(wheel, (n) => n === "agent_trace.pth")?.toString(), "import agent_trace");
    assert.equal(readFromZip(wheel, (n) => n.endsWith("/METADATA"))?.toString(), METADATA);
  });
});

describe("registry catalog", () => {
  const catalog = Catalog.load(PKGS);

  it("indexes npm tarballs with npm's hashes and a trimmed manifest", () => {
    const pkg = catalog.npm.get("@rotaengine/agent-trace");
    assert.ok(pkg);
    assert.equal(pkg.latest, "0.1.2");
    const v = pkg.versions.get("0.1.2")!;
    assert.equal(v.shasum, sha("sha1", NPM_012, "hex"));
    assert.equal(v.integrity, `sha512-${sha("sha512", NPM_012, "base64")}`);
    assert.deepEqual(v.manifest["bin"], { rota: "dist/src/cli.js" });
    assert.equal(v.manifest["scripts"], undefined, "lifecycle scripts are not part of the version manifest");
    assert.equal(v.manifest["devDependencies"], undefined);
  });

  it("indexes wheels and sdists under the PEP 503 name with Requires-Python from the headers", () => {
    const project = catalog.pypi.get("rotaengine-agent-trace");
    assert.ok(project);
    assert.equal(project.files.length, 2);
    for (const f of project.files) assert.equal(f.requiresPython, ">=3.9");
    assert.equal(project.files.find((f) => f.file.endsWith(".whl"))!.sha256, sha("sha256", wheel, "hex"));
    assert.deepEqual(catalog.summary(), {
      npm: ["@rotaengine/agent-trace@0.1.1", "@rotaengine/agent-trace@0.1.2"],
      pypi: ["rotaengine-agent-trace==0.1.2"],
    });
  });

  it("refuses an empty, foreign or duplicated package directory", () => {
    assert.throws(() => Catalog.load(packageDir("empty", {})), CatalogError);
    assert.throws(() => Catalog.load(packageDir("foreign", { "notes.txt": Buffer.from("x") })), /unexpected file/);
    assert.throws(() => Catalog.load(packageDir("broken", { "a.tgz": Buffer.from("not gzip") })), CatalogError);
    assert.throws(() => Catalog.load(packageDir("dupe", { "a-0.1.2.tgz": NPM_012, "b-0.1.2.tgz": NPM_012 })), /appears twice/);
    assert.throws(() => Catalog.load(join(tmp, "nope")), /cannot read/);
  });

  it("helpers: name normalization, semver order, header-only Requires-Python", () => {
    assert.equal(normalizePyName("RotaEngine_Agent.Trace"), "rotaengine-agent-trace");
    assert.deepEqual(["1.0.0", "1.0.0-rc.2", "0.9.10", "1.0.0-rc.10", "0.9.9"].sort(compareSemver), ["0.9.9", "0.9.10", "1.0.0-rc.2", "1.0.0-rc.10", "1.0.0"]);
    assert.equal(requiresPython("Name: x\n\nRequires-Python: >=3"), undefined);
  });
});

describe("registry auth", () => {
  it("takes the token from Bearer or from the Basic password", () => {
    assert.equal(presentedSecret(`Bearer ${TOKEN}`), TOKEN);
    assert.equal(presentedSecret(`Basic ${Buffer.from(`agent:${TOKEN}`).toString("base64")}`), TOKEN);
    assert.equal(presentedSecret(`Basic ${Buffer.from("no-colon").toString("base64")}`), undefined);
    assert.equal(presentedSecret("Digest abc"), undefined);
    assert.equal(presentedSecret(undefined), undefined);
  });

  it("accepts any configured token and nothing else", () => {
    const auth = TokenAuth.fromTokens([TOKEN, OTHER, TOKEN]);
    assert.ok(auth.allows(`Bearer ${TOKEN}`));
    assert.ok(auth.allows(`bearer ${OTHER}`));
    assert.ok(!auth.allows(`Bearer ${TOKEN}x`));
    assert.ok(!auth.allows(undefined));
    assert.ok(TokenAuth.anonymousAccess().allows(undefined));
  });

  it("refuses weak or missing token configuration", () => {
    assert.throws(() => TokenAuth.fromTokens([]), AuthConfigError);
    assert.throws(() => TokenAuth.fromTokens(["short"]), /shorter than/);
    assert.throws(() => TokenAuth.fromTokens([`${TOKEN}:x`]), /whitespace or ':'/);
    assert.deepEqual(parseTokens(`# team a\n${TOKEN}\r\n\n  ${OTHER}  \n`), [TOKEN, OTHER]);
  });

  it("loads tokens from the secrets file and env; anonymous only when asked", () => {
    const files: Record<string, string> = { "/run/secrets/registry_tokens": `${TOKEN}\n`, "/etc/t": `${OTHER}\n` };
    const read = (p: string): string | undefined => files[p];
    assert.ok(loadAuth({}, read).allows(`Bearer ${TOKEN}`));
    assert.ok(loadAuth({ REGISTRY_TOKENS_FILE: "/etc/t" }, read).allows(`Bearer ${OTHER}`));
    assert.throws(() => loadAuth({ REGISTRY_TOKENS_FILE: "/missing" }, read), StartupError);
    const none = (): undefined => undefined;
    assert.ok(loadAuth({ REGISTRY_TOKEN: TOKEN }, none).allows(`Bearer ${TOKEN}`));
    assert.throws(() => loadAuth({}, none), AuthConfigError);
    assert.equal(loadAuth({ REGISTRY_ALLOW_ANONYMOUS: "1" }, none).anonymous, true);
    assert.equal(loadAuth({ REGISTRY_ALLOW_ANONYMOUS: "1", REGISTRY_TOKEN: TOKEN }, none).anonymous, false, "a token wins over the opt-out");
  });

  it("validates the public URL", () => {
    assert.equal(registryBaseUrl("https://pkgs.example/npm").href, "https://pkgs.example/npm/");
    for (const bad of ["ftp://x/", "https://u:p@x/", "https://x/?a=1", "https://x/#f", "not a url"]) {
      assert.throws(() => registryBaseUrl(bad), PublicUrlError, bad);
    }
  });
});

// ── HTTP ───────────────────────────────────────────────────────────────────

interface Res {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

function call(port: number, method: string, path: string, headers: Record<string, string> = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function start(publicUrl: string, log: string[]): Promise<{ server: Server; port: number }> {
  const server = createRegistryServer({
    catalog: Catalog.load(PKGS),
    auth: TokenAuth.fromTokens([TOKEN]),
    publicUrl: registryBaseUrl(publicUrl),
    log: (l) => log.push(l),
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, port: (server.address() as AddressInfo).port };
}

describe("registry server", () => {
  const log: string[] = [];
  let server: Server;
  let port: number;
  const bearer = { Authorization: `Bearer ${TOKEN}` };
  const basic = { Authorization: `Basic ${Buffer.from(`agent:${TOKEN}`).toString("base64")}` };

  before(async () => ({ server, port } = await start("https://pkgs.example/", log)));
  after(() => server.close());

  it("serves /healthz without a token and nothing else", async () => {
    const health = await call(port, "GET", "/healthz");
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.body.toString()).ok, true);
    const denied = await call(port, "GET", "/@rotaengine%2fagent-trace");
    assert.equal(denied.status, 401);
    assert.match(String(denied.headers["www-authenticate"]), /^Basic realm="rotaengine"/);
    assert.equal((await call(port, "GET", "/simple/", { Authorization: `Bearer ${OTHER}` })).status, 401);
  });

  it("serves the packument with tarball URLs from the public URL, not the Host header", async () => {
    for (const path of ["/@rotaengine%2fagent-trace", "/@rotaengine%2Fagent-trace", "/@rotaengine/agent-trace"]) {
      const res = await call(port, "GET", path, { ...bearer, Host: "evil.example" });
      assert.equal(res.status, 200, path);
      const doc = JSON.parse(res.body.toString());
      assert.equal(doc["dist-tags"].latest, "0.1.2");
      const dist = doc.versions["0.1.2"].dist;
      assert.equal(dist.tarball, "https://pkgs.example/-/tarballs/rotaengine-agent-trace-0.1.2.tgz");
      assert.equal(dist.integrity, `sha512-${sha("sha512", NPM_012, "base64")}`);
      assert.equal(doc.versions["0.1.2"]._id, "@rotaengine/agent-trace@0.1.2");
    }
  });

  it("streams the tarball byte-for-byte with an immutable cache and honours If-None-Match", async () => {
    const res = await call(port, "GET", "/-/tarballs/rotaengine-agent-trace-0.1.2.tgz", bearer);
    assert.equal(res.status, 200);
    assert.ok(res.body.equals(NPM_012));
    assert.match(String(res.headers["cache-control"]), /immutable/);
    assert.equal(res.headers["x-content-type-options"], "nosniff");
    const again = await call(port, "GET", "/-/tarballs/rotaengine-agent-trace-0.1.2.tgz", { ...bearer, "If-None-Match": String(res.headers.etag) });
    assert.equal(again.status, 304);
    assert.equal(again.body.length, 0);
    const head = await call(port, "HEAD", "/-/tarballs/rotaengine-agent-trace-0.1.2.tgz", bearer);
    assert.equal(head.status, 200);
    assert.equal(head.headers["content-length"], String(NPM_012.length));
  });

  it("serves a PEP 503 index pip understands, with Basic auth", async () => {
    const root = await call(port, "GET", "/simple/", basic);
    assert.equal(root.status, 200);
    assert.match(root.body.toString(), /<a href="rotaengine-agent-trace\/">rotaengine-agent-trace<\/a>/);
    const page = await call(port, "GET", "/simple/rotaengine-agent-trace/", basic);
    assert.equal(page.status, 200);
    const html = page.body.toString();
    assert.ok(html.includes(`href="../../packages/rotaengine_agent_trace-0.1.2-py3-none-any.whl#sha256=${sha("sha256", wheel, "hex")}"`));
    assert.ok(html.includes('data-requires-python="&gt;=3.9"'));
    const file = await call(port, "GET", "/packages/rotaengine_agent_trace-0.1.2-py3-none-any.whl", basic);
    assert.ok(file.body.equals(wheel));
  });

  it("redirects non-normalized project names", async () => {
    const res = await call(port, "GET", "/simple/RotaEngine_Agent.Trace/", basic);
    assert.equal(res.status, 301);
    assert.equal(res.headers.location, "/simple/rotaengine-agent-trace/");
    assert.equal((await call(port, "GET", "/simple", basic)).headers.location, "/simple/");
    assert.equal((await call(port, "GET", "/simple/rotaengine-agent-trace", basic)).status, 301);
  });

  it("is read-only and serves only catalogued files", async () => {
    for (const method of ["PUT", "POST", "DELETE", "PATCH"]) {
      const res = await call(port, method, "/@rotaengine%2fagent-trace", bearer);
      assert.equal(res.status, 405, method);
      assert.equal(res.headers.allow, "GET, HEAD");
    }
    for (const path of [
      "/-/tarballs/..%2f..%2fetc%2fpasswd",
      "/packages/..%2Fpkgs%2Frotaengine-agent-trace-0.1.2.tgz",
      "/packages/rotaengine-agent-trace-0.1.2.tgz",
      "/-/tarballs/rotaengine_agent_trace-0.1.2-py3-none-any.whl",
      "/left-pad",
      "/simple/requests/",
    ]) {
      assert.equal((await call(port, "GET", path, bearer)).status, 404, path);
    }
    assert.equal((await call(port, "GET", "/%E0%A4%A", bearer)).status, 400);
  });

  it("never writes a token to the access log", () => {
    assert.ok(log.length > 10);
    const encoded = Buffer.from(`agent:${TOKEN}`).toString("base64");
    for (const line of log) {
      assert.ok(!line.includes(TOKEN) && !line.includes(OTHER) && !line.includes(encoded), line);
    }
  });
});

describe("registry server behind a path prefix", () => {
  const log: string[] = [];
  let server: Server;
  let port: number;
  before(async () => ({ server, port } = await start("https://proxy.example/registry", log)));
  after(() => server.close());

  it("accepts prefixed and stripped paths and builds URLs under the prefix", async () => {
    const auth = { Authorization: `Bearer ${TOKEN}` };
    for (const path of ["/registry/@rotaengine%2fagent-trace", "/@rotaengine%2fagent-trace"]) {
      const res = await call(port, "GET", path, auth);
      assert.equal(res.status, 200, path);
      assert.equal(JSON.parse(res.body.toString()).versions["0.1.1"].dist.tarball, "https://proxy.example/registry/-/tarballs/rotaengine-agent-trace-0.1.1.tgz");
    }
    assert.equal((await call(port, "GET", "/registry/simple/Rotaengine-Agent-Trace/", auth)).headers.location, "/registry/simple/rotaengine-agent-trace/");
    assert.equal((await call(port, "GET", "/registry/-/tarballs/rotaengine-agent-trace-0.1.1.tgz", auth)).body.equals(NPM_011), true);
  });
});
