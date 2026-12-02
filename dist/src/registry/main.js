#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { AuthConfigError, parseTokens, TokenAuth } from "./auth.js";
import { Catalog, CatalogError } from "./catalog.js";
import { PluginCatalog, PluginCatalogError } from "./plugins.js";
import { createRegistryServer, PublicUrlError, registryBaseUrl } from "./server.js";
/**
 * Entry point of the agent-trace package registry image.
 *
 *   REGISTRY_PUBLIC_URL        required; how agents reach it (https://pkgs.sirket.com/)
 *   REGISTRY_TOKENS_FILE       read tokens, one per line (default /run/secrets/registry_tokens)
 *   REGISTRY_TOKEN             a single read token (alternative to the file)
 *   REGISTRY_ALLOW_ANONYMOUS   1 → no token needed (explicit opt-out)
 *   REGISTRY_PACKAGES          package directory (default /srv/packages)
 *   REGISTRY_PLUGINS           agent plugin zips (default /srv/plugins; missing = none)
 *   REGISTRY_HOST / _PORT      bind address (default 127.0.0.1:4874; the image sets 0.0.0.0)
 */
export class StartupError extends Error {
    name = "StartupError";
}
const DEFAULT_TOKENS_FILE = "/run/secrets/registry_tokens";
export function loadAuth(env, read) {
    const tokens = [];
    const explicitFile = env.REGISTRY_TOKENS_FILE?.trim();
    const fileText = read(explicitFile || DEFAULT_TOKENS_FILE);
    if (explicitFile && fileText === undefined)
        throw new StartupError(`REGISTRY_TOKENS_FILE ${explicitFile} cannot be read`);
    if (fileText !== undefined)
        tokens.push(...parseTokens(fileText));
    const single = env.REGISTRY_TOKEN?.trim();
    if (single)
        tokens.push(single);
    if (tokens.length === 0 && env.REGISTRY_ALLOW_ANONYMOUS === "1")
        return TokenAuth.anonymousAccess();
    return TokenAuth.fromTokens(tokens);
}
function readOptional(path) {
    try {
        return readFileSync(path, "utf8");
    }
    catch {
        return undefined;
    }
}
function port(raw) {
    if (raw === undefined || raw.trim() === "")
        return 4874;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > 65535)
        throw new StartupError(`REGISTRY_PORT ${JSON.stringify(raw)} is not a port`);
    return n;
}
function main() {
    const env = process.env;
    const rawUrl = env.REGISTRY_PUBLIC_URL?.trim();
    if (!rawUrl)
        throw new StartupError("REGISTRY_PUBLIC_URL is required (the URL agents use to reach this registry)");
    const publicUrl = registryBaseUrl(rawUrl);
    const auth = loadAuth(env, readOptional);
    const catalog = Catalog.load(env.REGISTRY_PACKAGES?.trim() || "/srv/packages");
    const plugins = PluginCatalog.load(env.REGISTRY_PLUGINS?.trim() || "/srv/plugins");
    const host = env.REGISTRY_HOST?.trim() || "127.0.0.1";
    const listenPort = port(env.REGISTRY_PORT);
    const server = createRegistryServer({ catalog, plugins, auth, publicUrl });
    server.listen(listenPort, host, () => {
        const { npm, pypi } = catalog.summary();
        process.stdout.write(`agent-trace registry on http://${host}:${listenPort} (public ${publicUrl.href}, ${auth.anonymous ? "anonymous" : "token required"})\n` +
            `  npm:  ${npm.join(", ") || "-"}\n  pypi: ${pypi.join(", ") || "-"}\n  plugins: ${plugins.summary().join(", ") || "-"}\n`);
        if (publicUrl.protocol !== "https:" && plugins.latest("claude").length > 0) {
            process.stdout.write("  warning: REGISTRY_PUBLIC_URL is http; Claude Code installs plugin zips over https only (put a TLS proxy in front)\n");
        }
    });
    const stop = () => {
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 5_000).unref();
    };
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
}
function isEntry() {
    const script = process.argv[1];
    if (script === undefined)
        return false;
    try {
        return import.meta.url === pathToFileURL(realpathSync(script)).href;
    }
    catch {
        return false;
    }
}
if (isEntry()) {
    try {
        main();
    }
    catch (err) {
        const known = err instanceof StartupError || err instanceof AuthConfigError || err instanceof CatalogError || err instanceof PluginCatalogError || err instanceof PublicUrlError;
        process.stderr.write(`registry: ${known ? err.message : err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
        process.exit(1);
    }
}
