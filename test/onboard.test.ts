import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { writeOwnerOnly, readIfExists } from "../src/login.js";
import { onboard, OnboardError, onboardConfigPath, type OnboardIO } from "../src/onboard.js";
import { ConnectError, type EnrolledKey } from "../src/quickconnect.js";
import type { RemoteTarget } from "../src/sdk/remote.js";

const TOKEN = `et-${"a".repeat(32)}`;
const PK = "pk-at-abcdefgh1234";
const SK = `sk-at-${"s".repeat(40)}`;
const URL = "https://rota.example.com/agenttrace";

interface Fake {
  io: OnboardIO;
  lines: string[];
  asked: string[];
  pinged: RemoteTarget[];
  enrolled: string[];
}

/** An OnboardIO on a scratch home: answers come from `answers` in order, the network is faked. */
function fake(opts: { answers?: string[]; env?: Record<string, string>; interactive?: boolean; home?: string; goodSecret?: string; enrollFails?: boolean } = {}): Fake {
  const home = opts.home ?? mkdtempSync(join(tmpdir(), "atf-onboard-"));
  const answers = [...(opts.answers ?? [])];
  const f: Fake = { lines: [], asked: [], pinged: [], enrolled: [], io: undefined as unknown as OnboardIO };
  const next = async (q: string): Promise<string> => {
    f.asked.push(q);
    const a = answers.shift();
    if (a === undefined) throw new Error(`unexpected question: ${q}`);
    return a;
  };
  f.io = {
    out: (l) => f.lines.push(l),
    env: opts.env ?? {},
    home,
    cwd: home,
    interactive: opts.interactive ?? true,
    ask: next,
    askSecret: next,
    ping: async (t) => {
      f.pinged.push(t);
      if (t.auth.kind === "basic" && t.auth.secretKey !== (opts.goodSecret ?? SK)) throw new ConnectError("the key pair was rejected (401)");
      return { org: "Acme", keyName: "laptop", viewer: false };
    },
    enroll: async (_url, token): Promise<EnrolledKey> => {
      f.enrolled.push(token);
      if (opts.enrollFails) throw new ConnectError("the enroll token is invalid, expired or already used");
      return { publicKey: PK, secretKey: SK, org: "Acme", keyName: "laptop" };
    },
    read: readIfExists,
    write: (path, text) => writeOwnerOnly(path, text),
  };
  return f;
}

const envFile = (home: string): string => join(home, ".rotaengine", "rotaengine.env");
const noSecrets = (f: Fake): void => {
  const out = f.lines.join("\n");
  assert.ok(!out.includes(SK), "the secret is never printed");
  assert.ok(!out.includes(TOKEN), "the enroll token is never printed");
};

describe("rota setup onboarding", () => {
  it("enroll token: trades it, saves URL + pair owner-only, never prints secrets", async () => {
    const f = fake({ answers: [URL, TOKEN] });
    assert.equal(await onboard(f.io), "saved");
    const saved = readFileSync(envFile(f.io.home), "utf8");
    assert.match(saved, new RegExp(`^AGENT_TRACE_URL=${URL}$`, "m"));
    assert.match(saved, new RegExp(`^AGENT_TRACE_PUBLIC_KEY=${PK}$`, "m"));
    assert.ok(saved.includes(`AGENT_TRACE_SECRET_KEY=${SK}`));
    assert.deepEqual(f.enrolled, [TOKEN]);
    assert.equal(f.pinged.length, 1, "the new pair is checked");
    assert.match(f.lines.join("\n"), /enrolled pk-at-abcdefgh1234 on rota\.example\.com \(org Acme, key laptop\)/);
    noSecrets(f);
  });

  it("no token: asks the key pair, re-asks after a rejected secret, then saves", async () => {
    const wrong = `sk-at-${"w".repeat(40)}`;
    const f = fake({ answers: [URL, "", PK, wrong, PK, SK] });
    assert.equal(await onboard(f.io), "saved");
    assert.equal(f.enrolled.length, 0);
    assert.equal(f.pinged.length, 2);
    assert.ok(readFileSync(envFile(f.io.home), "utf8").includes(`AGENT_TRACE_SECRET_KEY=${SK}`));
    assert.match(f.lines.join("\n"), /error .*rejected.*try again/);
    assert.ok(!f.lines.join("\n").includes(wrong));
    noSecrets(f);
  });

  it("Enter on the URL keeps traces local and writes nothing", async () => {
    const f = fake({ answers: [""] });
    assert.equal(await onboard(f.io), "local");
    assert.equal(existsSync(envFile(f.io.home)), false);
    assert.match(f.lines.at(-1)!, /stay on this machine/);
  });

  it("bad URLs are re-asked, and give up after three tries without saving", async () => {
    const f = fake({ answers: ["not a url", "ftp://x", "javascript:alert(1)"] });
    await assert.rejects(onboard(f.io), (e: unknown) => e instanceof OnboardError && /nothing was saved/.test(e.message));
    assert.equal(f.asked.length, 3);
    assert.equal(existsSync(envFile(f.io.home)), false);
  });

  it("a malformed or spent token is re-asked; Enter then falls back to the key pair", async () => {
    const f = fake({ answers: [URL, "et-short", TOKEN, "", PK, SK], enrollFails: true });
    assert.equal(await onboard(f.io), "saved");
    assert.deepEqual(f.enrolled, [TOKEN], "only a well-formed token reaches the server");
    assert.match(f.lines.join("\n"), /not an enroll token/);
    assert.match(f.lines.join("\n"), /invalid, expired or already used/);
    noSecrets(f);
  });

  it("takes the enroll token from ROTAENGINE_ENROLL_TOKEN without asking for it", async () => {
    const f = fake({ answers: [URL], env: { ROTAENGINE_ENROLL_TOKEN: TOKEN } });
    assert.equal(await onboard(f.io), "saved");
    assert.equal(f.asked.length, 1, "only the URL was asked");
    noSecrets(f);
  });

  it("a saved key is used as is: nothing asked", async () => {
    const f = fake();
    writeOwnerOnly(envFile(f.io.home), `AGENT_TRACE_URL=${URL}\nAGENT_TRACE_PUBLIC_KEY=${PK}\nAGENT_TRACE_SECRET_KEY=${SK}\n`);
    assert.equal(await onboard(f.io), "configured");
    assert.equal(f.asked.length, 0);
    assert.match(f.lines[0]!, /rota\.example\.com .*rota trace login/);
    noSecrets(f);
  });

  it("a saved URL without keys is offered as the default; other lines are kept", async () => {
    const f = fake({ answers: ["", TOKEN] });
    writeOwnerOnly(envFile(f.io.home), `# team\nAGENT_TRACE_URL=${URL}\nAGENT_TRACE_MODE=stream\n`);
    assert.equal(await onboard(f.io), "saved");
    assert.ok(f.asked[0]!.includes(`[${URL}]`));
    const saved = readFileSync(envFile(f.io.home), "utf8");
    assert.ok(saved.startsWith("# team\n") && saved.includes("AGENT_TRACE_MODE=stream"));
  });

  it("\"local\" removes a saved URL", async () => {
    const f = fake({ answers: ["local"] });
    writeOwnerOnly(envFile(f.io.home), `# team\nAGENT_TRACE_URL=${URL}\n`);
    assert.equal(await onboard(f.io), "local");
    assert.equal(readFileSync(envFile(f.io.home), "utf8"), "# team\n");
  });

  it("without a terminal nothing is asked or written", async () => {
    const f = fake({ interactive: false });
    assert.equal(await onboard(f.io), "skipped");
    assert.equal(f.asked.length, 0);
    assert.equal(existsSync(envFile(f.io.home)), false);
    assert.match(f.lines[0]!, /rota setup.*own terminal/);
  });

  it("environment keys win and nothing is asked", async () => {
    const f = fake({ env: { AGENT_TRACE_URL: URL, AGENT_TRACE_PUBLIC_KEY: PK, AGENT_TRACE_SECRET_KEY: SK } });
    assert.equal(await onboard(f.io), "configured");
    assert.equal(f.asked.length, 0);
    noSecrets(f);
  });

  it("config path: --config, then ./rotaengine.env when present, then the home file", () => {
    const home = mkdtempSync(join(tmpdir(), "atf-onboard-"));
    const cwd = join(home, "proj");
    mkdirSync(cwd);
    const io = { home, cwd, read: readIfExists };
    assert.equal(onboardConfigPath("x.env", io), join(cwd, "x.env"));
    assert.equal(onboardConfigPath(undefined, io), join(home, ".rotaengine", "rotaengine.env"));
    writeFileSync(join(cwd, "rotaengine.env"), "");
    assert.equal(onboardConfigPath(undefined, io), join(cwd, "rotaengine.env"));
  });
});
