import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

process.env.AGENT_TRACE_DISABLED = "1"; // resolve only; never patch or trace this test process

const { pickExportTarget, resolveImport } = await import("../src/sdk/register.js");
const { appRoot } = await import("../src/sdk/auto.js");

const tmp = mkdtempSync(join(tmpdir(), "agent-trace-auto-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

function pkg(dir: string, json: unknown): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify(json));
}

describe("in-code register: ESM resolution of the app's framework copy", () => {
  it("picks the import/node/default branch in the package's key order", () => {
    const entry = { input: "./src/x.ts", import: { types: "./x.d.ts", default: "./dist/x.js" }, require: { default: "./dist/x.cjs" } };
    assert.equal(pickExportTarget(entry), "./dist/x.js");
    assert.equal(pickExportTarget({ require: "./a.cjs", default: "./a.js" }), "./a.js");
    assert.equal(pickExportTarget([{ require: "./a.cjs" }, "./b.js"]), "./b.js");
    assert.equal(pickExportTarget({ require: "./a.cjs" }), undefined);
  });

  it("resolves a subpath to the ESM file (not .cjs) from a nested app dir", () => {
    const app = join(tmp, "app");
    pkg(app, { name: "app", type: "module" });
    pkg(join(app, "node_modules", "@langchain", "core"), {
      name: "@langchain/core",
      exports: { "./callbacks/manager": { import: { default: "./dist/callbacks/manager.js" }, require: { default: "./dist/callbacks/manager.cjs" } } },
    });
    pkg(join(app, "node_modules", "ai"), { name: "ai", exports: { types: "./d.ts", import: "./dist/index.mjs", require: "./dist/index.js" } });
    mkdirSync(join(app, "src", "deep"), { recursive: true });

    const lc = resolveImport("@langchain/core/callbacks/manager", join(app, "src", "deep"));
    assert.match(lc!, /[\\/]@langchain[\\/]core[\\/]dist[\\/]callbacks[\\/]manager\.js$/);
    assert.match(resolveImport("ai", app)!, /[\\/]ai[\\/]dist[\\/]index\.mjs$/);
    assert.equal(resolveImport("@mastra/core/agent", app), undefined, "not installed → skipped");
    assert.equal(resolveImport("@langchain/core/not-exported", app), undefined);
  });

  it("app root is the entry script's nearest package.json, else the cwd", () => {
    const app = join(tmp, "svc");
    pkg(app, { name: "svc" });
    mkdirSync(join(app, "src"), { recursive: true });
    writeFileSync(join(app, "src", "main.mjs"), "");
    assert.equal(appRoot(join(app, "src", "main.mjs"), "/elsewhere"), app);
    assert.equal(appRoot("", "/elsewhere"), "/elsewhere", "no entry script (REPL, -e)");
  });
});
