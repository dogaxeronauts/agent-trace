# test-agent

A LangChain / LangGraph (Node, ESM) test agent. In one turn it uses three kinds of tool:

| Kind | Name | Source |
|---|---|---|
| Local tool | `get_weather` | `agent.mjs` |
| Skill | `Skill` → `ticket-triage` | `skills/ticket-triage/SKILL.md` |
| MCP | `mcp__support__lookup_order`, `mcp__support__create_ticket` | `mcp/server.mjs` (stdio) |

It is **not instrumented** on purpose: there is no agent-trace dependency and no import line. Use it to try `connect`.

## Setup

```powershell
npm install
npm run mock          # terminal 1: an OpenAI-compatible mock LLM, http://127.0.0.1:4400/v1
```

## Connect and run

With the test UI running (`node dist/src/cli.js ui` in `atf/`):

```powershell
irm http://127.0.0.1:4319/install.ps1 | iex           # once: installs rota (bash: curl -fsSL http://127.0.0.1:4319/install.sh | sh)
$env:ROTAENGINE_ENROLL_TOKEN = 'et-…'                  # from: node dist/src/cli.js keys enroll --name test-agent
rota trace connect --stream                            # in this folder (or --stop)
npm start                                              # or: node agent.mjs "ORD-1001 nerede?"
```

Then watch the turn at http://127.0.0.1:4319: a `Skill` span, `mcp__support__*` spans and a `get_weather` tool span.

## Environment variables

- `THREAD_ID`: sets the session id. Runs with the same id land in the same session.
- `OPENAI_BASE_URL`, `OPENAI_API_KEY`, `OPENAI_MODEL`: point the agent at a real model instead of the mock.

With no mock and no key, the agent cannot answer.
