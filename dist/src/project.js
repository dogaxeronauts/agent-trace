import { blobHash, Kind, LevelCode, Part, TEXT_PARTS, ATF_VERSION } from "./format/atf.js";
import { canonicalJson, collectRefs, encodeAttrs, escapeRefs, mayHoldRefs, REF_KEY, REF_THRESHOLD } from "./format/refs.js";
import { CHUNK_DEFAULTS, CHUNK_THRESHOLD, chunkText } from "./format/cdc.js";
import { parseCatN } from "./format/derive.js";
import { Masker } from "./core/mask.js";
import { spanIdFor, traceIdFor } from "./core/ids.js";
import { addUsage, emptyUsage } from "./core/model.js";
import { skillsForToolCall } from "./skills.js";
/** Below this, a derivation record saves too little to be worth an extra object. */
const DERIVE_MIN_BYTES = 512;
/** Statuses rendered as WARNING rather than ERROR. */
const WARNING_FAILURES = new Set(["incomplete", "permission_denied", "interrupt", "interrupted", "aborted", "cancelled"]);
const STATUS_MSG_MAX = 500;
const SHELL_NAMES = /^(shell|bash|powershell|run_terminal_cmd|terminal)$/i;
const EDIT_NAMES = /^(write|edit|multiedit|strreplace|str_replace|search_replace|notebookedit|apply_patch|delete|deletefile|edit_file)$/i;
const READ_NAMES = /^(read|readfile|read_file|notebookread)$/i;
const isRecord = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v) => (typeof v === "string" && v.length > 0 ? v : undefined);
/** Plugin naming order: skill → CallDynamicTool → `server.tool` → tool name. */
export function identifyTool(call) {
    const input = isRecord(call.input) ? call.input : {};
    const skills = skillsForToolCall(call);
    if (/^skill$/i.test(call.name)) {
        const skill = str(input.skill) ?? str(input.command) ?? str(input.name);
        if (skill)
            return { kind: Kind.skill, name: `skill:${skill}`, skills: [skill] };
    }
    if (skills.length > 0)
        return { kind: Kind.skill, name: `skill:${skills.join(",")}`, skills };
    if (/^calldynamictool$/i.test(call.name)) {
        const server = str(input.server) ?? str(input.serverName) ?? str(input.server_name);
        const tool = str(input.toolName) ?? str(input.tool_name) ?? str(input.name);
        if (tool)
            return { kind: Kind.mcp, name: server ? `${server}.${tool}` : tool, skills, ...(server ? { server } : {}) };
    }
    const claudeMcp = /^mcp__(.+?)__(.+)$/.exec(call.name);
    if (claudeMcp)
        return { kind: Kind.mcp, name: `${claudeMcp[1]}.${claudeMcp[2]}`, skills, server: claudeMcp[1] };
    if (call.server) {
        const tool = call.name.replace(/^mcp[:_.-]+/i, "").replace(new RegExp(`^${escapeRe(call.server)}[:_.-]+`, "i"), "");
        return { kind: Kind.mcp, name: `${call.server}.${tool}`, skills, server: call.server };
    }
    if (SHELL_NAMES.test(call.name) || call.sources.includes("beforeShellExecution"))
        return { kind: Kind.shell, name: call.name, skills };
    if (call.edits !== undefined || EDIT_NAMES.test(call.name))
        return { kind: Kind.file_edit, name: call.name, skills };
    if (READ_NAMES.test(call.name) || call.sources.includes("beforeReadFile"))
        return { kind: Kind.file_read, name: call.name, skills };
    return { kind: Kind.tool, name: call.name, skills };
}
function escapeRe(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
export function toolLevel(call) {
    if (call.failure) {
        const warn = call.failure.interrupt === true || WARNING_FAILURES.has(call.failure.type ?? "");
        const msg = call.failure.message ?? call.failure.type ?? (warn ? "interrupted" : "failed");
        return { level: warn ? LevelCode.WARNING : LevelCode.ERROR, statusMsg: clipMsg(msg) };
    }
    if (call.errorText !== undefined)
        return { level: LevelCode.ERROR, statusMsg: clipMsg(call.errorText) };
    return { level: LevelCode.DEFAULT, statusMsg: null };
}
/** statusMsg is a derived one-liner; the full text always remains in the output blob. */
function clipMsg(s) {
    const line = s.trim();
    return line.length > STATUS_MSG_MAX ? `${line.slice(0, STATUS_MSG_MAX)}…` : line;
}
const usageTuple = (u) => (u ? [u.input, u.output, u.cacheRead, u.cacheWrite] : null);
class Projector {
    traceId;
    masker;
    closed;
    opts;
    spans = [];
    blobs = new Map();
    /** Hashes whose body is (canonical) JSON and may therefore hold refs. */
    jsonBodies = new Set();
    labels = new Set();
    put = (body, json) => this.store(body, json);
    stats = { tools: 0, errors: 0, warnings: 0, maxLevel: LevelCode.DEFAULT, generations: 0, usage: emptyUsage(), kinds: {}, skills: [] };
    constructor(traceId, masker, closed, opts) {
        this.traceId = traceId;
        this.masker = masker;
        this.closed = closed;
        this.opts = opts;
    }
    store(body, json) {
        const hash = blobHash(body);
        if (!this.blobs.has(hash))
            this.blobs.set(hash, { hash, body });
        if (json)
            this.jsonBodies.add(hash);
        return hash;
    }
    /** JSON body of a value: canonical and escaped in compact mode, exactly v1 otherwise. */
    jsonBody(masked) {
        return this.opts.compact ? canonicalJson(escapeRefs(masked)) : JSON.stringify(masked);
    }
    /**
     * A tool_result wrapper `{tool_use_id, content, …}` keeps its fields but its
     * payload moves to its own blob, encoded exactly like the tool span's output
     * (string → the string, else canonical JSON), so both share one hash.
     */
    toolResultBody(masked) {
        if (!this.opts.compact || !isRecord(masked))
            return undefined;
        const content = masked.content;
        if (!(typeof content === "string" ? content.length > 0 : isRecord(content) || Array.isArray(content)))
            return undefined;
        const wrapper = {};
        for (const [k, v] of Object.entries(masked))
            if (k !== "content" && v !== undefined)
                wrapper[k] = escapeRefs(v);
        wrapper.content = typeof content === "string" ? { [REF_KEY]: this.store(content, false) } : { [REF_KEY]: this.store(this.jsonBody(content), true), j: 1 };
        // The wrapper has a `content` key next to the others, so it is never ref- or lit-shaped itself.
        return canonicalJson(wrapper);
    }
    /** Content-addresses one value. Text parts store the string itself; others JSON. */
    ref(part, value) {
        if (value === undefined || value === null || value === "")
            return undefined;
        const masked = this.masker.deep(value);
        const text = TEXT_PARTS.has(part) && typeof masked === "string";
        // A text part holding a non-string is re-tagged raw so decoders never mis-parse.
        const effective = TEXT_PARTS.has(part) && !text ? Part.raw : part;
        if (text)
            return [effective, this.store(masked, false)];
        const body = (effective === Part.tool_result ? this.toolResultBody(masked) : undefined) ?? this.jsonBody(masked);
        return [effective, this.store(body, true)];
    }
    refs(...items) {
        const out = [];
        for (const [part, value] of items) {
            const r = this.ref(part, value);
            if (r)
                out.push(r);
        }
        return out;
    }
    attrs(value) {
        const out = {};
        for (const [k, v] of Object.entries(value))
            if (v !== undefined && !(isRecord(v) && Object.keys(v).length === 0) && !(Array.isArray(v) && v.length === 0))
                out[k] = v;
        const masked = this.masker.deep(out);
        return this.opts.compact ? encodeAttrs(masked, this.put, this.opts.refThreshold) : masked;
    }
    /**
     * Post-pass over the collected bodies: verified derivations first (they need
     * the whole source body to compare against), then content-defined chunking
     * of what is still large. Replaced bodies keep their hash as object id.
     */
    finish() {
        const deps = new Map();
        for (const hash of this.jsonBodies) {
            const body = this.blobs.get(hash)?.body;
            if (body === undefined || !mayHoldRefs(body))
                continue;
            const refs = collectRefs(JSON.parse(body));
            if (refs.size > 0)
                deps.set(hash, [...refs]);
        }
        const derivations = [];
        const manifests = [];
        if (!this.opts.compact)
            return { blobs: [...this.blobs.values()], manifests, derivations, deps };
        if (this.opts.derive) {
            for (const blob of [...this.blobs.values()]) {
                if (blob.body.length < DERIVE_MIN_BYTES)
                    continue;
                const parsed = parseCatN(blob.body);
                if (!parsed)
                    continue;
                const src = blobHash(parsed.src);
                if (src === blob.hash || !this.blobs.has(src))
                    continue;
                derivations.push({ hash: blob.hash, op: "cat-n", src, from: parsed.from });
                deps.set(blob.hash, [src, ...(deps.get(blob.hash) ?? [])]);
                this.blobs.delete(blob.hash);
            }
        }
        const chunk = this.opts.chunk;
        if (chunk) {
            for (const blob of [...this.blobs.values()]) {
                if (blob.body.length * 3 < this.opts.chunkThreshold)
                    continue;
                const length = Buffer.byteLength(blob.body, "utf8");
                if (length < this.opts.chunkThreshold)
                    continue;
                const pieces = chunkText(blob.body, chunk);
                if (pieces.length < 2)
                    continue;
                this.blobs.delete(blob.hash);
                const chunks = pieces.map((piece) => this.store(piece, false));
                manifests.push({ hash: blob.hash, length, chunks });
                deps.set(blob.hash, [...new Set([...chunks, ...(deps.get(blob.hash) ?? [])])]);
            }
        }
        return { blobs: [...this.blobs.values()], manifests, derivations, deps };
    }
    /** Unique label → span id. Repeated labels (same tool id reused) get a `#n` suffix in order. */
    id(label) {
        let unique = label;
        for (let n = 2; this.labels.has(unique); n++)
            unique = `${label}#${n}`;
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
            if (m.role === "user" && typeof m.content === "string")
                r = this.ref(Part.user, m.content);
            else if (m.role === "tool")
                r = this.ref(Part.tool_result, m.content);
            else
                r = this.ref(Part.raw, m);
            if (r)
                out.push(r);
        }
        return out;
    }
    outputParts(gen) {
        const out = [];
        for (const t of gen.thinking) {
            const r = this.ref(Part.thinking, t);
            if (r)
                out.push(r);
        }
        const content = gen.output.content;
        const blocks = Array.isArray(content) ? content : content === undefined || content === "" ? [] : [{ type: "text", text: content }];
        for (const b of blocks) {
            let r;
            if (isRecord(b) && b.type === "text" && typeof b.text === "string")
                r = this.ref(Part.text, b.text);
            else if (isRecord(b) && b.type === "tool_use")
                r = this.ref(Part.tool_call, b);
            else
                r = this.ref(Part.raw, b);
            if (r)
                out.push(r);
        }
        return out;
    }
    generation(gen, parentId, label, name) {
        this.stats.generations++;
        if (gen.usage)
            this.stats.usage = addUsage(this.stats.usage, gen.usage);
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
            attrs: this.attrs({ request_id: gen.requestId, thinking_count: gen.thinking.length || undefined, ...gen.extra }),
        });
    }
    tool(call, parentId, scope) {
        const ident = identifyTool(call);
        const { level, statusMsg } = toolLevel(call);
        this.stats.tools++;
        this.stats.kinds[ident.name] = (this.stats.kinds[ident.name] ?? 0) + 1;
        for (const s of ident.skills)
            if (!this.stats.skills.includes(s))
                this.stats.skills.push(s);
        if (level === LevelCode.ERROR)
            this.stats.errors++;
        if (level === LevelCode.WARNING)
            this.stats.warnings++;
        if (level > this.stats.maxLevel)
            this.stats.maxLevel = level;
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
                error: call.errorText !== undefined ? true : undefined,
                sources: call.sources,
                ...call.extra,
            }),
        });
        call.subagents.forEach((run, k) => this.subagent(run, spanId, `${label}/sub:${run.id ?? k}/`));
    }
    subagent(run, parentId, scope) {
        const spanId = this.id(`${scope}run`);
        const running = !this.closed && (run.missingStop === true || run.status === "running");
        const failed = run.status === "error" || run.status === "failed";
        const level = failed ? LevelCode.ERROR : this.closed && run.missingStop ? LevelCode.WARNING : LevelCode.DEFAULT;
        if (level > this.stats.maxLevel)
            this.stats.maxLevel = level;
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
            statusMsg: failed ? (run.status ?? null) : this.closed && run.missingStop ? "subagentStop not observed" : null,
            usage: null,
            in: this.refs([Part.user, run.task]),
            out: this.refs([Part.text, run.output]),
            attrs: this.attrs({ subagent_id: run.id, type: run.type, description: run.description, status: run.status, missing_stop: run.missingStop || undefined, ...run.extra }),
        });
        run.generations.forEach((gen, i) => {
            this.generation(gen, spanId, `${scope}gen:${gen.requestId ?? i}`, "LLM Subagent");
            gen.toolCalls.forEach((call) => this.tool(call, spanId, scope));
        });
    }
}
export const DEFAULT_PROJECT_OPTIONS = Object.freeze({
    compact: true,
    refThreshold: REF_THRESHOLD,
    chunk: CHUNK_DEFAULTS,
    chunkThreshold: CHUNK_THRESHOLD,
    derive: true,
});
/** v1-identical output: for compatibility checks and before/after measurements. */
export const LEGACY_PROJECT_OPTIONS = Object.freeze({ compact: false });
export function projectTurn(turn, masker = new Masker(), options = {}) {
    const opts = { ...DEFAULT_PROJECT_OPTIONS, ...options };
    if (!(opts.refThreshold > 0))
        throw new RangeError(`refThreshold must be positive, got ${opts.refThreshold}`);
    const traceId = traceIdFor(turn.agent, turn.sessionId, turn.turnNumber);
    const p = new Projector(traceId, masker, turn.closed, opts);
    const rootId = p.id("root");
    // Children first (they feed the root's rollups), root inserted at the front.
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
            attrs: p.attrs({ trigger: c.trigger, ...c.detail }),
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
            attrs: p.attrs(e.detail),
        });
    });
    const quiet = turn.events.filter((e) => e.quiet);
    const s = p.stats;
    const usage = s.generations > 0 && (s.usage.input || s.usage.output || s.usage.cacheRead || s.usage.cacheWrite) ? s.usage : turn.usage;
    const rootUsage = turn.usage && !(s.usage.input || s.usage.output || s.usage.cacheRead || s.usage.cacheWrite) ? turn.usage : undefined;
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
        in: p.refs([Part.user, turn.userPrompt], [Part.attachment, turn.attachments.length ? turn.attachments : undefined], [Part.raw, quiet.length ? quiet : undefined]),
        out: p.refs([Part.text, turn.finalOutput]),
        attrs: p.attrs({
            atf: opts.compact ? ATF_VERSION : 1,
            status: turn.status,
            closed_by: turn.closedBy,
            generation_count: s.generations,
            tool_call_count: s.tools,
            tool_error_count: s.errors,
            tool_warning_count: s.warnings,
            max_tool_level: s.maxLevel,
            tool_names: s.kinds,
            skills: s.skills,
            usage_total: usage ? [usage.input, usage.output, usage.cacheRead, usage.cacheWrite] : undefined,
            ...turn.metadata,
        }),
    };
    // Root masks run last so `masked` covers it; the count itself is not a secret.
    root.attrs.masked = masker.count || undefined;
    if (root.attrs.masked === undefined)
        delete root.attrs.masked;
    const objects = p.finish();
    return {
        trace: { traceId, agent: turn.agent, sessionId: turn.sessionId, turn: turn.turnNumber, cwd: turn.cwd ?? null, userId: turn.userId ?? null, identity: turn.identity ?? null },
        spans: [root, ...p.spans],
        ...objects,
        masked: masker.count,
    };
}
