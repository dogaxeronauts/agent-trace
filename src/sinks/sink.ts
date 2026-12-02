import type { Batch } from "../format/atf.js";

/**
 * A sink durably stores one batch or throws. `write` resolving means the batch
 * is acknowledged: the caller then commits its ship state. Sinks must be
 * idempotent — a batch may be re-sent after a crash between write and commit.
 */
export interface Sink {
  readonly name: string;
  write(batch: Batch): Promise<void>;
  close(): Promise<void>;
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
