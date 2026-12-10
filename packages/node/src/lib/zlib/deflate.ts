// DEFLATE encoding (RFC 1951): LZ77 over a 32 KiB window with hash chains (greedy below level 4, lazy matching from
// it, as zlib's levels), each block written stored, with the fixed codes or with its own, whichever is shortest.
// Its output is valid DEFLATE that any inflater reads; it is not byte for byte zlib's.
import { DBASE, DEXT, LBASE, LEXT, ORDER } from "./inflate.ts";

const LEVELS: [number, number, number, number, boolean][] = [
  // good, lazy (or the longest match whose positions are all hashed), nice, chain, lazy matching
  [0, 0, 0, 0, false], [4, 4, 8, 4, false], [4, 5, 16, 8, false], [4, 6, 32, 32, false],
  [4, 4, 16, 16, true], [8, 16, 32, 32, true], [8, 16, 128, 128, true], [8, 32, 128, 256, true], [32, 128, 258, 1024, true], [32, 258, 258, 4096, true],
];
const W = 32768, WMASK = W - 1, HBITS = 15, HSIZE = 1 << HBITS, CAP = 4 * W, MAX_SYMS = 16384;
export const Z_NO_FLUSH = 0, Z_PARTIAL_FLUSH = 1, Z_SYNC_FLUSH = 2, Z_FULL_FLUSH = 3, Z_FINISH = 4, Z_BLOCK = 5;
export const Z_FILTERED = 1, Z_HUFFMAN_ONLY = 2, Z_RLE = 3, Z_FIXED = 4;

// Length code (257..285) and distance code of each length and distance.
const LCODE = new Uint8Array(259), DCODE_LO = new Uint8Array(512), DCODE_HI = new Uint8Array(256);
for (let c = 0; c < 29; c++) for (let l = LBASE[c]!; l < LBASE[c]! + (1 << LEXT[c]!) && l <= 258; l++) LCODE[l] = c;
LCODE[258] = 28;
for (let c = 0; c < 30; c++) {
  for (let d = DBASE[c]!; d < DBASE[c]! + (1 << DEXT[c]!); d++) {
    if (d <= 512) DCODE_LO[d - 1] = c; else DCODE_HI[(d - 1) >> 7] = c;
  }
}
const dcode = (d: number) => (d <= 512 ? DCODE_LO[d - 1]! : DCODE_HI[(d - 1) >> 7]!);

/** Code lengths for the frequencies, none longer than `max` (frequencies are halved until they fit). */
export function lengthsFor(freq: Uint32Array, max: number): Uint8Array {
  const n = freq.length, out = new Uint8Array(n);
  let f = Array.from(freq);
  for (;;) {
    const leaves = [];
    for (let i = 0; i < n; i++) if (f[i]! > 0) leaves.push(i);
    if (leaves.length === 0) return out;
    if (leaves.length === 1) { out[leaves[0]!] = 1; return out; }
    leaves.sort((a, b) => f[a]! - f[b]! || a - b);
    // Two queues: the leaves in order of weight, and the nodes made, which come out in order of weight too.
    const weight: number[] = leaves.map((s) => f[s]!), parent: number[] = new Array(2 * leaves.length).fill(-1);
    let li = 0, ni = leaves.length;
    const take = () => (li < leaves.length && (ni >= weight.length || weight[li]! <= weight[ni]!) ? li++ : ni++);
    while (weight.length < 2 * leaves.length - 1) {
      const a = take(), b = take();
      parent[a] = parent[b] = weight.length;
      weight.push(weight[a]! + weight[b]!);
    }
    const depth = new Array<number>(weight.length).fill(0);
    let longest = 0;
    for (let i = weight.length - 2; i >= 0; i--) { depth[i] = depth[parent[i]!]! + 1; if (i < leaves.length && depth[i]! > longest) longest = depth[i]!; }
    if (longest <= max) { for (let i = 0; i < leaves.length; i++) out[leaves[i]!] = depth[i]!; return out; }
    f = f.map((x) => (x > 0 ? Math.max(1, x >> 1) : 0));
  }
}
/** The canonical codes for the lengths, bit-reversed for writing least significant bit first. */
export function codesFor(lengths: Uint8Array): Uint16Array {
  const count = new Uint16Array(16), next = new Uint16Array(16), codes = new Uint16Array(lengths.length);
  for (const l of lengths) count[l]!++;
  count[0] = 0;
  for (let len = 1, code = 0; len <= 15; len++) { code = (code + count[len - 1]!) << 1; next[len] = code; }
  for (let s = 0; s < lengths.length; s++) {
    const len = lengths[s]!;
    if (!len) continue;
    let c = next[len]!++, rev = 0;
    for (let i = 0; i < len; i++) { rev = (rev << 1) | (c & 1); c >>= 1; }
    codes[s] = rev;
  }
  return codes;
}
let FIXED: { ll: Uint8Array; dl: Uint8Array; lc: Uint16Array; dc: Uint16Array } | null = null;
function fixedCodes(): NonNullable<typeof FIXED> {
  if (FIXED) return FIXED;
  const ll = new Uint8Array(288);
  ll.fill(8, 0, 144); ll.fill(9, 144, 256); ll.fill(7, 256, 280); ll.fill(8, 280, 288);
  const dl = new Uint8Array(30).fill(5);
  FIXED = { ll, dl, lc: codesFor(ll), dc: codesFor(dl) };
  return FIXED;
}

class BitOutput {
  buf = new Uint8Array(1 << 16);
  len = 0;
  acc = 0;
  n = 0;
  room(k: number): void {
    if (this.len + k <= this.buf.length) return;
    const b = new Uint8Array(Math.max(this.buf.length * 2, this.len + k));
    b.set(this.buf.subarray(0, this.len));
    this.buf = b;
  }
  put(v: number, bits: number): void {
    this.acc |= v << this.n;
    this.n += bits;
    while (this.n >= 8) {
      if (this.len === this.buf.length) this.room(1);
      this.buf[this.len++] = this.acc & 255;
      this.acc >>>= 8;
      this.n -= 8;
    }
  }
  align(): void { if (this.n > 0) this.put(0, 8 - this.n); }
  bytes(b: Uint8Array): void { this.room(b.length); this.buf.set(b, this.len); this.len += b.length; }
  take(): Uint8Array { const out = this.buf.slice(0, this.len); this.len = 0; return out; }
}

export class Deflater {
  level: number;
  strategy: number;
  readonly maxDist: number;
  readonly win = new Uint8Array(CAP);
  wlen = 0;
  pos = 0;
  blockStart = 0;
  readonly head = new Int32Array(HSIZE).fill(-1);
  readonly prev = new Int32Array(W).fill(-1);
  readonly lit = new Uint16Array(MAX_SYMS);
  readonly dist = new Uint16Array(MAX_SYMS);
  nsym = 0;
  readonly bits = new BitOutput();
  ended = false;
  constructor(level = 6, windowBits = 15, strategy = 0) {
    this.level = level < 0 ? 6 : Math.min(9, level);
    this.strategy = strategy;
    this.maxDist = (1 << windowBits) - 262;
  }
  /** Primes the window with a preset dictionary. */
  setDictionary(dict: Uint8Array): void {
    const d = dict.subarray(Math.max(0, dict.length - W));
    this.win.set(d);
    this.wlen = this.pos = this.blockStart = d.length;
    for (let i = 0; i + 2 < d.length; i++) this.#insert(i);
  }
  params(level: number, strategy: number): Uint8Array {
    const out = this.push(new Uint8Array(0), Z_BLOCK);
    this.level = level < 0 ? 6 : Math.min(9, level);
    this.strategy = strategy;
    return out;
  }
  #hash(p: number): number { const w = this.win; return ((w[p]! << 10) ^ (w[p + 1]! << 5) ^ w[p + 2]!) & (HSIZE - 1); }
  #insert(p: number): void { const h = this.#hash(p); this.prev[p & WMASK] = this.head[h]!; this.head[h] = p; }
  /** Takes in `data` and gives what is ready; a flush other than Z_NO_FLUSH writes everything given so far. */
  push(data: Uint8Array, flush: number): Uint8Array {
    if (this.ended) return new Uint8Array(0);
    for (let off = 0; off < data.length;) {
      if (this.wlen === CAP) this.#slide();
      const n = Math.min(data.length - off, CAP - this.wlen);
      this.win.set(data.subarray(off, off + n), this.wlen);
      this.wlen += n;
      off += n;
      // Keep 258 bytes in hand, so matches are not cut short where this piece of input happens to end.
      if (this.wlen - this.pos > 2 * W) this.#compress(this.wlen - 258);
    }
    if (flush !== Z_NO_FLUSH) {
      this.#compress(this.wlen);
      this.#block(flush === Z_FINISH);
      if (flush === Z_FINISH) { this.bits.align(); this.ended = true; }
      else if (flush !== Z_BLOCK) { this.bits.put(0, 3); this.bits.align(); this.bits.bytes(Uint8Array.of(0, 0, 0xff, 0xff)); }
    }
    return this.bits.take();
  }
  #slide(): void {
    if (this.blockStart < this.pos) this.#block(false);
    const shift = Math.floor((this.pos - W) / W) * W;
    if (shift <= 0) return;
    this.win.copyWithin(0, shift, this.wlen);
    this.wlen -= shift; this.pos -= shift; this.blockStart -= shift;
    for (let i = 0; i < HSIZE; i++) { const v = this.head[i]! - shift; this.head[i] = v < 0 ? -1 : v; }
    for (let i = 0; i < W; i++) { const v = this.prev[i]! - shift; this.prev[i] = v < 0 ? -1 : v; }
  }
  #sym(lit: number, d: number): void {
    this.lit[this.nsym] = lit;
    this.dist[this.nsym++] = d;
  }
  #match(p: number, prevLen: number): [number, number] {
    const [good, , nice, chainMax] = LEVELS[this.level]!;
    const w = this.win, maxLen = Math.min(258, this.wlen - p);
    if (maxLen < 3 || this.strategy === Z_HUFFMAN_ONLY) return [0, 0];
    let best = Math.max(prevLen, 2), bestD = 0;
    let chain = prevLen >= good ? chainMax >> 2 : chainMax;
    const limit = p - this.maxDist;
    // (p itself may already be at the head of its chain.)
    let first = this.head[this.#hash(p)]!;
    if (first === p) first = this.prev[p & WMASK]!;
    for (let c = first; c >= 0 && c > limit && c < p && chain-- > 0; c = this.prev[c & WMASK]!) {
      if (this.strategy === Z_RLE && p - c !== 1) continue;
      if (w[c + best] !== w[p + best] || w[c] !== w[p] || w[c + 1] !== w[p + 1]) continue;
      let l = 2;
      while (l < maxLen && w[c + l] === w[p + l]) l++;
      if (l > best) { best = l; bestD = p - c; if (l >= nice || l >= maxLen) break; }
    }
    return bestD ? [best, bestD] : [0, 0];
  }
  #compress(end: number): void {
    if (this.level === 0) { this.pos = Math.max(this.pos, end); if (this.pos - this.blockStart >= 65535 * 4) this.#block(false); return; }
    const [, lazyLim, , , lazy] = LEVELS[this.level]!;
    const room = this.wlen - 2;
    let p = this.pos;
    let prevLen = 0, prevDist = 0, waiting = false;
    while (p < end) {
      if (this.nsym >= MAX_SYMS - 2) {
        if (waiting) { this.#sym(this.win[p - 1]!, 0); waiting = false; prevLen = 0; }
        this.pos = p;
        this.#block(false);
      }
      if (p < room) this.#insert(p);
      if (!lazy) {
        const [len, d] = this.#match(p, 0);
        if (len >= 3) {
          this.#sym(len, d);
          if (len <= lazyLim) for (let i = 1; i < len; i++) if (p + i < room) this.#insert(p + i);
          p += len;
        } else { this.#sym(this.win[p]!, 0); p++; }
        continue;
      }
      const [len, d] = prevLen < lazyLim ? this.#match(p, prevLen) : [0, 0];
      if (prevLen >= 3 && len <= prevLen) {
        this.#sym(prevLen, prevDist);
        const stop = p - 1 + prevLen;
        for (let i = p + 1; i < stop; i++) if (i < room) this.#insert(i);
        p = stop;
        waiting = false;
        prevLen = 0;
      } else {
        if (waiting) this.#sym(this.win[p - 1]!, 0);
        waiting = true;
        prevLen = len;
        prevDist = d;
        p++;
      }
    }
    if (waiting) {
      if (prevLen >= 3) {
        this.#sym(prevLen, prevDist);
        const stop = p - 1 + prevLen;
        for (let i = p; i < stop; i++) if (i < room) this.#insert(i);
        p = stop;
      } else this.#sym(this.win[p - 1]!, 0);
    }
    this.pos = p;
  }
  /** Writes the symbols gathered (or, at level 0, the bytes) as one or more blocks. */
  #block(last: boolean): void {
    const B = this.bits;
    if (this.level === 0) {
      let start = this.blockStart;
      do {
        const n = Math.min(65535, this.pos - start);
        const fin = last && start + n >= this.pos;
        B.put(fin ? 1 : 0, 1); B.put(0, 2); B.align();
        B.bytes(Uint8Array.of(n & 255, n >> 8, ~n & 255, (~n >> 8) & 255));
        B.bytes(this.win.subarray(start, start + n));
        start += n;
      } while (start < this.pos);
      this.blockStart = this.pos;
      return;
    }
    const lf = new Uint32Array(286), df = new Uint32Array(30);
    let extra = 0;
    for (let i = 0; i < this.nsym; i++) {
      const d = this.dist[i]!, l = this.lit[i]!;
      if (d === 0) lf[l]!++;
      else { const lc = LCODE[l]!, dc = dcode(d); lf[257 + lc]!++; df[dc]!++; extra += LEXT[lc]! + DEXT[dc]!; }
    }
    lf[256] = 1;
    const ll = lengthsFor(lf, 15), dl = lengthsFor(df, 15);
    if (!dl.some((x) => x)) dl[0] = 1;
    let nl = 286, nd = 30;
    while (nl > 257 && ll[nl - 1] === 0) nl--;
    while (nd > 1 && dl[nd - 1] === 0) nd--;
    // The code lengths, run-length coded.
    const all = new Uint8Array(nl + nd);
    all.set(ll.subarray(0, nl)); all.set(dl.subarray(0, nd), nl);
    const rl: number[] = [];
    for (let i = 0; i < all.length;) {
      const v = all[i]!;
      let run = 1;
      while (i + run < all.length && all[i + run] === v) run++;
      if (v === 0 && run >= 3) { const r = Math.min(run, 138); rl.push(r >= 11 ? 18 : 17, r >= 11 ? r - 11 : r - 3); i += r; continue; }
      if (v !== 0 && run >= 4) { rl.push(v, -1); const r = Math.min(run - 1, 6); rl.push(16, r - 3); i += r + 1; continue; }
      rl.push(v, -1);
      i++;
    }
    const cf = new Uint32Array(19);
    for (let i = 0; i < rl.length; i += 2) cf[rl[i]!]!++;
    const cl = lengthsFor(cf, 7);
    let nc = 19;
    while (nc > 4 && cl[ORDER[nc - 1]!] === 0) nc--;
    let dyn = 14 + nc * 3 + extra;
    for (let i = 0; i < rl.length; i += 2) dyn += cl[rl[i]!]! + (rl[i] === 16 ? 2 : rl[i] === 17 ? 3 : rl[i] === 18 ? 7 : 0);
    const F = fixedCodes();
    let fix = extra;
    for (let s = 0; s < 286; s++) { dyn += lf[s]! * ll[s]!; fix += lf[s]! * F.ll[s]!; }
    for (let s = 0; s < 30; s++) { dyn += df[s]! * dl[s]!; fix += df[s]! * 5; }
    const raw = this.pos - this.blockStart;
    const stored = raw <= 65535 * 4 && this.blockStart >= 0 ? (raw + 5 * Math.ceil(raw / 65535 || 1)) * 8 + 7 : Infinity;
    if (stored < Math.min(dyn, fix) && this.strategy !== Z_FIXED) {
      let start = this.blockStart;
      do {
        const n = Math.min(65535, this.pos - start);
        const fin = last && start + n >= this.pos;
        B.put(fin ? 1 : 0, 1); B.put(0, 2); B.align();
        B.bytes(Uint8Array.of(n & 255, n >> 8, ~n & 255, (~n >> 8) & 255));
        B.bytes(this.win.subarray(start, start + n));
        start += n;
      } while (start < this.pos);
    } else {
      const useFixed = fix <= dyn || this.strategy === Z_FIXED;
      B.put(last ? 1 : 0, 1);
      B.put(useFixed ? 1 : 2, 2);
      let lc: Uint16Array, lL: Uint8Array, dc: Uint16Array, dL: Uint8Array;
      if (useFixed) { lc = F.lc; lL = F.ll; dc = F.dc; dL = F.dl; }
      else {
        lc = codesFor(ll); lL = ll; dc = codesFor(dl); dL = dl;
        B.put(nl - 257, 5); B.put(nd - 1, 5); B.put(nc - 4, 4);
        for (let i = 0; i < nc; i++) B.put(cl[ORDER[i]!]!, 3);
        const cc = codesFor(cl);
        for (let i = 0; i < rl.length; i += 2) {
          const s = rl[i]!;
          B.put(cc[s]!, cl[s]!);
          if (s === 16) B.put(rl[i + 1]!, 2); else if (s === 17) B.put(rl[i + 1]!, 3); else if (s === 18) B.put(rl[i + 1]!, 7);
        }
      }
      for (let i = 0; i < this.nsym; i++) {
        const d = this.dist[i]!, l = this.lit[i]!;
        if (d === 0) { B.put(lc[l]!, lL[l]!); continue; }
        const c = LCODE[l]!, e = dcode(d);
        B.put(lc[257 + c]!, lL[257 + c]!);
        if (LEXT[c]) B.put(l - LBASE[c]!, LEXT[c]!);
        B.put(dc[e]!, dL[e]!);
        if (DEXT[e]) B.put(d - DBASE[e]!, DEXT[e]!);
      }
      B.put(lc[256]!, lL[256]!);
    }
    this.nsym = 0;
    this.blockStart = this.pos;
  }
}
