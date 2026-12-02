# Agent Trace — Cursor plugin

Lossless tracing of Cursor agent sessions in the **ATF** format. By default nothing leaves your machine:
traces go to a portable `.atf` file. With `AGENT_TRACE_URL` and a key pair set (environment, the
project's `.env`, `./rotaengine.env` or `~/.rotaengine/rotaengine.env`), turns go to RotaEngine instead.

## What is captured

One trace per turn, shaped as a tree:

```
Turn #3 · claude-5-sonnet · 41.2s                      agent
├── LLM · in / out / cache tokens                      generation (text, thinking, tool calls)
├── skill:frontend-design                              skill
├── linear.create_issue                                mcp        (server, args, result)
├── Shell · npm test · exit 1                          shell      ERROR
├── StrReplace · src/a.ts                              file_edit  (diff hunks)
├── Task                                               tool
│   └── Subagent: explore                              subagent
└── Context compaction                                 event
```

Nothing is truncated. Large text is stored once as a content-addressed blob; secrets are masked before hashing.
Unknown hook fields are kept verbatim in span `attrs`.

## Install

Cursor has no command-line plugin install, so one command copies the plugin:

```
npx @rotaengine/agent-trace setup cursor          # add --remove to undo
```

It puts the plugin in `~/.cursor/plugins/local/agent-trace`. Then run **Developer: Reload Window** in Cursor.
`npx @rotaengine/agent-trace doctor` shows the installed version.

From a checkout of the `agent-trace` repo, the same thing:

```
npm install
npm run build:plugin
node dist/src/cli.js install cursor-plugin
```
If another tracing plugin (e.g. Langfuse) is enabled, disable it to avoid duplicate hook work.

## Configure

`~/.agent-trace/config.json` (all optional):

```json
{ "mode": "stop", "fileDir": "C:/traces" }
```

`fileDir` defaults to `~/.agent-trace/traces` (give an absolute path to override).

| key      | values                          | meaning                                                          |
|----------|---------------------------------|------------------------------------------------------------------|
| `mode`   | `stop` (default) · `stream`     | write once when the turn ends · write changed spans after every hook |

Env overrides: `AGENT_TRACE_MODE`, `AGENT_TRACE_FILE_DIR`,
`AGENT_TRACE_HOME`, `AGENT_TRACE_DISABLED=1`.

## View

```
node dist/src/cli.js tree ~/.agent-trace/traces/<file>.atf
```

## Behaviour

- **Fail-open:** the hook answers Cursor first (`allow` / `continue`) and always exits 0; tracing errors go to `~/.agent-trace/hook.log`.
- **Durable:** if the trace file cannot be written, the batch is spooled and written before the next one.
- **Self-contained:** `dist/hook.mjs` bundles all dependencies; only Node ≥ 22 is required.
