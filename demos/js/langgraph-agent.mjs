/**
 * LangGraph JS: a ReAct "travel assistant" with a weather tool and a researcher
 * sub-agent (its own compiled graph, called as a tool). Two turns on one thread.
 * No tracing code: agent-trace attaches through NODE_OPTIONS only.
 */
import { tool } from "@langchain/core/tools";
import { MemorySaver } from "@langchain/langgraph";
import { createReactAgent } from "@langchain/langgraph/prebuilt";
import { ChatOpenAI } from "@langchain/openai";
import { z } from "zod";

const model = () =>
  new ChatOpenAI({ model: "mock-gpt", apiKey: process.env.OPENAI_API_KEY ?? "demo", configuration: { baseURL: process.env.OPENAI_BASE_URL ?? "http://127.0.0.1:4400/v1" } });

const getWeather = tool(async ({ city }) => `sunny, 21°C in ${city}`, {
  name: "get_weather",
  description: "Current weather for a city",
  schema: z.object({ city: z.string() }),
});

const searchGuides = tool(async ({ query }) => `top guide for "${query}": Galata Tower at sunset`, {
  name: "search_guides",
  description: "Search travel guides",
  schema: z.object({ query: z.string() }),
});

const researcher = createReactAgent({ llm: model(), tools: [searchGuides], name: "researcher" });

const askResearcher = tool(
  async ({ topic }) => {
    const out = await researcher.invoke({ messages: [{ role: "user", content: topic }] });
    return out.messages.at(-1).content;
  },
  { name: "ask_researcher", description: "Delegate a research question to the researcher agent", schema: z.object({ topic: z.string() }) },
);

const assistant = createReactAgent({ llm: model(), tools: [getWeather, askResearcher], checkpointSaver: new MemorySaver() });

const config = { configurable: { thread_id: process.env.DEMO_THREAD ?? `langgraph-demo-${Date.now()}` } };
for (const question of ["Plan an afternoon in Istanbul: what is the weather and what should I see?", "Thanks! Anything else?"]) {
  const out = await assistant.invoke({ messages: [{ role: "user", content: question }] }, config);
  console.log(`> ${question}\n< ${out.messages.at(-1).content}\n`);
}
