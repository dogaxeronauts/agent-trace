import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { parseClaudeTurns, readTranscript, type Line } from "../src/adapters/claude.js";
import { assembleCursorTurn, type StoredEvent } from "../src/adapters/cursor.js";
import type { Turn } from "../src/core/model.js";
import { batchToRecords, blobHash, BlobResolver, Codec, decodeFrames, encodeFrame, recordsToBatch, TEXT_PARTS, type Batch, type Span } from "../src/format/atf.js";
import { CHUNK_DEFAULTS, chunkText } from "../src/format/cdc.js";
import { parseCatN, renderDerivation } from "../src/format/derive.js";
import { canonicalJson, decodeRefs, encodeRefs, escapeRefs, LIT_KEY, REF_KEY } from "../src/format/refs.js";
import { logicalBody, logicalSpan } from "../src/format/view.js";
import { LEGACY_PROJECT_OPTIONS, projectTurn, type Projection } from "../src/project.js";
import { collectObjects, commitDiff, diffProjection, emptyShipState, fullBatch, objectHashes, spanRefs } from "../src/ship.js";
import { splitCursorTurns } from "../src/sources.js";

import { claudeFixture, claudeToolsLines, cursorEvents, T0, writeLines } from "./fixtures.js";

const tmp = (): string => mkdtempSync(join(tmpdir(), "atf-v2-"));
const HASH_A = "0123456789abcdef0123456789abcdef";

interface Corpus {
  lines: Line[];
  hooks: { prompt: number; index: number; closing: boolean }[];
  promptStarts: number[];
  sessionId: string;
}

/** The Faz 0 bench generator (plain JS under scripts/), loaded at runtime so tsc does not need its types. */
async function loadCorpus(opts: { prompts: number; tools: number; files: number; seed: number }): Promise<Corpus> {
  const url = new URL("../../scripts/bench/corpus.mjs", import.meta.url).href;
  const mod = (await import(url)) as { generateSession: (o: typeof opts) => Corpus };
  return mod.generateSession(opts);
}

/** Final turn of every prompt of a corpus session. */
function corpusTurns(c: Corpus): Turn[] {
  const out: Turn[] = [];
  for (const h of c.hooks) {
    if (!h.closing) continue;
    const slice = c.lines.slice(c.promptStarts[h.prompt], h.index + 1);
    const turn = parseClaudeTurns(slice, { sessionId: c.sessionId, firstTurnNumber: h.prompt + 1, transcriptPath: "/x/session.jsonl", lastOpen: false }).at(-1);
    if (turn) out.push(turn);
  }
  return out;
}

/**
 * The lossless contract: resolving a compact (v2) projection gives, span by
 * span and part by part, exactly the legacy (v1) projection's content.
 * JSON bodies compare structurally (canonical key order is the one deliberate
 * byte change), text bodies byte for byte.
 */
function assertLossless(turn: Turn): Projection {
  const legacy = projectTurn(turn, undefined, LEGACY_PROJECT_OPTIONS);
  const compact = projectTurn(turn);
  // Ship it through the frame codec, as a reader would get it.
  const decoded = recordsToBatch(decodeFrames(encodeFrame(batchToRecords(fullBatch(compact)), Codec.zstd)).records);
  const resolver = new BlobResolver(decoded);
  const legacyBodies = new Map(legacy.blobs.map((b) => [b.hash, b.body]));
  assert.equal(compact.spans.length, legacy.spans.length);
  assert.equal(compact.masked, legacy.masked);
  const bySpanId = new Map(decoded.spans.map((s) => [s.spanId, s]));
  for (const want of legacy.spans) {
    const raw = bySpanId.get(want.spanId) ?? assert.fail(`span ${want.name} missing`);
    const got = logicalSpan(raw, resolver);
    const { attrs: gotAttrs, in: gotIn, out: gotOut, ...gotRest } = got;
    const { attrs: wantAttrs, in: wantIn, out: wantOut, ...wantRest } = want;
    assert.deepEqual(gotRest, wantRest, `span fields of ${want.name}`);
    const strip = (a: Record<string, unknown>): Record<string, unknown> => {
      const { atf: _atf, ...rest } = a;
      return rest;
    };
    assert.deepEqual(strip(gotAttrs), strip(wantAttrs), `attrs of ${want.name}`);
    for (const [gotParts, wantParts] of [[gotIn, wantIn], [gotOut, wantOut]] as const) {
      assert.deepEqual(gotParts.map(([p]) => p), wantParts.map(([p]) => p), `part codes of ${want.name}`);
      for (let i = 0; i < wantParts.length; i++) {
        const [part, wantHash] = wantParts[i]!;
        const wantBody = legacyBodies.get(wantHash) ?? assert.fail("legacy body missing");
        const gotBody = logicalBody(part, gotParts[i]![1], resolver) ?? assert.fail(`unresolvable part of ${want.name}`);
        if (TEXT_PARTS.has(part)) assert.equal(gotBody, wantBody, `text part of ${want.name}`);
        else assert.deepEqual(JSON.parse(gotBody), JSON.parse(wantBody), `JSON part of ${want.name}`);
      }
    }
  }
  return compact;
}

describe("v2 refs", () => {
  const store = new Map<string, string>();
  const put = (body: string): string => {
    const h = blobHash(body);
    store.set(h, body);
    return h;
  };
  const get = (h: string): string | undefined => store.get(h);

  it("round-trips large values, ref-shaped literals and $lit literals", () => {
    const big = "x".repeat(5000);
    const value = {
      big,
      nested: { list: [big, { deep: big }], small: 1 },
      looksLikeRef: { [REF_KEY]: HASH_A },
      looksLikeJsonRef: { [REF_KEY]: HASH_A, j: 1 },
      looksLikeLit: { [LIT_KEY]: { [REF_KEY]: HASH_A } },
      schema: { [REF_KEY]: "#/definitions/x" },
      unicode: "ğüşıöç 🚀".repeat(800),
    };
    const encoded = encodeRefs(value, put, 4096);
    assert.ok(JSON.stringify(encoded).length < JSON.stringify(value).length / 3, "large values moved to blobs");
    assert.deepEqual(decodeRefs(encoded, get), value);
    // Escape-only mode never creates blobs and still round-trips.
    const before = store.size;
    assert.deepEqual(decodeRefs(escapeRefs(value), get), value);
    assert.equal(store.size, before);
  });

  it("canonical JSON ignores key order", () => {
    assert.equal(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] }), canonicalJson({ a: [{ c: 3, d: 2 }], b: 1 }));
  });

  it("projects a turn whose tool input contains ref- and lit-shaped objects losslessly", () => {
    const dir = tmp();
    const lines = claudeToolsLines(true);
    const tricky = { [REF_KEY]: HASH_A, other: { [LIT_KEY]: 1 }, alone: { [REF_KEY]: HASH_A } };
    (lines[1]!.message as { content: { input: unknown }[] }).content[0]!.input = tricky;
    lines.push({ type: "user", timestamp: new Date(T0 + 20_000).toISOString(), toolUseResult: { file: { content: "y".repeat(9000), meta: tricky } }, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "a4", content: "z" }] } });
    assertLossless(parseClaudeTurns(readTranscript(writeLines(join(dir, "t.jsonl"), lines)).lines, { sessionId: "s", firstTurnNumber: 1, transcriptPath: "t" })[0]!);
  });
});

describe("v2 CDC and derivations", () => {
  it("chunks concatenate back to the body, cut on UTF-8 boundaries, and are stable under a local edit", () => {
    const body = Array.from({ length: 3000 }, (_, i) => `line ${i} ğ🚀 ${"abc".repeat(i % 17)}`).join("\n");
    const a = chunkText(body, CHUNK_DEFAULTS);
    assert.ok(a.length > 4);
    assert.equal(a.join(""), body);
    for (const c of a) assert.ok(!/[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/.test(c), "no split surrogate");
    const edited = body.replace("line 1500 ", "line 1500 EDITED ");
    const b = chunkText(edited, CHUNK_DEFAULTS);
    const shared = b.filter((c) => new Set(a).has(c)).length;
    assert.ok(shared >= b.length - 3, `most chunks survive a local edit (${shared}/${b.length})`);
  });

  it("derives cat -n bodies only when re-rendering is byte-identical", () => {
    const src = "a\nb\n\nc";
    const rendered = renderDerivation("cat-n", src, 7);
    assert.deepEqual(parseCatN(rendered), { src, from: 7 });
    assert.equal(parseCatN(rendered.replace("     8→", "     8 →")), undefined);
    assert.equal(parseCatN(rendered + "\n     99→x"), undefined);
  });

  it("the resolver verifies hashes and rejects inconsistent objects", () => {
    const body = "q".repeat(40_000) + "\n" + "r".repeat(40_000);
    const chunks = chunkText(body, CHUNK_DEFAULTS);
    const r = new BlobResolver({ blobs: chunks.map((c) => ({ hash: blobHash(c), body: c })), manifests: [{ hash: blobHash(body), length: Buffer.byteLength(body), chunks: chunks.map(blobHash) }] });
    assert.equal(r.get(blobHash(body)), body);
    const wrong = new BlobResolver({ blobs: chunks.map((c) => ({ hash: blobHash(c), body: c })), manifests: [{ hash: HASH_A, length: Buffer.byteLength(body), chunks: chunks.map(blobHash) }] });
    assert.equal(wrong.get(HASH_A), undefined, "manifest whose content does not hash to its id");
    const cyclic = new BlobResolver({ blobs: [], derivations: [{ hash: HASH_A, op: "cat-n", src: HASH_A, from: 1 }] });
    assert.equal(cyclic.get(HASH_A), undefined);
  });
});

describe("v2 projection is lossless", () => {
  it("on the Claude fixtures", () => {
    const dir = tmp();
    for (const path of [claudeFixture(dir), writeLines(join(dir, "tools.jsonl"), claudeToolsLines(true)), writeLines(join(dir, "open.jsonl"), claudeToolsLines(false))]) {
      for (const turn of parseClaudeTurns(readTranscript(path).lines, { sessionId: "s", firstTurnNumber: 1, transcriptPath: path })) assertLossless(turn);
    }
  });

  it("on the Cursor fixtures", () => {
    for (const seg of splitCursorTurns(cursorEvents("conv-1") as StoredEvent[])) {
      const turn = assembleCursorTurn(seg.events, { sessionId: "conv-1", turnNumber: 1, closedBy: "stop", now: T0 + 3600 });
      if (turn) assertLossless(turn);
    }
  });

  it("on a synthetic coding session, using refs, chunks and derivations", async () => {
    const turns = corpusTurns(await loadCorpus({ prompts: 4, tools: 12, files: 8, seed: 7 }));
    assert.ok(turns.length >= 3);
    let manifests = 0;
    let derivations = 0;
    let refs = 0;
    let legacyBytes = 0;
    let compactBytes = 0;
    for (const turn of turns) {
      const p = assertLossless(turn);
      manifests += p.manifests.length;
      derivations += p.derivations.length;
      refs += p.spans.filter((s) => JSON.stringify(s.attrs).includes(`"${REF_KEY}"`)).length;
      compactBytes += p.blobs.reduce((n, b) => n + b.body.length, 0);
      legacyBytes += projectTurn(turn, undefined, LEGACY_PROJECT_OPTIONS).blobs.reduce((n, b) => n + b.body.length, 0);
    }
    assert.ok(manifests > 0, "large files were chunked");
    assert.ok(derivations > 0, "Read results were derived");
    assert.ok(refs > 0, "large attrs became refs");
    assert.ok(compactBytes < legacyBytes * 0.8, `compact stores less (${compactBytes} vs ${legacyBytes})`);
  });
});

describe("v2 diff", () => {
  it("ships everything a span needs (chunks, sources, nested refs) exactly once", async () => {
    const turns = corpusTurns(await loadCorpus({ prompts: 3, tools: 10, files: 6, seed: 11 }));
    const state = emptyShipState();
    const records = [];
    for (const turn of turns) {
      const p = projectTurn(turn);
      const diff = diffProjection(p, state);
      records.push(...batchToRecords(diff.batch));
      // Each diff is self-sufficient given what was shipped before.
      commitDiff(state, diff);
    }
    const merged: Batch = recordsToBatch(records);
    const resolver = new BlobResolver(merged);
    for (const span of merged.spans) {
      for (const hash of spanRefs(span)) assert.ok(resolver.get(hash) !== undefined, `unresolvable ${hash} of ${span.name}`);
      const view = logicalSpan(span, resolver);
      assert.ok(!JSON.stringify(view.attrs).includes(`"${REF_KEY}"`) || JSON.stringify(span.attrs) === JSON.stringify(view.attrs), "attr refs resolve");
    }
    const ids = objectHashes(merged);
    assert.equal(new Set(ids).size, ids.length, "no object shipped twice");
  });

  it("a known object stops the walk; an unknown one pulls in its dependencies", () => {
    const body = "k".repeat(30_000) + "\n" + "m".repeat(30_000);
    const chunks = chunkText(body, CHUNK_DEFAULTS).map((c) => ({ hash: blobHash(c), body: c }));
    const top = blobHash(body);
    const proj: Projection = {
      trace: { traceId: "t", agent: "a", sessionId: "s", turn: 1, cwd: null, userId: null, identity: null },
      spans: [],
      blobs: chunks,
      manifests: [{ hash: top, length: Buffer.byteLength(body), chunks: chunks.map((c) => c.hash) }],
      derivations: [],
      deps: new Map([[top, chunks.map((c) => c.hash)]]),
      masked: 0,
    };
    const all = collectObjects(proj, [top], new Set());
    assert.equal(all.manifests.length, 1);
    assert.equal(all.blobs.length, new Set(chunks.map((c) => c.hash)).size);
    const none = collectObjects(proj, [top], new Set([top]));
    assert.equal(none.blobs.length + none.manifests.length, 0);
  });
});

describe("v1 data still reads", () => {
  it("a legacy projection resolves unchanged through the v2 view", () => {
    const dir = tmp();
    const turn = parseClaudeTurns(readTranscript(claudeFixture(dir)).lines, { sessionId: "s", firstTurnNumber: 1, transcriptPath: "x" })[0]!;
    const legacy = projectTurn(turn, undefined, LEGACY_PROJECT_OPTIONS);
    const resolver = new BlobResolver(legacy);
    for (const s of legacy.spans) {
      assert.deepEqual(logicalSpan(s, resolver), s as Span);
      for (const [part, hash] of [...s.in, ...s.out]) assert.equal(logicalBody(part, hash, resolver), legacy.blobs.find((b) => b.hash === hash)!.body);
    }
  });
});
