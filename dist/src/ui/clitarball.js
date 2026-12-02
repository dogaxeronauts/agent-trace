import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { quoteWinArg } from "../connect.js";
export class CliPackError extends Error {
    name = "CliPackError";
}
export function cliTarball(o) {
    const pack = o.pack ?? npmPack;
    let pending;
    return {
        get() {
            pending ??= (async () => {
                mkdirSync(o.outDir, { recursive: true });
                const file = await pack(o.packageRoot, o.outDir);
                const bytes = readFileSync(file);
                return { name: basename(file), bytes, etag: `"${createHash("sha256").update(bytes).digest("hex")}"` };
            })().catch((err) => {
                pending = undefined; // a later request may retry
                throw err;
            });
            return pending;
        },
    };
}
/** `npm pack --json --ignore-scripts --pack-destination <dest>`, output captured (not echoed into the server log). */
export const npmPack = (packageRoot, dest) => new Promise((resolve, reject) => {
    const args = ["pack", "--json", "--ignore-scripts", "--pack-destination", dest];
    const opts = { cwd: packageRoot, stdio: ["ignore", "pipe", "pipe"] };
    const child = process.platform === "win32"
        ? spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${["npm", ...args].map(quoteWinArg).join(" ")}"`], { ...opts, windowsVerbatimArguments: true })
        : spawn("npm", args, opts);
    const out = [];
    child.stdout.on("data", (b) => out.push(b));
    child.stderr.resume();
    child.once("error", (err) => reject(new CliPackError(`npm pack failed to start: ${err.message}`)));
    child.once("exit", (code) => {
        if (code !== 0)
            return reject(new CliPackError(`npm pack exited with ${code}`));
        try {
            const parsed = JSON.parse(Buffer.concat(out).toString("utf8"));
            const name = parsed[0]?.filename;
            if (typeof name !== "string")
                throw new Error("no filename");
            // npm names scoped packages `scope-name-ver.tgz`; keep only the basename.
            resolve(join(dest, basename(name.replace(/^@/, "").replace(/\//g, "-"))));
        }
        catch {
            reject(new CliPackError("npm pack printed unexpected output"));
        }
    });
});
