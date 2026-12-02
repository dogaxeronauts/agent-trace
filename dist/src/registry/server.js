import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { createServer } from "node:http";
import { normalizePyName } from "./catalog.js";
import { claudeMarketplace, cursorIndex, PluginCatalog } from "./plugins.js";
/**
 * A read-only npm + PyPI registry for the packages baked into the image.
 *
 *   GET /healthz                       liveness + catalogue (no auth)
 *   GET /@scope%2fname, /@scope/name   npm packument
 *   GET /-/tarballs/<file>.tgz         npm tarball
 *   GET /-/ping                        `npm ping`
 *   GET /simple/                       PEP 503 project list
 *   GET /simple/<project>/             PEP 503 project page (relative links, #sha256)
 *   GET /packages/<file>               wheel / sdist
 *   GET /plugins/claude/marketplace.json   Claude Code marketplace (no auth, metadata only)
 *   GET /plugins/cursor/index.json     Cursor plugin index for `rota setup`
 *   GET /plugins/<agent>/<file>.zip    agent plugin zip
 *
 * Everything but /healthz and the Claude marketplace document needs a read token. Only GET and HEAD exist: there is
 * no publish and no upstream proxy, so a name we do not carry is a 404 and can
 * never be resolved to a look-alike package from a public index.
 */
export class PublicUrlError extends Error {
    name = "PublicUrlError";
}
/** The externally visible base URL: http(s), no credentials, query or fragment; trailing slash. */
export function registryBaseUrl(raw) {
    let url;
    try {
        url = new URL(raw);
    }
    catch {
        throw new PublicUrlError(`REGISTRY_PUBLIC_URL is not a URL: ${JSON.stringify(raw)}`);
    }
    if (url.protocol !== "http:" && url.protocol !== "https:")
        throw new PublicUrlError("REGISTRY_PUBLIC_URL must be http(s)");
    if (url.username || url.password)
        throw new PublicUrlError("REGISTRY_PUBLIC_URL must not embed credentials");
    if (url.search || url.hash)
        throw new PublicUrlError("REGISTRY_PUBLIC_URL must not have a query or fragment");
    if (!url.pathname.endsWith("/"))
        url.pathname += "/";
    return url;
}
const BASE_HEADERS = { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" };
const INDEX_CACHE = "private, max-age=60";
const ARTIFACT_CACHE = "private, max-age=31536000, immutable";
const etagOf = (body) => `"${createHash("sha256").update(body).digest("base64url").slice(0, 32)}"`;
function json(status, value, cache = "no-store") {
    const body = JSON.stringify(value);
    return { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": cache, ETag: etagOf(body) }, body };
}
function html(title, links) {
    const body = `<!DOCTYPE html>\n<html><head><meta name="pypi:repository-version" content="1.0"><title>${escapeHtml(title)}</title></head><body>\n${links.join("\n")}\n</body></html>\n`;
    return { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": INDEX_CACHE, ETag: etagOf(body) }, body };
}
export function escapeHtml(text) {
    return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
const notFound = () => json(404, { error: "not found" });
function packument(pkg, base) {
    const versions = {};
    for (const [version, v] of pkg.versions) {
        versions[version] = {
            ...v.manifest,
            _id: `${pkg.name}@${version}`,
            dist: { tarball: new URL(`-/tarballs/${encodeURIComponent(v.file)}`, base).href, shasum: v.shasum, integrity: v.integrity },
        };
    }
    return json(200, { _id: pkg.name, name: pkg.name, "dist-tags": { latest: pkg.latest }, versions }, INDEX_CACHE);
}
function projectPage(project) {
    const links = project.files.map((f) => {
        const rp = f.requiresPython ? ` data-requires-python="${escapeHtml(f.requiresPython)}"` : "";
        return `<a href="../../packages/${encodeURIComponent(f.file)}#sha256=${f.sha256}"${rp}>${escapeHtml(f.file)}</a><br>`;
    });
    return html(`Links for ${project.name}`, links);
}
function artifactReply(file, ext) {
    if (!file || !ext(file.file))
        return notFound();
    const type = file.file.endsWith(".whl") || file.file.endsWith(".zip") ? "application/zip" : "application/gzip";
    return {
        status: 200,
        headers: {
            "Content-Type": type,
            "Content-Length": String(file.size),
            "Content-Disposition": `attachment; filename="${file.file}"`,
            "Cache-Control": ARTIFACT_CACHE,
            ETag: `"${file.sha256}"`,
        },
        file,
    };
}
export class RegistryRouter {
    opts;
    plugins;
    constructor(opts) {
        this.opts = opts;
        this.plugins = opts.plugins ?? PluginCatalog.empty();
    }
    /** Path relative to the public base, so the image also works behind a prefix-keeping proxy. */
    relative(pathname) {
        const prefix = this.opts.publicUrl.pathname;
        if (prefix !== "/" && pathname.startsWith(prefix))
            return `/${pathname.slice(prefix.length)}`;
        return pathname;
    }
    route(method, rawPath, authorization) {
        if (method !== "GET" && method !== "HEAD") {
            const r = json(405, { error: "read-only registry" });
            r.headers["Allow"] = "GET, HEAD";
            return r;
        }
        let path;
        try {
            path = decodeURIComponent(this.relative(rawPath));
        }
        catch {
            return json(400, { error: "bad path" });
        }
        const { catalog } = this.opts;
        if (path === "/healthz")
            return json(200, { ok: true, ...catalog.summary(), plugins: this.plugins.summary() });
        // Public on purpose: `claude plugin install --marketplace <url>` cannot send a token. Metadata only.
        if (path === "/plugins/claude/marketplace.json")
            return json(200, claudeMarketplace(this.plugins, this.opts.publicUrl), INDEX_CACHE);
        if (!this.opts.auth.allows(authorization)) {
            const r = json(401, { error: "authentication required" });
            r.headers["WWW-Authenticate"] = 'Basic realm="rotaengine", charset="UTF-8"';
            return r;
        }
        if (path === "/-/ping")
            return json(200, {});
        if (path === "/simple" || path === "/simple/") {
            if (path === "/simple")
                return redirect(`${this.opts.publicUrl.pathname}simple/`);
            return html("Simple index", [...catalog.pypi.keys()].sort().map((n) => `<a href="${encodeURIComponent(n)}/">${escapeHtml(n)}</a><br>`));
        }
        const simple = /^\/simple\/([^/]+)\/?$/.exec(path);
        if (simple) {
            const asked = simple[1];
            const name = normalizePyName(asked);
            const project = catalog.pypi.get(name);
            if (!project)
                return notFound();
            if (asked !== name || !path.endsWith("/"))
                return redirect(`${this.opts.publicUrl.pathname}simple/${encodeURIComponent(name)}/`);
            return projectPage(project);
        }
        const pyFile = /^\/packages\/([^/]+)$/.exec(path);
        if (pyFile)
            return artifactReply(catalog.artifact(pyFile[1]), (n) => n.endsWith(".whl") || n.endsWith(".tar.gz"));
        const tarball = /^\/-\/tarballs\/([^/]+)$/.exec(path);
        if (tarball)
            return artifactReply(catalog.artifact(tarball[1]), (n) => n.endsWith(".tgz"));
        if (path === "/plugins/cursor/index.json")
            return json(200, cursorIndex(this.plugins, this.opts.publicUrl), INDEX_CACHE);
        const plugin = /^\/plugins\/([a-z]+)\/([^/]+)$/.exec(path);
        if (plugin)
            return artifactReply(this.plugins.zip(plugin[1], plugin[2]), (n) => n.endsWith(".zip"));
        const pkg = catalog.npm.get(path.slice(1));
        return pkg ? packument(pkg, this.opts.publicUrl) : notFound();
    }
}
function redirect(location) {
    return { status: 301, headers: { Location: location, "Cache-Control": INDEX_CACHE } };
}
function send(req, res, reply) {
    const headers = { ...BASE_HEADERS, ...reply.headers };
    const etag = headers["ETag"];
    if (reply.status === 200 && etag && req.headers["if-none-match"] === etag) {
        res.writeHead(304, headers);
        res.end();
        return;
    }
    if (reply.body !== undefined)
        headers["Content-Length"] = String(Buffer.byteLength(reply.body));
    res.writeHead(reply.status, headers);
    if (req.method === "HEAD") {
        res.end();
        return;
    }
    if (reply.file) {
        const stream = createReadStream(reply.file.path);
        stream.on("error", () => res.destroy());
        stream.pipe(res);
        return;
    }
    res.end(reply.body);
}
export function createRegistryServer(opts) {
    const router = new RegistryRouter(opts);
    const log = opts.log ?? ((line) => process.stdout.write(`${line}\n`));
    return createServer((req, res) => {
        const t0 = performance.now();
        const method = req.method ?? "GET";
        let pathname = "/";
        try {
            pathname = new URL(req.url ?? "/", "http://registry.invalid").pathname;
        }
        catch {
            pathname = "/";
        }
        let reply;
        try {
            reply = router.route(method, pathname, req.headers.authorization);
        }
        catch (err) {
            reply = json(500, { error: "internal error" });
            log(`error ${err instanceof Error ? err.message : String(err)}`);
        }
        res.on("finish", () => log(`${new Date().toISOString()} ${method} ${pathname.slice(0, 200)} ${reply.status} ${(performance.now() - t0).toFixed(1)}ms`));
        send(req, res, reply);
    });
}
