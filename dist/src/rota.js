#!/usr/bin/env node
/**
 * `rota`: the short RotaEngine command.
 *
 *   rota setup      connect every coding agent on this machine (same as `agent-trace setup`)
 *   rota doctor     check the trace target and every agent
 *   rota trace …    exactly `agent-trace …` (login, connect, run, ui, keys, …)
 */
const USAGE = `usage: rota <setup | doctor | trace> [options]

  rota setup [agent…] [--only a,b] [--skip a,b] [--remove] [--yes]
                     asks where traces go (server URL, enroll token or key pair;
                     Enter = local), then connects every agent found (or the named ones)
  rota doctor        check the trace target and every agent
  rota trace login --url <server> --public-key pk-at-…
                     save the RotaEngine key (secret: hidden prompt or AGENT_TRACE_SECRET_KEY)
  rota trace logout  remove the saved key
  rota trace connect [--stream | --stop] [--no-code] [--config <file>]
                     connect the agent in this directory (settings from rotaengine.env)
  rota trace help    every agent-trace command

rotaengine.env is read from --config, ./rotaengine.env or ~/.rotaengine/rotaengine.env.
`;
const command = process.argv[2];
if (command === "trace") {
    process.argv.splice(2, 1);
    await import("./cli.js");
}
else if (command === "setup" || command === "doctor") {
    const { runSetupCommand } = await import("./setupcli.js");
    process.exitCode = await runSetupCommand(command, process.argv.slice(3));
}
else {
    const asked = command === undefined || ["help", "--help", "-h"].includes(command);
    (asked ? process.stdout : process.stderr).write(USAGE);
    process.exitCode = asked ? 0 : 2;
}
export {};
