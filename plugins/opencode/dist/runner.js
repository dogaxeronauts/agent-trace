/**
 * Feeds claude-like hook payloads to the bundled `hook.mjs`, one at a time and in
 * order, exactly as a command-hook agent would. Copied into each npm plugin as
 * `dist/runner.js` by `npm run build:plugin`.
 *
 * Fail-open: a missing Node, a slow hook or a crash never reaches the host
 * agent; the payload is dropped and the next one runs.
 */
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HOOK = join(dirname(fileURLToPath(import.meta.url)), "hook.mjs");
const TIMEOUT_MS = 60_000;

/**
 * @param {string} agent
 * @param {{ hookPath?: string, env?: NodeJS.ProcessEnv }} [options]  tests point these at a scratch home
 */
export function createRunner(agent, { hookPath = HOOK, env = process.env } = {}) {
  let tail = Promise.resolve();

  /** @param {Record<string, unknown>} payload @returns {Promise<void>} */
  function runOne(payload) {
    return new Promise((resolve) => {
      let child;
      try {
        child = spawn("node", [hookPath, agent], { env, stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
      } catch {
        resolve();
        return;
      }
      const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      child.once("error", done);
      child.once("close", done);
      child.stdin.once("error", () => undefined);
      child.stdin.end(JSON.stringify(payload));
    });
  }

  return {
    /** Queues one payload; the returned promise settles when it has been handled. */
    send(payload) {
      const next = tail.then(() => runOne(payload));
      tail = next.catch(() => undefined);
      return next.catch(() => undefined);
    },
    /** Settles once everything queued so far has been handled. */
    flush() {
      return tail;
    },
  };
}
