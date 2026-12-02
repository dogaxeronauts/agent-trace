# agent-trace for Claude Code

Traces every Claude Code turn (prompts, model output, thinking, tools, MCP, skills,
subagents, token usage) as one tree.

```
claude plugin marketplace add dogaxeronauts/agent-trace
claude plugin install agent-trace@rotaengine
```

Where traces go is read from, in order: the hook's environment, the project's `.env`
(`AGENT_TRACE_*` keys only), `./rotaengine.env`, `~/.rotaengine/rotaengine.env`.
With nothing set, every turn is written locally under `~/.agent-trace` (open it with
`npx @rotaengine/agent-trace ui`). With `AGENT_TRACE_URL` and a key pair set, turns are
sent to RotaEngine instead. The plugin itself holds no secrets.

Requires Node.js 22+ on PATH.

The plugin's optional settings (RotaEngine URL, public key, secret key) are asked at
install time and fill `AGENT_TRACE_URL` / `AGENT_TRACE_PUBLIC_KEY` / `AGENT_TRACE_SECRET_KEY`
when those are not already set.

- update:    `claude plugin update agent-trace@rotaengine`
- uninstall: `claude plugin uninstall agent-trace@rotaengine`
