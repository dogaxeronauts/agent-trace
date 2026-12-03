import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { writeOwnerOnly, readIfExists } from "../src/login.js";
import { onboard, OnboardError, onboardConfigPath, type OnboardIO } from "../src/onboard.js";
import { ConnectError, ConnectUnsupportedError, type ApprovalPoll, type EnrolledKey, type StartedApproval } from "../src/quickconnect.js";
import type { RemoteTarget } from "../src/sdk/remote.js";

const TOKEN = `et-${"a".repeat(32)}`;
const PK = "pk-at-abcdefgh1234";
const SK = `sk-at-${"s".repeat(40)}`;
const URL = "https://rota.example.com/agenttrace";

const DEVICE = "d".repeat(32);
const CODE = "WDJB-MJHT";
const LOCAL_PK = "pk-at-local0000001";
const LOCAL_SK = `sk-at-${"l".repeat(40)}`;

/** How the faked server answers an approval request. */
type Approval = "approve" | "deny" | "expire" | "unsupported" | "never";

interface Fake {
  io: OnboardIO;
  lines: string[];
  asked: string[];
  pinged: RemoteTarget[];
  enrolled: string[];
  started: string[];
  polls: number;
  slept: number[];
  localKeys: string[];
  revoked: string[];
}

interface FakeOpts {
  answers?: string[];
  env?: Record<string, string>;
  interactive?: boolean;
  home?: string;
  goodSecret?: string;
  enrollFails?: boolean;
  approval?: Approval;
  /** Polls answered "pending" before the outcome. */
  pendingPolls?: number;
  /** The local key store throws instead of creating a key. */
  localKeyFails?: boolean;
}

/** An OnboardIO on a scratch home: answers come from `answers` in order, the network is faked. */
function fake(opts: FakeOpts = {}): Fake {
  const home = opts.home ?? mkdtempSync(join(tmpdir(), "atf-onboard-"));
  const answers = [...(opts.answers ?? [])];
  const approval = opts.approval ?? "approve";
  const f: Fake = { lines: [], asked: [], pinged: [], enrolled: [], started: [], polls: 0, slept: [], localKeys: [], revoked: [], io: undefined as unknown as OnboardIO };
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
    clientName: "ada@laptop",
    createLocalKey: (name) => {
      if (opts.localKeyFails) throw new Error("key store is read-only");
      f.localKeys.push(name);
      return { publicKey: LOCAL_PK, secretKey: LOCAL_SK };
    },
    revokeLocalKey: (pk) => {
      f.revoked.push(pk);
    },
    startApproval: async (_url, name): Promise<StartedApproval> => {
      f.started.push(name);
      if (approval === "unsupported") throw new ConnectUnsupportedError("this server can't take approval requests (404)");
      return { deviceCode: DEVICE, userCode: CODE, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(), interval: approval === "never" ? 30 : 2 };
    },
    pollApproval: async (_url, deviceCode): Promise<ApprovalPoll> => {
      assert.equal(deviceCode, DEVICE, "polls with the device code it was given");
      f.polls++;
      if (approval === "never" || f.polls <= (opts.pendingPolls ?? 0)) return { status: "pending" };
      if (approval === "deny") throw new ConnectError("the admin denied this request");
      if (approval === "expire") throw new ConnectError("the approval request expired (10 minutes) or the server restarted; run setup again for a new code");
      return { status: "approved", key: { publicKey: PK, secretKey: SK, org: "Acme", keyName: "ada@laptop" } };
    },
    sleep: async (ms) => {
      f.slept.push(ms);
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
    assert.match(f.lines.join("\n"), /enrolled → key pk-at-abcdefgh1234 on rota\.example\.com \(org Acme, key laptop\)/);
    noSecrets(f);
  });

  it("\"key\": asks the key pair, re-asks after a rejected secret, then saves", async () => {
    const wrong = `sk-at-${"w".repeat(40)}`;
    const f = fake({ answers: [URL, "key", PK, wrong, PK, SK] });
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
    const out = f.lines.join("\n");
    assert.match(out, /stay on this machine/);
    assert.match(f.lines.at(-1)!, /view +rota trace ui → http:\/\/127\.0\.0\.1:4319/, "says where to look at the traces");
    assert.match(f.asked[0]!, /Enter = keep traces on this machine/);
    assert.equal(f.started.length + f.localKeys.length, 0, "no key is made for local traces");
  });

  it("Enter at the key prompt: shows a code, waits for the admin, saves the approved key", async () => {
    const f = fake({ answers: [URL, ""], pendingPolls: 2 });
    assert.equal(await onboard(f.io), "saved");
    assert.deepEqual(f.started, ["ada@laptop"]);
    assert.equal(f.polls, 3);
    assert.deepEqual(f.slept, [2000, 2000, 2000], "waits the server's interval between polls");
    const out = f.lines.join("\n");
    assert.match(out, /approval +code WDJB-MJHT +\(ada@laptop · expires in 10 min\)/);
    assert.match(out, /rota trace keys approve WDJB-MJHT/);
    assert.match(out, /ok +approved → key pk-at-abcdefgh1234 on rota\.example\.com/);
    assert.ok(readFileSync(envFile(f.io.home), "utf8").includes(`AGENT_TRACE_SECRET_KEY=${SK}`));
    assert.equal(f.pinged.length, 1, "the approved pair is checked");
    assert.ok(!out.includes(DEVICE), "the device code is never printed");
    noSecrets(f);
  });

  for (const [approval, reason] of [["deny", /denied/], ["expire", /expired/]] as const) {
    it(`an approval that is ${approval === "deny" ? "denied" : "expired"} fails clearly and saves nothing`, async () => {
      const f = fake({ answers: [URL, ""], approval });
      await assert.rejects(onboard(f.io), (e: unknown) => e instanceof OnboardError && reason.test(e.message) && /nothing was saved/.test(e.message));
      assert.equal(existsSync(envFile(f.io.home)), false);
      noSecrets(f);
    });
  }

  it("nobody approves before the code expires: gives up after its lifetime, saves nothing", async () => {
    const f = fake({ answers: [URL, ""], approval: "never" });
    await assert.rejects(onboard(f.io), (e: unknown) => e instanceof OnboardError && /expired before anyone approved/.test(e.message));
    assert.equal(f.polls, Math.ceil((10 * 60_000) / 30_000) + 2, "polls for the code's lifetime, then stops");
    assert.equal(existsSync(envFile(f.io.home)), false);
  });

  it("a server without approval requests (404) falls back to the enroll token prompt", async () => {
    const f = fake({ answers: [URL, "", TOKEN], approval: "unsupported" });
    assert.equal(await onboard(f.io), "saved");
    assert.deepEqual(f.enrolled, [TOKEN]);
    assert.match(f.lines.join("\n"), /can't take approval requests/);
    assert.match(f.asked[2]!, /^Enroll token/);
    noSecrets(f);
  });

  it("a server on this machine: creates the key locally, no token and no question", async () => {
    const f = fake({ answers: ["http://127.0.0.1:4319"], goodSecret: LOCAL_SK });
    assert.equal(await onboard(f.io), "saved");
    assert.equal(f.asked.length, 1, "only the URL was asked");
    assert.deepEqual(f.localKeys, ["ada@laptop"]);
    assert.equal(f.started.length, 0);
    const saved = readFileSync(envFile(f.io.home), "utf8");
    assert.match(saved, new RegExp(`^AGENT_TRACE_PUBLIC_KEY=${LOCAL_PK}$`, "m"));
    assert.match(f.lines.join("\n"), /server on this machine → created key pk-at-local0000001 \(no token needed\)/);
    assert.ok(!f.lines.join("\n").includes(LOCAL_SK));
  });

  it("a local server with another key store: revokes the unused key and asks for approval", async () => {
    const f = fake({ answers: ["http://localhost:4319", ""] });
    assert.equal(await onboard(f.io), "saved");
    assert.deepEqual(f.revoked, [LOCAL_PK], "the key the server rejected is not left behind");
    assert.deepEqual(f.started, ["ada@laptop"]);
    assert.match(f.lines.join("\n"), /does not use this machine's key store/);
    assert.match(readFileSync(envFile(f.io.home), "utf8"), new RegExp(`^AGENT_TRACE_PUBLIC_KEY=${PK}$`, "m"));
    noSecrets(f);
  });

  it("a local key store that cannot write falls back to the approval flow", async () => {
    const f = fake({ answers: ["http://[::1]:4319", ""], localKeyFails: true });
    assert.equal(await onboard(f.io), "saved");
    assert.equal(f.revoked.length, 0);
    assert.match(f.lines.join("\n"), /could not create a key on this machine/);
  });

  it("bad URLs are re-asked, and give up after three tries without saving", async () => {
    const f = fake({ answers: ["not a url", "ftp://x", "javascript:alert(1)"] });
    await assert.rejects(onboard(f.io), (e: unknown) => e instanceof OnboardError && /nothing was saved/.test(e.message));
    assert.equal(f.asked.length, 3);
    assert.equal(existsSync(envFile(f.io.home)), false);
  });

  it("a malformed or spent token is re-asked; \"key\" then falls back to the key pair", async () => {
    const f = fake({ answers: [URL, "et-short", TOKEN, "key", PK, SK], enrollFails: true });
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
