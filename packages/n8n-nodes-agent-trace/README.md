# n8n-nodes-agent-trace

An n8n community node that records n8n **AI Agent** runs in agent-trace's own format (ATF), the same format the agent-trace hooks produce. It does not use LangSmith or OpenTelemetry.

Each trace contains:

- **Session**: the Chat Trigger's `sessionId`, or the execution ID when there isn't one.
- **Turn**: one per AI Agent execution.
- **LLM generations**: model name, token usage, and prompt/response content.
- **Tool calls**: input, output and `tool_use_id`.
- **Sub-agents**: an AI Agent Tool appears as a sub-agent nested under the tool call that started it.
- **Identity**: organization and account.

Example (`agent-trace tree ~/.agent-trace/traces/n8n-13.atf`):

```
Turn #1 · 740ms · in 642 / out 270  [agent]
├── LLM · mock-gpt · 366ms · in 44 / out 44  [generation]
├── Research_Agent · 353ms  [tool]
│   └── Research Agent · 322ms  [subagent]
│       ├── LLM Subagent · mock-gpt · 8ms · in 27 / out 43  [generation]
│       ├── Guide_Search · 302ms  [tool]
│       └── LLM Subagent · mock-gpt · 4ms · in 131 / out 44  [generation]
├── LLM · mock-gpt · 4ms · in 171 / out 44  [generation]
├── Weather_Lookup · 10ms  [tool]
└── LLM · mock-gpt · 3ms · in 269 / out 95  [generation]
```

## How it works

**Agent Trace** is a pass-through sub-node. Place it between a Chat Model and the agent that uses it:

```
OpenAI Chat Model ──► Agent Trace ──► AI Agent            (top-level agent)
OpenAI Chat Model ──► Agent Trace ──► AI Agent Tool       (each sub-agent: add one there too)
```

The node returns the same model object it receives. It adds one LangChain callback handler to that model, and the turn is rebuilt from what the model sees:

| Model event | Recorded as |
| --- | --- |
| First model call of an agent node in this execution | Turn (root) start |
| A reply that contains `tool_calls` | Tool call start, with its input |
| A later prompt that contains the matching `ToolMessage` | Tool call end, with its output |
| An agent starts while a tool with its name is pending | Sub-agent nested under that tool |
| The agent's sub-node close, with no outstanding tool calls | Turn end, then the turn is shipped |

**Failures never reach the workflow.** If the collector is unreachable or the settings are invalid, the node logs a warning (without the token) and the agent runs untraced.

## Install in Docker

You can install the package in one of two ways.

**Option A: community package (npm)**

Add it under Settings → Community Nodes → Install → `n8n-nodes-agent-trace`. Or preinstall it at startup:

```yaml
services:
  n8n:
    image: docker.n8n.io/n8nio/n8n:latest
    ports: ["5678:5678"]
    environment:
      N8N_COMMUNITY_PACKAGES_ENABLED: "true"
      N8N_COMMUNITY_PACKAGES: "n8n-nodes-agent-trace"        # pinned: n8n-nodes-agent-trace@0.1.0
      N8N_COMMUNITY_PACKAGES_ALLOW_TOOL_USAGE: "true"
      # --- agent-trace (see "Environment") ---
      AGENT_TRACE_ENDPOINT: "http://host.docker.internal:4319"
      AGENT_TRACE_TOKEN: "${AGENT_TRACE_TOKEN}"
      AGENT_TRACE_MODE: "stream"
      AGENT_TRACE_ORG_ID: "org-42"
      AGENT_TRACE_ORG: "Acme"
      AGENT_TRACE_ACCOUNT_ID: "acct-7"
      AGENT_TRACE_ACCOUNT: "n8n-prod"
    extra_hosts: ["host.docker.internal:host-gateway"]
    volumes: ["n8n_data:/home/node/.n8n"]
volumes:
  n8n_data:
```

**Option B: custom extensions folder (no npm publish)**

1. Build the package:

   ```bash
   cd packages/n8n-nodes-agent-trace
   npm ci && npm run build
   ```

2. Copy it into a folder on the host:

   ```bash
   mkdir -p ./n8n-custom/n8n-nodes-agent-trace
   cp -r package.json dist ./n8n-custom/n8n-nodes-agent-trace/
   ```

3. Mount that folder:

   ```yaml
   services:
     n8n:
       # ...same as above, without the N8N_COMMUNITY_PACKAGES line
       environment:
         N8N_CUSTOM_EXTENSIONS: "/home/node/.n8n/custom"
       volumes:
         - n8n_data:/home/node/.n8n
         - ./n8n-custom:/home/node/.n8n/custom
   ```

Restart n8n after either install.

The node type name depends on how it was loaded:

- `n8n-nodes-agent-trace.agentTrace` for a community install
- `CUSTOM.agentTrace` for the custom folder

The bundles in `dist/` are self-contained. Their only runtime dependency is `n8n-workflow`, which n8n provides.

Requirements:

- n8n with the engine-based AI Agent (verified on n8n 2.22.6)
- Node.js 22.16 or later

## Environment

| Variable | Meaning | Default |
| --- | --- | --- |
| `AGENT_TRACE_ENDPOINT` | Collector base URL, e.g. `http://host.docker.internal:4319` | none: traces are written locally under `AGENT_TRACE_HOME` |
| `AGENT_TRACE_TOKEN` | Collector bearer token (at least 16 characters; required when an endpoint is set, otherwise tracing is disabled for the run with a warning). Never logged. | none |
| `AGENT_TRACE_MODE` | `stream`: re-ship the turn after every model call and tool result. `stop`: ship once, when the turn ends. | `stop` |
| `AGENT_TRACE_ORG_ID` / `AGENT_TRACE_ORG` | Organization ID and name, stored on the trace | none |
| `AGENT_TRACE_ACCOUNT_ID` / `AGENT_TRACE_ACCOUNT` | Account ID and name, stored on the trace | none |
| `AGENT_TRACE_HOME` | Local trace directory, used when no endpoint is set | `~/.agent-trace` |
| `AGENT_TRACE_N8N_IDLE_MS` | How long an unfinished turn is kept before it is dropped | `600000` |
| `AGENT_TRACE_N8N_FLUSH_MS` | Maximum wait when shipping the final batch | `6000` |

## Credential: "Agent Trace API" (optional)

The credential has these fields:

- Collector Endpoint
- Token
- Organization ID
- Organization Name
- Account ID
- Account Name

How the settings combine:

- **Per field:** a field filled in the credential takes precedence. An empty field falls back to the matching `AGENT_TRACE_*` variable.
- **No credential selected:** everything comes from the environment.
- **Different targets:** use a credential when different workflows should report to different collectors or identities.

## Node parameters

- **Delivery**: `From Environment` (default, uses `AGENT_TRACE_MODE`), `Realtime` (stream) or `End of Turn` (stop).
- **Session ID**: defaults to `{{ $json.sessionId || $execution.id }}`.
  - Behind a Chat Trigger, all turns of a conversation share one session, written to `n8n-<sessionId>.atf`.
  - Otherwise every execution is its own session.

## What is captured

- One turn per AI Agent execution, with these root attributes:
  - `workflow_id`, `workflow`, `execution_id`, `agent_node`
  - totals: generations, tool calls, token usage, tool names
- Every model call:
  - model name, token usage, latency
  - prompt and response content, stored as content-addressed blobs
- Every tool call:
  - the name and input the model asked for, with its `tool_use_id`
  - the output the agent fed back
  - duration
- Sub-agents (AI Agent Tool), each nested under its tool call, with their own model calls and tools.
- Organization and account identity on the trace record. The `tree` CLI does not display identity; the UI and decoded records do.
- Model errors, recorded as an errored generation.

## What is not captured

- **Agents without this node:** nothing is traced unless the node sits on that agent's model input. Add it to every agent and sub-agent.
- **Tool internals:** HTTP requests made by a tool, Code tool console output, and so on. A tool is recorded only as its input and output, as the model saw them.
- **Final-step tool results:** a tool whose result is never fed back to a model has no recorded output. This happens when the execution stops after the tool runs, or with the agent's "return intermediate steps" output.
- **Memory and parsers:** memory node reads and writes, vector-store retrieval internals, and output-parser retries that never reach the model.
- **Other models:** anything that is not a LangChain chat model, such as non-LangChain HTTP calls in Code nodes.
- **n8n's own execution data:** node timings for non-AI nodes, and binary data.

## Limitations

- **Tool timing is approximate.** A tool span starts when the model reply asks for the tool and ends at the next model call that includes its result. Its duration therefore includes the agent's own overhead.
- **Sub-agent matching uses the tool name.** A sub-agent is attached to the pending tool with the same name. If no name matches, it is attached to the only pending tool. If neither applies, it becomes a sibling of the turn.
- **Generation labels.** Sub-agent generations are labelled `LLM Subagent` in the tree.
- **In-process state.** Turn state lives in the n8n process that runs the agent. In queue mode, each worker traces the executions it runs, so the session file collects turns from all workers through the collector.
- **Abandoned turns.** A turn whose agent never closes (process crash) is dropped after `AGENT_TRACE_N8N_IDLE_MS`.

## Development

```bash
npm ci
npm run build      # tsc type-check + esbuild bundles into dist/
npm test           # router / attach unit tests (node --test)
```
