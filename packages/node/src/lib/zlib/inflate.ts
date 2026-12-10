// DEFLATE decoding (RFC 1951), resumable: input may arrive in pieces of any size, and decoding stops where the input
// does and goes on when more comes. Each step (a block's header, a literal, a match) either completes or is undone
// and waits for more input: the only state between pieces is the bit position and the block being decoded.

export class ZlibError extends Error {
  readonly errno: number;
  readonly code: string;
  constructor(message: string, errno = -3, code = "Z_DATA_ERROR") { super(message); this.errno = errno; this.code = code; }
}
const NEED = Symbol("need input");

/** A decoding table for canonical Huffman codes: indexed by the next `bits` bits (as read, least significant first). */
interface Table { t: Uint16Array; bits: number }
export function buildTable(lengths: Uint8Array, n: number, what: string): Table {
  const count = new Uint16Array(16);
  let max = 0;
  for (let i = 0; i < n; i++) { count[lengths[i]!]!++; if (lengths[i]! > max) max = lengths[i]!; }
  count[0] = 0;
  let left = 1;
  for (let len = 1; len <= 15; len++) { left = left * 2 - count[len]!; if (left < 0) throw new ZlibError(`invalid ${what} set`); }
  const next = new Uint16Array(16);
  for (let len = 1, code = 0; len <= 15; len++) { code = (code + count[len - 1]!) << 1; next[len] = code; }
  const bits = Math.max(max, 1), size = 1 << bits;
  const t = new Uint16Array(size);
  for (let s = 0; s < n; s++) {
    const len = lengths[s]!;
    if (!len) continue;
    let code = next[len]!++, rev = 0;
    for (let i = 0; i < len; i++) { rev = (rev << 1) | (code & 1); code >>= 1; }
    for (let i = rev; i < size; i += 1 << len) t[i] = (s << 4) | len;
  }
  return { t, bits };
}

const LBASE = new Uint16Array([3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258]);
const LEXT = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0]);
const DBASE = new Uint16Array([1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577]);
const DEXT = new Uint8Array([0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13]);
const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
export { LBASE, LEXT, DBASE, DEXT, ORDER };
let FIXED: [Table, Table] | null = null;
function fixed(): [Table, Table] {
  if (FIXED) return FIXED;
  const l = new Uint8Array(288);
  l.fill(8, 0, 144); l.fill(9, 144, 256); l.fill(7, 256, 280); l.fill(8, 280, 288);
  FIXED = [buildTable(l, 288, "literal/lengths"), buildTable(new Uint8Array(30).fill(5), 30, "distances")];
  return FIXED;
}

/** Bits read from a byte array, least significant first, at an absolute bit position. */
export class BitInput {
  data = new Uint8Array(0);
  pos = 0;
  push(more: Uint8Array): void {
    const start = this.pos >>> 3;
    const rest = this.data.length - start;
    const d = new Uint8Array(rest + more.length);
    d.set(this.data.subarray(start));
    d.set(more, rest);
    this.data = d;
    this.pos &= 7;
  }
  get bitsLeft(): number { return this.data.length * 8 - this.pos; }
  need(n: number): void { if (this.pos + n > this.data.length * 8) throw NEED; }
  peek(n: number): number {
    const d = this.data, p = this.pos >>> 3;
    const v = (d[p]! | (d[p + 1]! << 8) | (d[p + 2]! << 16) | (d[p + 3]! << 24)) >>> (this.pos & 7);
    return v & ((1 << n) - 1);
  }
  bits(n: number): number { if (n === 0) return 0; this.need(n); const v = this.peek(n); this.pos += n; return v; }
  sym(t: Table): number {
    const e = t.t[this.peek(t.bits)]!;
    const len = e & 15;
    if (len === 0) throw new ZlibError("invalid code");
    this.need(len);
    this.pos += len;
    return e >>> 4;
  }
  align(): void { this.pos = (this.pos + 7) & ~7; }
  /** Whole bytes from here (after aligning), or NEED. */
  bytes(n: number): Uint8Array {
    this.align();
    const p = this.pos >>> 3;
    if (p + n > this.data.length) throw NEED;
    this.pos += n * 8;
    return this.data.subarray(p, p + n);
  }
}

/** The output: everything not yet handed out, after the last 32 KiB that matches may refer back to. */
class Output {
  buf = new Uint8Array(1 << 16);
  len = 0;
  start = 0;
  room(n: number): void {
    if (this.len + n <= this.buf.length) return;
    const b = new Uint8Array(Math.max(this.buf.length * 2, this.len + n));
    b.set(this.buf.subarray(0, this.len));
    this.buf = b;
  }
  take(): Uint8Array {
    const out = this.buf.slice(this.start, this.len);
    if (this.len > 1 << 17) { this.buf.copyWithin(0, this.len - 32768, this.len); this.len = 32768; }
    this.start = this.len;
    return out;
  }
  get pending(): number { return this.len - this.start; }
}

export class Inflater {
  readonly in = new BitInput();
  readonly out = new Output();
  state: "header" | "stored" | "codes" | "done" = "header";
  last = false;
  storedLeft = 0;
  lit: Table | null = null;
  dist: Table | null = null;
  /** Primes the window with a preset dictionary. */
  setDictionary(dict: Uint8Array): void {
    this.out.room(dict.length);
    this.out.buf.set(dict, this.out.len);
    this.out.len += dict.length;
    this.out.start = this.out.len;
  }
  push(data: Uint8Array): void { if (data.length) this.in.push(data); }
  /** Decodes what it can (stopping once `limit` bytes are ready); true once the last block has ended. */
  run(limit = Infinity): boolean {
    const I = this.in, O = this.out;
    while (this.state !== "done" && O.pending < limit) {
      const mark = I.pos;
      try {
        if (this.state === "header") this.#header();
        else if (this.state === "stored") {
          I.align();
          const avail = (I.data.length - (I.pos >>> 3));
          const n = Math.min(avail, this.storedLeft, Math.max(1, limit - O.pending));
          if (n === 0) { if (this.storedLeft === 0) this.state = this.last ? "done" : "header"; else throw NEED; continue; }
          const b = I.bytes(n);
          O.room(n);
          O.buf.set(b, O.len);
          O.len += n;
          this.storedLeft -= n;
          if (this.storedLeft === 0) this.state = this.last ? "done" : "header";
        } else if (this.#codes(limit) === NEED) return false;
      } catch (e) {
        if (e !== NEED) throw e;
        I.pos = mark;
        return false;
      }
    }
    return this.state === "done";
  }
  #header(): void {
    const I = this.in;
    const last = I.bits(1), type = I.bits(2);
    if (type === 0) {
      const b = I.bytes(4);
      const len = b[0]! | (b[1]! << 8), nlen = b[2]! | (b[3]! << 8);
      if (len !== (~nlen & 0xffff)) throw new ZlibError("invalid stored block lengths");
      this.storedLeft = len;
      this.state = "stored";
    } else if (type === 1) {
      [this.lit, this.dist] = fixed();
      this.state = "codes";
    } else if (type === 2) {
      const nlen = I.bits(5) + 257, ndist = I.bits(5) + 1, ncode = I.bits(4) + 4;
      if (nlen > 286 || ndist > 30) throw new ZlibError("too many length or distance symbols");
      const cl = new Uint8Array(19);
      for (let i = 0; i < ncode; i++) cl[ORDER[i]!] = I.bits(3);
      const ct = buildTable(cl, 19, "code lengths");
      const lengths = new Uint8Array(nlen + ndist);
      for (let i = 0; i < nlen + ndist;) {
        const s = I.sym(ct);
        if (s < 16) lengths[i++] = s;
        else {
          let rep: number, v = 0;
          if (s === 16) { if (i === 0) throw new ZlibError("invalid bit length repeat"); v = lengths[i - 1]!; rep = 3 + I.bits(2); }
          else if (s === 17) rep = 3 + I.bits(3);
          else rep = 11 + I.bits(7);
          if (i + rep > nlen + ndist) throw new ZlibError("invalid bit length repeat");
          lengths.fill(v, i, i + rep);
          i += rep;
        }
      }
      if (lengths[256] === 0) throw new ZlibError("invalid code -- missing end-of-block");
      this.lit = buildTable(lengths.subarray(0, nlen), nlen, "literal/lengths");
      this.dist = buildTable(lengths.subarray(nlen), ndist, "distances");
      this.state = "codes";
    } else throw new ZlibError("invalid block type");
    this.last = last === 1;
  }
  #codes(limit: number): typeof NEED | undefined {
    const I = this.in, O = this.out, lit = this.lit!, dist = this.dist!;
    for (;;) {
      if (O.pending >= limit) return undefined;
      const mark = I.pos;
      try {
        const s = I.sym(lit);
        if (s < 256) {
          if (O.len === O.buf.length) O.room(1);
          O.buf[O.len++] = s;
          continue;
        }
        if (s === 256) { this.state = this.last ? "done" : "header"; return undefined; }
        const li = s - 257;
        if (li >= 29) throw new ZlibError("invalid literal/length code");
        const len = LBASE[li]! + I.bits(LEXT[li]!);
        const ds = I.sym(dist);
        if (ds >= 30) throw new ZlibError("invalid distance code");
        const d = DBASE[ds]! + I.bits(DEXT[ds]!);
        if (d > O.len) throw new ZlibError("invalid distance too far back");
        O.room(len);
        const b = O.buf;
        let from = O.len - d;
        if (d >= len) { b.copyWithin(O.len, from, from + len); O.len += len; }
        else for (let i = 0; i < len; i++) b[O.len++] = b[from++]!;
      } catch (e) {
        if (e !== NEED) throw e;
        I.pos = mark;
        return NEED;
      }
    }
  }
  take(): Uint8Array { return this.out.take(); }
  /** The bytes left after the last block (once done). */
  rest(): Uint8Array { this.in.align(); return this.in.data.subarray(this.in.pos >>> 3); }
}
