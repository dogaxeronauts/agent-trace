# Lessons (agent-trace)

## Smoke harness'ı gerçek host gibi besle; önce ref≡ref2 kontrol et
Plugin smoke testindeki iki hata da harness'tan çıktı:
- `${CURSOR_PLUGIN_ROOT}`'u Cursor açıyor, cmd.exe açmıyor.
- Hook'a payload yerine `{ts,event,payload}` sarmalayıcısı gönderildi.

**Nasıl uygulanır:** Bundle ile referans farklı çıkarsa önce referansı kendisiyle kıyasla. O da farklıysa sorun harness'tadır.

## Claude Code transcript'i Stop hook'larından SONRA flush ediyor
Stop anında turn'ün son assistant satırları (asıl metin cevabı) henüz dosyada yok. Hook içinde beklemek işe yaramıyor, çünkü Claude hook bitene kadar flush etmiyor. Thinking satırı da `stop_reason: end_turn` taşıyabiliyor, bu yüzden "cevap geldi" kontrolü için text içeriği şart.
**Nasıl uygulanır:** Eksik turn'ü açık olarak gönder ve offset'i ilerletme. Detached finalizer turn'ü sonra kapatsın. Eksik turn'ü hiçbir zaman kapalı sayıp numaralandırma; yoksa artık satırlar sahte bir "yeni turn" olur ve turn numaraları kayar (#3 ile #5 aynı turn çıktı).

## Bu makinede Python yok
Script ile edit gerektiğinde node script'i yaz (scratchpad + Write tool). `node -e` içinde tek tırnaklı heredoc'lar bash'te bozuluyor.

## LangChain callback argümanları runtime'da .d.ts'ten farklı sırada gelir
`handleChainStart` gerçekte `(chain, inputs, runId, parentRunId, tags, metadata, runType, runName)` sırasıyla çağrılıyor; `.d.ts` başka bir sıra gösteriyor. Tiplere güvenince her run ayrı bir turn oldu (52 turn).
**Nasıl uygulanır:** Framework callback'ini yazmadan önce gerçek bir çağrıyı logla. Belirsiz argümanları değerin şekline bakarak ayır (UUID mi, string mi).

## Stream modunda span anahtarı sonradan değişmemeli
Span id'yi sonda öğrenilen bir değerden (requestId) türetmek, stream'de daha önce yazılmış kopyayı yetim bıraktı ve 0ms süreli kopya LLM span'leri çıktı.
**Nasıl uygulanır:** Span'in key'i oluşturulduğu anda sabitlensin. Sonradan gelen bilgi attrs'a gitsin.

## stream ≡ stop kıyası için deterministik girdi ve deterministik id gerekir
Sahte LLM sayacı ve LangChain'in rastgele UUIDv7 runId'leri, iki run arasında sahte farklar üretiyor.
**Nasıl uygulanır:** Kıyaslamadan önce mock'u `POST /reset` ile sıfırla. Span id'yi random runId'den değil, modelin tool-call id'sinden türet.

## Bash'te heredoc'suz `cat > dosya` stdin'i bekleyip asılı kalır
**Nasıl uygulanır:** `cat >` komutunu her zaman heredoc ile kullan. Uzun zincirlerde `</dev/null` ve `timeout` kullan.

## Use Edit, not sed, for regex or multi-line replacements
On Windows, sed escaping and CRLF quietly produced wrong replacements.
**How to apply:** Use sed only for one-line, literal, mechanical edits. Anything with regex, quotes or multiple lines goes through Edit.

## Verdaccio `max_users: -1` blocks `npm adduser`/`npm login`
When sign-up is closed, the user is created in htpasswd and the token is fetched by logging that user in: send `PUT /-/user/org.couchdb.user:<name>` with the JSON body `{name, password}`.
**How to apply:** For CI and customer tokens, follow the route in `deploy/registries/README.md`. Read the token from a file into env; never print it.

## A Python sdist without MANIFEST.in leaves out non-package files (`.pth`)
The wheel looked fine, but a package built from the sdist had no autoload.
**How to apply:** Put every file outside the package in `MANIFEST.in`. After building, list both the wheel and the sdist contents.

## The UI index lags: query again before calling a trace "missing"
**How to apply:** Right after a run, a missing trace in `/api/traces` is not proof. Wait a few seconds and query again. Only then go looking for the bug.

## Python adapters name the agent after the framework
`tracer_for("langgraph")` → agent `langgraph`. The customer expects their project's name.
**How to apply:** The connect flow always pins `AGENT_TRACE_AGENT`. When a new adapter is added, test that it honors the override.

## Error classes must behave the same on every path (ship vs replay)
`replay()` kept files on 401, but `ship()` threw them away, so turns sent while the key was wrong were lost. Unit tests didn't catch it; the revoke E2E did.
**How to apply:** Put a status classification like "spool / drop / retry" in one helper (`isKeyRejection`). Use it on both paths, and test it with the outbox switched on.

## Never edit CRLF files with sed
`sed` corrupted the last line of a script, and replacements written with LF did not match the CRLF file.
**How to apply:** Edit a CRLF file with the Edit tool, or with a Node script that normalizes `\r\n` first. Never use sed to edit a script.

## Windows path tests: build absolute fixtures with `resolve`, not `join`
`resolve("/w")` adds a drive letter (`C:\w`) but `join("/w")` doesn't, so the comparison against code that calls `resolve` failed.
**How to apply:** In tests, build cwd/home fixtures with `resolve` and the paths beneath them with `join`.

## A flag that must be rejected has to reach the flow that rejects it
`--secret-key` fell into the legacy `connect` path, which printed the misleading "connect needs a target" instead of the explicit "secrets are never taken as arguments" error.
**How to apply:** The router must recognize every forbidden flag too (`QUICK_MARKERS`), and the tests should check the message, not just the exit code.

## The library's scope: tracing only, storage belongs to the product
I had kept a TimescaleDB sink inside the library; the user pointed out that it lives in the RotaEngine architecture.
**How to apply:** Before adding a dependency or command, ask: "is this producing or delivering traces?" If it is storage, querying or a schema, it belongs to the RotaEngine side and is handled through the ingest API contract.

## `tsc` doesn't clean `dist`
Deleted sources stay in `dist` as stale `.js` files and can end up in the tarball.
**How to apply:** Whenever a source file is deleted, delete its `dist` output too, and check with `tar -tzf`.

## Bash sed: `\n` in a replacement inserts a real newline
A multi-line sed substitution broke a string literal.
**How to apply:** Use the Edit tool for multi-line or exact replacements; keep sed for single-line mechanical changes.

## Before wrapping a third-party CLI, run it once without a TTY
Claude Code asks for confirmation of the plugin's headersHelper command; `rota setup` piped stdio, so the prompt was never shown and the install aborted. The unit tests passed with the fake runner; only the real E2E caught it.
**How to apply:** Run third-party CLIs with the terminal attached (`inherit`); never silently answer a security prompt for the user, pass `--yes` only on explicit request; take the real CLI's `--help` and one non-TTY run as the test fixture.

## Plan the install path the way the ecosystem installs plugins, not around our own auth
I planned the "2 commands" install around a one-time enroll token and private registries; the user wanted public packages installed like any other Claude/Cursor/Codex plugin (marketplace add + install, npm/pip install).
**How to apply:** For install-UX goals, start from each tool's native public install command (`claude plugin install`, `codex plugin marketplace add`, `gemini extensions install`, `npm i`, `pip install`) and fit config/credentials around it; propose token or private-registry flows only if the user asks for them.

## "Zero config" defaults must hold end to end
Making local `.atf` the default left `connect` (and `setup sdk`, which calls it) still requiring a URL.
**How to apply:** After changing a default, run every entry point that reaches it (`setup`, `connect`, plugin hooks) with an empty env in a scratch HOME.

## Check precedence claims against the code before documenting them
README and a code comment stated the wrong order for Claude plugin options vs. env.
**How to apply:** Read the resolver (`pluginoptions.ts`, env loaders) and write the order from it; add a test when it matters.

## OpenCode V1 loads every exported function as a plugin
**How to apply:** Plugin packages export only the default object; assert `Object.keys(mod)` in a test.

## 2026-12-01 — status line
- Escape içeren kodu (regex, `\n`) heredoc/`node -e` ile üretme; Edit/Write kullan.
- Çalıştırılabilir entry-point modülünde (top-level `main()`) export edilen yardımcı tutma; import edilince main çalışır → yardımcıları ayrı modüle taşı.
- "Sağlık" işareti her hatasız hook'ta yazılmalı (buffered/skip dahil), yoksa ilk turlarda gösterge yanlış kalır.
- Aynı ayar dosyasına yazan yeni bir adım eklenince, o dosyanın yedek sayısını sayan eski testleri gözden geçir; konu dışı adımı (`statusLine:false`) testte kapat.

## 2026-12-01 — setup page
- `src/ui/server.ts` CRLF: düzenlemeden önce `\n`'e normalize et, sonra `\r\n` ile geri yaz; aksi halde Edit "not unique/not found" verir.
- Şablona değer gömerken `String.replace`'te fonksiyon replacer kullan (`$&` / `$'` kalıpları değeri bozar).
- Statik ve sunulan sayfa tek şablondan üretilsin; "güncel mi" testini ekle, elle hash adımı bırakma.

## 2026-12-02 — GitHub yayını
- Makinede Python yok: toplu düzenlemeyi `$TMP` altında node script'iyle yap.
- TS template literal (USAGE metinleri) içine backtick yazma; `\`` ile kaçır ya da düz tırnak kullan.
- `.gitignore`'da çıplak `dist` commit'lenmesi gereken `plugins/*/dist` paketlerini de yuttu: kök için `/dist/` yaz.
- Sahip adı değiştirirken regex'te kaçışlı biçimleri de ara (`rotaengine\/agent-trace` test regex'inde kaldı).
- Kullanıcı geniş OAuth yetkisi istemiyor: `gh auth login --web` yerine tek repoya sınırlı fine-grained token (Contents: RW) öner; repoyu kullanıcı açsın.
- Public repoda kişisel e-posta görünmesin: repo-yerel `user.email` = GitHub noreply.
- `npm i -g github:…` (npm 10.9) iki kez kırık: `prepare`'in devDep'leri dış prefix'e gidiyor (tsc yok), prepare'siz olunca da silinen geçici klona junction bırakıyor. GitHub'dan dağıtımda derlenmiş çıktıyı commit'le ve `https://github.com/<o>/<r>/archive/<ref>.tar.gz` ile kur; kurulumu scratch `--prefix` ile gerçekten dene.

## 2026-12-03 — anahtarsız kurulum
- Var olan bir test dosyasına Write etmeden önce `git ls-files <yol>` ile bak; yeni testleri ayrı dosyaya koy.
- `undefined` geçilen parametre default değeri tetikler; "yok" demek için testte `null` kullan.
- Testlerde log dosyası adını varsaymadan koddan doğrula (`hook.log`).
- Periyodik yenilenen listelerde satırları anahtarla tut, DOM'u yalnız küme değişince değiştir; yoksa yenilemeyle çakışan tıklama kaybolur.
- Header'da sağa hizalı açılır panel, header sarınca sola düşer: dar ekranda viewport'a sabitle ve 390px'te ekran görüntüsüyle doğrula.
- Playwright sandbox'ında `fs`/`process` yok; gizli token'ı tarayıcıya tek seferlik loopback redirect ile ver, araç çağrısına yazma.

## 2026-12-03 — Claude Code payload değişti, tüm Claude trace'leri düştü
- Ajan tespitini tek bir "olması beklenmeyen" alana (`prompt_id`) bağlama: host ajan o alanı sonradan eklerse her şey sessizce düşer. Ayırt edici olarak en az iki sinyal kullan (env + alanın varlığı/yokluğu) ve gerçek host payloadunun