import type { ToolCall } from "./core/model.js";

/**
 * Skill detection, ported from the Cursor Langfuse plugin (`skills.ts`): a call
 * loads skill `<name>` when it reads `skills/…/<name>/SKILL.md` or runs a file
 * under `skills/…/<name>/scripts/`. Claude Code's own `Skill` tool is handled
 * by the caller.
 */

const READ_TOOLS = new Set(["read", "readfile"]);
const SHELL_TOOLS = new Set(["shell", "bash", "powershell"]);
const PATH_FIELDS = ["path", "file_path", "filePath", "target_file", "uri"];
const COMMAND_FIELDS = ["command", "cmd"];
const MAX_SKILL_NAME_LENGTH = 64;

const SKILL_ROOT = "(?:skills-cursor|skills)";
const SKILL_DOC = new RegExp(`(?:^|[\\\\/])${SKILL_ROOT}(?:[\\\\/][A-Za-z0-9._@+-]+)*[\\\\/]([A-Za-z0-9._@+-]+)[\\\\/]SKILL\\.md\\b`, "gi");
const SKILL_SCRIPT = new RegExp(`(?:^|[\\\\/])${SKILL_ROOT}(?:[\\\\/][A-Za-z0-9._@+-]+)*[\\\\/]([A-Za-z0-9._@+-]+)[\\\\/]scripts[\\\\/]`, "gi");

function collect(text: string): string[] {
  const names: string[] = [];
  for (const pattern of [SKILL_DOC, SKILL_SCRIPT]) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      const name = match[1]?.trim() ?? "";
      if (name.length > 0 && name.length <= MAX_SKILL_NAME_LENGTH && !name.startsWith(".") && !names.includes(name)) names.push(name);
    }
  }
  return names;
}

function fieldText(input: unknown, fields: readonly string[]): string | undefined {
  if (typeof input === "string") return input;
  if (input === null || typeof input !== "object") return undefined;
  const record = input as Record<string, unknown>;
  const parts: string[] = [];
  for (const field of fields) {
    const value = record[field];
    if (typeof value === "string") parts.push(value);
    else if (Array.isArray(value)) parts.push(value.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" "));
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

export function skillsForToolCall(call: Pick<ToolCall, "name" | "input">): string[] {
  const name = call.name.toLowerCase();
  const fields = READ_TOOLS.has(name) ? PATH_FIELDS : SHELL_TOOLS.has(name) ? COMMAND_FIELDS : [];
  if (fields.length === 0) return [];
  const text = fieldText(call.input, fields);
  return text ? collect(text) : [];
}
