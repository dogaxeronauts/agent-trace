# @rotaengine/agent-trace

Lossless traces for AI agents. Every LLM call, tool, MCP call, skill and subagent ends up as one tree per turn.

**Where traces go:** by default, local `.atf` files under `~/.agent-trace`, with no setup and no key (`npx agent-trace ui` shows them at http://127.0.0.1:4319). Set `AGENT_TRACE_URL`, `AGENT_TRACE_PUBLIC_KEY` and `AGENT_TRACE_SECRET_KEY` in the environment or in `rotaengine.env`, and the same installs send to **RotaEngine** instead. Nothing is reinstalled.

## Install: one command

Needs Node.js 22+. The installer installs `rota` from this repo (prebuilt, no build step), then runs `rota setup`:

```sh
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/dogaxeronauts/agent-trace/main/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/dogaxeronauts/agent-trace/main/install.ps1 | iex
```

or by hand: `npm i -g https://github.com/dogaxeronauts/agent-trace/archive/refs/heads/main.tar.gz` then `rota setup`.

`rota setup` asks one question, in your own terminal, once: **where should traces go?**

- **Just you, on this machine:** press **Enter**. No key, no server. See your traces with `rota trace ui` → http://127.0.0.1:4319.
- **A team server:** paste its URL (ask whoever runs it). At the next prompt press **Enter** again: setup shows a code like `WDJB-MJHT` and waits. Tell the code to the admin; they press **Approve** in the trace viewer (or run `rota trace keys approve WDJB-MJHT`) and the key lands on your machine by itself. Nobody copies a token or a secret.

The key is checked against the server and saved owner-only to `~/.rotaengine/rotaengine.env`; then every coding agent found is connected (Claude Code and Copilot also get a green `● Rota Trace aktif` status line). Later runs reuse the saved key. Tokens and secrets are never arguments and never printed: never paste them into an agent chat. Without a terminal (CI, `--yes`) nothing is asked; set `AGENT_TRACE_URL` + `ROTAENGINE_ENROLL_TOKEN`, or the key pair, in the environment instead.

Afterwards: restart the agent, send a prompt, and the traces arrive. `rota doctor` checks everything; `rota trace login` changes the key; `rota setup --remove` and `rota trace logout` undo it.

**Updating:** `rota update` brings every agent you set up to the newest plugin (for Claude Code: refreshes the `rotaengine` marketplace, then `claude plugin update`). Restart open agent sessions afterwards. To update `rota` itself first, run the installer above again.

### Where do the keys come from?

From the trace server, which is `rota trace ui` from this same package: it stores the traces, shows them in a web viewer and issues the keys (`~/.agent-trace/keys.json` on that machine, secrets stored only as a sha256 hash). You normally never handle a key yourself:

**1. Just me (start here).** Press **Enter** at the URL question. Traces stay on this machine; nothing to issue.

**2. Server and agent on the same machine.** Run `rota trace ui`, then `rota setup` with `http://127.0.0.1:4319` as the URL. Setup creates the key from this machine's key store itself: no token, no second question.

**3. A team sending to one server.** Run `rota trace ui --public-url https://trace.example.com` on a shared machine. It prints an **admin link** (`…/#admin=…`): open it in your browser and keep it private, it is what lets you approve. Each person runs the one-line install, pastes the URL, presses Enter and reads you their code; you press **Approve** next to it under **Connect requests** in the viewer. A code is valid for 10 minutes. The server listens on `127.0.0.1` only, so other machines need an HTTPS reverse proxy (Caddy, nginx) or a tunnel in front of it; `--public-url` is the address they use.

Admins on a headless server approve from the terminal instead (the CLI reads the admin token from `~/.agent-trace/admin-token`):

```sh
rota trace keys requests                     # pending connect requests: code, name, address
rota trace keys approve WDJB-MJHT            # create the key; that machine collects it
rota trace keys deny WDJB-MJHT
```

Other ways to hand out access, for scripts and CI or servers that cannot take approval requests:

```sh
rota trace keys enroll --name alice-laptop   # one-time enroll token (et-…), valid 15 min (--ttl 1m…24h); paste it at the key prompt
rota trace keys create --name alice-laptop   # a lasting key pair (pk-at-… + sk-at-…), secret shown once; type "key" at the prompt
rota trace keys list                         # the keys issued so far
rota trace keys revoke pk-at-…               # cut a key off
```

Hand tokens over in a private channel, never in an agent chat or a commit. A token is single-use and expires; issue a new one if it is lost.

The package is not published to npm: wherever this README says `npx @rotaengine/agent-trace <command>`, run `rota trace <command>` (or `npx https://github.com/dogaxeronauts/agent-trace/archive/refs/heads/main.tar.gz <command>`). A RotaEngine trace server also serves the same flow as a page at `<server>/setup` (static copy: `site/index.html`).

## Per-agent install (what `rota setup` does for you)

All packages are public. Each agent installs the way its other plugins do.

| Agent / framework | Install |
|---|---|
| Claude Code | `claude plugin marketplace add dogaxeronauts/agent-trace` then `claude plugin install agent-trace@rotaengine` |
| Codex CLI / desktop | `codex plugin marketplace add dogaxeronauts/agent-trace`, then install **agent-trace** from `/plugins` (or `npx @rotaengine/agent-trace setup codex`). Approve the hooks once in `/hooks` |
| Gemini CLI | `gemini extensions install https://github.com/dogaxeronauts/agent-trace` |
| Cursor | `npx @rotaengine/agent-trace setup cursor`, then **Developer: Reload Window** |
| GitHub Copilot CLI | `npx @rotaengine/agent-trace setup copilot` |
| Devin (Windsurf) | `npx @rotaengine/agent-trace setup devin` |
| OpenCode | `opencode plugin add @rotaengine/opencode-trace` (or `npx @rotaengine/agent-trace setup opencode`) |
| Cline | `cline plugin install @rotaengine/cline-trace` |
| **Every agent on this machine** | `npx @rotaengine/agent-trace setup` (`--only a,b`, `--skip a,b`, `--remove`; `npx @rotaengine/agent-trace doctor` checks them) |
| Node: LangChain / LangGraph, OpenAI Agents, Vercel AI SDK, Mastra | in the project: `npx @rotaengine/agent-trace connect` (installs the package and adds one import line; `--no-code` to start with `npx agent-trace run -- <cmd>` instead) |
| Python: LangChain / LangGraph, OpenAI Agents, CrewAI, LlamaIndex, Pydantic AI, AutoGen, Semantic Kernel | `pip install rotaengine-agent-trace` in the agent's environment. No code change: it autoloads (`AGENT_TRACE_DISABLED=1` turns it off) |
| Flowise | `npm i -g @rotaengine/agent-trace` then `agent-trace run -- npx flowise start` (Node options for that process only) |
| n8n | the community node `n8n-nodes-agent-trace` |

What each agent captures, and what each one needs from you once, is in [docs/agents.md](docs/agents.md).

## Send to RotaEngine

The commands below install `rota` from your RotaEngine server and connect a project with a key pair. You don't need them for local traces.

**1. Install `rota` once** (from your RotaEngine server; it also remembers the server URL in `~/.rotaengine/rotaengine.env`):

```bash
curl -fsSL https://rotaengine.sirket.com/agenttrace/install.sh | sh
```

```powershell
irm https://rotaengine.sirket.com/agenttrace/install.ps1 | iex
```

**2. Go to the agent's folder and connect:**

```bash
cd my-agent
rota trace connect --stream      # or --stop
```

Everything else comes from the environment or `~/.rotaengine/rotaengine.env`:

```dotenv
AGENT_TRACE_URL=https://rotaengine.sirket.com/agenttrace   # written by the installer
AGENT_TRACE_PUBLIC_KEY=pk-at-…                             # a key pair from your admin
AGENT_TRACE_SECRET_KEY=sk-at-…
# AGENT_TRACE_AGENT=ops-agent                              # optional: default is the project name
```

On Linux/macOS, `chmod 600` a `rotaengine.env` that holds keys. Python agents need Node only for the `rota` command; the SDK installs into the agent's venv.

Where the settings come from:
- **File lookup:** `--config <file>`, then `./rotaengine.env`, then `~/.rotaengine/rotaengine.env`. The first file found is used.
- **Precedence for each setting:** command-line flag, then an already set environment variable, then the file, then the default (`stream`).
- **No URL anywhere:** `connect` runs in local mode. It installs the package and adds the import line, asks for no key and writes no `.env`.
- **Installs come from public npm / PyPI** through your own `.npmrc` / `pip.conf`. Behind an internal mirror, see [Private mirrors](#private-mirrors-optional).

`rota trace <command>` is the same as `agent-trace <command>`: `rota trace ui`, `rota trace run -- …`, and so on.

`connect` performs these steps:

1. **Detects the project:** Node (npm / pnpm / yarn / bun) or Python (`.venv`), plus the frameworks it uses.
2. **Checks the URL and key** with `GET /v1/ping`. If this fails, **nothing is changed**.
3. **Installs the SDK.** Node: `npm install @rotaengine/agent-trace` (or `pnpm` / `yarn` / `bun add`). If your server serves its own `{URL}/cli.tgz`, that is used instead. Python: `pip install rotaengine-agent-trace` into the venv.
4. **Node only:** shows a diff that adds one line at the top of the entry file and asks before writing it:
   ```js
   import "@rotaengine/agent-trace/register";
   ```
   Python needs no code change; the package autoloads.
5. **Writes `.env`:** `AGENT_TRACE_URL`, `AGENT_TRACE_MODE`, `AGENT_TRACE_PUBLIC_KEY`, `AGENT_TRACE_SECRET_KEY`, plus `AGENT_TRACE_AGENT` (the project name, so every turn carries the same agent name). The file is written owner-only, a backup is taken, and `.env` is added to `.gitignore`.
6. **Sends a test turn** (`connect-check-…`), so you can see it arrive.

Then start the agent as usual (`node agent.mjs`, `npm start`, `python main.py`). Every run is traced.

| Option | Effect |
|---|---|
| `--stream` / `--stop` | delivery mode: send without blocking (default), or block each turn until it is stored. Shorthand for `--mode stream` / `--mode stop` |
| `--config <file>` | read the settings from this file instead of looking up `rotaengine.env` |
| `--url <url>` / `--public-key <pk>` | override the file (or use them without a file, see below) |
| `--yes` | apply the code change without asking (CI, scripts) |
| `--no-code` | leave the code alone; start the agent with `npx agent-trace run -- <cmd>` |
| `--no-install` | the SDK is already in your image / lockfile |
| `--entry <file>` | entry file, when it cannot be detected |
| `--python <exe>` | interpreter, when there is no `.venv` / `venv` |
| `--agent <name>` | agent name (default: `package.json` / project folder name) |
| `--print [--shell bash\|powershell\|cmd\|dotenv]` | only check the key and print the env block, with the secret masked; changes nothing. Use it for Docker / Kubernetes |
| `--apply <file>` | write the env block to another file (e.g. `deploy/agent.env`) |

The secret key is **never** accepted as a command-line argument, because it would end up in shell history. Put it in `rotaengine.env`, set `AGENT_TRACE_SECRET_KEY`, or type it at the hidden prompt.

### Without a file

All settings can also be passed as flags:

```bash
export AGENT_TRACE_SECRET_KEY=sk-at-…     # or leave it unset and enter it at the hidden prompt
npx @rotaengine/agent-trace connect \
  --url https://rotaengine.sirket.com/agenttrace \
  --public-key pk-at-… \
  --mode stream
```

```powershell
$env:AGENT_TRACE_SECRET_KEY = 'sk-at-…'
npx @rotaengine/agent-trace connect --url https://rotaengine.sirket.com/agenttrace --public-key pk-at-… --mode stream
```

### Containers and CI

Install the package in the image (`npm i @rotaengine/agent-trace` / `pip install rotaengine-agent-trace`), keep the import line, and set the env from your secret store:

```yaml
env:
  - { name: AGENT_TRACE_URL,        value: "https://rotaengine.sirket.com/agenttrace" }
  - { name: AGENT_TRACE_MODE,       value: "stream" }
  - { name: AGENT_TRACE_PUBLIC_KEY, value: "pk-at-…" }
  - { name: AGENT_TRACE_SECRET_KEY, valueFrom: { secretKeyRef: { name: agent-trace, key: secret } } }
```

## Try it locally first (test UI)

The test UI implements the same ingest API as RotaEngine (see [docs/ingest-api.md](docs/ingest-api.md)). Moving to production later only means changing the URL and the key.

```bash
npx agent-trace ui                                        # http://127.0.0.1:4319 (loopback only)
npx agent-trace keys create --name local --org "Acme"     # prints the key pair once
npx agent-trace connect --url http://127.0.0.1:4319 --public-key pk-at-…
```

Key management commands:
- `agent-trace keys list`
- `agent-trace keys revoke <pk-at-…>`: the next request made with that key gets `401`.
- `agent-trace keys requests` / `keys approve <code>` / `keys deny <code>`: connect requests from `rota setup` (see above).

## Coding agents

### `setup`: every agent at once

```bash
npx @rotaengine/agent-trace setup               # detect → install → table of agent, state, manual step
npx @rotaengine/agent-trace setup codex gemini  # only these (also --only a,b / --skip a,b)
npx @rotaengine/agent-trace doctor              # trace target (local / remote) and every agent; prints no secret
npx @rotaengine/agent-trace setup --remove      # undo; only our entries are removed, a backup is kept
```

| Agent | What `setup` does |
|---|---|
| `claude` | `claude plugin marketplace add dogaxeronauts/agent-trace` + `claude plugin install agent-trace@rotaengine --scope user`, plus the status line |
| `cursor` | copies the plugin to `~/.cursor/plugins/local/agent-trace` |
| `codex` | adds hooks to `~/.codex/hooks.json` |
| `gemini` | `gemini extensions install` of the bundled extension |
| `copilot` | writes `~/.copilot/hooks/agent-trace.json`, plus the status line |
| `devin` | adds hooks to Devin's `config.json` |
| `opencode` | adds `@rotaengine/opencode-trace` to `opencode.json` |
| `cline` | `cline plugin install @rotaengine/cline-trace` |
| `sdk` | `connect` for the Node / Python project in the current folder |

`--yes` answers every question (CI, scripts). If hooks from an earlier `agent-trace install claude|cursor` are still present, every turn would be traced twice; `setup` offers to remove them (a backup is kept) and `doctor` warns about them.

### Status indicator: "● Rota Trace aktif"

`setup claude` and `setup copilot` also add a status line that always shows whether tracing works:

| Badge | Meaning |
|---|---|
| green `● Rota Trace aktif · yerel` | tracing on, last hook succeeded, traces written locally |
| green `● Rota Trace aktif · trace.example.com` | same, sent to that host (only the host is shown, never a key) |
| yellow `● Rota Trace · 3 bekliyor` | remote turns waiting in `~/.agent-trace/outbox/` |
| yellow `● Rota Trace hata · hook.log` | this agent's last hook failed; see `~/.agent-trace/hook.log` |
| grey `○ Rota Trace kapalı` | `AGENT_TRACE_DISABLED=1` or `enabled: false` |

- **Claude Code / Copilot CLI:** `statusLine` in `~/.claude/settings.json` / `~/.copilot/settings.json` (Copilot also gets `footer.showCustom: true`). A status line you already had is kept and shown before the badge; `setup --remove` restores it. Skip the badge with `--no-statusline`.
- `claude plugin install` alone cannot add a status line (plugins have no access to it). Run `npx @rotaengine/agent-trace setup claude` for the badge.
- **Gemini CLI:** a one-time `● Rota Trace aktif · …` message when the session starts.
- **Codex, Devin, Cursor, Cline, OpenCode:** no badge (no surface for one; see [docs/agents.md](docs/agents.md)).
- The badge reads local files only: no network call, about the cost of starting Node.

### Claude Code: optional RotaEngine settings

On install, Claude Code asks for the plugin's optional **url**, **public_key** and **secret_key** (stored as a secret). Leave them empty for local traces. A variable already set in the environment wins over them; they win over the project `.env` and `rotaengine.env`.

```bash
claude plugin update agent-trace@rotaengine
claude plugin uninstall agent-trace@rotaengine
```

### Manual hooks (no plugin system)

```bash
agent-trace install claude               # hooks in ~/.claude/settings.json
agent-trace install cursor-plugin        # copies the bundled plugin to ~/.cursor/plugins/local/agent-trace
agent-trace uninstall claude|cursor|cursor-plugin
```

### Where the traces go

Every agent hook and plugin uses the same target as the SDKs. Once `AGENT_TRACE_URL` and the key pair are set, each turn is POSTed to `{url}/v1/turns` under the agent's name (`claude-code`, `cursor`, `codex`, `gemini`, `copilot`, `devin`, `opencode`, `cline`), keyed `turn-N`. In `stream` mode the turn is updated while it runs; in `stop` mode it is sent once at the end. No local `.atf` file is written in that case.

Each variable is looked up in this order (the first value found wins):
1. the hook's environment
2. the project's `.env` (only `AGENT_TRACE_*` keys)
3. `./rotaengine.env`
4. `~/.rotaengine/rotaengine.env`

The hooks are built not to slow the editor down. Each request times out after 2.5 s and is attempted at most twice. Turns the server does not accept in time go to `~/.agent-trace/outbox/`, and the next hook replays them before it sends anything new. Remote session state lives under `~/.agent-trace/remote/`, apart from the local collector's. If only a URL is set without its keys, the hook logs `remote off (…)` to `~/.agent-trace/hook.log` and falls back to local files. With nothing configured, traces are written locally exactly as before.

## Configuration

| Variable | Meaning |
|---|---|
| `AGENT_TRACE_URL` | ingest base URL; it may carry a path prefix (`…/agenttrace`) |
| `AGENT_TRACE_MODE` | `stream` (live, turn grows while it runs) or `stop` (one snapshot at the end) |
| `AGENT_TRACE_PUBLIC_KEY` / `AGENT_TRACE_SECRET_KEY` | key pair (Basic auth) |
| `AGENT_TRACE_AGENT` | agent name override |
| `AGENT_TRACE_DISABLED=1` | turn tracing off without touching code |

Values are read from the environment first, then from the project's `.env`. Only `AGENT_TRACE_*` keys are read from `.env`, and they never override a variable that is already set.

Without `AGENT_TRACE_URL`, traces are written locally (`~/.agent-trace`).

## Reliability and security

- **The agent is never blocked and never crashes because of tracing.** Failed deliveries are retried. Turns that still fail are kept in `~/.agent-trace/outbox/` and replayed when the server is reachable again. Turns sent with a rejected key (`401`/`403`) are kept too, and delivered once the key is fixed. The outbox holds at most 1000 turns; the oldest are evicted first.
- **The secret key is never logged or printed.** Logs show `URL (pk-at-…)`. The server stores only its sha256.
- **Org and account come from the key, not from the client.** A key cannot write traces on behalf of another org.
- **Public packages under one scope:** `@rotaengine/*` on npm and `rotaengine-agent-trace` on PyPI. The packages hold no keys or URLs; every target comes from your environment or `rotaengine.env`.
- **No agent waits on tracing.** Every hook and plugin is fail-open and always exits 0. The OpenCode and Cline plugins hand events to the hook in the background.

## Disconnect

1. Remove the `import "@rotaengine/agent-trace/register";` line, or set `AGENT_TRACE_DISABLED=1`.
2. Delete the `AGENT_TRACE_*` lines from `.env`.
3. Revoke the key.

## Private mirrors (optional)

Behind a firewall that allows no public npm / PyPI, mirror the packages and point the installs at the mirror:
- **Your own config:** `.npmrc` (`@rotaengine:registry=…`) and `pip.conf`.
- **For `connect` only:** `ROTAENGINE_NPM_REGISTRY` / `ROTAENGINE_NPM_TOKEN` / `ROTAENGINE_PYPI_URL` / `_USER` / `_PASSWORD` in `rotaengine.env`. These are passed to the package manager's process only and never written into the project.

yarn and bun always use their own registry configuration. See [deploy/registries/README.md](deploy/registries/README.md).

## More

- [docs/agents.md](docs/agents.md): per agent, what is captured, known gaps, one-time approvals
- [docs/ingest-api.md](docs/ingest-api.md): the HTTP contract (for RotaEngine API implementers)
- [deploy/registries/README.md](deploy/registries/README.md): private npm / PyPI mirrors
- [deploy/registry-image/README.md](deploy/registry-image/README.md): one Docker image that carries both SDKs, for air-gapped customer installs (`npm run image`)
- `agent-trace --help`: every command (replay, tree, stats, n8n, Claude Code / Cursor hooks)
