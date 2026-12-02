import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { describe, it } from "node:test";

import type { Config, DeliveryMode } from "../src/core/config.js";
import { type Batch } from "../src/format/atf.js";
import { VercelAITelemetry, chatMessages, installVercelAI } from "../src/adapters/vercel-ai.js";
import { Clock, finalState, io, newTracer, readDir, tree } from "./adapter-harness.js";

/**
 * Drives the telemetry integration with the event sequence generateText emits
 * for: step 1 → get_weather, step 2 → ask_researcher (whose execute runs a
 * nested generateText through the integration's executeTool), step 3 → answer;
 * then a second turn on the same conversation.
 */
async function runVercel(mode: DeliveryMode): Promise<{ cfg: Config; batch: Batch }> {
  const clock = new Clock().install();
  try {
    const { cfg, tracer } = newTracer("vercel-ai", mode);
    const ai = new VercelAITelemetry(tracer);
    const ctx = { runtimeContext: { conversationId: "conv-9" } };
    const usage = (i: number, o: number) => ({ inputTokens: i, outputTokens: o });
    const toolCall = (id: string, name: string, input: unknown) => ({ type: "tool-call", toolCallId: id, toolName: name, input });
    const system = "You are a travel assistant.";

    const tool = async (callId: string, id: string, name: string, input: unknown, execute: () => Promise<unknown>): Promise<void> => {
      clock.tick();
      ai.onToolExecutionStart({ callId, toolCall: { toolCallId: id, toolName: name, input } });
      const output = await ai.executeTool({ callId, toolCallId: id, execute });
      clock.tick();
      ai.onToolExecutionEnd({ callId, toolCall: { toolCallId: id, toolName: name, input }, toolOutput: { type: "tool-result", output } });
    };
    const model = (callId: string, messages: unknown[], content: unknown[], u: { inputTokens: number; outputTokens: number }, responseId: string): void => {
      clock.tick();
      ai.onLanguageModelCallStart({ callId, provider: "openai.chat", modelId: "mock-gpt", instructions: system, messages });
      clock.tick();
      ai.onLanguageModelCallEnd({ callId, modelId: "mock-gpt", content, usage: u, responseId, finishReason: content.some((p) => (p as { type?: string }).type === "tool-call") ? "tool-calls" : "stop" });
    };

    // ---- turn 1
    const user1 = { role: "user", content: "Plan an afternoon in Istanbul" };
    clock.tick();
    ai.onStart({ callId: "call-1", operationId: "ai.generateText", modelId: "mock-gpt", messages: [user1], ...ctx });
    const a1 = { role: "assistant", content: [toolCall("tc_w", "get_weather", { city: "Istanbul" })] };
    model("call-1", [user1], a1.content, usage(40, 10), "resp_1");
    await tool("call-1", "tc_w", "get_weather", { city: "Istanbul" }, () => Promise.resolve("sunny, 21C"));
    const t1 = { role: "tool", content: [{ type: "tool-result", toolCallId: "tc_w", toolName: "get_weather", output: { type: "text", value: "sunny, 21C" } }] };
    const a2 = { role: "assistant", content: [toolCall("tc_r", "ask_researcher", { query: "best sight" })] };
    model("call-1", [user1, a1, t1], a2.content, usage(60, 12), "resp_2");
    await tool("call-1", "tc_r", "ask_researcher", { query: "best sight" }, async () => {
      // nested generateText inside the tool's execute: a subagent under the tool
      const nested = { role: "user", content: "best sight" };
      clock.tick();
      ai.onStart({ callId: "call-n", operationId: "ai.generateText", modelId: "mock-gpt", functionId: "researcher", messages: [nested] });
      model("call-n", [nested], [{ type: "text", text: "Galata Tower" }], usage(20, 5), "resp_n");
      clock.tick();
      ai.onEnd({ callId: "call-n", text: "Galata Tower" });
      return Promise.resolve("Galata Tower");
    });
    const t2 = { role: "tool", content: [{ type: "tool-result", toolCallId: "tc_r", toolName: "ask_researcher", output: { type: "text", value: "Galata Tower" } }] };
    model("call-1", [user1, a1, t1, a2, t2], [{ type: "text", text: "Sunny; see Galata Tower." }], usage(100, 8), "resp_3");
    clock.tick();
    ai.onEnd({ callId: "call-1", text: "Sunny; see Galata Tower." });

    // ---- turn 2: history carried over, only the new messages are stored
    const user2 = { role: "user", content: "Thanks!" };
    const a3 = { role: "assistant", content: [{ type: "text", text: "Sunny; see Galata Tower." }] };
    clock.tick();
    ai.onStart({ callId: "call-2", operationId: "ai.generateText", modelId: "mock-gpt", messages: [user1, a1, t1, a2, t2, a3, user2], ...ctx });
    model("call-2", [user1, a1, t1, a2, t2, a3, user2], [{ type: "text", text: "Enjoy!" }], usage(120, 3), "resp_4");
    clock.tick();
    ai.onEnd({ callId: "call-2", text: "Enjoy!" });

    await tracer.shutdown();
    return { cfg, batch: readDir(cfg.fileDir) };
  } finally {
    clock.restore();
  }
}

const EXPECTED = `turn 1 vercel-ai conv-9
  agent Turn #1
    generation LLM (mock-gpt) 40/10
    tool get_weather
    generation LLM (mock-gpt) 60/12
    tool ask_researcher
      subagent researcher (mock-gpt)
        generation LLM Subagent (mock-gpt) 20/5
    generation LLM (mock-gpt) 100/8
turn 2 vercel-ai conv-9
  agent Turn #2
    generation LLM (mock-gpt) 120/3`;

describe("vercel-ai adapter", () => {
  it("folds a multi-step generateText with a nested call into one turn tree", async () => {
    const { cfg, batch } = await runVercel("stop");
    assert.deepEqual(readdirSync(cfg.fileDir), ["vercel-ai-conv-9.atf"]);
    assert.equal(tree(batch), EXPECTED);

    const byName = (n: string) => batch.spans.find((s) => s.name === n)!;
    assert.equal(byName("researcher").parentId, byName("ask_researcher").spanId);
    assert.match(io(batch, byName("get_weather"), "out").join(""), /sunny/);

    const gens = batch.spans.filter((s) => s.kind === 1 && s.name === "LLM").sort((a, b) => a.ts - b.ts);
    // first step stores system + user; later steps only the new tool round trip
    assert.match(io(batch, gens[0]!, "in").join(""), /travel assistant/);
    assert.doesNotMatch(io(batch, gens[1]!, "in").join(""), /Plan an afternoon/);
    assert.match(io(batch, gens[1]!, "in").join(""), /sunny, 21C/);
    // turn 2 stores the new user message, not the carried-over history
    assert.match(io(batch, gens[3]!, "in").join(""), /Thanks!/);
    assert.doesNotMatch(io(batch, gens[3]!, "in").join(""), /Plan an afternoon/);
    assert.equal(batch.spans.filter((s) => s.endTs === null).length, 0);
  });

  it("stream and stop delivery converge on the same final state", async () => {
    const stream = await runVercel("stream");
    const stop = await runVercel("stop");
    assert.equal(tree(stream.batch), EXPECTED);
    assert.equal(finalState(stream.batch), finalState(stop.batch));
  });

  it("splits tool results and maps assistant tool calls", () => {
    const msgs = chatMessages("sys", [
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "a", toolName: "t", input: { x: 1 } }] },
      { role: "tool", content: [
        { type: "tool-result", toolCallId: "a", toolName: "t", output: { type: "json", value: { ok: true } } },
        { type: "tool-result", toolCallId: "b", toolName: "t", output: { type: "text", value: "two" } },
      ] },
    ]);
    assert.deepEqual(msgs, [
      { role: "system", content: "sys" },
      { role: "assistant", content: [{ type: "tool_use", id: "a", name: "t", input: { x: 1 } }] },
      { role: "tool", content: { ok: true }, tool_call_id: "a", name: "t" },
      { role: "tool", content: "two", tool_call_id: "b", name: "t" },
    ]);
  });

  it("registers through registerTelemetry once", () => {
    const registered: unknown[] = [];
    const ai = { registerTelemetry: (i: unknown) => void registered.push(i) };
    const integration = new VercelAITelemetry(newTracer("vercel-ai", "stop").tracer);
    assert.equal(installVercelAI(ai, integration), true);
    assert.equal(installVercelAI(ai, integration), true);
    assert.equal(registered.length, 1);
    assert.equal(installVercelAI({}, integration), false);
  });
});
