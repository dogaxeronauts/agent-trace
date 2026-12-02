# agent-trace for Codex

```
codex plugin marketplace add dogaxeronauts/agent-trace
```

then install **agent-trace** from `/plugins` and approve its hooks once in `/hooks`.
Plugin-bundled hooks run in the Codex desktop app; for the Codex CLI run
`npx @rotaengine/agent-trace setup codex`, which writes the same hooks into
`~/.codex/hooks.json`.

Where traces go is read from, in order: the hook's environment, the project's `.env`
(`AGENT_TRACE_*` keys only), `./rotaengine.env`, `~/.rotaengine/rotaengine.env`.
With nothing set, every turn is written locally under `~/.agent-trace` (open it with
`npx @rotaengine/agent-trace ui`). With `AGENT_TRACE_URL` and a key pair set, turns are
sent to RotaEngine instead. The plugin itself holds no secrets.

Requires Node.js 22+ on PATH.
