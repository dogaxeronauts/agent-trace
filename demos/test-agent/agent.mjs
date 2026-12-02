import "@rotaengine/agent-trace/register"; // agent-trace: traces every run (config: .env AGENT_TRACE_*)
// Test agent: LangGraph ReAct agent with
//   - a local tool      (get_weather)
//   - a skill tool      (Skill → skills/<name>/SKILL.md)
//   - MCP tools         (mcp/server.mjs over stdio, names prefixed mcp__support__)
// Deliberately NOT instrumented: `agent-trace connect` adds the register import.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ChatOpenAI } from "@langchain/openai";
import { tool } from "@langchain/core/tools";
import { MultiServerMCPClient } from "@langchain/mcp-adapters";
import { createReactAgent } from "@langchain/langgraph/prebuilt";
import { MemorySaver } from "@langchain/langgraph";
import { z } from "zod";

const ROOT = dirname(fileURLToPath(import.meta.url));
const SKILLS = join(ROOT, "skills");

const WEATHER = {
  istanbul: { tempC: 14, sky: "parçalı bulutlu" },
  ankara: { tempC: 6, sky: "açık" },
  izmir: { tempC: 18, sky: "güneşli" },
};

const getWeather = tool(
  async ({ city }) => {
    // "İstanbul" / "Istanbul" / "istanbul" → "istanbul" (strip the combining dot left by İ)
    const key = city.trim().toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
    const w = WEATHER[key];
    return JSON.stringify(w ? { city, ...w } : { city, error: "no data for this city" });
  },
  {
    name: "get_weather",
    description: "Current weather for a Turkish city (Istanbul, Ankara, Izmir).",
    schema: z.object({ city: z.string().min(1).describe("City name") }),
  },
);

const skillNames = readdirSync(SKILLS, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name);
if (skillNames.length === 0) throw new Error(`no skills found in ${SKILLS}`);

const skillTool = tool(
  async ({ skill }) => readFileSync(join(SKILLS, skill, "SKILL.md"), "utf8"),
  {
    name: "Skill",
    description: `Load a skill playbook before doing the task. Available: ${skillNames.join(", ")}.`,
    schema: z.object({ skill: z.enum(skillNames) }),
  },
);

const model = new ChatOpenAI({
  model: process.env.OPENAI_MODEL ?? "mock-gpt",
  apiKey: process.env.OPENAI_API_KEY ?? "demo",
  temperature: 0,
  configuration: { baseURL: process.env.OPENAI_BASE_URL ?? "http://127.0.0.1:4400/v1" },
});

const mcp = new MultiServerMCPClient({
  mcpServers: {
    support: { transport: "stdio", command: process.execPath, args: [join(ROOT, "mcp", "server.mjs")] },
  },
  prefixToolNameWithServerName: false,
  additionalToolNamePrefix: "mcp__support",
  throwOnLoadError: true,
});

async function main() {
  const prompt =
    process.argv.slice(2).join(" ").trim() ||
    "ORD-1002 numaralı siparişim nerede? Bir de İstanbul'da hava nasıl?";
  const threadId = process.env.THREAD_ID ?? `test-${Date.now()}`;

  const agent = createReactAgent({
    llm: model,
    tools: [getWeather, skillTool, ...(await mcp.getTools())],
    checkpointSaver: new MemorySaver(),
    prompt:
      "You are a support agent. For order questions, load the ticket-triage skill first and follow it. " +
      "Use get_weather for weather questions. Answer in Turkish.",
  });

  const result = await agent.invoke(
    { messages: [{ role: "user", content: prompt }] },
    { configurable: { thread_id: threadId } },
  );
  const last = result.messages.at(-1);
  console.log(`[${threadId}] ${typeof last?.content === "string" ? last.content : JSON.stringify(last?.content)}`);
}

try {
  await main();
} catch (err) {
  console.error(`agent failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await mcp.close();
}
