/**
 * FastCDC prototype (Xia et al., 2016): gear rolling hash with normalized chunking.
 * Bench-only; the production version will live in src/cdc.ts if the ablation passes.
 *
 * The gear hash shifts left one bit per byte, so bit k depends on the last k+1 bytes:
 * masks use the HIGH bits to get a 32-byte window. Before `avg` a stricter mask (more bits)
 * makes cuts rarer, after it a looser mask makes them likelier, which narrows the size spread.
 */
import { rng } from "./corpus.mjs";

const r = rng(0x9e3779b9);
const GEAR = new Uint32Array(256);
for (let i = 0; i < 256; i++) GEAR[i] = Math.floor(r.next() * 0x100000000) >>> 0;

const highMask = (bits) => (bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0);

/**
 * @param {Buffer} buf
 * @param {{ min?: number, avg?: number, max?: number, lineAligned?: boolean }} [opts]
 * @returns {Buffer[]}
 */
export function cdcChunks(buf, opts = {}) {
  const min = opts.min ?? 1024;
  const avg = opts.avg ?? 4096;
  const max = opts.max ?? 32768;
  const bits = Math.round(Math.log2(avg));
  const maskS = highMask(bits + 2);
  const maskL = highMask(bits - 2);
  const out = [];
  let start = 0;
  while (start < buf.length) {
    const remaining = buf.length - start;
    if (remaining <= min) {
      out.push(buf.subarray(start));
      break;
    }
    const end = start + Math.min(remaining, max);
    const normal = Math.min(start + avg, end);
    let fp = 0;
    let cut = end;
    let i = start + min;
    for (; i < normal; i++) {
      fp = ((fp << 1) + GEAR[buf[i]]) >>> 0;
      if ((fp & maskS) === 0) {
        cut = i + 1;
        break;
      }
    }
    if (cut === end) {
      for (; i < end; i++) {
        fp = ((fp << 1) + GEAR[buf[i]]) >>> 0;
        if ((fp & maskL) === 0) {
          cut = i + 1;
          break;
        }
      }
    }
    if (opts.lineAligned && cut < end) {
      // Snap forward to the next line end: edits are line-based, so line-aligned
      // boundaries survive an edit in a neighbouring chunk more often.
      const nl = buf.indexOf(0x0a, cut - 1);
      if (nl !== -1 && nl < end) cut = nl + 1;
    }
    out.push(buf.subarray(start, cut));
    start = cut;
  }
  return out;
}
