# agent-trace — tasks (moved from AITest/tasks/todo.md on 2026-12-01)

## agent-trace: tüm framework'lere native bağlanma (plan: ticklish-weaving-bird.md)
- [x] Faz 1a: Tracer SDK, collector (`POST /v1/turns`), inbox, identity env (45 test)
- [x] Faz 2: LangChain/LangGraph JS adapter + `register.js` (NODE_OPTIONS, sync load hook)
  - LangGraph ReAct demo: session = thread_id, LLM, tool ve researcher subagent'ı ask_researcher tool'unun altında
  - stream ≡ stop: 20/20 span aynı (mock `/reset` ile)
- [x] Faz 1b: `connect <claude|cursor|node|python|n8n>` + `run -- <cmd>`
- [x] Faz 3: n8n community node
- [x] Faz 4/6: Python paketi (`.pth`) + LangChain, CrewAI, LlamaIndex, Pydantic AI, AutoGen, SK, OpenAI Agents
- [x] Faz 5: OpenAI Agents JS, Vercel AI, Mastra
- [x] Faz 7: 11 demo, iki mod; UI'yı yeniden başlat; Playwright ekran görüntüleri

### Review — framework bağlantısı (2026-11-27)
- 11 framework'ün hepsi gerçek UI'a (4319) iki modda gönderildi. Kimlik: RotaEngine Company - Doğa Sezer.
  - JS: LangGraph 20, OpenAI Agents 26, Vercel AI 12, Mastra 20 span. Stream ≡ stop.
  - n8n 2.22.6: community node ile 10 span, stream ≡ stop.
  - Python: LangGraph 20, OpenAI Agents 18, CrewAI 18, LlamaIndex 20, Pydantic AI 20, AutoGen 20, Semantic Kernel 20 span. Normalize edilmiş tree'lerde stream ≡ stop.
- Testler: `npm test` 62/62, n8n paketi 10/10, Python 26/26.
- Bilinen sınırlar:
  - n8n'de her agent'ın model girişine node eklenmeli.
  - CrewAI'de tool'lar isim+argümanla eşleniyor.
  - LlamaIndex/AutoGen streaming'de usage için `include_usage` gerekiyor.

## agent-trace CLI ergonomics: `agent-trace` on PATH, one-command connect (2026-11-27)
- [x] `npm link` in atf → global `agent-trace` (bin already declared in package.json)
- [x] `agent-trace init --org/--org-id/--account/--account-id/--mode` → merges `identity` + `mode` into `~/.agent-trace/config.json`, other keys kept
- [x] Identity resolution (Node `resolveIdentity`, Python `resolve_identity`): env field → init profile field → Claude account
- [x] `agent-trace run node agent.mjs` — `--` optional; agent name defaults to ./package.json / pyproject.toml name, else folder
- [x] Tests: connect (splitRunArgs, mergeProfile, projectAgentName), sdk (profile identity) → 66/66; python test_profile → 28/28
- [x] E2E (scratch AGENT_TRACE_HOME): init → `agent-trace run node agent.mjs` in ops-agent, Bash (stream) + PowerShell (stop) → identical 50-node trees, identity from profile

## agent-trace: one-time in-code integration (`import "agent-trace/register"`)
- [x] `src/sdk/register.ts`: guarded init → exported `activate()`; old-Node fallback → `patchInstalled(baseDir)` with ESM-correct resolution (`resolveImport`: nearest node_modules, realpath, `exports` import/node/default) so the app's own instance is patched, not `manager.cjs`; `setDefaultAgent()`
- [x] `src/sdk/auto.ts`: ESM entry; top-level await eagerly patches the app's already-linked framework copies before app code runs; agent name = app package.json name; honours `AGENT_TRACE_DISABLED`
- [x] `package.json` `exports`: `./register` → import: auto.js / require: register.js (CJS needs hooks only); `./dist/*` kept open
- [x] ops-agent: `"agent-trace": "file:../atf"` + first line `import "agent-trace/register";`; README updated (also fixed broken path)
- [x] Tests: `test/auto.test.ts` (export-condition picking, ESM resolve from nested dir, app root) — Node 69/69

### Review
Plain `node agent.mjs`, scratch AGENT_TRACE_HOME: stream 50 nodes ≡ stop 50 nodes (only trace id differs); `agent-trace run` + in-code line → 50 nodes, one install per process (no double trace); `AGENT_TRACE_DISABLED=1` → no file; identity "Demo Org - Demo User" from profile. CJS `require("agent-trace/register")` patches CallbackManager.

## Müşteri hızlı bağlama: private npm/PyPI + test UI | RotaEngine API (2026-11-27)
Plan: `~/.claude/plans/ticklish-weaving-bird.md`
- [x] Faz 1 — SDK gönderimi: `wire.ts` prefix korunur, Basic(pk:sk)/Bearer, retry (4xx'te yok); `outbox.ts` istemci replay; `resolveRemote()`; `.env`'den yalnız `AGENT_TRACE_*`; Python eşdeğeri
- [x] Faz 2 — test UI: `server/keys.ts` (sha256, timingSafeEqual), `/v1/turns` Basic + kimlik damgası, `/v1/ping`, `/api/traces`'ten `dir` çıkar; `agent-trace keys create|list|revoke`
- [x] Faz 3 — paketleme: `@rotaengine/agent-trace` (files, prepack, pg optional), `rotaengine-agent-trace`, `scripts/release.mjs`, `deploy/registries` (Verdaccio + pypiserver), ops-agent geçişi
- [x] Faz 4 — `agent-trace connect --url --public-key --mode`: algıla → ping → kur → entry'ye import (diff + onay) → `.env` → test turn'ü; `--no-code`, `--print`
- [x] Faz 5 — n8n credential: URL/pk/sk (eski endpoint/token geçerli)
- [x] `docs/ingest-api.md`
- [x] Testler: Node + Python birim testleri
- [x] E2E müşteri simülasyonu: registry yayını → keys → temiz ops-agent'a connect → 50 node; `/agenttrace` stub; outbox replay; Python; revoke → 401

### Review
E2E in the scratch dir. The private registries are Verdaccio (port 4873) and pypiserver (port 8080, with a pypi.org fallback). Both packages were published there: `@rotaengine/agent-trace` 0.1.0 → 0.1.2 and `rotaengine-agent-trace` 0.1.2.

**Clean ops-agent copy:** `npx @rotaengine/agent-trace connect --url … --public-key … --mode stream --yes`
- It showed the diff, wrote `.env` (0600, backup, `.gitignore`) and sent the check turn.
- No secret ended up in any output.

**Traces:**
- Stream run: 50 spans. Stop run: 50 spans, same shape.
- Identity came from the key: `Acme E2E/ops-team`.

**RotaEngine path (stub at `/agenttrace`):** 50 spans. Every request hit `/agenttrace/v1/*` with Basic auth.

**Outbox:** with the target down, the agent exited 0 in 1s and wrote 1 file. When the target came back, `replayed sent=1`.

**Python:** `pip install` from pypiserver, no code change needed, traces arrived. `connect` now pins `AGENT_TRACE_AGENT`, so Python turns carry the project name instead of the framework name.

**Revoke:** the agent exited 0 in 1s. `connect` with the revoked key exits 1 and changes nothing.
- The E2E found a bug. During a 401, `ship()` did not spool the turn, so it was lost, and the 401 was logged once per tracer.
- Fix: 401/403 now spool and enter cooldown. The outbox is bounded at 1000 turns, oldest evicted first, on both Node and Python.
- Re-verified: the 401 is logged once and the turn goes to the outbox. After `connect` with a new key, `replayed sent=1` and the turn reaches the UI.

**Tests:**
- `ui: true` in the ping reply: the viewer link is shown only when the server says it serves the viewer.
- Node 107/107, Python 39/39.

## Short command: `rota trace connect --stream` + `rotaengine.env` (2026-11-27)
- [x] `src/rotaconfig.ts`:
  - finds the config file: `--config`, then `./rotaengine.env`, then `~/.rotaengine/rotaengine.env`;
  - parses `AGENT_TRACE_*` and `ROTAENGINE_*` only;
  - validates registry URLs without echoing their values;
  - warns about loose permissions (POSIX);
  - provides `modeFromFlags` and `installEnv`.
- [x] `connect`:
  - accepts `--stream`, `--stop` and `--config`;
  - precedence: flag, then env, then file, then the default;
  - `--secret-key` and `--secret` are rejected with an explicit message.
- [x] The install step takes the registry from the file and passes it to the child process only:
  - npm/pnpm get a temporary npmrc with a `${ROTAENGINE_NPM_TOKEN}` reference, mode 0600, removed in `finally`;
  - pip gets `PIP_INDEX_URL`.
- [x] New `rota` bin (`src/rota.ts`): `rota trace <cmd>` is the same as `agent-trace <cmd>`.
- [x] Test UI serves `GET /cli.tgz` (lazy `npm pack`, ETag/304, 503 on failure, 404 when not configured).
- [x] Docs: README connect section, `docs/ingest-api.md` (`/cli.tgz`), `deploy/registries/README.md` (`rotaengine.env` template).

### Review
**Tests:** Node 127/127, Python 39/39.

**E2E** (scratch HOME, Verdaccio + pypiserver):
- **Install:** `npm i -g {URL}/cli.tgz` took 2s and created the `rota` bin.
- **Node:** `rota trace connect --stream --yes` installed the SDK from Verdaccio. No `.npmrc` in the project, no `ROTAENGINE_*` in `.env`, temp npmrc removed. The run produced a 50-span trace.
- **Python:** `rota trace connect --stop --yes` installed through pip from pypiserver, and the trace arrived.
- **Secret scan:** 0 hits.
- **Error paths:** conflicting modes, missing `--config`, `rota foo` (exit 2), and `--secret-key` all fail with the right message.

**Note:** `pg` is optional, so `npm i -g` still contacts the default registry. Air-gapped installs need `--omit=optional`.

## TimescaleDB removed from the library (2026-11-27)
The user's call: TimescaleDB belongs to the RotaEngine architecture; the library only does tracing.
- [x] Deleted:
  - `src/sinks/timescale.ts` and `schema.ts`
  - the `db init` and `load` commands, `replay --db`, and `tree <traceId>` from the DB
  - `pgUrl`, `AGENT_TRACE_PG_URL` and `AGENT_TRACE_SINK`
  - `FanoutSink`
  - `docker-compose.yml`
- [x] `pg` and `@types/pg` removed (no longer in the lock file either). The Cursor plugin bundle no longer needs the require banner or the `pg-native` external, and the n8n build no longer marks `pg` external.
- [x] Docs: README, the `docs/ingest-api.md` "no dependencies" wording, the Cursor plugin README and `plugin.json`, the `package.json` description.
- [x] The spool test now simulates a sink failure with an unwritable `fileDir` instead of a DB outage.

### Review
- **Tests:** Node 127/127 pass.
- **Plugin:** `build:plugin` gives a 50 KB bundle. The hook smoke test returned `{"continue":true}`, exit 0, with an empty `hook.log`.
- **Tarball install:** `npm i -g <tgz>` added 1 package and no dependencies; the tarball contains no timescale or schema files.

## Single command: `npx -y {URL}/cli.tgz connect --stream` (2026-11-27)
- [x] `serverTarball()`: probes `GET {URL}/cli.tgz`; with no npm registry in rotaengine.env, the Node SDK is installed from that tarball (no registry, no public npm)
- [x] Tests: probe order, tarball install, registry takes precedence. 129/129 passing
- [x] README and ingest-api docs updated
- [x] Schema reference saved to `AITest/rotaengine-reference/` (outside the library)

## One-command install + connect (enroll token) and the terminal-style site (2026-11-27)
Plan: `~/.claude/plans/ticklish-weaving-bird.md`
- [x] `src/server/enroll.ts`: one-time `et-…` tokens (192 bits, 15-min TTL, sha256 only, marked used before the key is created, purged after 24h)
- [x] `POST /v1/enroll`, `GET /install.sh`, `GET /install.ps1` (URL from config / `--public-url`, never from Host; SAFE_URL check)
- [x] `ui/install/install.sh` (POSIX) and `install.ps1` (PS 5.1/7): `main` wrapper, `[1/4]` steps, NO_COLOR, `/dev/tty`, token only via env
- [x] `connect`: redeems `ROTAENGINE_ENROLL_TOKEN`; `.env` written before the install; a rerun without a token reads `.env`
- [x] `agent-trace keys enroll` + `ui --public-url`
- [x] **Bug found in e2e:** npx caches by spec, so a stale `cli.tgz` from earlier silently ignored the token and connected with the old `rotaengine.env` key. Fix: scripts use `cli.tgz?v=<sha256[:16]>` (`__ROTA_CLI__` placeholder, hex-validated; falls back to the bare spec if packing fails)
- [x] Site `AITest/rota-site/` (index.html + README): ASCII hero, replayable install recording, bash/PS builder with validation, strict CSP (sha256 script hash)
- [x] Docs: `docs/ingest-api.md`, README, `test-agent/README.md`

### Review
- **Tests:** Node 146/146 (17 in `enroll.test.ts`). Rendered scripts: `sh -n` OK, PowerShell `ParseFile` OK.
- **E2E (scratch home, clean test-agent copies):**
  - **bash:** `curl … | sh -s -- et-… --yes` redeemed the token as `e2e-sh · Acme`.
  - **PowerShell:** the `[scriptblock]` one-liner with `-Yes` redeemed as `e2e-ps · Acme`, and `npm start` produced a trace with Skill, `mcp__support__*` and `get_weather` spans under org Acme.
  - **Token reuse:** 401 from the endpoint; the script prints a clear message and exits 1.
  - **Leaks:** `sk-at` and full token: 0 hits in all outputs; the env var does not remain set after the PowerShell run.
- **Site:** headless Chrome at 1280px (light) and 375px (dark): page `scrollWidth` 375 at 375px, so no horizontal scroll.
- **Not run:** Python tests (no python on this machine). Not published (needs the user's approval).

## Review: clean flow (install → cd → `rota trace connect`), 2026-11-27

- [x] `install.sh` / `install.ps1` only install `rota` (`npm i -g <url>/cli.tgz?v=…`) and write `AGENT_TRACE_URL` to `~/.rotaengine/rotaengine.env` (create if missing, append if absent, never overwrite). No arguments, no tokens, no keys.
- [x] One-liners: `curl -fsSL <url>/install.sh | sh`, `irm <url>/install.ps1 | iex`.
- [x] `keys enroll` prints install + `ROTAENGINE_ENROLL_TOKEN=… rota trace connect --stream`.
- [x] Site reduced to three steps; CSP hash recomputed. README, test-agent README, ingest-api doc updated.
- **Verified:** 146/146 tests; `sh -n` and PowerShell parser clean. E2E with scratch HOME and npm prefix: bash and PowerShell installers put `rota` on PATH and write the URL (rerun idempotent). In a clean test-agent copy, `ROTAENGINE_ENROLL_TOKEN=… rota trace connect --stream --yes` redeemed (`e2e-clean · Acme`), installed the SDK, added the import line and delivered the test turn. Reusing the token was rejected; rerunning `--stop` without a token read `.env`. 0 `sk-at`/token leaks in the logs.

## Claude Code / Cursor hook'ları → RotaEngine (URL + key) — 2026-11-27
- [x] `src/hookremote.ts`: hedef çözümü (env > proje .env > ./rotaengine.env > ~/.rotaengine/rotaengine.env), `remoteDelivery` (HttpTransport + outbox, key `turn-N`)
- [x] `src/hook.ts`: Claude / Cursor / finalizer, `Delivery` üzerinden gönderiyor; remote state `<home>/remote/` altında
- [x] `HttpTransport.replay(budgetMs)`: hook'ta replay süreye bağlı
- [x] Testler: `test/hookremote.test.ts` (10 test). Mevcut hook testleri `isolatedEnv` ile gerçek ~/.rotaengine'den izole edildi
- [x] Dokümanlar: README "Claude Code and Cursor", docs/ingest-api.md
### Review
- `npm test` 156/156 yeşil.
- Scratch e2e: Claude 2 tur ve Cursor 1 tur test UI'da göründü, org kimliği key'den geldi. Hedef kapalıyken tur spool'landı, sonraki hook'ta sırasıyla gönderildi.
- Secret hiçbir log ya da state dosyasında yok.

## SDK paketlerini (npm + PyPI) taşıyan registry Docker image — 2026-11-29

- [x] `src/registry/`: archive (tar/zip okuyucu), catalog, auth (sha256 + timingSafeEqual), server (npm packument + PEP 503, salt-okur), main (env, SIGTERM)
- [x] `deploy/registry-image/Dockerfile`: 3 stage (npm test + pack → python build + .pth kontrolü → runtime, USER node, HEALTHCHECK)
- [x] `.dockerignore` (.env*, .npmrc, .pypirc, node_modules, dist dışarıda)
- [x] `deploy/registry-image/docker-compose.yml`: read_only, cap_drop ALL, no-new-privileges, secrets
- [x] `scripts/build-image.mjs` + `npm run image [-- --save]`: sürüm eşleşme kontrolü, offline .tar.gz
- [x] `test/registry.test.ts` (19 test)
- [x] Dokümantasyon: registry-image README, registries README notu, ana README linki

### Review
- Testler 175/175 geçiyor (156 eski + 19 yeni). Image build'i container içinde de `npm test` çalıştırıyor.
- E2E:
  - npm install: hem `.npmrc` + `${NPM_TOKEN}` ile hem de `connect`'in `installEnv` mekanizmasıyla kuruldu; `resolved` URL'si `REGISTRY_PUBLIC_URL`'den geliyor.
  - pip install `python:3.12-alpine` içinde kuruldu; `import agent_trace` ve `agent_trace.pth` doğrulandı.
  - Negatif durumlar: tokensız istek 401 (npm ve pip), PUT 405, bilinmeyen paket 404, yanlış token 401.
  - Log'da token yok; lockfile'a ve projeye de yazılmıyor.
- Compose: container healthy, root FS salt-okur, caps=[ALL]. `REGISTRY_PUBLIC_URL` verilmezse compose açılmıyor.
- `--save` 61 MB'lık `.tar.gz` üretiyor; `docker load` ile geri yüklendi.
- Not: pip düz HTTP'yi loopback dışında reddediyor. Prod'da HTTPS reverse proxy olmalı (README'de anlatıldı).
- Not: iki SDK'nın da runtime bağımlılığı yok. Bu yüzden tek index (upstream olmadan) yeterli. Bağımlılık eklenirse bu varsayım yeniden ele alınmalı.

## Claude Code, Cursor ve SDK'ya tek komutla kurulum (plugin) — 2026-11-29

- [x] `src/zip.ts`: deterministik zip yazıcı/okuyucu (traversal, symlink, CRC, boyut ve adet limitleri)
- [x] `scripts/build-plugin.mjs`: `plugins/claude` + `plugins/cursor` → `dist-plugins/agent-trace-{claude,cursor}-<v>.zip`
- [x] Registry image:
  - `PluginCatalog`;
  - token'sız `/plugins/claude/marketplace.json` (archive + sha256 + `headersHelper`);
  - token'lı zip'ler ve `/plugins/cursor/index.json`;
  - `/healthz`'de plugin listesi; public URL http ise uyarı.
- [x] `rota trace registry-header`: token önce rotaengine.env'den, sonra env'den okunur; token yoksa exit 1.
- [x] `rota setup [--agents] [--remove] [--yes]` ve `rota doctor` (Claude/Cursor/SDK installer'ları, eski hook temizliği yedekli)
- [x] Claude kurulumu terminal bağlıyken çalışıyor; sürüm ≥2.1.292 ise tek adım, değilse `marketplace add` + `install`. `--yes` yalnızca `rota setup --yes` ile Claude'a geçiyor.
- [x] Testler: `test/plugins.test.ts` (9), `test/setup.test.ts` (22)
- [x] Dokümanlar: README, registry-image README, Cursor plugin README

### Review
- `npm test` 206/206 yeşil.
- Docker E2E: caddy self-signed TLS → registry image; client olarak node:22 + Claude Code 2.1.332 ve scratch HOME.
  - Token'sız marketplace 200 dönüyor. Zip'te token'sız ve yanlış token'lı istek 401.
  - `rota setup --agents claude --yes` plugin'i kurdu; `claude plugin list` çıktısında `agent-trace@rotaengine` 0.1.2 enabled.
  - Kurulan hook collector'a 2 turn gönderdi: agent claude-code, Basic auth, doğru prompt.
  - `rota setup --agents cursor` plugin'i `~/.cursor/plugins/local/agent-trace` altına kurdu; `--remove` sildi. Claude tarafında `--remove` de çalıştı.
  - `rota doctor` çıktısında token yok.
  - sha256 uyuşmazlığında Claude Code "integrity check failed" verdi ve plugin'i kurmadı.
- E2E sırasında bulunan hata: Claude Code, headersHelper komutu için kullanıcıdan onay istiyor. `rota setup` stdio'yu pipe'ladığı için onay görünmüyor ve kurulum iptal oluyordu. Düzeltme: kurulum terminal bağlı (`inherit`) çalışıyor, `--yes` ise yalnızca açık istekle geçiliyor.

## Coding-agent trace'lerinde kayıpsız boyut optimizasyonu (wire + storage), 2026-11-30
Plan: `~/.claude/plans/ticklish-weaving-bird.md` (onaylı). Her teknik ablation ile kabul edilir: ≥%10 kazanç ve hook p95 ≤ +20 ms.
- [x] Faz 0: `atf/scripts/bench-size.mjs` + `scripts/bench/corpus.mjs` (seed'li sentetik Claude Code oturumu) + `scripts/bench/cdc.mjs` (FastCDC prototipi)
- [x] Faz 1: attr `$ref` (T=4K, ablation ile), tool_result ayrıştırma, kanonik JSON, atf v2 reader/writer
- [x] Faz 2: `/v2` wire (NDJSON ATF, istemcide maske, ack'li delta, `409 missing`, zstd/gzip, 16 MiB sınır, `/v1/ping v2:true`, referans alıcı)
- [x] Faz 3: FastCDC (`src/format/cdc.ts`), `m` manifest kaydı, okuyucuda birleştir + hash doğrula
- [x] Faz 4 (koşullu, %26 ile geçti): doğrulanmış `cat-n` türetme (`src/format/derive.ts`)
- [x] Faz 5: `rotaengine-reference/` storage tasarımı (zstd + org sözlüğü, EXTERNAL storage, 2 gün compression, retention, mark-and-sweep GC)
- Not: Node 22.16 `zstdCompressSync` `dictionary` seçeneğini yok sayıyor (doğrulandı). Bench'te sözlük prefix ile emüle ediliyor; üretimde sözlük sıkıştırması RotaEngine tarafında (native zstd).
- **Faz 0 sonucu** (seed 1; 60 prompt, 1.554 tool, 3.228 hook, 37,5 MB transcript):
  - Wire: 1.498 MB → 6,4 MB (234×). Sırayla: v2 delta 90×, +F1 160×, +F3 206×, +F4 234×.
  - Disk: 12,4 MB → 3,9 MB (3,2×). Model tahmini 7× idi; ölçüm daha düşük, çünkü bugün de CAS dedup ve TOAST var.
  - Hook p95: 7,2 ms → 14,6 ms (+7,4 ms; bütçe içinde).
  - Ablation kararları:
    - F1.1 tek başına diski büyütüyor (tool_result tekrarı); F1.2 ile birlikte geçiyor.
    - T=1K ile T=4K arasındaki fark %1, yani T=1K'nın üstünlüğü gösterilemedi. 4K daha az nesne üretiyor, bu yüzden **T=4K** seçildi.
    - CDC satır hizalı varyantın düz varyanta göre kazancı 0. **Düz FastCDC** seçildi (daha basit).
    - F4 %26 kazandırdı: **geçti**. Sözlük %23 kazandırdı: **geçti**.

### Review (2026-12-01)
- **Testler:** `npm test` 231/231 geçti (206'dan +25: v2 protokol, kayıpsızlık, CDC, türetme).
- **Uygulanan durumun bench sonucu** (`node atf/scripts/bench-size.mjs`, seed 1; "src (uygulanan)" satırları gerçek `projectTurn` varsayılanlarını kullanıyor):
  - Wire: 1.498 MB → **6,35 MB (236×)**.
  - Disk: 12,4 MB → **3,78 MB (3,3×)** (zstd + sözlük). Sözlüksüz zstd-3: 4,81 MB. Ham: 46,3 → 12,7 MB.
  - Hook p95: 5,4 → **8,0 ms** (maks 11,5 ms; bütçe +20 ms).
- **SQL gerçek DB'de doğrulandı** (Docker, TimescaleDB 2.32.1 / PG17; geçici container silindi):
  - şema iki kez hatasız uygulanıyor (idempotent);
  - `insert-batch.sql`: replay'de nesneler dedup'lanıyor, `org_id` dolduruluyor;
  - `missing_objects`: yalnızca bilinmeyen hash'i döndürüyor, eski `touched_at`'i yeniliyor;
  - `gc_objects`: yalnızca yetim nesneyi siliyor (`refs` ile gelen iç içe ref'ler ve derive kaynağı korunuyor); span'ler gidince hepsini siliyor;
  - `blobs_shape` ve `blobs_codec` CHECK'leri çalışıyor;
  - v1 şeması ve sıkıştırılmış chunk üzerine yükseltme çalışıyor.
- **Plandan sapmalar:**
  - `cdc` / `derive` dosyaları `src/format/` altında.
  - Outbox, anahtar başına tam projeksiyon zarfı tutuyor.
  - Turn numarası caveat'ı dokümante edildi.
  - 16 MiB üstü tek tur kalıcı 413 alıyor (dokümante edildi).
  - Python SDK `/v1` + gzip ile devam ediyor.
- **Önceden var olan sorun:** Python opsiyonel modül test hataları bu işten kaynaklanmıyor.

## Agent kurulumu (plan rev 2): public paketler, ≤2 komut — Review (2026-12-01)
- [x] Yerel varsayılan: `connect` / `setup sdk` URL olmadan çalışıyor (anahtar, sunucu çağrısı, .env yok); Python `.pth` her zaman aktif (`AGENT_TRACE_DISABLED=1` kapatır).
- [x] Claude/Codex marketplace + Gemini extension + OpenCode/Cline npm plugin bundle'ları (`npm run build:plugin`).
- [x] Codex/Gemini/Copilot/Devin hook adapter'ları + `setup` installer'ları; Devin'in Claude hook çift kaydı atlanıyor.
- [x] Claude `userConfig` (env > plugin ayarları > .env / rotaengine.env).
- [x] README kurulum matrisi, `plugins/cursor/README.md`, `docs/agents.md`.
- **Testler:** `tsc --noEmit` temiz, `npm test` 257/257; `npm pack --dry-run` 3 paket; CLI yerel mod smoke testi (scratch HOME).
- **Doğrulanmadı:** OpenCode V2 API / `opencode plugin add`, Cline usage alan adları, Codex feature flag, Codex rollout transcript, Copilot transcript, wheel build, `claude plugin validate`, `gemini extensions install`, Flowise Docker E2E.
- **Açık konu:** lisans uyumsuz (npm UNLICENSED, PyPI proprietary, Claude/Codex manifest MIT).
- **Yayın yok:** GitHub/npm/PyPI'a hiçbir şey gönderilmedi.

## Rota Trace durum göstergesi — review (2026-12-01)
- [x] `src/core/health.ts`: hook sağlık işareti `~/.agent-trace/status/<agent>.json` (maskeli, atomik, asla throw etmez)
- [x] `src/statusbadge.ts` + `src/statusline.ts` → `hooks/statusline.mjs`: yeşil aktif / sarı bekliyor / sarı hata / gri kapalı; yalnız host gösterilir, ağ çağrısı yok
- [x] `src/statusline-install.ts`: Claude + Copilot `statusLine` kurulumu; kullanıcının status line'ı sarılır ve `--remove` ile geri yüklenir; Copilot `footer.showCustom`; `--no-statusline`
- [x] Gemini SessionStart `systemMessage`
- [x] OpenCode TUI: yapılmadı (Solid JSX + yeşil token yok) → docs/agents.md'de gap
- [x] README "Status indicator" + docs/agents.md "Status indicator"
- [x] `npm run build:plugin && npx tsc --noEmit && npm test`: 274/274 yeşil
- [ ] Gerçek makinede `npx @rotaengine/agent-trace setup claude` — kullanıcı onayı bekliyor

## Adım adım kurulum + /setup sayfası — review (2026-12-01)
- [x] `rota trace login` / `logout` (`src/login.ts`): secret yalnız env veya gizli prompt; `--secret-key` reddedilir; `/v1/ping` ile doğrulanmadan dosyaya yazılmaz; atomik, POSIX'te 0600
- [x] `upsertEnv` / `removeEnvKeys` (`src/rotaconfig.ts`): yorumlar, diğer anahtarlar ve CRLF korunur
- [x] `ui/setup.html` tek şablon → `GET /setup` (sunucu adresi dolu, Host header yok sayılır, runtime CSP hash) + `site/index.html` (`scripts/build-site.mjs`, `build:plugin` zincirinde)
- [x] `AITest/rota-site` → `agent-trace/site/`; ana UI başlığına "Set up an agent" linki
- [x] README "Quick setup", docs/agents.md "Adding the RotaEngine key", site/README.md
- [x] `npm run build:plugin && npx tsc --noEmit && npm test`: 287/287 yeşil
- [x] Playwright: masaüstü açık tema + 390px koyu tema; yatay kaydırma yok, CSP konsol hatası yok, sekmeler/çipler/secret uyarısı çalışıyor; statik kopya `#url=` ile doluyor, kötü URL reddediliyor
- [ ] Gerçek makinede `rota trace login` — kullanıcı kendi terminalinde çalıştıracak

## GitHub yayını + kurulumda soru sorma (2026-12-02)
- [x] `rota setup` başında onboarding: URL → enroll token (gizli) → yoksa pk + sk (gizli); ping, owner-only kayıt; TTY yoksa sormaz
- [x] Kökte `install.sh` / `install.ps1`: `npm i -g github:dogaxeronauts/agent-trace` + `rota setup`
- [x] Repo kökü Claude/Codex marketplace'i; `prepare` ile GitHub'dan kurulumda derleme
- [x] Sahip `rotaengine/agent-trace` → `dogaxeronauts/agent-trace` (npm adı `@rotaengine/...` aynı)
- [x] build + tsc + test: 299/299
- [x] Public repo `dogaxeronauts/agent-trace`, tek repoya sınırlı token ile push

## Anahtarsız kurulum: tek kişide Enter, takımda kod + Onayla (2026-12-03)
- [x] `ConnectStore` (`src/server/connect.ts`): bellekte, deviceCode yalnızca sha256, 10 dk TTL, 50 bekleyen sınırı, anahtar bir kez teslim, alınmayan onaylı anahtar revoke
- [x] Sunucu: `POST /v1/connect`, `/v1/connect/poll` (rate limit) + `Bearer` admin token'lı `/api/connect/{requests,approve,deny}`; `rota trace ui` admin linkini (`#admin=`) basar
- [x] UI: "Connect requests" paneli (Approve/Deny, 3 sn yenileme, satırlar kodla anahtarlı → tıklama yenilemede kaybolmaz; dar ekranda viewport'a sabit)
- [x] Onboard: Enter = yerel; loopback sunucuda yerel anahtar + ping (başarısızsa revoke); uzakta onay kodu; 404 → token prompt'u; enroll/pk+sk yedek
- [x] CLI: `rota trace keys requests | approve <code> | deny <code>`
- [x] README "Where do the keys come from?", `ui/setup.html` 3. adım, `docs/ingest-api.md`
- [x] build + tsc + test: 319/320 (tek hata: yük altında bilinen flaky "detached finalizer"; tek başına 3/3 geçiyor)
- [x] E2E (scratch HOME, 4329): kod panelde, Approve → istemci anahtarı aldı, ping 200, ikinci poll reddedildi, loglarda `sk-at-` yok, CSP hatası yok, 1440 ve 390px

### Review
- E2E iki UI hatası yakaladı: (1) 390px'te panel ekranın soluna taşıyordu, (2) 3 sn yenileme satırları yeniden kurduğu için Approve tıklaması kaybolabiliyordu. İkisi de düzeltildi ve yeniden doğrulandı.
- Birim testinin yakaladığı gerçek hata: `poll` onaylı isteği `drop()` sonrası okuyup "denied" dönüyordu.
