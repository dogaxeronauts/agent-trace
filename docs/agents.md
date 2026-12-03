# Coding agents: what is captured, what each needs once

Every agent below writes the same trace tree: one turn per prompt, with generations, tools and errors under it. Without settings the turn goes to a local `.atf` file under `~/.agent-trace`. With `AGENT_TRACE_URL` plus a key pair it goes to RotaEngine. All integrations are fail-open: the agent always gets its normal answer and exit code 0, and tracing errors go to `~/.agent-trace/hook.log`.

| Agent | Install | Prompt | Model output | Token usage | Tools (+ errors) | Turn closes on |
|---|---|---|---|---|---|---|
| Claude Code | marketplace plugin | ✓ | ✓ every call (transcript) | ✓ per call | ✓ incl. MCP, skills, subagents | `Stop` |
| Cursor | local plugin | ✓ | ✓ | ✓ | ✓ incl. MCP, shell, edits | `stop` |
| Codex | marketplace plugin / hooks | ✓ | final answer (`Stop`) | ✓ per call (`PostModelRequest`) | ✓ | `Stop`, or the next prompt |
| Gemini CLI | extension | ✓ | ✓ every call (`AfterModel`) | ✓ per call (`usageMetadata`) | ✓ | `AfterAgent` |
| Copilot CLI | hook file | ✓ | — | — | ✓ (`postToolUseFailure`) | `agentStop` |
| Devin (Windsurf) | hooks | ✓ | final answer, when sent | — | ✓ | `Stop` |
| OpenCode | npm plugin | ✓ | ✓ every assistant message | ✓ per message | ✓ | session idle |
| Cline | npm plugin | ✓ | ✓ every call | ✓ per call | ✓ | `afterRun` |

## Adding the RotaEngine key

```bash
rota trace login --url https://rotaengine.example.com/agenttrace --public-key pk-at-…
rota trace logout          # removes the key lines, keeps AGENT_TRACE_URL
```

`login` reads the secret from `AGENT_TRACE_SECRET_KEY` or a hidden prompt (never an argument: `--secret-key` is refused), checks the pair with `GET /v1/ping`, and only then writes `AGENT_TRACE_URL`, `AGENT_TRACE_PUBLIC_KEY` and `AGENT_TRACE_SECRET_KEY` to `~/.rotaengine/rotaengine.env` (atomic replace, owner-only on POSIX; other lines and comments are kept). `--url` and `--public-key` fall back to the environment and the file. `--config <file>` targets another file. With no terminal (inside an agent's tool call) it stops and says to run it in your own terminal: the secret must never go through an agent chat, where it would land in the transcript and the traces.

## One-time steps and known gaps

### Claude Code
- On install, Claude Code shows the hook command once and asks you to accept it. Without a terminal, use `claude plugin install … --yes`.
- The optional plugin settings (`url`, `public_key`, `secret_key`) are asked at install. Leave them empty for local traces.

### Cursor
- No command-line plugin install. `setup cursor` copies the plugin; then run **Developer: Reload Window**.

### Codex
- **Approve the hooks once** in Codex with `/hooks`. Until you do, Codex does not run them.
- **Plugin hooks work only in the Codex desktop app.** The Codex CLI runs only the hooks in `~/.codex/hooks.json`, which is what `setup codex` writes. Use that for the CLI.
- Model text is not captured per call: Codex hooks carry token usage but no response text. The final answer comes from `Stop`. Reading the rollout transcript for per-call text is not implemented.
- If a Codex build ships with hooks behind a feature flag, turn it on in `~/.codex/config.toml`. Whether current builds need this is unconfirmed.

### Gemini CLI
- `gemini extensions install` asks for consent once (`--consent` skips the question).

### Copilot CLI
- Copilot reads every file in `~/.copilot/hooks/`. Ours is `agent-trace.json`, so removing it is just a delete.
- Copilot hooks expose no model request or response, so turns carry the prompt and tools but no generations or tokens.

### Devin (Windsurf)
- Devin also runs Claude Code's hooks from `~/.claude`. Those runs carry a `prompt_id` but no `transcript_path` and are skipped (Claude Code itself also sends `prompt_id`, always with a transcript), so each Devin turn is traced once, by its own hooks.
- No model events: no generations or token usage.

### OpenCode
- One package serves both plugin APIs: `server()` for the V1 API (`"plugin"` key in `opencode.json`) and `setup()` for V2 (`"plugins"`, OpenCode ≥ 1.18.29). The package exports only its default object, because V1 loads every exported function as a plugin.
- `setup opencode` writes the V1 `"plugin"` key.
- **Unverified:** the V2 hook names and `opencode plugin add` were taken from the docs and have not been tested against a real OpenCode.
- `input_tokens` includes cache reads (OpenCode's `input` excludes them).

### Cline
- Each Cline hook has a 3 s budget. The plugin returns at once and drains its queue (at most 2.5 s) only at `afterRun`.
- **Unverified:** usage field names beyond `inputTokens` / `outputTokens` (several spellings are accepted), and the assumption that `snapshot.usage` is a running total. Per-call usage is the difference between consecutive totals; a total that goes down is not reported.

## Status indicator

| Agent | Where the "● Rota Trace aktif" badge shows |
|---|---|
| Claude Code | status line, always visible (`setup claude`; the plugin alone cannot add it) |
| Copilot CLI | status line in the footer (`setup copilot` sets `statusLine` and `footer.showCustom`) |
| Gemini CLI | one message at session start (plain text) |
| Codex | none: a session-start message is shown as a yellow warning, so none is sent |
| Devin, Cline, Cursor | none: no status surface for hooks |
| OpenCode | none yet. A TUI plugin can add a slot (`prompt.footer.status`), but it must render Solid/OpenTUI JSX and the docs name no green theme token; not built until it can be tested |

Green means the last hook of that agent succeeded; yellow means turns are waiting to be sent or the last hook failed (`~/.agent-trace/status/<agent>.json`, details in `hook.log`); grey means tracing is off. Only the target's host is shown.

## Requirements

- Node.js 22+ on `PATH` for every hook and plugin. The Python SDK alone needs only Python.
- Flowise: `agent-trace run -- npx flowise start` adds the Node options to that process only; nothing is set globally. For Docker, set the same `NODE_OPTIONS=--import @rotaengine/agent-trace/register` on the Flowise service, with the package installed in the image. Not tested end to end.
