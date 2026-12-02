import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * What a remote target was found to support, learnt from its answers (never
 * probed with an extra request): a 404 on `/v2/batch`, a 415 on zstd, a gzip
 * body a v1 server could not read. Absent = not known to be unsupported.
 */
export interface TargetCapabilities {
  v2?: boolean;
  zstd?: boolean;
  gzip?: boolean;
  /** When `v2: false` was learnt (epoch ms); v2 is tried again after `V2_RECHECK_MS`. */
  checkedAt?: number;
}

/** A server upgraded to v2 is picked up within this long. */
export const V2_RECHECK_MS = 6 * 60 * 60 * 1000;

export interface CapabilityStore {
  load(): TargetCapabilities;
  save(caps: TargetCapabilities): void;
}

/** Per process: long-lived SDK transports. */
export class MemoryCapabilityStore implements CapabilityStore {
  private caps: TargetCapabilities = {};

  load(): TargetCapabilities {
    return { ...this.caps };
  }

  save(caps: TargetCapabilities): void {
    this.caps = { ...caps };
  }
}

const isRec = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

function sanitize(v: unknown): TargetCapabilities {
  if (!isRec(v)) return {};
  const out: TargetCapabilities = {};
  if (typeof v.v2 === "boolean") out.v2 = v.v2;
  if (typeof v.zstd === "boolean") out.zstd = v.zstd;
  if (typeof v.gzip === "boolean") out.gzip = v.gzip;
  if (typeof v.checkedAt === "number" && Number.isFinite(v.checkedAt)) out.checkedAt = v.checkedAt;
  return out;
}

/**
 * Shared by short-lived processes (hooks): one JSON file, entries keyed by
 * target URL. Best effort: an unreadable file means "nothing known", a failed
 * save only costs one fallback round-trip next time.
 */
export class FileCapabilityStore implements CapabilityStore {
  constructor(
    readonly path: string,
    readonly targetUrl: string,
  ) {}

  load(): TargetCapabilities {
    return sanitize(this.readAll()[this.targetUrl]);
  }

  save(caps: TargetCapabilities): void {
    try {
      const all = this.readAll();
      all[this.targetUrl] = sanitize(caps);
      mkdirSync(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 });
      renameSync(tmp, this.path);
    } catch {
      // best effort, see class doc
    }
  }

  private readAll(): Record<string, unknown> {
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.path, "utf8"));
      return isRec(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
}
