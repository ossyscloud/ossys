// AES-GCM for TLS's records: one key schedule and one GHASH table per key, a 4-bit table multiplication (Shoup's)
// in place of crypto.ts's bit-at-a-time one. Table lookups by secret data (AES's and GHASH's) are not constant-time
// against an attacker who shares the processor's caches; see the report in docs.
import { Aes } from "../crypto/aes.ts";

const LAST4 = [0x0000, 0x1c20, 0x3840, 0x2460, 0x7080, 0x6ca0, 0x48c0, 0x54e0, 0xe100, 0xfd20, 0xd940, 0xc560, 0x9180, 0x8da0, 0xa9c0, 0xb5e0];

export class Gcm {
  readonly #aes: Aes;
  /** i * H for each 4-bit i, as four big-endian words each. */
  readonly #table = new Uint32Array(64);
  constructor(key: Uint8Array) {
    this.#aes = new Aes(key);
    const h = new Uint8Array(16);
    this.#aes.block(h, 0, h, 0);
    let v0 = rd(h, 0), v1 = rd(h, 4), v2 = rd(h, 8), v3 = rd(h, 12);
    const t = this.#table;
    const put = (i: number) => { t[4 * i] = v0; t[4 * i + 1] = v1; t[4 * i + 2] = v2; t[4 * i + 3] = v3; };
    put(8);
    for (let i = 4; i > 0; i >>= 1) {
      const r = -(v3 & 1) & 0xe1000000;
      v3 = (v3 >>> 1) | (v2 << 31); v2 = (v2 >>> 1) | (v1 << 31); v1 = (v1 >>> 1) | (v0 << 31); v0 = (v0 >>> 1) ^ r;
      put(i);
    }
    for (let i = 2; i <= 8; i *= 2) for (let j = 1; j < i; j++) for (let k = 0; k < 4; k++) t[4 * (i + j) + k] = t[4 * i + k]! ^ t[4 * j + k]!;
  }
  /** x = x * H, x being four big-endian words. */
  #mul(x: Uint32Array): void {
    const t = this.#table;
    let z0 = 0, z1 = 0, z2 = 0, z3 = 0;
    const step = (nib: number, shift: boolean) => {
      if (shift) {
        const rem = z3 & 15;
        z3 = (z3 >>> 4) | (z2 << 28); z2 = (z2 >>> 4) | (z1 << 28); z1 = (z1 >>> 4) | (z0 << 28); z0 = (z0 >>> 4) ^ (LAST4[rem]! << 16);
      }
      z0 ^= t[4 * nib]!; z1 ^= t[4 * nib + 1]!; z2 ^= t[4 * nib + 2]!; z3 ^= t[4 * nib + 3]!;
    };
    for (let i = 15; i >= 0; i--) {
      const byte = (x[i >> 2]! >>> (8 * (3 - (i & 3)))) & 255;
      step(byte & 15, i !== 15);
      step(byte >> 4, true);
    }
    x[0] = z0; x[1] = z1; x[2] = z2; x[3] = z3;
  }
  #ghash(y: Uint32Array, data: Uint8Array): void {
    const blk = new Uint8Array(16);
    for (let i = 0; i < data.length; i += 16) {
      const n = Math.min(16, data.length - i);
      let b = data;
      let o = i;
      if (n < 16) { blk.fill(0); blk.set(data.subarray(i, i + n)); b = blk; o = 0; }
      y[0]! ^= rd(b, o); y[1]! ^= rd(b, o + 4); y[2]! ^= rd(b, o + 8); y[3]! ^= rd(b, o + 12);
      this.#mul(y);
    }
  }
  #ctr(j0: Uint8Array, data: Uint8Array): Uint8Array {
    const out = new Uint8Array(data.length), ctr = j0.slice(), ks = new Uint8Array(16);
    for (let i = 0; i < data.length; i += 16) {
      for (let k = 15; k >= 12; k--) { ctr[k] = (ctr[k]! + 1) & 255; if (ctr[k]) break; }
      this.#aes.block(ctr, 0, ks, 0);
      const n = Math.min(16, data.length - i);
      for (let k = 0; k < n; k++) out[i + k] = data[i + k]! ^ ks[k]!;
    }
    return out;
  }
  #tag(j0: Uint8Array, aad: Uint8Array, ct: Uint8Array): Uint8Array {
    const y = new Uint32Array(4);
    this.#ghash(y, aad);
    this.#ghash(y, ct);
    const len = new Uint8Array(16), v = new DataView(len.buffer);
    v.setUint32(0, Math.floor((aad.length * 8) / 2 ** 32)); v.setUint32(4, (aad.length * 8) >>> 0);
    v.setUint32(8, Math.floor((ct.length * 8) / 2 ** 32)); v.setUint32(12, (ct.length * 8) >>> 0);
    this.#ghash(y, len);
    const e = new Uint8Array(16);
    this.#aes.block(j0, 0, e, 0);
    for (let i = 0; i < 4; i++) { const w = y[i]!; e[4 * i]! ^= w >>> 24; e[4 * i + 1]! ^= w >>> 16; e[4 * i + 2]! ^= w >>> 8; e[4 * i + 3]! ^= w; }
    return e;
  }
  /** The cipher text with its 16-byte tag after it; `nonce` is 12 bytes. */
  seal(nonce: Uint8Array, plain: Uint8Array, aad: Uint8Array): Uint8Array {
    const j0 = new Uint8Array(16);
    j0.set(nonce); j0[15] = 1;
    const ct = this.#ctr(j0, plain);
    const out = new Uint8Array(ct.length + 16);
    out.set(ct); out.set(this.#tag(j0, aad, ct), ct.length);
    return out;
  }
  open(nonce: Uint8Array, sealed: Uint8Array, aad: Uint8Array): Uint8Array | null {
    if (sealed.length < 16) return null;
    const ct = sealed.subarray(0, sealed.length - 16), tag = sealed.subarray(sealed.length - 16);
    const j0 = new Uint8Array(16);
    j0.set(nonce); j0[15] = 1;
    const want = this.#tag(j0, aad, ct);
    let d = 0;
    for (let i = 0; i < 16; i++) d |= want[i]! ^ tag[i]!;
    return d === 0 ? this.#ctr(j0, ct) : null;
  }
}
const rd = (b: Uint8Array, o: number) => ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0;
