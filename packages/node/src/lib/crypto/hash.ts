// The hash functions of node:crypto, synchronous as Node's are (WebCrypto's are not): MD5, SHA-1, the SHA-2 family
// (SHA-224, -256, -384, -512, -512/224, -512/256), SHA-3 and SHAKE; and HMAC, PBKDF2, HKDF and scrypt over them.
// The SHA-2 constants are worked out at first use from the primes, as the standard defines them, in exact integers.

/** A running hash: fed with update, read once with digest; copy gives an independent one in the same state. */
export interface HashState {
  readonly blockLen: number;
  readonly outLen: number;
  update(data: Uint8Array): void;
  digest(): Uint8Array;
  copy(): HashState;
}

const rotl = (x: number, n: number) => (x << n) | (x >>> (32 - n));
const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

/** Merkle-Damgard hashes: blocks of 64 or 128 bytes, padded with 0x80, zeros and the length in bits. */
abstract class BlockHash implements HashState {
  readonly buf: Uint8Array;
  pos = 0;
  len = 0;
  readonly blockLen: number;
  readonly outLen: number;
  readonly bigEndian: boolean;
  constructor(blockLen: number, outLen: number, bigEndian: boolean) { this.blockLen = blockLen; this.outLen = outLen; this.bigEndian = bigEndian; this.buf = new Uint8Array(blockLen); }
  abstract block(b: Uint8Array, off: number): void;
  abstract output(): Uint8Array;
  abstract fresh(): BlockHash;
  abstract state(): Int32Array;
  update(data: Uint8Array): void {
    const n = data.length, bl = this.blockLen;
    let i = 0;
    this.len += n;
    if (this.pos > 0) {
      const take = Math.min(bl - this.pos, n);
      this.buf.set(data.subarray(0, take), this.pos);
      this.pos += take;
      i = take;
      if (this.pos < bl) return;
      this.block(this.buf, 0);
      this.pos = 0;
    }
    for (; i + bl <= n; i += bl) this.block(data, i);
    if (i < n) { this.buf.set(data.subarray(i), 0); this.pos = n - i; }
  }
  digest(): Uint8Array {
    const bl = this.blockLen, lenBytes = bl === 128 ? 16 : 8;
    const b = this.buf;
    b[this.pos++] = 0x80;
    if (this.pos > bl - lenBytes) { b.fill(0, this.pos); this.block(b, 0); this.pos = 0; }
    b.fill(0, this.pos);
    const hi = Math.floor(this.len / 0x20000000), lo = (this.len << 3) >>> 0;
    if (this.bigEndian) { put32be(b, bl - 8, hi); put32be(b, bl - 4, lo); } else { put32le(b, bl - 8, lo); put32le(b, bl - 4, hi); }
    this.block(b, 0);
    return this.output();
  }
  copy(): HashState {
    const c = this.fresh();
    c.state().set(this.state());
    c.buf.set(this.buf);
    c.pos = this.pos;
    c.len = this.len;
    return c;
  }
}
const get32be = (b: Uint8Array, i: number) => (b[i]! << 24) | (b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!;
const get32le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16) | (b[i + 3]! << 24);
function put32be(b: Uint8Array, i: number, v: number): void { b[i] = v >>> 24; b[i + 1] = v >>> 16; b[i + 2] = v >>> 8; b[i + 3] = v; }
function put32le(b: Uint8Array, i: number, v: number): void { b[i] = v; b[i + 1] = v >>> 8; b[i + 2] = v >>> 16; b[i + 3] = v >>> 24; }
function words(h: Int32Array, n: number, be: boolean): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 4) {
    const w = h[i >> 2]!;
    if (be) { out[i] = w >>> 24; if (i + 1 < n) out[i + 1] = w >>> 16; if (i + 2 < n) out[i + 2] = w >>> 8; if (i + 3 < n) out[i + 3] = w; }
    else put32le(out, i, w);
  }
  return out;
}

// ---- MD5 ----
let MD5K: Int32Array | null = null;
const MD5S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
class Md5 extends BlockHash {
  h = Int32Array.of(0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476);
  readonly x = new Int32Array(16);
  constructor() { super(64, 16, false); MD5K ??= Int32Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) | 0); }
  fresh(): BlockHash { return new Md5(); }
  state(): Int32Array { return this.h; }
  block(b: Uint8Array, off: number): void {
    const x = this.x, h = this.h, K = MD5K!;
    for (let i = 0; i < 16; i++) x[i] = get32le(b, off + i * 4);
    let a = h[0]!, bb = h[1]!, c = h[2]!, d = h[3]!;
    for (let i = 0; i < 64; i++) {
      let f: number, g: number;
      if (i < 16) { f = (bb & c) | (~bb & d); g = i; }
      else if (i < 32) { f = (d & bb) | (~d & c); g = (5 * i + 1) & 15; }
      else if (i < 48) { f = bb ^ c ^ d; g = (3 * i + 5) & 15; }
      else { f = c ^ (bb | ~d); g = (7 * i) & 15; }
      const t = d;
      d = c;
      c = bb;
      bb = (bb + rotl((a + f + K[i]! + x[g]!) | 0, MD5S[(i >> 4) * 4 + (i & 3)]!)) | 0;
      a = t;
    }
    h[0] = (h[0]! + a) | 0; h[1] = (h[1]! + bb) | 0; h[2] = (h[2]! + c) | 0; h[3] = (h[3]! + d) | 0;
  }
  output(): Uint8Array { return words(this.h, 16, false); }
}

// ---- SHA-1 ----
class Sha1 extends BlockHash {
  h = Int32Array.of(0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476, 0xc3d2e1f0 | 0);
  readonly w = new Int32Array(80);
  constructor() { super(64, 20, true); }
  fresh(): BlockHash { return new Sha1(); }
  state(): Int32Array { return this.h; }
  block(b: Uint8Array, off: number): void {
    const w = this.w, h = this.h;
    for (let i = 0; i < 16; i++) w[i] = get32be(b, off + i * 4);
    for (let i = 16; i < 80; i++) w[i] = rotl(w[i - 3]! ^ w[i - 8]! ^ w[i - 14]! ^ w[i - 16]!, 1);
    let a = h[0]!, bb = h[1]!, c = h[2]!, d = h[3]!, e = h[4]!;
    for (let i = 0; i < 80; i++) {
      const f = i < 20 ? ((bb & c) | (~bb & d)) + 0x5a827999 : i < 40 ? (bb ^ c ^ d) + 0x6ed9eba1 : i < 60 ? ((bb & c) | (bb & d) | (c & d)) + 0x8f1bbcdc : (bb ^ c ^ d) + 0xca62c1d6;
      const t = (rotl(a, 5) + f + e + w[i]!) | 0;
      e = d; d = c; c = rotl(bb, 30); bb = a; a = t;
    }
    h[0] = (h[0]! + a) | 0; h[1] = (h[1]! + bb) | 0; h[2] = (h[2]! + c) | 0; h[3] = (h[3]! + d) | 0; h[4] = (h[4]! + e) | 0;
  }
  output(): Uint8Array { return words(this.h, 20, true); }
}

// ---- the SHA-2 constants, from the primes ----
interface Sha2Constants { k512: Int32Array; k256: Int32Array; iv512: Int32Array; iv384: Int32Array; iv256: Int32Array; iv224: Int32Array }
let SHA2: Sha2Constants | null = null;
function iroot(n: bigint, k: bigint): bigint {
  // The integer k-th root of n, by Newton's method from above.
  let x = 1n << (BigInt(n.toString(2).length) / k + 1n);
  for (;;) {
    const y = ((k - 1n) * x + n / x ** (k - 1n)) / k;
    if (y >= x) return x;
    x = y;
  }
}
function sha2(): Sha2Constants {
  if (SHA2) return SHA2;
  const primes: number[] = [];
  for (let n = 2; primes.length < 80; n++) if (primes.every((p) => n % p !== 0)) primes.push(n);
  /** The first 64 bits of the fractional part of the k-th root of p, as a high and a low word. */
  const frac = (p: number, k: bigint): [number, number] => {
    const root = iroot(BigInt(p) << (64n * k), k);
    const f = root & ((1n << 64n) - 1n);
    return [Number(f >> 32n) | 0, Number(f & 0xffffffffn) | 0];
  };
  const k512 = new Int32Array(160), iv512 = new Int32Array(16), iv384 = new Int32Array(16);
  for (let i = 0; i < 80; i++) [k512[2 * i], k512[2 * i + 1]] = frac(primes[i]!, 3n);
  for (let i = 0; i < 8; i++) { [iv512[2 * i], iv512[2 * i + 1]] = frac(primes[i]!, 2n); [iv384[2 * i], iv384[2 * i + 1]] = frac(primes[i + 8]!, 2n); }
  const k256 = Int32Array.from({ length: 64 }, (_, i) => k512[2 * i]!);
  const iv256 = Int32Array.from({ length: 8 }, (_, i) => iv512[2 * i]!);
  // SHA-224's initial words are the low halves of SHA-384's.
  const iv224 = Int32Array.from({ length: 8 }, (_, i) => iv384[2 * i + 1]!);
  SHA2 = { k512, k256, iv512, iv384, iv256, iv224 };
  return SHA2;
}

// ---- SHA-256 and SHA-224 ----
class Sha256 extends BlockHash {
  h: Int32Array;
  readonly w = new Int32Array(64);
  readonly k: Int32Array;
  readonly small: boolean;
  constructor(small = false) {
    super(64, small ? 28 : 32, true);
    this.small = small;
    const c = sha2();
    this.h = (small ? c.iv224 : c.iv256).slice();
    this.k = c.k256;
  }
  fresh(): BlockHash { return new Sha256(this.small); }
  state(): Int32Array { return this.h; }
  block(b: Uint8Array, off: number): void {
    const w = this.w, h = this.h, K = this.k;
    for (let i = 0; i < 16; i++) w[i] = get32be(b, off + i * 4);
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15]!, y = w[i - 2]!;
      w[i] = (w[i - 16]! + (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) + w[i - 7]! + (rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10))) | 0;
    }
    let a = h[0]!, bb = h[1]!, c = h[2]!, d = h[3]!, e = h[4]!, f = h[5]!, g = h[6]!, hh = h[7]!;
    for (let i = 0; i < 64; i++) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i]! + w[i]!) | 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & bb) ^ (a & c) ^ (bb & c))) | 0;
      hh = g; g = f; f = e; e = (d + t1) | 0; d = c; c = bb; bb = a; a = (t1 + t2) | 0;
    }
    h[0] = (h[0]! + a) | 0; h[1] = (h[1]! + bb) | 0; h[2] = (h[2]! + c) | 0; h[3] = (h[3]! + d) | 0;
    h[4] = (h[4]! + e) | 0; h[5] = (h[5]! + f) | 0; h[6] = (h[6]! + g) | 0; h[7] = (h[7]! + hh) | 0;
  }
  output(): Uint8Array { return words(this.h, this.outLen, true); }
}

// ---- SHA-512 and its truncations, in pairs of 32-bit words (high, low) ----
class Sha512 extends BlockHash {
  h: Int32Array;
  readonly w = new Int32Array(160);
  constructor(outLen = 64, iv?: Int32Array) {
    super(128, outLen, true);
    this.h = (iv ?? sha2().iv512).slice();
  }
  fresh(): BlockHash { return new Sha512(this.outLen, this.h); }
  state(): Int32Array { return this.h; }
  block(b: Uint8Array, off: number): void {
    const W = this.w, H = this.h, K = sha2().k512;
    for (let i = 0; i < 32; i++) W[i] = get32be(b, off + i * 4);
    for (let i = 32; i < 160; i += 2) {
      // sigma0 of W[t-15]: rotr 1, rotr 8, shr 7; sigma1 of W[t-2]: rotr 19, rotr 61, shr 6.
      const xh = W[i - 30]!, xl = W[i - 29]!, yh = W[i - 4]!, yl = W[i - 3]!;
      const s0h = ((xh >>> 1) | (xl << 31)) ^ ((xh >>> 8) | (xl << 24)) ^ (xh >>> 7);
      const s0l = ((xl >>> 1) | (xh << 31)) ^ ((xl >>> 8) | (xh << 24)) ^ ((xl >>> 7) | (xh << 25));
      const s1h = ((yh >>> 19) | (yl << 13)) ^ ((yl >>> 29) | (yh << 3)) ^ (yh >>> 6);
      const s1l = ((yl >>> 19) | (yh << 13)) ^ ((yh >>> 29) | (yl << 3)) ^ ((yl >>> 6) | (yh << 26));
      const lo = (s0l >>> 0) + (s1l >>> 0) + (W[i - 32 + 1]! >>> 0) + (W[i - 14 + 1]! >>> 0);
      W[i] = (s0h + s1h + W[i - 32]! + W[i - 14]! + Math.floor(lo / 0x100000000)) | 0;
      W[i + 1] = lo | 0;
    }
    let ah = H[0]!, al = H[1]!, bh = H[2]!, bl = H[3]!, ch = H[4]!, cl = H[5]!, dh = H[6]!, dl = H[7]!;
    let eh = H[8]!, el = H[9]!, fh = H[10]!, fl = H[11]!, gh = H[12]!, gl = H[13]!, hh = H[14]!, hl = H[15]!;
    for (let i = 0; i < 160; i += 2) {
      // Sigma1(e): rotr 14, 18, 41; Ch(e, f, g).
      const S1h = ((eh >>> 14) | (el << 18)) ^ ((eh >>> 18) | (el << 14)) ^ ((el >>> 9) | (eh << 23));
      const S1l = ((el >>> 14) | (eh << 18)) ^ ((el >>> 18) | (eh << 14)) ^ ((eh >>> 9) | (el << 23));
      const chh = (eh & fh) ^ (~eh & gh), chl = (el & fl) ^ (~el & gl);
      const t1lo = (hl >>> 0) + (S1l >>> 0) + (chl >>> 0) + (K[i + 1]! >>> 0) + (W[i + 1]! >>> 0);
      const t1h = (hh + S1h + chh + K[i]! + W[i]! + Math.floor(t1lo / 0x100000000)) | 0, t1l = t1lo | 0;
      // Sigma0(a): rotr 28, 34, 39; Maj(a, b, c).
      const S0h = ((ah >>> 28) | (al << 4)) ^ ((al >>> 2) | (ah << 30)) ^ ((al >>> 7) | (ah << 25));
      const S0l = ((al >>> 28) | (ah << 4)) ^ ((ah >>> 2) | (al << 30)) ^ ((ah >>> 7) | (al << 25));
      const mjh = (ah & bh) ^ (ah & ch) ^ (bh & ch), mjl = (al & bl) ^ (al & cl) ^ (bl & cl);
      const t2lo = (S0l >>> 0) + (mjl >>> 0);
      const t2h = (S0h + mjh + Math.floor(t2lo / 0x100000000)) | 0, t2l = t2lo | 0;
      hh = gh; hl = gl; gh = fh; gl = fl; fh = eh; fl = el;
      const elo = (dl >>> 0) + (t1l >>> 0);
      eh = (dh + t1h + Math.floor(elo / 0x100000000)) | 0; el = elo | 0;
      dh = ch; dl = cl; ch = bh; cl = bl; bh = ah; bl = al;
      const alo = (t1l >>> 0) + (t2l >>> 0);
      ah = (t1h + t2h + Math.floor(alo / 0x100000000)) | 0; al = alo | 0;
    }
    const add = (i: number, h: number, l: number) => {
      const lo = (H[i + 1]! >>> 0) + (l >>> 0);
      H[i] = (H[i]! + h + Math.floor(lo / 0x100000000)) | 0;
      H[i + 1] = lo | 0;
    };
    add(0, ah, al); add(2, bh, bl); add(4, ch, cl); add(6, dh, dl); add(8, eh, el); add(10, fh, fl); add(12, gh, gl); add(14, hh, hl);
  }
  output(): Uint8Array { return words(this.h, this.outLen, true); }
}
/** SHA-512/t's initial words: SHA-512 of "SHA-512/t" begun from SHA-512's own, each word xored with a5a5a5a5. */
const truncIv = new Map<number, Int32Array>();
function sha512t(bits: number): Sha512 {
  let iv = truncIv.get(bits);
  if (!iv) {
    const start = sha2().iv512.map((x) => x ^ 0xa5a5a5a5);
    const h = new Sha512(64, start);
    h.update(new TextEncoder().encode(`SHA-512/${bits}`));
    const d = h.digest();
    iv = Int32Array.from({ length: 16 }, (_, i) => get32be(d, i * 4));
    truncIv.set(bits, iv);
  }
  return new Sha512(bits / 8, iv);
}

// ---- SHA-3 and SHAKE (Keccak-f[1600], each lane a low and a high word) ----
let KECCAK: { rc: Int32Array; rot: number[]; pi: number[] } | null = null;
function keccakTables(): NonNullable<typeof KECCAK> {
  if (KECCAK) return KECCAK;
  const rc = new Int32Array(48);
  let r = 1;
  const bit = () => { const out = r & 1; r <<= 1; if (r & 0x100) r ^= 0x171; return out; };
  for (let round = 0; round < 24; round++) {
    let lo = 0, hi = 0;
    for (let j = 0; j < 7; j++) {
      if (bit()) { const pos = (1 << j) - 1; if (pos < 32) lo |= 1 << pos; else hi |= 1 << (pos - 32); }
    }
    rc[2 * round] = lo; rc[2 * round + 1] = hi;
  }
  const rot = new Array<number>(25).fill(0), pi = new Array<number>(25).fill(0);
  for (let t = 0, x = 1, y = 0; t < 24; t++) { rot[x + 5 * y] = (((t + 1) * (t + 2)) / 2) % 64; [x, y] = [y, (2 * x + 3 * y) % 5]; }
  for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) pi[x + 5 * y] = y + 5 * ((2 * x + 3 * y) % 5);
  KECCAK = { rc, rot, pi };
  return KECCAK;
}
function keccakF(s: Int32Array): void {
  const { rc, rot, pi } = keccakTables();
  const C = new Int32Array(10), B = new Int32Array(50);
  for (let round = 0; round < 24; round++) {
    for (let x = 0; x < 5; x++) {
      C[2 * x] = s[2 * x]! ^ s[2 * x + 10]! ^ s[2 * x + 20]! ^ s[2 * x + 30]! ^ s[2 * x + 40]!;
      C[2 * x + 1] = s[2 * x + 1]! ^ s[2 * x + 11]! ^ s[2 * x + 21]! ^ s[2 * x + 31]! ^ s[2 * x + 41]!;
    }
    for (let x = 0; x < 5; x++) {
      const nl = C[((x + 1) % 5) * 2]!, nh = C[((x + 1) % 5) * 2 + 1]!;
      const dl = C[((x + 4) % 5) * 2]! ^ ((nl << 1) | (nh >>> 31)), dh = C[((x + 4) % 5) * 2 + 1]! ^ ((nh << 1) | (nl >>> 31));
      for (let y = 0; y < 25; y += 5) { s[2 * (x + y)]! ^= dl; s[2 * (x + y) + 1]! ^= dh; }
    }
    for (let i = 0; i < 25; i++) {
      const lo = s[2 * i]!, hi = s[2 * i + 1]!, n = rot[i]!, j = 2 * pi[i]!;
      if (n === 0) { B[j] = lo; B[j + 1] = hi; }
      else if (n < 32) { B[j] = (lo << n) | (hi >>> (32 - n)); B[j + 1] = (hi << n) | (lo >>> (32 - n)); }
      else if (n === 32) { B[j] = hi; B[j + 1] = lo; }
      else { const m = n - 32; B[j] = (hi << m) | (lo >>> (32 - m)); B[j + 1] = (lo << m) | (hi >>> (32 - m)); }
    }
    for (let y = 0; y < 25; y += 5) for (let x = 0; x < 5; x++) {
      const i = 2 * (x + y), a = 2 * (((x + 1) % 5) + y), b = 2 * (((x + 2) % 5) + y);
      s[i] = B[i]! ^ (~B[a]! & B[b]!);
      s[i + 1] = B[i + 1]! ^ (~B[a + 1]! & B[b + 1]!);
    }
    s[0]! ^= rc[2 * round]!; s[1]! ^= rc[2 * round + 1]!;
  }
}
class Keccak implements HashState {
  s = new Int32Array(50);
  q: Uint8Array;
  pos = 0;
  readonly blockLen: number;
  readonly outLen: number;
  readonly pad: number;
  constructor(blockLen: number, outLen: number, pad: number) { this.blockLen = blockLen; this.outLen = outLen; this.pad = pad; this.q = new Uint8Array(blockLen); }
  update(data: Uint8Array): void {
    for (let i = 0; i < data.length;) {
      const take = Math.min(this.blockLen - this.pos, data.length - i);
      this.q.set(data.subarray(i, i + take), this.pos);
      this.pos += take;
      i += take;
      if (this.pos === this.blockLen) this.absorb();
    }
  }
  absorb(): void {
    for (let i = 0; i < this.blockLen; i += 4) this.s[i >> 2]! ^= get32le(this.q, i);
    keccakF(this.s);
    this.pos = 0;
  }
  digest(): Uint8Array {
    this.q.fill(0, this.pos);
    this.q[this.pos]! ^= this.pad;
    this.q[this.blockLen - 1]! ^= 0x80;
    this.absorb();
    const out = new Uint8Array(this.outLen);
    for (let o = 0; o < this.outLen;) {
      for (let i = 0; i < this.blockLen && o < this.outLen; i++, o++) out[o] = this.s[i >> 2]! >>> ((i & 3) * 8);
      if (o < this.outLen) keccakF(this.s);
    }
    return out;
  }
  copy(): HashState {
    const c = new Keccak(this.blockLen, this.outLen, this.pad);
    c.s.set(this.s); c.q.set(this.q); c.pos = this.pos;
    return c;
  }
}

/** The digests there are, by their names as Node knows them (any case), with the length a digest has. */
const MAKERS: Record<string, (outputLength?: number) => HashState> = {
  md5: () => new Md5(),
  sha1: () => new Sha1(),
  sha224: () => new Sha256(true),
  sha256: () => new Sha256(),
  sha384: () => new Sha512(48, sha2().iv384),
  sha512: () => new Sha512(),
  "sha512-224": () => sha512t(224),
  "sha512-256": () => sha512t(256),
  "sha3-224": () => new Keccak(144, 28, 6),
  "sha3-256": () => new Keccak(136, 32, 6),
  "sha3-384": () => new Keccak(104, 48, 6),
  "sha3-512": () => new Keccak(72, 64, 6),
  shake128: (n) => new Keccak(168, n ?? 16, 0x1f),
  shake256: (n) => new Keccak(136, n ?? 32, 0x1f),
};
const ALIASES: Record<string, string> = {
  "sha-1": "sha1", "sha-224": "sha224", "sha-256": "sha256", "sha-384": "sha384", "sha-512": "sha512",
  "sha512/224": "sha512-224", "sha512/256": "sha512-256", "sha-512/224": "sha512-224", "sha-512/256": "sha512-256",
  "rsa-md5": "md5", "rsa-sha1": "sha1", "rsa-sha224": "sha224", "rsa-sha256": "sha256", "rsa-sha384": "sha384", "rsa-sha512": "sha512",
  "rsa-sha3-256": "sha3-256", "rsa-sha3-512": "sha3-512", sha1withrsaencryption: "sha1", sha256withrsaencryption: "sha256",
  sha384withrsaencryption: "sha384", sha512withrsaencryption: "sha512", "ssl3-md5": "md5", "ssl3-sha1": "sha1",
};

/** The canonical name of a digest, or null if there is none of that name. */
export function digestName(name: string): string | null {
  const n = String(name).toLowerCase();
  const c = ALIASES[n] ?? n;
  return c in MAKERS ? c : null;
}
export function makeHash(name: string, outputLength?: number): HashState | null {
  const c = digestName(name);
  return c ? MAKERS[c]!(outputLength) : null;
}
export function hashNames(): string[] {
  return [...Object.keys(MAKERS), ...Object.keys(ALIASES).filter((a) => a.startsWith("rsa-") || a.startsWith("sha-") === false)].sort();
}
export function digestOnce(name: string, data: Uint8Array): Uint8Array {
  const h = makeHash(name)!;
  h.update(data);
  return h.digest();
}

// ---- HMAC ----
export class Hmac implements HashState {
  readonly blockLen: number;
  readonly outLen: number;
  private inner: HashState;
  private outer: HashState;
  constructor(inner: HashState, outer: HashState) { this.inner = inner; this.outer = outer; this.blockLen = inner.blockLen; this.outLen = inner.outLen; }
  static make(name: string, key: Uint8Array): Hmac | null {
    const inner = makeHash(name), outer = makeHash(name);
    if (!inner || !outer) return null;
    const bl = inner.blockLen;
    if (key.length > bl) { const h = makeHash(name)!; h.update(key); key = h.digest(); }
    const pad = new Uint8Array(bl);
    pad.set(key);
    for (let i = 0; i < bl; i++) pad[i]! ^= 0x36;
    inner.update(pad);
    for (let i = 0; i < bl; i++) pad[i]! ^= 0x36 ^ 0x5c;
    outer.update(pad);
    return new Hmac(inner, outer);
  }
  update(data: Uint8Array): void { this.inner.update(data); }
  digest(): Uint8Array { this.outer.update(this.inner.digest()); return this.outer.digest(); }
  copy(): Hmac { return new Hmac(this.inner.copy(), this.outer.copy()); }
}

export function pbkdf2(digest: string, password: Uint8Array, salt: Uint8Array, iterations: number, keylen: number): Uint8Array {
  const base = Hmac.make(digest, password)!;
  const out = new Uint8Array(keylen);
  const n = base.outLen;
  const index = new Uint8Array(4);
  for (let block = 1, off = 0; off < keylen; block++, off += n) {
    put32be(index, 0, block);
    const h = base.copy();
    h.update(salt);
    h.update(index);
    let u = h.digest();
    const t = u.slice();
    for (let i = 1; i < iterations; i++) {
      const g = base.copy();
      g.update(u);
      u = g.digest();
      for (let j = 0; j < n; j++) t[j]! ^= u[j]!;
    }
    out.set(t.subarray(0, Math.min(n, keylen - off)), off);
  }
  return out;
}

export function hkdf(digest: string, ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, keylen: number): Uint8Array {
  const n = makeHash(digest)!.outLen;
  const prk = Hmac.make(digest, salt.length ? salt : new Uint8Array(n))!;
  prk.update(ikm);
  const key = prk.digest();
  const out = new Uint8Array(keylen);
  let t: Uint8Array = new Uint8Array(0);
  for (let i = 1, off = 0; off < keylen; i++, off += n) {
    const h = Hmac.make(digest, key)!;
    h.update(t); h.update(info); h.update(Uint8Array.of(i));
    t = h.digest();
    out.set(t.subarray(0, Math.min(n, keylen - off)), off);
  }
  return out;
}

// ---- scrypt (RFC 7914) ----
function salsa8(B: Uint32Array, x: Uint32Array): void {
  x.set(B);
  for (let i = 0; i < 8; i += 2) {
    x[4]! ^= rotl(x[0]! + x[12]!, 7); x[8]! ^= rotl(x[4]! + x[0]!, 9); x[12]! ^= rotl(x[8]! + x[4]!, 13); x[0]! ^= rotl(x[12]! + x[8]!, 18);
    x[9]! ^= rotl(x[5]! + x[1]!, 7); x[13]! ^= rotl(x[9]! + x[5]!, 9); x[1]! ^= rotl(x[13]! + x[9]!, 13); x[5]! ^= rotl(x[1]! + x[13]!, 18);
    x[14]! ^= rotl(x[10]! + x[6]!, 7); x[2]! ^= rotl(x[14]! + x[10]!, 9); x[6]! ^= rotl(x[2]! + x[14]!, 13); x[10]! ^= rotl(x[6]! + x[2]!, 18);
    x[3]! ^= rotl(x[15]! + x[11]!, 7); x[7]! ^= rotl(x[3]! + x[15]!, 9); x[11]! ^= rotl(x[7]! + x[3]!, 13); x[15]! ^= rotl(x[11]! + x[7]!, 18);
    x[1]! ^= rotl(x[0]! + x[3]!, 7); x[2]! ^= rotl(x[1]! + x[0]!, 9); x[3]! ^= rotl(x[2]! + x[1]!, 13); x[0]! ^= rotl(x[3]! + x[2]!, 18);
    x[6]! ^= rotl(x[5]! + x[4]!, 7); x[7]! ^= rotl(x[6]! + x[5]!, 9); x[4]! ^= rotl(x[7]! + x[6]!, 13); x[5]! ^= rotl(x[4]! + x[7]!, 18);
    x[11]! ^= rotl(x[10]! + x[9]!, 7); x[8]! ^= rotl(x[11]! + x[10]!, 9); x[9]! ^= rotl(x[8]! + x[11]!, 13); x[10]! ^= rotl(x[9]! + x[8]!, 18);
    x[12]! ^= rotl(x[15]! + x[14]!, 7); x[13]! ^= rotl(x[12]! + x[15]!, 9); x[14]! ^= rotl(x[13]! + x[12]!, 13); x[15]! ^= rotl(x[14]! + x[13]!, 18);
  }
  for (let i = 0; i < 16; i++) B[i] = (B[i]! + x[i]!) >>> 0;
}
function blockMix(B: Uint32Array, Y: Uint32Array, r: number, X: Uint32Array, tmp: Uint32Array): void {
  X.set(B.subarray((2 * r - 1) * 16, 2 * r * 16));
  for (let i = 0; i < 2 * r; i++) {
    for (let j = 0; j < 16; j++) X[j]! ^= B[i * 16 + j]!;
    salsa8(X, tmp);
    // Even blocks to the first half, odd ones to the second.
    Y.set(X, ((i & 1) * r + (i >> 1)) * 16);
  }
}
export function scrypt(password: Uint8Array, salt: Uint8Array, N: number, r: number, p: number, keylen: number): Uint8Array {
  const B = pbkdf2("sha256", password, salt, 1, p * 128 * r);
  const words = 32 * r;
  const V = new Uint32Array(words * N), X = new Uint32Array(words), Y = new Uint32Array(words), T = new Uint32Array(16), tmp = new Uint32Array(16);
  for (let k = 0; k < p; k++) {
    const off = k * 128 * r;
    for (let i = 0; i < words; i++) X[i] = get32le(B, off + i * 4) >>> 0;
    for (let i = 0; i < N; i++) { V.set(X, i * words); blockMix(X, Y, r, T, tmp); X.set(Y); }
    for (let i = 0; i < N; i++) {
      const j = X[(2 * r - 1) * 16]! & (N - 1);
      for (let m = 0; m < words; m++) X[m]! ^= V[j * words + m]!;
      blockMix(X, Y, r, T, tmp);
      X.set(Y);
    }
    for (let i = 0; i < words; i++) put32le(B, off + i * 4, X[i]!);
  }
  return pbkdf2("sha256", password, B, 1, keylen);
}
