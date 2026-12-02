/**
 * Mastra: a "travel_expert" agent with a weather tool and an "ask_researcher"
 * tool that delegates to a second Mastra agent. Two turns on one memory
 * thread. No tracing code: agent-trace attaches through NODE_OPTIONS only.
 */
import { createOpenAI } from "@ai-sdk/openai";
import { Agent } from "@mastra/core/agent";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";

// The mock model speaks Chat Completions only.
const openai = createOpenAI({ apiKey: process.env.OPENAI_API_KEY ?? "demo", baseURL: process.env.OPENAI_BASE_URL ?? "http://127.0.0.1:4400/v1" });
const model = openai.chat("mock-gpt");

const getWeather = createTool({
  id: "get_weather",
  description: "Current weather for a city",
  inputSchema: z.object({ city: z.string() }),
  execute: async ({ city }) => `sunny, 21°C in ${city}`,
});

const searchGuides = createTool({
  id: "search_guides",
  description: "Search travel guides",
  inputSchema: z.object({ query: z.string() }),
  execute: async ({ query }) => `top guide for "${query}": Galata Tower at sunset`,
});

const researcher = new Agent({
  id: "researcher",
  name: "researcher",
  description: "Researches sights and travel guides",
  instructions: "Answer research questions with the guide search tool.",
  model,
  tools: { search_guides: searchGuides },
});

const askResearcher = createTool({
  id: "ask_researcher",
  description: "Delegate a research question to the researcher agent",
  inputSchema: z.object({ question: z.string() }),
  execute: async ({ question }) => (await researcher.generate(question, { maxSteps: 3 })).text,
});

const travelExpert = new Agent({
  id: "travel_expert",
  name: "travel_expert",
  instructions: "You are a travel expert. Check the weather and ask the researcher for sights.",
  model,
  tools: { get_weather: getWeather, ask_researcher: askResearcher },
});

const thread = process.env.DEMO_THREAD ?? `mastra-demo-${Date.now()}`;
const history = [];
for (const question of ["Plan an afternoon in Istanbul: what is the weather and what should I see?", "Thanks! Anything else?"]) {
  history.push({ role: "user", content: question });
  const result = await travelExpert.generate(history, { memory: { thread, resource: "demo-user" }, maxSteps: 5 });
  history.push({ role: "assistant", content: result.text });
  console.log(`> ${question}\n< ${result.text}\n`);
}
