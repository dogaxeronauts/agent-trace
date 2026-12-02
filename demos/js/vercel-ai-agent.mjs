/**
 * Vercel AI SDK: a multi-step generateText "travel assistant" with a weather
 * tool and a guide-search tool. Two turns on one conversation (the message
 * history is carried over). No tracing code: agent-trace attaches through
 * NODE_OPTIONS only.
 */
import { createOpenAI } from "@ai-sdk/openai";
import { generateText, isStepCount, tool } from "ai";
import { z } from "zod";

// The mock model speaks Chat Completions only.
const openai = createOpenAI({ apiKey: process.env.OPENAI_API_KEY ?? "demo", baseURL: process.env.OPENAI_BASE_URL ?? "http://127.0.0.1:4400/v1" });
const model = openai.chat("mock-gpt");

const tools = {
  get_weather: tool({
    description: "Current weather for a city",
    inputSchema: z.object({ city: z.string() }),
    execute: async ({ city }) => `sunny, 21°C in ${city}`,
  }),
  search_guides: tool({
    description: "Search travel guides",
    inputSchema: z.object({ query: z.string() }),
    execute: async ({ query }) => `top guide for "${query}": Galata Tower at sunset`,
  }),
};

const conversation = process.env.DEMO_THREAD ?? `vercel-ai-demo-${Date.now()}`;
const messages = [];
for (const question of ["Plan an afternoon in Istanbul: what is the weather and what should I see?", "Thanks! Anything else?"]) {
  messages.push({ role: "user", content: question });
  const result = await generateText({
    model,
    system: "You are a travel assistant. Use the tools.",
    messages,
    tools,
    stopWhen: isStepCount(5),
    // The AI SDK's own per-call context, shared with telemetry integrations
    // (agent-trace reads the conversation id from it).
    runtimeContext: { conversationId: conversation },
    telemetry: { includeRuntimeContext: { conversationId: true } },
  });
  messages.push(...result.response.messages);
  console.log(`> ${question}\n< ${result.text}\n`);
}
