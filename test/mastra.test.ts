import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { describe, it } from "node:test";

import type { Config, DeliveryMode } from "../src/core/config.js";
import { type Batch } from "../src/format/atf.js";
import { MastraTracer, installMastra, type MastraCallbacks } from "../src/adapters/mastra.js";
import { Clock, finalState, io, newTracer, readDir, tree } from "./adapter-harness.js";

/** One scripted model step: either tool calls (executed by the fake agent) or a final text. */
interface Step {
  calls?: Array<{ id: string; name: string; args: Record<string, unknown>; run: () => Promise<string> }>;
  text?: string;
  usage: [number, number];
}

type ChatMsg = Record<string, unknown>;

/**
 * A stand-in for `@mastra/core`'s Agent: generate() runs a scripted step loop
 * and reports through the same callbacks the real one accepts (onChunk tool-call /
 * tool-result, onStepFinish with the request body, onFinish).
 */
function fakeMastra(clock: Clock): { Agent: new (name: string, script: () => Step[], system: string) => FakeAgent } {
  class Agent implements FakeAgent {
    constructor(
      public readonly name: string,
      private readonly script: () => Step[],
      private readonly system: string,
    ) {}

    async generate(messages: unknown, options?: unknown): Promise<{ text: string }> {
      const o = (options ?? {}) as MastraCallbacks;
      const history: ChatMsg[] = [{ role: "system", content: this.system }, ...(Array.isArray(messages) ? (messages as ChatMsg[]) : [{ role: "user", content: String(messages) }])];
      let text = "";
      let n = 0;
      for (const step of this.script()) {
        n += 1;
        const request = { body: { model: "mock-gpt", messages: [...history] } };
        clock.tick();
        const content: Array<Record<string, unknown>> = [];
        const toolMsgs: ChatMsg[] = [];
        for (const c of step.calls ?? []) {
          content.push({ type: "tool-call", toolCallId: c.id, toolName: c.name, input: c.args });
          await o.onChunk?.({ type: "tool-call", payload: { toolCallId: c.id, toolName: c.name, args: c.args } });
          clock.tick();
          const result = await c.run();
          clock.tick();
          await o.onChunk?.({ type: "tool-result", payload: { toolCallId: c.id, toolName: c.name, result } });
          toolMsgs.push({ role: "tool", tool_call_id: c.id, content: result });
        }
        if (step.text) {
          text = step.text;
          content.push({ type: "text", text: step.text });
        }
        clock.tick();
        await o.onStepFinish?.({
          content,
          text: step.text ?? "",
          usage: { inputTokens: step.usage[0], outputTokens: step.usage[1] },
          finishReason: step.calls ? "tool-calls" : "stop",
          request,
          response: { id: `resp_${this.name}_${n}`, modelId: "mock-gpt" },
          model: { modelId: "mock-gpt" },
        });
        if (step.calls) {
          history.push({ role: "assistant", content: null, tool_calls: step.calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } })) });
          history.push(...toolMsgs);
        } else {
          history.push({ role: "assistant", content: step.text ?? "" });
        }
      }
      clock.tick();
      await o.onFinish?.({ text });
      return { text };
    }

    stream(): Promise<unknown> {
      return Promise.resolve({});
    }
  }
  return { Agent };
}

interface FakeAgent {
  name: string;
  generate(messages: unknown, options?: unknown): Promise<{ text: string }>;
}

async function runMastra(mode: DeliveryMode): Promise<{ cfg: Config; batch: Batch }> {
  const clock = new Clock().install();
  try {
    const { cfg, tracer } = newTracer("mastra", mode);
    const mod = fakeMastra(clock);
    assert.equal(installMastra(mod, new MastraTracer(tracer)), true);

    const researcher = new mod.Agent("researcher", () => [
      { calls: [{ id: "tc_s", name: "search_guides", args: { query: "best sight" }, run: () => Promise.resolve("Galata Tower") }], usage: [30, 6] },
      { text: "Galata Tower at sunset", usage: [50, 7] },
    ], "You research.");
    let plannerCalls = 0;
    const planner = new mod.Agent("travel-planner", () => (plannerCalls++ > 0 ? [{ text: "Enjoy!", usage: [120, 3] }] : [
      { calls: [{ id: "tc_w", name: "get_weather", args: { city: "Istanbul" }, run: () => Promise.resolve("sunny, 21C") }], usage: [40, 10] },
      { calls: [{ id: "tc_r", name: "ask_researcher", args: { query: "best sight" }, run: async () => (await researcher.generate("best sight")).text }], usage: [60, 12] },
      { text: "Sunny; see Galata Tower.", usage: [100, 8] },
    ]), "You plan trips.");

    let userCallbacks = 0;
    const turn1: ChatMsg[] = [{ role: "user", content: "Plan an afternoon in Istanbul" }];
    const r1 = await planner.generate(turn1, { runId: "run-1", memory: { thread: { id: "thread-7" }, resource: "user-1" }, onFinish: () => void (userCallbacks += 1) });
    assert.equal(r1.text, "Sunny; see Galata Tower.");
    await planner.generate([{ role: "user", content: "Thanks!" }], { runId: "run-2", memory: { thread: "thread-7", resource: "user-1" } });
    assert.equal(userCallbacks, 1, "the caller's own callbacks still run");

    await tracer.shutdown();
    return { cfg, batch: readDir(cfg.fileDir) };
  } finally {
    clock.restore();
  }
}

const EXPECTED = `turn 1 mastra thread-7
  agent Turn #1
    generation LLM (mock-gpt) 40/10
    tool get_weather
    generation LLM (mock-gpt) 60/12
    tool ask_researcher
      subagent researcher
        generation LLM Subagent (mock-gpt) 30/6
        tool search_guides
        generation LLM Subagent (mock-gpt) 50/7
    generation LLM (mock-gpt) 100/8
turn 2 mastra thread-7
  agent Turn #2
    generation LLM (mock-gpt) 120/3`;

describe("mastra adapter", () => {
  it("folds Agent.generate steps, tools and an agent-calls-agent into one turn tree", async () => {
    const { cfg, batch } = await runMastra("stop");
    assert.deepEqual(readdirSync(cfg.fileDir), ["mastra-thread-7.atf"]);
    assert.equal(tree(batch), EXPECTED);

    const byName = (n: string) => batch.spans.find((s) => s.name === n)!;
    assert.equal(byName("researcher").parentId, byName("ask_researcher").spanId);
    assert.match(io(batch, byName("search_guides"), "out").join(""), /Galata/);

    const gens = batch.spans.filter((s) => s.kind === 1 && s.name === "LLM").sort((a, b) => a.ts - b.ts);
    assert.match(io(batch, gens[0]!, "in").join(""), /Plan an afternoon/);
    assert.match(io(batch, gens[0]!, "out").join(""), /get_weather/);
    // the second step stores only the tool round trip, not the prompt again
    assert.doesNotMatch(io(batch, gens[1]!, "in").join(""), /Plan an afternoon/);
    assert.match(io(batch, gens[1]!, "in").join(""), /sunny, 21C/);
    assert.equal(batch.spans.filter((s) => s.endTs === null).length, 0);
  });

  it("stream and stop delivery converge on the same final state", async () => {
    const stream = await runMastra("stream");
    const stop = await runMastra("stop");
    assert.equal(tree(stream.batch), EXPECTED);
    assert.equal(finalState(stream.batch), finalState(stop.batch));
  });

  it("patches an Agent prototype once and ignores other modules", () => {
    const mt = new MastraTracer(newTracer("mastra", "stop").tracer);
    class Agent {
      generate(): string {
        return "x";
      }
    }
    assert.equal(installMastra({ Agent }, mt), true);
    const patched = Agent.prototype.generate;
    assert.equal(installMastra({ Agent }, mt), true);
    assert.equal(Agent.prototype.generate, patched);
    assert.equal(installMastra({}, mt), false);
  });
});
