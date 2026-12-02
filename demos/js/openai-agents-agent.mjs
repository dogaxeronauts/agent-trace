/**
 * OpenAI Agents SDK (JS): a "triage" agent hands off to a "travel_expert" agent,
 * which has a weather tool and a "researcher" agent exposed as a tool
 * (agent-as-tool). Two turns on one conversation (group id = DEMO_THREAD).
 * No tracing code: agent-trace attaches through NODE_OPTIONS only.
 */
import { Agent, OpenAIProvider, Runner, tool } from "@openai/agents";
import { z } from "zod";

// The mock model speaks Chat Completions only.
const modelProvider = new OpenAIProvider({ apiKey: process.env.OPENAI_API_KEY ?? "demo", baseURL: process.env.OPENAI_BASE_URL ?? "http://127.0.0.1:4400/v1", useResponses: false });
const model = "mock-gpt";

const getWeather = tool({
  name: "get_weather",
  description: "Current weather for a city",
  parameters: z.object({ city: z.string() }),
  execute: async ({ city }) => `sunny, 21°C in ${city}`,
});

const searchGuides = tool({
  name: "search_guides",
  description: "Search travel guides",
  parameters: z.object({ query: z.string() }),
  execute: async ({ query }) => `top guide for "${query}": Galata Tower at sunset`,
});

const researcher = new Agent({ name: "researcher", instructions: "Research travel questions with the guides.", model, tools: [searchGuides] });

const travelExpert = new Agent({
  name: "travel_expert",
  instructions: "Answer travel questions. Check the weather and ask the researcher.",
  model,
  tools: [getWeather, researcher.asTool({ toolName: "ask_researcher", toolDescription: "Delegate a research question to the researcher agent" })],
});

const triage = new Agent({ name: "triage", instructions: "Route travel questions to the travel expert.", model, handoffs: [travelExpert] });

const runner = new Runner({ modelProvider, groupId: process.env.DEMO_THREAD ?? `openai-agents-demo-${Date.now()}`, workflowName: "travel assistant" });
let history = [];
for (const question of ["Plan an afternoon in Istanbul: what is the weather and what should I see?", "Thanks! Anything else?"]) {
  const result = await runner.run(triage, [...history, { role: "user", content: question }]);
  history = result.history;
  console.log(`> ${question}\n< ${result.finalOutput}\n`);
}
