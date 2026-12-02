#!/usr/bin/env node
/**
 * Builds every self-contained `agent-trace` agent bundle and the public
 * marketplace repo layout. Run after `tsc` (the hook specs come from
 * src/agents/catalog.ts → dist/src/agents/catalog.js):
 *
 *   hooks/hook.mjs                 the bundled hook `agent-trace setup` copies to ~/.agent-trace
 *   hooks/statusline.mjs           the "● Rota Trace aktif" status line, copied the same way
 *   plugins/claude/                .claude-plugin/plugin.json  hooks/hooks.json  dist/hook.mjs  README.md
 *   plugins/cursor/                .cursor-plugin/plugin.json  hooks/hooks.json  dist/hook.mjs  README.md
 *   plugins/codex/                 plugin.json                 hooks/hooks.json  dist/hook.mjs  README.md
 *   plugins/gemini/                gemini-extension.json       hooks/hooks.json  dist/hook.mjs  README.md
 *   plugins/opencode/, plugins/cline/   npm packages; dist/hook.mjs and dist/runner.js
 *                                  (from plugins/_shared/runner.js) are generated
 *   marketplace/                   the tree pushed to github.com/dogaxeronauts/agent-trace:
 *     .claude-plugin/marketplace.json   → plugins/agent-trace        (Claude Code)
 *     .agents/plugins/marketplace.json  → plugins/agent-trace-codex  (Codex)
 *     gemini-extension.json, hooks/hooks.json, dist/hook.mjs         (Gemini: the repo root is the extension)
 *
 * dist/hook.mjs is src/hook.ts bundled into one file, so no agent machine needs
 * an npm install. Every hooks.json is rendered from the catalog, so the event
 * lists are the same ones `agent-trace setup` writes.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CATALOG_MODULE = join(ROOT, "dist", "src", "agents", "catalog.js");
const MARKETPLACE_DIR = join(ROOT, "marketplace");
const PLUGINS = join(ROOT, "plugins");

const DESCRIPTION =
  "Lossless traces of coding-agent sessions: prompts, model output, tool / MCP / skill calls, subagents and token usage, written to a local .atf file or sent to RotaEngine.";

/** The hand-written files of the OpenCode and Cline npm packages; the build adds dist/hook.mjs and dist/runner.js. */
const NPM_PLUGIN_FILES = ["package.json", "index.js", "index.d.ts", "tracer.js", "tracer.d.ts", "README.md"];

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const writeJson = (path, value) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
};
const writeText = (path, text) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

/** Replaces the command of every hook in a hand-kept template (Claude, Cursor). */
function hooksFrom(template, command) {
  const tpl = readJson(template);
  const swap = (entry) => ({
    ...entry,
    ...(entry.command !== undefined ? { command } : {}),
    ...(Array.isArray(entry.hooks) ? { hooks: entry.hooks.map((h) => ({ ...h, command })) } : {}),
  });
  const hooks = Object.fromEntries(Object.entries(tpl.hooks).map(([event, entries]) => [event, entries.map(swap)]));
  return tpl.version !== undefined ? { version: tpl.version, hooks } : { hooks };
}

const TARGET_DOC = `Where traces go is read from, in order: the hook's environment, the project's \`.env\`
(\`AGENT_TRACE_*\` keys only), \`./rotaengine.env\`, \`~/.rotaengine/rotaengine.env\`.
With nothing set, every turn is written locally under \`~/.agent-trace\` (open it with
\`npx @rotaengine/agent-trace ui\`). With \`AGENT_TRACE_URL\` and a key pair set, turns are
sent to RotaEngine instead. The plugin itself holds no secrets.

Requires Node.js 22+ on PATH.`;

function claudeManifest(pkg) {
  return {
    name: "agent-trace",
    version: pkg.version,
    description: DESCRIPTION,
    author: { name: "RotaEngine" },
    license: "MIT",
    keywords: ["observability", "tracing", "hooks", "atf", "agents"],
    userConfig: {
      url: {
        type: "string",
        title: "RotaEngine URL",
        description: "Optional. Leave empty to write traces locally under ~/.agent-trace.",
      },
      public_key: {
        type: "string",
        title: "RotaEngine public key",
        description: "Optional. The public half of a RotaEngine key pair.",
      },
      secret_key: {
        type: "string",
        title: "RotaEngine secret key",
        description: "Optional. The secret half of a RotaEngine key pair; kept in your keychain.",
        sensitive: true,
      },
    },
  };
}

const CLAUDE_README = `# agent-trace for Claude Code

Traces every Claude Code turn (prompts, model output, thinking, tools, MCP, skills,
subagents, token usage) as one tree.

\`\`\`
claude plugin marketplace add dogaxeronauts/agent-trace
claude plugin install agent-trace@rotaengine
\`\`\`

${TARGET_DOC}

The plugin's optional settings (RotaEngine URL, public key, secret key) are asked at
install time and fill \`AGENT_TRACE_URL\` / \`AGENT_TRACE_PUBLIC_KEY\` / \`AGENT_TRACE_SECRET_KEY\`
when those are not already set.

- update:    \`claude plugin update agent-trace@rotaengine\`
- uninstall: \`claude plugin uninstall agent-trace@rotaengine\`
`;

const CODEX_README = `# agent-trace for Codex

\`\`\`
codex plugin marketplace add dogaxeronauts/agent-trace
\`\`\`

then install **agent-trace** from \`/plugins\` and approve its hooks once in \`/hooks\`.
Plugin-bundled hooks run in the Codex desktop app; for the Codex CLI run
\`npx @rotaengine/agent-trace setup codex\`, which writes the same hooks into
\`~/.codex/hooks.json\`.

${TARGET_DOC}
`;

const GEMINI_README = `# agent-trace for Gemini CLI

\`\`\`
gemini extensions install https://github.com/dogaxeronauts/agent-trace --consent
\`\`\`

${TARGET_DOC}

- update:    \`gemini extensions update agent-trace\`
- uninstall: \`gemini extensions uninstall agent-trace\`
`;

const MARKETPLACE_README = `# agent-trace

Lossless traces for coding agents and agent frameworks, one tree per turn, written to a
local \`.atf\` file or sent to RotaEngine. Every install is at most two commands.

| Agent | Install |
|---|---|
| Claude Code | \`claude plugin marketplace add dogaxeronauts/agent-trace\` · \`claude plugin install agent-trace@rotaengine\` |
| Codex | \`codex plugin marketplace add dogaxeronauts/agent-trace\` · install from \`/plugins\` (CLI: \`npx @rotaengine/agent-trace setup codex\`) |
| Gemini CLI | \`gemini extensions install https://github.com/dogaxeronauts/agent-trace --consent\` |
| Cursor, Copilot CLI, Devin | \`npx @rotaengine/agent-trace setup cursor\` (or \`copilot\`, \`devin\`) |
| OpenCode | add \`"@rotaengine/opencode-trace"\` to the \`plugin\` list in \`opencode.json\` |
| Cline | \`cline plugin install @rotaengine/cline-trace\` |
| All installed agents | \`npx @rotaengine/agent-trace setup\` |
| Node frameworks | \`npm i @rotaengine/agent-trace\` · \`npx agent-trace connect\` |
| Python frameworks | \`pip install rotaengine-agent-trace\` |

${TARGET_DOC}

This repository is generated by \`npm run build:plugin\` in the agent-trace source tree;
do not edit it by hand.
`;

async function main() {
  const pkg = readJson(join(ROOT, "package.json"));
  if (!existsSync(CATALOG_MODULE)) throw new Error(`${relative(ROOT, CATALOG_MODULE)} not found; run \`npm run build\` first`);
  const catalog = await import(pathToFileURL(CATALOG_MODULE).href);
  const { CODEX_EVENTS, GEMINI_EVENTS, MARKETPLACE, PLUGIN_NAME, claudeStyleHooks, geminiHooks } = catalog;

  const bundle = await build({
    entryPoints: [join(ROOT, "src", "hook.ts")],
    write: false,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    minify: true,
    legalComments: "none",
    logLevel: "warning",
  });
  const hookCode = Buffer.from(bundle.outputFiles[0].contents);
  writeFileSync(join(ROOT, "hooks", "hook.mjs"), hookCode);

  // The status line badge `agent-trace setup` registers in Claude Code and Copilot CLI.
  const statusline = await build({
    entryPoints: [join(ROOT, "src", "statusline.ts")],
    outfile: join(ROOT, "hooks", "statusline.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    minify: true,
    legalComments: "none",
    logLevel: "warning",
  });
  if (statusline.errors.length > 0) throw new Error("statusline bundle failed");

  /** Each bundle: its folder, the generated files besides dist/hook.mjs, and the files it ships. */
  const cursorDir = join(PLUGINS, "cursor");
  const cursorManifestPath = join(cursorDir, ".cursor-plugin", "plugin.json");
  const cursorManifest = readJson(cursorManifestPath);

  const bundles = [
    {
      name: "claude",
      dir: join(PLUGINS, "claude"),
      files: {
        ".claude-plugin/plugin.json": claudeManifest(pkg),
        "hooks/hooks.json": hooksFrom(join(ROOT, "hooks", "claude.hooks.json"), 'node "${CLAUDE_PLUGIN_ROOT}/dist/hook.mjs" claude-code'),
        "README.md": CLAUDE_README,
      },
    },
    {
      name: "cursor",
      dir: cursorDir,
      files: {
        // Hand-maintained (display name, category); only its version is synced.
        ".cursor-plugin/plugin.json": { ...cursorManifest, version: pkg.version },
        "hooks/hooks.json": hooksFrom(join(ROOT, "hooks", "cursor.hooks.json"), 'node "${CURSOR_PLUGIN_ROOT}/dist/hook.mjs" cursor'),
      },
      keep: ["README.md"],
    },
    {
      name: "codex",
      dir: join(PLUGINS, "codex"),
      files: {
        "plugin.json": {
          $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
          name: PLUGIN_NAME,
          version: pkg.version,
          description: DESCRIPTION,
          author: { name: "RotaEngine" },
          license: "MIT",
          hooks: "./hooks/hooks.json",
        },
        "hooks/hooks.json": claudeStyleHooks(CODEX_EVENTS, 'node "${PLUGIN_ROOT}/dist/hook.mjs" codex'),
        "README.md": CODEX_README,
      },
    },
    {
      name: "gemini",
      dir: join(PLUGINS, "gemini"),
      files: {
        "gemini-extension.json": { name: PLUGIN_NAME, version: pkg.version, description: DESCRIPTION },
        "hooks/hooks.json": geminiHooks(GEMINI_EVENTS, 'node "${extensionPath}${/}dist${/}hook.mjs" gemini'),
        "README.md": GEMINI_README,
      },
    },
    { name: "opencode", dir: join(PLUGINS, "opencode"), files: {}, runner: true, keep: NPM_PLUGIN_FILES },
    { name: "cline", dir: join(PLUGINS, "cline"), files: {}, runner: true, keep: NPM_PLUGIN_FILES },
  ];

  for (const b of bundles) {
    for (const [name, content] of Object.entries(b.files)) {
      const path = join(b.dir, name);
      if (typeof content === "string") writeText(path, content);
      else writeJson(path, content);
    }
    mkdirSync(join(b.dir, "dist"), { recursive: true });
    writeFileSync(join(b.dir, "dist", "hook.mjs"), hookCode);
    if (b.runner) cpSync(join(PLUGINS, "_shared", "runner.js"), join(b.dir, "dist", "runner.js"));
    for (const name of [...Object.keys(b.files), ...(b.keep ?? []), "dist/hook.mjs", ...(b.runner ? ["dist/runner.js"] : [])]) {
      if (!statSync(join(b.dir, name), { throwIfNoEntry: false })?.isFile()) throw new Error(`${relative(ROOT, join(b.dir, name))} is missing`);
    }
    const hooks = b.files["hooks/hooks.json"]?.hooks;
    process.stdout.write(`bundle ${b.name.padEnd(8)} ${relative(ROOT, b.dir)}${hooks ? ` — ${Object.keys(hooks).length} hooks` : ""}\n`);
  }

  // The public marketplace repo: rebuilt from scratch so a removed file never lingers.
  rmSync(MARKETPLACE_DIR, { recursive: true, force: true });
  const copy = (from, to) => cpSync(from, join(MARKETPLACE_DIR, to), { recursive: true });
  for (const entry of [".claude-plugin", "hooks", "dist", "README.md"]) copy(join(PLUGINS, "claude", entry), join("plugins", "agent-trace", entry));
  for (const entry of ["plugin.json", "hooks", "dist", "README.md"]) copy(join(PLUGINS, "codex", entry), join("plugins", "agent-trace-codex", entry));
  for (const entry of ["gemini-extension.json", "hooks", "dist"]) copy(join(PLUGINS, "gemini", entry), entry);
  writeJson(join(MARKETPLACE_DIR, ".claude-plugin", "marketplace.json"), {
    name: MARKETPLACE,
    owner: { name: "RotaEngine" },
    plugins: [{ name: PLUGIN_NAME, source: "./plugins/agent-trace", description: DESCRIPTION }],
  });
  writeJson(join(MARKETPLACE_DIR, ".agents", "plugins", "marketplace.json"), {
    name: MARKETPLACE,
    plugins: [{ name: PLUGIN_NAME, source: { source: "local", path: "./plugins/agent-trace-codex" }, description: DESCRIPTION }],
  });
  writeText(join(MARKETPLACE_DIR, "README.md"), MARKETPLACE_README);

  // This source repo is itself the marketplace on GitHub: the same manifests at
  // its root, pointing at the committed plugins/claude and plugins/codex bundles.
  writeJson(join(ROOT, ".claude-plugin", "marketplace.json"), {
    name: MARKETPLACE,
    owner: { name: "RotaEngine" },
    plugins: [{ name: PLUGIN_NAME, source: "./plugins/claude", description: DESCRIPTION }],
  });
  writeJson(join(ROOT, ".agents", "plugins", "marketplace.json"), {
    name: MARKETPLACE,
    plugins: [{ name: PLUGIN_NAME, source: { source: "local", path: "./plugins/codex" }, description: DESCRIPTION }],
  });
  process.stdout.write(`hook.mjs ${(hookCode.length / 1024).toFixed(1)} KB → hooks/hook.mjs + every bundle; marketplace repo → ${relative(ROOT, MARKETPLACE_DIR)}\n`);
}

main().catch((err) => {
  process.stderr.write(`build-plugin failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
