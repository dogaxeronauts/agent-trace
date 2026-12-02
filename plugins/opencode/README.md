# @rotaengine/opencode-trace

Traces every OpenCode turn (prompt, model output, tool calls, token usage) as one tree.

```
opencode plugin add @rotaengine/opencode-trace
```

or add it to your `opencode.json` yourself (`npx @rotaengine/agent-trace setup opencode` does this):

```json
{ "plugin": ["@rotaengine/opencode-trace"] }
```

Where traces go is read from, in order: the environment, the project's `.env`
(`AGENT_TRACE_*` keys only), `./rotaengine.env`, `~/.rotaengine/rotaengine.env`.
With nothing set, turns are written locally under `~/.agent-trace`
(`npx @rotaengine/agent-trace ui` opens them). With `AGENT_TRACE_URL` and a key pair set,
turns go to RotaEngine. The package holds no secrets.

Requires Node.js 22+ on PATH (the trace writer runs as a `node` child process, so it
never slows down or crashes OpenCode).
