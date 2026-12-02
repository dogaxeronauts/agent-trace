/**
 * Terminal prompts shared by `agent-trace` and `rota`. Both reject with
 * NoTerminalError when stdin is not a TTY (CI, an agent's tool call, a pipe),
 * so callers can fall back to the environment instead of hanging.
 */
export class NoTerminalError extends Error {
    name = "NoTerminalError";
}
/** Reads one visible line; the answer is trimmed. */
export async function promptLine(question) {
    if (!process.stdin.isTTY)
        throw new NoTerminalError("there is no terminal to ask on");
    const { createInterface } = await import("node:readline/promises");
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
        return (await rl.question(question)).trim();
    }
    finally {
        rl.close();
    }
}
/** Reads one line without echoing it (secret keys, enroll tokens). Ctrl-C exits 130. */
export function promptHidden(question) {
    const stdin = process.stdin;
    if (!stdin.isTTY)
        return Promise.reject(new NoTerminalError("there is no terminal to ask on"));
    return new Promise((resolveLine) => {
        process.stdout.write(question);
        let value = "";
        const done = () => {
            stdin.setRawMode(false);
            stdin.pause();
            stdin.off("data", onData);
            process.stdout.write("\n");
        };
        const onData = (chunk) => {
            for (const ch of chunk.toString("utf8")) {
                if (ch === "\u0003") {
                    done();
                    process.exit(130);
                }
                else if (ch === "\r" || ch === "\n" || ch === "\u0004") {
                    done();
                    resolveLine(value);
                    return;
                }
                else if (ch === "\u007f" || ch === "\b") {
                    value = value.slice(0, -1);
                }
                else if (ch >= " ") {
                    value += ch;
                }
            }
        };
        stdin.setRawMode(true);
        stdin.resume();
        stdin.on("data", onData);
    });
}
