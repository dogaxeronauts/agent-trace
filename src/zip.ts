import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";

/**
 * Minimal, dependency-free zip writing and safe extraction for the agent
 * plugins (Claude Code / Cursor). The writer is deterministic: same files in,
 * byte-identical zip out (fixed timestamps, sorted names), so the sha256 the
 * registry pins is reproducible across builds.
 */
export class ZipError extends Error {
  override readonly name = "ZipError";
}

export interface ZipInput {
  /** Forward-slash relative path inside the archive. */
  readonly name: string;
  readonly data: Buffer;
  /** Unix permission bits (default 0o644). */
  readonly mode?: number;
}

export interface ZipEntry {
  readonly name: string;
  readonly data: Buffer;
  readonly mode: number;
}

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const EOCD = 0x06054b50;
/** 1980-01-01 00:00:00, the DOS epoch: no build time leaks into the archive. */
const DOS_TIME = 0;
const DOS_DATE = (0 << 9) | (1 << 5) | 1;
const UTF8_FLAG = 0x0800;
const S_IFREG = 0o100000;
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

/** Relative, forward-slash, no traversal, no drive letters: the only names we write or extract. */
export function safeEntryName(name: string): boolean {
  if (name === "" || name.length > 512) return false;
  if (name.startsWith("/") || name.includes("\\") || /^[A-Za-z]:/.test(name) || name.includes("\0")) return false;
  return name.split("/").every((part, i, all) => part !== ".." && part !== "." && (part !== "" || i === all.length - 1));
}

export function writeZip(inputs: readonly ZipInput[]): Buffer {
  const sorted = [...inputs].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  const seen = new Set<string>();
  for (const input of sorted) {
    if (!safeEntryName(input.name) || input.name.endsWith("/")) throw new ZipError(`unsafe entry name ${JSON.stringify(input.name)}`);
    if (seen.has(input.name)) throw new ZipError(`duplicate entry ${input.name}`);
    seen.add(input.name);
    const deflated = deflateRawSync(input.data, { level: 9 });
    const store = deflated.length >= input.data.length;
    const body = store ? input.data : deflated;
    const method = store ? 0 : 8;
    const name = Buffer.from(input.name, "utf8");
    const crc = crc32(input.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(UTF8_FLAG, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(input.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // made by: Unix, spec 2.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(UTF8_FLAG, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(input.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(((S_IFREG | ((input.mode ?? 0o644) & 0o777)) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, body);
    centrals.push(central, name);
    offset += 30 + name.length + body.length;
  }
  if (sorted.length > 0xffff || offset > 0xffffffff) throw new ZipError("archive too large for zip32");
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD, 0);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

export interface ExtractLimits {
  /** Total uncompressed bytes (default 50 MiB). */
  readonly maxBytes?: number;
  /** Entry count (default 1000). */
  readonly maxEntries?: number;
}

/**
 * Reads every file of a zip into memory, refusing anything that could escape
 * the target directory or blow up: absolute / `..` / drive-letter names,
 * symlinks, encrypted entries, unknown compression, CRC mismatches, and
 * archives beyond the limits (zip bombs are caught on the declared size and
 * again on the inflated size). Directory entries are skipped.
 */
export function readZip(archive: Buffer, limits: ExtractLimits = {}): ZipEntry[] {
  const maxBytes = limits.maxBytes ?? 50 * 1024 * 1024;
  const maxEntries = limits.maxEntries ?? 1000;
  const minEocd = Math.max(0, archive.length - 0xffff - 22);
  let eocd = -1;
  for (let i = archive.length - 22; i >= minEocd; i--) {
    if (archive.readUInt32LE(i) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) throw new ZipError("not a zip archive");
  const count = archive.readUInt16LE(eocd + 10);
  if (count > maxEntries) throw new ZipError(`too many entries (${count} > ${maxEntries})`);
  let offset = archive.readUInt32LE(eocd + 16);
  let total = 0;
  const out: ZipEntry[] = [];
  const seen = new Set<string>();
  for (let n = 0; n < count; n++) {
    if (offset + 46 > archive.length || archive.readUInt32LE(offset) !== CENTRAL) throw new ZipError("corrupt zip central directory");
    const flags = archive.readUInt16LE(offset + 8);
    const method = archive.readUInt16LE(offset + 10);
    const crc = archive.readUInt32LE(offset + 16);
    const compressed = archive.readUInt32LE(offset + 20);
    const size = archive.readUInt32LE(offset + 24);
    const nameLength = archive.readUInt16LE(offset + 28);
    const extraLength = archive.readUInt16LE(offset + 30);
    const commentLength = archive.readUInt16LE(offset + 32);
    const madeBy = archive.readUInt16LE(offset + 4) >> 8;
    const external = archive.readUInt32LE(offset + 38);
    const local = archive.readUInt32LE(offset + 42);
    const name = archive.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    offset += 46 + nameLength + extraLength + commentLength;

    if (!safeEntryName(name)) throw new ZipError(`unsafe entry name ${JSON.stringify(name)}`);
    if (name.endsWith("/")) continue;
    const unixMode = madeBy === 3 ? external >>> 16 : 0;
    if ((unixMode & S_IFMT) === S_IFLNK) throw new ZipError(`symlink entries are not allowed: ${name}`);
    if (flags & 0x1) throw new ZipError(`encrypted entry: ${name}`);
    if (seen.has(name)) throw new ZipError(`duplicate entry ${name}`);
    seen.add(name);
    total += size;
    if (total > maxBytes) throw new ZipError(`archive expands beyond ${maxBytes} bytes`);

    if (local + 30 > archive.length || archive.readUInt32LE(local) !== LOCAL) throw new ZipError("corrupt zip local header");
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    const body = archive.subarray(start, start + compressed);
    if (body.length !== compressed) throw new ZipError(`truncated entry ${name}`);
    let data: Buffer;
    if (method === 0) data = Buffer.from(body);
    else if (method === 8) {
      try {
        data = inflateRawSync(body, { maxOutputLength: Math.max(1, size) });
      } catch (err) {
        throw new ZipError(`${name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else throw new ZipError(`${name}: unsupported compression method ${method}`);
    if (data.length !== size) throw new ZipError(`${name}: size mismatch`);
    if (crc32(data) !== crc) throw new ZipError(`${name}: CRC mismatch`);
    out.push({ name, data, mode: unixMode & 0o777 || 0o644 });
  }
  return out;
}
