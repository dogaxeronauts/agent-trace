import { gunzipSync, inflateRawSync } from "node:zlib";
/**
 * Just enough tar and zip reading to pull one metadata file out of a package
 * artefact (npm tarball, Python sdist, Python wheel). Dependency-free on purpose:
 * the registry image ships nothing but this code and the packages.
 */
export class ArchiveError extends Error {
    name = "ArchiveError";
}
const BLOCK = 512;
function cString(buf, start, length) {
    const slice = buf.subarray(start, start + length);
    const nul = slice.indexOf(0);
    return slice.subarray(0, nul === -1 ? slice.length : nul).toString("utf8");
}
function octal(buf, start, length) {
    const text = cString(buf, start, length).trim();
    if (!/^[0-7]*$/.test(text))
        throw new ArchiveError("corrupt tar header (size)");
    return text === "" ? 0 : Number.parseInt(text, 8);
}
/** Reads `key=value` records of a pax extended header (`<len> <key>=<value>\n`). */
function paxPath(data) {
    let offset = 0;
    while (offset < data.length) {
        const space = data.indexOf(0x20, offset);
        if (space === -1)
            break;
        const length = Number.parseInt(data.subarray(offset, space).toString("ascii"), 10);
        if (!Number.isFinite(length) || length <= 0)
            break;
        const record = data.subarray(space + 1, offset + length - 1).toString("utf8");
        const eq = record.indexOf("=");
        if (eq !== -1 && record.slice(0, eq) === "path")
            return record.slice(eq + 1);
        offset += length;
    }
    return undefined;
}
/**
 * Returns the body of the first regular file in a gzipped tar whose path,
 * after its top-level directory, equals `innerPath` (`package/package.json`,
 * `name-1.0/PKG-INFO`). Undefined when there is no such file.
 */
export function readFromTarGz(archive, innerPath) {
    let tar;
    try {
        tar = gunzipSync(archive);
    }
    catch (err) {
        throw new ArchiveError(`not a gzip archive: ${err instanceof Error ? err.message : String(err)}`);
    }
    let offset = 0;
    let pendingPath;
    while (offset + BLOCK <= tar.length) {
        const header = tar.subarray(offset, offset + BLOCK);
        if (header.every((b) => b === 0))
            break;
        const size = octal(header, 124, 12);
        const type = String.fromCharCode(header[156] ?? 0x30);
        const dataStart = offset + BLOCK;
        const dataEnd = dataStart + size;
        if (dataEnd > tar.length)
            throw new ArchiveError("truncated tar archive");
        const data = tar.subarray(dataStart, dataEnd);
        offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;
        if (type === "x") {
            pendingPath = paxPath(data);
            continue;
        }
        if (type === "g" || type === "L")
            continue;
        const prefix = cString(header, 345, 155);
        const name = pendingPath ?? (prefix ? `${prefix}/${cString(header, 0, 100)}` : cString(header, 0, 100));
        pendingPath = undefined;
        if (type !== "0" && type !== "\0")
            continue;
        const slash = name.indexOf("/");
        if (slash !== -1 && name.slice(slash + 1) === innerPath)
            return Buffer.from(data);
    }
    return undefined;
}
const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
/** Returns the body of the first zip entry whose name matches `pick`, or undefined. */
export function readFromZip(archive, pick) {
    const minEocd = Math.max(0, archive.length - 0xffff - 22);
    let eocd = -1;
    for (let i = archive.length - 22; i >= minEocd; i--) {
        if (archive.readUInt32LE(i) === EOCD) {
            eocd = i;
            break;
        }
    }
    if (eocd === -1)
        throw new ArchiveError("not a zip archive");
    const entries = archive.readUInt16LE(eocd + 10);
    let offset = archive.readUInt32LE(eocd + 16);
    for (let n = 0; n < entries; n++) {
        if (offset + 46 > archive.length || archive.readUInt32LE(offset) !== CENTRAL)
            throw new ArchiveError("corrupt zip central directory");
        const method = archive.readUInt16LE(offset + 10);
        const compressed = archive.readUInt32LE(offset + 20);
        const nameLength = archive.readUInt16LE(offset + 28);
        const extraLength = archive.readUInt16LE(offset + 30);
        const commentLength = archive.readUInt16LE(offset + 32);
        const local = archive.readUInt32LE(offset + 42);
        const name = archive.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
        offset += 46 + nameLength + extraLength + commentLength;
        if (!pick(name))
            continue;
        if (local + 30 > archive.length || archive.readUInt32LE(local) !== LOCAL)
            throw new ArchiveError("corrupt zip local header");
        const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
        const body = archive.subarray(start, start + compressed);
        if (body.length !== compressed)
            throw new ArchiveError("truncated zip entry");
        if (method === 0)
            return Buffer.from(body);
        if (method === 8)
            return inflateRawSync(body);
        throw new ArchiveError(`unsupported zip compression method ${method}`);
    }
    return undefined;
}
