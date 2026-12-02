import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { Config, DeliveryMode } from "../src/core/config.js";
import { isAgentName } from "../src/core/model.js";
import { Kind, decodeFrames, recordsToBatch, type Batch } from "../src/format/atf.js";
import { envIdentity, resolveIdentity } from "../src/identity.js";
import { shipSnapshot, type TurnDraft } from "../src/sdk/session.js";
import { Tracer } from "../src/sdk/tracer.js";
import { decodeSnapshot, parseSnapshots } from "../src/sdk/wire.js";
import { startUiServer } from "../src/ui/server.js";

const IDENTITY = { orgId: "org-1", orgName: "RotaEngine Company", accountId: "acct-1", accountName: "Test User" };

function config(mode: DeliveryMode): Config {
  const home = mkdtempSync(join(tmpdir(), "atf-sdk-"));
  return { enabled: true, mode, fileDir: join(home, "traces"), home };
}

function readDir(dir: string): Batch {
  const records = readdirSync(dir)
    .filter((f) => f.endsWith(".atf"))
    .flatMap((f) => decodeFrames(readFileSync(join(dir, f))).records);
  return recordsToBatch(records);
}

/** Final state, order-independent: what a reader of the file / DB ends up with. */
function finalState(b: Batch): string {
  const spans = [...b.spans].map((s) => ({ ...s })).sort((a, c) => (a.spanId < c.spanId ? -1 : 1));
  const traces = [...b.traces].sort((a, c) => (a.traceId < c.traceId ? -1 : 1));
  return JSON.stringify({ spans, traces });
}

/** A two-turn agent: model → tool → model, then a handoff to a subagent; fixed clock. */
async function runAgent(mode: DeliveryMode): Promise<{ cfg: Config; tracer: Tracer }> {
  const cfg = config(mode);
  const tracer = new Tracer({ agent: "langgraph", sessionId: "thread-1", mode, config: cfg, identity: IDENTITY, cwd: "/repo" });
  let t = 1_000;
  const tick = (): number => (t += 10);

  const turn = tracer.startTurn({ prompt: "weather in Istanbul?", key: "run-a", startMs: tick() });
  const g1 = turn.startGeneration({ model: "mock-gpt", messages: [{ role: "user", content: "weather in Istanbul?" }], startMs: tick() });
  g1.end({ output: { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "get_weather", input: { city: "Istanbul" } }] }, usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }, endMs: tick() });
  const tool = turn.startTool({ name: "get_weather", input: { city: "Istanbul" }, id: "call_1", startMs: tick() });
  const sub = turn.startSubagent({ name: "researcher", task: "look it up", parentTool: tool, startMs: tick() });
  sub.startGeneration({ model: "mock-gpt", messages: [{ role: "user", content: "look it up" }], startMs: tick() }).end({ output: "sunny", endMs: tick() });
  sub.end({ output: "sunny", endMs: tick() });
  tool.end("sunny, 21°C", tick());
  turn
    .startGeneration({ model: "mock-gpt", messages: [{ role: "user", content: "weather in Istanbul?" }, { role: "assistant", content: "" }, { role: "tool", content: "sunny, 21°C" }], startMs: tick() })
    .end({ output: "It is sunny, 21°C.", endMs: tick() });
  await turn.end({ output: "It is sunny, 21°C.", endMs: tick() });

  const second = tracer.startTurn({ prompt: "thanks", key: "run-b", startMs: tick() });
  second.startGeneration({ messages: [{ role: "user", content: "thanks" }], startMs: tick() }).end({ output: "You're welcome.", endMs: tick() });
  await second.end({ output: "You're welcome.", endMs: tick() });
  await tracer.shutdown();
  return { cfg, tracer };
}

describe("sdk tracer", () => {
  it("stream and stop modes converge on the same trace", async () => {
    const stop = await runAgent("stop");
    const stream = await runAgent("stream");
    const a = readDir(stop.cfg.fileDir);
    const b = readDir(stream.cfg.fileDir);
    assert.equal(finalState(a), finalState(b));
    assert.deepEqual(readdirSync(stop.cfg.fileDir), ["langgraph-thread-1.atf"], "same <agent>-<session>.atf layout as the hooks");
  });

  it("builds the turn tree: generations, tool, subagent under the tool, identity, numbered turns", async () => {
    const { cfg } = await runAgent("stop");
    const b = readDir(cfg.fileDir);
    assert.deepEqual(b.traces.map((t) => t.turn).sort(), [1, 2]);
    for (const t of b.traces) {
      assert.equal(t.agent, "langgraph");
      assert.equal(t.sessionId, "thread-1");
      assert.deepEqual(t.identity, IDENTITY);
    }
    const first = b.traces.find((t) => t.turn === 1)!;
    const spans = b.spans.filter((s) => s.traceId === first.traceId);
    const tool = spans.find((s) => s.kind === Kind.tool && s.name.includes("get_weather"));
    assert.ok(tool, "tool span");
    const agents = spans.filter((s) => s.kind === Kind.subagent);
    const subSpan = agents.find((s) => s.name.includes("researcher"));
    assert.ok(subSpan, "subagent span");
    assert.equal(subSpan.parentId, tool.spanId, "subagent hangs under the tool that spawned it");
    assert.equal(spans.filter((s) => s.kind === Kind.generation).length, 3);
    assert.ok(spans.every((s) => s.phase === "F"), "closed turn → final spans only");
  });

  it("re-shipping a key keeps its turn number; new keys get the next one", async () => {
    const cfg = config("stop");
    const draft = (closed: boolean): TurnDraft => ({ startMs: 1, endMs: 2, userPrompt: "hi", attachments: [], status: closed ? "completed" : "running", closed, generations: [], subagents: [], compactions: [], events: [], metadata: {} });
    assert.equal((await shipSnapshot(cfg, "crewai", "s", "k1", draft(false))).turnNumber, 1);
    assert.equal((await shipSnapshot(cfg, "crewai", "s", "k2", draft(false))).turnNumber, 2);
    assert.equal((await shipSnapshot(cfg, "crewai", "s", "k1", draft(true))).turnNumber, 1);
    assert.equal((await shipSnapshot(cfg, "crewai", "other", "k1", draft(true))).turnNumber, 1, "numbering is per session");
  });

  it("never throws into the traced agent", async () => {
    const cfg = config("stream");
    const tracer = new Tracer({ agent: "x", mode: "stream", config: cfg, identity: null, transport: { ship: () => Promise.reject(new Error("sink down")) } });
    const turn = tracer.startTurn({ prompt: "p" });
    turn.startTool({ name: "t", input: {} }).end("ok");
    await turn.end();
    assert.match(readFileSync(join(cfg.home, "hook.log"), "utf8"), /x sdk stream error .*sink down/);
  });
});

describe("identity from env", () => {
  it("reads the four AGENT_TRACE_* names, nothing else", () => {
    assert.deepEqual(envIdentity({ AGENT_TRACE_ORG_ID: "org-1", AGENT_TRACE_ORG: "RotaEngine Company", AGENT_TRACE_ACCOUNT_ID: "acct-1", AGENT_TRACE_ACCOUNT: "Test User" }), IDENTITY);
    assert.equal(envIdentity({}), null);
  });

  it("falls back to the agent-trace init profile field by field; env wins", () => {
    const home = mkdtempSync(join(tmpdir(), "atf-profile-"));
    const profile = join(home, "config.json");
    writeFileSync(profile, JSON.stringify({ mode: "stream", identity: { orgId: "org-1", orgName: "RotaEngine Company", accountId: "acct-1", accountName: "Test User" } }));
    const noClaude = { CLAUDE_CONFIG_DIR: join(home, "no-claude") };
    assert.deepEqual(resolveIdentity(noClaude, profile), IDENTITY);
    assert.deepEqual(resolveIdentity({ ...noClaude, AGENT_TRACE_ACCOUNT: "Other" }, profile), { ...IDENTITY, accountName: "Other" });
    assert.equal(resolveIdentity(noClaude, join(home, "missing.json")), null);
  });
});

describe("collector wire", () => {
  it("validates agent names and snapshots defensively", () => {
    assert.ok(isAgentName("openai-agents"));
    assert.ok(!isAgentName("../etc"));
    assert.ok(!isAgentName("Upper"));
    assert.match((decodeSnapshot({ agent: "../x", sessionId: "s", key: "k", turn: { startMs: 1 } }) as { error: string }).error, /agent/);
    assert.match((decodeSnapshot({ agent: "a", sessionId: "s", key: "k", turn: {} }) as { error: string }).error, /startMs/);
    const ok = decodeSnapshot({ agent: "a", sessionId: "s", key: "k", turn: { startMs: 1, status: "bogus", generations: [{ toolCalls: [{ name: "t", input: 1 }, { nope: true }] }] } });
    assert.ok(!("error" in ok));
    assert.equal(ok.turn.status, "unknown");
    assert.equal(ok.turn.generations[0]!.toolCalls.length, 1);
    assert.equal(parseSnapshots('{"agent":"a","sessionId":"s","key":"k","turn":{"startMs":1}}\nnot json').length, 2);
  });

  it("POST /v1/turns requires the token and ships like the hooks", async () => {
    const cfg = config("stop");
    const token = "t".repeat(32);
    const server = await startUiServer({ fileDir: cfg.fileDir, port: 0, htmlPath: join(process.cwd(), "ui", "index.html"), pollMs: 50, ingest: { cfg, token } });
    try {
      const body = JSON.stringify({ agent: "crewai", sessionId: "crew-1", key: "kickoff-1", turn: { startMs: 1_000, endMs: 2_000, userPrompt: "go", status: "completed", closed: true, finalOutput: "done", identity: IDENTITY } });
      const post = (headers: Record<string, string>): Promise<Response> => fetch(`${server.url}/v1/turns`, { method: "POST", headers, body });
      assert.equal((await post({ "Content-Type": "application/json" })).status, 401);
      assert.equal((await post({ "Content-Type": "application/json", Authorization: "Bearer wrong" })).status, 401);
      assert.equal((await post({ "Content-Type": "text/plain", Authorization: `Bearer ${token}` })).status, 415, "blocks simple-request CSRF");
      const res = await post({ "Content-Type": "application/json", Authorization: `Bearer ${token}` });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { accepted: 1, results: [{ turn: 1 }] });
      const b = readDir(cfg.fileDir);
      assert.equal(b.traces[0]!.agent, "crewai");
      assert.deepEqual(b.traces[0]!.identity, IDENTITY);
    } finally {
      await server.close();
    }
  });

  it("drains snapshots spooled to the inbox", async () => {
    const cfg = config("stop");
    mkdirSync(join(cfg.home, "inbox"), { recursive: true });
    writeFileSync(join(cfg.home, "inbox", "1.json"), JSON.stringify({ agent: "autogen", sessionId: "a-1", key: "k", turn: { startMs: 1, closed: true, status: "completed" } }));
    const server = await startUiServer({ fileDir: cfg.fileDir, port: 0, htmlPath: join(process.cwd(), "ui", "index.html"), ingest: { cfg, token: "t".repeat(32) } });
    try {
      for (let i = 0; i < 50 && readdirSync(join(cfg.home, "inbox")).length > 0; i++) await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(readdirSync(join(cfg.home, "inbox")), []);
      assert.equal(readDir(cfg.fileDir).traces[0]!.agent, "autogen");
    } finally {
      await server.close();
    }
  });
});
