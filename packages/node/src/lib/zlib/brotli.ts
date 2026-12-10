// Brotli (RFC 7932) decoding, complete and resumable as the inflater is: each step (a meta-block's header, a block
// switch, a command, a literal, a copy) either completes or waits for more input. The encoder is brotli-encode.ts,
// which shares the dictionary, its transforms and the tables kept here.
import { BitInput, ZlibError, buildTable } from "./inflate.ts";
import { DICTIONARY_DEFLATED } from "./brotli-dictionary.ts";
import { Inflater } from "./inflate.ts";

const NEED = Symbol("need input");
/** Node says only "Decompression failed"; what was wrong is kept as the error's `reason`. */
const fail = (what: string) => Object.assign(new ZlibError("Decompression failed", -3, "ERR__ERROR_FORMAT"), { reason: what });

// ---- the static dictionary and its transforms ----
let DICT: Uint8Array | null = null;
export function dictionary(): Uint8Array {
  if (DICT) return DICT;
  const bin = atob(DICTIONARY_DEFLATED);
  const z = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) z[i] = bin.charCodeAt(i);
  const inf = new Inflater();
  inf.push(z.subarray(2));
  inf.run();
  DICT = inf.take();
  return DICT;
}
export const NDBITS = [0, 0, 0, 0, 10, 10, 11, 11, 10, 10, 10, 10, 10, 9, 9, 8, 7, 7, 8, 7, 7, 6, 6, 5, 5];
export const DOFFSET = [0, 0, 0, 0, 0, 4096, 9216, 21504, 35840, 44032, 53248, 63488, 74752, 87040, 93696, 100864, 104704, 106752, 108928, 113536, 115968, 118528, 119872, 121280, 122016];
// [prefix, transform, suffix]: 0 identity, 1-9 omit the last n, 10 upper-case the first, 11 upper-case all, 12-20 omit the first n - 11.
export const TRANSFORMS: [string, number, string][] = [["", 0, ""], ["", 0, " "], [" ", 0, " "], ["", 12, ""], ["", 10, " "], ["", 0, " the "], [" ", 0, ""], ["s ", 0, " "], ["", 0, " of "], ["", 10, ""], ["", 0, " and "], ["", 13, ""], ["", 1, ""], [", ", 0, " "], ["", 0, ", "], [" ", 10, " "], ["", 0, " in "], ["", 0, " to "], ["e ", 0, " "], ["", 0, "\""], ["", 0, "."], ["", 0, "\">"], ["", 0, "\n"], ["", 3, ""], ["", 0, "]"], ["", 0, " for "], ["", 14, ""], ["", 2, ""], ["", 0, " a "], ["", 0, " that "], [" ", 10, ""], ["", 0, ". "], [".", 0, ""], [" ", 0, ", "], ["", 15, ""], ["", 0, " with "], ["", 0, "'"], ["", 0, " from "], ["", 0, " by "], ["", 16, ""], ["", 17, ""], [" the ", 0, ""], ["", 4, ""], ["", 0, ". The "], ["", 11, ""], ["", 0, " on "], ["", 0, " as "], ["", 0, " is "], ["", 7, ""], ["", 1, "ing "], ["", 0, "\n\t"], ["", 0, ":"], [" ", 0, ". "], ["", 0, "ed "], ["", 20, ""], ["", 18, ""], ["", 6, ""], ["", 0, "("], ["", 10, ", "], ["", 8, ""], ["", 0, " at "], ["", 0, "ly "], [" the ", 0, " of "], ["", 5, ""], ["", 9, ""], [" ", 10, ", "], ["", 10, "\""], [".", 0, "("], ["", 11, " "], ["", 10, "\">"], ["", 0, "=\""], [" ", 0, "."], [".com/", 0, ""], [" the ", 0, " of the "], ["", 10, "'"], ["", 0, ". This "], ["", 0, ","], [".", 0, " "], ["", 10, "("], ["", 10, "."], ["", 0, " not "], [" ", 0, "=\""], ["", 0, "er "], [" ", 11, " "], ["", 0, "al "], [" ", 11, ""], ["", 0, "='"], ["", 11, "\""], ["", 10, ". "], [" ", 0, "("], ["", 0, "ful "], [" ", 10, ". "], ["", 0, "ive "], ["", 0, "less "], ["", 11, "'"], ["", 0, "est "], [" ", 10, "."], ["", 11, "\">"], [" ", 0, "='"], ["", 10, ","], ["", 0, "ize "], ["", 11, "."], ["\xc2\xa0", 0, ""], [" ", 0, ","], ["", 10, "=\""], ["", 11, "=\""], ["", 0, "ous "], ["", 11, ", "], ["", 10, "='"], [" ", 10, ","], [" ", 11, "=\""], [" ", 11, ", "], ["", 11, ","], ["", 11, "("], ["", 11, ". "], [" ", 11, "."], ["", 11, "='"], [" ", 11, ". "], [" ", 10, "=\""], [" ", 11, "='"], [" ", 10, "='"]];
const latin = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
/** Upper-cases the UTF-8 character at `i` as Brotli does; how many bytes it took. */
function upper(w: Uint8Array, i: number): number {
  if (w[i]! < 0xc0) { if (w[i]! >= 97 && w[i]! <= 122) w[i]! ^= 32; return 1; }
  if (w[i]! < 0xe0) { if (i + 1 < w.length) w[i + 1]! ^= 32; return 2; }
  if (i + 2 < w.length) w[i + 2]! ^= 5;
  return 3;
}
export function transform(word: Uint8Array, id: number): Uint8Array {
  const [prefix, type, suffix] = TRANSFORMS[id]!;
  let w = word;
  if (type >= 1 && type <= 9) w = w.subarray(0, Math.max(0, w.length - type));
  else if (type >= 12) w = w.subarray(Math.min(w.length, type - 11));
  const p = latin(prefix), s = latin(suffix);
  const out = new Uint8Array(p.length + w.length + s.length);
  out.set(p); out.set(w, p.length); out.set(s, p.length + w.length);
  if (type === 10 && w.length) upper(out, p.length);
  else if (type === 11) for (let i = p.length, end = p.length + w.length; i < end;) i += upper(out, i);
  return out;
}

// ---- context lookup (RFC 7932, 7.1) ----
const UTF8_LUT = "AAAAAAAAAAAABAQAAAQAAAAAAAAAAAAAAAAAAAAAAAAIDBAMDBQMEBgcDAwgDCQMLCwsLCwsLCwsLCAgGCgcDAwwNDQ0MDQ0NDA0NDQ0NDA0NDQ0NDA0NDQ0NBgMHAwMDDg8PDw4PDw8ODw8PDw8ODw8PDw8ODw8PDw8GAwcDAAAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAAEAAQABAgMCAwIDAgMCAwIDAgMCAwIDAgMCAwIDAgMCAwIDAgMCAwIDAgMCAwIDAgMCAwIDAgMCAwIDAgMCAwIDAgMCAwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEBAQEBAQEBAQEBAQEBAQICAgICAgICAgIBAQEBAQEBAgICAgICAgICAgICAgICAgICAgICAgICAgIBAQEBAQEDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwEBAQEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI=";
let LUTS: Uint8Array[] | null = null;
export function luts(): Uint8Array[] {
  if (LUTS) return LUTS;
  const lsb = new Uint8Array(512), msb = new Uint8Array(512), signed = new Uint8Array(512);
  const sbits = (x: number) => (x === 0 ? 0 : x < 16 ? 1 : x < 64 ? 2 : x < 128 ? 3 : x < 192 ? 4 : x < 240 ? 5 : x < 255 ? 6 : 7);
  for (let x = 0; x < 256; x++) { lsb[x] = x & 63; msb[x] = x >> 2; signed[x] = sbits(x) << 3; signed[256 + x] = sbits(x); }
  LUTS = [lsb, msb, latin(atob(UTF8_LUT)), signed];
  return LUTS;
}

// ---- the tables of lengths ----
export const BLOCK_BASE = [1, 5, 9, 13, 17, 25, 33, 41, 49, 65, 81, 97, 113, 145, 177, 209, 241, 305, 369, 497, 753, 1265, 2289, 4337, 8433, 16625];
export const BLOCK_BITS = [2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 6, 6, 7, 8, 9, 10, 11, 12, 13, 24];
export const INS_BASE = [0, 1, 2, 3, 4, 5, 6, 8, 10, 14, 18, 26, 34, 50, 66, 98, 130, 194, 322, 578, 1090, 2114, 6210, 22594];
export const INS_BITS = [0, 0, 0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 7, 8, 9, 10, 12, 14, 24];
export const COPY_BASE = [2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 18, 22, 30, 38, 54, 70, 102, 134, 198, 326, 582, 1094, 2118];
export const COPY_BITS = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 7, 8, 9, 10, 24];
// Each 64 commands' insert and copy codes start at these, the first two with the last distance implied.
const CELL_INS = [0, 0, 0, 0, 8, 8, 0, 16, 8, 16, 16];
const CELL_COPY = [0, 8, 0, 8, 0, 8, 16, 0, 16, 8, 16];
export const CL_ORDER = [1, 2, 3, 4, 0, 5, 17, 6, 16, 7, 8, 9, 10, 11, 12, 13, 14, 15];

interface Code { t: Uint16Array; bits: number; single: number }
interface Category { types: number; type: number; prev: number; left: number; typeCode: Code | null; countCode: Code | null }

class Output {
  buf = new Uint8Array(1 << 16);
  len = 0;
  start = 0;
  total = 0;
  readonly keep: number;
  constructor(keep: number) { this.keep = keep; }
  room(n: number): void {
    if (this.len + n <= this.buf.length) return;
    const b = new Uint8Array(Math.max(this.buf.length * 2, this.len + n));
    b.set(this.buf.subarray(0, this.len));
    this.buf = b;
  }
  byte(x: number): void { if (this.len === this.buf.length) this.room(1); this.buf[this.len++] = x; this.total++; }
  take(): Uint8Array {
    const out = this.buf.slice(this.start, this.len);
    if (this.len > 2 * this.keep + 65536) { this.buf.copyWithin(0, this.len - this.keep, this.len); this.len = this.keep; }
    this.start = this.len;
    return out;
  }
  get pending(): number { return this.len - this.start; }
}

export class BrotliDecoder {
  readonly in = new BitInput();
  out: Output | null = null;
  done = false;
  #maxBack = 0;
  #state: "stream" | "meta" | "raw" | "skip" | "cmd" | "insert" | "dist" = "stream";
  #last = false;
  #left = 0;
  #cats: Category[] = [];
  #modes: Uint8Array = new Uint8Array(0);
  #litMap: Uint8Array = new Uint8Array(0);
  #distMap: Uint8Array = new Uint8Array(0);
  #lit: Code[] = [];
  #cmd: Code[] = [];
  #dist: Code[] = [];
  #npostfix = 0;
  #ndirect = 0;
  #rb = [16, 15, 11, 4];
  #rbi = 3;
  #insertLeft = 0;
  #copy = 0;
  #implicit = false;
  push(data: Uint8Array): Uint8Array[] {
    if (data.length) this.in.push(data);
    const chunks: Uint8Array[] = [];
    for (;;) {
      const mark = this.in.pos;
      let need = false;
      try { this.#step(); } catch (e) { if (e !== NEED) throw e; this.in.pos = mark; need = true; }
      if (this.out && (this.out.pending >= 1 << 16 || need || this.done)) { const c = this.out.take(); if (c.length) chunks.push(c); }
      if (need || this.done) return chunks;
    }
  }
  #bits(n: number): number { return this.in.bits(n); }
  #sym(c: Code): number {
    if (c.bits === 0) return c.single;
    const e = c.t[this.in.peek(c.bits)]!;
    const len = e & 15;
    if (len === 0) throw fail("invalid prefix code");
    this.in.need(len);
    this.in.pos += len;
    return e >>> 4;
  }
  #varLen(): number {
    if (!this.#bits(1)) return 1;
    const n = this.#bits(3);
    return n === 0 ? 2 : (1 << n) + this.#bits(n) + 1;
  }
  #prefixCode(size: number): Code {
    const hskip = this.#bits(2);
    const lengths = new Uint8Array(size);
    if (hskip === 1) {
      const nsym = this.#bits(2) + 1, abits = Math.max(1, Math.ceil(Math.log2(size)));
      const syms: number[] = [];
      for (let i = 0; i < nsym; i++) { const s = this.#bits(abits); if (s >= size) throw fail("invalid symbol in a simple prefix code"); syms.push(s); }
      if (new Set(syms).size !== syms.length) throw fail("repeated symbol in a simple prefix code");
      if (nsym === 1) return { t: new Uint16Array(0), bits: 0, single: syms[0]! };
      const lens = nsym === 2 ? [1, 1] : nsym === 3 ? [1, 2, 2] : this.#bits(1) ? [1, 2, 3, 3] : [2, 2, 2, 2];
      syms.forEach((s, i) => { lengths[s] = lens[i]!; });
      return this.#table(lengths, size);
    }
    // The code lengths' own code, its lengths in a fixed variable-length code.
    const cl = new Uint8Array(18);
    let space = 32, num = 0;
    for (let i = hskip; i < 18 && space > 0; i++) {
      let v: number;
      const a = this.#bits(2);
      if (a === 0) v = 0; else if (a === 2) v = 3; else if (a === 1) v = 4;
      else v = this.#bits(1) === 0 ? 2 : this.#bits(1) === 0 ? 1 : 5;
      cl[CL_ORDER[i]!] = v;
      if (v) { space -= 32 >> v; num++; }
    }
    if (num !== 1 && space !== 0) throw fail("invalid code length code");
    const clCode = num === 1 ? { t: new Uint16Array(0), bits: 0, single: cl.findIndex((x) => x > 0) } : this.#table(cl, 18);
    let sym = 0, prev = 8, repeat = 0, repeatLen = 0;
    space = 32768;
    while (sym < size && space > 0) {
      const len = this.#sym(clCode);
      if (len < 16) {
        repeat = 0;
        lengths[sym++] = len;
        if (len) { prev = len; space -= 32768 >> len; }
      } else {
        const extra = len === 16 ? 2 : 3, newLen = len === 16 ? prev : 0;
        if (repeatLen !== newLen) { repeat = 0; repeatLen = newLen; }
        const old = repeat;
        if (repeat > 0) repeat = (repeat - 2) << extra;
        repeat += this.#bits(extra) + 3;
        const delta = repeat - old;
        if (sym + delta > size) throw fail("invalid code length repeat");
        lengths.fill(repeatLen, sym, sym + delta);
        sym += delta;
        if (repeatLen) space -= delta << (15 - repeatLen);
      }
    }
    if (space !== 0) throw fail("invalid prefix code space");
    return this.#table(lengths, size);
  }
  #table(lengths: Uint8Array, size: number): Code {
    const t = buildTable(lengths, size, "Brotli prefix code");
    return { t: t.t, bits: t.bits, single: 0 };
  }
  #contextMap(size: number, trees: number): Uint8Array {
    const map = new Uint8Array(size);
    if (trees < 2) return map;
    const rlemax = this.#bits(1) ? this.#bits(4) + 1 : 0;
    const code = this.#prefixCode(trees + rlemax);
    for (let i = 0; i < size;) {
      const s = this.#sym(code);
      if (s === 0) map[i++] = 0;
      else if (s <= rlemax) {
        const reps = (1 << s) + this.#bits(s);
        if (i + reps > size) throw fail("invalid context map repeat");
        i += reps;
      } else map[i++] = s - rlemax;
    }
    if (this.#bits(1)) {
      const mtf = Array.from({ length: 256 }, (_, k) => k);
      for (let i = 0; i < size; i++) { const v = map[i]!, x = mtf[v]!; map[i] = x; if (v) { mtf.splice(v, 1); mtf.unshift(x); } }
    }
    return map;
  }
  #blockCount(c: Category): number {
    const s = this.#sym(c.countCode!);
    return BLOCK_BASE[s]! + this.#bits(BLOCK_BITS[s]!);
  }
  #switch(c: Category): void {
    const s = this.#sym(c.typeCode!);
    let t = s === 0 ? c.prev : s === 1 ? c.type + 1 : s - 2;
    if (t >= c.types) t -= c.types;
    const left = this.#blockCount(c);
    c.prev = c.type; c.type = t; c.left = left;
  }
  #step(): void {
    const I = this.in;
    switch (this.#state) {
      case "stream": {
        let wbits = 16;
        if (this.#bits(1)) {
          const n = this.#bits(3);
          if (n) wbits = 17 + n;
          else { const m = this.#bits(3); if (m === 1) throw fail("large windows are not supported"); wbits = m ? 8 + m : 17; }
        }
        this.#maxBack = (1 << wbits) - 16;
        this.out = new Output(1 << wbits);
        this.#state = "meta";
        return;
      }
      case "meta": {
        if (this.#last) { this.done = true; return; }
        const last = this.#bits(1);
        if (last && this.#bits(1)) { I.align(); this.done = true; return; }
        const nib = this.#bits(2);
        if (nib === 3) {
          if (this.#bits(1)) throw fail("reserved bit set");
          const nbytes = this.#bits(2);
          let skip = 0;
          for (let i = 0; i < nbytes; i++) { const b = this.#bits(8); if (i + 1 === nbytes && nbytes > 1 && b === 0) throw fail("exuberant meta nibble"); skip |= b << (8 * i); }
          this.#left = nbytes ? skip + 1 : 0;
          I.align();
          this.#last = !!last;
          this.#state = this.#left ? "skip" : "meta";
          return;
        }
        const nibbles = nib + 4;
        let mlen = 0;
        for (let i = 0; i < nibbles; i++) { const v = this.#bits(4); if (i + 1 === nibbles && nibbles > 4 && v === 0) throw fail("exuberant nibble"); mlen += v * 2 ** (4 * i); }
        mlen += 1;
        if (!last && this.#bits(1)) {
          I.align();
          this.#left = mlen;
          this.#state = "raw";
          return;
        }
        // A compressed meta-block's header, read whole.
        const cats: Category[] = [];
        for (let k = 0; k < 3; k++) {
          const types = this.#varLen();
          const c: Category = { types, type: 0, prev: 1, left: 1 << 24, typeCode: null, countCode: null };
          if (types >= 2) { c.typeCode = this.#prefixCode(types + 2); c.countCode = this.#prefixCode(26); c.left = this.#blockCount(c); }
          cats.push(c);
        }
        const npostfix = this.#bits(2), ndirect = this.#bits(4) << npostfix;
        const modes = new Uint8Array(cats[0]!.types);
        for (let i = 0; i < modes.length; i++) modes[i] = this.#bits(2);
        const nl = this.#varLen(), litMap = this.#contextMap(64 * cats[0]!.types, nl);
        const nd = this.#varLen(), distMap = this.#contextMap(4 * cats[2]!.types, nd);
        const lit: Code[] = [], cmd: Code[] = [], dist: Code[] = [];
        for (let i = 0; i < nl; i++) lit.push(this.#prefixCode(256));
        for (let i = 0; i < cats[1]!.types; i++) cmd.push(this.#prefixCode(704));
        const dsize = 16 + ndirect + (48 << npostfix);
        for (let i = 0; i < nd; i++) dist.push(this.#prefixCode(dsize));
        this.#cats = cats; this.#modes = modes; this.#litMap = litMap; this.#distMap = distMap;
        this.#lit = lit; this.#cmd = cmd; this.#dist = dist; this.#npostfix = npostfix; this.#ndirect = ndirect;
        this.#left = mlen;
        this.#last = !!last;
        this.#state = "cmd";
        return;
      }
      case "raw": case "skip": {
        I.align();
        const avail = I.data.length - (I.pos >>> 3);
        if (avail === 0) throw NEED;
        const n = Math.min(avail, this.#left);
        const b = I.bytes(n);
        if (this.#state === "raw") { const O = this.out!; O.room(n); O.buf.set(b, O.len); O.len += n; O.total += n; }
        this.#left -= n;
        if (this.#left === 0) this.#state = "meta";
        return;
      }
      case "cmd": {
        const c = this.#cats[1]!;
        if (c.left === 0) { this.#switch(c); return; }
        const code = this.#sym(this.#cmd[c.type]!);
        const cell = code >> 6;
        const ic = CELL_INS[cell]! + ((code >> 3) & 7), cc = CELL_COPY[cell]! + (code & 7);
        const ins = INS_BASE[ic]! + this.#bits(INS_BITS[ic]!);
        const copy = COPY_BASE[cc]! + this.#bits(COPY_BITS[cc]!);
        c.left--;
        this.#insertLeft = ins;
        this.#copy = copy;
        this.#implicit = cell < 2;
        this.#state = ins ? "insert" : "dist";
        if (!ins) this.#afterInsert();
        return;
      }
      case "insert": {
        const c = this.#cats[0]!;
        if (c.left === 0) { this.#switch(c); return; }
        const O = this.out!;
        const p1 = O.len > 0 ? O.buf[O.len - 1]! : 0, p2 = O.len > 1 ? O.buf[O.len - 2]! : 0;
        const lut = luts()[this.#modes[c.type]!]!;
        const ctx = lut[p1]! | lut[256 + p2]!;
        const lit = this.#sym(this.#lit[this.#litMap[64 * c.type + ctx]!]!);
        c.left--;
        O.byte(lit);
        this.#left--;
        this.#insertLeft--;
        if (this.#left === 0) { if (this.#insertLeft) throw fail("insert past the meta-block's end"); this.#state = "meta"; return; }
        if (this.#insertLeft === 0) this.#afterInsert();
        return;
      }
      case "dist": {
        const O = this.out!;
        let d: number, dcode = 0;
        if (this.#implicit) d = this.#rb[this.#rbi]!;
        else {
          const c = this.#cats[2]!;
          if (c.left === 0) { this.#switch(c); return; }
          const ctx = this.#copy > 4 ? 3 : this.#copy - 2;
          dcode = this.#sym(this.#dist[this.#distMap[4 * c.type + ctx]!]!);
          d = this.#distance(dcode);
          c.left--;
        }
        const max = Math.min(this.#maxBack, O.total);
        const len = this.#copy;
        if (d > max) {
          if (len < 4 || len > 24) throw fail("invalid dictionary reference");
          const id = d - max - 1, nb = NDBITS[len]!;
          const index = id & ((1 << nb) - 1), t = id >>> nb;
          if (t >= TRANSFORMS.length) throw fail("invalid dictionary transform");
          const word = dictionary().subarray(DOFFSET[len]! + index * len, DOFFSET[len]! + (index + 1) * len);
          const w = transform(word, t);
          if (w.length > this.#left) throw fail("dictionary word past the meta-block's end");
          O.room(w.length);
          O.buf.set(w, O.len); O.len += w.length; O.total += w.length;
          this.#left -= w.length;
        } else {
          if (len > this.#left) throw fail("copy past the meta-block's end");
          if (dcode !== 0 && !this.#implicit) { this.#rbi = (this.#rbi + 1) & 3; this.#rb[this.#rbi] = d; }
          O.room(len);
          const b = O.buf;
          let from = O.len - d;
          for (let i = 0; i < len; i++) b[O.len++] = b[from++]!;
          O.total += len;
          this.#left -= len;
        }
        this.#state = this.#left === 0 ? "meta" : "cmd";
        return;
      }
    }
  }
  #afterInsert(): void { this.#state = this.#left === 0 ? "meta" : "dist"; }
  #distance(code: number): number {
    const rb = this.#rb, i = this.#rbi;
    if (code < 16) {
      const last = rb[i]!, second = rb[(i + 3) & 3]!;
      const d = code < 4 ? rb[(i - code + 4) & 3]! : code < 10 ? last + [-1, 1, -2, 2, -3, 3][code - 4]! : second + [-1, 1, -2, 2, -3, 3][code - 10]!;
      if (d <= 0) throw fail("invalid distance");
      return d;
    }
    if (code < 16 + this.#ndirect) return code - 15;
    const x = code - this.#ndirect - 16, np = this.#npostfix;
    const nbits = 1 + (x >> (np + 1)), hcode = x >> np, lcode = x & ((1 << np) - 1);
    const offset = ((2 + (hcode & 1)) << nbits) - 4;
    return ((offset + this.#bits(nbits)) << np) + lcode + this.#ndirect + 1;
  }
}

