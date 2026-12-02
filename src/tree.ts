import { KIND_NAMES, LevelCode, type Batch, type Span, type TraceInfo } from "./format/atf.js";

/**
 * ASCII trace tree, Langfuse-style:
 *
 *   Turn #3 · claude-opus-5-5 · 41.2s · 12.4k tok            [agent]
 *   ├── LLM · 1.8s · in 3 / out 412 / cache 9.0k             [generation]
 *   ├── notion.search · 640ms                                [mcp]
 *   └── Agent · 22.0s                                        [tool]
 *       └── Subagent: Explore                                [subagent]
 *
 * Spans whose parent is missing from the batch are printed as extra roots and
 * flagged, so a broken tree is visible rather than silently dropped.
 */
export function formatDuration(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  return `${m}m ${Math.round((ms % 60_000) / 1_000)}s`;
}

export function formatTokens(n: number): string {
  if (n < 1_000) return String(n);
  if (n < 1_000_000) return `${(n / 1_000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

function usageText(span: Span): string | undefined {
  const usage = span.usage ?? usageFromAttrs(span.attrs.usage_total);
  if (!usage) return undefined;
  const [input, output, cacheRead, cacheWrite] = usage;
  const parts = [`in ${formatTokens(input)}`, `out ${formatTokens(output)}`];
  if (cacheRead) parts.push(`cache ${formatTokens(cacheRead)}`);
  if (cacheWrite) parts.push(`write ${formatTokens(cacheWrite)}`);
  return parts.join(" / ");
}

function usageFromAttrs(value: unknown): [number, number, number, number] | undefined {
  if (!Array.isArray(value) || value.length !== 4 || !value.every((x) => typeof x === "number")) return undefined;
  return value.some((x) => x > 0) ? (value as [number, number, number, number]) : undefined;
}

export function spanLine(span: Span, orphan = false): string {
  const parts = [span.name];
  if (span.model && span.kind !== 0) parts.push(span.model);
  parts.push(span.endTs === null ? "running…" : formatDuration(span.endTs - span.ts));
  const usage = usageText(span);
  if (usage) parts.push(usage);
  if (span.level === LevelCode.ERROR) parts.push(`ERROR${span.statusMsg ? `: ${oneLine(span.statusMsg)}` : ""}`);
  else if (span.level === LevelCode.WARNING) parts.push(`WARNING${span.statusMsg ? `: ${oneLine(span.statusMsg)}` : ""}`);
  const tag = `[${KIND_NAMES[span.kind] ?? span.kind}${span.phase === "S" ? ", open" : ""}]`;
  return `${parts.join(" · ")}  ${tag}${orphan ? "  ⚠ parent missing" : ""}`;
}

function oneLine(text: string, max = 80): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function renderTrace(spans: readonly Span[], trace?: TraceInfo): string {
  const ids = new Set(spans.map((s) => s.spanId));
  const children = new Map<string, Span[]>();
  const roots: Array<{ span: Span; orphan: boolean }> = [];
  for (const s of spans) {
    if (s.parentId && ids.has(s.parentId)) {
      const list = children.get(s.parentId) ?? [];
      list.push(s);
      children.set(s.parentId, list);
    } else {
      roots.push({ span: s, orphan: s.parentId !== null });
    }
  }
  const order = (a: Span, b: Span): number => a.ts - b.ts || a.spanId.localeCompare(b.spanId);
  for (const list of children.values()) list.sort(order);
  roots.sort((a, b) => Number(a.orphan) - Number(b.orphan) || order(a.span, b.span));

  const lines: string[] = [];
  if (trace) lines.push(`trace ${trace.traceId} · ${trace.agent} · session ${trace.sessionId} · turn ${trace.turn}`);
  const walk = (span: Span, prefix: string, last: boolean, top: boolean, orphan: boolean): void => {
    lines.push(top ? spanLine(span, orphan) : `${prefix}${last ? "└── " : "├── "}${spanLine(span)}`);
    const kids = children.get(span.spanId) ?? [];
    const next = top ? "" : `${prefix}${last ? "    " : "│   "}`;
    kids.forEach((k, i) => walk(k, next, i === kids.length - 1, false, false));
  };
  for (const r of roots) walk(r.span, "", true, true, r.orphan);
  return lines.join("\n");
}

/** Renders every trace of a merged batch, ordered by session and turn. */
export function renderBatch(batch: Batch, traceFilter?: string): string {
  const byTrace = new Map<string, Span[]>();
  for (const s of batch.spans) {
    if (traceFilter && !s.traceId.startsWith(traceFilter)) continue;
    const list = byTrace.get(s.traceId) ?? [];
    list.push(s);
    byTrace.set(s.traceId, list);
  }
  const info = new Map(batch.traces.map((t) => [t.traceId, t]));
  const ordered = [...byTrace.keys()].sort((a, b) => {
    const ta = info.get(a);
    const tb = info.get(b);
    return (ta?.sessionId ?? "").localeCompare(tb?.sessionId ?? "") || (ta?.turn ?? 0) - (tb?.turn ?? 0);
  });
  return ordered.map((id) => renderTrace(byTrace.get(id)!, info.get(id))).join("\n\n");
}
