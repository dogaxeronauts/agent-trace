import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { Config } from "../src/core/config.js";
import { decodeFrames, recordsToBatch, type Batch } from "../src/format/atf.js";
import { KeyStore, KeyStoreError, parseBasic } from "../src/server/keys.js";
import { startUiServer } from "../src/ui/server.js";

const basic = (pk: string, sk: string): string => `Basic ${Buffer.from(`${pk}:${sk}`).toString("base64")}`;

function scratch(): Config {
  const home = mkdtempSync(join(tmpdir(), "atf-keys-"));
  return { enabled: true, mode: "stop", fileDir: join(home, "traces"), home };
}

function readDir(dir: string): Batch {
  const records = readdirSync(dir)
    .filter((f) => f.endsWith(".atf"))
    .flatMap((f) => decodeFrames(readFileSync(join(dir, f))).records);
  return recordsToBatch(records);
}

describe("key store", () => {
  it("creates pk/sk pairs, stores only the hash and verifies in constant time", () => {
    const store = KeyStore.at(scratch().home);
    const { record, secretKey } = store.create({ name: "ops", orgName: "Rota Co", orgId: "org-1", accountName: " ", accountId: "acct-1" });
    assert.match(record.publicKey, /^pk-at-[\w-]{12}$/);
    assert.match(secretKey, /^sk-at-[\w-]{32}$/);
    assert.equal(record.accountName, null, "blank fields are dropped");
    const onDisk = readFileSync(store.path, "utf8");
    assert.ok(!onDisk.includes(secretKey), "the secret never reaches disk");
    assert.ok(onDisk.includes(record.secretHash));

    assert.equal(store.verify(record.publicKey, secretKey)?.name, "ops");
    assert.equal(store.verify(record.publicKey, `${secretKey}x`), undefined);
    assert.equal(store.verify("pk-at-unknown", secretKey), undefined);
  });

  it("revoke is final and is seen by another store instance (CLI vs running server)", () => {
    const home = scratch().home;
    const server = KeyStore.at(home);
    const cli = KeyStore.at(home);
    const { record, secretKey } = cli.create({ name: "ops" });
    assert.ok(server.verify(record.publicKey, secretKey));
    assert.equal(cli.revoke(record.publicKey), true);
    assert.equal(cli.revoke(record.publicKey), false, "already revoked");
    const later = new Date(Date.now() + 5_000);
    utimesSync(server.path, later, later); // mtime granularity: make the change visible
    assert.equal(server.verify(record.publicKey, secretKey), undefined);
    assert.ok(server.list()[0]!.revokedAt);
  });

  it("rejects bad names and unreadable stores", () => {
    const store = KeyStore.at(scratch().home);
    assert.throws(() => store.create({ name: "a/b" }), KeyStoreError);
    assert.throws(() => store.create({ name: "" }), KeyStoreError);
    writeFileSync(store.path, "{not json");
    assert.throws(() => store.list(), KeyStoreError);
  });

  it("parses Basic headers only", () => {
    assert.deepEqual(parseBasic(basic("pk-at-a", "sk-at-b:c")), { publicKey: "pk-at-a", secretKey: "sk-at-b:c" });
    assert.equal(parseBasic("Bearer x"), undefined);
    assert.equal(parseBasic(`Basic ${Buffer.from("nocolon").toString("base64")}`), undefined);
    assert.equal(parseBasic(`Basic ${Buffer.from(":sk").toString("base64")}`), undefined);
    assert.equal(parseBasic(undefined), undefined);
  });
});

describe("ingest with keys (test UI = reference implementation)", () => {
  it("accepts Basic(pk:sk), stamps identity from the key, answers ping, 401 after revoke", async () => {
    const cfg = scratch();
    const keys = KeyStore.at(cfg.home);
    const { record, secretKey } = keys.create({ name: "ops", orgName: "Rota Co", orgId: "org-1", accountName: "Ops Bot", accountId: "acct-1" });
    const server = await startUiServer({ fileDir: cfg.fileDir, port: 0, htmlPath: join(process.cwd(), "ui", "index.html"), pollMs: 50, ingest: { cfg, token: "t".repeat(32), keys } });
    const auth = basic(record.publicKey, secretKey);
    try {
      const ping = await fetch(`${server.url}/v1/ping`, { headers: { Authorization: auth } });
      assert.equal(ping.status, 200);
      assert.deepEqual(await ping.json(), { ok: true, org: "Rota Co", keyName: "ops", publicKey: record.publicKey, ui: true, v2: true });
      assert.equal((await fetch(`${server.url}/v1/ping`, { headers: { Authorization: basic(record.publicKey, "sk-at-wrong") } })).status, 401);

      const forged = { orgId: "evil", orgName: "Other Org", accountId: "x", accountName: "x" };
      const body = JSON.stringify({ agent: "ops-agent", sessionId: "s-1", key: "k-1", turn: { startMs: 1_000, endMs: 2_000, userPrompt: "go", status: "completed", closed: true, identity: forged } });
      const post = (authorization: string): Promise<Response> => fetch(`${server.url}/v1/turns`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: authorization }, body });
      const res = await post(auth);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { accepted: 1, results: [{ turn: 1 }] });
      assert.deepEqual(readDir(cfg.fileDir).traces[0]!.identity, { orgId: "org-1", orgName: "Rota Co", accountId: "acct-1", accountName: "Ops Bot" }, "identity comes from the key, never the client");

      const list = (await (await fetch(`${server.url}/api/traces`)).json()) as Record<string, unknown>;
      assert.ok(!("dir" in list), "no server paths in the API");

      keys.revoke(record.publicKey);
      const later = new Date(Date.now() + 5_000);
      utimesSync(keys.path, later, later);
      assert.equal((await post(auth)).status, 401);
    } finally {
      await server.close();
    }
  });

  it("drops a client-sent identity when the key has none", async () => {
    const cfg = scratch();
    const keys = KeyStore.at(cfg.home);
    const { record, secretKey } = keys.create({ name: "anon" });
    const server = await startUiServer({ fileDir: cfg.fileDir, port: 0, htmlPath: join(process.cwd(), "ui", "index.html"), pollMs: 50, ingest: { cfg, token: "t".repeat(32), keys } });
    try {
      const body = JSON.stringify({ agent: "ops-agent", sessionId: "s-2", key: "k", turn: { startMs: 1, closed: true, status: "completed", identity: { orgId: "evil", orgName: "Other Org", accountId: null, accountName: null } } });
      const res = await fetch(`${server.url}/v1/turns`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: basic(record.publicKey, secretKey) }, body });
      assert.equal(res.status, 200);
      assert.equal(readDir(cfg.fileDir).traces[0]!.identity, null);
      assert.ok(statSync(keys.path).size > 0);
    } finally {
      await server.close();
    }
  });
});
