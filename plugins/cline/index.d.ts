type Hook = (context: unknown) => void | Promise<void>;

declare const plugin: {
  name: "agent-trace";
  manifest: { capabilities: ["hooks"] };
  setup(api: unknown, ctx: { cwd?: string; session?: { sessionId?: string }; onDispose?: (fn: () => unknown) => void }): void;
  hooks: { beforeRun: Hook; beforeModel: Hook; afterModel: Hook; beforeTool: Hook; afterTool: Hook; afterRun: Hook };
};
export default plugin;
