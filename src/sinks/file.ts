import { closeSync, constants, fstatSync, ftruncateSync, mkdirSync, openSync, readSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";

import { batchToRecords, encodeFrame, type Batch } from "../format/atf.js";
import type { Sink } from "./sink.js";

const HEADER_BYTES = 9;

/**
 * Portable `.atf` file: an append-only sequence of CRC-checked frames.
 * One file per session, so the session's blob LRU matches what the file holds.
 * A torn trailing frame left by a crashed writer is cut before appending, so a
 * single crash never hides the frames written after it.
 */
export class FileSink implements Sink {
  readonly name = "file";

  constructor(readonly path: string) {}

  static forSession(dir: string, agent: string, sessionId: string): FileSink {
    const safe = sessionId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128) || "unknown";
    return new FileSink(join(dir, `${agent}-${safe}.atf`));
  }

  async write(batch: Batch): Promise<void> {
    const records = batchToRecords(batch);
    if (records.length === 0) return;
    const frame = encodeFrame(records);
    mkdirSync(dirname(this.path), { recursive: true });
    // Read/write, not append: Windows refuses ftruncate on an append-mode descriptor,
    // and positional writes are ignored under O_APPEND on POSIX.
    const fd = openSync(this.path, constants.O_RDWR | constants.O_CREAT);
    try {
      const size = fstatSync(fd).size;
      const end = lastCompleteFrameEnd(fd, size);
      if (end !== size) ftruncateSync(fd, end);
      let written = 0;
      try {
        while (written < frame.length) written += writeSync(fd, frame, written, frame.length - written, end + written);
      } catch (err) {
        ftruncateSync(fd, end);
        throw err;
      }
    } finally {
      closeSync(fd);
    }
  }

  async close(): Promise<void> {
    // every write opens and closes its own descriptor
  }
}

/** Walks frame headers only (9 bytes each); payloads are never read. */
function lastCompleteFrameEnd(fd: number, size: number): number {
  const header = Buffer.alloc(HEADER_BYTES);
  let pos = 0;
  while (pos + HEADER_BYTES <= size) {
    if (readSync(fd, header, 0, HEADER_BYTES, pos) !== HEADER_BYTES) break;
    const next = pos + HEADER_BYTES + header.readUInt32LE(0);
    if (next > size) break;
    pos = next;
  }
  return pos;
}
