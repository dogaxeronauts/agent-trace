import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Config, DeliveryMode } from "../src/core/config.js";
import { KIND_NAMES, decodeFrames, recordsToBatch, type Batch, type Span } from "../src/format/atf.js";
import { Tracer } from "../src/sdk/tracer.js";

/** Shared helpers for the framework adapter tests: a tracer on a temp dir, a manual clock, a readable tree. */

const IDENTITY = { orgId: "org-1", orgName: "RotaEngine Company", accountId: "acct-1", accountName: "Test User" };

export function config(mode: DeliveryMode): Config {
  const home = mkdtempSync(join(tmpdir(), "atf-adapter-"));
  return { enabled: true, mode, fileDir: join(home, "traces"), home };
}

export function newTracer(agent: string, mode: DeliveryMode): { cfg: Config; tracer: Tracer } {
  const cfg = config(mode);
  return { cfg, tracer: new Tracer({ agent, sessionId: "default-session", mode, config: cfg, identity: IDENTITY, cwd: "/repo" }) };
}

export function readDir(dir: string): Batch {
  const records = readdirSync(dir)
    .filter((f) => f.endsWith(".atf"))
    .flatMap((f) => decodeFrames(readFileSync(join(dir, f))).records);
  return recordsToBatch(records);
}

/** Final state, order-independent: what a reader of the file / DB ends up with. */
export function finalState(b: Batch): string {
  const spans = [...b.spans].map((s) => ({ ...s })).sort((a, c) => (a.spanId < c.spanId ? -1 : 1));
  const traces = [...b.traces].sort((a, c) => (a.traceId < c.traceId ? -1 : 1));
  return JSON.stringify({ spans, traces });
}

/** A manual clock behind Date.now, so both delivery modes see identical timestamps. */
export class Clock {
  private readonly original = Date.now;
  constructor(public t = 1_700_000_000_000) {}
  install(): this {
    Date.now = () => this.t;
    return this;
  }
  tick(ms = 10): number {
    this.t += ms;
    return this.t;
  }
  iso(): string {
    return new Date(this.t).toISOString();
  }
  restore(): void {
    Date.now = this.original;
  }
}


/** Blob bodies of a span's input / output parts. */
export function io(b: Batch, s: Span, side: "in" | "out"): string[] {
  const blobs = new Map(b.blobs.map((x) => [x.hash, x.body]));
  return s[side].map(([, hash]) => blobs.get(hash) ?? "?");
}

/** Indented tree per turn: kind, name, model, usage; children in start order. */
export function tree(b: Batch): string {
  const lines: string[] = [];
  const traces = [...b.traces].sort((a, c) => a.turn - c.turn);
  for (const t of traces) {
    lines.push(`turn ${t.turn} ${t.agent} ${t.sessionId}`);
    const spans = b.spans.filter((s) => s.traceId === t.traceId);
    const walk = (parent: string | null, depth: number): void => {
      const kids = spans.filter((s) => s.parentId === parent).sort((a, c) => a.ts - c.ts || a.kind - c.kind);
      for (const s of kids) {
        const usage = s.usage ? ` ${s.usage[0]}/${s.usage[1]}` : "";
        lines.push(`${"  ".repeat(depth)}${KIND_NAMES[s.kind] ?? s.kind} ${s.name}${s.model ? ` (${s.model})` : ""}${usage}`);
        walk(s.spanId, depth + 1);
      }
    };
    walk(null, 1);
  }
  return lines.join("\n");
}
