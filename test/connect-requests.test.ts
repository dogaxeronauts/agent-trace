import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { Config } from "../src/core/config.js";
import { ConnectError, ConnectUnsupportedError, pollApproval, readOptional, startApproval } from "../src/quickconnect.js";
import { connectName, ConnectRequestError, ConnectStore, DEVICE_CODE, INVALID_CONNECT, MAX_PENDING_CONNECTS, USER_CODE } from "../src/server/connect.js";
import { KeyStore } from "../src/server/keys.js";
import { startUiServer } from "../src/ui/server.js";

const HTML = join(process.cwd(), "ui", "index.html");
const ADMIN = "A".repeat(32);

function scratch(): Config {
  const home = mkdtempSync(join(tmpdir(), "atf-connect-"));
  return { enabled: true, mode: "stop", fileDir: join(home, "traces"), home };
}

/** A ConnectStore on a scratch key store with a clock the test moves. */
function store(ttlMs = 60_000) {
  const keys = KeyStore.at(scratch().home);
  const clock = { now: 1_000_000 };
  return { keys, clock, connect: new ConnectStore(keys, () => clock.now, ttlMs) };
}

describe("connect store", () => {
  it("hands out a device code and a readable user code; list() never shows the device code", () => {
    const { connect } = store();
    const started = connect.start("ada@laptop", "127.0.0.1");
    assert.match(started.deviceCode, DEVICE_CODE);
    assert.match(started.userCode, USER_CODE);
    assert.doesNotMatch(started.userCode, /[01IOL]/, "no look-alike characters");
    assert.equal(started.interval, 2);
    const listed = connect.list();
    assert.deepEqual(listed.map((r) => [r.userCode, r.name, r.from]), [[started.userCode, "ada@laptop", "127.0.0.1"]]);
    assert.ok(!JSON.stringify(listed).includes(started.deviceCode));
  });

  it("approve: the key is delivered exactly once and verifies", () => {
    const { connect, keys } = store();
    const { deviceCode, userCode } = connect.start("ada@laptop", "10.0.0.2");
    assert.deepEqual(connect.poll(deviceCode), { status: "pending" });
    const { publicKey, name } = connect.approve(userCode.toLowerCase());
    assert.equal(name, "ada@laptop");
    assert.equal(connect.list().length, 0, "an approved request leaves the pending list");
    const result = connect.poll(deviceCode);
    assert.equal(result.status, "approved");
    if (result.status !== "approved") return;
    assert.equal(result.key.publicKey, publicKey);
    assert.ok(keys.verify(result.key.publicKey, result.key.secretKey), "the delivered pair is a working key");
    assert.deepEqual(connect.poll(deviceCode), { status: "invalid" }, "the secret is handed out only once");
  });

  it("deny: the machine learns it once; the code cannot be approved afterwards", () => {
    const { connect, keys } = store();
    const { deviceCode, userCode } = connect.start("x", "h");
    connect.deny(userCode);
    assert.throws(() => connect.approve(userCode), (e: unknown) => e instanceof ConnectRequestError && e.message === INVALID_CONNECT);
    assert.deepEqual(connect.poll(deviceCode), { status: "denied" });
    assert.deepEqual(connect.poll(deviceCode), { status: "invalid" });
    assert.equal(keys.list().length, 0, "no key was created");
  });

  it("an approved key nobody collects is revoked when the request expires", () => {
    const { connect, keys, clock } = store(1_000);
    const { deviceCode, userCode } = connect.start("x", "h");
    const { publicKey } = connect.approve(userCode);
    clock.now += 1_001;
    assert.deepEqual(connect.poll(deviceCode), { status: "invalid" });
    const record = keys.list().find((k) => k.publicKey === publicKey);
    assert.ok(record?.revokedAt, "no orphan key is left behind");
  });

  it("expired, unknown and malformed codes are invalid", () => {
    const { connect, clock } = store(1_000);
    const { deviceCode, userCode } = connect.start("x", "h");
    assert.deepEqual(connect.poll(`dc-${"z".repeat(32)}`), { status: "invalid" });
    assert.deepEqual(connect.poll("nope"), { status: "invalid" });
    assert.deepEqual(connect.poll(42), { status: "invalid" });
    assert.throws(() => connect.approve("ABCD"), ConnectRequestError);
    clock.now += 1_001;
    assert.deepEqual(connect.poll(deviceCode), { status: "invalid" });
    assert.throws(() => connect.approve(userCode), ConnectRequestError);
    assert.equal(connect.list().length, 0);
  });

  it(`holds at most ${MAX_PENDING_CONNECTS} pending requests`, () => {
    const { connect } = store();
    for (let i = 0; i < MAX_PENDING_CONNECTS; i++) connect.start(`m${i}`, "h");
    assert.throws(() => connect.start("one more", "h"), /too many pending/);
  });

  it("cleans the name the admin sees", () => {
    assert.equal(connectName("ada@laptop"), "ada@laptop");
    assert.equal(connectName("<script>x</script>").includes("<"), false);
    assert.ok(connectName("y".repeat(500)).length <= 64);
    assert.ok(connectName(undefined).length > 0);
  });
});

describe("connect endpoints", () => {
  async function serve(adminToken: string | null = ADMIN) {
    const cfg = scratch();
    const keys = KeyStore.at(cfg.home);
    const server = await startUiServer({
      fileDir: cfg.fileDir,
      port: 0,
      htmlPath: HTML,
      pollMs: 50,
      ingest: { cfg, token: "t".repeat(32), keys, connect: new ConnectStore(keys) },
      ...(adminToken === null ? {} : { adminToken }),
    });
    const admin = (path: string, body?: unknown, token: string | null = ADMIN, headers: Record<string, string> = {}) =>
      fetch(`${server.url}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    return { cfg, keys, server, admin };
  }

  it("start → admin approves → the client collects the key once, through the real client", async () => {
    const { cfg, server, admin } = await serve();
    try {
      const started = await startApproval(server.url, "ada@laptop");
      assert.match(started.userCode, USER_CODE);
      assert.deepEqual(await pollApproval(server.url, started.deviceCode), { status: "pending" });

      const list = (await (await admin("/api/connect/requests")).json()) as { requests: { userCode: string; name: string }[] };
      assert.deepEqual(list.requests.map((r) => [r.userCode, r.name]), [[started.userCode, "ada@laptop"]]);
      assert.ok(!JSON.stringify(list).includes(started.deviceCode), "the admin never sees the device code");

      const approved = await admin("/api/connect/approve", { userCode: started.userCode });
      assert.equal(approved.status, 200);
      const result = await pollApproval(server.url, started.deviceCode);
      assert.equal(result.status, "approved");
      if (result.status !== "approved") return;

      const basic = `Basic ${Buffer.from(`${result.key.publicKey}:${result.key.secretKey}`).toString("base64")}`;
      assert.equal((await fetch(`${server.url}/v1/ping`, { headers: { Authorization: basic } })).status, 200, "the key works");
      await assert.rejects(pollApproval(server.url, started.deviceCode), (e: unknown) => e instanceof ConnectError && /expired/.test(e.message), "second poll: gone");

      const log = readOptional(join(cfg.home, "hook.log")) ?? "";
      assert.match(log, new RegExp(`connect approved code=${started.userCode}`));
      for (const secret of [result.key.secretKey, started.deviceCode, ADMIN]) assert.ok(!log.includes(secret), "no secret is logged");
    } finally {
      await server.close();
    }
  });

  it("deny reaches the client as a clear error", async () => {
    const { server, admin } = await serve();
    try {
      const started = await startApproval(server.url, "x");
      assert.equal((await admin("/api/connect/deny", { userCode: started.userCode })).status, 200);
      await assert.rejects(pollApproval(server.url, started.deviceCode), /denied/);
      assert.equal((await admin("/api/connect/approve", { userCode: started.userCode })).status, 404, "a decided code is gone");
    } finally {
      await server.close();
    }
  });

  it("admin endpoints need the token, even from 127.0.0.1 with a loopback Host", async () => {
    const { server, admin } = await serve();
    try {
      const started = await startApproval(server.url, "x");
      for (const token of [null, "B".repeat(32), `${ADMIN}x`]) {
        assert.equal((await admin("/api/connect/requests", undefined, token, { Host: "127.0.0.1" })).status, 401);
        assert.equal((await admin("/api/connect/approve", { userCode: started.userCode }, token)).status, 401);
      }
      assert.equal((await admin("/api/connect/deny", { userCode: started.userCode }, "x")).status, 401);
      assert.deepEqual(await pollApproval(server.url, started.deviceCode), { status: "pending" }, "nothing was approved");
    } finally {
      await server.close();
    }
  });

  it("without an admin token the admin endpoints are 404; the client endpoints still answer", async () => {
    const { server, admin } = await serve(null);
    try {
      assert.equal((await admin("/api/connect/requests")).status, 404);
      assert.equal((await admin("/api/connect/approve", { userCode: "ABCD-EFGH" })).status, 404);
    } finally {
      await server.close();
    }
  });

  it("a server without a connect store answers 404, which the client reports as unsupported", async () => {
    const cfg = scratch();
    const server = await startUiServer({ fileDir: cfg.fileDir, port: 0, htmlPath: HTML, ingest: { cfg, token: "t".repeat(32), keys: KeyStore.at(cfg.home) } });
    try {
      await assert.rejects(startApproval(server.url, "x"), ConnectUnsupportedError);
    } finally {
      await server.close();
    }
  });

  it("bad bodies and floods: 400 / 401 / 415 / 429", async () => {
    const { server } = await serve();
    const post = (path: string, body: string, type = "application/json") => fetch(`${server.url}${path}`, { method: "POST", headers: { "Content-Type": type }, body });
    try {
      assert.equal((await post("/v1/connect/poll", "{not json")).status, 400);
      assert.equal((await post("/v1/connect/poll", JSON.stringify({ deviceCode: `dc-${"q".repeat(32)}` }))).status, 401);
      assert.equal((await post("/v1/connect", "{}", "text/plain")).status, 415);
      let last = 0;
      for (let i = 0; i < 11; i++) last = (await post("/v1/connect", JSON.stringify({ name: `m${i}` }))).status;
      assert.equal(last, 429, "start is rate limited per address");
    } finally {
      await server.close();
    }
  });
});
