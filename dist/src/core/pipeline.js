import { packRequests, projectTurn } from "./otlp.js";
import { PayloadShaper } from "./shaper.js";
/** Turns → shaped OTLP spans → ≤4.5 MB requests → exporter. Pure apart from the exporter. */
export async function exportTurns(turns, seen, exporter, environment) {
    const started = performance.now();
    const shaper = new PayloadShaper(seen);
    const spans = [];
    const traceIds = [];
    for (const turn of turns) {
        const projected = projectTurn(turn, shaper);
        if (environment) {
            for (const span of projected.spans)
                span.attributes.push({ key: "langfuse.environment", value: { stringValue: environment } });
        }
        spans.push(...projected.spans);
        traceIds.push(projected.traceId);
    }
    const requests = packRequests(spans, "agent-trace");
    const projectMs = performance.now() - started;
    const result = await exporter.send(requests);
    return { traceIds, spans: spans.length, shaper: shaper.stats, export: result, seen: shaper.entries(), projectMs };
}
