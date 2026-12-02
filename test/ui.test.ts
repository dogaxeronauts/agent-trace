import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { Kind, LevelCode, Part, blobHash, type Batch, type Span } from "../src/format/atf.js";
import { FileSink } from "../src/sinks/file.js";
import { TraceIndex } from "../src/ui/index.js";
import { startUiServer } from "../src/ui/server.js";
import { cliTarball } from "../src/ui/clitarball.js";

const TRACE = "0123456789abcdef0123456789abcdef";

function span(over: Partial<Span> & Pick<Span, "spanId">): Span {
  return {
    ts: 1_000, endTs: 2_000, traceId: TRACE, parentId: null, phase: "F", kind: Kind.agent, name: "Turn #1", model: null,
    level: LevelCode.DEFAULT, statusMsg: null, usage: null, in: [], out: [], attrs: {}, ...over,
  };
}

const PROMPT = "list the files";
const trace = { traceId: TRACE, agent: "cursor", sessionId: "conv-1", turn: 1, cwd: "/repo", userId: null, identity: null };

/** First write: the turn and an LLM call are done, a Shell call is still running. */
const first: Batch = {
  traces: [trace],
  blobs: [{ hash: blobHash(PROMPT), body: PROMPT }],
  spans: [
    span({ spanId: "a0", endTs: null, phase: "S" }),
    span({ spanId: "g1", parentId: "a0", kind: Kind.generation, name: "LLM", usage: [10, 20, 30, 0], in: [[Part.user, blobHash(PROMPT)]] }),
    span({ spanId: "t1", parentId: "a0", kind: Kind.shell, name: "Shell", endTs: null, phase: "S" }),
  ],
};
/** Second write: Shell failed, the turn closed. */
const second: Batch = {
  traces: [trace],
  blobs: [],
  spans: [span({ spanId: "a0" }), span({ spanId: "t1", parentId: "a0", kind: Kind.shell, name: "Shell", level: LevelCode.ERROR, statusMsg: "exit 1" })],
};

describe("ui trace index", () => {
  it("reads only appended frames, upgrades S to F and tolerates a torn tail", async () => {
    const dir = mkdtempSync(join(tmpdir(), "atf-ui-"));
    const index = new TraceIndex(dir);
    assert.deepEqual(index.refresh(), [], "an empty directory has no traces");

    const sink = FileSink.forSession(dir, "cursor", "conv-1");
    await sink.write(first);
    assert.deepEqual(index.refresh(), [TRACE]);
    let s = index.list()[0]!;
    assert.equal(s.open, 2);
    assert.equal(s.endTs, null, "an open root means the turn is still running");
    assert.equal(s.tokens, 60);
    assert.deepEqual(index.refresh(), [], "nothing new, nothing re-read");

    appendFileSync(sink.path, Buffer.from([1, 2, 3])); // a frame being written right now
    assert.deepEqual(index.refresh(), [], "a torn tail is left for the next read");

    await sink.write(second); // FileSink cuts the torn bytes first, so the file is consistent again
    assert.deepEqual(index.refresh(), [TRACE]);
    s = index.list()[0]!;
    assert.equal(s.open, 0);
    assert.equal(s.endTs, 2_000);
    assert.equal(s.errors, 1);

    const detail = index.get(TRACE)!;
    assert.equal(detail.spans.length, 3);
    assert.equal(detail.blobs[blobHash(PROMPT)], PROMPT, "blob bodies referenced by spans are resolved");
    assert.equal(index.get("ffffffffffffffffffffffffffffffff"), undefined);
  });
});

describe("ui server", () => {
  it("serves the page, the trace API, and pushes an event when spans land", async () => {
    const dir = mkdtempSync(join(tmpdir(), "atf-ui-"));
    const server = await startUiServer({ fileDir: dir, port: 0, htmlPath: join(process.cwd(), "ui", "index.html"), pollMs: 50 });
    const controller = new AbortController();
    try {
      const page = await fetch(server.url + "/");
      assert.equal(page.status, 200);
      assert.match(await page.text(), /<title>Agent Trace<\/title>/);
      assert.deepEqual(((await (await fetch(server.url + "/api/traces")).json()) as { traces: unknown[] }).traces, []);
      assert.equal((await fetch(server.url + "/api/traces/..%2F..%2Fetc")).status, 400, "ids are validated");
      assert.equal((await fetch(server.url + "/api/traces", { method: "POST" })).status, 405);

      const events = await fetch(server.url + "/api/events", { signal: controller.signal });
      const reader = events.body!.getReader();
      const received = (async (): Promise<string> => {
        let text = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return text;
          text += new TextDecoder().decode(value);
          if (text.includes("data:")) return text;
        }
      })();
      await FileSink.forSession(dir, "cursor", "conv-1").write(first);
      const text = await received;
      assert.match(text, new RegExp(`data: \\{"traces":\\["${TRACE}"\\]\\}`));

      const list = (await (await fetch(server.url + "/api/traces")).json()) as { traces: Array<{ traceId: string }>; kinds: string[] };
      assert.equal(list.traces[0]!.traceId, TRACE);
      assert.equal(list.kinds[Kind.shell], "shell");
      const detail = (await (await fetch(`${server.url}/api/traces/${TRACE}`)).json()) as { spans: Span[] };
      assert.equal(detail.spans.length, 3);
    } finally {
      controller.abort();
      await server.close();
    }
  });
});

describe("GET /cli.tgz", () => {
  const html = join(process.cwd(), "ui", "index.html");

  it("serves the packed CLI (gzip, ETag, 304), packing once for concurrent requests", async () => {
    const dir = mkdtempSync(join(tmpdir(), "atf-ui-"));
    let packs = 0;
    const bytes = gzipSync(Buffer.from("package/package.json"));
    const tarball = cliTarball({
      packageRoot: process.cwd(),
      outDir: join(dir, "cli"),
      pack: async (_root, dest) => {
        packs++;
        await new Promise((r) => setTimeout(r, 30));
        const file = join(dest, "rotaengine-agent-trace-1.0.0.tgz");
        writeFileSync(file, bytes);
        return file;
      },
    });
    const server = await startUiServer({ fileDir: dir, port: 0, htmlPath: html, cliTarball: tarball });
    try {
      const [a, b] = await Promise.all([fetch(server.url + "/cli.tgz"), fetch(server.url + "/cli.tgz")]);
      assert.equal(a.status, 200);
      assert.equal(b.status, 200);
      assert.equal(packs, 1, "concurrent first requests share one pack");
      assert.equal(a.headers.get("content-type"), "application/gzip");
      assert.equal(a.headers.get("x-content-type-options"), "nosniff");
      assert.match(a.headers.get("content-disposition") ?? "", /rotaengine-agent-trace-1\.0\.0\.tgz/);
      assert.deepEqual(Buffer.from(await a.arrayBuffer()), bytes);
      await b.arrayBuffer();
      const etag = a.headers.get("etag")!;
      assert.match(etag, /^"[0-9a-f]{64}"$/);
      const again = await fetch(server.url + "/cli.tgz", { headers: { "if-none-match": etag } });
      assert.equal(again.status, 304);
      assert.equal(packs, 1);
    } finally {
      await server.close();
    }
  });

  it("503 when packing fails (and a later request retries); 404 when not enabled", async () => {
    const dir = mkdtempSync(join(tmpdir(), "atf-ui-"));
    let packs = 0;
    const tarball = cliTarball({
      packageRoot: process.cwd(),
      outDir: join(dir, "cli"),
      pack: async () => {
        packs++;
        throw new Error("npm missing");
      },
    });
    const server = await startUiServer({ fileDir: dir, port: 0, htmlPath: html, cliTarball: tarball });
    const plain = await startUiServer({ fileDir: dir, port: 0, htmlPath: html });
    try {
      const r = await fetch(server.url + "/cli.tgz");
      assert.equal(r.status, 503);
      assert.deepEqual(await r.json(), { error: "cli package unavailable" });
      assert.equal((await fetch(server.url + "/cli.tgz")).status, 503);
      assert.equal(packs, 2, "a failed pack is not cached");
      assert.equal((await fetch(plain.url + "/cli.tgz")).status, 404);
    } finally {
      await server.close();
      await plain.close();
    }
  });
});
