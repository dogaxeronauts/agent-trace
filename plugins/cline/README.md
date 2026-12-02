# @rotaengine/cline-trace

Traces every Cline run (prompt, model output, tool calls, token usage) as one tree.

```
cline plugin install @rotaengine/cline-trace
```

Where traces go is read from, in order: the environment, the project's `.env`
(`AGENT_TRACE_*` keys only), `./rotaengine.env`, `~/.rotaengine/rotaengine.env`.
With nothing set, runs are written locally under `~/.agent-trace`
(`npx @rotaengine/agent-trace ui` opens them). With `AGENT_TRACE_URL` and a key pair set,
runs go to RotaEngine. The package holds no secrets.

Requires Node.js 22+ on PATH. Uninstall: `cline plugin uninstall @rotaengine/cline-trace`.
