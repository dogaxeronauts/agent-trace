/**
 * Claude Code hands a plugin's settings to its hooks as CLAUDE_PLUGIN_OPTION_<KEY>.
 * They fill the AGENT_TRACE_* variables only where those are unset: the environment
 * wins over them, and they win over the project .env and rotaengine.env (both read
 * after the environment). An empty option is no setting.
 */
export function applyPluginOptions(env: NodeJS.ProcessEnv = process.env): void {
  const map: ReadonlyArray<readonly [string, string]> = [
    ["CLAUDE_PLUGIN_OPTION_URL", "AGENT_TRACE_URL"],
    ["CLAUDE_PLUGIN_OPTION_PUBLIC_KEY", "AGENT_TRACE_PUBLIC_KEY"],
    ["CLAUDE_PLUGIN_OPTION_SECRET_KEY", "AGENT_TRACE_SECRET_KEY"],
  ];
  for (const [option, target] of map) {
    const value = env[option]?.trim();
    if (value && !env[target]?.trim()) env[target] = value;
  }
}
