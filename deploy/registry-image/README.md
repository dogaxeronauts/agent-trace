# agent-trace package registry image

One Docker image carries both SDKs and the Claude Code / Cursor plugins, and serves them to the agents on the customer network:

| | npm | PyPI |
|---|---|---|
| Package | `@rotaengine/agent-trace` | `rotaengine-agent-trace` (import name `agent_trace`) |
| Endpoint | `<URL>/` (packument, `/-/tarballs/…`) | `<URL>/simple/` (PEP 503) |

- **Read-only.** The packages are built into the image at build time. There is no publish, no upload and no upstream proxy. A package name the image does not carry returns 404, so a look-alike package from a public index can never be resolved through it.
- **Token required.** npm sends `Bearer <token>`. pip sends Basic auth; any username works and the password is the token.
- **Versioning.** The image tag equals the SDK version on both ecosystems. A new SDK version means a new image.
- **Works offline (air-gapped).** The image needs no internet access at runtime.

## For us: build and hand over

```bash
npm run image            # docker build → rotaengine/agent-trace-registry:<version>
npm run image -- --save  # also dist-image/agent-trace-registry-<version>.tar.gz for offline delivery
```

The build runs the whole test suite, `npm pack`s the npm package and builds the Python wheel and sdist. It fails if the auto-activation `agent_trace.pth` is missing from the wheel, or if the versions in `package.json` and `pyproject.toml` differ.

Hand the customer the `.tar.gz`, this README and `docker-compose.yml`.

## For the customer: install

```bash
# 1. Load the image (or pull it from your internal registry)
docker load -i agent-trace-registry-0.1.2.tar.gz

# 2. Create read tokens: one per line, at least 24 characters, e.g. one per team
openssl rand -hex 32 > registry_tokens
chown 1000:1000 registry_tokens && chmod 400 registry_tokens   # the container runs as uid 1000

# 3. Start it. REGISTRY_PUBLIC_URL is the URL the agents will use.
REGISTRY_PUBLIC_URL=https://pkgs.example.com/ docker compose up -d
curl -s http://127.0.0.1:4874/healthz
# {"ok":true,"npm":[…],"pypi":[…],"plugins":["agent-trace@0.1.2 (claude)","agent-trace@0.1.2 (cursor)"]}
```

The compose file publishes the registry on `127.0.0.1:4874` only. Put your TLS reverse proxy (nginx, Traefik, an ingress) in front of it and give that HTTPS address to agents as `REGISTRY_PUBLIC_URL`.

The URL may contain a path, e.g. `https://gw.example.com/agent-trace/`; the proxy may forward requests either with or without that prefix. Tarball URLs are always built from `REGISTRY_PUBLIC_URL`, never from the request's `Host` header.

The container runs with a read-only root filesystem, `cap_drop: ALL`, `no-new-privileges` and as a non-root user. It writes nothing to disk.

### Settings

| Env | Default | |
|---|---|---|
| `REGISTRY_PUBLIC_URL` | (required) | External base URL: http(s), with no credentials, query or fragment |
| `REGISTRY_TOKENS_FILE` | `/run/secrets/registry_tokens` | Token file: one token per line; `#` comments allowed |
| `REGISTRY_TOKEN` | | A single token; an alternative to the file |
| `REGISTRY_ALLOW_ANONYMOUS` | | Set to `1` to serve without tokens. This is an explicit opt-out and takes effect only when no token is configured |
| `REGISTRY_PORT` | `4874` | |

Without a valid token configuration, the container refuses to start and logs the reason. Tokens are never logged; only their SHA-256 digests are kept in memory.

## Agents: point them at the image

### With `rota trace connect` (recommended)

Add the registry to `rotaengine.env`, next to the agent or in `~/.rotaengine/`:

```dotenv
ROTAENGINE_NPM_REGISTRY=https://pkgs.example.com/
ROTAENGINE_NPM_TOKEN=<token>
ROTAENGINE_PYPI_URL=https://pkgs.example.com/simple/
ROTAENGINE_PYPI_USER=agent
ROTAENGINE_PYPI_PASSWORD=<token>
```

`rota trace connect --stream` then installs the SDK from the image:

- For npm, it uses a throw-away npmrc for the `@rotaengine` scope only.
- For pip, it uses a single `PIP_INDEX_URL`. This is enough because neither SDK has runtime dependencies.

The token is passed in the child process's environment and is never written into the project.

### By hand

npm, project `.npmrc`. The token is referenced, not pasted, and only the `@rotaengine` scope is routed to the image:

```ini
@rotaengine:registry=https://pkgs.example.com/
//pkgs.example.com/:_authToken=${AGENT_TRACE_NPM_TOKEN}
```

```bash
AGENT_TRACE_NPM_TOKEN=<token> npm i @rotaengine/agent-trace
```

pip: install the SDK from the image in its own step, with the image as the only index. Install everything else from your normal index.

```bash
PIP_INDEX_URL="https://agent:<token>@pkgs.example.com/simple/" pip install rotaengine-agent-trace
```

Do not use `--extra-index-url` to mix this registry with a public index. pip would pick the highest version found on any index, and that opens the door to dependency confusion.

pip refuses plain-HTTP indexes on any host other than localhost. Use HTTPS, or add `--trusted-host <host>` for a lab setup.

## Agent plugins (Claude Code and Cursor)

The image also serves the agent-trace plugins for Claude Code and Cursor, built from the same version:

| Path | Token | |
|---|---|---|
| `<URL>/plugins/claude/marketplace.json` | **no** | Claude Code marketplace: plugin name, version, zip URL and its sha256. Nothing else |
| `<URL>/plugins/claude/agent-trace-claude-<v>.zip` | yes | the Claude Code plugin |
| `<URL>/plugins/cursor/index.json` | yes | read by `rota setup` |
| `<URL>/plugins/cursor/agent-trace-cursor-<v>.zip` | yes | the Cursor plugin |

The marketplace document is public because `claude plugin install --marketplace <url>` cannot send a token. The plugin code itself always needs one.

Users install with one command (details in the package README):

```bash
rota setup                    # every agent on the machine
# or, Claude Code only:
claude plugin install agent-trace --marketplace https://pkgs.example.com/plugins/claude/marketplace.json --scope user
```

Requirements:

- **HTTPS.** Claude Code downloads plugin zips over https only, and never from a loopback address. `REGISTRY_PUBLIC_URL` must be the https address behind your proxy. With an `http:` URL the container logs a warning at start; Cursor installs still work.
- **`rota` on PATH** on every machine that installs the Claude Code plugin. Claude Code gets the zip's `Authorization` header by running `rota trace registry-header`. That command reads `ROTAENGINE_NPM_TOKEN` from `~/.rotaengine/rotaengine.env`, because Claude Code removes credential variables from the environment it runs the command in. Claude Code asks the user to accept this command on install. Unattended installs pass `--yes`, as `rota setup --yes` does.
- **sha256 pinning.** Claude Code checks the zip against the sha256 in the marketplace document. `rota setup` does the same for Cursor, refuses zip URLs on any other origin, and swaps the plugin folder in atomically.

`/healthz` lists the plugins as well:

```json
{"ok":true,"npm":["@rotaengine/agent-trace@0.1.2"],"pypi":["rotaengine-agent-trace==0.1.2"],"plugins":["agent-trace@0.1.2 (claude)","agent-trace@0.1.2 (cursor)"]}
```

## Upgrades and token rotation

- **New SDK version:** `docker load` the new image, change the tag in `docker-compose.yml` (or set `AGENT_TRACE_VERSION`), then run `docker compose up -d`. Agents pick up the new version on their next install.
- **Rotate a token:** add the new token as a new line in `registry_tokens`, run `docker compose restart`, move the agents over, then delete the old line and restart again. Both tokens are valid while both lines exist.

## Troubleshooting

| Symptom | Cause |
|---|---|
| `401` / pip asks for a password | Missing or wrong token. For pip, check the password part of the URL |
| `405` | Something tried to publish. This registry is read-only; new versions ship as a new image |
| `404` for another package | Expected: the image carries only the agent-trace SDKs |
| Container exits at start | Read `docker logs`: missing `REGISTRY_PUBLIC_URL`, no token, a token shorter than 24 characters, or a secret file the container cannot read (check its owner and permissions) |
