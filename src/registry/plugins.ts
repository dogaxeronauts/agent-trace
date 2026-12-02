import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { ArchiveError, readFromZip } from "./archive.js";
import { compareSemver, type Artifact } from "./catalog.js";

/**
 * The agent plugin zips the registry serves next to the SDKs (built by
 * scripts/build-plugin.mjs):
 *
 *   <name>-claude-<version>.zip   Claude Code plugin (.claude-plugin/plugin.json at the root)
 *   <name>-cursor-<version>.zip   Cursor plugin      (.cursor-plugin/plugin.json at the root)
 *
 * Like the package catalogue it is read once at start-up and a file that does
 * not check out stops the image: the manifest inside must carry the same name
 * and version as the file name, so marketplace.json never advertises a zip
 * that installs something else.
 */
export class PluginCatalogError extends Error {
  override readonly name = "PluginCatalogError";
}

export const PLUGIN_AGENTS = ["claude", "cursor"] as const;
export type PluginAgent = (typeof PLUGIN_AGENTS)[number];

export interface PluginZip extends Artifact {
  readonly agent: PluginAgent;
  readonly name: string;
  readonly version: string;
  readonly description: string | undefined;
}

const FILE = /^([a-z0-9][a-z0-9-]*?)-(claude|cursor)-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\.zip$/;
const MANIFEST: Record<PluginAgent, string> = { claude: ".claude-plugin/plugin.json", cursor: ".cursor-plugin/plugin.json" };

function readManifest(file: string, agent: PluginAgent, data: Buffer): Record<string, unknown> {
  let raw: Buffer | undefined;
  try {
    raw = readFromZip(data, (n) => n === MANIFEST[agent]);
  } catch (err) {
    if (err instanceof ArchiveError) throw new PluginCatalogError(`${file}: ${err.message}`);
    throw err;
  }
  if (!raw) throw new PluginCatalogError(`${file}: no ${MANIFEST[agent]} at the archive root`);
  try {
    const value: unknown = JSON.parse(raw.toString("utf8"));
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("not an object");
    return value as Record<string, unknown>;
  } catch (err) {
    throw new PluginCatalogError(`${file}: ${MANIFEST[agent]} is not valid JSON (${err instanceof Error ? err.message : String(err)})`);
  }
}

export class PluginCatalog {
  private constructor(private readonly byFile: ReadonlyMap<string, PluginZip>) {}

  static empty(): PluginCatalog {
    return new PluginCatalog(new Map());
  }

  /** A missing directory is an empty catalogue (an image without plugins); anything unreadable inside it is an error. */
  static load(dir: string): PluginCatalog {
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return PluginCatalog.empty();
      throw new PluginCatalogError(`cannot read plugin directory ${dir}: ${err instanceof Error ? err.message : String(err)}`);
    }
    const byFile = new Map<string, PluginZip>();
    for (const file of names) {
      const path = join(dir, file);
      if (!statSync(path).isFile()) continue;
      const m = FILE.exec(file);
      if (!m) throw new PluginCatalogError(`${file}: unexpected file in the plugin directory (<name>-<claude|cursor>-<version>.zip)`);
      const [, name, agent, version] = m as unknown as [string, string, PluginAgent, string];
      const data = readFileSync(path);
      const manifest = readManifest(file, agent, data);
      if (manifest["name"] !== name) throw new PluginCatalogError(`${file}: manifest name ${JSON.stringify(manifest["name"])} does not match the file name`);
      if (manifest["version"] !== version) throw new PluginCatalogError(`${file}: manifest version ${JSON.stringify(manifest["version"])} does not match the file name`);
      const description = typeof manifest["description"] === "string" ? manifest["description"] : undefined;
      byFile.set(file, { file, path, size: data.length, sha256: createHash("sha256").update(data).digest("hex"), agent, name, version, description });
    }
    return new PluginCatalog(byFile);
  }

  /** A zip by agent and exact file name, nothing else. */
  zip(agent: string, file: string): PluginZip | undefined {
    const z = this.byFile.get(file);
    return z && z.agent === agent ? z : undefined;
  }

  /** The newest version of each plugin for one agent. */
  latest(agent: PluginAgent): PluginZip[] {
    const best = new Map<string, PluginZip>();
    for (const z of this.byFile.values()) {
      if (z.agent !== agent) continue;
      const cur = best.get(z.name);
      if (!cur || compareSemver(z.version, cur.version) > 0) best.set(z.name, z);
    }
    return [...best.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  summary(): string[] {
    return [...this.byFile.values()].map((z) => `${z.name}@${z.version} (${z.agent})`);
  }
}

/** The command Claude Code runs to get the zip download's Authorization header (needs `rota` on PATH). */
export const HEADERS_HELPER = "rota trace registry-header";
export const MARKETPLACE_NAME = "rotaengine";

/**
 * The Claude Code marketplace document. Served without a token (Claude Code's
 * `--marketplace <url>` cannot send one), so it carries metadata only: names,
 * versions, the zip URLs (from the public URL, never the Host header) and their
 * sha256 pins. The zips themselves need the token, which Claude Code obtains
 * from `headersHelper`.
 */
export function claudeMarketplace(plugins: PluginCatalog, publicUrl: URL): Record<string, unknown> {
  return {
    name: MARKETPLACE_NAME,
    owner: { name: "RotaEngine" },
    metadata: { description: "RotaEngine agent plugins served by your agent-trace registry" },
    plugins: plugins.latest("claude").map((z) => ({
      name: z.name,
      version: z.version,
      ...(z.description ? { description: z.description } : {}),
      strict: false,
      source: { source: "archive", url: new URL(`plugins/claude/${encodeURIComponent(z.file)}`, publicUrl).href, sha256: z.sha256 },
      headersHelper: HEADERS_HELPER,
    })),
  };
}

/** Same shape for the Cursor side, read by `rota setup` (Cursor has no URL marketplace). */
export function cursorIndex(plugins: PluginCatalog, publicUrl: URL): Record<string, unknown> {
  return {
    name: MARKETPLACE_NAME,
    plugins: plugins.latest("cursor").map((z) => ({
      name: z.name,
      version: z.version,
      url: new URL(`plugins/cursor/${encodeURIComponent(z.file)}`, publicUrl).href,
      sha256: z.sha256,
      size: z.size,
    })),
  };
}
