import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ArchiveError, readFromTarGz, readFromZip } from "./archive.js";
/**
 * The registry's immutable view of its package directory, built once at start-up.
 *
 *   *.tgz              npm tarballs (`npm pack` output)
 *   *.whl, *.tar.gz    Python wheels and sdists
 *
 * Anything else, or an artefact that cannot be read, is a start-up error: an
 * image that would serve a half catalogue must not come up.
 */
export class CatalogError extends Error {
    name = "CatalogError";
}
/** package.json fields npm needs to resolve and install a version. */
const MANIFEST_FIELDS = [
    "name", "version", "description", "license", "main", "type", "bin", "exports", "engines", "os", "cpu",
    "dependencies", "optionalDependencies", "peerDependencies", "peerDependenciesMeta", "bundleDependencies",
];
const NPM_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const WHEEL = /^([A-Za-z0-9_.]+)-([A-Za-z0-9_.!+]+)(?:-\d[^-]*)?-[^-]+-[^-]+-[^-]+\.whl$/;
const SDIST = /^([A-Za-z0-9_.-]+)-([A-Za-z0-9_.!+]+)\.tar\.gz$/;
/** Served file names: plain, no separators, no traversal. */
const SAFE_FILE = /^[A-Za-z0-9][A-Za-z0-9._+!-]*$/;
export function normalizePyName(name) {
    return name.toLowerCase().replace(/[-_.]+/g, "-");
}
/** Semver precedence (release > prerelease); enough to pick `latest`. */
export function compareSemver(a, b) {
    const pa = SEMVER.exec(a);
    const pb = SEMVER.exec(b);
    if (!pa || !pb)
        return a.localeCompare(b);
    for (let i = 1; i <= 3; i++) {
        const d = Number(pa[i]) - Number(pb[i]);
        if (d !== 0)
            return d;
    }
    const [preA, preB] = [pa[4], pb[4]];
    if (preA === preB)
        return 0;
    if (preA === undefined)
        return 1;
    if (preB === undefined)
        return -1;
    return preA.localeCompare(preB, "en", { numeric: true });
}
function digest(algorithm, data, encoding) {
    return createHash(algorithm).update(data).digest(encoding);
}
/** `Requires-Python` from a core-metadata (METADATA / PKG-INFO) header block. */
export function requiresPython(metadata) {
    for (const line of metadata.split(/\r?\n/)) {
        if (line === "")
            break; // the headers end at the first blank line; the body is the README
        const m = /^Requires-Python:\s*(.+)$/i.exec(line);
        if (m)
            return m[1].trim();
    }
    return undefined;
}
function readNpm(file, path, data) {
    let pkg;
    try {
        const raw = readFromTarGz(data, "package.json");
        if (!raw)
            throw new CatalogError(`${file}: no package/package.json inside`);
        pkg = JSON.parse(raw.toString("utf8"));
    }
    catch (err) {
        if (err instanceof CatalogError)
            throw err;
        throw new CatalogError(`${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
    const { name, version } = pkg;
    if (typeof name !== "string" || !NPM_NAME.test(name))
        throw new CatalogError(`${file}: invalid package name`);
    if (typeof version !== "string" || !SEMVER.test(version))
        throw new CatalogError(`${file}: invalid version`);
    const manifest = {};
    for (const field of MANIFEST_FIELDS)
        if (pkg[field] !== undefined)
            manifest[field] = pkg[field];
    return {
        file, path, size: data.length, version, manifest,
        sha256: digest("sha256", data, "hex"),
        shasum: digest("sha1", data, "hex"),
        integrity: `sha512-${digest("sha512", data, "base64")}`,
    };
}
function readPy(file, path, data) {
    const wheel = WHEEL.exec(file);
    const sdist = wheel ? null : SDIST.exec(file);
    const match = wheel ?? sdist;
    if (!match)
        throw new CatalogError(`${file}: not a wheel or sdist file name`);
    const [, dist, version] = match;
    let metadata;
    try {
        metadata = wheel
            ? readFromZip(data, (n) => /^[^/]+\.dist-info\/METADATA$/.test(n))
            : readFromTarGz(data, "PKG-INFO");
    }
    catch (err) {
        if (err instanceof ArchiveError)
            throw new CatalogError(`${file}: ${err.message}`);
        throw err;
    }
    if (!metadata)
        throw new CatalogError(`${file}: no core metadata (${wheel ? "METADATA" : "PKG-INFO"})`);
    return {
        project: normalizePyName(dist),
        entry: { file, path, size: data.length, version, sha256: digest("sha256", data, "hex"), requiresPython: requiresPython(metadata.toString("utf8")) },
    };
}
export class Catalog {
    npm;
    pypi;
    files;
    constructor(npm, pypi, files) {
        this.npm = npm;
        this.pypi = pypi;
        this.files = files;
    }
    static load(dir) {
        let names;
        try {
            names = readdirSync(dir).sort();
        }
        catch (err) {
            throw new CatalogError(`cannot read package directory ${dir}: ${err instanceof Error ? err.message : String(err)}`);
        }
        const npmVersions = new Map();
        const pyFiles = new Map();
        const files = new Map();
        for (const file of names) {
            const path = join(dir, file);
            if (!statSync(path).isFile())
                continue;
            if (!SAFE_FILE.test(file))
                throw new CatalogError(`${file}: unsafe file name`);
            const data = readFileSync(path);
            if (file.endsWith(".tgz")) {
                const v = readNpm(file, path, data);
                const name = v.manifest["name"];
                const versions = npmVersions.get(name) ?? new Map();
                if (versions.has(v.version))
                    throw new CatalogError(`${name}@${v.version} appears twice`);
                versions.set(v.version, v);
                npmVersions.set(name, versions);
                files.set(file, v);
            }
            else if (file.endsWith(".whl") || file.endsWith(".tar.gz")) {
                const { project, entry } = readPy(file, path, data);
                pyFiles.set(project, [...(pyFiles.get(project) ?? []), entry]);
                files.set(file, entry);
            }
            else {
                throw new CatalogError(`${file}: unexpected file in the package directory`);
            }
        }
        if (files.size === 0)
            throw new CatalogError(`no packages in ${dir}`);
        const npm = new Map();
        for (const [name, versions] of npmVersions) {
            const latest = [...versions.keys()].sort(compareSemver).at(-1);
            npm.set(name, { name, latest, versions });
        }
        const pypi = new Map();
        for (const [name, list] of pyFiles)
            pypi.set(name, { name, files: list });
        return new Catalog(npm, pypi, files);
    }
    /** An artefact by its exact file name, nothing else. */
    artifact(file) {
        return this.files.get(file);
    }
    summary() {
        return {
            npm: [...this.npm.values()].flatMap((p) => [...p.versions.keys()].map((v) => `${p.name}@${v}`)),
            pypi: [...this.pypi.values()].flatMap((p) => [...new Set(p.files.map((f) => f.version))].map((v) => `${p.name}==${v}`)),
        };
    }
}
