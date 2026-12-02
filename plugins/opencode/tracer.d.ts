export interface OpenCodeTracer {
  prompt(sessionId: string | undefined, parts: unknown): void;
  toolBefore(sessionId: string | undefined, tool: string | undefined, callId: string | undefined, args: unknown): void;
  toolAfter(sessionId: string | undefined, tool: string | undefined, callId: string | undefined, result: unknown, error?: unknown): void;
  event(event: unknown): void;
}

export declare function createOpenCodeTracer(deps: { send: (payload: Record<string, unknown>) => unknown; directory?: string }): OpenCodeTracer;
