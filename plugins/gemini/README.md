# agent-trace for Gemini CLI

```
gemini extensions install https://github.com/dogaxeronauts/agent-trace --consent
```

Where traces go is read from, in order: the hook's environment, the project's `.env`
(`AGENT_TRACE_*` keys only), `./rotaengine.env`, `~/.rotaengine/rotaengine.env`.
With nothing set, every turn is written locally under `~/.agent-trace` (open it with
`npx @rotaengine/agent-trace ui`). With `AGENT_TRACE_URL` and a key pair set, turns are
sent to RotaEngine instead. The plugin itself holds no secrets.

Requires Node.js 22+ on PATH.

- update:    `gemini extensions update agent-trace`
- uninstall: `gemini extensions uninstall agent-trace`
