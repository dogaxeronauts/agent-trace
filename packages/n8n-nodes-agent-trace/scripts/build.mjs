// Type-checks with tsc, then bundles the node and credential to CommonJS with
// esbuild (n8n `require`s community nodes). The agent-trace SDK is compiled in,
// so the published package has no runtime dependencies. `--test` also bundles
// the unit tests into dist-test/.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(join(root, "package.json"));
const withTests = process.argv.includes("--test");

const tsc = spawnSync(process.execPath, [require.resolve("typescript/bin/tsc"), "-p", join(root, "tsconfig.json")], { stdio: "inherit" });
if (tsc.status !== 0) {
  console.error("type check failed");
  process.exit(tsc.status ?? 1);
}

const esbuild = require("esbuild");
const common = {
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  sourcemap: true,
  legalComments: "none",
  // n8n-workflow is types only.
  external: ["n8n-workflow"],
  logLevel: "warning",
};

rmSync(join(root, "dist"), { recursive: true, force: true });
await esbuild.build({
  ...common,
  entryPoints: {
    "nodes/AgentTrace/AgentTrace.node": join(root, "nodes/AgentTrace/AgentTrace.node.ts"),
    "credentials/AgentTraceApi.credentials": join(root, "credentials/AgentTraceApi.credentials.ts"),
  },
  outdir: join(root, "dist"),
});
for (const dir of ["nodes/AgentTrace", "credentials"]) mkdirSync(join(root, "dist", dir), { recursive: true });
copyFileSync(join(root, "nodes/AgentTrace/agentTrace.svg"), join(root, "dist/nodes/AgentTrace/agentTrace.svg"));
copyFileSync(join(root, "nodes/AgentTrace/agentTrace.svg"), join(root, "dist/credentials/agentTrace.svg"));

if (withTests) {
  rmSync(join(root, "dist-test"), { recursive: true, force: true });
  const tests = readdirSync(join(root, "test")).filter((f) => f.endsWith(".test.ts"));
  await esbuild.build({
    ...common,
    entryPoints: tests.map((f) => join(root, "test", f)),
    outdir: join(root, "dist-test"),
    outExtension: { ".js": ".cjs" },
  });
}
console.log(`built ${withTests ? "node, credential and tests" : "node and credential"} into ${join(root, "dist")}`);
