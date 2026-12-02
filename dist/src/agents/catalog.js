/**
 * The one place that says which hook events each agent gets and in which file
 * format. `agent-trace setup` writes these into the agents' config files and
 * `scripts/build-plugin.mjs` renders the same specs into the plugin bundles, so
 * an event list never drifts between the two install paths.
 *
 * Pure data and pure functions: no file system, no process.
 */
export const PLUGIN_NAME = "agent-trace";
export const MARKETPLACE = "rotaengine";
/** The public GitHub repo that is the Claude / Codex marketplace and the Gemini extension. */
export const MARKETPLACE_REPO = "dogaxeronauts/agent-trace";
export const OPENCODE_PACKAGE = "@rotaengine/opencode-trace";
export const CLINE_PACKAGE = "@rotaengine/cline-trace";
export const AGENTS = ["claude", "cursor", "codex", "gemini", "copilot", "devin", "opencode", "cline", "sdk"];
export function isAgentName(v) {
    return AGENTS.includes(v);
}
const quick = (event) => ({ event, timeoutSec: 10 });
/** Events that may ship a whole turn get the long timeout. */
const closing = (event) => ({ event, timeoutSec: 60 });
export const CODEX_EVENTS = [
    quick("SessionStart"),
    closing("UserPromptSubmit"),
    quick("PreModelRequest"),
    quick("PostModelRequest"),
    quick("PreToolUse"),
    quick("PostToolUse"),
    quick("PreCompact"),
    quick("SubagentStop"),
    closing("Stop"),
    closing("SessionEnd"),
];
export const DEVIN_EVENTS = [
    quick("SessionStart"),
    closing("UserPromptSubmit"),
    quick("PreToolUse"),
    quick("PostToolUse"),
    quick("PreCompact"),
    closing("Stop"),
    closing("SessionEnd"),
];
export const COPILOT_EVENTS = [
    quick("sessionStart"),
    closing("userPromptSubmitted"),
    quick("preToolUse"),
    quick("postToolUse"),
    quick("postToolUseFailure"),
    quick("errorOccurred"),
    closing("agentStop"),
    closing("sessionEnd"),
];
export const GEMINI_EVENTS = [
    quick("SessionStart"),
    closing("BeforeAgent"),
    quick("BeforeModel"),
    quick("AfterModel"),
    quick("BeforeTool"),
    quick("AfterTool"),
    quick("PreCompress"),
    closing("AfterAgent"),
    closing("SessionEnd"),
];
/** Claude-style hook map (Codex, Devin): `{Event: [{hooks: [{type, command, timeout}]}]}`, timeouts in seconds. */
export function claudeStyleHooks(events, command) {
    return { hooks: Object.fromEntries(events.map((e) => [e.event, [{ hooks: [{ type: "command", command, timeout: e.timeoutSec }] }]])) };
}
/**
 * Copilot hook file: `{version: 1, hooks: {event: [{type, bash, powershell, timeoutSec}]}}`.
 * Copilot payloads carry no event name, so each command names its event.
 */
export function copilotHooks(events, commandFor) {
    return {
        version: 1,
        hooks: Object.fromEntries(events.map((e) => {
            const command = commandFor(e.event);
            return [e.event, [{ type: "command", bash: command, powershell: command, timeoutSec: e.timeoutSec }]];
        })),
    };
}
/** Gemini extension hooks: named entries, timeouts in milliseconds. */
export function geminiHooks(events, command) {
    return { hooks: Object.fromEntries(events.map((e) => [e.event, [{ hooks: [{ type: "command", name: PLUGIN_NAME, command, timeout: e.timeoutSec * 1000 }] }]])) };
}
/** `node "<script>" <agent> [event]`, with forward slashes so the same text works in sh, cmd and PowerShell. */
export function hookCommand(script, agent, event) {
    return `node "${script.replace(/\\/g, "/")}" ${agent}${event ? ` ${event}` : ""}`;
}
