import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * What `agent-trace setup` remembers about each agent's status line in
 * `<traceHome>/statusline.json`, read by the status line script and by setup.
 */
export const OUR_STATUSLINE = /agent-trace[\\/]+bin[\\/]+statusline\.mjs/i;

export interface SavedStatusLine {
  /** The user's own `statusLine` value, restored by `setup --remove`. */
  previous?: unknown;
  /** Copilot: setup turned `footer.showCustom` on and turns it off again on removal. */
  showCustom?: boolean;
}

export type StatusLineState = Partial<Record<"claude" | "copilot", SavedStatusLine>>;

export function statusLineStateFile(traceHome: string): string {
  return join(traceHome, "statusline.json");
}

export function readStatusLineState(traceHome: string): StatusLineState {
  try {
    const value: unknown = JSON.parse(readFileSync(statusLineStateFile(traceHome), "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? (value as StatusLineState) : {};
  } catch {
    return {};
  }
}

/** The command of a saved `statusLine`, unless it is missing or (by mistake) ours, which would loop. */
export function previousCommand(saved: SavedStatusLine | undefined): string | undefined {
  const prev = saved?.previous;
  if (!prev || typeof prev !== "object") return undefined;
  const command = (prev as Record<string, unknown>)["command"];
  return typeof command === "string" && command.trim() && !OUR_STATUSLINE.test(command) ? command : undefined;
}

