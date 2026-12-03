# agent-trace ingest API (v1 + v2)

Every agent-trace SDK sends traces over this contract: Node, Python and the n8n node. There are two servers that implement it:

| Server | Base URL | Used for |
|---|---|---|
| Test UI (`agent-trace ui`) | `http://127.0.0.1:4319` | trying it out locally; this is the reference implementation (`src/ui/server.ts`) |
| RotaEngine API | `https://<customer-host>/agenttrace` | production |

Moving from the test UI to RotaEngine only changes the URL and the key pair; the client code stays the same.

## Base URL

`AGENT_TRACE_URL` is a **base**, and it can carry a path prefix. The endpoints sit relative to it:

```
AGENT_TRACE_URL=https://rotaengine.sirket.com/agenttrace
  → POST https://rotaengine.sirket.com/agenttrace/v1/turns
  → GET  https://rotaengine.sirket.com/agenttrace/v1/ping
```

- A trailing slash is optional.
- Query strings and fragments are rejected.
- Credentials embedded in the URL are rejected.

## Authentication

```
Authorization: Basic base64("<public key>:<secret key>")
```

| | Format | Notes |
|---|---|---|
| Public key | `pk-at-<base64url>` | not secret; identifies the key in logs and in `keys list` |
| Secret key | `sk-at-<base64url>` (24 random bytes) | shown **once**, when it is created. The server stores only `sha256(secret)` and compares it in constant time |

- A key may carry an identity: org name and id, account name and id. The server **stamps that identity on every turn**, overwriting whatever the client sent. If the key has no identity, the client's identity is removed. A client can therefore never write on behalf of another org.
- The test UI also accepts the legacy `Authorization: Bearer <collector token>`; turns sent this way keep the identity the client sent. RotaEngine does not have to support it.
- Revoking a key takes effect on the next request, which then gets `401`.

## `GET /v1/ping`

Checks the URL and the key pair. `agent-trace connect` calls it before it changes anything.

```http
200 {"ok": true, "org": "Acme", "keyName": "ops-prod", "publicKey": "pk-at-…", "v2": true}
401 {"error": "invalid or missing credentials …"}
```

Optional field: `"v2": true` means the server implements `POST /v2/batch` (below).

Optional field: `"ui": true` means the server also serves a trace viewer at the base URL. The test UI sends it, so `connect` prints an "open" link. RotaEngine leaves it out unless it serves a viewer there.

## `GET /cli.tgz` (optional, recommended)

Serves the CLI package itself, so a customer can install the `rota` command before any registry is configured:

```bash
npm i -g https://rotaengine.sirket.com/agenttrace/cli.tgz
```

```http
200  Content-Type: application/gzip, ETag: "<sha256>"     the npm package tarball
304  (when If-None-Match matches the ETag)
503 {"error": "cli package unavailable"}
404  (the server does not serve the package)
```

- **SDK install:** `connect` also installs the Node SDK from here (`npm i {URL}/cli.tgz`) when `rotaengine.env` has no `ROTAENGINE_NPM_REGISTRY`. It probes with `GET` and uses the tarball only on a `200` with a gzip content type.
- **No authentication.** The tarball holds only the published package files: no keys, no `.env`, no server data.
- **No dependencies.** The install never contacts a registry, so it also works on air-gapped machines.
- **Test UI:** packs its own installed package (`npm pack --ignore-scripts`) on the first request and caches it for the life of the process. If packing fails it returns `503`, and the next request tries again.
- **RotaEngine:** serves the released `@rotaengine/agent-trace` tarball of the version it supports.

## `POST /v1/enroll` (optional, recommended)

Trades a **one-time enroll token** for a new key pair. This is what makes the one-command install possible: the admin hands over a short-lived token instead of a key file.

```http
POST /v1/enroll
Content-Type: application/json

{"token": "et-<base64url, 32 chars>"}
```

```http
200 {"publicKey": "pk-at-…", "secretKey": "sk-at-…", "org": "Acme" | null, "keyName": "ops-agent" | null}
400 {"error": "…"}                                   body is not JSON / no token field
401 {"error": "invalid or expired enroll token"}     unknown, expired or already used (one message for all)
404 {"error": "enrollment disabled"}
413 {"error": "body too large"}                      over 4 KiB
415 {"error": "content-type must be application/json"}
429 {"error": "too many enroll attempts; wait a minute"}   10 attempts / minute / client address
```

- **No `Authorization` header:** the token is the credential. Every response carries `Cache-Control: no-store`.
- **Token:** `et-` + base64url(24 random bytes), 192 bits. Single use. Default lifetime 15 minutes; the admin may choose 1 minute to 24 hours.
- **Storage:** the server stores only `sha256(token)`, compares in constant time, and marks the token used **before** it creates the key, so a token can never mint two keys. Used and expired records are purged after 24 hours.
- **Identity:** the new key gets the name, org and account the admin set when minting the token; those are stamped on every turn as usual.
- **Logging:** neither the token nor the secret key is logged; only the new public key and name.
- **Minting (test UI):** `agent-trace keys enroll --name <n> [--org …] [--org-id …] [--account …] [--account-id …] [--ttl 15m] [--url <base>]` prints the token once together with the install and connect commands.

## `POST /v1/connect`, `POST /v1/connect/poll` (optional, recommended)

Connect requests let a machine get a key with **nothing copied**: the machine shows a short code, an admin approves it, and the key is delivered to the machine. This is what `rota setup` does when you press Enter at the key prompt.

```http
POST /v1/connect
Content-Type: application/json

{"name": "ada@laptop"}
```

```http
200 {"deviceCode": "dc-<base64url, 32 chars>", "userCode": "WDJB-MJHT", "expiresAt": "2026-…Z", "interval": 2}
404 {"error": "connect requests disabled"}
429 {"error": "too many connect requests; wait a minute"}   10 / minute / client address, or 50 requests already pending
```

The machine then polls every `interval` seconds until it gets an answer other than 202:

```http
POST /v1/connect/poll
Content-Type: application/json

{"deviceCode": "dc-…"}
```

```http
202 {"status": "pending"}
200 {"publicKey": "pk-at-…", "secretKey": "sk-at-…", "org": "Acme" | null, "keyName": "ada@laptop"}   once
403 {"status": "denied", "error": "the admin denied this request"}
401 {"error": "invalid or expired connect request"}   unknown, expired, already collected, or the server restarted
429 {"error": "polling too fast; wait a minute"}      120 / minute / client address
```

- **No `Authorization` header.** The `deviceCode` is the machine's own secret: it is never shown to the admin and the server keeps only `sha256(deviceCode)`, compared in constant time. The `userCode` is what the person reads out loud: 8 characters without look-alikes (`0/O/1/I/L`).
- **Lifetime:** 10 minutes, at most 50 pending requests. State is held **in memory only**: a restart forgets every request and no secret ever reaches the disk.
- **Exactly once:** the key pair is returned by the first poll after approval, then the request is dropped. An approved key that is never collected is revoked when the request expires.
- **`name`:** shown to the admin next to the code; letters, digits, `_ . @ - space`, at most 64 characters (anything else is replaced).
- **Logging:** only the user code, name, client address and public key. Never the device code or the secret key.
- **Clients:** a 404 on `POST /v1/connect` means the server does not support connect requests; `rota setup` then falls back to the enroll token / key pair prompt.

### Admin: `GET /api/connect/requests`, `POST /api/connect/approve`, `POST /api/connect/deny`

```http
GET /api/connect/requests
Authorization: Bearer <admin token>

200 {"requests": [{"userCode": "WDJB-MJHT", "name": "ada@laptop", "from": "10.0.0.7", "createdAt": "…", "expiresAt": "…"}]}
```

```http
POST /api/connect/approve        (or /api/connect/deny)
Authorization: Bearer <admin token>
Content-Type: application/json

{"userCode": "WDJB-MJHT"}

200 {"ok": true, "publicKey": "pk-at-…", "name": "ada@laptop"}   (deny: {"ok": true, "name": …})
401 {"error": "admin token required: …"}
404 {"error": "invalid or expired connect request"}   unknown, expired or already decided
```

- **Admin token:** `~/.agent-trace/admin-token` on the server machine (owner-only, created by `agent-trace ui`). The request address is **never** trusted on its own: behind a reverse proxy every request comes from `127.0.0.1`. Without an admin token the three endpoints answer 404.
- **In the viewer:** `agent-trace ui` prints an admin link `<base>/#admin=<token>`. The token is in the URL fragment, so it never reaches the server's or a proxy's logs; the page keeps it in `sessionStorage` for that tab, strips it from the address bar and shows **Connect requests** with Approve / Deny.
- **From a terminal:** `agent-trace keys requests`, `keys approve <code>`, `keys deny <code>` (`--url`, default `http://127.0.0.1:4319`) read the admin token file and call these endpoints.

## `GET /install.sh`, `GET /install.ps1` (optional, recommended)

The installers. They install the `rota` command and record the server URL; connecting is then `rota trace connect --stream|--stop` in the agent's folder.

```bash
curl -fsSL https://rotaengine.sirket.com/agenttrace/install.sh | sh
```

```powershell
irm https://rotaengine.sirket.com/agenttrace/install.ps1 | iex
```

```http
200  Content-Type: text/plain; charset=utf-8     the script
404  (the server does not serve install scripts)
500 {"error": "install script unavailable"}
```

- **What they do:** check Node >= 20 and npm, run `npm install -g <cli spec>`, and write `AGENT_TRACE_URL=<base>` to `~/.rotaengine/rotaengine.env`. The file is created owner-only when missing; an existing file is never overwritten, and the line is appended only when it has no `AGENT_TRACE_URL`. They take no arguments and handle no keys or tokens.
- **No authentication, no secrets.** The only server-specific content is the base URL.
- **Base URL:** the server's **configured** public URL (test UI: `agent-trace ui --public-url <base>`, else its own listen address). It is **never** taken from the request's `Host` header, so a forged header cannot point the script elsewhere. The URL must match `^https?://[A-Za-z0-9.-:[]]+(/[A-Za-z0-9._~-/%]*)?$` and is embedded as a single-quoted literal; the server refuses to start with a URL that does not.
- **Templates:** `ui/install/install.sh` (POSIX sh: Linux, macOS, Git Bash) and `ui/install/install.ps1` (Windows PowerShell 5.1 and 7). RotaEngine serves the same files with two placeholders filled in:
  - `__ROTA_URL__`: the base URL above.
  - `__ROTA_CLI__`: the CLI package spec, `<base>/cli.tgz?v=<version>`, where the version is the first 16 hex characters of the tarball's sha256 (its ETag). The version makes every release a new spec, so npm never reuses an older cached CLI. `GET /cli.tgz` ignores the query string. Use the bare `<base>/cli.tgz` only when no tarball is available.
- **Partial downloads:** each script's whole body is one function (sh) or script block (PowerShell) invoked at the end, so a truncated download runs nothing.
- **Enroll token:** `connect` reads it from `ROTAENGINE_ENROLL_TOKEN` only (never argv) and removes it from its own environment. Order of work: redeem → ping → write the project `.env` (and `.gitignore`) → install the SDK → add the import line → test turn. The key is saved before the install, so a failed install never loses it: rerun `connect` without a token and it reads `.env`.

## `POST /v1/turns`

```http
Content-Type: application/json          (one snapshot or an array)
Content-Type: application/x-ndjson      (one snapshot per line)
```

Each snapshot has this shape:

```json
{
  "agent": "ops-agent",
  "sessionId": "ops-sabah-1",
  "key": "run-7f3c…",
  "turn": {
    "startMs": 1764230400000, "endMs": 1764230412000,
    "userPrompt": "…", "attachments": [], "finalOutput": "…",
    "status": "completed", "closed": true,
    "generations": [], "subagents": [], "compactions": [], "events": [],
    "metadata": {}
  }
}
```

| Field | Rule |
|---|---|
| `agent` | `[a-z0-9][a-z0-9._-]{0,63}` |
| `sessionId` | 1–256 chars; this is the conversation / thread |
| `key` | 1–256 chars. Idempotency key of the turn: the first snapshot with a new key opens the next turn number in the session, and later snapshots with the same key **replace** that turn |
| `turn` | the ATF turn model (`src/core/model.ts`, without `agent` / `sessionId` / `turnNumber`); `startMs` is required |

### Compression

`Content-Encoding: gzip` and `Content-Encoding: zstd` are accepted; no header means identity. The 16 MiB limit applies to the **decoded** body, so a compression bomb gets `413`. Any other encoding gets `415`. The Node and Python SDKs gzip bodies of 1 KiB or more. If a server answers `400`/`415` to a gzip body, they resend it uncompressed once and remember that for the process.

### Delivery modes

- **`stop`:** the client sends one closed snapshot (`"closed": true`) when the turn ends.
- **`stream`:** the client sends growing snapshots with the same `key` while the turn runs (`"closed": false`), then a final closed one.

Both modes produce the same final tree, because the server keeps only the latest snapshot per key.

### Responses

| Status | Body | Client should |
|---|---|---|
| `200` | `{"accepted": n, "results": [{"turn": 3}, …]}` | done |
| `400` | `{"accepted": n, "results": [{"turn": 3}, {"error": "…"}]}`: at least one snapshot was rejected, and the others were still stored | drop it (do not retry) |
| `401` / `403` | `{"error": "…"}` | keep it in the outbox; log once; the key needs fixing |
| `413` | body over 16 MiB after decoding | drop it (send fewer snapshots per request) |
| `415` | wrong content type | drop it |
| `408` `425` `429` `5xx` / network error | — | retry with exponential backoff, then spool to the outbox |

## `POST /v2/batch`

v2 sends **deltas of the projected trace** instead of whole turn snapshots. The client projects the turn itself, so masking happens on the client and secrets never leave the machine. It sends only spans that changed since the last acknowledged batch and only content objects the server does not have yet. Over a long Claude Code session this is O(total content) on the wire, where v1 stream mode is O(N²).

```http
Content-Type: application/x-ndjson
Content-Encoding: zstd | gzip            (optional; identity below 1 KiB)
Authorization: Basic …                   (same keys as v1)
```

### Body

One ATF record per line, the same records as the `.atf` file format (`src/format/atf.ts`):

| Record | Shape | Meaning |
|---|---|---|
| `t` | `["t", traceId, agent, sessionId, turn, cwd\|null, userId\|null, identity\|null]` | a turn. `traceId` **must** equal `sha256("<agent>:<sessionId>:<turn>")[:32]` |
| `s` | `["s", ts, endTs\|null, traceId, spanId, parentId\|null, phase, kind, name, model\|null, level, statusMsg\|null, usage\|null, in, out, attrs]` | a span. `in`/`out` are `[[part, hash], …]` |
| `b` | `["b", hash, body]` | content blob. `hash` = sha256(body) truncated to 128 bits, hex |
| `m` | `["m", hash, length, [chunkHash, …]]` | manifest: body = concatenation of the chunk blobs (FastCDC, files ≥ 16 KiB) |
| `d` | `["d", hash, "cat-n", srcHash, from]` | derivation: body = `cat -n` rendering of `srcHash` starting at line `from` (Claude `Read` output) |

- Attribute values and JSON part bodies larger than 4 KiB (serialized) are replaced by `{"$ref": hash}` (body is the string) or `{"$ref": hash, "j": 1}` (body is canonical JSON, which may hold refs itself). A literal object that happens to have one of these reserved shapes is escaped as `{"$lit": …}`, so decoding is lossless.
- **Every object (`b`/`m`/`d`) is keyed by the hash of its full logical body.** A reader that resolves `m`/`d` gets byte-identical content to a v1 blob, so chunking and derivation never change ids or references.
- All traces in one batch belong to **one session**. Every span must belong to a trace declared in the same batch.
- Upserts are idempotent: spans by `(traceId, spanId, phase)`, objects by hash. Resending a batch is safe.

### Server checks

- The decoded body must be ≤ 16 MiB (zip-bomb guard).
- Every `b` body must hash to its id; `m`/`d` must rebuild to their id (when their inputs are available).
- Every object referenced by a span, a `$ref`, a manifest or a derivation must be either **carried in the batch or already stored**. Otherwise the server answers `409` and writes nothing.
- As in v1, the key's identity is stamped on every `t` record, overwriting what the client sent.

### Responses

| Status | Body | Client should |
|---|---|---|
| `200` | `{"ok": true, "spans": n, "objects": n}` | mark the delta as acknowledged |
| `400` | `{"error": "…"}`: malformed record, hash mismatch, wrong traceId, mixed sessions | drop it (do not retry) |
| `401` / `403` | `{"error": "…"}` | keep it in the outbox (same as v1) |
| `404` / `405` | — | server has no v2: fall back to `/v1/turns` (see below) |
| `409` | `{"error": "missing objects", "missing": ["<hash>", …]}` | resend once with those objects added, then once with the full projection |
| `413` | `{"error": "…"}` decoded body over 16 MiB | drop it |
| `415` | unsupported `Content-Encoding` or content type | step down zstd → gzip → identity and remember it |
| `408` `425` `429` `5xx` (`503` = session busy) / network error | — | retry, then spool to the outbox |

### Client behaviour

- **Acknowledged state.** The client keeps per session the span fingerprints and the object hashes the server has acknowledged (LRU, `KNOWN_BLOBS_MAX`). That state is updated **only after a 2xx**, so a lost request never loses a delta.
- **Outbox.** The outbox stores the latest *full* projection per turn, not a delta. Replay always sends a complete batch, so ordering cannot break.
- **Capability fallback.** A `404`/`405` on `/v2/batch` makes the client use `/v1/turns` (gzip) and record `v2: false` for the target. v2 is tried again after 6 hours, so a server upgrade is picked up without configuration.
- **Turn numbers.** In v2 the client chooses the turn number (it is part of `traceId`); in v1 the server assigns it from the `key`. A client therefore uses one protocol per target; mixing both for the same session can give two numberings.
- **Size limit.** A single turn whose full projection exceeds 16 MiB after compression gets a final `413`. Such a turn is far outside normal coding sessions; the v1 limit is the same.

## Client behaviour (SDKs)

- **Never blocks or crashes the agent.** Failed deliveries go to `<AGENT_TRACE_HOME>/outbox/` and are replayed in the background, in order per session. The outbox is bounded (1000 turns); past that the oldest are evicted, so a long outage or a revoked key cannot fill the disk.
- **The secret key is never logged.** Log lines name the target as `URL (pk-at-…)`.
- **Configuration:**

  ```
  AGENT_TRACE_URL         base URL (above)
  AGENT_TRACE_MODE        stream | stop
  AGENT_TRACE_PUBLIC_KEY  pk-at-…
  AGENT_TRACE_SECRET_KEY  sk-at-…
  AGENT_TRACE_AGENT       optional agent name (default: package.json / pyproject name)
  ```

  The SDKs read these from the environment first. Then they read the project's `.env`: only `AGENT_TRACE_*` keys, and never overriding a variable that is already set.

### Claude Code / Cursor hooks

The editor hooks use `POST /v2/batch` when the server advertises it, and `/v1/turns` otherwise:
- The agent is `claude-code` or `cursor`, and the session id is the editor's own session or conversation id.
- On v1 the key is `turn-<N>`, so every stream update to the same turn is an upsert. On v2 each hook sends only the spans and objects that changed since the last acknowledged batch.
- Org and account come from the key, the same as for the SDKs.
- Their HTTP budget is short (2.5 s timeout, 2 attempts), because the editor waits for the hook. Whatever does not get through is spooled to the same outbox and replayed by the next hook invocation.
