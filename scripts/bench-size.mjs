#!/usr/bin/env node
/**
 * Faz 0 size bench: replays a synthetic long Claude Code session hook by hook and measures
 *   - wire bytes: today's /v1 stream mode vs the planned /v2 delta protocol, per technique;
 *   - stored bytes: today's projection vs the planned transforms, raw and compressed;
 *   - hook CPU time (p50/p95) for both paths.
 *
 *   npm run build && node scripts/bench-size.mjs [--prompts 60] [--tools 25] [--files 40] [--seed 1] [--json out.json]
 *
 * Transforms are prototyped here on top of the current projection, so every technique can be
 * switched on and off (ablation) before any of it goes into src/.
 */
import zlib from "node:zlib";
import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { generateSession } from "./bench/corpus.mjs";
import { cdcChunks } from "./bench/cdc.mjs";
import { parseClaudeTurns } from "../dist/src/adapters/claude.js";
import { projectTurn, LEGACY_PROJECT_OPTIONS } from "../dist/src/project.js";
import { toDraft, turnKey } from "../dist/src/hookremote.js";
import { blobHash, blobToRecord, derivationToRecord, manifestToRecord, spanToRecord, traceToRecord, Part, TEXT_PARTS } from "../dist/src/format/atf.js";
import { KNOWN_BLOBS_MAX, spanRefs } from "../dist/src/ship.js";

if (typeof zlib.zstdCompressSync !== "function") {
  console.error("This bench needs Node with zlib zstd support (22.15+).");
  process.exit(1);
}

// ---------- args ----------
const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? dflt : argv[i + 1];
};
const opts = { prompts: Number(arg("prompts", 60)), tools: Number(arg("tools", 25)), files: Number(arg("files", 40)), seed: Number(arg("seed", 1)) };
const jsonOut = arg("json", undefined);
const knownMax = Number(arg("known", KNOWN_BLOBS_MAX));

// ---------- helpers ----------
const ZC = zlib.constants;
const zstdRaw = (buf, level) => zlib.zstdCompressSync(buf, { params: { [ZC.ZSTD_c_compressionLevel]: level } }).length;
/**
 * Node 22's zlib ignores the zstd `dictionary` option, so a dictionary is emulated as a shared
 * prefix: |zstd(dict + x)| - |zstd(dict)|. That is what a raw-content zstd dictionary does
 * (the encoder may match into it); a ZDICT-trained dictionary would do at least as well.
 */
const dictBase = new Map();
const zstd = (buf, level = 3, dictionary) => {
  if (!dictionary) return zstdRaw(buf, level);
  if (!dictBase.has(dictionary)) dictBase.set(dictionary, zstdRaw(dictionary, level));
  return Math.max(1, zstdRaw(Buffer.concat([dictionary, buf]), level) - dictBase.get(dictionary));
};
const gzip = (buf) => zlib.gzipSync(buf, { level: 6 }).length;
const bytes = (s) => Buffer.byteLength(s, "utf8");
const MB = (n) => (n / 1e6).toFixed(n >= 1e8 ? 0 : n >= 1e7 ? 1 : 2) + " MB";
const ratio = (a, b) => (b === 0 ? "–" : (a / b >= 10 ? Math.round(a / b) : (a / b).toFixed(1)) + "×");
const pct = (xs, p) => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};

/** Stable serialization: sorted keys. Lossless for JSON values (key order carries no meaning). */
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? "null" : canonical(x))).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

const CAT_N = /^ *(\d+)→/;

// ---------- transforms ----------
/**
 * @typedef {{ native?: boolean, attrRef?: number, splitToolResult?: boolean, cdc?: false | "plain" | "line", derive?: boolean, canonical?: boolean }} Config
 * @typedef {{ kind: "b" | "m" | "d", hash: string, rec: string, children: string[] }} Obj
 */

/** The implementation in src/ (default projectTurn options): objects exactly as the v2 client ships them. */
function nativeObjects(proj) {
  /** @type {Map<string, Obj>} */
  const objects = new Map();
  const chunkHashes = new Set(proj.manifests.flatMap((m) => m.chunks));
  for (const b of proj.blobs)
    objects.set(b.hash, { kind: "b", hash: b.hash, rec: JSON.stringify(blobToRecord(b)), children: proj.deps.get(b.hash) ?? [], body: b.body, chunk: chunkHashes.has(b.hash) });
  for (const m of proj.manifests) objects.set(m.hash, { kind: "m", hash: m.hash, rec: JSON.stringify(manifestToRecord(m)), children: m.chunks });
  for (const d of proj.derivations) objects.set(d.hash, { kind: "d", hash: d.hash, rec: JSON.stringify(derivationToRecord(d)), children: proj.deps.get(d.hash) ?? [d.src] });
  const refs = new Map(proj.spans.map((span) => [`${span.traceId}/${span.spanId}`, [...spanRefs(span)]]));
  return { trace: proj.trace, spans: proj.spans, objects, spanRefs: refs };
}

/** Applies the configured transforms to a projection; returns spans plus every object they need. */
function transform(proj, cfg) {
  if (cfg.native) return nativeObjects(proj);
  /** @type {Map<string, Obj>} */
  const objects = new Map();
  const spanRefs = new Map();
  const src = new Map(proj.blobs.map((b) => [b.hash, b.body]));
  const putBlob = (body) => {
    const hash = blobHash(body);
    if (!objects.has(hash)) objects.set(hash, { kind: "b", hash, rec: JSON.stringify(["b", hash, body]), children: [], body });
    return hash;
  };

  const ext = (v, refs) => {
    const T = cfg.attrRef;
    if (typeof v === "string") {
      if (bytes(v) <= T) return v;
      const h = putBlob(v);
      refs.push(h);
      return { $ref: h };
    }
    if (v === null || typeof v !== "object") return v;
    const inner = Array.isArray(v) ? v.map((x) => ext(x, refs)) : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, ext(x, refs)]));
    const body = canonical(inner);
    if (bytes(body) <= T) return inner;
    const h = putBlob(body);
    refs.push(h);
    return { $ref: h, j: 1 };
  };

  const spans = proj.spans.map((span) => {
    const refs = [];
    const mapPart = ([part, hash]) => {
      let body = src.get(hash);
      if (body === undefined) return [part, hash];
      if (!TEXT_PARTS.has(part) && cfg.canonical) {
        try {
          let parsed = JSON.parse(body);
          if (part === Part.tool_result && cfg.splitToolResult && parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.content !== undefined) {
            const content = parsed.content;
            const h = putBlob(typeof content === "string" ? content : canonical(content));
            refs.push(h);
            parsed = { ...parsed, content: typeof content === "string" ? { $ref: h } : { $ref: h, j: 1 } };
          }
          body = canonical(parsed);
        } catch {
          // Not JSON: keep the body as is.
        }
      }
      const h = putBlob(body);
      refs.push(h);
      return [part, h];
    };
    const out = { ...span, in: span.in.map(mapPart), out: span.out.map(mapPart) };
    if (cfg.attrRef !== undefined) out.attrs = Object.fromEntries(Object.entries(span.attrs).map(([k, v]) => [k, ext(v, refs)]));
    spanRefs.set(`${span.traceId}/${span.spanId}`, refs);
    return out;
  });

  if (cfg.derive) {
    for (const obj of [...objects.values()]) {
      if (obj.kind !== "b") continue;
      const m = CAT_N.exec(obj.body);
      if (!m) continue;
      const ls = obj.body.split("\n");
      const from = Number(m[1]);
      let ok = true;
      const raw = ls.map((l, i) => {
        const prefix = `${String(from + i).padStart(6)}→`;
        if (!l.startsWith(prefix)) ok = false;
        return l.slice(prefix.length);
      });
      if (!ok) continue;
      const srcHash = blobHash(raw.join("\n"));
      if (!objects.has(srcHash)) continue;
      // Verified derivation: re-render and compare byte for byte before trusting it.
      const rendered = raw.map((l, i) => `${String(from + i).padStart(6)}→${l}`).join("\n");
      if (rendered !== obj.body) continue;
      objects.set(obj.hash, { kind: "d", hash: obj.hash, rec: JSON.stringify(["d", obj.hash, "cat-n", srcHash, from]), children: [srcHash] });
    }
  }

  if (cfg.cdc) {
    for (const obj of [...objects.values()]) {
      if (obj.kind !== "b" || bytes(obj.body) < 16 * 1024) continue;
      const buf = Buffer.from(obj.body, "utf8");
      const chunks = cdcChunks(buf, { lineAligned: cfg.cdc === "line" });
      const hashes = chunks.map((c) => {
        const s = c.toString("utf8");
        const h = blobHash(s);
        if (!objects.has(h)) objects.set(h, { kind: "b", hash: h, rec: JSON.stringify(["b", h, s]), children: [], body: s, chunk: true });
        return h;
      });
      objects.set(obj.hash, { kind: "m", hash: obj.hash, rec: JSON.stringify(["m", obj.hash, buf.length, hashes]), children: hashes });
    }
  }
  return { trace: proj.trace, spans, objects, spanRefs };
}

// ---------- v2 wire simulation ----------
class V2Client {
  constructor(cfg) {
    this.cfg = cfg;
    this.spanSigs = new Map();
    this.known = new Map(); // insertion-ordered LRU
    this.traces = new Set();
    this.wire = { raw: 0, zstd: 0, posts: 0, resentEvicted: 0 };
    this.everSent = new Set();
    this.ms = [];
  }
  hook(proj, closing) {
    const t0 = performance.now();
    const t = transform(proj, this.cfg);
    const recs = [];
    if (!this.traces.has(t.trace.traceId)) recs.push(JSON.stringify(traceToRecord(t.trace)));
    const needed = new Set();
    const pending = [];
    const need = (h) => {
      if (needed.has(h) || this.known.has(h)) return;
      const o = t.objects.get(h);
      if (!o) return;
      needed.add(h);
      for (const c of o.children) need(c);
    };
    for (const span of t.spans) {
      const key = `${span.traceId}/${span.spanId}`;
      const rec = JSON.stringify(spanToRecord(span));
      const sig = blobHash(rec);
      if (this.spanSigs.get(key) === sig) continue;
      recs.push(rec);
      pending.push([key, sig]);
      for (const h of t.spanRefs.get(key) ?? []) need(h);
    }
    for (const h of needed) {
      recs.push(t.objects.get(h).rec);
      if (this.everSent.has(h)) this.wire.resentEvicted++;
    }
    if (recs.length > 0) {
      const body = Buffer.from(recs.join("\n"), "utf8");
      this.wire.raw += body.length;
      this.wire.zstd += zstd(body, 3);
      this.wire.posts++;
      // Ack: commit only after the (simulated) 2xx.
      this.traces.add(t.trace.traceId);
      for (const [k, s] of pending) this.spanSigs.set(k, s);
      for (const h of needed) {
        this.known.delete(h);
        this.known.set(h, true);
        this.everSent.add(h);
      }
      while (this.known.size > knownMax) this.known.delete(this.known.keys().next().value);
    }
    if (closing) {
      const prefix = `${t.trace.traceId}/`;
      for (const k of [...this.spanSigs.keys()]) if (k.startsWith(prefix)) this.spanSigs.delete(k);
      this.traces.delete(t.trace.traceId);
    }
    this.ms.push(performance.now() - t0);
  }
}

// ---------- storage simulation ----------
class Store {
  constructor(cfg) {
    this.cfg = cfg;
    this.objects = new Map();
    this.spans = [];
    this.traces = [];
    this.referenced = 0;
  }
  addFinal(proj) {
    const t = transform(proj, this.cfg);
    this.traces.push(JSON.stringify(traceToRecord(t.trace)));
    for (const s of t.spans) {
      const rec = JSON.stringify(spanToRecord(s));
      this.spans.push(rec);
      for (const h of t.spanRefs.get(`${s.traceId}/${s.spanId}`) ?? []) {
        const o = t.objects.get(h);
        this.referenced += o.kind === "m" ? JSON.parse(o.rec)[2] : bytes(o.rec);
      }
    }
    for (const [h, o] of t.objects) if (!this.objects.has(h)) this.objects.set(h, o);
  }
  /** Bytes of what a stored object holds: the body for blobs, the record for manifests/derivations. */
  static payload(o) {
    return o.kind === "b" ? o.body : o.rec;
  }
  measure(dict) {
    const objs = [...this.objects.values()];
    const objRaw = objs.reduce((n, o) => n + bytes(Store.payload(o)), 0);
    const spanRaw = this.spans.reduce((n, s) => n + bytes(s), 0) + this.traces.reduce((n, s) => n + bytes(s), 0);
    // Today: Postgres TOAST compresses a value only above ~2 KB, and with lz4 (zstd-1 is a
    // stand-in that compresses a little better than lz4, so the baseline is flattered).
    const toast = objs.reduce((n, o) => {
      const p = Buffer.from(Store.payload(o), "utf8");
      return n + (p.length < 2032 ? p.length : Math.min(p.length, zstd(p, 1)));
    }, 0);
    const z3 = objs.reduce((n, o) => n + Math.min(bytes(Store.payload(o)), zstd(Buffer.from(Store.payload(o), "utf8"), 3)), 0);
    const zd = dict ? objs.reduce((n, o) => n + Math.min(bytes(Store.payload(o)), zstd(Buffer.from(Store.payload(o), "utf8"), 3, dict)), 0) : 0;
    // Span rows after Timescale columnar compression ≈ zstd over 1000-row segments (same proxy for every config).
    let spanZ = 0;
    const rows = [...this.traces, ...this.spans];
    for (let i = 0; i < rows.length; i += 1000) spanZ += zstd(Buffer.from(rows.slice(i, i + 1000).join("\n"), "utf8"), 3);
    return { objects: objs.length, chunks: objs.filter((o) => o.chunk).length, objRaw, spanRaw, raw: objRaw + spanRaw, toast, z3, zd, spanZ, referenced: this.referenced };
  }
}

// ---------- configs ----------
const BEST = { canonical: true, attrRef: 1024, splitToolResult: true };
const STORAGE = {
  "Bugün": {},
  "+F1.1 attr $ref (T=1K) + kanonik": { canonical: true, attrRef: 1024 },
  "+F1.2 tool_result ayrıştır": { ...BEST },
  "  (ablation T=256)": { ...BEST, attrRef: 256 },
  "  (ablation T=4K)": { ...BEST, attrRef: 4096 },
  "+F3 FastCDC düz": { ...BEST, cdc: "plain" },
  "+F3 FastCDC satır hizalı": { ...BEST, cdc: "line" },
  "+F4 cat-n türetme": { ...BEST, cdc: "line", derive: true },
  "**src (uygulanan: T=4K, CDC, cat-n)**": { native: true },
};
const NATIVE_STORE = "**src (uygulanan: T=4K, CDC, cat-n)**";
const WIRE = {
  "v2 delta (bugünkü projeksiyon)": {},
  "v2 + F1": { ...BEST },
  "v2 + F1 + F3": { ...BEST, cdc: "line" },
  "v2 + F1 + F3 + F4": { ...BEST, cdc: "line", derive: true },
  "**v2 src (uygulanan)**": { native: true },
};

// ---------- run ----------
function replay(session, { onHook, onFinal }) {
  const { lines, hooks, promptStarts, sessionId } = session;
  const parseMs = [];
  for (const h of hooks) {
    const t0 = performance.now();
    const slice = lines.slice(promptStarts[h.prompt], h.index + 1);
    const turns = parseClaudeTurns(slice, { sessionId, firstTurnNumber: h.prompt + 1, transcriptPath: "/home/dev/.claude/projects/shop-api/session.jsonl", lastOpen: !h.closing });
    const turn = turns.at(-1);
    parseMs.push(performance.now() - t0);
    if (!turn) continue;
    onHook?.(turn, h);
    if (h.closing) onFinal?.(turn);
  }
  return parseMs;
}

const t0 = performance.now();
const session = generateSession(opts);
const transcriptBytes = session.lines.reduce((n, l) => n + bytes(JSON.stringify(l)) + 1, 0);
const toolCount = session.lines.filter((l) => l.toolUseResult).length;
console.error(`session: ${session.lines.length} lines, ${MB(transcriptBytes)} transcript, ${session.hooks.length} hooks, ${toolCount} tool calls`);

// Dictionary trained on a DIFFERENT session (another seed), as an org dictionary would be.
const dict = (() => {
  const other = generateSession({ ...opts, seed: opts.seed + 1000, prompts: Math.max(5, Math.round(opts.prompts / 6)) });
  const store = new Store(STORAGE[NATIVE_STORE]);
  replay(other, { onFinal: (turn) => store.addFinal(projectTurn(turn)) });
  const bodies = [...store.objects.values()].filter((o) => o.kind === "b").map((o) => o.body);
  // Raw-content dictionary (no ZDICT trainer in Node): evenly spaced 1 KiB samples up to 112 KiB.
  const parts = [];
  let size = 0;
  const step = Math.max(1, Math.floor(bodies.length / 112));
  for (let i = 0; i < bodies.length && size < 112 * 1024; i += step) {
    const s = bodies[i].slice(0, 1024);
    parts.push(s);
    size += bytes(s);
  }
  return Buffer.from(parts.join("\n"), "utf8");
})();

const v1 = { raw: 0, gzip: 0, zstd: 0, posts: 0, maxBody: 0, ms: [] };
const clients = Object.fromEntries(Object.entries(WIRE).map(([k, c]) => [k, new V2Client(c)]));
const stores = Object.fromEntries(Object.entries(STORAGE).map(([k, c]) => [k, new Store(c)]));
const projectMs = [];

const parseMs = replay(session, {
  onHook(turn) {
    const a = performance.now();
    const body = Buffer.from(JSON.stringify({ agent: "claude", sessionId: session.sessionId, key: turnKey(turn), turn: toDraft(turn) }), "utf8");
    v1.ms.push(performance.now() - a);
    v1.raw += body.length;
    v1.gzip += gzip(body);
    v1.zstd += zstd(body, 3);
    v1.posts++;
    v1.maxBody = Math.max(v1.maxBody, body.length);
    const b = performance.now();
    const proj = projectTurn(turn, undefined, LEGACY_PROJECT_OPTIONS);
    projectMs.push(performance.now() - b);
    turn.__proj = proj;
  },
  onFinal(turn) {
    const native = projectTurn(turn);
    for (const s of Object.values(stores)) s.addFinal(s.cfg.native ? native : turn.__proj);
  },
});
// The v2 clients replay the same hooks (separate pass so each one's timing is its own).
for (const [name, client] of Object.entries(clients)) {
  const ms = [];
  replay(session, {
    onHook(turn, h) {
      const a = performance.now();
      const proj = client.cfg.native ? projectTurn(turn) : projectTurn(turn, undefined, LEGACY_PROJECT_OPTIONS);
      ms.push(performance.now() - a);
      client.hook(proj, h.closing);
    },
  });
  client.ms = client.ms.map((x, i) => x + ms[i]);
  console.error(`wire done: ${name}`);
}

// ---------- report ----------
const out = [];
const md = (s = "") => out.push(s);
md(`## Senaryo (seed ${opts.seed})`);
md(`${opts.prompts} prompt, ${toolCount} tool çağrısı, ${opts.files} dosya, ${session.hooks.length} hook. Transcript (.jsonl): **${MB(transcriptBytes)}**.`);
md();
md("### Ağ trafiği (oturum toplamı)");
md("| Yol | POST | Ham | Sıkıştırılmış | Bugüne göre |");
md("|---|---|---|---|---|");
md(`| Bugün /v1 (her hook tüm tur, sıkıştırmasız) | ${v1.posts} | ${MB(v1.raw)} | (gönderilen ham) | 1× |`);
md(`| /v1 + yalnız gzip | ${v1.posts} | ${MB(v1.raw)} | ${MB(v1.gzip)} | ${ratio(v1.raw, v1.gzip)} |`);
md(`| /v1 + yalnız zstd-3 | ${v1.posts} | ${MB(v1.raw)} | ${MB(v1.zstd)} | ${ratio(v1.raw, v1.zstd)} |`);
for (const [name, c] of Object.entries(clients)) md(`| ${name} + zstd-3 | ${c.wire.posts} | ${MB(c.wire.raw)} | ${MB(c.wire.zstd)} | **${ratio(v1.raw, c.wire.zstd)}** |`);
md(`\nEn büyük tek /v1 gövdesi: ${MB(v1.maxBody)}. v2'de LRU'dan düşüp yeniden gönderilen nesne: ${Object.values(clients).at(-1).wire.resentEvicted} (LRU ${knownMax}).`);
md();
md("### Saklanan veri (oturum sonu, tekil)");
const base = stores["Bugün"].measure(dict);
md("| Teknik | Nesne | Blob ham | Span ham | Toplam ham | Diskte, bugünkü sıkıştırma (TOAST) | Diskte, zstd-3 | Diskte, zstd-3 + sözlük | Span (sıkıştırılmış) |");
md("|---|---|---|---|---|---|---|---|---|");
const results = {};
for (const [name, s] of Object.entries(stores)) {
  const m = s.measure(dict);
  results[name] = m;
  md(`| ${name} | ${m.objects}${m.chunks ? ` (${m.chunks} chunk)` : ""} | ${MB(m.objRaw)} | ${MB(m.spanRaw)} | ${MB(m.raw)} (${ratio(base.raw, m.raw)}) | ${MB(m.toast + m.spanZ)} | ${MB(m.z3 + m.spanZ)} | ${MB(m.zd + m.spanZ)} | ${MB(m.spanZ)} |`);
}
const final = results[NATIVE_STORE];
md(`\n**Bugün diskte ≈ ${MB(base.toast + base.spanZ)}  →  uygulanan ≈ ${MB(final.zd + final.spanZ)}  (${ratio(base.toast + base.spanZ, final.zd + final.spanZ)})**. Sözlük: ${(dict.length / 1024).toFixed(0)} KiB, başka bir seed'den.`);
md();
md("### Hook CPU süresi (ms, ağ hariç)");
md("| Yol | p50 | p95 | max |");
md("|---|---|---|---|");
const v1ms = v1.ms.map((x, i) => x + parseMs[i]);
md(`| Bugün /v1 (parse + JSON) | ${pct(v1ms, 50).toFixed(1)} | ${pct(v1ms, 95).toFixed(1)} | ${Math.max(...v1ms).toFixed(1)} |`);
for (const [name, c] of Object.entries(clients)) {
  const ms = c.ms.map((x, i) => x + parseMs[i]);
  md(`| ${name} (parse + projeksiyon + maske + diff + zstd) | ${pct(ms, 50).toFixed(1)} | ${pct(ms, 95).toFixed(1)} | ${Math.max(...ms).toFixed(1)} |`);
}
md(`\nSüre: ${((performance.now() - t0) / 1000).toFixed(0)} s.`);
console.log(out.join("\n"));
if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ opts, transcriptBytes, v1: { ...v1, ms: undefined }, wire: Object.fromEntries(Object.entries(clients).map(([k, c]) => [k, c.wire])), storage: results }, null, 2));
