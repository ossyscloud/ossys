// ChaCha20 and Poly1305 (RFC 8439), and the AEAD made of them, for TLS and for node:crypto's chacha20-poly1305.
// Both are in constant time: ChaCha20 is additions, rotations and exclusive-ors of 32-bit words, and Poly1305 keeps
// its accumulator in ten limbs of 13 bits held in doubles, reduced with floor division and a masked final choice.

const SIGMA = [0x61707865, 0x3320646e, 0x79622d32, 0x6b206574];
const rd32 = (b: Uint8Array, o: number) => (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0;

/** One 64-byte ChaCha20 block for `key` (32 bytes), `nonce` (12) and `counter`. */
function block(key: Uint32Array, nonce: Uint32Array, counter: number, out: Uint8Array): void {
  const s = new Uint32Array(16);
  s[0] = SIGMA[0]!; s[1] = SIGMA[1]!; s[2] = SIGMA[2]!; s[3] = SIGMA[3]!;
  s.set(key, 4);
  s[12] = counter >>> 0;
  s.set(nonce, 13);
  const x = s.slice();
  const qr = (a: number, b: number, c: number, d: number) => {
    x[a] = x[a]! + x[b]!; x[d] = ((x[d]! ^ x[a]!) << 16) | ((x[d]! ^ x[a]!) >>> 16);
    x[c] = x[c]! + x[d]!; x[b] = ((x[b]! ^ x[c]!) << 12) | ((x[b]! ^ x[c]!) >>> 20);
    x[a] = x[a]! + x[b]!; x[d] = ((x[d]! ^ x[a]!) << 8) | ((x[d]! ^ x[a]!) >>> 24);
    x[c] = x[c]! + x[d]!; x[b] = ((x[b]! ^ x[c]!) << 7) | ((x[b]! ^ x[c]!) >>> 25);
  };
  for (let i = 0; i < 10; i++) {
    qr(0, 4, 8, 12); qr(1, 5, 9, 13); qr(2, 6, 10, 14); qr(3, 7, 11, 15);
    qr(0, 5, 10, 15); qr(1, 6, 11, 12); qr(2, 7, 8, 13); qr(3, 4, 9, 14);
  }
  for (let i = 0; i < 16; i++) {
    const v = (x[i]! + s[i]!) >>> 0;
    out[4 * i] = v; out[4 * i + 1] = v >>> 8; out[4 * i + 2] = v >>> 16; out[4 * i + 3] = v >>> 24;
  }
}

/** A ChaCha20 key stream, used a byte at a time from any point (for a stream cipher in pieces). */
export class ChaCha20 {
  readonly #key: Uint32Array;
  readonly #nonce: Uint32Array;
  #counter: number;
  readonly #buf = new Uint8Array(64);
  #used = 64;
  constructor(key: Uint8Array, nonce: Uint8Array, counter = 0) {
    this.#key = new Uint32Array(8);
    for (let i = 0; i < 8; i++) this.#key[i] = rd32(key, 4 * i);
    this.#nonce = new Uint32Array(3);
    for (let i = 0; i < 3; i++) this.#nonce[i] = rd32(nonce, 4 * i);
    this.#counter = counter;
  }
  /** The next 64 bytes of key stream, whole (only when no partial block is in use). */
  nextBlock(): Uint8Array { const out = new Uint8Array(64); block(this.#key, this.#nonce, this.#counter++, out); return out; }
  xor(data: Uint8Array): Uint8Array {
    const out = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i++) {
      if (this.#used === 64) { block(this.#key, this.#nonce, this.#counter++, this.#buf); this.#used = 0; }
      out[i] = data[i]! ^ this.#buf[this.#used++]!;
    }
    return out;
  }
}

/** Poly1305 (RFC 8439, 2.5) over a one-time 32-byte key. */
export class Poly1305 {
  readonly #r = new Float64Array(10);
  readonly #h = new Float64Array(10);
  readonly #pad = new Uint8Array(16);
  readonly #part = new Uint8Array(16);
  #n = 0;
  constructor(key: Uint8Array) {
    // r, clamped, as ten 13-bit limbs.
    const r = key.slice(0, 16);
    r[3]! &= 15; r[7]! &= 15; r[11]! &= 15; r[15]! &= 15; r[4]! &= 252; r[8]! &= 252; r[12]! &= 252;
    limbs(this.#r, r, 0);
    this.#pad.set(key.subarray(16, 32));
  }
  #block(m: Uint8Array, hibit: number): void {
    const h = this.#h, r = this.#r, t = new Float64Array(10);
    limbs(t, m, hibit);
    for (let i = 0; i < 10; i++) h[i]! += t[i]!;
    const d = new Float64Array(10);
    for (let i = 0; i < 10; i++) {
      let s = 0;
      for (let j = 0; j < 10; j++) s += h[j]! * (j <= i ? r[i - j]! : 5 * r[i + 10 - j]!);
      d[i] = s;
    }
    let c = 0;
    for (let i = 0; i < 10; i++) {
      d[i]! += c;
      c = Math.floor(d[i]! / 8192);
      d[i]! -= c * 8192;
    }
    d[0]! += 5 * c;
    c = Math.floor(d[0]! / 8192); d[0]! -= c * 8192; d[1]! += c;
    h.set(d);
  }
  update(data: Uint8Array): this {
    let i = 0;
    if (this.#n) {
      while (this.#n < 16 && i < data.length) this.#part[this.#n++] = data[i++]!;
      if (this.#n < 16) return this;
      this.#block(this.#part, 1);
      this.#n = 0;
    }
    for (; i + 16 <= data.length; i += 16) this.#block(data.subarray(i, i + 16), 1);
    while (i < data.length) this.#part[this.#n++] = data[i++]!;
    return this;
  }
  digest(): Uint8Array {
    if (this.#n) {
      const last = new Uint8Array(16);
      last.set(this.#part.subarray(0, this.#n));
      last[this.#n] = 1;
      this.#block(last, 0);
    }
    const h = this.#h;
    // Carry fully, then take h - p if that is not negative (h + 5 reaches 2^130), by a mask.
    for (let k = 0; k < 2; k++) {
      let c = 0;
      for (let i = 0; i < 10; i++) { h[i]! += c; c = Math.floor(h[i]! / 8192); h[i]! -= c * 8192; }
      h[0]! += 5 * c;
    }
    const g = new Float64Array(10);
    let c = 5;
    for (let i = 0; i < 10; i++) { g[i] = h[i]! + c; c = Math.floor(g[i]! / 8192); g[i]! -= c * 8192; }
    const mask = -c | 0; // all ones when h >= p
    for (let i = 0; i < 10; i++) h[i] = ((h[i]! | 0) & ~mask) | ((g[i]! | 0) & mask);
    // To 16 bytes (the low 128 bits), plus the pad, mod 2^128.
    const out = new Uint8Array(16);
    let acc = 0, bits = 0, o = 0;
    for (let i = 0; i < 10 && o < 16; i++) {
      acc |= (h[i]! | 0) << bits;
      bits += 13;
      while (bits >= 8 && o < 16) { out[o++] = acc & 255; acc >>>= 8; bits -= 8; }
    }
    let carryByte = 0;
    for (let i = 0; i < 16; i++) { const v = out[i]! + this.#pad[i]! + carryByte; out[i] = v & 255; carryByte = v >> 8; }
    return out;
  }
}
/** 16 bytes (little-endian) and a top bit as ten 13-bit limbs. */
function limbs(o: Float64Array, b: Uint8Array, hibit: number): void {
  let acc = 0, bits = 0, k = 0;
  for (let i = 0; i < 16; i++) {
    acc |= b[i]! << bits;
    bits += 8;
    if (bits >= 13) { o[k++] = acc & 8191; acc >>>= 13; bits -= 13; }
  }
  // 128 bits make nine limbs and 11 bits; the tenth limb holds them and bit 128 (the 2^130 boundary is at 13*10).
  o[k] = acc | (hibit << bits);
}

function le64(n: number): Uint8Array {
  const b = new Uint8Array(8);
  b[0] = n; b[1] = n >>> 8; b[2] = n >>> 16; b[3] = n >>> 24;
  const hi = Math.floor(n / 2 ** 32);
  b[4] = hi; b[5] = hi >>> 8; b[6] = hi >>> 16; b[7] = hi >>> 24;
  return b;
}
const pad16 = (n: number) => new Uint8Array((16 - (n % 16)) % 16);

/** ChaCha20-Poly1305 (RFC 8439, 2.8): seal gives the cipher text and the 16-byte tag after it. */
export function chachaSeal(key: Uint8Array, nonce: Uint8Array, plain: Uint8Array, aad: Uint8Array): Uint8Array {
  const c = new ChaCha20(key, nonce, 0);
  const mac = new Poly1305(c.nextBlock().subarray(0, 32));
  const ct = c.xor(plain);
  mac.update(aad).update(pad16(aad.length)).update(ct).update(pad16(ct.length)).update(le64(aad.length)).update(le64(ct.length));
  const out = new Uint8Array(ct.length + 16);
  out.set(ct); out.set(mac.digest(), ct.length);
  return out;
}
/** The plain text, or null when the tag is wrong. */
export function chachaOpen(key: Uint8Array, nonce: Uint8Array, sealed: Uint8Array, aad: Uint8Array): Uint8Array | null {
  if (sealed.length < 16) return null;
  const ct = sealed.subarray(0, sealed.length - 16), tag = sealed.subarray(sealed.length - 16);
  const c = new ChaCha20(key, nonce, 0);
  const mac = new Poly1305(c.nextBlock().subarray(0, 32));
  mac.update(aad).update(pad16(aad.length)).update(ct).update(pad16(ct.length)).update(le64(aad.length)).update(le64(ct.length));
  const want = mac.digest();
  let d = 0;
  for (let i = 0; i < 16; i++) d |= want[i]! ^ tag[i]!;
  return d === 0 ? c.xor(ct) : null;
}

/** node:crypto's chacha20-poly1305 in pieces: AAD first, then the text, then the tag (as GCM's state is used). */
export class ChaChaPolyState {
  readonly mode = "chacha20-poly1305";
  readonly decrypt: boolean;
  autoPadding = true;
  readonly #c: ChaCha20;
  readonly #mac: Poly1305;
  #aad = 0;
  #text = 0;
  #started = false;
  /** Shaped as CipherState's: the tag made, or the one expected. */
  readonly gcm: { tag?: Uint8Array; tagLength: number };
  constructor(key: Uint8Array, nonce: Uint8Array, decrypt: boolean, tagLength = 16) {
    this.decrypt = decrypt;
    this.#c = new ChaCha20(key, nonce, 0);
    this.#mac = new Poly1305(this.#c.nextBlock().subarray(0, 32));
    this.gcm = { tagLength };
  }
  setAAD(aad: Uint8Array): void { this.#mac.update(aad); this.#aad += aad.length; }
  update(data: Uint8Array): Uint8Array {
    if (!this.#started) { this.#mac.update(pad16(this.#aad)); this.#started = true; }
    const out = this.#c.xor(data);
    this.#mac.update(this.decrypt ? data : out);
    this.#text += data.length;
    return out;
  }
  final(): Uint8Array {
    if (!this.#started) { this.#mac.update(pad16(this.#aad)); this.#started = true; }
    this.#mac.update(pad16(this.#text)).update(le64(this.#aad)).update(le64(this.#text));
    const tag = this.#mac.digest().subarray(0, this.gcm.tagLength);
    if (this.decrypt) {
      const want = this.gcm.tag;
      let d = want && want.length === tag.length ? 0 : 1;
      if (want) for (let i = 0; i < Math.min(want.length, tag.length); i++) d |= want[i]! ^ tag[i]!;
      if (d) throw new Error("Unsupported state or unable to authenticate data");
    } else this.gcm.tag = tag;
    return new Uint8Array(0);
  }
}
