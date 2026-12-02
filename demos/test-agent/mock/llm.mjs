#!/usr/bin/env node
/**
 * Scripted, OpenAI-compatible chat model for the framework demos (no API key,
 * no network beyond loopback). Every framework talks to it over real HTTP via
 * its normal OpenAI client, so the traced calls are the real code paths.
 *
 *   POST /v1/chat/completions   (stream and non-stream, tools / function calling)
 *   GET  /v1/models
 *
 * Script, per request: since the last user message, call each offered tool
 * once (in the order offered, arguments filled from its JSON schema); when
 * every tool has run, answer in text using the tool results.
 *
 *   node demos/mock-llm/server.mjs [--port 4400]
 */
import { createServer } from "node:http";

const port = Number(process.argv[process.argv.indexOf("--port") + 1] || 4400) || 4400;
let seq = 0;

const textOf = (content) =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((p) => (typeof p === "string" ? p : (p?.text ?? ""))).join("") : content == null ? "" : JSON.stringify(content);

function sample(name, schema) {
  const t = Array.isArray(schema?.type) ? schema.type.find((x) => x !== "null") : schema?.type;
  if (schema?.enum?.length) return schema.enum[0];
  if (t === "number" || t === "integer") return 21;
  if (t === "boolean") return true;
  if (t === "array") return [];
  if (t === "object") return argsFor(schema);
  if (/city|location|place|where/i.test(name)) return "Istanbul";
  if (/query|question|topic|task|request|input|text/i.test(name)) return "weather in Istanbul";
  return "demo";
}

function argsFor(schema) {
  const props = schema?.properties ?? {};
  const required = schema?.required ?? Object.keys(props);
  const out = {};
  for (const k of required) if (props[k]) out[k] = sample(k, props[k]);
  return out;
}

function plan(body) {
  const messages = body.messages ?? [];
  const tools = (body.tools ?? []).map((t) => t.function ?? t).filter((f) => f?.name);
  let lastUser = -1;
  messages.forEach((m, i) => {
    if (m.role === "user") lastUser = i;
  });
  const since = messages.slice(lastUser + 1);
  const called = new Set(since.flatMap((m) => (m.tool_calls ?? []).map((c) => c.function?.name)));
  const next = tools.find((t) => !called.has(t.name));
  if (next) return { toolCall: { id: `call_${++seq}`, type: "function", function: { name: next.name, arguments: JSON.stringify(argsFor(next.parameters)) } } };

  const results = since.filter((m) => m.role === "tool").map((m) => textOf(m.content).slice(0, 160));
  const question = textOf(messages[lastUser]?.content).slice(0, 120);
  const system = messages.filter((m) => m.role === "system").map((m) => textOf(m.content)).join("\n");
  let text = results.length ? `Based on ${results.join(" | ")}: the answer to "${question}" is ready.` : `Demo answer to "${question}".`;
  // ReAct-style prompts (CrewAI without native tools) expect this exact shape.
  if (/Final Answer:/.test(system) || /Final Answer:/.test(textOf(messages[lastUser]?.content))) text = `Thought: I now know the final answer\nFinal Answer: ${text}`;
  return { text };
}

function usageFor(body, out) {
  const prompt = Math.ceil(JSON.stringify(body.messages ?? []).length / 4);
  const completion = Math.ceil(JSON.stringify(out).length / 4);
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
}

function complete(body, res) {
  const p = plan(body);
  const id = `chatcmpl-${++seq}`;
  const created = Math.floor(Date.now() / 1000);
  const model = body.model ?? "mock-gpt";
  const message = p.toolCall ? { role: "assistant", content: null, tool_calls: [p.toolCall] } : { role: "assistant", content: p.text };
  const finish = p.toolCall ? "tool_calls" : "stop";
  const usage = usageFor(body, message);

  if (!body.stream) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ id, object: "chat.completion", created, model, choices: [{ index: 0, message, finish_reason: finish, logprobs: null }], usage }));
    return;
  }
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  const send = (choices, extra = {}) => res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices, ...extra })}\n\n`);
  send([{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }]);
  if (p.toolCall) {
    send([{ index: 0, delta: { tool_calls: [{ index: 0, ...p.toolCall }] }, finish_reason: null }]);
  } else {
    for (const piece of p.text.match(/.{1,24}/gs) ?? []) send([{ index: 0, delta: { content: piece }, finish_reason: null }]);
  }
  send([{ index: 0, delta: {}, finish_reason: finish }]);
  if (body.stream_options?.include_usage) send([], { usage });
  res.end("data: [DONE]\n\n");
}

createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    try {
      const path = new URL(req.url ?? "/", "http://x").pathname.replace(/\/+$/, "");
      if (req.method === "GET" && path.endsWith("/models")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ object: "list", data: [{ id: "mock-gpt", object: "model", owned_by: "demo" }] }));
      }
      if (req.method === "POST" && path === "/reset") {
        seq = 0; // deterministic ids, so stream and stop runs can be compared span for span
        res.writeHead(204);
        return res.end();
      }
      if (req.method === "POST" && path.endsWith("/chat/completions")) return complete(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"), res);
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: `mock-llm: ${req.method} ${path} not implemented` } }));
    } catch (err) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: String(err?.message ?? err) } }));
    }
  });
}).listen(port, "127.0.0.1", () => process.stdout.write(`mock-llm listening on http://127.0.0.1:${port}/v1\n`));
