# Private registries for the agent-trace SDKs

The SDKs are published **only** to self-hosted registries:

| | npm | PyPI |
|---|---|---|
| Server | Verdaccio, `127.0.0.1:4873` | pypiserver, `127.0.0.1:8080` |
| Package | `@rotaengine/agent-trace` | `rotaengine-agent-trace` (import name `agent_trace`) |

> **Customer install with a single image:** if you only need to distribute the SDKs (no publish workflow), use [`deploy/registry-image`](../registry-image/README.md) instead. It is one read-only Docker image that carries both packages and needs no Verdaccio, pypiserver or release step.

A customer that already runs Nexus, Artifactory or GitLab Package Registry can skip this compose file. Upload the same two packages there; the only difference is the registry URL.

## 1. Start

```bash
cd deploy/registries
# one bcrypt line per user; the password is prompted, so it never enters shell history
docker run --rm -it httpd:2.4-alpine htpasswd -nB ci       >> auth/htpasswd
docker run --rm -it httpd:2.4-alpine htpasswd -nB customer >> auth/htpasswd
docker compose up -d
```

- Both servers bind to loopback. For customers, put a TLS reverse proxy in front (for example `https://npm.sirket.com`, `https://pypi.sirket.com`).
- `auth/htpasswd` is git-ignored.

## 2. Publish (CI or a release machine)

Get an npm token once per htpasswd user. Because sign-up is closed (`max_users: -1`), `npm login` / `npm adduser` cannot be used. Log the existing user in through the registry API instead. The password is prompted for, and the token is written to a file that only you can read; it is never printed:

```bash
read -rp "user: " U; read -rsp "password: " P; echo
U="$U" P="$P" node -e '
  fetch(`http://127.0.0.1:4873/-/user/org.couchdb.user:${process.env.U}`, {
    method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: process.env.U, password: process.env.P }),
  }).then(async (r) => { const b = await r.json(); if (!b.token) { console.error(r.status, b.error); process.exit(1); }
    require("fs").writeFileSync(`${process.env.U}.npmtoken`, b.token, { mode: 0o600 }); console.log("token written"); });'
unset P
```

Put the `ci` token in your CI secret store as `NPM_TOKEN`. Give the `customer` token to the customer; their `.npmrc` references it as `${NPM_TOKEN}`.

The Python sdist relies on `packages/python/MANIFEST.in` to include `src/agent_trace.pth`, the autoload hook. Keep it in sync if you add files outside the package.

```bash
export NPM_REGISTRY=https://npm.sirket.com/  NPM_TOKEN=…            # from the CI secret store
export PYPI_URL=https://pypi.sirket.com/     TWINE_USERNAME=ci TWINE_PASSWORD=…
npm run release                     # test → build → npm publish → python -m build → twine upload
npm run release -- --dry-run        # everything except the upload
```

The release script:
- refuses public registries and URLs with embedded credentials;
- never prints or stores the tokens.

## 3. Install (customer side)

### Recommended: one `rotaengine.env` file

Give the customer one file with everything filled in. They save it as `~/.rotaengine/rotaengine.env` and `chmod 600` it on Linux/macOS:

```dotenv
AGENT_TRACE_URL=https://rotaengine.sirket.com/agenttrace
AGENT_TRACE_PUBLIC_KEY=pk-at-…
AGENT_TRACE_SECRET_KEY=sk-at-…
ROTAENGINE_NPM_REGISTRY=https://npm.sirket.com/
ROTAENGINE_NPM_TOKEN=…
ROTAENGINE_PYPI_URL=https://pypi.sirket.com/simple/
ROTAENGINE_PYPI_USER=customer
ROTAENGINE_PYPI_PASSWORD=…
```

`agent-trace keys create … --apply ~/.rotaengine/rotaengine.env` writes the three `AGENT_TRACE_*` lines for you. Then the customer runs:

```bash
npm i -g https://rotaengine.sirket.com/agenttrace/cli.tgz
cd my-agent && rota trace connect --stream
```

How `connect` uses the registry settings:
- **npm and pnpm:** it writes a temporary npmrc, mode 0600, removed afterwards. The file holds only a `${ROTAENGINE_NPM_TOKEN}` reference, never the token itself.
- **pip:** it sets `PIP_INDEX_URL`.
- **Exposure:** the settings reach only the package manager process and are never written into the project.
- **Not supported:** registry URLs with embedded credentials or query strings.

### Alternative: the customer's own package manager config

**npm** – project `.npmrc`. Keep the token in the environment, not in the file:

```ini
@rotaengine:registry=https://npm.sirket.com/
//npm.sirket.com/:_authToken=${NPM_TOKEN}
```

```bash
npm i @rotaengine/agent-trace
```

**pip** – `pip.conf` / `pip.ini`, or just the environment:

```bash
export PIP_INDEX_URL=https://customer:${PYPI_PASSWORD}@pypi.sirket.com/simple/
pip install rotaengine-agent-trace
```

- Use a **single** index, not `--extra-index-url`.
- pypiserver falls back to pypi.org for everything else. Our name always resolves here first, so a look-alike public package can never be picked up (dependency confusion).
