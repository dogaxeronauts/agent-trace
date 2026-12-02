/**
 * FastCDC (Xia et al., USENIX ATC 2016): content-defined chunking with a gear
 * rolling hash and normalized chunking.
 *
 * Near-identical versions of a file (before/after each Edit) share most of
 * their chunks, so storing a blob as a manifest of chunk blobs dedups them;
 * plain CAS only catches byte-identical bodies.
 *
 * The gear hash shifts left one bit per byte, so bit k depends on the last k+1
 * bytes: masks take the HIGH bits for a 32-byte window. Before `avg` a stricter
 * mask makes cuts rarer, after it a looser one makes them likelier, which
 * narrows the chunk-size spread. Boundaries depend only on content and these
 * constants, never on chunk identity: changing them changes chunking but not
 * any content hash (a manifest is keyed by the hash of the whole body).
 */
export const CHUNK_DEFAULTS = Object.freeze({ min: 1024, avg: 4096, max: 32768 });
/** Bodies below this many bytes are stored whole: manifest overhead outweighs the dedup gain. */
export const CHUNK_THRESHOLD = 16 * 1024;
/** Deterministic gear table (mulberry32, fixed seed) — must never change, or old/new chunk boundaries diverge. */
const GEAR = (() => {
    const table = new Uint32Array(256);
    let a = 0x9e3779b9 >>> 0;
    for (let i = 0; i < 256; i++) {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        table[i] = Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * 0x100000000) >>> 0;
    }
    return table;
})();
const highMask = (bits) => (bits <= 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0);
function validate(o) {
    if (!(Number.isInteger(o.min) && Number.isInteger(o.avg) && Number.isInteger(o.max) && o.min > 0 && o.min < o.avg && o.avg < o.max)) {
        throw new RangeError(`invalid chunk options: min ${o.min}, avg ${o.avg}, max ${o.max}`);
    }
}
/** Chunk boundaries (end offsets, exclusive). The last one is always `buf.length`; empty input has none. */
export function cdcCuts(buf, opts = CHUNK_DEFAULTS) {
    validate(opts);
    const { min, avg, max } = opts;
    const bits = Math.round(Math.log2(avg));
    const maskS = highMask(bits + 2);
    const maskL = highMask(bits - 2);
    const cuts = [];
    let start = 0;
    while (start < buf.length) {
        const remaining = buf.length - start;
        if (remaining <= min) {
            cuts.push(buf.length);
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
        cuts.push(cut);
        start = cut;
    }
    return cuts;
}
/**
 * Splits a UTF-8 string into chunk strings. Cuts are moved back to a UTF-8
 * character boundary so every chunk is valid text (blobs are strings) and the
 * chunks concatenate to exactly the input.
 */
export function chunkText(text, opts = CHUNK_DEFAULTS) {
    const buf = Buffer.from(text, "utf8");
    const out = [];
    let start = 0;
    for (let cut of cdcCuts(buf, opts)) {
        while (cut < buf.length && cut > start && (buf[cut] & 0xc0) === 0x80)
            cut--;
        if (cut <= start)
            continue;
        out.push(buf.toString("utf8", start, cut));
        start = cut;
    }
    if (start < buf.length)
        out.push(buf.toString("utf8", start));
    return out;
}
