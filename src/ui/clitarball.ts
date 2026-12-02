import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

import { quoteWinArg } from "../connect.js";

/**
 * `GET /cli.tgz`: the CLI package itself, so a customer bootstraps with
 * `npm i -g {URL}/cli.tgz` before any registry is configured. The package has
 * no runtime dependencies, so that install never touches a registry.
 *
 * The tarball is `npm pack` of the installed package (only its `files`: no
 * `.env`, key store or home data). `--ignore-scripts` because an installed
 * package is already built and has no compiler. Packed once per process;
 * concurrent first requests share the same pack.
 */

export interface CliPackage {
  name: string;
  bytes: Buffer;
  /** Strong ETag: quoted sha256 of the bytes. */
  etag: string;
}

/** Packs `packageRoot` into `dest` and returns the tarball's path. */
export type Packer = (packageRoot: string, dest: string) => Promise<string>;

export interface CliTarball {
  get(): Promise<CliPackage>;
}

export class CliPackError extends Error {
  override readonly name = "CliPackError";
}

export function cliTarball(o: { packageRoot: string; outDir: string; pack?: Packer }): CliTarball {
  const pack = o.pack ?? npmPack;
  let pending: Promise<CliPackage> | undefined;
  return {
    get(): Promise<CliPackage> {
      pending ??= (async () => {
        mkdirSync(o.outDir, { recursive: true });
        const file = await pack(o.packageRoot, o.outDir);
        const bytes = readFileSync(file);
        return { name: basename(file), bytes, etag: `"${createHash("sha256").update(bytes).digest("hex")}"` };
      })().catch((err: unknown) => {
        pending = undefined; // a later request may retry
        throw err;
      });
      return pending;
    },
  };
}

/** `npm pack --json --ignore-scripts --pack-destination <dest>`, output captured (not echoed into the server log). */
export const npmPack: Packer = (packageRoot, dest) =>
  new Promise((resolve, reject) => {
    const args = ["pack", "--json", "--ignore-scripts", "--pack-destination", dest];
    const opts = { cwd: packageRoot, stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"] };
    const child =
      process.platform === "win32"
        ? spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${["npm", ...args].map(quoteWinArg).join(" ")}"`], { ...opts, windowsVerbatimArguments: true })
        : spawn("npm", args, opts);
    const out: Buffer[] = [];
    child.stdout.on("data", (b: Buffer) => out.push(b));
    child.stderr.resume();
    child.once("error", (err) => reject(new CliPackError(`npm pack failed to start: ${err.message}`)));
    child.once("exit", (code) => {
      if (code !== 0) return reject(new CliPackError(`npm pack exited with ${code}`));
      try {
        const parsed = JSON.parse(Buffer.concat(out).toString("utf8")) as Array<{ filename?: unknown }>;
        const name = parsed[0]?.filename;
        if (typeof name !== "string") throw new Error("no filename");
        // npm names scoped packages `scope-name-ver.tgz`; keep only the basename.
        resolve(join(dest, basename(name.replace(/^@/, "").replace(/\//g, "-"))));
      } catch {
        reject(new CliPackError("npm pack printed unexpected output"));
      }
    });
  });
