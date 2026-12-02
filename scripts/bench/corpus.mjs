/**
 * Deterministic synthetic Claude Code session, in the real transcript line format.
 *
 * It models what makes coding-agent traces big: a repository of source files that the
 * agent reads, greps, edits many times and tests against. The same seed always yields
 * the same session, byte for byte.
 */

/** @param {number} seed */
export function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo, hi) => lo + Math.floor(next() * (hi - lo + 1));
  const pick = (arr) => arr[Math.floor(next() * arr.length)];
  const chance = (p) => next() < p;
  /** Log-uniform integer: sizes in real repos are skewed. */
  const logInt = (lo, hi) => Math.round(Math.exp(Math.log(lo) + next() * (Math.log(hi) - Math.log(lo))));
  return { next, int, pick, chance, logInt };
}

const WORDS = (
  "user order cart item price total request response config token session cache store event handler value index result " +
  "error buffer stream record span trace batch queue worker client server route schema field entry node tree path file line " +
  "chunk hash key map list set count limit offset page query filter sort state status level mode flag option input output " +
  "payload header body message model agent tool call retry timeout delay deadline signal abort lock pool conn table row column " +
  "metric sample window rate budget cost usage tenant org account invoice product catalog stock payment refund ship address " +
  "region zone clock timer logger parser encoder decoder codec frame packet socket channel topic"
).split(" ");
const PROSE = (
  "the a to of and in is that it for this we should with on be as by can will not file test function change so now then " +
  "update fix check run looks like need because error passes failing type value return call handler first next also make " +
  "sure use instead keep add remove case edge when if there which code line still all"
).split(" ");
const TYPES = ["string", "number", "boolean", "unknown", "Promise<void>", "readonly string[]", "Record<string, unknown>"];

function ident(r) {
  const n = r.int(1, 3);
  let s = r.pick(WORDS);
  for (let i = 1; i < n; i++) {
    const w = r.pick(WORDS);
    s += w[0].toUpperCase() + w.slice(1);
  }
  return s;
}
const typeName = (r) => (r.chance(0.5) ? r.pick(TYPES) : ident(r).replace(/^./, (c) => c.toUpperCase()));
const pad = (depth) => "  ".repeat(depth);

function statement(r, depth) {
  const p = pad(depth);
  switch (r.int(0, 9)) {
    case 0: return `${p}const ${ident(r)} = ${ident(r)}(${ident(r)}, ${r.int(0, 999)});`;
    case 1: return `${p}const ${ident(r)}: ${typeName(r)} = ${ident(r)}.${ident(r)} ?? ${r.int(0, 64)};`;
    case 2: return `${p}${ident(r)}.${ident(r)}(${ident(r)}.${ident(r)}, "${r.pick(WORDS)}-${r.pick(WORDS)}");`;
    case 3: return `${p}if (!${ident(r)}) throw new ${typeName(r).replace(/[^A-Za-z]/g, "") || "Type"}Error(\`${r.pick(PROSE)} ${r.pick(WORDS)} \${${ident(r)}}\`);`;
    case 4: return `${p}await this.${ident(r)}.${ident(r)}({ ${ident(r)}, ${ident(r)}: ${r.int(1, 5000)} });`;
    case 5: return `${p}// ${Array.from({ length: r.int(4, 12) }, () => r.pick(PROSE)).join(" ")}`;
    case 6: return `${p}${ident(r)} += ${ident(r)}.length * ${r.int(2, 16)};`;
    case 7: return `${p}const { ${ident(r)}, ${ident(r)} } = ${ident(r)};`;
    case 8: return `${p}log.${r.pick(["debug", "info", "warn"])}("${r.pick(WORDS)} ${r.pick(PROSE)}", { ${ident(r)} });`;
    default: return `${p}return ${ident(r)}.${ident(r)}(${ident(r)});`;
  }
}

function block(r, depth, budget) {
  const out = [];
  while (budget > 0) {
    if (depth < 4 && r.chance(0.18)) {
      const head = r.pick([`if (${ident(r)}.${ident(r)} > ${r.int(0, 100)}) {`, `for (const ${ident(r)} of ${ident(r)}) {`, `try {`, `while (${ident(r)}.length > 0) {`]);
      out.push(pad(depth) + head);
      const inner = block(r, depth + 1, r.int(1, Math.min(8, budget)));
      out.push(...inner, pad(depth) + "}");
      budget -= inner.length + 2;
    } else {
      out.push(statement(r, depth));
      budget--;
    }
  }
  return out;
}

/** One source file, roughly `bytes` long. */
export function sourceFile(r, bytes) {
  const lines = [];
  for (let i = r.int(3, 10); i > 0; i--) lines.push(`import { ${ident(r)}, ${ident(r)} } from "./${r.pick(WORDS)}.js";`);
  lines.push("");
  let size = lines.join("\n").length;
  while (size < bytes) {
    const fn = [`export ${r.chance(0.3) ? "async " : ""}function ${ident(r)}(${ident(r)}: ${typeName(r)}, ${ident(r)}: ${typeName(r)}): ${typeName(r)} {`, ...block(r, 1, r.int(4, 30)), "}", ""];
    lines.push(...fn);
    size += fn.join("\n").length + 1;
  }
  return lines;
}

const prose = (r, lo, hi) => {
  const words = [];
  for (let n = r.int(lo, hi); n > 0; n--) words.push(r.pick(PROSE));
  const s = words.join(" ");
  return s[0].toUpperCase() + s.slice(1) + ".";
};

/** Claude Code's Read rendering: right-aligned line number and an arrow. */
export const catN = (lines, start) => lines.map((l, i) => `${String(start + i).padStart(6)}→${l}`).join("\n");

function uuid(r) {
  const h = () => Math.floor(r.next() * 0x10000).toString(16).padStart(4, "0");
  return `${h()}${h()}-${h()}-${h()}-${h()}-${h()}${h()}${h()}`;
}

/**
 * @param {{ seed: number, prompts: number, tools: number, files: number }} opts
 * @returns {{ lines: object[], hooks: { prompt: number, index: number, closing: boolean }[], promptStarts: number[], sessionId: string }}
 */
export function generateSession(opts) {
  const r = rng(opts.seed);
  const sessionId = uuid(r);
  const cwd = "/home/dev/shop-api";
  const files = new Map();
  for (let i = 0; i < opts.files; i++) files.set(`src/${r.pick(WORDS)}/${ident(r)}.ts`, sourceFile(r, r.logInt(2_000, 60_000)));
  const paths = [...files.keys()];
  const tests = Array.from({ length: 220 }, () => `${r.pick(WORDS)} ${prose(r, 3, 7).toLowerCase().slice(0, -1)}`);

  const lines = [];
  const hooks = [];
  const promptStarts = [];
  let clock = Date.parse("2026-11-30T09:00:00.000Z");
  let parent = null;
  let cacheRead = 12_000;
  const push = (line) => {
    clock += r.int(200, 9_000);
    const id = uuid(r);
    lines.push({ parentUuid: parent, isSidechain: false, userType: "external", cwd, sessionId, version: "2.1.332", gitBranch: "main", ...line, uuid: id, timestamp: new Date(clock).toISOString() });
    parent = id;
    return lines.length - 1;
  };
  const assistant = (msgId, requestId, block, stop) => {
    cacheRead += r.int(300, 4_000);
    push({ type: "assistant", requestId, message: { id: msgId, type: "message", role: "assistant", model: "claude-opus-5-5", content: [block], stop_reason: stop, stop_sequence: null, usage: { input_tokens: r.int(1, 30), cache_creation_input_tokens: r.int(100, 6_000), cache_read_input_tokens: cacheRead, output_tokens: r.int(20, 1_500), service_tier: "standard" } } });
  };

  for (let p = 0; p < opts.prompts; p++) {
    const focus = Array.from({ length: r.int(2, 4) }, () => r.pick(paths));
    promptStarts.push(push({ type: "user", message: { role: "user", content: prose(r, 10, 70) } }));
    hooks.push({ prompt: p, index: lines.length - 1, closing: false });
    const steps = Math.max(3, Math.round(opts.tools * (0.4 + r.next() * 1.2)));
    for (let s = 0; s < steps; s++) {
      const msgId = `msg_${uuid(r).replace(/-/g, "")}`;
      const requestId = `req_${uuid(r).replace(/-/g, "")}`;
      if (r.chance(0.3)) assistant(msgId, requestId, { type: "thinking", thinking: prose(r, 40, 350), signature: "sig" + uuid(r).repeat(8) }, null);
      if (r.chance(0.2)) assistant(msgId, requestId, { type: "text", text: prose(r, 10, 60) }, null);
      const toolId = `toolu_${uuid(r).replace(/-/g, "")}`;
      const { name, input, content, result } = toolStep(r, files, paths, focus, tests);
      assistant(msgId, requestId, { type: "tool_use", id: toolId, name, input }, "tool_use");
      hooks.push({ prompt: p, index: lines.length - 1, closing: false });
      push({ type: "user", message: { role: "user", content: [{ tool_use_id: toolId, type: "tool_result", content }] }, toolUseResult: result });
      hooks.push({ prompt: p, index: lines.length - 1, closing: false });
    }
    assistant(`msg_${uuid(r).replace(/-/g, "")}`, `req_${uuid(r).replace(/-/g, "")}`, { type: "text", text: prose(r, 60, 400) }, "end_turn");
    push({ type: "system", subtype: "turn_duration", durationMs: r.int(20_000, 900_000), isMeta: false });
    hooks.push({ prompt: p, index: lines.length - 1, closing: true });
  }
  return { lines, hooks, promptStarts, sessionId };
}

function toolStep(r, files, paths, focus, tests) {
  const roll = r.next();
  if (roll < 0.27) {
    const path = r.chance(0.8) ? r.pick(focus) : r.pick(paths);
    const all = files.get(path);
    const windowed = all.length > 400 && r.chance(0.25);
    const start = windowed ? r.int(1, all.length - 200) : 1;
    const slice = windowed ? all.slice(start - 1, start - 1 + 200) : all;
    return {
      name: "Read",
      input: windowed ? { file_path: path, offset: start, limit: 200 } : { file_path: path },
      content: catN(slice, start),
      result: { type: "text", file: { filePath: path, content: slice.join("\n"), numLines: slice.length, startLine: start, totalLines: all.length } },
    };
  }
  if (roll < 0.6) {
    const path = r.pick(focus);
    const before = files.get(path);
    const at = r.int(12, Math.max(12, before.length - 8));
    const oldLines = before.slice(at, at + r.int(1, 6));
    const newLines = oldLines.map((l) => (r.chance(0.6) ? l.replace(/\b[a-z][A-Za-z]{3,}\b/, ident(r)) : r.chance(0.5) ? l : statement(r, (l.match(/^ */)?.[0].length ?? 2) / 2)));
    if (r.chance(0.3)) for (let k = r.int(1, 5); k > 0; k--) newLines.push(statement(r, 2));
    const after = [...before.slice(0, at), ...newLines, ...before.slice(at + oldLines.length)];
    files.set(path, after);
    const ctxStart = Math.max(0, at - 3);
    const patch = [...before.slice(ctxStart, at).map((l) => " " + l), ...oldLines.map((l) => "-" + l), ...newLines.map((l) => "+" + l), ...before.slice(at + oldLines.length, at + oldLines.length + 3).map((l) => " " + l)];
    const snipStart = Math.max(0, at - 4);
    const snippet = after.slice(snipStart, at + newLines.length + 4);
    return {
      name: "Edit",
      input: { file_path: path, old_string: oldLines.join("\n"), new_string: newLines.join("\n") },
      content: `The file ${path} has been updated. Here's the result of running \`cat -n\` on a snippet of the edited file:\n${catN(snippet, snipStart + 1)}`,
      result: { filePath: path, oldString: oldLines.join("\n"), newString: newLines.join("\n"), originalFile: before.join("\n"), structuredPatch: [{ oldStart: ctxStart + 1, oldLines: oldLines.length + 6, newStart: ctxStart + 1, newLines: newLines.length + 6, lines: patch }], userModified: false, replaceAll: false },
    };
  }
  if (roll < 0.75) {
    const needle = r.pick([...files.values()].flat().filter((l) => l.length > 20).slice(0, 4000)).match(/[a-z][A-Za-z]{4,}/)?.[0] ?? "value";
    const hits = [];
    const names = new Set();
    for (const [path, ls] of files) {
      ls.forEach((l, i) => {
        if (hits.length < 60 && l.includes(needle)) {
          hits.push(`${path}:${i + 1}:${l}`);
          names.add(path);
        }
      });
    }
    const out = hits.join("\n");
    return { name: "Grep", input: { pattern: needle, output_mode: "content", "-n": true }, content: out || "No matches found", result: { mode: "content", numFiles: names.size, filenames: [], content: out, numLines: hits.length } };
  }
  if (roll < 0.8) {
    const found = paths.filter(() => r.chance(0.4));
    return { name: "Glob", input: { pattern: "src/**/*.ts" }, content: found.join("\n"), result: { filenames: found, durationMs: r.int(5, 80), numFiles: found.length, truncated: false } };
  }
  const kind = r.next();
  let command;
  let stdout;
  if (kind < 0.55) {
    command = "npm test";
    const run = [];
    for (const t of tests) if (r.chance(0.85)) run.push(`✔ ${t} (${(r.next() * 40).toFixed(6)}ms)`);
    const failed = r.chance(0.35) ? r.int(1, 3) : 0;
    for (let f = 0; f < failed; f++) run.push(`✖ ${r.pick(tests)} (${(r.next() * 40).toFixed(6)}ms)`, `  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:`, `  ${r.int(0, 99)} !== ${r.int(0, 99)}`, `      at TestContext.<anonymous> (file:///home/dev/shop-api/dist/test/${r.pick(WORDS)}.test.js:${r.int(10, 400)}:${r.int(5, 30)})`);
    stdout = `> shop-api@1.4.0 test\n> npm run build && node --test\n\n${run.join("\n")}\nℹ tests ${run.length}\nℹ pass ${run.length - failed}\nℹ fail ${failed}\nℹ duration_ms ${(r.next() * 9000).toFixed(5)}`;
  } else if (kind < 0.7) {
    command = "npx tsc --noEmit";
    stdout = Array.from({ length: r.chance(0.5) ? 0 : r.int(1, 12) }, () => `src/${r.pick(WORDS)}/${ident(r)}.ts(${r.int(1, 900)},${r.int(1, 60)}): error TS${r.int(2300, 2800)}: ${prose(r, 6, 16)}`).join("\n");
  } else if (kind < 0.85) {
    command = "git status --short";
    stdout = paths.filter(() => r.chance(0.2)).map((p) => ` M ${p}`).join("\n");
  } else {
    command = "ls -la src";
    stdout = paths.map((p) => `-rw-r--r-- 1 dev dev ${String(files.get(p).join("\n").length).padStart(6)} Nov 30 09:${String(r.int(0, 59)).padStart(2, "0")} ${p}`).join("\n");
  }
  return { name: "Bash", input: { command, description: prose(r, 3, 8) }, content: stdout || "(no output)", result: { stdout, stderr: "", interrupted: false, isImage: false } };
}
