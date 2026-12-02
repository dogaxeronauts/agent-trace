# agent-trace (Python)

Zero-code tracing of Python agents into agent-trace's own ATF format.

    pip install <atf>/packages/python
    AGENT_TRACE_MODE=stream AGENT_TRACE_ENDPOINT=http://127.0.0.1:4319 python my_agent.py

`agent_trace.pth` loads a tiny import hook only when `AGENT_TRACE_MODE` or
`AGENT_TRACE_ENDPOINT` is set (and `AGENT_TRACE_DISABLED` is not `1`). Each
framework adapter is installed right after the app imports that framework,
through the framework's own callback / event API:

| framework (agent name) | triggered by importing | hook point |
|---|---|---|
| LangChain / LangGraph (`langchain`, `langgraph`) | `langchain_core.callbacks.manager` | process-wide `BaseCallbackHandler` via `register_configure_hook` |
| OpenAI Agents SDK (`openai-agents`) | `agents` | `agents.add_trace_processor(TracingProcessor)` |
| CrewAI (`crewai`) | `crewai` | `crewai_event_bus` async handlers (kickoff, agent, LLM, tool events) |
| LlamaIndex (`llamaindex`) | `llama_index.core.instrumentation` | span + event handlers on the root dispatcher |
| Pydantic AI (`pydantic-ai`) | `pydantic_ai.agent` | an auto-injected `AbstractCapability` (`wrap_run`, `wrap_model_request`, `wrap_tool_execute`) |
| AutoGen AgentChat (`autogen`) | `autogen_agentchat` | `autogen_core` / `autogen_agentchat` event-logger filter + `run` / `run_stream` of agents and teams |
| Semantic Kernel (`semantic-kernel`) | `semantic_kernel.kernel`, `...chat_completion_client_base`, `...chat_completion_agent` | kernel filters added on `Kernel.__init__` (function + auto-function invocation), the chat-service base class (model requests) and `ChatCompletionAgent` (`get_response` / `invoke` / `invoke_stream`) |

Trace model, common to every adapter: session = the framework's thread /
session / conversation id; turn = the root run; generations carry model, usage
and output; tools are keyed by the model's tool-call id; an agent run inside a
tool (agent-as-tool, handoff, subgraph) becomes a subagent under that tool, and
an LLM call made directly inside a tool marks a subagent boundary.

Notes:

- LlamaIndex and AutoGen report token usage on streamed responses only when
  the OpenAI client is created with `stream_options={"include_usage": True}`.
- CrewAI tools are matched to the model's call ids by name + arguments; each
  agent run is a subagent of the crew turn.
- Pydantic AI: model calls made directly inside a tool (not through an agent)
  are not seen. Semantic Kernel: only `ChatCompletionAgent` is traced as an
  agent; other agents still produce turns / generations through the kernel and
  chat service.

Environment: `AGENT_TRACE_MODE` (`stream`|`stop`), `AGENT_TRACE_ENDPOINT`
(default `http://127.0.0.1:4319`), `AGENT_TRACE_TOKEN` (else
`<AGENT_TRACE_HOME or ~/.agent-trace>/collector.token`), `AGENT_TRACE_ORG`,
`AGENT_TRACE_ORG_ID`, `AGENT_TRACE_ACCOUNT`, `AGENT_TRACE_ACCOUNT_ID`,
`AGENT_TRACE_AGENT` (override the agent name), `AGENT_TRACE_SESSION`
(default session), `AGENT_TRACE_DISABLED=1`.

Snapshots are POSTed to `/v1/turns` from a background thread; if the collector
is unreachable they are spooled to `<home>/inbox/` and drained later.

Tracing never raises into the host application: every adapter callback is
guarded, failures are logged to `<home>/hook.log` (never the token), and the
host's own exceptions propagate unchanged.

## Tests

    cd packages/python
    python -m unittest discover -s tests

The suite checks the snapshot against `decodeSnapshot` (a Python mirror, and
the real one from `dist/src/sdk/wire.js` when `npm run build` has run), stream
≡ stop, robustness against misuse / failing transports / broken framework
objects, and the inbox spool fallback.
