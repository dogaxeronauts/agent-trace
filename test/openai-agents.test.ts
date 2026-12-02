import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { describe, it } from "node:test";

import type { Config, DeliveryMode } from "../src/core/config.js";
import { type Batch } from "../src/format/atf.js";
import { OpenAIAgentsProcessor, installOpenAIAgents, type OpenAIAgentsSpan } from "../src/adapters/openai-agents.js";
import { Clock, finalState, io, newTracer, readDir, tree } from "./adapter-harness.js";

/**
 * Drives the trace processor with the span sequence the OpenAI Agents SDK emits
 * for: triage agent → handoff to travel_expert → get_weather tool → ask_researcher
 * (agent-as-tool, its own task + agent spans) → final answer; then a second turn.
 */
async function runAgents(mode: DeliveryMode): Promise<{ cfg: Config; batch: Batch }> {
  const clock = new Clock().install();
  try {
    const { cfg, tracer } = newTracer("openai-agents", mode);
    const p = new OpenAIAgentsProcessor(tracer);
    const startedAt = new Map<string, string>();

    const start = async (spanId: string, parentId: string | null, traceId: string, spanData: Record<string, unknown>): Promise<void> => {
      clock.tick();
      startedAt.set(spanId, clock.iso());
      await p.onSpanStart({ spanId, traceId, parentId, startedAt: clock.iso(), spanData });
    };
    const end = async (spanId: string, parentId: string | null, traceId: string, spanData: Record<string, unknown>, error?: OpenAIAgentsSpan["error"]): Promise<void> => {
      clock.tick();
      await p.onSpanEnd({ spanId, traceId, parentId, startedAt: startedAt.get(spanId) ?? null, endedAt: clock.iso(), spanData, error: error ?? null });
    };
    const completion = (message: Record<string, unknown>, input: number, output: number, id: string): Record<string, unknown>[] => [
      { id, model: "mock-gpt", choices: [{ message, finish_reason: message.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: input, completion_tokens: output } },
    ];
    const call = (id: string, name: string, args: string): Record<string, unknown> => ({ id, type: "function", function: { name, arguments: args } });

    // ---- turn 1
    const T1 = "trace_1";
    await p.onTraceStart({ traceId: T1, name: "Agent workflow", groupId: "conv-1" });
    await start("task", null, T1, { type: "task" });
    await start("a_triage", "task", T1, { type: "agent", name: "triage" });
    const g1In = [
      { role: "system", content: "You route travel questions." },
      { role: "user", content: "Plan an afternoon in Istanbul" },
    ];
    await start("g1", "a_triage", T1, { type: "generation", model: "mock-gpt", input: g1In });
    await end("g1", "a_triage", T1, { type: "generation", model: "mock-gpt", input: g1In, output: completion({ role: "assistant", content: null, tool_calls: [call("call_h", "transfer_to_travel_expert", "{}")] }, 40, 10, "req_1") });
    await start("h1", "a_triage", T1, { type: "handoff", from_agent: "triage" });
    await end("h1", "a_triage", T1, { type: "handoff", from_agent: "triage", to_agent: "travel_expert" });
    await end("a_triage", "task", T1, { type: "agent", name: "triage" });

    await start("a_expert", "task", T1, { type: "agent", name: "travel_expert" });
    await start("g2", "a_expert", T1, { type: "generation", model: "mock-gpt", input: [] });
    await end("g2", "a_expert", T1, { type: "generation", model: "mock-gpt", input: [], output: completion({ role: "assistant", content: null, tool_calls: [call("call_w", "get_weather", '{"city":"Istanbul"}')] }, 60, 12, "req_2") });
    await start("f_weather", "a_expert", T1, { type: "function", name: "get_weather", input: '{"city":"Istanbul"}' });
    await end("f_weather", "a_expert", T1, { type: "function", name: "get_weather", input: '{"city":"Istanbul"}', output: "sunny, 21C" });
    await start("g3", "a_expert", T1, { type: "generation", model: "mock-gpt", input: [] });
    await end("g3", "a_expert", T1, { type: "generation", model: "mock-gpt", input: [], output: completion({ role: "assistant", content: null, tool_calls: [call("call_r", "ask_researcher", '{"input":"best sight"}')] }, 80, 14, "req_3") });
    await start("f_research", "a_expert", T1, { type: "function", name: "ask_researcher", input: '{"input":"best sight"}' });
    // agent-as-tool: the nested runner opens its own task + agent spans under the function span
    await start("task_r", "f_research", T1, { type: "task" });
    await start("a_research", "task_r", T1, { type: "agent", name: "researcher" });
    await start("g4", "a_research", T1, { type: "generation", model: "mock-gpt", input: [{ role: "user", content: "best sight" }] });
    await end("g4", "a_research", T1, { type: "generation", model: "mock-gpt", input: [{ role: "user", content: "best sight" }], output: completion({ role: "assistant", content: "Galata Tower" }, 20, 5, "req_4") });
    await end("a_research", "task_r", T1, { type: "agent", name: "researcher" });
    await end("task_r", "f_research", T1, { type: "task" });
    await end("f_research", "a_expert", T1, { type: "function", name: "ask_researcher", input: '{"input":"best sight"}', output: "Galata Tower" });
    await start("g5", "a_expert", T1, { type: "generation", model: "mock-gpt", input: [] });
    await end("g5", "a_expert", T1, { type: "generation", model: "mock-gpt", input: [], output: completion({ role: "assistant", content: "Sunny; see Galata Tower." }, 100, 8, "req_5") });
    await end("a_expert", "task", T1, { type: "agent", name: "travel_expert" });
    await end("task", null, T1, { type: "task" });
    await p.onTraceEnd({ traceId: T1, groupId: "conv-1" });

    // ---- turn 2: same conversation
    const T2 = "trace_2";
    await p.onTraceStart({ traceId: T2, name: "Agent workflow", groupId: "conv-1" });
    await start("task2", null, T2, { type: "task" });
    await start("a2", "task2", T2, { type: "agent", name: "triage" });
    const g6In = [{ role: "user", content: "Thanks!" }];
    await start("g6", "a2", T2, { type: "generation", model: "mock-gpt", input: g6In });
    await end("g6", "a2", T2, { type: "generation", model: "mock-gpt", input: g6In, output: completion({ role: "assistant", content: "Enjoy!" }, 30, 3, "req_6") });
    await end("a2", "task2", T2, { type: "agent", name: "triage" });
    await end("task2", null, T2, { type: "task" });
    await p.onTraceEnd({ traceId: T2, groupId: "conv-1" });

    await tracer.shutdown();
    return { cfg, batch: readDir(cfg.fileDir) };
  } finally {
    clock.restore();
  }
}

const EXPECTED = `turn 1 openai-agents conv-1
  agent Turn #1
    generation LLM (mock-gpt) 40/10
    tool transfer_to_travel_expert
      subagent travel_expert
        generation LLM Subagent (mock-gpt) 60/12
        tool get_weather
        generation LLM Subagent (mock-gpt) 80/14
        tool ask_researcher
          subagent researcher
            generation LLM Subagent (mock-gpt) 20/5
        generation LLM Subagent (mock-gpt) 100/8
turn 2 openai-agents conv-1
  agent Turn #2
    generation LLM (mock-gpt) 30/3`;

describe("openai-agents adapter", () => {
  it("folds a run with a handoff and an agent-as-tool into one turn tree", async () => {
    const { cfg, batch } = await runAgents("stop");
    assert.deepEqual(readdirSync(cfg.fileDir), ["openai-agents-conv-1.atf"]);
    assert.equal(tree(batch), EXPECTED);

    const byName = (n: string) => batch.spans.find((s) => s.name === n)!;
    const handoff = byName("transfer_to_travel_expert");
    const research = byName("ask_researcher");
    assert.equal(byName("travel_expert").parentId, handoff.spanId);
    assert.equal(byName("researcher").parentId, research.spanId);
    assert.match(io(batch, byName("get_weather"), "in").join(""), /Istanbul/);
    assert.match(io(batch, byName("get_weather"), "out").join(""), /sunny/);

    const t1 = batch.traces.find((t) => t.turn === 1)!;
    const root = batch.spans.find((s) => s.traceId === t1.traceId && s.parentId === null)!;
    assert.match(io(batch, root, "in").join(""), /Plan an afternoon in Istanbul/);
    assert.match(io(batch, root, "out").join(""), /Galata Tower/);
    assert.equal(batch.spans.filter((s) => s.endTs === null).length, 0);
  });

  it("stream and stop delivery converge on the same final state", async () => {
    const stream = await runAgents("stream");
    const stop = await runAgents("stop");
    assert.equal(tree(stream.batch), EXPECTED);
    assert.equal(finalState(stream.batch), finalState(stop.batch));
  });

  it("registers on the global provider once and survives setProcessors", () => {
    const registered: unknown[] = [];
    let list: unknown[] = [];
    const provider = {
      registerProcessor(p: unknown): void {
        registered.push(p);
        list.push(p);
      },
      setProcessors(ps: unknown[]): void {
        list = ps;
      },
    };
    const core = { getGlobalTraceProvider: () => provider };
    const p = new OpenAIAgentsProcessor(newTracer("openai-agents", "stop").tracer);
    assert.equal(installOpenAIAgents(core, p), true);
    assert.equal(installOpenAIAgents(core, p), true);
    assert.equal(registered.length, 1);
    const exporter = {};
    provider.setProcessors([exporter]);
    assert.deepEqual(list, [exporter, p]);
    assert.equal(installOpenAIAgents({}, p), false);
  });
});
