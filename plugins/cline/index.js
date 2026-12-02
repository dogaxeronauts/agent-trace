/**
 * agent-trace for Cline: a Cline SDK plugin (`cline plugin install @rotaengine/cline-trace`)
 * that turns the run / model / tool hooks into the claude-like hook events
 * `hook.mjs cline` understands. The hook writes the turn to the local .atf store or
 * sends it to RotaEngine, per the usual agent-trace settings.
 *
 * Cline gives each hook 3 s, so hooks only queue a payload and return; the queue
 * runs in the background and is drained (bounded) when the run ends or the plugin
 * is disposed. Fail-open: nothing here throws into Cline.
 */
import { createRunner } from "./dist/runner.js";
import { createClineTracer } from "./tracer.js";

const DRAIN_MS = 2_500;

let runner;
let tracer = createClineTracer({ send: () => undefined });

function drain() {
  if (!runner) return Promise.resolve();
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, DRAIN_MS);
  });
  return Promise.race([runner.flush(), timeout]).finally(() => clearTimeout(timer));
}

const guard = (fn) => (c) => {
  try {
    fn(c);
  } catch {
    // fail-open
  }
};

const plugin = {
  name: "agent-trace",
  manifest: { capabilities: ["hooks"] },
  setup(_api, ctx) {
    runner = createRunner("cline");
    tracer = createClineTracer({ send: runner.send, cwd: ctx?.cwd, sessionId: ctx?.session?.sessionId });
    ctx?.onDispose?.(() => drain());
  },
  hooks: {
    beforeRun: guard((c) => tracer.beforeRun(c)),
    beforeModel: guard((c) => tracer.beforeModel(c)),
    afterModel: guard((c) => tracer.afterModel(c)),
    beforeTool: guard((c) => tracer.beforeTool(c)),
    afterTool: guard((c) => tracer.afterTool(c)),
    async afterRun(c) {
      guard((x) => tracer.afterRun(x))(c);
      await drain();
    },
  },
};

export default plugin;
