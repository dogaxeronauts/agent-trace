import { randomUUID } from "node:crypto";
import { loadConfig } from "../core/config.js";
import { newToolCall } from "../core/model.js";
import { resolveIdentity } from "../identity.js";
import { logLine, shipSnapshot } from "./session.js";
/** Writes straight to the local sinks (.atf files). */
export class LocalTransport {
    cfg;
    constructor(cfg) {
        this.cfg = cfg;
    }
    async ship(agent, sessionId, key, draft) {
        const { turnNumber, report } = await shipSnapshot(this.cfg, agent, sessionId, key, draft);
        return `turn=${turnNumber} ${report.summary}`;
    }
}
const now = () => Date.now();
export function errorMessage(err) {
    if (err instanceof Error)
        return err.message || err.name;
    if (typeof err === "string")
        return err;
    try {
        return JSON.stringify(err);
    }
    catch {
        return String(err);
    }
}
function textOf(value) {
    if (value === undefined || value === null)
        return undefined;
    if (typeof value === "string")
        return value;
    try {
        return JSON.stringify(value);
    }
    catch {
        return String(value);
    }
}
const toMessage = (o) => (o === undefined ? { role: "assistant", content: "" } : typeof o === "string" ? { role: "assistant", content: o } : o);
export class GenerationHandle {
    gen;
    scope;
    constructor(gen, scope) {
        this.gen = gen;
        this.scope = scope;
    }
    end(e = {}) {
        this.scope.guard("generation.end", () => {
            const g = this.gen;
            g.endMs = e.endMs ?? now();
            g.output = toMessage(e.output);
            if (e.model)
                g.model = e.model;
            if (e.usage)
                g.usage = e.usage;
            if (e.thinking?.length)
                g.thinking = e.thinking;
            if (e.extra)
                Object.assign(g.extra, e.extra);
            // The request id keys the span; one learned only at the end must not re-key a
            // span stream mode already wrote (that would leave the streamed copy orphaned).
            if (e.requestId && !g.requestId)
                g.extra.requestId = e.requestId;
            // The framework appends this answer to the history: the next request's delta starts after it.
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
}
export class ToolHandle {
    call;
    scope;
    constructor(call, scope) {
        this.call = call;
        this.scope = scope;
    }
    end(output, endMs) {
        this.scope.guard("tool.end", () => {
            this.call.open = false;
            this.call.endMs = endMs ?? now();
            if (output !== undefined)
                this.call.output = output;
        });
    }
    fail(err, failure = {}, endMs) {
        this.scope.guard("tool.fail", () => {
            this.call.open = false;
            this.call.endMs = endMs ?? now();
            this.call.failure = { message: errorMessage(err), ...failure };
        });
    }
}
/** A place generations, tools and subagents hang off: the turn root or a subagent. */
export class Scope {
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
            if (s.model)
                gen.model = s.model;
            if (s.requestId)
                gen.requestId = s.requestId;
            this.generations.push(gen);
        });
        return handle;
    }
    startTool(s) {
        const call = newToolCall({ name: s.name, startMs: s.startMs ?? now(), endMs: s.startMs ?? now(), input: s.input, open: true, sources: ["sdk"] });
        const handle = new ToolHandle(call, this);
        this.guard("tool.start", () => {
            if (s.id)
                call.id = s.id;
            if (s.server)
                call.server = s.server;
            if (s.extra)
                Object.assign(call.extra, s.extra);
            this.ownerOf(s).toolCalls.push(call);
        });
        return handle;
    }
    startSubagent(s) {
        const run = { name: s.name, startMs: s.startMs ?? now(), endMs: s.startMs ?? now(), status: "running", generations: [], extra: { ...s.extra } };
        if (s.id)
            run.id = s.id;
        if (s.type)
            run.type = s.type;
        if (s.model)
            run.model = s.model;
        if (s.task !== undefined)
            run.task = s.task;
        const scope = new SubagentScope(run, this.turn);
        this.guard("subagent.start", () => {
            if (s.parentTool)
                s.parentTool.call.subagents.push(run);
            else
                this.turn.draft.subagents.push(run);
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
        if (s.generation)
            return s.generation.gen;
        const gens = this.generations;
        if (s.id) {
            const byId = [...gens].reverse().find((g) => JSON.stringify(g.output.content ?? "").includes(s.id) || JSON.stringify(g.extra.tool_calls ?? "").includes(s.id));
            if (byId)
                return byId;
        }
        const last = gens[gens.length - 1];
        if (last)
            return last;
        // A tool run before any model call (pre-step, direct tool node): keep it, marked as such.
        const holder = { startMs: s.startMs ?? now(), endMs: s.startMs ?? now(), input: [], output: { role: "assistant", content: "" }, thinking: [], toolCalls: [], extra: { synthetic: "tool calls without a model request" } };
        gens.push(holder);
        return holder;
    }
}
export class SubagentScope extends Scope {
    run;
    turn;
    constructor(run, turn) {
        super();
        this.run = run;
        this.turn = turn;
    }
    get generations() {
        return this.run.generations;
    }
    end(e = {}) {
        this.guard("subagent.end", () => {
            this.run.endMs = e.endMs ?? now();
            const out = textOf(e.output);
            if (out !== undefined)
                this.run.output = out;
            this.run.status = e.error !== undefined ? "error" : (e.status ?? "completed");
            if (e.error !== undefined)
                this.run.extra.error = errorMessage(e.error);
        });
    }
}
export class TurnHandle extends Scope {
    tracer;
    sessionId;
    key;
    draft;
    turn = this;
    ended = false;
    hadError = false;
    constructor(tracer, sessionId, key, draft) {
        super();
        this.tracer = tracer;
        this.sessionId = sessionId;
        this.key = key;
        this.draft = draft;
    }
    get generations() {
        return this.draft.generations;
    }
    get isEnded() {
        return this.ended;
    }
    guardOp(op, fn) {
        try {
            fn();
        }
        catch (err) {
            this.tracer.report(`${op} failed: ${errorMessage(err)}`);
            return;
        }
        if (!this.ended)
            this.tracer.changed(this);
    }
    noteError() {
        this.hadError = true;
    }
    end(e = {}) {
        if (this.ended)
            return this.tracer.settled(this);
        try {
            const d = this.draft;
            d.endMs = e.endMs ?? now();
            const out = textOf(e.output);
            if (out !== undefined)
                d.finalOutput = out;
            d.status = e.error !== undefined ? "error" : (e.status ?? (this.hadError ? "error" : "completed"));
            if (e.error !== undefined)
                d.metadata.error = errorMessage(e.error);
            d.closed = true;
            // Anything still open at turn end is closed with it, never left dangling.
            const closeOpen = (calls) => {
                for (const c of calls) {
                    if (c.open) {
                        c.open = false;
                        c.endMs = d.endMs;
                        c.failure ??= { type: "incomplete", message: "no completion observed before the turn ended" };
                    }
                    for (const run of c.subagents)
                        closeRun(run);
                }
            };
            const closeRun = (run) => {
                if (run.status === "running") {
                    run.status = "completed";
                    run.missingStop = true;
                    run.endMs = d.endMs;
                }
                for (const g of run.generations)
                    closeOpen(g.toolCalls);
            };
            for (const g of d.generations)
                closeOpen(g.toolCalls);
            for (const run of d.subagents)
                closeRun(run);
        }
        catch (err) {
            this.tracer.report(`turn.end failed: ${errorMessage(err)}`);
        }
        this.ended = true;
        return this.tracer.finish(this);
    }
}
export class Tracer {
    agent;
    mode;
    defaultSession;
    cfg;
    transport;
    identity;
    opts;
    open = new Set();
    /** Per-turn write chain: writes of one turn never overlap and stay in order. */
    chains = new Map();
    exitHooked = false;
    constructor(opts) {
        this.opts = opts;
        this.agent = opts.agent;
        this.cfg = opts.config ?? loadConfig();
        this.mode = opts.mode ?? this.cfg.mode;
        this.transport = opts.transport ?? new LocalTransport(this.cfg);
        this.identity = opts.identity === undefined ? resolveIdentity() : opts.identity;
        this.defaultSession = opts.sessionId ?? process.env.AGENT_TRACE_SESSION ?? `run-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}-${process.pid}`;
    }
    get enabled() {
        return this.cfg.enabled;
    }
    startTurn(s) {
        const startMs = s.startMs ?? now();
        const draft = {
            startMs,
            endMs: startMs,
            userPrompt: typeof s.prompt === "string" ? s.prompt : (textOf(s.prompt) ?? ""),
            attachments: s.attachments ?? [],
            status: "running",
            closed: false,
            generations: [],
            subagents: [],
            compactions: [],
            events: [],
            metadata: { ...this.opts.metadata, ...s.metadata },
        };
        if (s.model)
            draft.model = s.model;
        const cwd = this.opts.cwd ?? process.cwd();
        if (cwd)
            draft.cwd = cwd;
        if (this.opts.userId)
            draft.userId = this.opts.userId;
        if (this.identity)
            draft.identity = this.identity;
        const turn = new TurnHandle(this, s.sessionId ?? this.defaultSession, s.key ?? randomUUID(), draft);
        this.open.add(turn);
        this.hookExit();
        this.changed(turn);
        return turn;
    }
    /** Called after every mutation. Stream mode schedules a coalesced write. */
    changed(turn) {
        if (this.mode === "stream" && this.cfg.enabled)
            this.enqueue(turn);
    }
    finish(turn) {
        this.open.delete(turn);
        if (!this.cfg.enabled)
            return Promise.resolve();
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
        // A write that has not started yet will snapshot the latest state anyway.
        if (chain.queued && !final)
            return chain.running;
        const c = chain;
        c.queued = true;
        const write = async () => {
            c.queued = false;
            const t0 = performance.now();
            try {
                const summary = await this.transport.ship(this.agent, turn.sessionId, turn.key, turn.draft);
                if (turn.isEnded || this.mode === "stop")
                    this.report(`${this.mode} ok ${(performance.now() - t0).toFixed(1)}ms session=${turn.sessionId} ${summary}`);
            }
            catch (err) {
                this.report(`${this.mode} error session=${turn.sessionId} ${errorMessage(err)}`);
            }
        };
        const running = c.running.then(write);
        c.running = running;
        void running.then(() => {
            if (c.running === running && turn.isEnded)
                this.chains.delete(turn);
        });
        return running;
    }
    /** Turns the process leaves open are closed as interrupted, so stop mode never loses them. */
    hookExit() {
        if (this.exitHooked)
            return;
        this.exitHooked = true;
        process.once("beforeExit", () => {
            if (this.open.size > 0)
                void this.shutdown("interrupted");
        });
    }
}
