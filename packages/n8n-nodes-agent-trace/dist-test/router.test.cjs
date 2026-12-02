"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));

// test/router.test.ts
var import_strict = __toESM(require("node:assert/strict"));
var import_node_fs7 = require("node:fs");
var import_node_os3 = require("node:os");
var import_node_path7 = require("node:path");
var import_node_test = require("node:test");

// ../../src/sdk/tracer.ts
var import_node_crypto3 = require("node:crypto");

// ../../src/core/config.ts
var import_node_fs = require("node:fs");
var import_node_os = require("node:os");
var import_node_path = require("node:path");
var DEFAULT_PG_URL = "postgres://atf:atf@127.0.0.1:5433/atf";
function agentTraceHome() {
  return process.env.AGENT_TRACE_HOME ?? (0, import_node_path.join)((0, import_node_os.homedir)(), ".agent-trace");
}
function readJson(path) {
  try {
    const parsed = JSON.parse((0, import_node_fs.readFileSync)(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}
function text(...candidates) {
  for (const c of candidates) if (typeof c === "string" && c.trim() !== "") return c.trim();
  return void 0;
}
function parseSinks(value) {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  const out = raw.map((v) => String(v).trim()).filter((v) => v === "file" || v === "timescale");
  return out.length > 0 ? [...new Set(out)] : ["file"];
}
function loadConfig() {
  const home = agentTraceHome();
  const own = readJson((0, import_node_path.join)(home, "config.json"));
  const env = process.env;
  const mode = text(env.AGENT_TRACE_MODE, own.mode) === "stream" ? "stream" : "stop";
  const sinks = parseSinks(text(env.AGENT_TRACE_SINK) ?? own.sink);
  const cfg = {
    enabled: !(env.AGENT_TRACE_DISABLED === "1" || own.enabled === false),
    mode,
    sinks,
    fileDir: text(env.AGENT_TRACE_FILE_DIR, own.fileDir) ?? (0, import_node_path.join)(home, "traces"),
    home
  };
  const pgUrl = text(env.AGENT_TRACE_PG_URL, own.pgUrl) ?? (sinks.includes("timescale") ? DEFAULT_PG_URL : void 0);
  if (pgUrl) cfg.pgUrl = pgUrl;
  return cfg;
}

// ../../src/core/model.ts
function emptyUsage() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}
function addUsage(a, b) {
  if (!b) return a;
  return { input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite };
}
function newToolCall(init) {
  return { open: false, sources: [], subagents: [], extra: {}, ...init };
}

// ../../src/identity.ts
var import_node_fs2 = require("node:fs");
var import_node_os2 = require("node:os");
var import_node_path2 = require("node:path");

// ../../src/format/atf.ts
var import_node_crypto = require("node:crypto");
var zlib = __toESM(require("node:zlib"), 1);
var ATF_VERSION = 1;
var Kind = {
  agent: 0,
  generation: 1,
  tool: 2,
  skill: 3,
  mcp: 4,
  shell: 5,
  file_edit: 6,
  file_read: 7,
  subagent: 8,
  event: 9
};
var KIND_NAMES = Object.keys(Kind);
var Part = {
  text: 0,
  thinking: 1,
  tool_call: 2,
  tool_result: 3,
  user: 4,
  attachment: 5,
  edit_diff: 6,
  raw: 7
};
var PART_NAMES = Object.keys(Part);
var TEXT_PARTS = /* @__PURE__ */ new Set([Part.text, Part.thinking, Part.user]);
var LevelCode = { DEFAULT: 0, WARNING: 1, ERROR: 2 };
var nullableStr = (v) => typeof v === "string" && v !== "" ? v : null;
function toIdentity(v) {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v;
  const id = { orgId: nullableStr(o.orgId), orgName: nullableStr(o.orgName), accountId: nullableStr(o.accountId), accountName: nullableStr(o.accountName) };
  return id.orgId || id.orgName || id.accountId || id.accountName ? id : null;
}
function blobHash(body) {
  return (0, import_node_crypto.createHash)("sha256").update(body).digest("hex").slice(0, 32);
}
function spanToRecord(s) {
  return ["s", s.ts, s.endTs, s.traceId, s.spanId, s.parentId, s.phase, s.kind, s.name, s.model, s.level, s.statusMsg, s.usage, s.in, s.out, s.attrs];
}
function traceToRecord(t) {
  return ["t", t.traceId, t.agent, t.sessionId, t.turn, t.cwd, t.userId, t.identity];
}
function blobToRecord(b) {
  return ["b", b.hash, b.body];
}
var AtfFormatError = class extends Error {
};
function recordToSpan(r) {
  if (r[0] !== "s" || r.length !== 16) throw new AtfFormatError(`not a span record (len ${r.length})`);
  const [, ts, endTs, traceId, spanId, parentId, phase, kind, name, model, level, statusMsg, usage, inRefs, outRefs, attrs] = r;
  return { ts, endTs, traceId, spanId, parentId, phase, kind, name, model, level, statusMsg, usage, in: inRefs, out: outRefs, attrs };
}
function recordToTrace(r) {
  if (r[0] !== "t" || r.length !== 7 && r.length !== 8) throw new AtfFormatError("not a trace record");
  const [, traceId, agent, sessionId, turn, cwd, userId] = r;
  return { traceId, agent, sessionId, turn, cwd, userId, identity: toIdentity(r[7]) };
}
function batchToRecords(batch) {
  return [...batch.traces.map(traceToRecord), ...batch.blobs.map(blobToRecord), ...batch.spans.map(spanToRecord)];
}
function recordsToBatch(records) {
  const traces = /* @__PURE__ */ new Map();
  const spans = /* @__PURE__ */ new Map();
  const blobs = /* @__PURE__ */ new Map();
  for (const r of records) {
    if (r[0] === "t") {
      const t = recordToTrace(r);
      traces.set(t.traceId, t);
    } else if (r[0] === "b") {
      const [, hash, body] = r;
      blobs.set(hash, { hash, body });
    } else if (r[0] === "s") {
      const s = recordToSpan(r);
      const key = `${s.traceId}/${s.spanId}`;
      const prev = spans.get(key);
      if (!prev || !(prev.phase === "F" && s.phase === "S")) spans.set(key, s);
    }
  }
  return { traces: [...traces.values()], spans: [...spans.values()], blobs: [...blobs.values()] };
}
var Codec = { none: 0, zstd: 1, gzip: 2 };
var HEADER_BYTES = 9;
var z = zlib;
var crcTable;
function crc32Fallback(buf) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 3988292384 ^ c >>> 1 : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 4294967295;
  for (const byte of buf) crc = crcTable[(crc ^ byte) & 255] ^ crc >>> 8;
  return (crc ^ 4294967295) >>> 0;
}
function crc32(buf) {
  return z.crc32 ? z.crc32(buf) >>> 0 : crc32Fallback(buf);
}
function preferredCodec() {
  return typeof z.zstdCompressSync === "function" ? Codec.zstd : Codec.gzip;
}
function compress(codec, raw) {
  if (codec === Codec.zstd && z.zstdCompressSync) return z.zstdCompressSync(raw);
  if (codec === Codec.gzip) return zlib.gzipSync(raw);
  return raw;
}
function decompress(codec, payload) {
  if (codec === Codec.none) return payload;
  if (codec === Codec.gzip) return zlib.gunzipSync(payload);
  if (codec === Codec.zstd) {
    if (!z.zstdDecompressSync) throw new AtfFormatError("zstd frame but this Node has no zstd support");
    return z.zstdDecompressSync(payload);
  }
  throw new AtfFormatError(`unknown codec ${codec}`);
}
function encodeFrame(records, codec = preferredCodec()) {
  const raw = Buffer.from(records.map((r) => JSON.stringify(r)).join("\n"), "utf8");
  const payload = compress(codec, raw);
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt32LE(payload.length, 0);
  header.writeUInt32LE(crc32(payload), 4);
  header.writeUInt8(codec, 8);
  return Buffer.concat([header, payload]);
}
function decodeFrames(buf) {
  const out = { records: [], frames: 0, corruptFrames: 0, tornBytes: 0 };
  let pos = 0;
  while (pos < buf.length) {
    if (buf.length - pos < HEADER_BYTES) {
      out.tornBytes = buf.length - pos;
      break;
    }
    const len = buf.readUInt32LE(pos);
    const crc = buf.readUInt32LE(pos + 4);
    const codec = buf.readUInt8(pos + 8);
    const start = pos + HEADER_BYTES;
    if (start + len > buf.length) {
      out.tornBytes = buf.length - pos;
      break;
    }
    const payload = buf.subarray(start, start + len);
    pos = start + len;
    if (crc32(payload) !== crc) {
      out.corruptFrames++;
      continue;
    }
    try {
      for (const line of decompress(codec, payload).toString("utf8").split("\n")) {
        if (!line) continue;
        const parsed = JSON.parse(line);
        if (Array.isArray(parsed)) out.records.push(parsed);
      }
      out.frames++;
    } catch {
      out.corruptFrames++;
    }
  }
  return out;
}

// ../../src/identity.ts
function claudeConfigPath(env = process.env, home = (0, import_node_os2.homedir)()) {
  const dir = env.CLAUDE_CONFIG_DIR;
  return dir ? (0, import_node_path2.join)(dir, ".claude.json") : (0, import_node_path2.join)(home, ".claude.json");
}
function claudeIdentityFrom(config) {
  if (config === null || typeof config !== "object") return null;
  const account = config.oauthAccount;
  if (account === null || typeof account !== "object") return null;
  const a = account;
  return toIdentity({ orgId: a.organizationUuid, orgName: a.organizationName, accountId: a.accountUuid, accountName: a.displayName ?? a.fullName });
}
function readClaudeIdentity(path = claudeConfigPath()) {
  try {
    return claudeIdentityFrom(JSON.parse((0, import_node_fs2.readFileSync)(path, "utf8")));
  } catch {
    return null;
  }
}
function envIdentity(env = process.env) {
  return toIdentity({ orgId: env.AGENT_TRACE_ORG_ID, orgName: env.AGENT_TRACE_ORG, accountId: env.AGENT_TRACE_ACCOUNT_ID, accountName: env.AGENT_TRACE_ACCOUNT });
}
function configIdentity(path) {
  try {
    return toIdentity(JSON.parse((0, import_node_fs2.readFileSync)(path, "utf8"))?.identity);
  } catch {
    return null;
  }
}
function resolveIdentity(env = process.env, profilePath = (0, import_node_path2.join)(env.AGENT_TRACE_HOME ?? (0, import_node_path2.join)((0, import_node_os2.homedir)(), ".agent-trace"), "config.json")) {
  const fromEnv = envIdentity(env);
  const saved = configIdentity(profilePath);
  if (!fromEnv && !saved) return readClaudeIdentity(claudeConfigPath(env));
  return toIdentity({
    orgId: fromEnv?.orgId ?? saved?.orgId,
    orgName: fromEnv?.orgName ?? saved?.orgName,
    accountId: fromEnv?.accountId ?? saved?.accountId,
    accountName: fromEnv?.accountName ?? saved?.accountName
  });
}

// ../../src/sdk/session.ts
var import_node_fs6 = require("node:fs");
var import_node_path6 = require("node:path");

// ../../src/core/store.ts
var import_node_fs3 = require("node:fs");
var import_node_path3 = require("node:path");

// ../../src/ship.ts
var KNOWN_BLOBS_MAX = 4096;
function emptyShipState() {
  return { traces: {}, spans: {}, blobs: [] };
}
function spanSignature(span) {
  return blobHash(JSON.stringify(spanToRecord(span)));
}
function diffProjection(proj, state) {
  const known = new Set(state.blobs);
  const blobsByHash = new Map(proj.blobs.map((b) => [b.hash, b]));
  const spans = [];
  const signatures = {};
  const needed = /* @__PURE__ */ new Set();
  for (const span of proj.spans) {
    const key = `${span.traceId}/${span.spanId}`;
    const sig = spanSignature(span);
    if (state.spans[key] === sig) continue;
    spans.push(span);
    signatures[key] = sig;
    for (const [, hash] of [...span.in, ...span.out]) if (!known.has(hash)) needed.add(hash);
  }
  const blobs = [...needed].map((h) => blobsByHash.get(h)).filter((b) => b !== void 0);
  const traces = state.traces[proj.trace.traceId] ? [] : [proj.trace];
  return { batch: { traces, spans, blobs }, signatures };
}
function isEmptyDiff(diff) {
  return diff.batch.spans.length === 0 && diff.batch.traces.length === 0 && diff.batch.blobs.length === 0;
}
function commitDiff(state, diff) {
  for (const t of diff.batch.traces) state.traces[t.traceId] = true;
  Object.assign(state.spans, diff.signatures);
  if (diff.batch.blobs.length > 0) {
    const fresh = new Set(diff.batch.blobs.map((b) => b.hash));
    state.blobs = [...state.blobs.filter((h) => !fresh.has(h)), ...fresh].slice(-KNOWN_BLOBS_MAX);
  }
  return state;
}
function forgetTrace(state, traceId) {
  const prefix = `${traceId}/`;
  for (const key of Object.keys(state.spans)) if (key.startsWith(prefix)) delete state.spans[key];
  delete state.traces[traceId];
}

// ../../src/core/store.ts
var LOCK_WAIT_MS = 5e3;
var LOCK_STALE_MS = 6e4;
function safeName(value) {
  return value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128) || "unknown";
}
var isRecord = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
var SessionStore = class {
  dir;
  constructor(home, agent, sessionId) {
    this.dir = (0, import_node_path3.join)(home, "sessions", agent, safeName(sessionId));
    (0, import_node_fs3.mkdirSync)(this.dir, { recursive: true });
  }
  appendEvent(event) {
    (0, import_node_fs3.appendFileSync)((0, import_node_path3.join)(this.dir, "events.jsonl"), `${JSON.stringify(event)}
`);
  }
  readEvents() {
    let raw;
    try {
      raw = (0, import_node_fs3.readFileSync)((0, import_node_path3.join)(this.dir, "events.jsonl"), "utf8");
    } catch {
      return [];
    }
    const out = [];
    for (const line of raw.split("\n")) {
      if (!line) continue;
      try {
        const parsed = JSON.parse(line);
        if (isRecord(parsed)) out.push(parsed);
      } catch {
      }
    }
    return out;
  }
  /** Replaces the event log with `keep` (events that belong to the next turn). */
  resetEvents(keep = []) {
    const target = (0, import_node_path3.join)(this.dir, "events.jsonl");
    if (keep.length === 0) {
      (0, import_node_fs3.rmSync)(target, { force: true });
      return;
    }
    const tmp = `${target}.${process.pid}.tmp`;
    (0, import_node_fs3.writeFileSync)(tmp, keep.map((e) => `${JSON.stringify(e)}
`).join(""));
    (0, import_node_fs3.renameSync)(tmp, target);
  }
  loadState() {
    try {
      const parsed = JSON.parse((0, import_node_fs3.readFileSync)((0, import_node_path3.join)(this.dir, "state.json"), "utf8"));
      if (!isRecord(parsed)) throw new Error("bad state");
      const ship = isRecord(parsed.ship) ? parsed.ship : emptyShipState();
      const state = {
        turnNumber: typeof parsed.turnNumber === "number" ? parsed.turnNumber : 0,
        turnStartOffset: typeof parsed.turnStartOffset === "number" ? parsed.turnStartOffset : 0,
        ship: { traces: isRecord(ship.traces) ? ship.traces : {}, spans: isRecord(ship.spans) ? ship.spans : {}, blobs: Array.isArray(ship.blobs) ? ship.blobs : [] }
      };
      if (isRecord(parsed.openTurn)) state.openTurn = parsed.openTurn;
      if (isRecord(parsed.session)) state.session = parsed.session;
      if ("identity" in parsed) state.identity = toIdentity(parsed.identity);
      return state;
    } catch {
      return { turnNumber: 0, turnStartOffset: 0, ship: emptyShipState() };
    }
  }
  saveState(state) {
    const target = (0, import_node_path3.join)(this.dir, "state.json");
    const tmp = `${target}.${process.pid}.tmp`;
    (0, import_node_fs3.writeFileSync)(tmp, JSON.stringify(state));
    (0, import_node_fs3.renameSync)(tmp, target);
  }
  async withLock(fn) {
    const lock = (0, import_node_path3.join)(this.dir, ".lock");
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (; ; ) {
      try {
        (0, import_node_fs3.mkdirSync)(lock);
        break;
      } catch {
        if (isStale(lock)) {
          (0, import_node_fs3.rmSync)(lock, { recursive: true, force: true });
          continue;
        }
        if (Date.now() > deadline) throw new Error(`session lock busy: ${this.dir}`);
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    try {
      return await fn();
    } finally {
      (0, import_node_fs3.rmSync)(lock, { recursive: true, force: true });
    }
  }
};
function isStale(path) {
  try {
    return Date.now() - (0, import_node_fs3.statSync)(path).mtimeMs > LOCK_STALE_MS;
  } catch {
    return true;
  }
}

// ../../src/deliver.ts
var import_node_fs5 = require("node:fs");
var import_node_path5 = require("node:path");

// ../../src/core/mask.ts
var SECRET_PATTERNS = [
  /\b(?:sk|pk)-lf-[0-9a-zA-Z-]{8,}\b/g,
  // Langfuse
  /\bsk-ant-[0-9A-Za-z_-]{16,}\b/g,
  // Anthropic
  /\bsk-(?:proj-)?[0-9A-Za-z_-]{20,}\b/g,
  // OpenAI-style
  /\bgh[pousr]_[0-9A-Za-z]{30,}\b/g,
  // GitHub
  /\bAKIA[0-9A-Z]{16}\b/g,
  // AWS access key id
  /\bxox[abprs]-[0-9A-Za-z-]{10,}\b/g,
  // Slack
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g
];
var REDACTED = "[REDACTED]";
var Masker = class {
  /** Number of secrets replaced so far. */
  count = 0;
  text(value) {
    let out = value;
    for (const re of SECRET_PATTERNS) {
      re.lastIndex = 0;
      if (!re.test(out)) continue;
      re.lastIndex = 0;
      out = out.replace(re, () => {
        this.count++;
        return REDACTED;
      });
    }
    return out;
  }
  /** Deep copy with every string (keys included) masked. */
  deep(value) {
    return this.walk(value);
  }
  walk(value) {
    if (typeof value === "string") return this.text(value);
    if (Array.isArray(value)) return value.map((v) => this.walk(v));
    if (value !== null && typeof value === "object") {
      const out = {};
      for (const [k, v] of Object.entries(value)) out[this.text(k)] = this.walk(v);
      return out;
    }
    return value;
  }
};

// ../../src/core/ids.ts
var import_node_crypto2 = require("node:crypto");
function sha256Hex(value) {
  return (0, import_node_crypto2.createHash)("sha256").update(value).digest("hex");
}
function traceIdFor(agent, sessionId, turnNumber) {
  return sha256Hex(`${agent}:${sessionId}:${turnNumber}`).slice(0, 32);
}
function spanIdFor(traceId, label) {
  return sha256Hex(`${traceId}:${label}`).slice(0, 16);
}

// ../../src/skills.ts
var READ_TOOLS = /* @__PURE__ */ new Set(["read", "readfile"]);
var SHELL_TOOLS = /* @__PURE__ */ new Set(["shell", "bash", "powershell"]);
var PATH_FIELDS = ["path", "file_path", "filePath", "target_file", "uri"];
var COMMAND_FIELDS = ["command", "cmd"];
var MAX_SKILL_NAME_LENGTH = 64;
var SKILL_ROOT = "(?:skills-cursor|skills)";
var SKILL_DOC = new RegExp(`(?:^|[\\\\/])${SKILL_ROOT}(?:[\\\\/][A-Za-z0-9._@+-]+)*[\\\\/]([A-Za-z0-9._@+-]+)[\\\\/]SKILL\\.md\\b`, "gi");
var SKILL_SCRIPT = new RegExp(`(?:^|[\\\\/])${SKILL_ROOT}(?:[\\\\/][A-Za-z0-9._@+-]+)*[\\\\/]([A-Za-z0-9._@+-]+)[\\\\/]scripts[\\\\/]`, "gi");
function collect(text3) {
  const names = [];
  for (const pattern of [SKILL_DOC, SKILL_SCRIPT]) {
    pattern.lastIndex = 0;
    for (const match of text3.matchAll(pattern)) {
      const name = match[1]?.trim() ?? "";
      if (name.length > 0 && name.length <= MAX_SKILL_NAME_LENGTH && !name.startsWith(".") && !names.includes(name)) names.push(name);
    }
  }
  return names;
}
function fieldText(input, fields) {
  if (typeof input === "string") return input;
  if (input === null || typeof input !== "object") return void 0;
  const record = input;
  const parts = [];
  for (const field of fields) {
    const value = record[field];
    if (typeof value === "string") parts.push(value);
    else if (Array.isArray(value)) parts.push(value.map((p) => typeof p === "string" ? p : JSON.stringify(p)).join(" "));
  }
  return parts.length > 0 ? parts.join("\n") : void 0;
}
function skillsForToolCall(call) {
  const name = call.name.toLowerCase();
  const fields = READ_TOOLS.has(name) ? PATH_FIELDS : SHELL_TOOLS.has(name) ? COMMAND_FIELDS : [];
  if (fields.length === 0) return [];
  const text3 = fieldText(call.input, fields);
  return text3 ? collect(text3) : [];
}

// ../../src/project.ts
var WARNING_FAILURES = /* @__PURE__ */ new Set(["incomplete", "permission_denied", "interrupt", "interrupted", "aborted", "cancelled"]);
var STATUS_MSG_MAX = 500;
var SHELL_NAMES = /^(shell|bash|powershell|run_terminal_cmd|terminal)$/i;
var EDIT_NAMES = /^(write|edit|multiedit|strreplace|str_replace|search_replace|notebookedit|apply_patch|delete|deletefile|edit_file)$/i;
var READ_NAMES = /^(read|readfile|read_file|notebookread)$/i;
var isRecord2 = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
var str = (v) => typeof v === "string" && v.length > 0 ? v : void 0;
function identifyTool(call) {
  const input = isRecord2(call.input) ? call.input : {};
  const skills = skillsForToolCall(call);
  if (/^skill$/i.test(call.name)) {
    const skill = str(input.skill) ?? str(input.command) ?? str(input.name);
    if (skill) return { kind: Kind.skill, name: `skill:${skill}`, skills: [skill] };
  }
  if (skills.length > 0) return { kind: Kind.skill, name: `skill:${skills.join(",")}`, skills };
  if (/^calldynamictool$/i.test(call.name)) {
    const server = str(input.server) ?? str(input.serverName) ?? str(input.server_name);
    const tool = str(input.toolName) ?? str(input.tool_name) ?? str(input.name);
    if (tool) return { kind: Kind.mcp, name: server ? `${server}.${tool}` : tool, skills, ...server ? { server } : {} };
  }
  const claudeMcp = /^mcp__(.+?)__(.+)$/.exec(call.name);
  if (claudeMcp) return { kind: Kind.mcp, name: `${claudeMcp[1]}.${claudeMcp[2]}`, skills, server: claudeMcp[1] };
  if (call.server) {
    const tool = call.name.replace(/^mcp[:_.-]+/i, "").replace(new RegExp(`^${escapeRe(call.server)}[:_.-]+`, "i"), "");
    return { kind: Kind.mcp, name: `${call.server}.${tool}`, skills, server: call.server };
  }
  if (SHELL_NAMES.test(call.name) || call.sources.includes("beforeShellExecution")) return { kind: Kind.shell, name: call.name, skills };
  if (call.edits !== void 0 || EDIT_NAMES.test(call.name)) return { kind: Kind.file_edit, name: call.name, skills };
  if (READ_NAMES.test(call.name) || call.sources.includes("beforeReadFile")) return { kind: Kind.file_read, name: call.name, skills };
  return { kind: Kind.tool, name: call.name, skills };
}
function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function toolLevel(call) {
  if (call.failure) {
    const warn = call.failure.interrupt === true || WARNING_FAILURES.has(call.failure.type ?? "");
    const msg = call.failure.message ?? call.failure.type ?? (warn ? "interrupted" : "failed");
    return { level: warn ? LevelCode.WARNING : LevelCode.ERROR, statusMsg: clipMsg(msg) };
  }
  if (call.errorText !== void 0) return { level: LevelCode.ERROR, statusMsg: clipMsg(call.errorText) };
  return { level: LevelCode.DEFAULT, statusMsg: null };
}
function clipMsg(s) {
  const line = s.trim();
  return line.length > STATUS_MSG_MAX ? `${line.slice(0, STATUS_MSG_MAX)}\u2026` : line;
}
var usageTuple = (u) => u ? [u.input, u.output, u.cacheRead, u.cacheWrite] : null;
var Projector = class {
  constructor(traceId, masker, closed) {
    this.traceId = traceId;
    this.masker = masker;
    this.closed = closed;
  }
  traceId;
  masker;
  closed;
  spans = [];
  blobs = /* @__PURE__ */ new Map();
  labels = /* @__PURE__ */ new Set();
  stats = { tools: 0, errors: 0, warnings: 0, maxLevel: LevelCode.DEFAULT, generations: 0, usage: emptyUsage(), kinds: {}, skills: [] };
  blobList() {
    return [...this.blobs.values()];
  }
  /** Content-addresses one value. Text parts store the string itself; others JSON. */
  ref(part, value) {
    if (value === void 0 || value === null || value === "") return void 0;
    const masked = this.masker.deep(value);
    const body = TEXT_PARTS.has(part) && typeof masked === "string" ? masked : JSON.stringify(masked);
    const effective = TEXT_PARTS.has(part) && typeof masked !== "string" ? Part.raw : part;
    const hash = blobHash(body);
    if (!this.blobs.has(hash)) this.blobs.set(hash, { hash, body });
    return [effective, hash];
  }
  refs(...items) {
    const out = [];
    for (const [part, value] of items) {
      const r = this.ref(part, value);
      if (r) out.push(r);
    }
    return out;
  }
  attrs(value) {
    const out = {};
    for (const [k, v] of Object.entries(value)) if (v !== void 0 && !(isRecord2(v) && Object.keys(v).length === 0) && !(Array.isArray(v) && v.length === 0)) out[k] = v;
    return this.masker.deep(out);
  }
  /** Unique label → span id. Repeated labels (same tool id reused) get a `#n` suffix in order. */
  id(label) {
    let unique = label;
    for (let n = 2; this.labels.has(unique); n++) unique = `${label}#${n}`;
    this.labels.add(unique);
    return spanIdFor(this.traceId, unique);
  }
  push(span) {
    this.spans.push({ traceId: this.traceId, ...span });
  }
  messageParts(messages) {
    const out = [];
    for (const m of messages) {
      let r;
      if (m.role === "user" && typeof m.content === "string") r = this.ref(Part.user, m.content);
      else if (m.role === "tool") r = this.ref(Part.tool_result, m.content);
      else r = this.ref(Part.raw, m);
      if (r) out.push(r);
    }
    return out;
  }
  outputParts(gen) {
    const out = [];
    for (const t of gen.thinking) {
      const r = this.ref(Part.thinking, t);
      if (r) out.push(r);
    }
    const content = gen.output.content;
    const blocks = Array.isArray(content) ? content : content === void 0 || content === "" ? [] : [{ type: "text", text: content }];
    for (const b of blocks) {
      let r;
      if (isRecord2(b) && b.type === "text" && typeof b.text === "string") r = this.ref(Part.text, b.text);
      else if (isRecord2(b) && b.type === "tool_use") r = this.ref(Part.tool_call, b);
      else r = this.ref(Part.raw, b);
      if (r) out.push(r);
    }
    return out;
  }
  generation(gen, parentId, label, name) {
    this.stats.generations++;
    if (gen.usage) this.stats.usage = addUsage(this.stats.usage, gen.usage);
    const spanId = this.id(label);
    this.push({
      ts: gen.startMs,
      endTs: gen.endMs,
      spanId,
      parentId,
      phase: "F",
      kind: Kind.generation,
      name,
      model: gen.model ?? null,
      level: LevelCode.DEFAULT,
      statusMsg: null,
      usage: usageTuple(gen.usage),
      in: this.messageParts(gen.input),
      out: this.outputParts(gen),
      attrs: this.attrs({ request_id: gen.requestId, thinking_count: gen.thinking.length || void 0, ...gen.extra })
    });
  }
  tool(call, parentId, scope) {
    const ident = identifyTool(call);
    const { level, statusMsg } = toolLevel(call);
    this.stats.tools++;
    this.stats.kinds[ident.name] = (this.stats.kinds[ident.name] ?? 0) + 1;
    for (const s of ident.skills) if (!this.stats.skills.includes(s)) this.stats.skills.push(s);
    if (level === LevelCode.ERROR) this.stats.errors++;
    if (level === LevelCode.WARNING) this.stats.warnings++;
    if (level > this.stats.maxLevel) this.stats.maxLevel = level;
    const label = call.id ? `${scope}tool:${call.id}:${call.name}` : `${scope}tool:${call.name}:${call.startMs}`;
    const spanId = this.id(label);
    const open = call.open && !this.closed;
    this.push({
      ts: call.startMs,
      endTs: open ? null : call.endMs,
      spanId,
      parentId,
      phase: open ? "S" : "F",
      kind: ident.kind,
      name: ident.name,
      model: null,
      level,
      statusMsg,
      usage: null,
      in: this.refs([Part.tool_call, call.input]),
      out: this.refs([typeof call.output === "string" ? Part.text : Part.tool_result, call.output], [Part.edit_diff, call.edits]),
      attrs: this.attrs({
        tool: call.name,
        tool_use_id: call.id,
        server: ident.server ?? call.server,
        skills: ident.skills,
        cwd: call.cwd,
        sandbox: call.sandbox,
        duration_ms: call.durationMs,
        failure: call.failure,
        error: call.errorText !== void 0 ? true : void 0,
        sources: call.sources,
        ...call.extra
      })
    });
    call.subagents.forEach((run, k) => this.subagent(run, spanId, `${label}/sub:${run.id ?? k}/`));
  }
  subagent(run, parentId, scope) {
    const spanId = this.id(`${scope}run`);
    const running = !this.closed && (run.missingStop === true || run.status === "running");
    const failed = run.status === "error" || run.status === "failed";
    const level = failed ? LevelCode.ERROR : this.closed && run.missingStop ? LevelCode.WARNING : LevelCode.DEFAULT;
    if (level > this.stats.maxLevel) this.stats.maxLevel = level;
    this.push({
      ts: run.startMs,
      endTs: running ? null : run.endMs,
      spanId,
      parentId,
      phase: running ? "S" : "F",
      kind: Kind.subagent,
      name: run.name,
      model: run.model ?? null,
      level,
      statusMsg: failed ? run.status ?? null : this.closed && run.missingStop ? "subagentStop not observed" : null,
      usage: null,
      in: this.refs([Part.user, run.task]),
      out: this.refs([Part.text, run.output]),
      attrs: this.attrs({ subagent_id: run.id, type: run.type, description: run.description, status: run.status, missing_stop: run.missingStop || void 0, ...run.extra })
    });
    run.generations.forEach((gen, i) => {
      this.generation(gen, spanId, `${scope}gen:${gen.requestId ?? i}`, "LLM Subagent");
      gen.toolCalls.forEach((call) => this.tool(call, spanId, scope));
    });
  }
};
function projectTurn(turn, masker = new Masker()) {
  const traceId = traceIdFor(turn.agent, turn.sessionId, turn.turnNumber);
  const p = new Projector(traceId, masker, turn.closed);
  const rootId = p.id("root");
  turn.generations.forEach((gen, i) => {
    p.generation(gen, rootId, `gen:${gen.requestId ?? i}`, "LLM");
    gen.toolCalls.forEach((call) => p.tool(call, rootId, ""));
  });
  turn.subagents.forEach((run, k) => p.subagent(run, rootId, `sub:orphan:${run.id ?? k}/`));
  turn.compactions.forEach((c, i) => {
    p.push({
      ts: c.ts,
      endTs: c.ts,
      spanId: p.id(`compact:${i}`),
      parentId: rootId,
      phase: "F",
      kind: Kind.event,
      name: "Context compaction",
      model: null,
      level: LevelCode.DEFAULT,
      statusMsg: null,
      usage: null,
      in: [],
      out: [],
      attrs: p.attrs({ trigger: c.trigger, ...c.detail })
    });
  });
  const loud = turn.events.filter((e) => !e.quiet);
  loud.forEach((e, i) => {
    p.push({
      ts: e.ts,
      endTs: e.ts,
      spanId: p.id(`event:${i}`),
      parentId: rootId,
      phase: "F",
      kind: Kind.event,
      name: e.name,
      model: null,
      level: /error/i.test(e.name) ? LevelCode.WARNING : LevelCode.DEFAULT,
      statusMsg: null,
      usage: null,
      in: [],
      out: [],
      attrs: p.attrs(e.detail)
    });
  });
  const quiet = turn.events.filter((e) => e.quiet);
  const s = p.stats;
  const usage = s.generations > 0 && (s.usage.input || s.usage.output || s.usage.cacheRead || s.usage.cacheWrite) ? s.usage : turn.usage;
  const rootUsage = turn.usage && !(s.usage.input || s.usage.output || s.usage.cacheRead || s.usage.cacheWrite) ? turn.usage : void 0;
  const root = {
    ts: turn.startMs,
    endTs: turn.closed ? turn.endMs : null,
    traceId,
    spanId: rootId,
    parentId: null,
    phase: turn.closed ? "F" : "S",
    kind: Kind.agent,
    name: `Turn #${turn.turnNumber}`,
    model: turn.model ?? null,
    level: s.maxLevel,
    statusMsg: turn.status === "completed" || turn.status === "running" ? null : turn.status,
    // Only agent-reported totals live here (Cursor without per-response usage); otherwise usage sits on generations, never summed twice.
    usage: usageTuple(rootUsage),
    in: p.refs([Part.user, turn.userPrompt], [Part.attachment, turn.attachments.length ? turn.attachments : void 0], [Part.raw, quiet.length ? quiet : void 0]),
    out: p.refs([Part.text, turn.finalOutput]),
    attrs: p.attrs({
      atf: ATF_VERSION,
      status: turn.status,
      closed_by: turn.closedBy,
      generation_count: s.generations,
      tool_call_count: s.tools,
      tool_error_count: s.errors,
      tool_warning_count: s.warnings,
      max_tool_level: s.maxLevel,
      tool_names: s.kinds,
      skills: s.skills,
      usage_total: usage ? [usage.input, usage.output, usage.cacheRead, usage.cacheWrite] : void 0,
      ...turn.metadata
    })
  };
  root.attrs.masked = masker.count || void 0;
  if (root.attrs.masked === void 0) delete root.attrs.masked;
  return {
    trace: { traceId, agent: turn.agent, sessionId: turn.sessionId, turn: turn.turnNumber, cwd: turn.cwd ?? null, userId: turn.userId ?? null, identity: turn.identity ?? null },
    spans: [root, ...p.spans],
    blobs: p.blobList(),
    masked: masker.count
  };
}

// ../../src/sinks/file.ts
var import_node_fs4 = require("node:fs");
var import_node_path4 = require("node:path");
var HEADER_BYTES2 = 9;
var FileSink = class _FileSink {
  constructor(path) {
    this.path = path;
  }
  path;
  name = "file";
  static forSession(dir, agent, sessionId) {
    const safe = sessionId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128) || "unknown";
    return new _FileSink((0, import_node_path4.join)(dir, `${agent}-${safe}.atf`));
  }
  async write(batch) {
    const records = batchToRecords(batch);
    if (records.length === 0) return;
    const frame = encodeFrame(records);
    (0, import_node_fs4.mkdirSync)((0, import_node_path4.dirname)(this.path), { recursive: true });
    const fd = (0, import_node_fs4.openSync)(this.path, import_node_fs4.constants.O_RDWR | import_node_fs4.constants.O_CREAT);
    try {
      const size = (0, import_node_fs4.fstatSync)(fd).size;
      const end = lastCompleteFrameEnd(fd, size);
      if (end !== size) (0, import_node_fs4.ftruncateSync)(fd, end);
      let written = 0;
      try {
        while (written < frame.length) written += (0, import_node_fs4.writeSync)(fd, frame, written, frame.length - written, end + written);
      } catch (err) {
        (0, import_node_fs4.ftruncateSync)(fd, end);
        throw err;
      }
    } finally {
      (0, import_node_fs4.closeSync)(fd);
    }
  }
  async close() {
  }
};
function lastCompleteFrameEnd(fd, size) {
  const header = Buffer.alloc(HEADER_BYTES2);
  let pos = 0;
  while (pos + HEADER_BYTES2 <= size) {
    if ((0, import_node_fs4.readSync)(fd, header, 0, HEADER_BYTES2, pos) !== HEADER_BYTES2) break;
    const next = pos + HEADER_BYTES2 + header.readUInt32LE(0);
    if (next > size) break;
    pos = next;
  }
  return pos;
}

// ../../src/sinks/sink.ts
var FanoutSink = class {
  constructor(sinks) {
    this.sinks = sinks;
    this.name = sinks.map((s) => s.name).join("+");
  }
  sinks;
  name;
  async write(batch) {
    const results = await Promise.allSettled(this.sinks.map((s) => s.write(batch)));
    const failed = results.flatMap((r, i) => r.status === "rejected" ? [`${this.sinks[i].name}: ${errorText(r.reason)}`] : []);
    if (failed.length > 0) throw new SinkError(failed.join("; "));
  }
  async close() {
    await Promise.allSettled(this.sinks.map((s) => s.close()));
  }
};
var SinkError = class extends Error {
};
function errorText(err) {
  return err instanceof Error ? err.message : String(err);
}

// ../../src/sinks/schema.ts
var SCHEMA_SQL = String.raw`
CREATE EXTENSION IF NOT EXISTS timescaledb;
CREATE SCHEMA IF NOT EXISTS atf;

CREATE TABLE IF NOT EXISTS atf.traces (
  trace_id   uuid PRIMARY KEY,
  agent      text NOT NULL,
  session_id text NOT NULL,
  turn       integer NOT NULL,
  cwd        text,
  user_id    text,
  identity   jsonb,
  first_seen timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE atf.traces ADD COLUMN IF NOT EXISTS identity jsonb;
CREATE INDEX IF NOT EXISTS traces_session_idx ON atf.traces (agent, session_id, turn);

CREATE TABLE IF NOT EXISTS atf.blobs (
  hash bytea PRIMARY KEY,
  body bytea NOT NULL
);
ALTER TABLE atf.blobs ALTER COLUMN body SET COMPRESSION lz4;

CREATE TABLE IF NOT EXISTS atf.spans_raw (
  ts              timestamptz NOT NULL,
  end_ts          timestamptz,
  trace_id        uuid NOT NULL,
  span_id         bigint NOT NULL,
  parent_id       bigint,
  phase           "char" NOT NULL,
  kind            smallint NOT NULL,
  name            text NOT NULL,
  model           text,
  level           smallint NOT NULL DEFAULT 0,
  status_msg      text,
  tok_in          bigint,
  tok_out         bigint,
  tok_cache_read  bigint,
  tok_cache_write bigint,
  in_parts        smallint[] NOT NULL DEFAULT '{}',
  in_refs         bytea[] NOT NULL DEFAULT '{}',
  out_parts       smallint[] NOT NULL DEFAULT '{}',
  out_refs        bytea[] NOT NULL DEFAULT '{}',
  attrs           jsonb NOT NULL DEFAULT '{}'
);
SELECT create_hypertable('atf.spans_raw', by_range('ts', INTERVAL '1 day'), if_not_exists => TRUE);
CREATE UNIQUE INDEX IF NOT EXISTS spans_raw_key ON atf.spans_raw (trace_id, span_id, phase, ts);
CREATE INDEX IF NOT EXISTS spans_raw_kind_idx ON atf.spans_raw (kind, ts DESC);

ALTER TABLE atf.spans_raw SET (
  timescaledb.compress,
  timescaledb.compress_orderby = 'trace_id, span_id, phase, ts'
);
SELECT add_compression_policy('atf.spans_raw', INTERVAL '7 days', if_not_exists => TRUE);

CREATE OR REPLACE FUNCTION atf.hex_id(bigint) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$ SELECT lpad(to_hex($1), 16, '0') $$;

CREATE OR REPLACE VIEW atf.spans AS
SELECT DISTINCT ON (trace_id, span_id) *
FROM atf.spans_raw
ORDER BY trace_id, span_id, (phase = 'F') DESC, ts DESC;

CREATE OR REPLACE FUNCTION atf.trace_tree(p_trace uuid)
RETURNS TABLE (
  depth int, span_id text, parent_id text, phase "char", kind smallint, name text, model text,
  level smallint, status_msg text, ts timestamptz, duration_ms double precision,
  tok_in bigint, tok_out bigint, tok_cache_read bigint, tok_cache_write bigint
)
LANGUAGE sql STABLE AS $$
  WITH RECURSIVE s AS (
    SELECT * FROM atf.spans WHERE trace_id = p_trace
  ), tree AS (
    SELECT s.*, 0 AS depth, ARRAY[s.ts::text || s.span_id::text] AS path
    FROM s WHERE s.parent_id IS NULL
    UNION ALL
    SELECT c.*, t.depth + 1, t.path || (c.ts::text || c.span_id::text)
    FROM s c JOIN tree t ON c.parent_id = t.span_id
  )
  SELECT depth, atf.hex_id(span_id), atf.hex_id(parent_id), phase, kind, name, model, level, status_msg, ts,
         EXTRACT(EPOCH FROM (end_ts - ts)) * 1000, tok_in, tok_out, tok_cache_read, tok_cache_write
  FROM tree ORDER BY path
$$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM timescaledb_information.continuous_aggregates
                 WHERE view_schema = 'atf' AND view_name = 'usage_hourly') THEN
    EXECUTE $q$
      CREATE MATERIALIZED VIEW atf.usage_hourly WITH (timescaledb.continuous) AS
      SELECT time_bucket(INTERVAL '1 hour', ts) AS bucket, model,
             count(*) AS generations,
             sum(tok_in) AS tok_in, sum(tok_out) AS tok_out,
             sum(tok_cache_read) AS tok_cache_read, sum(tok_cache_write) AS tok_cache_write
      FROM atf.spans_raw
      WHERE phase = 'F' AND kind = 1
      GROUP BY bucket, model
      WITH NO DATA
    $q$;
    PERFORM add_continuous_aggregate_policy('atf.usage_hourly',
      start_offset => INTERVAL '30 days', end_offset => INTERVAL '1 minute', schedule_interval => INTERVAL '5 minutes');
  END IF;
END $$;
`;

// ../../src/sinks/timescale.ts
var CONNECT_TIMEOUT_MS = 3e3;
var STATEMENT_TIMEOUT_MS = 2e4;
var INSERT_SQL = String.raw`
WITH tr AS (
  INSERT INTO atf.traces (trace_id, agent, session_id, turn, cwd, user_id, identity)
  SELECT DISTINCT ON (e->>1) (e->>1)::uuid, e->>2, e->>3, (e->>4)::int, e->>5, e->>6, NULLIF(e->7, 'null'::jsonb)
  FROM jsonb_array_elements($1::jsonb) e
  ON CONFLICT (trace_id) DO UPDATE SET identity = COALESCE(atf.traces.identity, EXCLUDED.identity)
  RETURNING 1
), bl AS (
  INSERT INTO atf.blobs (hash, body)
  SELECT DISTINCT ON (h) decode(h, 'hex'), b
  FROM unnest($2::text[], $3::bytea[]) AS x(h, b)
  ON CONFLICT (hash) DO NOTHING
  RETURNING 1
), sp AS (
  INSERT INTO atf.spans_raw (ts, end_ts, trace_id, span_id, parent_id, phase, kind, name, model, level, status_msg,
                             tok_in, tok_out, tok_cache_read, tok_cache_write, in_parts, in_refs, out_parts, out_refs, attrs)
  SELECT to_timestamp((e->>1)::double precision / 1000),
         to_timestamp((e->>2)::double precision / 1000),
         (e->>3)::uuid,
         ('x' || (e->>4))::bit(64)::bigint,
         CASE WHEN e->>5 IS NULL THEN NULL ELSE ('x' || (e->>5))::bit(64)::bigint END,
         (e->>6)::"char", (e->>7)::smallint, e->>8, e->>9, (e->>10)::smallint, e->>11,
         (e->12->>0)::bigint, (e->12->>1)::bigint, (e->12->>2)::bigint, (e->12->>3)::bigint,
         ARRAY(SELECT (p->>0)::smallint FROM jsonb_array_elements(e->13) WITH ORDINALITY AS a(p, i) ORDER BY i),
         ARRAY(SELECT decode(p->>1, 'hex') FROM jsonb_array_elements(e->13) WITH ORDINALITY AS a(p, i) ORDER BY i),
         ARRAY(SELECT (p->>0)::smallint FROM jsonb_array_elements(e->14) WITH ORDINALITY AS a(p, i) ORDER BY i),
         ARRAY(SELECT decode(p->>1, 'hex') FROM jsonb_array_elements(e->14) WITH ORDINALITY AS a(p, i) ORDER BY i),
         e->15
  FROM jsonb_array_elements($4::jsonb) e
  ON CONFLICT (trace_id, span_id, phase, ts) DO UPDATE SET
    end_ts = EXCLUDED.end_ts, parent_id = EXCLUDED.parent_id, kind = EXCLUDED.kind, name = EXCLUDED.name,
    model = EXCLUDED.model, level = EXCLUDED.level, status_msg = EXCLUDED.status_msg,
    tok_in = EXCLUDED.tok_in, tok_out = EXCLUDED.tok_out, tok_cache_read = EXCLUDED.tok_cache_read,
    tok_cache_write = EXCLUDED.tok_cache_write, in_parts = EXCLUDED.in_parts, in_refs = EXCLUDED.in_refs,
    out_parts = EXCLUDED.out_parts, out_refs = EXCLUDED.out_refs, attrs = EXCLUDED.attrs
  RETURNING 1
)
SELECT (SELECT count(*) FROM tr) AS traces, (SELECT count(*) FROM bl) AS blobs, (SELECT count(*) FROM sp) AS spans`;
function jsonbSafe(value) {
  const text3 = JSON.stringify(value);
  if (!text3.includes("\\u0000")) return { text: text3, replaced: false };
  return { text: text3.replace(/(?<!\\)((?:\\\\)*)\\u0000/g, "$1\\ufffd"), replaced: true };
}
async function loadPg() {
  try {
    const mod = await import("pg");
    const ctor = mod.default?.Client ?? mod.Client;
    if (!ctor) throw new Error("pg module has no Client export");
    return ctor;
  } catch (err) {
    throw new Error(`the timescale sink needs the 'pg' package (${err instanceof Error ? err.message : String(err)})`);
  }
}
function redact(err, pgUrl) {
  let msg = err instanceof Error ? err.message : String(err);
  msg = msg.split(pgUrl).join("<pgUrl>");
  try {
    const pw = decodeURIComponent(new URL(pgUrl).password);
    if (pw) msg = msg.split(pw).join("***");
  } catch {
  }
  return new Error(msg);
}
var TimescaleSink = class {
  constructor(pgUrl) {
    this.pgUrl = pgUrl;
  }
  pgUrl;
  name = "timescale";
  client;
  async connection() {
    if (this.client) return this.client;
    const Client = await loadPg();
    const client = new Client({ connectionString: this.pgUrl, connectionTimeoutMillis: CONNECT_TIMEOUT_MS, statement_timeout: STATEMENT_TIMEOUT_MS });
    try {
      await client.connect();
    } catch (err) {
      throw redact(err, this.pgUrl);
    }
    this.client = client;
    return client;
  }
  async write(batch) {
    if (batch.traces.length === 0 && batch.spans.length === 0 && batch.blobs.length === 0) return;
    const spans = batch.spans.map((s) => {
      const rec = spanToRecord(s);
      const safe = jsonbSafe(rec);
      if (!safe.replaced) return rec;
      const fixed = JSON.parse(safe.text);
      fixed[15] = { ...fixed[15], _nul: true };
      return fixed;
    });
    const traces = batch.traces.map((t) => traceToRecord(t));
    const client = await this.connection();
    try {
      await client.query(INSERT_SQL, [
        jsonbSafe(traces).text,
        batch.blobs.map((b) => b.hash),
        batch.blobs.map((b) => Buffer.from(b.body, "utf8")),
        JSON.stringify(spans)
      ]);
    } catch (err) {
      throw redact(err, this.pgUrl);
    }
  }
  async init() {
    const client = await this.connection();
    try {
      await client.query(SCHEMA_SQL);
    } catch (err) {
      throw redact(err, this.pgUrl);
    }
  }
  async query(text3, values = []) {
    const client = await this.connection();
    try {
      return (await client.query(text3, values)).rows;
    } catch (err) {
      throw redact(err, this.pgUrl);
    }
  }
  async close() {
    const client = this.client;
    this.client = void 0;
    if (client) await client.end().catch(() => void 0);
  }
};

// ../../src/deliver.ts
function createSink(cfg, agent, sessionId) {
  const sinks = [];
  for (const kind of cfg.sinks) {
    if (kind === "file") sinks.push(FileSink.forSession(cfg.fileDir, agent, sessionId));
    else if (kind === "timescale" && cfg.pgUrl) sinks.push(new TimescaleSink(cfg.pgUrl));
  }
  if (sinks.length === 0) sinks.push(FileSink.forSession(cfg.fileDir, agent, sessionId));
  return sinks.length === 1 ? sinks[0] : new FanoutSink(sinks);
}
function spoolDir(store) {
  return (0, import_node_path5.join)(store.dir, "spool");
}
function spool(store, batch) {
  const dir = spoolDir(store);
  (0, import_node_fs5.mkdirSync)(dir, { recursive: true });
  const name = `${Date.now().toString().padStart(15, "0")}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.atfb`;
  (0, import_node_fs5.writeFileSync)((0, import_node_path5.join)(dir, name), encodeFrame(batchToRecords(batch)));
}
async function flushSpool(store, sink) {
  let files;
  try {
    files = (0, import_node_fs5.readdirSync)(spoolDir(store)).filter((f) => f.endsWith(".atfb")).sort();
  } catch {
    return 0;
  }
  let flushed = 0;
  for (const file of files) {
    const path = (0, import_node_path5.join)(spoolDir(store), file);
    const decoded = decodeFrames((0, import_node_fs5.readFileSync)(path));
    if (decoded.records.length > 0) await sink.write(recordsToBatch(decoded.records));
    (0, import_node_fs5.rmSync)(path, { force: true });
    flushed++;
  }
  return flushed;
}
async function shipTurns(cfg, store, state, agent, sessionId, turns) {
  const t0 = performance.now();
  const report = { spans: 0, blobs: 0, spooled: 0, flushed: 0, summary: "" };
  const sink = createSink(cfg, agent, sessionId);
  let sinkError;
  let projectMs = 0;
  let writeMs = 0;
  try {
    try {
      report.flushed = await flushSpool(store, sink);
    } catch (err) {
      sinkError = errorText(err);
    }
    for (const turn of turns) {
      const p0 = performance.now();
      const proj = projectTurn(turn);
      const diff = diffProjection(proj, state.ship);
      projectMs += performance.now() - p0;
      if (!isEmptyDiff(diff)) {
        report.spans += diff.batch.spans.length;
        report.blobs += diff.batch.blobs.length;
        const w0 = performance.now();
        if (sinkError === void 0) {
          try {
            await sink.write(diff.batch);
          } catch (err) {
            sinkError = errorText(err);
          }
        }
        if (sinkError !== void 0) {
          spool(store, diff.batch);
          report.spooled++;
        }
        writeMs += performance.now() - w0;
        commitDiff(state.ship, diff);
      }
      if (turn.closed) forgetTrace(state.ship, proj.trace.traceId);
    }
  } finally {
    await sink.close();
  }
  report.summary = [
    `sink=${sink.name}`,
    `turns=${turns.length}`,
    `spans=${report.spans}`,
    `blobs=${report.blobs}`,
    report.flushed ? `flushed=${report.flushed}` : "",
    report.spooled ? `spooled=${report.spooled} (${sinkError})` : "",
    `project=${projectMs.toFixed(1)}ms`,
    `write=${writeMs.toFixed(1)}ms`,
    `total=${(performance.now() - t0).toFixed(1)}ms`
  ].filter(Boolean).join(" ");
  return report;
}

// ../../src/sdk/session.ts
var LEDGER_FILE = "turns.json";
var LEDGER_KEYS_MAX = 1024;
function readLedger(dir) {
  try {
    const parsed = JSON.parse((0, import_node_fs6.readFileSync)((0, import_node_path6.join)(dir, LEDGER_FILE), "utf8"));
    if (parsed && typeof parsed === "object") {
      const p = parsed;
      const keys = Array.isArray(p.keys) ? p.keys.filter((e) => Array.isArray(e) && typeof e[0] === "string" && typeof e[1] === "number") : [];
      return { last: typeof p.last === "number" ? p.last : 0, keys };
    }
  } catch {
  }
  return { last: 0, keys: [] };
}
function writeLedger(dir, ledger) {
  const target = (0, import_node_path6.join)(dir, LEDGER_FILE);
  const tmp = `${target}.${process.pid}.tmp`;
  (0, import_node_fs6.writeFileSync)(tmp, JSON.stringify({ last: ledger.last, keys: ledger.keys.slice(-LEDGER_KEYS_MAX) }));
  (0, import_node_fs6.renameSync)(tmp, target);
}
async function shipSnapshot(cfg, agent, sessionId, key, draft) {
  const store = new SessionStore(cfg.home, agent, sessionId);
  return store.withLock(async () => {
    const ledger = readLedger(store.dir);
    const state = store.loadState();
    let turnNumber = ledger.keys.find(([k]) => k === key)?.[1];
    if (turnNumber === void 0) {
      turnNumber = Math.max(ledger.last, state.turnNumber) + 1;
      ledger.last = turnNumber;
      ledger.keys.push([key, turnNumber]);
      writeLedger(store.dir, ledger);
    }
    const turn = { ...draft, agent, sessionId, turnNumber };
    const report = await shipTurns(cfg, store, state, agent, sessionId, [turn]);
    if (turn.closed) state.turnNumber = Math.max(state.turnNumber, turnNumber);
    store.saveState(state);
    return { turnNumber, report };
  });
}
function logLine(cfg, line) {
  try {
    (0, import_node_fs6.mkdirSync)(cfg.home, { recursive: true });
    (0, import_node_fs6.appendFileSync)((0, import_node_path6.join)(cfg.home, "hook.log"), `${(/* @__PURE__ */ new Date()).toISOString()} ${line}
`);
  } catch {
  }
}

// ../../src/sdk/tracer.ts
var LocalTransport = class {
  constructor(cfg) {
    this.cfg = cfg;
  }
  cfg;
  async ship(agent, sessionId, key, draft) {
    const { turnNumber, report } = await shipSnapshot(this.cfg, agent, sessionId, key, draft);
    return `turn=${turnNumber} ${report.summary}`;
  }
};
var now = () => Date.now();
function errorMessage(err) {
  if (err instanceof Error) return err.message || err.name;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}
function textOf(value) {
  if (value === void 0 || value === null) return void 0;
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
var toMessage = (o) => o === void 0 ? { role: "assistant", content: "" } : typeof o === "string" ? { role: "assistant", content: o } : o;
var GenerationHandle = class {
  constructor(gen, scope) {
    this.gen = gen;
    this.scope = scope;
  }
  gen;
  scope;
  end(e = {}) {
    this.scope.guard("generation.end", () => {
      const g = this.gen;
      g.endMs = e.endMs ?? now();
      g.output = toMessage(e.output);
      if (e.model) g.model = e.model;
      if (e.usage) g.usage = e.usage;
      if (e.thinking?.length) g.thinking = e.thinking;
      if (e.extra) Object.assign(g.extra, e.extra);
      if (e.requestId && !g.requestId) g.extra.requestId = e.requestId;
      this.scope.seen += 1;
    });
  }
  fail(err, endMs) {
    this.scope.guard("generation.fail", () => {
      this.gen.endMs = endMs ?? now();
      this.gen.extra.error = errorMessage(err);
      this.scope.turn.noteError();
    });
  }
};
var ToolHandle = class {
  constructor(call, scope) {
    this.call = call;
    this.scope = scope;
  }
  call;
  scope;
  end(output, endMs) {
    this.scope.guard("tool.end", () => {
      this.call.open = false;
      this.call.endMs = endMs ?? now();
      if (output !== void 0) this.call.output = output;
    });
  }
  fail(err, failure = {}, endMs) {
    this.scope.guard("tool.fail", () => {
      this.call.open = false;
      this.call.endMs = endMs ?? now();
      this.call.failure = { message: errorMessage(err), ...failure };
    });
  }
};
var Scope = class {
  /** Messages of the history already stored in this scope (delta bookkeeping). */
  seen = 0;
  guard(op, fn) {
    this.turn.guardOp(op, fn);
  }
  startGeneration(s = {}) {
    const gen = { startMs: s.startMs ?? now(), endMs: s.startMs ?? now(), input: [], output: { role: "assistant", content: "" }, thinking: [], toolCalls: [], extra: { ...s.extra } };
    const handle = new GenerationHandle(gen, this);
    this.guard("generation.start", () => {
      const messages = s.messages ?? [];
      gen.input = messages.length >= this.seen ? messages.slice(this.seen) : messages;
      this.seen = messages.length;
      if (s.model) gen.model = s.model;
      if (s.requestId) gen.requestId = s.requestId;
      this.generations.push(gen);
    });
    return handle;
  }
  startTool(s) {
    const call = newToolCall({ name: s.name, startMs: s.startMs ?? now(), endMs: s.startMs ?? now(), input: s.input, open: true, sources: ["sdk"] });
    const handle = new ToolHandle(call, this);
    this.guard("tool.start", () => {
      if (s.id) call.id = s.id;
      if (s.server) call.server = s.server;
      if (s.extra) Object.assign(call.extra, s.extra);
      this.ownerOf(s).toolCalls.push(call);
    });
    return handle;
  }
  startSubagent(s) {
    const run = { name: s.name, startMs: s.startMs ?? now(), endMs: s.startMs ?? now(), status: "running", generations: [], extra: { ...s.extra } };
    if (s.id) run.id = s.id;
    if (s.type) run.type = s.type;
    if (s.model) run.model = s.model;
    if (s.task !== void 0) run.task = s.task;
    const scope = new SubagentScope(run, this.turn);
    this.guard("subagent.start", () => {
      if (s.parentTool) s.parentTool.call.subagents.push(run);
      else this.turn.draft.subagents.push(run);
    });
    return scope;
  }
  event(name, detail = {}, ts) {
    this.guard("event", () => {
      this.turn.draft.events.push({ ts: ts ?? now(), name, detail });
    });
  }
  /** The generation a tool call belongs to: explicit → by tool-call id → latest in scope → placeholder. */
  ownerOf(s) {
    if (s.generation) return s.generation.gen;
    const gens = this.generations;
    if (s.id) {
      const byId = [...gens].reverse().find((g) => JSON.stringify(g.output.content ?? "").includes(s.id) || JSON.stringify(g.extra.tool_calls ?? "").includes(s.id));
      if (byId) return byId;
    }
    const last = gens[gens.length - 1];
    if (last) return last;
    const holder = { startMs: s.startMs ?? now(), endMs: s.startMs ?? now(), input: [], output: { role: "assistant", content: "" }, thinking: [], toolCalls: [], extra: { synthetic: "tool calls without a model request" } };
    gens.push(holder);
    return holder;
  }
};
var SubagentScope = class extends Scope {
  constructor(run, turn) {
    super();
    this.run = run;
    this.turn = turn;
  }
  run;
  turn;
  get generations() {
    return this.run.generations;
  }
  end(e = {}) {
    this.guard("subagent.end", () => {
      this.run.endMs = e.endMs ?? now();
      const out = textOf(e.output);
      if (out !== void 0) this.run.output = out;
      this.run.status = e.error !== void 0 ? "error" : e.status ?? "completed";
      if (e.error !== void 0) this.run.extra.error = errorMessage(e.error);
    });
  }
};
var TurnHandle = class extends Scope {
  constructor(tracer, sessionId, key, draft) {
    super();
    this.tracer = tracer;
    this.sessionId = sessionId;
    this.key = key;
    this.draft = draft;
  }
  tracer;
  sessionId;
  key;
  draft;
  turn = this;
  ended = false;
  hadError = false;
  get generations() {
    return this.draft.generations;
  }
  get isEnded() {
    return this.ended;
  }
  guardOp(op, fn) {
    try {
      fn();
    } catch (err) {
      this.tracer.report(`${op} failed: ${errorMessage(err)}`);
      return;
    }
    if (!this.ended) this.tracer.changed(this);
  }
  noteError() {
    this.hadError = true;
  }
  end(e = {}) {
    if (this.ended) return this.tracer.settled(this);
    try {
      const d = this.draft;
      d.endMs = e.endMs ?? now();
      const out = textOf(e.output);
      if (out !== void 0) d.finalOutput = out;
      d.status = e.error !== void 0 ? "error" : e.status ?? (this.hadError ? "error" : "completed");
      if (e.error !== void 0) d.metadata.error = errorMessage(e.error);
      d.closed = true;
      const closeOpen = (calls) => {
        for (const c of calls) {
          if (c.open) {
            c.open = false;
            c.endMs = d.endMs;
            c.failure ??= { type: "incomplete", message: "no completion observed before the turn ended" };
          }
          for (const run of c.subagents) closeRun(run);
        }
      };
      const closeRun = (run) => {
        if (run.status === "running") {
          run.status = "completed";
          run.missingStop = true;
          run.endMs = d.endMs;
        }
        for (const g of run.generations) closeOpen(g.toolCalls);
      };
      for (const g of d.generations) closeOpen(g.toolCalls);
      for (const run of d.subagents) closeRun(run);
    } catch (err) {
      this.tracer.report(`turn.end failed: ${errorMessage(err)}`);
    }
    this.ended = true;
    return this.tracer.finish(this);
  }
};
var Tracer = class {
  agent;
  mode;
  defaultSession;
  cfg;
  transport;
  identity;
  opts;
  open = /* @__PURE__ */ new Set();
  /** Per-turn write chain: writes of one turn never overlap and stay in order. */
  chains = /* @__PURE__ */ new Map();
  exitHooked = false;
  constructor(opts) {
    this.opts = opts;
    this.agent = opts.agent;
    this.cfg = opts.config ?? loadConfig();
    this.mode = opts.mode ?? this.cfg.mode;
    this.transport = opts.transport ?? new LocalTransport(this.cfg);
    this.identity = opts.identity === void 0 ? resolveIdentity() : opts.identity;
    this.defaultSession = opts.sessionId ?? process.env.AGENT_TRACE_SESSION ?? `run-${(/* @__PURE__ */ new Date()).toISOString().replace(/[-:T]/g, "").slice(0, 14)}-${process.pid}`;
  }
  get enabled() {
    return this.cfg.enabled;
  }
  startTurn(s) {
    const startMs = s.startMs ?? now();
    const draft = {
      startMs,
      endMs: startMs,
      userPrompt: typeof s.prompt === "string" ? s.prompt : textOf(s.prompt) ?? "",
      attachments: s.attachments ?? [],
      status: "running",
      closed: false,
      generations: [],
      subagents: [],
      compactions: [],
      events: [],
      metadata: { ...this.opts.metadata, ...s.metadata }
    };
    if (s.model) draft.model = s.model;
    const cwd = this.opts.cwd ?? process.cwd();
    if (cwd) draft.cwd = cwd;
    if (this.opts.userId) draft.userId = this.opts.userId;
    if (this.identity) draft.identity = this.identity;
    const turn = new TurnHandle(this, s.sessionId ?? this.defaultSession, s.key ?? (0, import_node_crypto3.randomUUID)(), draft);
    this.open.add(turn);
    this.hookExit();
    this.changed(turn);
    return turn;
  }
  /** Called after every mutation. Stream mode schedules a coalesced write. */
  changed(turn) {
    if (this.mode === "stream" && this.cfg.enabled) this.enqueue(turn);
  }
  finish(turn) {
    this.open.delete(turn);
    if (!this.cfg.enabled) return Promise.resolve();
    return this.enqueue(turn, true);
  }
  settled(turn) {
    return this.chains.get(turn)?.running ?? Promise.resolve();
  }
  /** Ends every open turn (process shutdown) and waits for all writes. */
  async shutdown(status = "interrupted") {
    await Promise.all([...this.open].map((t) => t.end({ status })));
    await Promise.all([...this.chains.values()].map((c) => c.running));
  }
  report(line) {
    logLine(this.cfg, `${this.agent} sdk ${line}`);
  }
  enqueue(turn, final = false) {
    let chain = this.chains.get(turn);
    if (!chain) {
      chain = { running: Promise.resolve(), queued: false };
      this.chains.set(turn, chain);
    }
    if (chain.queued && !final) return chain.running;
    const c = chain;
    c.queued = true;
    const write = async () => {
      c.queued = false;
      const t0 = performance.now();
      try {
        const summary = await this.transport.ship(this.agent, turn.sessionId, turn.key, turn.draft);
        if (turn.isEnded || this.mode === "stop") this.report(`${this.mode} ok ${(performance.now() - t0).toFixed(1)}ms session=${turn.sessionId} ${summary}`);
      } catch (err) {
        this.report(`${this.mode} error session=${turn.sessionId} ${errorMessage(err)}`);
      }
    };
    const running = c.running.then(write);
    c.running = running;
    void running.then(() => {
      if (c.running === running && turn.isEnded) this.chains.delete(turn);
    });
    return running;
  }
  /** Turns the process leaves open are closed as interrupted, so stop mode never loses them. */
  hookExit() {
    if (this.exitHooked) return;
    this.exitHooked = true;
    process.once("beforeExit", () => {
      if (this.open.size > 0) void this.shutdown("interrupted");
    });
  }
};

// ../../src/adapters/langchain.ts
var isRec = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
var RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
var GENERIC_CHAIN = /^(LangGraph|chain|Runnable\w*|__start__|__end__)$/;
var isRunId = (v) => typeof v === "string" && RUN_ID.test(v);
var str2 = (v) => typeof v === "string" && v !== "" ? v : void 0;
var ROLES = { human: "user", ai: "assistant", system: "system", tool: "tool", function: "tool", developer: "system" };
function toChatMessage(m) {
  if (typeof m === "string") return { role: "user", content: m };
  if (!isRec(m)) return { role: "user", content: m ?? "" };
  const getType = m.getType ?? m._getType;
  let type;
  try {
    type = typeof getType === "function" ? getType.call(m) : void 0;
  } catch {
    type = void 0;
  }
  type ??= str2(m.type) ?? str2(m.role);
  const out = { role: (type && ROLES[type]) ?? (str2(m.role) ?? type ?? "user"), content: m.content ?? "" };
  if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
    out.tool_calls = m.tool_calls.map((c) => isRec(c) ? { id: c.id, name: c.name, args: c.args } : c);
  }
  if (str2(m.tool_call_id)) out.tool_call_id = m.tool_call_id;
  if (str2(m.name)) out.name = m.name;
  return out;
}
function usageOf(message, llmOutput) {
  if (isRec(message) && isRec(message.usage_metadata)) {
    const u = message.usage_metadata;
    const details = isRec(u.input_token_details) ? u.input_token_details : {};
    const cacheRead = Number(details.cache_read ?? 0) || 0;
    const cacheWrite = Number(details.cache_creation ?? 0) || 0;
    return { input: Math.max(0, (Number(u.input_tokens) || 0) - cacheRead - cacheWrite), output: Number(u.output_tokens) || 0, cacheRead, cacheWrite };
  }
  const t = isRec(llmOutput) ? llmOutput.tokenUsage ?? llmOutput.token_usage ?? llmOutput.usage : void 0;
  if (isRec(t)) return { input: Number(t.promptTokens ?? t.prompt_tokens ?? t.input_tokens) || 0, output: Number(t.completionTokens ?? t.completion_tokens ?? t.output_tokens) || 0, cacheRead: 0, cacheWrite: 0 };
  return void 0;
}
function nameOf(serialized, runName, fallback) {
  if (str2(runName)) return runName;
  if (isRec(serialized)) {
    if (str2(serialized.name)) return serialized.name;
    if (Array.isArray(serialized.id) && serialized.id.length > 0) return String(serialized.id[serialized.id.length - 1]);
  }
  return fallback;
}
function nsOf(metadata) {
  if (!isRec(metadata)) return void 0;
  return str2(metadata.langgraph_checkpoint_ns) ?? str2(metadata.checkpoint_ns);
}
function parseInput(input) {
  if (typeof input !== "string") return input;
  const t = input.trim();
  if (t.startsWith("{") || t.startsWith("[")) {
    try {
      return JSON.parse(t);
    } catch {
      return input;
    }
  }
  return input;
}
function toolOutput(output) {
  if (isRec(output) && "content" in output && (output.tool_call_id !== void 0 || typeof output._getType === "function")) return output.content;
  return output;
}
function lastAiText(outputs) {
  if (!isRec(outputs)) return outputs;
  const msgs = outputs.messages;
  if (Array.isArray(msgs)) {
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = toChatMessage(msgs[i]);
      if (m.role === "assistant" && m.content !== "" && m.content !== void 0) return m.content;
    }
  }
  return outputs.output ?? outputs.answer ?? outputs.result ?? outputs;
}
function promptOf(inputs) {
  if (!isRec(inputs)) return inputs;
  const msgs = inputs.messages;
  if (Array.isArray(msgs)) {
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = toChatMessage(msgs[i]);
      if (m.role === "user") return m.content;
    }
  }
  return inputs.input ?? inputs.question ?? inputs.query ?? inputs;
}
var AgentTraceCallbackHandler = class {
  constructor(tracers) {
    this.tracers = tracers;
  }
  tracers;
  name = "agent_trace";
  lc_serializable = false;
  ignoreLLM = false;
  ignoreChain = false;
  ignoreAgent = false;
  ignoreRetriever = false;
  ignoreCustomEvent = false;
  raiseError = false;
  /** Handlers are synchronous; awaiting them keeps event order exact at ~zero cost. */
  awaitHandlers = true;
  runs = /* @__PURE__ */ new Map();
  /** Per session: how many history messages earlier turns already stored. */
  sessionSeen = /* @__PURE__ */ new Map();
  /** tool_call id → generation that requested it. */
  callOwner = /* @__PURE__ */ new Map();
  copy() {
    return this;
  }
  toJSON() {
    return { lc: 1, type: "not_implemented", id: ["agent_trace"] };
  }
  // ------------------------------------------------------------- chains
  /**
   * The declared signature is (…, runId, runType, tags, metadata, runName, parentRunId)
   * but `CallbackManager` calls (…, runId, parentRunId, tags, metadata, runType, runName).
   * Run ids are UUIDs, so both orders resolve unambiguously.
   */
  handleChainStart(serialized, inputs, runId2, a3, _tags, metadata, a6, a7) {
    this.safe("chainStart", () => {
      const parentRunId = isRunId(a3) ? a3 : isRunId(a7) ? a7 : void 0;
      const runName = parentRunId !== void 0 && parentRunId === a7 ? a6 : typeof a7 === "string" ? a7 : a6;
      const name = nameOf(serialized, runName, "chain");
      const parent = parentRunId ? this.runs.get(parentRunId) : void 0;
      if (!parent) {
        const turn = this.openTurn(name, serialized, inputs, runId2, metadata);
        this.runs.set(runId2, { id: runId2, kind: "chain", name, parent: void 0, turn, ns: nsOf(metadata) });
        return;
      }
      const run = { id: runId2, kind: "chain", name, parent, turn: parent.turn, ns: nsOf(metadata) };
      this.runs.set(runId2, run);
      this.markSubgraph(run);
    });
  }
  handleChainEnd(outputs, runId2) {
    this.safe("chainEnd", () => this.closeRun(runId2, { output: outputs }));
  }
  handleChainError(err, runId2) {
    this.safe("chainError", () => this.closeRun(runId2, { error: err }));
  }
  // ------------------------------------------------------------- models
  handleChatModelStart(serialized, messages, runId2, parentRunId, extraParams, _tags, metadata, runName) {
    this.safe("chatModelStart", () => this.startModel(serialized, (messages?.[0] ?? []).map(toChatMessage), runId2, parentRunId, extraParams, metadata, runName));
  }
  handleLLMStart(serialized, prompts, runId2, parentRunId, extraParams, _tags, metadata, runName) {
    this.safe("llmStart", () => this.startModel(serialized, (prompts ?? []).map((p) => ({ role: "user", content: p })), runId2, parentRunId, extraParams, metadata, runName));
  }
  handleLLMEnd(output, runId2) {
    this.safe("llmEnd", () => {
      const run = this.runs.get(runId2);
      if (!run?.gen) return;
      const o = isRec(output) ? output : {};
      const first = Array.isArray(o.generations) && Array.isArray(o.generations[0]) ? o.generations[0][0] : void 0;
      const message = isRec(first) ? first.message : void 0;
      const out = message !== void 0 ? toChatMessage(message) : { role: "assistant", content: isRec(first) ? first.text ?? "" : "" };
      const calls = out.tool_calls;
      if (Array.isArray(calls)) {
        for (const c of calls) if (isRec(c) && str2(c.id)) this.callOwner.set(c.id, run.gen);
      }
      const meta = isRec(message) && isRec(message.response_metadata) ? message.response_metadata : {};
      const end = { output: out };
      const model = str2(meta.model_name) ?? str2(meta.model);
      if (model) end.model = model;
      const usage = usageOf(message, o.llmOutput);
      if (usage) end.usage = usage;
      const requestId = isRec(message) ? str2(message.id) : void 0;
      if (requestId) end.requestId = requestId;
      if (str2(meta.finish_reason)) end.extra = { finish_reason: meta.finish_reason };
      run.gen.end(end);
      this.closeRun(runId2, {});
    });
  }
  handleLLMError(err, runId2) {
    this.safe("llmError", () => {
      this.runs.get(runId2)?.gen?.fail(err);
      this.closeRun(runId2, { error: err });
    });
  }
  // ------------------------------------------------------------- tools
  handleToolStart(serialized, input, runId2, parentRunId, _tags, metadata, runName, toolCallId) {
    this.safe("toolStart", () => {
      const name = nameOf(serialized, runName, "tool");
      const parent = parentRunId ? this.runs.get(parentRunId) : void 0;
      const turn = parent?.turn ?? this.openTurn(name, serialized, input, runId2, metadata);
      const run = { id: runId2, kind: "tool", name, parent, turn, ns: nsOf(metadata), ...toolCallId ? { callId: toolCallId } : {} };
      this.runs.set(runId2, run);
      this.markSubgraph(run);
      const scope = this.scopeOf(run);
      const owner = toolCallId ? this.callOwner.get(toolCallId) : void 0;
      run.tool = scope.startTool({ name, input: parseInput(input), ...toolCallId ? { id: toolCallId } : {}, ...owner ? { generation: owner } : {} });
    });
  }
  handleToolEnd(output, runId2) {
    this.safe("toolEnd", () => {
      const run = this.runs.get(runId2);
      if (!run?.tool) return;
      run.sub?.end({ output: toolOutput(output) });
      run.tool.end(toolOutput(output));
      this.closeRun(runId2, { output });
    });
  }
  handleToolError(err, runId2) {
    this.safe("toolError", () => {
      const run = this.runs.get(runId2);
      run?.sub?.end({ error: err });
      const interrupt = isRec(err) && /Interrupt/.test(String(err.name ?? ""));
      run?.tool?.fail(err, interrupt ? { interrupt: true } : {});
      this.closeRun(runId2, { error: err });
    });
  }
  handleCustomEvent(eventName, data, runId2) {
    this.safe("customEvent", () => {
      const run = this.runs.get(runId2);
      if (run) this.scopeOf(run).event(eventName, isRec(data) ? data : { data });
    });
  }
  // ------------------------------------------------------------- internals
  startModel(serialized, messages, runId2, parentRunId, extraParams, metadata, runName) {
    const parent = parentRunId ? this.runs.get(parentRunId) : void 0;
    const name = nameOf(serialized, runName, "llm");
    const turn = parent?.turn ?? this.openTurn(name, serialized, { messages }, runId2, metadata, messages);
    const run = { id: runId2, kind: "llm", name, parent, turn, ns: nsOf(metadata) };
    this.runs.set(runId2, run);
    this.markSubgraph(run);
    const scope = this.scopeOf(run);
    const params = isRec(extraParams?.invocation_params) ? extraParams.invocation_params : {};
    const model = str2(params.model) ?? str2(params.model_name) ?? str2(params.modelName) ?? str2(metadata?.ls_model_name);
    run.gen = scope.startGeneration({ messages, ...model ? { model } : {}, extra: { provider: str2(metadata?.ls_provider) ?? name } });
  }
  openTurn(name, serialized, inputs, runId2, metadata, messages) {
    const meta = metadata ?? {};
    const configurable = isRec(meta.configurable) ? meta.configurable : {};
    const thread = str2(meta.thread_id) ?? str2(configurable.thread_id) ?? str2(meta.session_id) ?? str2(meta.conversation_id);
    const ids = isRec(serialized) && Array.isArray(serialized.id) ? serialized.id.join(".") : "";
    const graph = thread !== void 0 || name === "LangGraph" || /langgraph|Pregel|StateGraph/i.test(ids) || Object.keys(meta).some((k) => k.startsWith("langgraph_"));
    const tracer = graph ? this.tracers.langgraph : this.tracers.langchain;
    const prompt = messages ? [...messages].reverse().find((m) => m.role === "user")?.content ?? "" : promptOf(inputs);
    const turn = tracer.startTurn({ prompt, key: runId2, ...thread ? { sessionId: thread } : {}, metadata: { framework: graph ? "langgraph" : "langchain", root_run: name } });
    turn.seen = this.sessionSeen.get(`${tracer.agent}\0${turn.sessionId}`) ?? 0;
    return turn;
  }
  /** A run deeper in LangGraph's checkpoint namespace marks the ancestor chain that hosts its subgraph. */
  markSubgraph(run) {
    if (!run.ns) return;
    const parts = run.ns.split("|");
    if (parts.length < 2) return;
    const host = parts.slice(0, -1).join("|");
    let top;
    for (let r = run.parent; r; r = r.parent) {
      if (r.kind === "tool") {
        r.boundary = true;
        return;
      }
      if (r.kind === "chain" && r.ns === host) top = r;
    }
    if (top) top.boundary = true;
  }
  /** Where a run's generations / tools belong: the turn, a subgraph subagent, or an agent-as-tool subagent. */
  scopeOf(run) {
    let via = run;
    for (let r = run.parent; r; r = r.parent) {
      if (r.kind === "tool" && run.kind === "llm") r.boundary = true;
      if (r.boundary) return this.subagentOf(r, via);
      via = r;
    }
    return run.turn;
  }
  /** `via` is the host's child on the path down: an agent graph called by a tool names the subagent. */
  subagentOf(host, via) {
    if (host.sub) return host.sub;
    const outer = this.scopeOf(host);
    const name = host.kind === "tool" && via.kind === "chain" && !GENERIC_CHAIN.test(via.name) ? via.name : host.name;
    host.sub = outer.startSubagent({ name, id: host.callId ?? host.id, type: host.kind === "tool" ? "agent-as-tool" : "subgraph", ...host.kind === "tool" && host.tool ? { parentTool: host.tool } : {} });
    return host.sub;
  }
  /**
   * A subgraph called from a tool hangs under that tool; tool boundaries get
   * their subagent before the scope lookup above so the parent tool is known.
   */
  closeRun(runId2, r) {
    const run = this.runs.get(runId2);
    if (!run) return;
    this.runs.delete(runId2);
    if (run.kind === "chain" && run.sub) {
      if (r.error !== void 0) run.sub.end({ error: r.error });
      else run.sub.end({ output: lastAiText(r.output) });
    }
    if (run.parent) return;
    const turn = run.turn;
    if (turn.isEnded) return;
    this.sessionSeen.set(`${turn.tracer.agent}\0${turn.sessionId}`, turn.seen);
    if (r.error !== void 0) {
      const interrupt = isRec(r.error) && /Interrupt/.test(String(r.error.name ?? ""));
      void turn.end(interrupt ? { status: "interrupted", output: errorMessage(r.error) } : { error: r.error });
    } else {
      void turn.end({ output: run.kind === "chain" ? lastAiText(r.output) : r.output !== void 0 ? r.output : run.gen?.gen.output.content });
    }
    for (const [id, owner] of this.callOwner) if (owner.gen && turn.draft.generations.includes(owner.gen)) this.callOwner.delete(id);
  }
  safe(op, fn) {
    try {
      fn();
    } catch (err) {
      this.tracers.langgraph.report(`langchain ${op} failed: ${errorMessage(err)}`);
    }
  }
};

// ../../src/sdk/remote.ts
var URL_VAR = "AGENT_TRACE_URL";
var PUBLIC_KEY_VAR = "AGENT_TRACE_PUBLIC_KEY";
var SECRET_KEY_VAR = "AGENT_TRACE_SECRET_KEY";
var RemoteConfigError = class extends Error {
  name = "RemoteConfigError";
};
function normalizeBaseUrl(raw) {
  let u;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new RemoteConfigError(`${URL_VAR} is not a valid URL`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new RemoteConfigError(`${URL_VAR} must be http(s)`);
  if (u.username || u.password) throw new RemoteConfigError(`${URL_VAR} must not embed credentials; use ${PUBLIC_KEY_VAR}/${SECRET_KEY_VAR}`);
  u.search = "";
  u.hash = "";
  return u.href.replace(/\/+$/, "");
}
function endpointUrl(base, path) {
  return new URL(path, base.endsWith("/") ? base : `${base}/`);
}
function authorizationHeader(auth) {
  return auth.kind === "basic" ? `Basic ${Buffer.from(`${auth.publicKey}:${auth.secretKey}`, "utf8").toString("base64")}` : `Bearer ${auth.token}`;
}
function describeTarget(t) {
  return t.auth.kind === "basic" ? `${t.url} (key ${t.auth.publicKey})` : `${t.url} (collector token)`;
}

// ../../src/sdk/wire.ts
var DeliveryError = class extends Error {
  constructor(message, status, retryable) {
    super(message);
    this.status = status;
    this.retryable = retryable;
  }
  status;
  retryable;
  name = "DeliveryError";
};
var isRetryableStatus = (s) => s === 408 || s === 425 || s === 429 || s >= 500;
var HttpTransport = class {
  constructor(target, opts = {}) {
    this.target = target;
    this.url = endpointUrl(target.url, "v1/turns");
    this.header = authorizationHeader(target.auth);
    this.o = {
      timeoutMs: opts.timeoutMs ?? 5e3,
      attempts: Math.max(1, opts.attempts ?? 3),
      backoffMs: opts.backoffMs ?? 250,
      cooldownMs: opts.cooldownMs ?? 5e3,
      outbox: opts.outbox,
      replayEveryMs: opts.replayEveryMs ?? 3e4,
      log: opts.log ?? (() => void 0),
      fetchImpl: opts.fetchImpl ?? fetch,
      sleep: opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
    };
    if (this.o.outbox && this.o.replayEveryMs > 0) {
      this.timer = setInterval(() => void this.replay(), this.o.replayEveryMs);
      this.timer.unref();
      void this.replay();
    }
  }
  target;
  url;
  header;
  o;
  downUntil = 0;
  warned = /* @__PURE__ */ new Set();
  timer;
  toString() {
    return `HttpTransport(${describeTarget(this.target)})`;
  }
  /** Stops the background replay timer (tests, shutdown). */
  close() {
    if (this.timer) clearInterval(this.timer);
    this.timer = void 0;
  }
  async ship(agent, sessionId, key, draft) {
    const body = JSON.stringify({ agent, sessionId, key, turn: draft });
    if (this.o.outbox && Date.now() < this.downUntil) return this.spool(agent, sessionId, key, body, "target unavailable");
    try {
      const text3 = await this.post(body, this.o.attempts);
      if (this.o.outbox && this.o.outbox.pending().length > 0) void this.replay();
      return text3;
    } catch (err) {
      if (err instanceof DeliveryError && err.retryable) {
        this.downUntil = Date.now() + this.o.cooldownMs;
        if (this.o.outbox) return this.spool(agent, sessionId, key, body, err.message);
      }
      throw err;
    }
  }
  /** Replays the outbox to the same target; safe to call any time, concurrent calls share one run. */
  async replay() {
    const outbox = this.o.outbox;
    if (!outbox || outbox.pending().length === 0) return;
    try {
      const r = await outbox.replay(async (body) => {
        try {
          await this.post(body, 1);
          return "sent";
        } catch (err) {
          return err instanceof DeliveryError && !err.retryable && err.status !== 401 && err.status !== 403 ? "drop" : "retry";
        }
      });
      if (r.sent || r.dropped) this.o.log(`outbox replayed sent=${r.sent} dropped=${r.dropped} remaining=${r.remaining}`);
      if (r.sent) this.downUntil = 0;
    } catch (err) {
      this.o.log(`outbox replay failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  spool(agent, sessionId, key, body, why) {
    return `spooled ${this.o.outbox.put(agent, sessionId, key, body)} (${why})`;
  }
  async post(body, attempts) {
    let last;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (attempt > 1) await this.o.sleep(this.o.backoffMs * 2 ** (attempt - 2));
      try {
        const res = await this.o.fetchImpl(this.url, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: this.header },
          body,
          signal: AbortSignal.timeout(this.o.timeoutMs)
        });
        const text3 = await res.text();
        if (res.ok) return text3;
        last = new DeliveryError(`target ${res.status}: ${text3.slice(0, 200)}`, res.status, isRetryableStatus(res.status));
        if ((res.status === 401 || res.status === 403) && !this.warned.has(res.status)) {
          this.warned.add(res.status);
          this.o.log(`target rejected the key (${res.status}) at ${describeTarget(this.target)}`);
        }
      } catch (err) {
        last = new DeliveryError(`target unreachable: ${err instanceof Error ? err.message : String(err)}`, void 0, true);
      }
      if (!last.retryable) throw last;
    }
    throw last;
  }
};

// src/settings.ts
var import_node_crypto4 = require("node:crypto");
var MIN_TOKEN = 16;
var text2 = (v) => typeof v === "string" && v.trim() !== "" ? v.trim() : void 0;
function envMode(env = process.env) {
  return text2(env.AGENT_TRACE_MODE) === "stream" ? "stream" : "stop";
}
function resolveMode(option, env = process.env) {
  return option === "stream" || option === "stop" ? option : envMode(env);
}
function baseUrl(raw, what) {
  try {
    return normalizeBaseUrl(raw);
  } catch (err) {
    return { reason: err instanceof RemoteConfigError ? `the ${what} must be a valid http(s) URL without credentials` : `the ${what} is not a valid URL` };
  }
}
function resolveTarget(cred, env) {
  const url = text2(cred?.url) ?? text2(env.AGENT_TRACE_URL);
  if (url !== void 0) {
    const publicKey = text2(cred?.publicKey) ?? text2(env.AGENT_TRACE_PUBLIC_KEY);
    const secretKey = text2(cred?.secretKey) ?? text2(env.AGENT_TRACE_SECRET_KEY);
    if (publicKey === void 0 || secretKey === void 0) return { reason: "a trace URL is set but the public key and the secret key are both required" };
    if (publicKey.includes(":")) return { reason: "the public key must not contain ':'" };
    const base2 = baseUrl(url, "trace URL");
    return typeof base2 === "string" ? { url: base2, auth: { kind: "basic", publicKey, secretKey } } : base2;
  }
  const endpoint = text2(cred?.endpoint) ?? text2(env.AGENT_TRACE_ENDPOINT);
  if (endpoint === void 0) return void 0;
  const base = baseUrl(endpoint, "collector endpoint");
  if (typeof base !== "string") return base;
  const token = text2(cred?.token) ?? text2(env.AGENT_TRACE_TOKEN);
  if (token === void 0 || token.length < MIN_TOKEN) return { reason: `a collector endpoint is set but no token of at least ${MIN_TOKEN} characters was given` };
  return { url: base, auth: { kind: "bearer", token } };
}
function resolveSettings(mode, cred, env = process.env) {
  const fromEnv = envIdentity(env);
  const identity = toIdentity({
    orgId: text2(cred?.orgId) ?? fromEnv?.orgId,
    orgName: text2(cred?.orgName) ?? fromEnv?.orgName,
    accountId: text2(cred?.accountId) ?? fromEnv?.accountId,
    accountName: text2(cred?.accountName) ?? fromEnv?.accountName
  });
  const target = resolveTarget(cred, env);
  if (target !== void 0 && "reason" in target) return { ok: false, reason: target.reason };
  return { ok: true, settings: target === void 0 ? { mode, identity } : { mode, target, identity } };
}
function settingsKey(s) {
  const auth = s.target?.auth;
  const secret = auth === void 0 ? void 0 : auth.kind === "basic" ? `${auth.publicKey}:${auth.secretKey}` : auth.token;
  const secretHash = secret === void 0 ? "-" : (0, import_node_crypto4.createHash)("sha256").update(secret).digest("hex").slice(0, 16);
  return JSON.stringify([s.mode, s.target?.url ?? "local", secretHash, s.identity]);
}

// src/pool.ts
var AGENT = "n8n";
var N8nTracer = class extends Tracer {
  turns = /* @__PURE__ */ new Map();
  notes = /* @__PURE__ */ new Map();
  /** Metadata for the turn that will open under `key` (workflow, execution, agent node). */
  annotate(key, metadata) {
    this.notes.set(key, metadata);
  }
  startTurn(s) {
    const note = s.key !== void 0 ? this.notes.get(s.key) : void 0;
    if (s.key !== void 0) this.notes.delete(s.key);
    const turn = super.startTurn(note ? { ...s, metadata: { ...note, ...s.metadata } } : s);
    this.turns.set(turn.key, turn);
    return turn;
  }
  /** Resolves once the turn's last write finished (or at once if unknown). Never rejects. */
  async flush(key, timeoutMs) {
    const turn = this.turns.get(key);
    if (!turn) return;
    if (turn.isEnded) this.turns.delete(key);
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref();
    });
    try {
      await Promise.race([this.settled(turn).catch(() => void 0), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  get openTurns() {
    let n = 0;
    for (const t of this.turns.values()) if (!t.isEnded) n++;
    return n;
  }
};
var httpTransport = (s) => s.target !== void 0 ? new HttpTransport(s.target) : void 0;
var TracerPool = class {
  constructor(transportFor = httpTransport, maxIdle = 64, idleMs = 60 * 6e4) {
    this.transportFor = transportFor;
    this.maxIdle = maxIdle;
    this.idleMs = idleMs;
  }
  transportFor;
  maxIdle;
  idleMs;
  entries = /* @__PURE__ */ new Map();
  get(settings, sessionId) {
    const key = `${settingsKey(settings)}\0${sessionId}`;
    let e = this.entries.get(key);
    if (!e) {
      const transport = this.transportFor(settings);
      const opts = { agent: AGENT, sessionId, mode: settings.mode, identity: settings.identity, metadata: { integration: "n8n" } };
      if (transport) opts.transport = transport;
      const tracer = new N8nTracer(opts);
      e = { tracer, handler: new AgentTraceCallbackHandler({ langgraph: tracer, langchain: tracer }), lastUsed: Date.now() };
      this.entries.set(key, e);
      this.evict();
    }
    e.lastUsed = Date.now();
    return e;
  }
  /** Drops long-idle entries without open turns once the pool grows past its soft cap. */
  evict() {
    if (this.entries.size <= this.maxIdle) return;
    const cutoff = Date.now() - this.idleMs;
    for (const [k, e] of this.entries) if (e.lastUsed < cutoff && e.tracer.openTurns === 0) this.entries.delete(k);
  }
};

// src/registry.ts
var import_node_crypto5 = require("node:crypto");
var isRec2 = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
var FINAL_ANSWER_TOOL = "format_final_json_response";
var MAX_TOOL_NAME = 64;
var toolNameOf = (nodeName) => nodeName.replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, MAX_TOOL_NAME);
var IdleInterrupt = class extends Error {
  name = "InterruptedError";
};
function firstGeneration(output) {
  if (!isRec2(output) || !Array.isArray(output.generations)) return void 0;
  const row = output.generations[0];
  const first = Array.isArray(row) ? row[0] : void 0;
  return isRec2(first) ? first : void 0;
}
function snapshotResult(output) {
  if (!isRec2(output) || !Array.isArray(output.generations)) return output;
  return { ...output, generations: output.generations.map((row) => Array.isArray(row) ? [...row] : row) };
}
var ExecutionTrace = class {
  constructor(info, traced, opts, release) {
    this.info = info;
    this.traced = traced;
    this.opts = opts;
    this.release = release;
    info.cancelSignal?.addEventListener("abort", this.onAbort, { once: true });
  }
  info;
  traced;
  opts;
  release;
  conversations = [];
  timer;
  onAbort = () => this.interrupt("execution cancelled");
  /** Finds the open conversation for this model call, or opens one. */
  conversationFor(agentNode, messages) {
    const prompt = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
    const match = `${agentNode}\0${JSON.stringify(prompt)}`;
    const open = this.conversations.find((c) => !c.ended && c.match === match);
    if (open) return open;
    const parentTool = this.claimTool(agentNode);
    const conv = {
      id: (0, import_node_crypto5.randomUUID)(),
      agentNode,
      match,
      root: parentTool === void 0,
      pending: /* @__PURE__ */ new Map(),
      inflight: 0,
      calls: 0,
      lastOutput: void 0,
      lastError: void 0,
      ended: false
    };
    this.conversations.push(conv);
    const { handler, tracer } = this.traced;
    const serialized = { lc: 1, type: "not_implemented", id: ["n8n", "agent", agentNode], name: agentNode };
    if (parentTool) {
      handler.handleChainStart(serialized, { input: prompt }, conv.id, parentTool.runId, [], {}, void 0, agentNode);
    } else {
      const meta = { execution_id: this.info.executionId, agent_node: agentNode };
      if (this.info.workflowId) meta.workflow_id = this.info.workflowId;
      if (this.info.workflowName) meta.workflow = this.info.workflowName;
      tracer.annotate(conv.id, meta);
      handler.handleChainStart(serialized, { input: prompt }, conv.id, void 0, [], {}, void 0, agentNode);
    }
    return conv;
  }
  /**
   * The AI Agent Tool runs as a tool named after its node: an agent starting
   * while such a call is outstanding is that tool's sub-agent. With a single
   * outstanding call anywhere in the execution, that call is the only candidate.
   */
  claimTool(agentNode) {
    const want = toolNameOf(agentNode).toLowerCase();
    const open = [];
    for (const c of this.conversations) {
      if (c.ended) continue;
      for (const t of c.pending.values()) if (!t.claimed) open.push(t);
    }
    const hit = open.find((t) => t.name.toLowerCase() === want) ?? (open.length === 1 ? open[0] : void 0);
    if (hit) hit.claimed = true;
    return hit;
  }
  /** ToolMessages answering this conversation's outstanding calls close those tools. */
  settleTools(conv, messages) {
    for (const m of messages) {
      if (m.role !== "tool") continue;
      const id = m.tool_call_id;
      if (typeof id !== "string") continue;
      const tool = conv.pending.get(id);
      if (!tool) continue;
      conv.pending.delete(id);
      this.traced.handler.handleToolEnd(m.content, tool.runId);
    }
  }
  /** After a model reply: requested tools start; a plain reply is the answer so far. */
  recordReply(conv, output) {
    const gen = firstGeneration(output);
    const message = gen?.message;
    const calls = isRec2(message) && Array.isArray(message.tool_calls) ? message.tool_calls.filter(isRec2) : [];
    let answer = isRec2(message) ? message.content : gen?.text;
    for (const call of calls) {
      const name = typeof call.name === "string" && call.name !== "" ? call.name : "tool";
      if (name === FINAL_ANSWER_TOOL) {
        if (answer === void 0 || answer === "") answer = call.args;
        continue;
      }
      if (typeof call.id !== "string" || call.id === "") continue;
      const runId2 = (0, import_node_crypto5.randomUUID)();
      conv.pending.set(call.id, { runId: runId2, name, claimed: false });
      this.traced.handler.handleToolStart({ name }, JSON.stringify(call.args ?? {}), runId2, conv.id, [], {}, name, call.id);
    }
    conv.lastOutput = answer;
    conv.lastError = void 0;
  }
  failReply(conv, err) {
    conv.lastError = err;
  }
  /**
   * Ends every conversation of `convs` that has no outstanding tool call and
   * waits (bounded) for the final writes of the turns that ended.
   */
  async settle(convs) {
    const ended = [];
    for (const c of convs) {
      if (c.ended || c.inflight > 0 || c.calls === 0 || c.pending.size > 0) continue;
      this.end(c, c.lastError !== void 0 ? { error: c.lastError } : { output: c.lastOutput });
      ended.push(c);
    }
    await Promise.all(ended.filter((c) => c.root).map((c) => this.traced.tracer.flush(c.id, this.opts.flushMs)));
    this.maybeRelease();
  }
  touch() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.interrupt(`no agent activity for ${Math.round(this.opts.idleMs / 1e3)}s`), this.opts.idleMs);
    this.timer.unref();
  }
  /** Ends everything still open: sub-agents first, then the turns that hold them. */
  interrupt(reason) {
    try {
      const open = this.conversations.filter((c) => !c.ended);
      if (open.length > 0) this.opts.log(`execution ${this.info.executionId}: ${open.length} open agent run(s) interrupted (${reason})`);
      for (const c of [...open.filter((x) => !x.root), ...open.filter((x) => x.root)]) this.end(c, { error: new IdleInterrupt(reason) });
    } catch (err) {
      this.opts.log(`interrupt failed: ${errorMessage(err)}`);
    }
    this.maybeRelease();
  }
  end(c, r) {
    c.ended = true;
    const { handler } = this.traced;
    if (r.error !== void 0) handler.handleChainError(r.error, c.id);
    else handler.handleChainEnd({ output: r.output }, c.id);
  }
  maybeRelease() {
    if (this.conversations.length === 0 || this.conversations.some((c) => !c.ended)) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = void 0;
    this.info.cancelSignal?.removeEventListener("abort", this.onAbort);
    this.release(this);
  }
};
var ModelEventRouter = class _ModelEventRouter {
  constructor(execution, agentNode, log) {
    this.execution = execution;
    this.agentNode = agentNode;
    this.log = log;
  }
  execution;
  agentNode;
  log;
  static NAME = "agent_trace_n8n";
  name = _ModelEventRouter.NAME;
  lc_serializable = false;
  ignoreLLM = false;
  ignoreChain = true;
  ignoreAgent = true;
  ignoreRetriever = true;
  ignoreCustomEvent = true;
  raiseError = false;
  awaitHandlers = true;
  runs = /* @__PURE__ */ new Map();
  touched = /* @__PURE__ */ new Set();
  copy() {
    return this;
  }
  toJSON() {
    return { lc: 1, type: "not_implemented", id: ["agent_trace_n8n"] };
  }
  handleChatModelStart(serialized, messages, runId2, _parentRunId, extraParams, tags, metadata, runName) {
    this.safe("chatModelStart", () => {
      const raw = Array.isArray(messages?.[0]) ? messages[0] : [];
      this.start(raw.map(toChatMessage), runId2, (exec, conv) => exec.traced.handler.handleChatModelStart(serialized, [raw], runId2, conv.id, extraParams, tags, metadata, runName));
    });
  }
  handleLLMStart(serialized, prompts, runId2, _parentRunId, extraParams, tags, metadata, runName) {
    this.safe("llmStart", () => {
      const list = Array.isArray(prompts) ? prompts : [];
      this.start(
        list.map((p) => ({ role: "user", content: p })),
        runId2,
        (exec, conv) => exec.traced.handler.handleLLMStart(serialized, list, runId2, conv.id, extraParams, tags, metadata, runName)
      );
    });
  }
  handleLLMEnd(output, runId2) {
    this.safe("llmEnd", () => {
      const conv = this.finish(runId2);
      if (!conv) return;
      const exec = this.execution();
      const reply2 = snapshotResult(output);
      exec.traced.handler.handleLLMEnd(reply2, runId2);
      exec.recordReply(conv, reply2);
      exec.touch();
    });
  }
  handleLLMError(err, runId2) {
    this.safe("llmError", () => {
      const conv = this.finish(runId2);
      if (!conv) return;
      const exec = this.execution();
      exec.traced.handler.handleLLMError(err, runId2);
      exec.failReply(conv, err);
      exec.touch();
    });
  }
  /** The node's `closeFunction`: runs after every agent node run. Never rejects. */
  async close() {
    try {
      if (this.touched.size === 0) return;
      const convs = [...this.touched];
      this.touched.clear();
      await this.execution().settle(convs);
    } catch (err) {
      this.log(`close failed: ${errorMessage(err)}`);
    }
  }
  start(messages, runId2, forward) {
    const exec = this.execution();
    const conv = exec.conversationFor(this.agentNode, messages);
    exec.settleTools(conv, messages);
    conv.inflight++;
    conv.calls++;
    this.runs.set(runId2, conv);
    this.touched.add(conv);
    forward(exec, conv);
    exec.touch();
  }
  finish(runId2) {
    const conv = this.runs.get(runId2);
    if (!conv) return void 0;
    this.runs.delete(runId2);
    conv.inflight = Math.max(0, conv.inflight - 1);
    return conv;
  }
  safe(op, fn) {
    try {
      fn();
    } catch (err) {
      this.log(`${op} failed: ${errorMessage(err)}`);
    }
  }
};
var TraceRegistry = class {
  constructor(pool, opts) {
    this.pool = pool;
    this.opts = opts;
  }
  pool;
  opts;
  executions = /* @__PURE__ */ new Map();
  /**
   * A router for one agent node run. The execution's tracer is fixed by the
   * first Agent Trace node that runs in it, so a sub-agent always nests in
   * the same trace as the agent that called it.
   */
  router(info, agentNode) {
    const resolve = () => {
      let e = this.executions.get(info.executionId);
      if (!e) {
        e = new ExecutionTrace(info, this.pool.get(info.settings, info.sessionId), this.opts, (done) => {
          if (this.executions.get(done.info.executionId) === done) this.executions.delete(done.info.executionId);
        });
        this.executions.set(info.executionId, e);
      }
      return e;
    };
    return new ModelEventRouter(resolve, agentNode, this.opts.log);
  }
  /** Executions with agent runs still open (diagnostics / tests). */
  get size() {
    return this.executions.size;
  }
};

// src/attach.ts
var isManager = (v) => v !== null && typeof v === "object" && Array.isArray(v.handlers) && typeof v.addHandler === "function" && typeof v.removeHandler === "function";
function attachRouter(model, router) {
  if (model === null || typeof model !== "object") return false;
  const m = model;
  const cbs = m.callbacks;
  const ours = (h) => h !== null && typeof h === "object" && h.name === ModelEventRouter.NAME;
  if (cbs === void 0 || cbs === null) {
    m.callbacks = [router];
  } else if (Array.isArray(cbs)) {
    const next = [router, ...cbs.filter((h) => !ours(h))];
    cbs.splice(0, cbs.length, ...next);
  } else if (isManager(cbs)) {
    for (const h of [...cbs.handlers]) if (ours(h)) cbs.removeHandler(h);
    cbs.addHandler(router, false);
    const i = cbs.handlers.indexOf(router);
    if (i > 0) cbs.handlers.unshift(...cbs.handlers.splice(i, 1));
  } else {
    return false;
  }
  const fields = m.fields;
  if (fields !== null && typeof fields === "object" && !Array.isArray(fields)) {
    const f = fields;
    if (f.callbacks !== m.callbacks && (f.callbacks === void 0 || f.callbacks === null || Array.isArray(f.callbacks))) f.callbacks = m.callbacks;
  }
  return true;
}

// test/router.test.ts
var MemoryTransport = class {
  shipped = [];
  async ship(agent, sessionId, key, draft) {
    this.shipped.push({ agent, sessionId, key, draft: structuredClone(draft) });
    return "ok";
  }
  last(key) {
    const all = key ? this.shipped.filter((s2) => s2.key === key) : this.shipped;
    const s = all[all.length - 1];
    import_strict.default.ok(s, "nothing shipped");
    return s;
  }
};
var SYSTEM = { type: "system", content: "You are a helpful assistant" };
var HUMAN = { type: "human", content: "What is 6*7? Also ask the research agent about cats." };
var SUB_HUMAN = { type: "human", content: "Tell me one fact about cats" };
var MODEL = { lc: 1, type: "constructor", id: ["langchain", "chat_models", "openai", "ChatOpenAI"] };
var PARAMS = { invocation_params: { model: "gpt-4o-mini" } };
var META = { ls_provider: "openai", ls_model_name: "gpt-4o-mini" };
var CALLS = [
  { id: "call_calc", name: "Calculator", args: { input: "6*7" }, type: "tool_call" },
  { id: "call_research", name: "Research_Agent", args: { query: "Tell me one fact about cats" }, type: "tool_call" }
];
var reply = (content, toolCalls = []) => ({
  generations: [
    [
      {
        text: content,
        message: {
          type: "ai",
          id: `chatcmpl-${Math.random().toString(36).slice(2)}`,
          content,
          tool_calls: toolCalls,
          response_metadata: { model_name: "gpt-4o-mini-2024", finish_reason: toolCalls.length ? "tool_calls" : "stop" },
          usage_metadata: { input_tokens: 20, output_tokens: 7, total_tokens: 27 }
        }
      }
    ]
  ],
  llmOutput: {}
});
var runSeq = 0;
var runId = () => `00000000-0000-4000-8000-${String(++runSeq).padStart(12, "0")}`;
var n8nLlmTracing = () => ({
  name: "N8nLlmTracing",
  handleLLMEnd(output) {
    const o = output;
    o.generations = o.generations.map((row) => row.map((g) => ({ text: g.text, generationInfo: g.generationInfo })));
  }
});
async function agentRun(reg, info, agentNode, messages, output) {
  const model = { callbacks: [n8nLlmTracing()] };
  const router = reg.router(info, agentNode);
  import_strict.default.equal(attachRouter(model, router), true);
  const id = runId();
  const parent = runId();
  for (const h of model.callbacks) h.handleChatModelStart?.(MODEL, [messages], id, parent, PARAMS, [], META);
  for (const h of model.callbacks) h.handleLLMEnd?.(output, id);
  await router.close();
}
async function replay(mode) {
  const transport = new MemoryTransport();
  const reg = new TraceRegistry(new TracerPool(() => transport), { idleMs: 6e4, flushMs: 2e3, log: () => void 0 });
  const settings = { mode, identity: { orgId: "org-1", orgName: "Acme", accountId: null, accountName: "ops" } };
  const info = { executionId: `exec-${mode}`, sessionId: `chat-${mode}`, settings, workflowId: "wf1", workflowName: "Trace demo" };
  await agentRun(reg, info, "AI Agent", [SYSTEM, HUMAN], reply("", CALLS));
  await agentRun(reg, info, "Research Agent", [SYSTEM, SUB_HUMAN], reply("Cats sleep 12-16 hours a day."));
  await agentRun(
    reg,
    info,
    "AI Agent",
    [
      SYSTEM,
      HUMAN,
      { type: "ai", content: "", tool_calls: CALLS },
      { type: "tool", content: "42", tool_call_id: "call_calc", name: "Calculator" },
      { type: "tool", content: "Cats sleep 12-16 hours a day.", tool_call_id: "call_research", name: "Research_Agent" }
    ],
    reply("6*7 is 42, and cats sleep 12-16 hours a day.")
  );
  return { transport, reg };
}
function shape(d) {
  const tool = (t) => ({ name: t.name, id: t.id, input: t.input, output: t.output, open: t.open, subagents: t.subagents.map(sub) });
  const sub = (s) => ({ name: s.name, type: s.type, status: s.status, output: s.output, generations: s.generations.map(gen) });
  const gen = (g) => ({ model: g.model, input: g.input, output: g.output, usage: g.usage, tools: g.toolCalls.map(tool) });
  return { prompt: d.userPrompt, status: d.status, finalOutput: d.finalOutput, identity: d.identity, generations: d.generations.map(gen), subagents: d.subagents.map(sub) };
}
(0, import_node_test.describe)("n8n agent-trace router", () => {
  let home;
  (0, import_node_test.before)(() => {
    home = (0, import_node_fs7.mkdtempSync)((0, import_node_path7.join)((0, import_node_os3.tmpdir)(), "atf-n8n-"));
    process.env.AGENT_TRACE_HOME = home;
  });
  (0, import_node_test.after)(() => (0, import_node_fs7.rmSync)(home, { recursive: true, force: true }));
  (0, import_node_test.it)("rebuilds turn -> generations -> tools -> sub-agent from engine-driven model calls", async () => {
    const { transport, reg } = await replay("stop");
    import_strict.default.equal(transport.shipped.length, 1, "stop mode ships once, at turn end");
    const { agent, sessionId, draft } = transport.last();
    import_strict.default.equal(agent, "n8n");
    import_strict.default.equal(sessionId, "chat-stop");
    import_strict.default.equal(draft.status, "completed");
    import_strict.default.equal(draft.closed, true);
    import_strict.default.equal(draft.userPrompt, HUMAN.content);
    import_strict.default.equal(draft.finalOutput, "6*7 is 42, and cats sleep 12-16 hours a day.");
    import_strict.default.deepEqual(draft.identity, { orgId: "org-1", orgName: "Acme", accountId: null, accountName: "ops" });
    import_strict.default.equal(draft.metadata.execution_id, "exec-stop");
    import_strict.default.equal(draft.metadata.workflow, "Trace demo");
    import_strict.default.equal(draft.metadata.agent_node, "AI Agent");
    import_strict.default.equal(draft.generations.length, 2, "two model calls of the main agent");
    const [g1, g2] = draft.generations;
    import_strict.default.ok(g1 && g2);
    import_strict.default.equal(g1.model, "gpt-4o-mini-2024");
    import_strict.default.deepEqual(g1.usage, { input: 20, output: 7, cacheRead: 0, cacheWrite: 0 });
    import_strict.default.deepEqual(
      g1.toolCalls.map((t) => [t.name, t.id, t.output, t.open]),
      [
        ["Calculator", "call_calc", "42", false],
        ["Research_Agent", "call_research", "Cats sleep 12-16 hours a day.", false]
      ]
    );
    import_strict.default.deepEqual(g1.toolCalls[0]?.input, { input: "6*7" });
    const research = g1.toolCalls[1];
    import_strict.default.ok(research);
    import_strict.default.equal(research.subagents.length, 1, "sub-agent nests under its tool");
    const sub = research.subagents[0];
    import_strict.default.ok(sub);
    import_strict.default.equal(sub.name, "Research Agent");
    import_strict.default.equal(sub.type, "agent-as-tool");
    import_strict.default.equal(sub.generations.length, 1);
    import_strict.default.equal(sub.output, "Cats sleep 12-16 hours a day.");
    import_strict.default.equal(draft.subagents.length, 0, "no stray top-level sub-agent");
    import_strict.default.equal(g2.toolCalls.length, 0);
    import_strict.default.equal(reg.size, 0, "finished executions are released");
  });
  (0, import_node_test.it)("stream mode ships while running and ends structurally identical to stop mode", async () => {
    const stop = (await replay("stop")).transport.last();
    const { transport } = await replay("stream");
    import_strict.default.ok(transport.shipped.length > 1, "stream mode ships during the turn");
    import_strict.default.ok(transport.shipped.some((s) => !s.draft.closed), "an open snapshot was shipped");
    const stream = transport.last();
    import_strict.default.equal(stream.draft.closed, true);
    import_strict.default.deepEqual(shape(stream.draft), shape(stop.draft));
  });
  (0, import_node_test.it)("ends a turn left open by a stalled execution as interrupted", async () => {
    const transport = new MemoryTransport();
    const reg = new TraceRegistry(new TracerPool(() => transport), { idleMs: 30, flushMs: 500, log: () => void 0 });
    const info = { executionId: "exec-idle", sessionId: "s", settings: { mode: "stop", identity: null } };
    await agentRun(reg, info, "AI Agent", [SYSTEM, HUMAN], reply("", CALLS));
    import_strict.default.equal(transport.shipped.length, 0, "tools outstanding: the turn stays open");
    await new Promise((r) => setTimeout(r, 120));
    const { draft } = transport.last();
    import_strict.default.equal(draft.status, "interrupted");
    import_strict.default.equal(draft.generations[0]?.toolCalls.every((t) => !t.open), true);
    import_strict.default.equal(reg.size, 0);
  });
  (0, import_node_test.it)("ends the turn when the execution is cancelled", async () => {
    const transport = new MemoryTransport();
    const reg = new TraceRegistry(new TracerPool(() => transport), { idleMs: 6e4, flushMs: 500, log: () => void 0 });
    const abort = new AbortController();
    const info = { executionId: "exec-cancel", sessionId: "s", settings: { mode: "stop", identity: null }, cancelSignal: abort.signal };
    await agentRun(reg, info, "AI Agent", [SYSTEM, HUMAN], reply("", CALLS));
    abort.abort();
    await new Promise((r) => setTimeout(r, 20));
    import_strict.default.equal(transport.last().draft.status, "interrupted");
  });
  (0, import_node_test.it)("records a failed model call as a failed turn and never throws", async () => {
    const transport = new MemoryTransport();
    const reg = new TraceRegistry(new TracerPool(() => transport), { idleMs: 6e4, flushMs: 500, log: () => void 0 });
    const info = { executionId: "exec-err", sessionId: "s", settings: { mode: "stop", identity: null } };
    const router = reg.router(info, "AI Agent");
    const id = runId();
    router.handleChatModelStart(MODEL, [[SYSTEM, HUMAN]], id, void 0, PARAMS, [], META);
    router.handleLLMError(new Error("429 rate limited"), id);
    router.handleLLMEnd(void 0, "not-a-run");
    router.handleChatModelStart(void 0, void 0, "x");
    await router.close();
    const { draft } = transport.last();
    import_strict.default.equal(draft.status, "error");
    import_strict.default.match(String(draft.metadata.error), /429/);
  });
  (0, import_node_test.it)("replaces its own handler on a reused model and keeps n8n's", () => {
    const reg = new TraceRegistry(new TracerPool(() => new MemoryTransport()), { idleMs: 6e4, flushMs: 500, log: () => void 0 });
    const info = { executionId: "e", sessionId: "s", settings: { mode: "stop", identity: null } };
    const model = { callbacks: [{ name: "N8nLlmTracing" }] };
    attachRouter(model, reg.router(info, "A"));
    attachRouter(model, reg.router(info, "A"));
    import_strict.default.deepEqual(
      model.callbacks.map((h) => h.name),
      [ModelEventRouter.NAME, "N8nLlmTracing"]
    );
    import_strict.default.equal(attachRouter("not a model", reg.router(info, "A")), false);
  });
  (0, import_node_test.it)("survives a model that rebuilds itself from its constructor fields (ChatOpenAI.withConfig)", () => {
    const reg = new TraceRegistry(new TracerPool(() => new MemoryTransport()), { idleMs: 6e4, flushMs: 500, log: () => void 0 });
    const info = { executionId: "e2", sessionId: "s", settings: { mode: "stop", identity: null } };
    class FieldsModel {
      constructor(fields) {
        this.fields = fields;
        this.callbacks = fields.callbacks;
      }
      fields;
      callbacks;
      withConfig() {
        return new FieldsModel(this.fields);
      }
    }
    const shared = new FieldsModel({ callbacks: [{ name: "N8nLlmTracing" }] });
    import_strict.default.equal(attachRouter(shared, reg.router(info, "A")), true);
    import_strict.default.deepEqual(shared.withConfig().callbacks?.map((h) => h.name), [ModelEventRouter.NAME, "N8nLlmTracing"]);
    const bare = new FieldsModel({});
    import_strict.default.equal(attachRouter(bare, reg.router(info, "A")), true);
    import_strict.default.deepEqual(bare.withConfig().callbacks?.map((h) => h.name), [ModelEventRouter.NAME]);
  });
});
(0, import_node_test.describe)("settings", () => {
  (0, import_node_test.it)("prefers the credential, falls back to env, never keys on the raw token", () => {
    const env = { AGENT_TRACE_ENDPOINT: "http://127.0.0.1:4332", AGENT_TRACE_TOKEN: "env-token-0123456789", AGENT_TRACE_ORG: "EnvOrg", AGENT_TRACE_MODE: "stream" };
    import_strict.default.equal(resolveMode("env", env), "stream");
    import_strict.default.equal(resolveMode("stop", env), "stop");
    const fromEnv = resolveSettings("stream", void 0, env);
    import_strict.default.ok(fromEnv.ok);
    import_strict.default.deepEqual(fromEnv.settings.target, { url: "http://127.0.0.1:4332", auth: { kind: "bearer", token: "env-token-0123456789" } });
    import_strict.default.equal(fromEnv.settings.identity?.orgName, "EnvOrg");
    const fromCred = resolveSettings("stop", { endpoint: "https://collector.example", token: "cred-token-0123456789", accountName: "bot" }, env);
    import_strict.default.ok(fromCred.ok);
    import_strict.default.deepEqual(fromCred.settings.target?.auth, { kind: "bearer", token: "cred-token-0123456789" });
    import_strict.default.equal(fromCred.settings.identity?.accountName, "bot");
    import_strict.default.equal(fromCred.settings.identity?.orgName, "EnvOrg");
    import_strict.default.equal(settingsKey(fromCred.settings).includes("cred-token"), false);
  });
  (0, import_node_test.it)("refuses an endpoint without a usable token, without echoing it", () => {
    const r = resolveSettings("stop", { endpoint: "http://x:1", token: "short" }, {});
    import_strict.default.equal(r.ok, false);
    import_strict.default.equal(!r.ok && r.reason.includes("short"), false);
    import_strict.default.equal(resolveSettings("stop", { endpoint: "ftp://x", token: "0123456789abcdef0" }, {}).ok, false);
    const local = resolveSettings("stop", void 0, {});
    import_strict.default.ok(local.ok);
    import_strict.default.equal(local.settings.target, void 0);
    import_strict.default.equal(local.settings.identity, null);
  });
  (0, import_node_test.it)("a URL + key pair wins over the legacy endpoint, keeps the path prefix, never keys on the secret", () => {
    const env = { AGENT_TRACE_ENDPOINT: "http://127.0.0.1:4332", AGENT_TRACE_TOKEN: "env-token-0123456789", AGENT_TRACE_PUBLIC_KEY: "pk-at-env" };
    const r = resolveSettings("stream", { url: "https://rota.example/agenttrace/", secretKey: "sk-at-cred-secret" }, env);
    import_strict.default.ok(r.ok);
    import_strict.default.deepEqual(r.settings.target, { url: "https://rota.example/agenttrace", auth: { kind: "basic", publicKey: "pk-at-env", secretKey: "sk-at-cred-secret" } });
    import_strict.default.equal(settingsKey(r.settings).includes("sk-at-cred"), false);
    import_strict.default.notEqual(settingsKey(r.settings), settingsKey({ ...r.settings, target: { url: "https://rota.example/agenttrace", auth: { kind: "basic", publicKey: "pk-at-env", secretKey: "sk-other" } } }));
  });
  (0, import_node_test.it)("refuses a URL without both keys or with credentials embedded, without echoing secrets", () => {
    const missing = resolveSettings("stop", { url: "https://rota.example/agenttrace", publicKey: "pk-at-x" }, {});
    import_strict.default.equal(missing.ok, false);
    const embedded = resolveSettings("stop", { url: "https://u:sk-at-leak@rota.example", publicKey: "pk-at-x", secretKey: "sk-at-y" }, {});
    import_strict.default.equal(embedded.ok, false);
    import_strict.default.equal(!embedded.ok && embedded.reason.includes("sk-at"), false);
    import_strict.default.equal(resolveSettings("stop", { url: "https://rota.example", publicKey: "pk:x", secretKey: "sk-at-y" }, {}).ok, false);
  });
  (0, import_node_test.it)("matches n8n's tool naming for sub-agents", () => {
    import_strict.default.equal(toolNameOf("Research Agent"), "Research_Agent");
    import_strict.default.equal(toolNameOf("Ask: the (expert)!"), "Ask_the_expert_");
  });
});
//# sourceMappingURL=router.test.cjs.map
