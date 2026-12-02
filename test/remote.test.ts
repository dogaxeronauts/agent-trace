import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { Outbox } from "../src/sdk/outbox.js";
import {
  authorizationHeader,
  describeTarget,
  endpointUrl,
  loadProjectEnv,
  normalizeBaseUrl,
  parseAgentTraceDotenv,
  RemoteConfigError,
  resolveRemote,
  type RemoteTarget,
} from "../src/sdk/remote.js";
import type { TurnDraft } from "../src/sdk/session.js";
import { DeliveryError, HttpTransport } from "../src/sdk/wire.js";

const tmp = mkdtempSync(join(tmpdir(), "agent-trace-remote-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

const SECRET = "sk-at-0123456789abcdef";
const TARGET: RemoteTarget = { url: "https://rota.example/agenttrace", auth: { kind: "basic", publicKey: "pk-at-ops", secretKey: SECRET } };
const DRAFT = { id: "t1" } as unknown as TurnDraft;

interface Call {
  url: string;
  auth: string | null;
  body: string;
}

/** A scripted fetch: each call takes the next status (or "down" for a network error). */
function scriptedFetch(script: Array<number | "down">): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    calls.push({ url: String(input), auth: headers.get("authorization"), body: String(init?.body) });
    const step = script.length > 1 ? script.shift()! : script[0]!;
    if (step === "down") throw new TypeError("fetch failed");
    return new Response(step < 300 ? '{"accepted":1}' : "nope", { status: step });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const noSleep = async (): Promise<void> => undefined;

describe("remote target resolution", () => {
  it("keeps the URL's path prefix and drops query, fragment and trailing slashes", () => {
    const base = normalizeBaseUrl(" https://musterirotaengine.sirket.com/agenttrace/?x=1#y ");
    assert.equal(base, "https://musterirotaengine.sirket.com/agenttrace");
    assert.equal(endpointUrl(base, "v1/turns").href, "https://musterirotaengine.sirket.com/agenttrace/v1/turns");
    assert.equal(endpointUrl("http://127.0.0.1:4319", "v1/ping").href, "http://127.0.0.1:4319/v1/ping");
    assert.throws(() => normalizeBaseUrl("ftp://x"), RemoteConfigError);
    assert.throws(() => normalizeBaseUrl("not a url"), RemoteConfigError);
  });

  it("refuses credentials embedded in the URL without echoing them", () => {
    assert.throws(
      () => normalizeBaseUrl(`https://pk:${SECRET}@rota.example`),
      (err: Error) => err instanceof RemoteConfigError && !err.message.includes(SECRET),
    );
  });

  it("URL + key pair → Basic; a missing key or ':' in the public key is an error", () => {
    const t = resolveRemote({ AGENT_TRACE_URL: "https://rota.example/agenttrace/", AGENT_TRACE_PUBLIC_KEY: "pk-at-ops", AGENT_TRACE_SECRET_KEY: SECRET });
    assert.deepEqual(t, TARGET);
    assert.throws(() => resolveRemote({ AGENT_TRACE_URL: "https://rota.example", AGENT_TRACE_PUBLIC_KEY: "pk-at-ops" }), RemoteConfigError);
    assert.throws(() => resolveRemote({ AGENT_TRACE_URL: "https://rota.example", AGENT_TRACE_PUBLIC_KEY: "a:b", AGENT_TRACE_SECRET_KEY: SECRET }), RemoteConfigError);
  });

  it("legacy endpoint + token → Bearer; nothing set → in-process", () => {
    const t = resolveRemote({ AGENT_TRACE_ENDPOINT: "http://127.0.0.1:4319/", AGENT_TRACE_TOKEN: "tok-0123456789abcdef" });
    assert.deepEqual(t, { url: "http://127.0.0.1:4319", auth: { kind: "bearer", token: "tok-0123456789abcdef" } });
    assert.equal(resolveRemote({}), undefined);
  });

  it("headers and descriptions: Basic base64(pk:sk), the secret never in the description", () => {
    assert.equal(authorizationHeader(TARGET.auth), `Basic ${Buffer.from(`pk-at-ops:${SECRET}`).toString("base64")}`);
    assert.equal(authorizationHeader({ kind: "bearer", token: "abc" }), "Bearer abc");
    assert.equal(describeTarget(TARGET).includes(SECRET), false);
    assert.match(describeTarget(TARGET), /pk-at-ops/);
  });
});

describe("project .env", () => {
  it("reads only AGENT_TRACE_* keys, handles quotes, export and comments", () => {
    const parsed = parseAgentTraceDotenv(
      [
        "OPENAI_API_KEY=sk-not-ours",
        "export AGENT_TRACE_URL=https://rota.example/agenttrace # prod",
        'AGENT_TRACE_SECRET_KEY="sk-at-#quoted"',
        "AGENT_TRACE_PUBLIC_KEY='pk-at-ops'",
        "# AGENT_TRACE_MODE=stop",
        "AGENT_TRACE_MODE=stream",
      ].join("\r\n"),
    );
    assert.deepEqual(parsed, {
      AGENT_TRACE_URL: "https://rota.example/agenttrace",
      AGENT_TRACE_SECRET_KEY: "sk-at-#quoted",
      AGENT_TRACE_PUBLIC_KEY: "pk-at-ops",
      AGENT_TRACE_MODE: "stream",
    });
  });

  it("never overrides the environment; a missing .env applies nothing", () => {
    const env: NodeJS.ProcessEnv = { AGENT_TRACE_MODE: "stop" };
    const applied = loadProjectEnv("/app", env, () => "AGENT_TRACE_MODE=stream\nAGENT_TRACE_URL=http://127.0.0.1:4319\nOTHER=x");
    assert.deepEqual(applied, ["AGENT_TRACE_URL"]);
    assert.equal(env.AGENT_TRACE_MODE, "stop");
    assert.equal(env.OTHER, undefined);
    assert.deepEqual(loadProjectEnv("/app", env, () => undefined), []);
  });
});

describe("outbox", () => {
  it("keeps one file per turn (latest snapshot wins), in first-spooled order", async () => {
    const box = new Outbox(join(tmp, "box1"));
    const a = box.put("ops", "s1", "k1", "a-v1");
    await new Promise((r) => setTimeout(r, 5));
    const b = box.put("ops", "s1", "k2", "b-v1");
    assert.equal(box.put("ops", "s1", "k1", "a-v2"), a);
    assert.deepEqual(box.pending(), [a, b]);
    assert.equal(readFileSync(join(box.dir, a), "utf8"), "a-v2");
    assert.equal(readdirSync(box.dir).some((f) => f.endsWith(".tmp")), false);
    assert.deepEqual(new Outbox(box.dir).pending(), [a, b], "visible to another process");
  });

  it("replay sends in order, stops at the first retry, drops what is never accepted", async () => {
    const box = new Outbox(join(tmp, "box2"));
    for (const k of ["k1", "k2", "k3"]) {
      box.put("ops", "s", k, k);
      await new Promise((r) => setTimeout(r, 2));
    }
    const verdicts = { k1: "sent", k2: "drop", k3: "retry" } as const;
    const seen: string[] = [];
    const r = await box.replay(async (body) => {
      seen.push(body);
      return verdicts[body as keyof typeof verdicts];
    });
    assert.deepEqual(seen, ["k1", "k2", "k3"]);
    assert.deepEqual(r, { sent: 1, dropped: 1, remaining: 1 });
    assert.equal(box.pending().length, 1);
    const again = await box.replay(async () => "sent");
    assert.deepEqual(again, { sent: 1, dropped: 0, remaining: 0 });
  });

  it("a snapshot rewritten while it is being sent stays for the next round", async () => {
    const box = new Outbox(join(tmp, "box3"));
    box.put("ops", "s", "k", "v1");
    const r = await box.replay(async () => {
      box.put("ops", "s", "k", "v2");
      return "sent";
    });
    assert.equal(r.sent, 1);
    assert.equal(box.pending().length, 1);
    assert.equal(readFileSync(join(box.dir, box.pending()[0]!), "utf8"), "v2");
  });

  it("is bounded: past maxTurns the oldest turns are evicted, rewrites never evict", async () => {
    const box = new Outbox(join(tmp, "box6"), 2);
    const names: string[] = [];
    for (const k of ["k1", "k2", "k3"]) {
      names.push(box.put("ops", "s", k, k));
      await new Promise((r) => setTimeout(r, 2));
    }
    assert.deepEqual(box.pending(), [names[1], names[2]], "k1 (oldest) evicted");
    box.put("ops", "s", "k3", "k3-v2");
    assert.deepEqual(box.pending(), [names[1], names[2]], "rewriting an existing turn keeps the rest");
    const evicted = box.put("ops", "s", "k1", "k1-again");
    assert.notEqual(evicted, names[0], "an evicted turn spooled again is a new, newest file");
    assert.deepEqual(box.pending(), [names[2], evicted]);
    assert.throws(() => new Outbox(join(tmp, "box7"), 0), RangeError);
  });
});

describe("HttpTransport", () => {
  it("posts to the prefixed URL with Basic auth and the snapshot body", async () => {
    const { fetchImpl, calls } = scriptedFetch([202]);
    const t = new HttpTransport(TARGET, { fetchImpl, sleep: noSleep });
    assert.equal(await t.ship("ops", "s1", "k1", DRAFT), '{"accepted":1}');
    assert.equal(calls[0]!.url, "https://rota.example/agenttrace/v1/turns");
    assert.equal(calls[0]!.auth, `Basic ${Buffer.from(`pk-at-ops:${SECRET}`).toString("base64")}`);
    assert.deepEqual(JSON.parse(calls[0]!.body), { agent: "ops", sessionId: "s1", key: "k1", turn: { id: "t1" } });
    assert.equal(String(t).includes(SECRET), false);
  });

  it("retries 5xx / network errors with backoff, not 4xx", async () => {
    const waits: number[] = [];
    const sleep = async (ms: number): Promise<void> => void waits.push(ms);
    const flaky = scriptedFetch([503, "down", 202]);
    await new HttpTransport(TARGET, { fetchImpl: flaky.fetchImpl, sleep, backoffMs: 100 }).ship("ops", "s", "k", DRAFT);
    assert.equal(flaky.calls.length, 3);
    assert.deepEqual(waits, [100, 200]);

    const lines: string[] = [];
    const denied = scriptedFetch([401]);
    const t = new HttpTransport(TARGET, { fetchImpl: denied.fetchImpl, sleep: noSleep, log: (l) => lines.push(l) });
    await assert.rejects(t.ship("ops", "s", "k", DRAFT), (err: unknown) => err instanceof DeliveryError && err.status === 401 && !err.retryable);
    await assert.rejects(t.ship("ops", "s", "k", DRAFT));
    assert.equal(denied.calls.length, 2, "one call per ship, no retry");
    assert.equal(lines.length, 1, "401 is logged once");
    assert.equal(lines.join("").includes(SECRET), false);
  });

  it("spools to the outbox when the target is down, then replays once it is back", async () => {
    const box = new Outbox(join(tmp, "box4"));
    const state = { up: false };
    const calls: string[] = [];
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      calls.push(String(init?.body));
      if (!state.up) throw new TypeError("fetch failed");
      return new Response("{}", { status: 202 });
    }) as typeof fetch;
    const t = new HttpTransport(TARGET, { fetchImpl, sleep: noSleep, outbox: box, replayEveryMs: 0, cooldownMs: 60_000 });
    try {
      assert.match(await t.ship("ops", "s", "k1", DRAFT), /^spooled /);
      const before = calls.length;
      assert.match(await t.ship("ops", "s", "k2", DRAFT), /^spooled .*target unavailable/);
      assert.equal(calls.length, before, "inside the cooldown no request is made");
      assert.equal(box.pending().length, 2);

      state.up = true;
      await t.replay();
      assert.equal(box.pending().length, 0);
      assert.equal(await t.ship("ops", "s", "k3", DRAFT), "{}", "cooldown cleared by a successful replay");
    } finally {
      t.close();
    }
  });

  it("with an outbox, a rejected key spools the turn (logged once) and it is delivered once the key works", async () => {
    const box = new Outbox(join(tmp, "box8"));
    const state = { status: 401 };
    const calls: string[] = [];
    const lines: string[] = [];
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      calls.push(String(init?.body));
      return new Response("{}", { status: state.status });
    }) as typeof fetch;
    const t = new HttpTransport(TARGET, { fetchImpl, sleep: noSleep, outbox: box, replayEveryMs: 0, cooldownMs: 60_000, log: (l) => lines.push(l) });
    try {
      assert.match(await t.ship("ops", "s", "k1", DRAFT), /^spooled /);
      assert.match(await t.ship("ops", "s", "k2", DRAFT), /^spooled /);
      assert.equal(calls.length, 1, "no retry, and the cooldown spares the target");
      assert.equal(box.pending().length, 2, "nothing lost while the key is rejected");
      assert.equal(lines.filter((l) => l.includes("401")).length, 1, "401 is logged once");
      assert.equal(lines.join("").includes(SECRET), false);

      state.status = 202;
      await t.replay();
      assert.equal(box.pending().length, 0);
    } finally {
      t.close();
    }
  });

  it("replay keeps snapshots on 401 (key may be fixed) and drops 400s", async () => {
    const box = new Outbox(join(tmp, "box5"));
    box.put("ops", "s", "k1", "{}");
    const denied = scriptedFetch([401]);
    const t1 = new HttpTransport(TARGET, { fetchImpl: denied.fetchImpl, sleep: noSleep, outbox: box, replayEveryMs: 0 });
    await t1.replay();
    assert.equal(box.pending().length, 1);
    const bad = scriptedFetch([400]);
    const t2 = new HttpTransport(TARGET, { fetchImpl: bad.fetchImpl, sleep: noSleep, outbox: box, replayEveryMs: 0 });
    await t2.replay();
    assert.equal(box.pending().length, 0);
  });
});
