/**
 * Verified derivations (ATF v2 `d` records).
 *
 * Claude Code's Read tool returns the file as `cat -n` text: every line gets a
 * right-aligned number and an arrow, so the result shares no bytes with the
 * raw file that the same turn already holds (in `toolUseResult.file.content`).
 * A derivation stores such a body as "render <src> with op starting at <from>".
 *
 * Lossless by construction: a derivation is only emitted after re-rendering
 * it and comparing byte for byte with the original body, and a reader checks
 * `blobHash(rendered) === hash` again. The op set is deliberately closed.
 */

export type DeriveOp = "cat-n";
export const DERIVE_OPS: ReadonlySet<string> = new Set<DeriveOp>(["cat-n"]);

const CAT_N_HEAD = /^ *(\d+)→/;
const prefix = (n: number): string => `${String(n).padStart(6)}→`;

/** Renders `src` as `cat -n` text numbered from `from`. */
export function renderDerivation(op: DeriveOp, src: string, from: number): string {
  if (op !== "cat-n") throw new Error(`unknown derivation op: ${String(op)}`);
  const lines = src.split("\n");
  let out = "";
  for (let i = 0; i < lines.length; i++) out += (i === 0 ? "" : "\n") + prefix(from + i) + lines[i];
  return out;
}

/**
 * If `body` is exactly the `cat -n` rendering of some text, returns that text
 * and the first line number; otherwise undefined. The result is verified by
 * re-rendering, so a match is never approximate.
 */
export function parseCatN(body: string): { src: string; from: number } | undefined {
  const head = CAT_N_HEAD.exec(body);
  if (!head) return undefined;
  const from = Number(head[1]);
  if (!Number.isSafeInteger(from)) return undefined;
  const lines = body.split("\n");
  const raw = new Array<string>(lines.length);
  for (let i = 0; i < lines.length; i++) {
    const p = prefix(from + i);
    const line = lines[i]!;
    if (!line.startsWith(p)) return undefined;
    raw[i] = line.slice(p.length);
  }
  const src = raw.join("\n");
  return renderDerivation("cat-n", src, from) === body ? { src, from } : undefined;
}
