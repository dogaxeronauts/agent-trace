import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { envBlock, maskSecrets, mergeProfile, projectAgentName, quoteWinArg, registerUrl, renderEnv, splitRunArgs, upsertDotenv, withRegister } from "../src/connect.js";

const ROOT = process.platform === "win32" ? "C:\\tools\\agent trace" : "/opt/agent trace";
const keys = (env: Array<[string, string]>): string[] => env.map(([k]) => k);

describe("connect env block", () => {
  it("node runs in-process: NODE_OPTIONS + mode, no endpoint, no token", () => {
    const env = envBlock({ runtime: "node", mode: "stream", root: ROOT, identity: { AGENT_TRACE_ORG: "RotaEngine Company" }, token: "x".repeat(32) });
    assert.deepEqual(keys(env), ["NODE_OPTIONS", "AGENT_TRACE_MODE", "AGENT_TRACE_ORG"]);
    assert.equal(env[0]![1], `--import ${registerUrl(ROOT)}`);
    assert.match(registerUrl(ROOT), /^file:\/\/.*agent%20trace\/dist\/src\/sdk\/register\.js$/);
  });

  it("keeps existing NODE_OPTIONS and never adds the hook twice", () => {
    const once = withRegister("--max-old-space-size=4096", ROOT);
    assert.equal(once, `--max-old-space-size=4096 --import ${registerUrl(ROOT)}`);
    assert.equal(withRegister(once, ROOT), once);
  });

  it("n8n in Docker gets the host endpoint and the token; python reads the token from disk", () => {
    const n8n = envBlock({ runtime: "n8n", mode: "stop", root: ROOT, identity: {}, token: "t".repeat(32) });
    assert.deepEqual(n8n, [["AGENT_TRACE_MODE", "stop"], ["AGENT_TRACE_ENDPOINT", "http://host.docker.internal:4319"], ["AGENT_TRACE_TOKEN", "t".repeat(32)]]);
    const py = envBlock({ runtime: "python", mode: "stream", root: ROOT, identity: {} });
    assert.deepEqual(keys(py), ["AGENT_TRACE_MODE", "AGENT_TRACE_ENDPOINT"]);
  });

  it("never prints the token in full", () => {
    const shown = renderEnv(maskSecrets([["AGENT_TRACE_TOKEN", "abcd" + "z".repeat(28)]]), "bash");
    assert.ok(!shown.includes("z".repeat(28)));
    assert.match(shown, /abcd…\(32 chars/);
    const key = renderEnv(maskSecrets([["AGENT_TRACE_PUBLIC_KEY", "pk-at-abc"], ["AGENT_TRACE_SECRET_KEY", "sk-at-" + "q".repeat(32)]]), "dotenv");
    assert.ok(!key.includes("q".repeat(4)), "nothing past the sk-at- prefix");
    assert.match(key, /^AGENT_TRACE_PUBLIC_KEY=pk-at-abc$/m);
    assert.match(key, /sk-at-…\(38 chars/);
  });
});

describe("connect rendering", () => {
  const env: Array<[string, string]> = [["AGENT_TRACE_ORG", "Doğa's \"Co\""]];
  it("quotes per shell", () => {
    assert.equal(renderEnv(env, "powershell"), `$env:AGENT_TRACE_ORG = 'Doğa''s "Co"'`);
    assert.equal(renderEnv(env, "bash"), `export AGENT_TRACE_ORG='Doğa'\\''s "Co"'`);
    assert.equal(renderEnv(env, "dotenv"), `AGENT_TRACE_ORG="Doğa's \\"Co\\""`);
    assert.equal(renderEnv([["AGENT_TRACE_MODE", "stop"]], "dotenv"), "AGENT_TRACE_MODE=stop");
  });

  it("upserts dotenv keys in place and leaves other lines alone", () => {
    const before = "# app\r\nEXISTING=1\nexport AGENT_TRACE_MODE=stop\n";
    const after = upsertDotenv(before, [["AGENT_TRACE_MODE", "stream"], ["AGENT_TRACE_ORG", "RotaEngine Company"]]);
    assert.equal(after, '# app\nEXISTING=1\nAGENT_TRACE_MODE=stream\nAGENT_TRACE_ORG="RotaEngine Company"\n');
    assert.equal(upsertDotenv(after, [["AGENT_TRACE_MODE", "stream"]]), after, "idempotent");
    assert.equal(upsertDotenv("", [["A", "1"]]), "A=1\n");
  });

  it("quotes Windows arguments for cmd.exe", () => {
    assert.equal(quoteWinArg("plain"), "plain");
    assert.equal(quoteWinArg("a b"), '^"a b^"');
    assert.equal(quoteWinArg("x&y"), "x^&y");
    assert.equal(quoteWinArg('say "hi"'), '^"say \\^"hi\\^"^"');
  });
});

describe("run argv and init profile", () => {
  it("run: `--` is optional; leading run flags are its own, the rest is the command", () => {
    assert.deepEqual(splitRunArgs(["node", "agent.mjs"]), { own: [], command: ["node", "agent.mjs"] });
    assert.deepEqual(splitRunArgs(["--mode", "stop", "--agent", "ops", "node", "agent.mjs", "--mode", "x"]), {
      own: ["--mode", "stop", "--agent", "ops"],
      command: ["node", "agent.mjs", "--mode", "x"],
    });
    assert.deepEqual(splitRunArgs(["--mode", "stream", "--", "npm", "start"]), { own: ["--mode", "stream"], command: ["npm", "start"] });
    assert.deepEqual(splitRunArgs(["--mode"]).command, []);
  });

  it("init merges identity + mode and keeps every other config key", () => {
    const before = { fileDir: "/kept/traces", enabled: true, identity: { orgName: "Old Co", accountId: "acct-1" } };
    const after = mergeProfile(before, { orgName: "RotaEngine Company", accountName: "Doğa Sezer" }, "stream");
    assert.deepEqual(after, { fileDir: "/kept/traces", enabled: true, mode: "stream", identity: { orgName: "RotaEngine Company", accountId: "acct-1", accountName: "Doğa Sezer" } });
    assert.deepEqual(mergeProfile({ mode: "stop" }, {}), { mode: "stop" }, "no flags → unchanged");
  });
});

describe("run default agent name", () => {
  const files = (map: Record<string, string>) => (path: string): string | undefined => map[path.replace(/\\/g, "/").split("/").pop()!];
  it("uses package.json, then pyproject.toml, then the folder; sanitised", () => {
    assert.equal(projectAgentName("/w/x", files({ "package.json": '{"name":"@acme/Ops Agent"}' })), "ops-agent");
    assert.equal(projectAgentName("/w/x", files({ "pyproject.toml": '[project]\nname = "billing_bot"\n' })), "billing_bot");
    assert.equal(projectAgentName("/w/My Bot", files({ "package.json": "not json" })), "my-bot");
    assert.equal(projectAgentName("/w/___", files({})), undefined);
  });
});
