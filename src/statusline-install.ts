import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { readJsonObject, writeJsonWithBackup } from "./hookconfig.js";
import type { Check, SetupContext } from "./setup.js";
import { OUR_STATUSLINE, readStatusLineState, statusLineStateFile, type SavedStatusLine, type StatusLineState } from "./statuslinestate.js";

/**
 * Registers the "● Rota Trace aktif" badge as the status line of Claude Code
 * (`~/.claude/settings.json`) or Copilot CLI (`~/.copilot/settings.json`).
 *
 * `statusLine` is a single command, so a status line the user already had is
 * kept in `<traceHome>/statusline.json` and run by our script, with the badge
 * appended; `remove` puts it back. Every settings write keeps a backup, and a
 * reinstall that changes nothing writes nothing.
 */
export interface StatusLineSpec {
  agent: "claude" | "copilot";
  settingsPath: string;
}

type JsonObject = Record<string, unknown>;

const isObject = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);

export function stableStatusLinePath(ctx: SetupContext): string {
  return join(ctx.traceHome, "bin", "statusline.mjs").replace(/\\/g, "/");
}

export function isOurStatusLine(value: unknown): boolean {
  return isObject(value) && typeof value["command"] === "string" && OUR_STATUSLINE.test(value["command"]);
}

export class StatusLineInstaller {
  constructor(
    private readonly ctx: SetupContext,
    private readonly spec: StatusLineSpec,
  ) {}

  get label(): string {
    return `${this.spec.agent} status`;
  }

  get command(): string {
    return `node "${stableStatusLinePath(this.ctx)}" ${this.spec.agent}`;
  }

  install(): Check {
    const from = this.ctx.bundle.statuslineScript;
    if (!existsSync(from)) return { level: "fail", label: this.label, detail: `the bundled status line ${from} is missing`, fix: "reinstall @rotaengine/agent-trace" };
    const config = readJsonObject(this.spec.settingsPath);
    this.copyScript(from);

    const current = config["statusLine"];
    const ours = isOurStatusLine(current);
    const next: JsonObject = { ...config };
    const line: JsonObject = ours && isObject(current) ? { ...current, command: this.command } : { type: "command", command: this.command, padding: 0 };
    if (!ours && isObject(current) && typeof current["refreshInterval"] === "number") line["refreshInterval"] = current["refreshInterval"];
    next["statusLine"] = line;

    const saved: SavedStatusLine = { ...(this.state()[this.spec.agent] ?? {}) };
    if (!ours) {
      if (current === undefined) delete saved.previous;
      else saved.previous = current;
    }
    if (this.spec.agent === "copilot") {
      const footer = isObject(config["footer"]) ? config["footer"] : {};
      if (footer["showCustom"] !== true) {
        next["footer"] = { ...footer, showCustom: true };
        saved.showCustom = true;
      }
    }

    if (JSON.stringify(next) === JSON.stringify(config)) return { level: "ok", label: this.label, detail: `already installed in ${this.spec.settingsPath}` };
    // The user's own status line is saved before settings change, so it can always be restored.
    this.saveState(saved);
    const backup = writeJsonWithBackup(this.spec.settingsPath, next);
    const wrapped = saved.previous !== undefined ? "; your own status line is kept and shown before it" : "";
    return { level: "ok", label: this.label, detail: `badge → ${this.spec.settingsPath}${wrapped}${backup ? ` (backup: ${backup})` : ""}` };
  }

  remove(): Check {
    const config = readJsonObject(this.spec.settingsPath);
    const saved = this.state()[this.spec.agent];
    if (!isOurStatusLine(config["statusLine"])) {
      this.saveState(undefined);
      return { level: "skip", label: this.label, detail: `no agent-trace status line in ${this.spec.settingsPath}` };
    }
    const next: JsonObject = { ...config };
    if (saved?.previous !== undefined) next["statusLine"] = saved.previous;
    else delete next["statusLine"];
    if (saved?.showCustom && isObject(next["footer"])) {
      const footer: JsonObject = { ...next["footer"] };
      delete footer["showCustom"];
      if (Object.keys(footer).length > 0) next["footer"] = footer;
      else delete next["footer"];
    }
    const backup = writeJsonWithBackup(this.spec.settingsPath, next);
    this.saveState(undefined);
    const restored = saved?.previous !== undefined ? "your own status line restored" : "status line removed";
    return { level: "ok", label: this.label, detail: `${restored} in ${this.spec.settingsPath}${backup ? ` (backup: ${backup})` : ""}` };
  }

  status(): Check {
    let config: JsonObject;
    try {
      config = readJsonObject(this.spec.settingsPath);
    } catch (err) {
      return { level: "warn", label: this.label, detail: err instanceof Error ? err.message : String(err) };
    }
    if (!isOurStatusLine(config["statusLine"])) {
      return { level: "warn", label: this.label, detail: `no Rota Trace badge in ${this.spec.settingsPath}`, fix: `agent-trace setup ${this.spec.agent}` };
    }
    if (!existsSync(stableStatusLinePath(this.ctx))) {
      return { level: "fail", label: this.label, detail: `${stableStatusLinePath(this.ctx)} is missing`, fix: `agent-trace setup ${this.spec.agent}` };
    }
    if (this.spec.agent === "copilot") {
      const footer = config["footer"];
      if (!isObject(footer) || footer["showCustom"] !== true) {
        return { level: "warn", label: this.label, detail: "footer.showCustom is off, so Copilot hides the badge", fix: "agent-trace setup copilot" };
      }
    }
    const wrapped = this.state()[this.spec.agent]?.previous !== undefined ? " (with your own status line)" : "";
    return { level: "ok", label: this.label, detail: `badge in ${this.spec.settingsPath}${wrapped}` };
  }

  private state(): StatusLineState {
    return readStatusLineState(this.ctx.traceHome);
  }

  /** Replaces (or, with undefined, drops) this agent's entry; written atomically. */
  private saveState(saved: SavedStatusLine | undefined): void {
    const all = this.state();
    if (saved && Object.keys(saved).length > 0) all[this.spec.agent] = saved;
    else delete all[this.spec.agent];
    const path = statusLineStateFile(this.ctx.traceHome);
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${randomBytes(6).toString("hex")}`;
    writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`);
    renameSync(tmp, path);
  }

  /** Write, then rename: an agent never runs half a file. */
  private copyScript(from: string): void {
    const to = stableStatusLinePath(this.ctx);
    mkdirSync(dirname(to), { recursive: true });
    const tmp = `${to}.tmp-${randomBytes(6).toString("hex")}`;
    copyFileSync(from, tmp);
    renameSync(tmp, to);
  }
}
