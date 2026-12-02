export interface ClineTracer {
  beforeRun(c: unknown): void;
  beforeModel(c: unknown): void;
  afterModel(c: unknown): void;
  beforeTool(c: unknown): void;
  afterTool(c: unknown): void;
  afterRun(c: unknown): void;
}

export declare function createClineTracer(deps: { send: (payload: Record<string, unknown>) => unknown; cwd?: string; sessionId?: string }): ClineTracer;
