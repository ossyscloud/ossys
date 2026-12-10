// Brotli encoding (RFC 7932), written for OSSys. What it does, by quality:
//   0-1   greedy LZ77 over one hash entry a slot, the last distance tried first; one prefix code of each kind.
//   2-4   hash chains (4, 8, 16 deep), the four last distances; lazy matching and the static dictionary from 4.
//   5-9   deeper chains (16 to 256), all sixteen short distance codes, the dictionary with its transforms, and
//         literals coded by context (the best of Brotli's four context modes, the 64 contexts clustered).
//   10-11 a shortest-path parse over every match the chains find (Zopfli's idea), costed by a model of the codes
//         (11: the parse done twice, the second with the costs the first produced), the dictionary at every
//         position, and each meta-block's literals, commands and distances split into blocks of their own codes,
//         with literals and distances coded by context.
// Every meta-block is also costed against being stored, and stored when that is no larger. Streams are written as
// they come: a meta-block whenever enough is held, and what is held at a flush (then an empty metadata block, so
// that all written so far can be read) or at the end.
import { codesFor, lengthsFor } from "./deflate.ts";
import {
  BLOCK_BASE, BLOCK_BITS, CL_ORDER, COPY_BITS, DOFFSET, INS_BASE, INS_BITS, COPY_BASE, NDBITS, TRANSFORMS, dictionary, luts, transform,
} from "./brotli.ts";

export interface BrotliParams {
  quality: number;
  lgwin: number;
  /** 0 generic, 1 text (literals by UTF-8 context), 2 font (distances with one postfix bit and 12 direct codes). */
  mode: number;
  /** The input's size when known: only how much memory is set aside. */
  sizeHint: number;
  /** log2 of the meta-block size, 16 to 24, or 0 for the quality's own. */
  lgblock: number;
  disableLiteralContext: boolean;
}
export const OP_PROCESS = 0, OP_FLUSH = 1, OP_FINISH = 2;

// ---- small tables ----
const INSC = new Uint8Array(4096), COPYC = new Uint8Array(4096);
for (let c = 0; c < 24; c++) {
  for (let v = INS_BASE[c]!; v < Math.min(4096, INS_BASE[c + 1] ?? 4096); v++) INSC[v] = c;
  for (let v = COPY_BASE[c]!; v < Math.min(4096, COPY_BASE[c + 1] ?? 4096); v++) COPYC[v] = c;
}
const insCode = (n: number) => (n < 4096 ? INSC[n]! : n < 6210 ? 21 : n < 22594 ? 22 : 23);
const copyCode = (n: number) => (n < 4096 ? COPYC[n]! : 23);
const CELLS = [2, 3, 6, 4, 5, 8, 7, 9, 10];
/** The insert-and-copy symbol; `implicit` (the last distance, not written) needs ic < 8 and cc < 16. */
const cmdSymbol = (ic: number, cc: number, implicit: boolean) =>
  ((implicit ? cc >> 3 : CELLS[(ic >> 3) * 3 + (cc >> 3)]!) << 6) | ((ic & 7) << 3) | (cc & 7);
const log2floor = (x: number) => 31 - Math.clz32(x);
const alphabetBits = (size: number) => Math.max(1, Math.ceil(Math.log2(size)));
const INIT_RING = [4, 11, 15, 16];
const SHORT_DELTA = [-1, 1, -2, 2, -3, 3];
/** The distance a short code (0-15) stands for, given the last four (r[0] the last). */
function shortValue(k: number, r: Int32Array | number[], o: number): number {
  if (k < 4) return r[o + k]!;
  return (k < 10 ? r[o]! : r[o + 1]!) + SHORT_DELTA[(k - 4) % 6]!;
}
/** The short code (0-15) for distance d, or -1. */
function shortCode(d: number, r: Int32Array | number[], o: number): number {
  const r0 = r[o]!, r1 = r[o + 1]!;
  if (d === r0) return 0;
  if (d === r1) return 1;
  if (d === r[o + 2]) return 2;
  if (d === r[o + 3]) return 3;
  let k = d - r0;
  if (k >= -3 && k <= 3) return 4 + (k < 0 ? (-k - 1) * 2 : (k - 1) * 2 + 1);
  k = d - r1;
  if (k >= -3 && k <= 3 && k) return 10 + (k < 0 ? (-k - 1) * 2 : (k - 1) * 2 + 1);
  return -1;
}

// ---- writing bits ----
class Bits {
  buf = new Uint8Array(1 << 14);
  len = 0;
  acc = 0;
  n = 0;
  put(v: number, bits: number): void {
    this.acc |= v << this.n;
    this.n += bits;
    while (this.n >= 8) {
      if (this.len === this.buf.length) this.grow(1);
      this.buf[this.len++] = this.acc & 255;
      this.acc >>>= 8;
      this.n -= 8;
    }
  }
  grow(k: number): void {
    const b = new Uint8Array(Math.max(this.buf.length * 2, this.len + k));
    b.set(this.buf.subarray(0, this.len));
    this.buf = b;
  }
  align(): void { if (this.n) this.put(0, 8 - this.n); }
  bytes(b: Uint8Array): void {
    this.align();
    if (this.len + b.length > this.buf.length) this.grow(b.length);
    this.buf.set(b, this.len);
    this.len += b.length;
  }
  get bitLength(): number { return this.len * 8 + this.n; }
  mark(): [number, number, number] { return [this.len, this.acc, this.n]; }
  restore(m: [number, number, number]): void { [this.len, this.acc, this.n] = m; }
  /** The whole bytes written; a partial byte stays. */
  take(): Uint8Array {
    const out = this.buf.slice(0, this.len);
    this.len = 0;
    if (this.buf.length > 1 << 20) this.buf = new Uint8Array(1 << 14);
    return out;
  }
}

// ---- prefix codes ----
interface PCode { lens: Uint8Array; codes: Uint16Array; single: number; used: number }
function buildCode(hist: Uint32Array | number[], size: number): PCode {
  const freq = new Uint32Array(size);
  let used = 0, single = 0;
  for (let i = 0; i < size; i++) { const c = hist[i] ?? 0; freq[i] = c; if (c) { used++; single = i; } }
  if (used <= 1) return { lens: new Uint8Array(size), codes: new Uint16Array(size), single, used };
  const lens = lengthsFor(freq, 15);
  return { lens, codes: codesFor(lens), single, used };
}
/** Writes a prefix code over `size` symbols: the simple form for four symbols or fewer, else the complex one. */
function writeCode(w: Bits, pc: PCode, size: number): void {
  const abits = alphabetBits(size);
  if (pc.used <= 4) {
    const syms: number[] = [];
    if (pc.used <= 1) syms.push(pc.single);
    else for (let i = 0; i < size; i++) if (pc.lens[i]) syms.push(i);
    syms.sort((a, b) => pc.lens[a]! - pc.lens[b]! || a - b);
    w.put(1, 2);
    w.put(syms.length - 1, 2);
    for (const s of syms) w.put(s, abits);
    if (syms.length === 4) w.put(pc.lens[syms[0]!] === 1 ? 1 : 0, 1);
    return;
  }
  const lens = pc.lens;
  let last = size - 1;
  while (!lens[last]) last--;
  const tok: number[] = [], ext: number[] = [];
  const repeat = (code: number, total: number, eb: number) => {
    const digits: number[] = [];
    const base = eb === 2 ? 6 : 10, mask = (1 << eb) - 1;
    while (total > base) { const e = (total - 3) & mask; digits.push(e); total = ((total - 3 - e) >> eb) + 2; }
    digits.push(total - 3);
    for (let i = digits.length - 1; i >= 0; i--) { tok.push(code); ext.push(digits[i]!); }
  };
  let prev = 8;
  for (let i = 0; i <= last;) {
    const v = lens[i]!;
    let r = 1;
    while (i + r <= last && lens[i + r] === v) r++;
    if (v === 0) {
      if (r < 3) for (let k = 0; k < r; k++) { tok.push(0); ext.push(0); }
      else repeat(17, r, 3);
    } else {
      let rr = r;
      if (v !== prev) { tok.push(v); ext.push(0); rr--; prev = v; }
      if (rr < 3) for (let k = 0; k < rr; k++) { tok.push(v); ext.push(0); }
      else repeat(16, rr, 2);
    }
    i += r;
  }
  const cf = new Uint32Array(18);
  for (const t of tok) cf[t]!++;
  let num = 0;
  for (let i = 0; i < 18; i++) if (cf[i]) num++;
  const cl = lengthsFor(cf, 5), cc = codesFor(cl);
  let hskip = 0;
  if (!cl[CL_ORDER[0]!] && !cl[CL_ORDER[1]!]) { hskip = 2; if (!cl[CL_ORDER[2]!]) hskip = 3; }
  w.put(hskip, 2);
  let space = 32;
  for (let i = hskip; i < 18; i++) {
    const v = cl[CL_ORDER[i]!]!;
    // Each length in the fixed code of RFC 7932 section 3.5, written least significant bit first.
    if (v === 0) w.put(0, 2); else if (v === 3) w.put(2, 2); else if (v === 4) w.put(1, 2);
    else if (v === 2) w.put(3, 3); else if (v === 1) w.put(7, 4); else w.put(15, 4);
    if (v) space -= 32 >> v;
    if (num > 1 && space <= 0) break;
  }
  for (let i = 0; i < tok.length; i++) {
    const t = tok[i]!;
    if (num > 1) w.put(cc[t]!, cl[t]!);
    if (t === 16) w.put(ext[i]!, 2); else if (t === 17) w.put(ext[i]!, 3);
  }
}
function writeVarLen(w: Bits, v: number): void {
  if (v === 1) { w.put(0, 1); return; }
  const x = v - 1, nb = log2floor(x);
  w.put(1, 1); w.put(nb, 3); if (nb) w.put(x - (1 << nb), nb);
}

// ---- costs of histograms (for clustering and choices) ----
let NLOG: Float64Array | null = null;
function nlog2n(c: number): number {
  if (c < 4096) {
    if (!NLOG) { NLOG = new Float64Array(4096); for (let i = 1; i < 4096; i++) NLOG[i] = i * Math.log2(i); }
    return NLOG[c]!;
  }
  return c * Math.log2(c);
}
/** About how many bits a prefix code of this histogram and its symbols take. */
function histCost(h: Uint32Array, size: number, abits: number): number {
  let total = 0, k = 0, sum = 0, runs = 0, zero = true;
  for (let s = 0; s < size; s++) {
    const c = h[s]!;
    if (c) { total += c; k++; sum += nlog2n(c); if (zero && s) runs++; zero = false; } else zero = true;
  }
  if (k === 0) return 0;
  const data = nlog2n(total) - sum;
  if (k === 1) return 4 + abits;
  if (k <= 4) return data + 5 + k * abits;
  return data + 20 + 3.5 * k + 6 * runs;
}
function mergedCost(a: Uint32Array, b: Uint32Array, size: number, abits: number, tmp: Uint32Array): number {
  for (let s = 0; s < size; s++) tmp[s] = a[s]! + b[s]!;
  return histCost(tmp, size, abits);
}

/**
 * Clusters histograms, merging the pair whose merge costs least while merging saves bits, or while there are more
 * than `most`. Empty ones join the cluster of the one before them. Clusters are numbered in order of first use.
 */
function cluster(hs: Uint32Array[], size: number, most: number): { assign: Int32Array; count: number; out: Uint32Array[] } {
  const n = hs.length, abits = alphabetBits(size);
  const idx: number[] = [], acc: Uint32Array[] = [];
  for (let i = 0; i < n; i++) {
    const h = hs[i]!;
    for (let s = 0; s < size; s++) if (h[s]) { idx.push(i); acc.push(Uint32Array.from(h.subarray(0, size))); break; }
  }
  let m = acc.length;
  let group = new Int32Array(m).map((_, i) => i);
  if (m > 128) {
    // Many: clustered in groups of 64 first, then the groups' clusters together.
    const firsts: Uint32Array[] = [], firstOf = new Int32Array(m);
    for (let g = 0; g < m; g += 64) {
      const part = cluster(acc.slice(g, g + 64), size, 16);
      for (let x = g; x < Math.min(m, g + 64); x++) firstOf[x] = firsts.length + part.assign[x - g]!;
      firsts.push(...part.out);
    }
    const all = cluster(firsts, size, most);
    group = firstOf.map((f) => all.assign[f]!);
    acc.length = 0;
    acc.push(...all.out);
    m = acc.length;
  } else if (m > 1) {
    const cost = acc.map((h) => histCost(h, size, abits)), version = new Int32Array(m), alive = new Uint8Array(m).fill(1);
    const parent = new Int32Array(m).map((_, i) => i);
    // A heap of candidate merges by the bits each costs (negative: it saves).
    const hd: number[] = [], ha: number[] = [], hb: number[] = [], hva: number[] = [], hvb: number[] = [], heap: number[] = [];
    const tmp = new Uint32Array(size);
    const push = (a: number, b: number) => {
      const id = hd.length;
      hd.push(mergedCost(acc[a]!, acc[b]!, size, abits, tmp) - cost[a]! - cost[b]!);
      ha.push(a); hb.push(b); hva.push(version[a]!); hvb.push(version[b]!);
      let i = heap.length;
      heap.push(id);
      while (i > 0) { const p = (i - 1) >> 1; if (hd[heap[i]!]! >= hd[heap[p]!]!) break; [heap[i], heap[p]] = [heap[p]!, heap[i]!]; i = p; }
    };
    const pop = (): number => {
      const top = heap[0]!, end = heap.pop()!;
      if (heap.length) {
        heap[0] = end;
        for (let i = 0; ;) {
          const l = 2 * i + 1, r = l + 1;
          let s = i;
          if (l < heap.length && hd[heap[l]!]! < hd[heap[s]!]!) s = l;
          if (r < heap.length && hd[heap[r]!]! < hd[heap[s]!]!) s = r;
          if (s === i) break;
          [heap[i], heap[s]] = [heap[s]!, heap[i]!];
          i = s;
        }
      }
      return top;
    };
    for (let a = 0; a < m; a++) for (let b = a + 1; b < m; b++) push(a, b);
    let count = m;
    while (heap.length && count > 1) {
      const id = pop(), a = ha[id]!, b = hb[id]!;
      if (!alive[a] || !alive[b] || hva[id] !== version[a] || hvb[id] !== version[b]) continue;
      if (hd[id]! > 0 && count <= most) break;
      const A = acc[a]!, B = acc[b]!;
      for (let s = 0; s < size; s++) A[s]! += B[s]!;
      alive[b] = 0;
      parent[b] = a;
      cost[a] = histCost(A, size, abits);
      version[a]!++;
      count--;
      for (let c = 0; c < m; c++) if (c !== a && alive[c]) push(Math.min(a, c), Math.max(a, c));
    }
    const root = (x: number): number => { while (parent[x] !== x) x = parent[x]!; return x; };
    group = group.map(root);
  }
  // Numbered in order of first use; empty histograms take the cluster before them (the first, for leading ones).
  const number = new Int32Array(m).fill(-1), out: Uint32Array[] = [];
  const assign = new Int32Array(n).fill(-1);
  for (let x = 0; x < idx.length; x++) {
    const g = group[x]!;
    if (number[g] === -1) { number[g] = out.length; out.push(acc[g]!); }
    assign[idx[x]!] = number[g]!;
  }
  if (!out.length) out.push(new Uint32Array(size));
  let prev = idx.length ? assign[idx[0]!]! : 0;
  for (let i = 0; i < n; i++) { if (assign[i] === -1) assign[i] = prev; else prev = assign[i]!; }
  return { assign, count: out.length, out };
}

// ---- block splitting ----
interface Blocks { types: number[]; lens: number[]; ntypes: number; ids: Uint8Array }
function oneBlock(n: number): Blocks { return { types: [0], lens: [Math.max(n, 1)], ntypes: 1, ids: new Uint8Array(n) }; }
/**
 * Splits a sequence of symbols into blocks, each to be coded by one of a few prefix codes: histograms seeded from
 * equal parts, then each symbol given to the code that costs least, a switch costing `switchCost` bits (an exact
 * shortest path), the histograms made again from the result, a few times over; the codes then clustered.
 */
function split(syms: Uint16Array | Uint8Array, size: number, perHist: number, maxHist: number, switchCost: number, iters: number): Blocks {
  const n = syms.length;
  let K = Math.min(maxHist, Math.floor(n / perHist));
  if (K < 2) return oneBlock(n);
  let ids = new Uint8Array(n);
  for (let i = 0; i < n; i++) ids[i] = Math.min(K - 1, Math.floor((i * K) / n));
  const bytesPer = (maxHist + 7) >> 3;
  const marks = new Uint8Array(n * bytesPer);
  const best = new Uint8Array(n);
  for (let it = 0; it < iters; it++) {
    const hist = new Uint32Array(K * size), totals = new Uint32Array(K);
    for (let i = 0; i < n; i++) { hist[ids[i]! * size + syms[i]!]!++; totals[ids[i]!]!++; }
    // Drop codes no symbol chose.
    const keep: number[] = [];
    for (let k = 0; k < K; k++) if (totals[k]) keep.push(k);
    const Kn = keep.length;
    if (Kn < 2) return oneBlock(n);
    const bc = new Float32Array(Kn * size);
    for (let x = 0; x < Kn; x++) {
      const k = keep[x]!, lt = Math.log2(totals[k]!);
      for (let s = 0; s < size; s++) { const c = hist[k * size + s]!; bc[x * size + s] = c ? lt - Math.log2(c) : lt + 2; }
    }
    K = Kn;
    const cost = new Float64Array(K);
    marks.fill(0);
    for (let i = 0; i < n; i++) {
      const s = syms[i]!, row = i * bytesPer;
      let min = Infinity, arg = 0;
      for (let k = 0; k < K; k++) {
        let c = cost[k]!;
        if (c > switchCost) { c = switchCost; marks[row + (k >> 3)]! |= 1 << (k & 7); }
        c += bc[k * size + s]!;
        cost[k] = c;
        if (c < min) { min = c; arg = k; }
      }
      for (let k = 0; k < K; k++) cost[k]! -= min;
      best[i] = arg;
    }
    const next = new Uint8Array(n);
    let cur = best[n - 1]!;
    for (let i = n - 1; i > 0; i--) {
      next[i] = cur;
      if (marks[i * bytesPer + (cur >> 3)]! & (1 << (cur & 7))) cur = best[i - 1]!;
    }
    next[0] = cur;
    ids = next;
  }
  // Cluster the codes chosen, then number them by first use and join neighbouring blocks of one code.
  const hs: Uint32Array[] = [];
  for (let k = 0; k < K; k++) hs.push(new Uint32Array(size));
  for (let i = 0; i < n; i++) hs[ids[i]!]![syms[i]!]!++;
  const cl = cluster(hs, size, 256);
  const types: number[] = [], lens: number[] = [];
  const renum = new Int32Array(cl.count).fill(-1);
  let nt = 0;
  for (let i = 0; i < n; i++) {
    let t = cl.assign[ids[i]!]!;
    if (renum[t] === -1) renum[t] = nt++;
    t = renum[t]!;
    ids[i] = t;
    if (types.length && types[types.length - 1] === t) lens[lens.length - 1]!++;
    else { types.push(t); lens.push(1); }
  }
  if (nt < 2) return oneBlock(n);
  return { types, lens, ntypes: nt, ids };
}

/** The block switches of one category, written as the data is. */
class Switcher {
  readonly blocks: Blocks;
  typeCode: PCode | null = null;
  countCode: PCode | null = null;
  #i = 0;
  #left: number;
  constructor(b: Blocks) { this.blocks = b; this.#left = b.lens[0]!; }
  static countSym(c: number): number { let s = 25; while (BLOCK_BASE[s]! > c) s--; return s; }
  /** The header: the number of types, and with two or more their codes and the first block's length. */
  header(w: Bits): void {
    const b = this.blocks;
    writeVarLen(w, b.ntypes);
    if (b.ntypes < 2) return;
    const th = new Uint32Array(b.ntypes + 2), ch = new Uint32Array(26);
    let last = 0, prev = 1;
    const codes: number[] = [];
    for (let i = 0; i < b.types.length; i++) {
      ch[Switcher.countSym(b.lens[i]!)]!++;
      if (i === 0) continue;
      const t = b.types[i]!;
      const c = t === (last + 1) % b.ntypes ? 1 : t === prev ? 0 : t + 2;
      codes.push(c);
      th[c]!++;
      prev = last; last = t;
    }
    this.#codes = codes;
    this.typeCode = buildCode(th, b.ntypes + 2);
    this.countCode = buildCode(ch, 26);
    writeCode(w, this.typeCode, b.ntypes + 2);
    writeCode(w, this.countCode, 26);
    this.#count(w, b.lens[0]!);
  }
  #codes: number[] = [];
  #count(w: Bits, c: number): void {
    const s = Switcher.countSym(c), cc = this.countCode!;
    w.put(cc.codes[s]!, cc.lens[s]!);
    w.put(c - BLOCK_BASE[s]!, BLOCK_BITS[s]!);
  }
  /** Before each symbol of the category: switches block when the last is used up. */
  next(w: Bits): void {
    if (this.#left === 0) {
      const c = this.#codes[this.#i]!, tc = this.typeCode!;
      this.#i++;
      w.put(tc.codes[c]!, tc.lens[c]!);
      this.#left = this.blocks.lens[this.#i]!;
      this.#count(w, this.#left);
    }
    this.#left--;
  }
}

// ---- context maps ----
function writeContextMap(w: Bits, map: Uint8Array | number[], ntrees: number): void {
  writeVarLen(w, ntrees);
  if (ntrees < 2) return;
  let bestBits = Infinity, best: { syms: number[]; ext: number[]; rle: number; mtf: boolean; code: PCode } | null = null;
  for (const mtf of [false, true]) {
    const v = Array.from(map);
    if (mtf) {
      const list = Array.from({ length: 256 }, (_, k) => k);
      for (let i = 0; i < v.length; i++) { const x = v[i]!, at = list.indexOf(x); v[i] = at; list.splice(at, 1); list.unshift(x); }
    }
    let longest = 0;
    for (let i = 0; i < v.length;) { let r = 0; while (i + r < v.length && v[i + r] === 0) r++; if (r > longest) longest = r; i += r || 1; }
    const maxRle = longest >= 2 ? Math.min(16, log2floor(longest)) : 0;
    for (const rle of new Set([0, maxRle])) {
      const syms: number[] = [], ext: number[] = [];
      for (let i = 0; i < v.length;) {
        if (v[i] !== 0) { syms.push(v[i]! + rle); ext.push(0); i++; continue; }
        let r = 0;
        while (i + r < v.length && v[i + r] === 0) r++;
        i += r;
        while (r > 0) {
          if (r === 1 || rle === 0) { syms.push(0); ext.push(0); r--; continue; }
          const k = Math.min(rle, log2floor(r)), take = Math.min(r, (2 << k) - 1);
          syms.push(k); ext.push(take - (1 << k)); r -= take;
        }
      }
      const size = ntrees + rle, h = new Uint32Array(size);
      for (const s of syms) h[s]!++;
      const code = buildCode(h, size);
      let bits = histCost(h, size, alphabetBits(size)) + (rle ? 5 : 1);
      for (const s of syms) if (s > 0 && s <= rle) bits += s;
      if (bits < bestBits) { bestBits = bits; best = { syms, ext, rle, mtf, code }; }
    }
  }
  const b = best!;
  if (b.rle) { w.put(1, 1); w.put(b.rle - 1, 4); } else w.put(0, 1);
  writeCode(w, b.code, ntrees + b.rle);
  for (let i = 0; i < b.syms.length; i++) {
    const s = b.syms[i]!;
    w.put(b.code.codes[s]!, b.code.lens[s]!);
    if (s > 0 && s <= b.rle) w.put(b.ext[i]!, s);
  }
  w.put(b.mtf ? 1 : 0, 1);
}

// ---- the static dictionary, for matching ----
interface DictTables {
  index: Map<number, number[]>;
  prefixes: Uint8Array[];
  /** [prefix][case 0, 10, 11] -> [transform, suffix] for the whole word. */
  full: [number, Uint8Array][][][];
  /** [prefix][n] -> [transform, suffix] for the word less its last n bytes. */
  omit: [number, Uint8Array][][][];
  /** The prefixes (by index) that start with each byte; the empty one is index 0. */
  byFirst: number[][];
  /** Words with their first or all letters upper-cased, made as wanted. */
  cased: Map<number, Uint8Array>;
}
let DICT_TABLES: DictTables | null = null;
const latin = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
function dictTables(): DictTables {
  if (DICT_TABLES) return DICT_TABLES;
  const d = dictionary();
  const index = new Map<number, number[]>();
  for (let l = 4; l <= 24; l++) {
    for (let idx = 0; idx < 1 << NDBITS[l]!; idx++) {
      const o = DOFFSET[l]! + idx * l;
      const key = (d[o]! | (d[o + 1]! << 8) | (d[o + 2]! << 16) | (d[o + 3]! << 24)) >>> 0;
      let list = index.get(key);
      if (!list) index.set(key, (list = []));
      list.push((l << 11) | idx);
    }
  }
  const prefixes: Uint8Array[] = [], pkeys: string[] = [];
  const full: [number, Uint8Array][][][] = [], omit: [number, Uint8Array][][][] = [];
  TRANSFORMS.forEach(([p, type, s], t) => {
    let pi = pkeys.indexOf(p);
    if (pi < 0) { pi = pkeys.length; pkeys.push(p); prefixes.push(latin(p)); full.push([[], [], []]); omit.push(Array.from({ length: 10 }, () => [])); }
    if (type === 0) full[pi]![0]!.push([t, latin(s)]);
    else if (type === 10) full[pi]![1]!.push([t, latin(s)]);
    else if (type === 11) full[pi]![2]!.push([t, latin(s)]);
    else if (type <= 9) omit[pi]![type]!.push([t, latin(s)]);
  });
  const byFirst: number[][] = Array.from({ length: 256 }, () => []);
  prefixes.forEach((P, pi) => { if (P.length) byFirst[P[0]!]!.push(pi); });
  DICT_TABLES = { index, prefixes, full, omit, byFirst, cased: new Map() };
  return DICT_TABLES;
}

// ---- commands ----
class Commands {
  ins: number[] = [];
  copy: number[] = [];
  out: number[] = [];
  /** The distance code: 0-15 short, 16 and up long, -1 none (the last, insert-only command). */
  dcode: number[] = [];
  dext: number[] = [];
  dnb: number[] = [];
  get length(): number { return this.ins.length; }
}

const QUALITY: { depth: number; nice: number; cache: number; lazy: boolean; dict: boolean; ctx: number; hbits: number }[] = [
  { depth: 1, nice: 32, cache: 1, lazy: false, dict: false, ctx: 1, hbits: 15 },
  { depth: 1, nice: 64, cache: 1, lazy: false, dict: false, ctx: 1, hbits: 16 },
  { depth: 4, nice: 64, cache: 4, lazy: false, dict: false, ctx: 1, hbits: 16 },
  { depth: 8, nice: 96, cache: 4, lazy: false, dict: false, ctx: 1, hbits: 16 },
  { depth: 16, nice: 128, cache: 4, lazy: true, dict: true, ctx: 1, hbits: 16 },
  { depth: 16, nice: 128, cache: 16, lazy: true, dict: true, ctx: 4, hbits: 17 },
  { depth: 32, nice: 160, cache: 16, lazy: true, dict: true, ctx: 6, hbits: 17 },
  { depth: 48, nice: 192, cache: 16, lazy: true, dict: true, ctx: 8, hbits: 17 },
  { depth: 96, nice: 256, cache: 16, lazy: true, dict: true, ctx: 12, hbits: 17 },
  { depth: 192, nice: 258, cache: 16, lazy: true, dict: true, ctx: 16, hbits: 17 },
  { depth: 32, nice: 150, cache: 16, lazy: true, dict: true, ctx: 64, hbits: 17 },
  { depth: 64, nice: 325, cache: 16, lazy: true, dict: true, ctx: 64, hbits: 17 },
];
const HASH_MUL = 0x1e35a7bd;

export class BrotliEncoder {
  readonly #q: number;
  readonly #p: (typeof QUALITY)[number];
  readonly #lgwin: number;
  readonly #maxBack: number;
  readonly #mode: number;
  readonly #npostfix: number;
  readonly #ndirect: number;
  readonly #blockSize: number;
  readonly #noLitCtx: boolean;
  readonly #sizeHint: number;
  #buf = new Uint8Array(0);
  /** Absolute positions: of #buf[0], of the end of what is held, and of the next byte to encode. */
  #base = 0;
  #end = 0;
  #pos = 0;
  #head: Int32Array | null = null;
  #prev: Int32Array | null = null;
  #prevMask = 0;
  #hbits = 0;
  /** Positions in the hash tables are kept less this, so that they fit 32 bits. */
  #hbase = 0;
  #hashed = 0;
  #ring = INIT_RING.slice();
  readonly #w = new Bits();
  #started = false;
  #finished = false;

  constructor(p: Partial<BrotliParams> = {}) {
    this.#q = Math.max(0, Math.min(11, p.quality ?? 11));
    this.#p = QUALITY[this.#q]!;
    this.#lgwin = Math.max(10, Math.min(24, p.lgwin ?? 22));
    this.#maxBack = (1 << this.#lgwin) - 16;
    this.#mode = p.mode ?? 0;
    this.#npostfix = this.#mode === 2 && this.#q >= 4 ? 1 : 0;
    this.#ndirect = this.#mode === 2 && this.#q >= 4 ? 12 : 0;
    const lgblock = p.lgblock && p.lgblock >= 16 ? Math.min(24, p.lgblock) : this.#q < 4 ? 16 : this.#q < 10 ? 18 : 19;
    this.#blockSize = 1 << lgblock;
    this.#noLitCtx = !!p.disableLiteralContext;
    this.#sizeHint = p.sizeHint ?? 0;
  }

  /** Takes `data`, then flushes (1) or finishes (2) if asked; the bytes made. */
  push(data: Uint8Array, op = OP_PROCESS): Uint8Array[] {
    if (this.#finished) return [];
    if (data.length) this.#hold(data);
    while (this.#end - this.#pos >= this.#blockSize && (op === OP_PROCESS || this.#end - this.#pos > this.#blockSize)) this.#block(this.#pos + this.#blockSize, false);
    if (op !== OP_PROCESS) {
      const w = this.#w;
      this.#header();
      let lastWritten = false;
      while (this.#pos < this.#end) {
        const e = Math.min(this.#end, this.#pos + this.#blockSize);
        lastWritten = this.#block(e, op === OP_FINISH && e === this.#end);
      }
      if (op === OP_FINISH) {
        if (!lastWritten) { w.put(1, 1); w.put(1, 1); }
        w.align();
        this.#finished = true;
      } else {
        // An empty metadata block, then the byte boundary: all written so far can be read.
        w.put(0, 1); w.put(3, 2); w.put(0, 1); w.put(0, 2);
        w.align();
      }
    }
    const out = this.#w.take();
    return out.length ? [out] : [];
  }

  #header(): void {
    if (this.#started) return;
    this.#started = true;
    const w = this.#w, b = this.#lgwin;
    if (b === 16) w.put(0, 1);
    else if (b > 17) { w.put(1, 1); w.put(b - 17, 3); }
    else { w.put(1, 1); w.put(0, 3); w.put(b === 17 ? 0 : b - 8, 3); }
  }

  #hold(data: Uint8Array): void {
    const keep = Math.max(0, this.#pos - this.#maxBack - 8);
    const need = this.#end + data.length - this.#base;
    if (need > this.#buf.length) {
      const dropFrom = keep - this.#base;
      const live = this.#end - keep;
      const size = Math.max(live + data.length, Math.min(2 * this.#buf.length, live + data.length + (this.#blockSize << 1)));
      const nb = new Uint8Array(size);
      nb.set(this.#buf.subarray(dropFrom, this.#end - this.#base));
      this.#buf = nb;
      this.#base = keep;
    }
    this.#buf.set(data, this.#end - this.#base);
    this.#end += data.length;
  }

  // ---- hashing ----
  #hash(p: number): number {
    const b = this.#buf, i = p - this.#base;
    return Math.imul(b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16) | (b[i + 3]! << 24), HASH_MUL) >>> (32 - this.#hbits);
  }
  #tables(s: number): void {
    if (!this.#head) {
      let bits = this.#p.hbits;
      const known = this.#sizeHint || (this.#finishingAll ? this.#end - s : 0);
      if (known) bits = Math.max(10, Math.min(bits, log2floor(known) + 2));
      this.#hbits = bits;
      this.#head = new Int32Array(1 << bits);
      this.#hbase = s;
    }
    // Positions are kept relative; start afresh before they would not fit.
    if (this.#end - this.#hbase > 0x7fff0000) {
      this.#head.fill(0);
      this.#prev = null;
      this.#hbase = s;
      this.#hashed = s;
    }
    if (this.#p.depth > 1) {
      const want = Math.min(1 << this.#lgwin, 1 << Math.ceil(Math.log2(Math.max(1024, this.#end - this.#hbase))));
      if (!this.#prev || this.#prev.length < want) {
        const np = new Int32Array(want), mask = want - 1;
        if (this.#prev) {
          const old = this.#prev, om = this.#prevMask;
          for (let x = Math.max(this.#hbase, this.#hashed - old.length); x < this.#hashed; x++) np[x & mask] = old[x & om]!;
        }
        this.#prev = np;
        this.#prevMask = mask;
      }
    }
    if (this.#hashed < this.#hbase) this.#hashed = this.#hbase;
  }
  #finishingAll = false;
  #insert(upTo: number): void {
    const head = this.#head!, prev = this.#prev, mask = this.#prevMask, last = Math.min(upTo, this.#end - 3);
    for (let p = this.#hashed; p < last; p++) {
      const h = this.#hash(p);
      if (prev) prev[p & mask] = head[h]!;
      head[h] = p - this.#hbase + 1;
    }
    if (last > this.#hashed) this.#hashed = last;
  }
  #matchLen(a: number, b: number, limit: number): number {
    const buf = this.#buf, base = this.#base;
    const i = a - base, j = b - base;
    let k = 0;
    while (k < limit && buf[i + k] === buf[j + k]) k++;
    return k;
  }
  #maxDist(p: number): number { return Math.min(this.#maxBack, p); }

  // ---- one meta-block ----
  /** Encodes [#pos, e) as a meta-block; whether it was written as the last one. */
  #block(e: number, last: boolean): boolean {
    this.#header();
    const s = this.#pos;
    if (last && s === 0) this.#finishingAll = true;
    this.#tables(s);
    const ring = this.#ring.slice();
    const cmds = this.#q >= 10 ? this.#optimal(s, e) : this.#greedy(s, e);
    const w = this.#w, mark = w.mark(), before = w.bitLength;
    this.#writeCompressed(cmds, s, e, last);
    this.#pos = e;
    const n = e - s;
    if (w.bitLength - before <= n * 8 + 40) return last;
    // Stored is smaller: the distances it used are not the decoder's then.
    w.restore(mark);
    this.#ring = ring;
    for (let o = s; o < e;) {
      const k = Math.min(1 << 24, e - o);
      w.put(0, 1);
      const nib = k - 1 < 1 << 16 ? 4 : k - 1 < 1 << 20 ? 5 : 6;
      w.put(nib - 4, 2);
      for (let i = 0; i < nib; i++) w.put(((k - 1) >>> (4 * i)) & 15, 4);
      w.put(1, 1);
      w.bytes(this.#buf.subarray(o - this.#base, o + k - this.#base));
      o += k;
    }
    return false;
  }

  /** Records a command, choosing its distance code with the last distances and updating them. */
  #command(c: Commands, ins: number, copy: number, out: number, dist: number, dict: boolean): void {
    c.ins.push(ins); c.copy.push(copy); c.out.push(out);
    if (copy === 0) { c.dcode.push(-1); c.dext.push(0); c.dnb.push(0); return; }
    const r = this.#ring;
    const sc = dict ? -1 : shortCode(dist, r, 0);
    if (sc >= 0) { c.dcode.push(sc); c.dext.push(0); c.dnb.push(0); }
    else { const [code, ext, nb] = this.#longCode(dist); c.dcode.push(code); c.dext.push(ext); c.dnb.push(nb); }
    if (!dict && sc !== 0) { r[3] = r[2]!; r[2] = r[1]!; r[1] = r[0]!; r[0] = dist; }
  }
  #longCode(d: number): [number, number, number] {
    const nd = this.#ndirect, np = this.#npostfix;
    if (d <= nd) return [15 + d, 0, 0];
    const y = d - nd - 1, lcode = y & ((1 << np) - 1), z = Math.floor(y / (1 << np)) + 4;
    const nbits = log2floor(z) - 1, h1 = (z >> nbits) & 1, hcode = 2 * (nbits - 1) + h1;
    return [16 + nd + ((hcode << np) | lcode), z - ((2 + h1) << nbits), nbits];
  }

  // ---- the static dictionary ----
  /** Each way the dictionary can produce bytes at p (no more than `limit`): out, copy (the word's length), id. */
  #dictAt(p: number, limit: number, found: (out: number, copy: number, id: number) => void): void {
    const T = dictTables(), buf = this.#buf, base = this.#base, d = dictionary();
    const avail = Math.min(limit, this.#end - p);
    const firsts = T.byFirst[buf[p - base]!]!;
    for (let x = -1; x < firsts.length; x++) {
      const pi = x < 0 ? 0 : firsts[x]!, P = T.prefixes[pi]!, pl = P.length;
      if (pl + 4 > avail) continue;
      let ok = true;
      for (let k = 1; k < pl; k++) if (buf[p - base + k] !== P[k]) { ok = false; break; }
      if (!ok) continue;
      const q = p + pl - base;
      const b0 = buf[q]!, b1 = buf[q + 1]!, b2 = buf[q + 2]!, b3 = buf[q + 3]!;
      const up = (x: number) => x >= 65 && x <= 90;
      for (let cs = 0; cs < 3; cs++) {
        let k0 = b0, k1 = b1, k2 = b2, k3 = b3;
        if (cs === 1) { if (!up(b0)) continue; k0 |= 32; }
        else if (cs === 2) {
          if (!up(b0) || !up(b1)) continue;
          if (b2 >= 128 || b3 >= 128) continue;
          k0 |= 32; k1 |= 32; if (up(b2)) k2 |= 32; if (up(b3)) k3 |= 32;
        }
        const list = T.index.get((k0 | (k1 << 8) | (k2 << 16) | (k3 << 24)) >>> 0);
        if (!list) continue;
        for (const ref of list) {
          const l = ref >> 11, idx = ref & 2047, o = DOFFSET[l]! + idx * l;
          let word = d.subarray(o, o + l);
          if (cs) {
            const key = ref * 4 + cs;
            let c = T.cased.get(key);
            if (!c) T.cased.set(key, (c = transform(word, cs === 1 ? 9 : 44)));
            word = c;
          }
          const most = Math.min(l, avail - pl);
          let m = 0;
          while (m < most && buf[q + m] === word[m]) m++;
          const nb = NDBITS[l]!;
          if (m === l) {
            for (const [t, S] of T.full[pi]![cs]!) {
              const out = pl + l + S.length;
              if (out > avail) continue;
              let good = true;
              for (let k = 0; k < S.length; k++) if (buf[q + l + k] !== S[k]) { good = false; break; }
              if (good) found(out, l, (t << nb) | idx);
            }
          } else if (cs === 0 && l - m <= 9 && m >= 3) {
            for (const [t, S] of T.omit[pi]![l - m]!) {
              const out = pl + m + S.length;
              if (out > avail) continue;
              let good = true;
              for (let k = 0; k < S.length; k++) if (buf[q + m + k] !== S[k]) { good = false; break; }
              if (good) found(out, l, (t << nb) | idx);
            }
          }
        }
      }
    }
  }

  // ---- greedy and lazy parsing (qualities 0 to 9) ----
  #mLen = 0;
  #mDist = 0;
  #mCopy = 0;
  #mDict = false;
  /** The best match at p by score (into #m*); its score, 0 for none. */
  #find(p: number, limit: number): number {
    const P = this.#p, buf = this.#buf, base = this.#base, max = this.#maxDist(p), r = this.#ring;
    let bestScore = 100, bestLen = 0;
    this.#mLen = 0; this.#mDict = false;
    if (limit < 2) return 0;
    for (let k = 0; k < P.cache; k++) {
      const d = shortValue(k, r, 0);
      if (d <= 0 || d > max) continue;
      if (bestLen && (bestLen >= limit || buf[p - base + bestLen] !== buf[p - d - base + bestLen])) continue;
      const l = this.#matchLen(p, p - d, limit);
      if (l < (k === 0 ? 2 : k < 4 ? 3 : 4)) continue;
      const score = 135 * l + (k === 0 ? 15 : k < 4 ? -20 : -45);
      if (score > bestScore) { bestScore = score; bestLen = l; this.#mLen = l; this.#mDist = d; this.#mCopy = l; }
    }
    if (limit >= 4 && p + 4 <= this.#end) {
      const head = this.#head!, prev = this.#prev, mask = this.#prevMask, hb = this.#hbase;
      const lowest = Math.max(p - max, prev ? p - prev.length + 1 : 0);
      let cur = head[this.#hash(p)]! - 1 + hb, depth = P.depth;
      while (cur >= lowest && cur < p && depth-- > 0) {
        if (bestLen < limit && buf[cur - base + bestLen] === buf[p - base + bestLen]) {
          const l = this.#matchLen(p, cur, limit);
          if (l >= 4) {
            const score = 135 * l - 30 * log2floor(p - cur);
            if (score > bestScore) {
              bestScore = score; bestLen = l; this.#mLen = l; this.#mDist = p - cur; this.#mCopy = l;
              if (l >= P.nice) break;
            }
          }
        }
        if (!prev) break;
        const nx = prev[cur & mask]! - 1 + hb;
        if (nx >= cur) break;
        cur = nx;
      }
    }
    if (P.dict && bestLen < 6 && limit >= 4) {
      this.#dictAt(p, limit, (out, copy, id) => {
        const d = max + 1 + id;
        const score = 135 * out - 30 * log2floor(d) - 40;
        if (score > bestScore) { bestScore = score; bestLen = out; this.#mLen = out; this.#mDist = d; this.#mCopy = copy; this.#mDict = true; }
      });
    }
    return this.#mLen ? bestScore : 0;
  }
  #greedy(s: number, e: number): Commands {
    const c = new Commands(), P = this.#p;
    let i = s, from = s;
    while (i < e) {
      this.#insert(i);
      let score = this.#find(i, e - i);
      if (!score) { i++; continue; }
      if (P.lazy) {
        for (let tries = 0; tries < 4 && this.#mLen < P.nice && i + 1 < e; tries++) {
          const len = this.#mLen, dist = this.#mDist, copy = this.#mCopy, dict = this.#mDict;
          this.#insert(i + 1);
          const s2 = this.#find(i + 1, e - i - 1);
          if (s2 > score + 175) { i++; score = s2; continue; }
          this.#mLen = len; this.#mDist = dist; this.#mCopy = copy; this.#mDict = dict;
          break;
        }
      }
      const len = this.#mLen;
      this.#command(c, i - from, this.#mCopy, len, this.#mDist, this.#mDict);
      i += len;
      from = i;
      // Long matches at the lowest qualities hash only their ends.
      if (this.#q < 2 && len > 32) this.#hashed = Math.max(this.#hashed, i - 16);
    }
    if (from < e) this.#command(c, e - from, 0, 0, 0, false);
    return c;
  }

  // ---- the shortest-path parse (qualities 10 and 11) ----
  #optimal(s: number, e: number): Commands {
    const n = e - s, P = this.#p, buf = this.#buf, base = this.#base;
    // Candidate matches at each position: for each longer length, the nearest distance; dictionary words apart.
    const cStart = new Int32Array(n + 1);
    let cLen = new Int32Array(Math.max(1024, n)), cDist = new Int32Array(cLen.length), cCopy = new Int32Array(cLen.length);
    let nc = 0;
    const add = (len: number, dist: number, copy: number) => {
      if (nc === cLen.length) {
        const g = (a: Int32Array) => { const b = new Int32Array(a.length * 2); b.set(a); return b; };
        cLen = g(cLen); cDist = g(cDist); cCopy = g(cCopy);
      }
      cLen[nc] = len; cDist[nc] = dist; cCopy[nc] = copy; nc++;
    };
    const head = this.#head!, prev = this.#prev!, mask = this.#prevMask, hb = this.#hbase;
    const maxCands = this.#q >= 11 ? 24 : 12;
    let skipTo = s;
    for (let i = s; i < e; i++) {
      cStart[i - s] = nc;
      this.#insert(i);
      if (i < skipTo) continue;
      const limit = e - i, max = this.#maxDist(i);
      let best = 3, found = 0;
      if (limit >= 4 && i + 4 <= this.#end) {
        const lowest = Math.max(i - max, i - prev.length + 1);
        let cur = head[this.#hash(i)]! - 1 + hb, depth = P.depth;
        while (cur >= lowest && cur < i && depth-- > 0) {
          if (best < limit && buf[cur - base + best] === buf[i - base + best]) {
            const l = this.#matchLen(i, cur, limit);
            if (l > best) { add(l, i - cur, 0); best = l; if (++found >= maxCands || l >= P.nice) break; }
          }
          const nx = prev[cur & mask]! - 1 + hb;
          if (nx >= cur) break;
          cur = nx;
        }
      }
      if (best >= P.nice) { skipTo = i + best; continue; }
      if (limit >= 4) this.#dictAt(i, limit, (out, copy, id) => { if (out > 4 || best < 4) add(out, max + 1 + id, copy); });
    }
    cStart[n] = nc;
    const lit = this.#literalCosts(s, e, null);
    let model = Model.initial(this.#distAlphabet());
    let path = this.#shortestPath(s, e, cStart, cLen, cDist, cCopy, lit, model);
    if (this.#q >= 11) {
      const first = this.#commandsOf(path, false);
      model = Model.of(first.cmds, first.dist, this.#distAlphabet());
      path = this.#shortestPath(s, e, cStart, cLen, cDist, cCopy, this.#literalCosts(s, e, first.lits), model);
    }
    return this.#commandsOf(path, true).c;
  }
  #distAlphabet(): number { return 16 + this.#ndirect + (48 << this.#npostfix); }

  /** What each literal costs, in bits: by a window of the bytes around it, or by context from a first parse. */
  #literalCosts(s: number, e: number, lits: Uint8Array | null): Float32Array {
    const n = e - s, buf = this.#buf, base = this.#base, cost = new Float32Array(n);
    if (lits) {
      // By UTF-8 context, from what the first parse left as literals.
      const [, , utf8] = luts();
      const h = new Uint32Array(64 * 256), tot = new Uint32Array(64), h0 = new Uint32Array(256);
      for (let i = s; i < e; i++) {
        if (!lits[i - s]) continue;
        const ctx = this.#ctx(i, utf8!), b = buf[i - base]!;
        h[ctx * 256 + b]!++; tot[ctx]!++; h0[b]!++;
      }
      let all = 0;
      for (let b = 0; b < 256; b++) all += h0[b]!;
      for (let i = s; i < e; i++) {
        const ctx = this.#ctx(i, utf8!), b = buf[i - base]!;
        const p0 = (h0[b]! + 0.5) / (all + 128);
        const t = tot[ctx]!, pc = (h[ctx * 256 + b]! + 8 * p0) / (t + 8);
        cost[i - s] = Math.min(16, -Math.log2(pc));
      }
      return cost;
    }
    const W = 1024, h = new Uint32Array(256);
    let lo = s, hi = s;
    for (let i = s; i < e; i++) {
      while (hi < Math.min(e, i + W)) h[buf[hi++ - base]!]!++;
      while (lo < i - W) h[buf[lo++ - base]!]!--;
      const tot = hi - lo, c = h[buf[i - base]!]!;
      cost[i - s] = Math.min(16, Math.log2((tot + 1) / (c + 0.5)) + 0.3);
    }
    return cost;
  }
  #ctx(i: number, lut: Uint8Array): number {
    const buf = this.#buf, base = this.#base;
    const p1 = i >= 1 ? buf[i - 1 - base]! : 0, p2 = i >= 2 ? buf[i - 2 - base]! : 0;
    return lut[p1]! | lut[256 + p2]!;
  }

  #shortestPath(s: number, e: number, cStart: Int32Array, cLen: Int32Array, cDist: Int32Array, cCopy: Int32Array, lit: Float32Array, M: Model): Path {
    const n = e - s;
    const cost = new Float64Array(n + 1).fill(Infinity);
    const from = new Int32Array(n + 1), copyAt = new Int32Array(n + 1), distAt = new Int32Array(n + 1), insAt = new Int32Array(n + 1);
    const dictAt = new Uint8Array(n + 1), pushAt = new Uint8Array(n + 1);
    const ring = new Int32Array(4 * (n + 1));
    ring.set(this.#ring, 0);
    cost[0] = 0;
    const cmdCost = M.cmd, distCost = M.dist, nice = this.#p.nice;
    let skipUntil = 0;
    // The node being expanded: its index, cost and insert code.
    let ni = 0, ci = 0, ic = 0, insBits = 0;
    /** Copies of lengths lo..hi (copy = length, or a dictionary word's own) at one distance code. */
    const relax = (lo: number, hi: number, copy: number, dist: number, dcode: number, dbits: number, dict: boolean) => {
      const dc = distCost[dcode]! + dbits, row = ic < 8 && dcode === 0, push = !dict && dcode !== 0 ? 1 : 0, low = (ic & 7) << 3;
      const cellRow = (ic >> 3) * 3;
      for (let len = lo; len <= hi; len++) {
        const cp = copy || len, cc = cp < 4096 ? COPYC[cp]! : 23;
        let c: number;
        if (row && cc < 16) c = ci + cmdCost[((cc >> 3) << 6) | low | (cc & 7)]! + insBits + COPY_BITS[cc]!;
        else c = ci + cmdCost[(CELLS[cellRow + (cc >> 3)]! << 6) | low | (cc & 7)]! + insBits + COPY_BITS[cc]! + dc;
        const j = ni + len;
        if (c < cost[j]!) { cost[j] = c; from[j] = ni; copyAt[j] = cp; distAt[j] = dist; dictAt[j] = dict ? 1 : 0; pushAt[j] = push; }
      }
    };
    for (let i = 0; i < n; i++) {
      ci = cost[i]!;
      if (ci === Infinity || i < skipUntil) continue;
      // This node's last distances and literal run, from the step that reached it.
      if (i > 0) {
        const f = from[i]!, o = 4 * i, fo = 4 * f;
        if (copyAt[i] === 0) { insAt[i] = insAt[f]! + 1; ring[o] = ring[fo]!; ring[o + 1] = ring[fo + 1]!; ring[o + 2] = ring[fo + 2]!; ring[o + 3] = ring[fo + 3]!; }
        else if (pushAt[i]) { insAt[i] = 0; ring[o] = distAt[i]!; ring[o + 1] = ring[fo]!; ring[o + 2] = ring[fo + 1]!; ring[o + 3] = ring[fo + 2]!; }
        else { insAt[i] = 0; ring[o] = ring[fo]!; ring[o + 1] = ring[fo + 1]!; ring[o + 2] = ring[fo + 2]!; ring[o + 3] = ring[fo + 3]!; }
      }
      const c1 = ci + lit[i]!;
      if (c1 < cost[i + 1]!) { cost[i + 1] = c1; from[i + 1] = i; copyAt[i + 1] = 0; }
      const abs = s + i, max = this.#maxDist(abs), limit = n - i, ro = 4 * i;
      ni = i; ic = insCode(insAt[i]!); insBits = INS_BITS[ic]!;
      // The last distances, at every length they reach.
      for (let k = 0; k < 16; k++) {
        const d = shortValue(k, ring, ro);
        if (d <= 0 || d > max) continue;
        const l = this.#matchLen(abs, abs - d, limit);
        if (l < 2) continue;
        if (l >= nice) { relax(l, l, 0, d, k, 0, false); if (i + l > skipUntil) skipUntil = i + l; continue; }
        relax(2, l, 0, d, k, 0, false);
      }
      if (skipUntil > i) continue;
      // The candidates: lengths beyond the one before, at each's distance.
      let lo = 4;
      for (let x = cStart[i]!, end = cStart[i + 1]!; x < end; x++) {
        const L = cLen[x]!, d = cDist[x]!, copy = cCopy[x]!;
        if (copy) {
          const [code, , nb] = this.#longCode(d);
          relax(L, L, copy, d, code, nb, true);
          continue;
        }
        const sc = shortCode(d, ring, ro);
        let code: number, nb: number;
        if (sc >= 0) { code = sc; nb = 0; } else { const lc = this.#longCode(d); code = lc[0]; nb = lc[2]; }
        if (L >= nice) { relax(L, L, 0, d, code, nb, false); skipUntil = i + L; break; }
        relax(lo, L, 0, d, code, nb, false);
        lo = L + 1;
      }
    }
    return { cost, from, copyAt, distAt, dictAt };
  }
  /** Commands along the path; with `real`, recorded (last distances updated), else counted for a model. */
  #commandsOf(path: Path, real: boolean): { c: Commands; cmds: Uint32Array; dist: Uint32Array; lits: Uint8Array } {
    let j = path.from.length - 1;
    const steps: number[] = [];
    while (j > 0) { steps.push(j); j = path.from[j]!; }
    steps.reverse();
    const c = new Commands();
    const cmds = new Uint32Array(704), dist = new Uint32Array(this.#distAlphabet()), lits = new Uint8Array(path.from.length - 1);
    const saved = this.#ring.slice();
    let at = 0, ins = 0;
    for (const j2 of steps) {
      if (path.copyAt[j2] === 0) { lits[at] = 1; ins++; at = j2; continue; }
      this.#command(c, ins, path.copyAt[j2]!, j2 - at, path.distAt[j2]!, path.dictAt[j2] === 1);
      ins = 0;
      at = j2;
    }
    if (ins) this.#command(c, ins, 0, 0, 0, false);
    if (!real) {
      this.#ring = saved;
      for (let k = 0; k < c.length; k++) {
        const ic = insCode(c.ins[k]!), copy = c.copy[k]!, cc = copy ? copyCode(copy) : 2, dc = c.dcode[k]!;
        const implicit = dc <= 0 && ic < 8 && cc < 16;
        cmds[cmdSymbol(ic, cc, implicit)]!++;
        if (!implicit && dc >= 0) dist[dc]!++;
      }
    }
    return { c, cmds, dist, lits };
  }

  // ---- writing a compressed meta-block ----
  #writeCompressed(c: Commands, s: number, e: number, last: boolean): void {
    const w = this.#w, n = e - s, q = this.#q, buf = this.#buf, base = this.#base;
    w.put(last ? 1 : 0, 1);
    if (last) w.put(0, 1);
    const nib = n - 1 < 1 << 16 ? 4 : n - 1 < 1 << 20 ? 5 : 6;
    w.put(nib - 4, 2);
    for (let i = 0; i < nib; i++) w.put(((n - 1) >>> (4 * i)) & 15, 4);
    if (!last) w.put(0, 1);
    // The three sequences of symbols.
    const nc = c.length;
    const cmdSym = new Uint16Array(nc), implicitAt = new Uint8Array(nc);
    let nlit = 0, ndist = 0;
    for (let k = 0; k < nc; k++) {
      nlit += c.ins[k]!;
      const ic = insCode(c.ins[k]!), copy = c.copy[k]!, dc = c.dcode[k]!;
      const cc = copy ? copyCode(copy) : 2;
      const implicit = dc <= 0 && ic < 8 && cc < 16;
      cmdSym[k] = cmdSymbol(ic, cc, implicit);
      implicitAt[k] = implicit ? 1 : 0;
      if (!implicit && dc >= 0) ndist++;
    }
    const litPos = new Int32Array(nlit), litSym = new Uint8Array(nlit), distSym = new Uint16Array(ndist), distCtx = new Uint8Array(ndist);
    {
      let p = s, li = 0, di = 0;
      for (let k = 0; k < nc; k++) {
        for (let x = 0; x < c.ins[k]!; x++) { litPos[li] = p; litSym[li++] = buf[p - base]!; p++; }
        if (!implicitAt[k] && c.dcode[k]! >= 0) { distSym[di] = c.dcode[k]!; const cp = c.copy[k]!; distCtx[di++] = cp > 4 ? 3 : cp - 2; }
        p += c.out[k]!;
      }
    }
    // Blocks.
    const big = q >= 10;
    const litB = big ? split(litSym, 256, 544, 48, 28.1, q >= 11 ? 6 : 3) : oneBlock(nlit);
    const cmdB = big ? split(cmdSym, 704, 530, 32, 13.5, q >= 11 ? 6 : 3) : oneBlock(nc);
    const distB = big ? split(distSym, this.#distAlphabet(), 544, 32, 14.6, q >= 11 ? 6 : 3) : oneBlock(ndist);
    // Literal context modes and the literal context map.
    const L = luts();
    const nlt = litB.ntypes, modes = new Uint8Array(nlt);
    const ctxOn = q >= 5 && !this.#noLitCtx && nlit > 64;
    const ctxOf = new Uint8Array(nlit);
    if (ctxOn) {
      for (let t = 0; t < nlt; t++) {
        if (this.#mode === 1) { modes[t] = 2; continue; }
        let bestCost = Infinity;
        for (let m = 0; m < 4; m++) {
          const lut = L[m]!, h = new Uint32Array(64 * 256);
          for (let i = 0; i < nlit; i++) {
            if (litB.ids[i] !== t) continue;
            h[this.#ctx(litPos[i]!, lut) * 256 + litSym[i]!]!++;
          }
          let cost = 0;
          for (let x = 0; x < 64; x++) cost += histCost(h.subarray(x * 256, x * 256 + 256), 256, 8);
          if (cost < bestCost - 1) { bestCost = cost; modes[t] = m; }
        }
      }
      for (let i = 0; i < nlit; i++) ctxOf[i] = this.#ctx(litPos[i]!, L[modes[litB.ids[i]!]!]!);
    }
    let litMap: Uint8Array, nLitTrees: number, litTrees: Uint32Array[];
    if (!ctxOn) {
      litMap = new Uint8Array(64 * nlt);
      for (let t = 0; t < nlt; t++) litMap.fill(t, 64 * t, 64 * t + 64);
      nLitTrees = nlt;
      litTrees = [];
      for (let t = 0; t < nlt; t++) litTrees.push(new Uint32Array(256));
      for (let i = 0; i < nlit; i++) litTrees[litB.ids[i]!]![litSym[i]!]!++;
    } else {
      const hs: Uint32Array[] = [];
      for (let x = 0; x < 64 * nlt; x++) hs.push(new Uint32Array(256));
      for (let i = 0; i < nlit; i++) hs[litB.ids[i]! * 64 + ctxOf[i]!]![litSym[i]!]!++;
      // Each type's contexts first, then all the clusters together.
      const per = this.#p.ctx;
      const firsts: Uint32Array[] = [], firstOf = new Int32Array(64 * nlt);
      for (let t = 0; t < nlt; t++) {
        const cl = cluster(hs.slice(64 * t, 64 * t + 64), 256, per);
        for (let x = 0; x < 64; x++) firstOf[64 * t + x] = firsts.length + cl.assign[x]!;
        for (const h of cl.out) firsts.push(h);
      }
      const all = nlt > 1 ? cluster(firsts, 256, 256) : { assign: Int32Array.from(firsts, (_, i) => i), count: firsts.length, out: firsts };
      litMap = new Uint8Array(64 * nlt);
      for (let x = 0; x < 64 * nlt; x++) litMap[x] = all.assign[firstOf[x]!]!;
      nLitTrees = all.count;
      litTrees = [];
      for (let t = 0; t < nLitTrees; t++) litTrees.push(new Uint32Array(256));
      for (let i = 0; i < nlit; i++) litTrees[litMap[litB.ids[i]! * 64 + ctxOf[i]!]!]![litSym[i]!]!++;
    }
    // The distance context map.
    const dsize = this.#distAlphabet(), ndt = distB.ntypes;
    let distMap: Uint8Array, nDistTrees: number;
    if (big && ndist > 32) {
      const hs: Uint32Array[] = [];
      for (let x = 0; x < 4 * ndt; x++) hs.push(new Uint32Array(dsize));
      for (let i = 0; i < ndist; i++) hs[distB.ids[i]! * 4 + distCtx[i]!]![distSym[i]!]!++;
      const cl = cluster(hs, dsize, 256);
      distMap = Uint8Array.from(cl.assign);
      nDistTrees = cl.count;
    } else {
      distMap = new Uint8Array(4 * ndt);
      for (let t = 0; t < ndt; t++) distMap.fill(t, 4 * t, 4 * t + 4);
      nDistTrees = ndt;
    }
    const distTrees: Uint32Array[] = [];
    for (let t = 0; t < nDistTrees; t++) distTrees.push(new Uint32Array(dsize));
    for (let i = 0; i < ndist; i++) distTrees[distMap[distB.ids[i]! * 4 + distCtx[i]!]!]![distSym[i]!]!++;
    const cmdTrees: Uint32Array[] = [];
    for (let t = 0; t < cmdB.ntypes; t++) cmdTrees.push(new Uint32Array(704));
    for (let k = 0; k < nc; k++) cmdTrees[cmdB.ids[k]!]![cmdSym[k]!]!++;
    // The header.
    const ls = new Switcher(litB), cs = new Switcher(cmdB), ds = new Switcher(distB);
    ls.header(w); cs.header(w); ds.header(w);
    w.put(this.#npostfix, 2);
    w.put(this.#ndirect >> this.#npostfix, 4);
    for (let t = 0; t < nlt; t++) w.put(modes[t]!, 2);
    writeContextMap(w, litMap, nLitTrees);
    writeContextMap(w, distMap, nDistTrees);
    const lc = litTrees.map((h) => buildCode(h, 256)), cc = cmdTrees.map((h) => buildCode(h, 704)), dcs = distTrees.map((h) => buildCode(h, dsize));
    for (const x of lc) writeCode(w, x, 256);
    for (const x of cc) writeCode(w, x, 704);
    for (const x of dcs) writeCode(w, x, dsize);
    // The data.
    let li = 0, di = 0;
    for (let k = 0; k < nc; k++) {
      cs.next(w);
      const sym = cmdSym[k]!, code = cc[cmdB.ids[k]!]!;
      w.put(code.codes[sym]!, code.lens[sym]!);
      const ins = c.ins[k]!, ic = insCode(ins), copy = c.copy[k]!;
      const ib = INS_BITS[ic]!, iv = ins - INS_BASE[ic]!;
      if (ib > 16) { w.put(iv & 0xffff, 16); w.put(iv >>> 16, ib - 16); } else if (ib) w.put(iv, ib);
      const ccode = copy ? copyCode(copy) : 2, cb = COPY_BITS[ccode]!, cv = copy ? copy - COPY_BASE[ccode]! : 0;
      if (cb > 16) { w.put(cv & 0xffff, 16); w.put(cv >>> 16, cb - 16); } else if (cb) w.put(cv, cb);
      for (let x = 0; x < ins; x++, li++) {
        ls.next(w);
        const tree = lc[litMap[litB.ids[li]! * 64 + ctxOf[li]!]!]!, b = litSym[li]!;
        w.put(tree.codes[b]!, tree.lens[b]!);
      }
      if (!implicitAt[k] && c.dcode[k]! >= 0) {
        ds.next(w);
        const tree = dcs[distMap[distB.ids[di]! * 4 + distCtx[di]!]!]!, d = distSym[di]!;
        w.put(tree.codes[d]!, tree.lens[d]!);
        const nb = c.dnb[k]!, ev = c.dext[k]!;
        if (nb > 16) { w.put(ev & 0xffff, 16); w.put(ev >>> 16, nb - 16); } else if (nb) w.put(ev, nb);
        di++;
      }
    }
  }
}

interface Path { cost: Float64Array; from: Int32Array; copyAt: Int32Array; distAt: Int32Array; dictAt: Uint8Array }

/** Costs in bits of each command and distance symbol, for the shortest-path parse. */
class Model {
  cmd: Float32Array;
  dist: Float32Array;
  constructor(cmd: Float32Array, dist: Float32Array) { this.cmd = cmd; this.dist = dist; }
  static initial(dsize: number): Model {
    const cmd = new Float32Array(704), dist = new Float32Array(dsize);
    for (let i = 0; i < 704; i++) cmd[i] = Math.log2(11 + i);
    for (let i = 0; i < dsize; i++) dist[i] = Math.log2(20 + i);
    return new Model(cmd, dist);
  }
  static of(cmds: Uint32Array, dist: Uint32Array, dsize: number): Model {
    const f = (h: Uint32Array, size: number) => {
      const out = new Float32Array(size);
      let t = 0;
      for (let i = 0; i < size; i++) t += h[i]!;
      const lt = Math.log2(t + 1);
      for (let i = 0; i < size; i++) out[i] = h[i] ? lt - Math.log2(h[i]!) : lt + 2;
      return out;
    };
    return new Model(f(cmds, 704), f(dist, dsize));
  }
}

/** One call: the whole of `data` as a Brotli stream. */
export function brotliCompress(data: Uint8Array, params: Partial<BrotliParams> = {}): Uint8Array {
  const parts = new BrotliEncoder({ sizeHint: data.length, ...params }).push(data, OP_FINISH);
  if (parts.length === 1) return parts[0]!;
  const out = new Uint8Array(parts.reduce((a, b) => a + b.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
