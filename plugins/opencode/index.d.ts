declare const plugin: {
  id: "agent-trace";
  /** OpenCode V2 plugin entry. */
  setup(ctx: unknown): Promise<() => void>;
  /** OpenCode V1 plugin entry. */
  server(input?: { directory?: string }): Promise<Record<string, (...args: any[]) => Promise<void>>>;
};
export default plugin;
