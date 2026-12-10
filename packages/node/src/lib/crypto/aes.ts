// AES (FIPS 197) and the modes node:crypto offers for it: ECB, CBC (PKCS#7 padding), CTR, CFB, CFB8, OFB and GCM.
// Tables are made at first use from the field's arithmetic.

interface Tables { sbox: Uint8Array; inv: Uint8Array; te: Uint32Array[]; td: Uint32Array[] }
let T: Tables | null = null;
function tables(): Tables {
  if (T) return T;
  const exp = new Uint8Array(256), log = new Uint8Array(256);
  for (let i = 0, x = 1; i < 255; i++) { exp[i] = x; log[x] = i; x ^= (x << 1) ^ (x & 0x80 ? 0x11b : 0); x &= 255; }
  const mul = (a: number, b: number) => (a && b ? exp[(log[a]! + log[b]!) % 255]! : 0);
  const sbox = new Uint8Array(256), inv = new Uint8Array(256);
  for (let x = 0; x < 256; x++) {
    const b = x ? exp[(255 - log[x]!) % 255]! : 0;
    let s = b;
    for (let k = 1; k < 5; k++) s ^= ((b << k) | (b >> (8 - k))) & 255;
    s ^= 0x63;
    sbox[x] = s;
    inv[s] = x;
  }
  const te = [0, 1, 2, 3].map(() => new Uint32Array(256)), td = [0, 1, 2, 3].map(() => new Uint32Array(256));
  for (let x = 0; x < 256; x++) {
    const s = sbox[x]!, i = inv[x]!;
    let e = ((mul(s, 2) << 24) | (s << 16) | (s << 8) | mul(s, 3)) >>> 0;
    let d = ((mul(i, 14) << 24) | (mul(i, 9) << 16) | (mul(i, 13) << 8) | mul(i, 11)) >>> 0;
    for (let k = 0; k < 4; k++) {
      te[k]![x] = e; td[k]![x] = d;
      e = ((e >>> 8) | (e << 24)) >>> 0; d = ((d >>> 8) | (d << 24)) >>> 0;
    }
  }
  T = { sbox, inv, te, td };
  return T;
}

/** One AES key: its encryption and decryption schedules. */
export class Aes {
  readonly rounds: number;
  readonly ek: Uint32Array;
  readonly dk: Uint32Array;
  constructor(key: Uint8Array) {
    const { sbox, td } = tables();
    const nk = key.length / 4;
    this.rounds = nk + 6;
    const n = 4 * (this.rounds + 1);
    const ek = new Uint32Array(n);
    for (let i = 0; i < nk; i++) ek[i] = ((key[4 * i]! << 24) | (key[4 * i + 1]! << 16) | (key[4 * i + 2]! << 8) | key[4 * i + 3]!) >>> 0;
    let rcon = 1;
    for (let i = nk; i < n; i++) {
      let t = ek[i - 1]!;
      if (i % nk === 0 || (nk > 6 && i % nk === 4)) {
        t = ((sbox[t >>> 24]! << 24) | (sbox[(t >>> 16) & 255]! << 16) | (sbox[(t >>> 8) & 255]! << 8) | sbox[t & 255]!) >>> 0;
        if (i % nk === 0) { t = (((t << 8) | (t >>> 24)) ^ (rcon << 24)) >>> 0; rcon = (rcon << 1) ^ (rcon & 0x80 ? 0x11b : 0); }
      }
      ek[i] = (ek[i - nk]! ^ t) >>> 0;
    }
    // The equivalent inverse cipher: round keys in reverse order, InvMixColumns on all but the first and last.
    const dk = new Uint32Array(n);
    for (let r = 0; r <= this.rounds; r++) {
      for (let c = 0; c < 4; c++) {
        const w = ek[4 * (this.rounds - r) + c]!;
        dk[4 * r + c] = r === 0 || r === this.rounds ? w
          : (td[0]![sbox[w >>> 24]!]! ^ td[1]![sbox[(w >>> 16) & 255]!]! ^ td[2]![sbox[(w >>> 8) & 255]!]! ^ td[3]![sbox[w & 255]!]!) >>> 0;
      }
    }
    this.ek = ek;
    this.dk = dk;
  }
  /** Encrypts (or decrypts) 16 bytes of `src` at `so` into `dst` at `d`. */
  block(src: Uint8Array, so: number, dst: Uint8Array, d: number, decrypt = false): void {
    const { sbox, inv, te, td } = tables();
    const k = decrypt ? this.dk : this.ek, t = decrypt ? td : te, s = decrypt ? inv : sbox;
    const [t0, t1, t2, t3] = t as [Uint32Array, Uint32Array, Uint32Array, Uint32Array];
    const w = (i: number) => ((src[so + i]! << 24) | (src[so + i + 1]! << 16) | (src[so + i + 2]! << 8) | src[so + i + 3]!) >>> 0;
    let a = w(0) ^ k[0]!, b = w(4) ^ k[1]!, c = w(8) ^ k[2]!, e = w(12) ^ k[3]!;
    let ki = 4;
    for (let r = 1; r < this.rounds; r++, ki += 4) {
      let na: number, nb: number, nc: number, ne: number;
      if (!decrypt) {
        na = t0[a >>> 24]! ^ t1[(b >>> 16) & 255]! ^ t2[(c >>> 8) & 255]! ^ t3[e & 255]! ^ k[ki]!;
        nb = t0[b >>> 24]! ^ t1[(c >>> 16) & 255]! ^ t2[(e >>> 8) & 255]! ^ t3[a & 255]! ^ k[ki + 1]!;
        nc = t0[c >>> 24]! ^ t1[(e >>> 16) & 255]! ^ t2[(a >>> 8) & 255]! ^ t3[b & 255]! ^ k[ki + 2]!;
        ne = t0[e >>> 24]! ^ t1[(a >>> 16) & 255]! ^ t2[(b >>> 8) & 255]! ^ t3[c & 255]! ^ k[ki + 3]!;
      } else {
        na = t0[a >>> 24]! ^ t1[(e >>> 16) & 255]! ^ t2[(c >>> 8) & 255]! ^ t3[b & 255]! ^ k[ki]!;
        nb = t0[b >>> 24]! ^ t1[(a >>> 16) & 255]! ^ t2[(e >>> 8) & 255]! ^ t3[c & 255]! ^ k[ki + 1]!;
        nc = t0[c >>> 24]! ^ t1[(b >>> 16) & 255]! ^ t2[(a >>> 8) & 255]! ^ t3[e & 255]! ^ k[ki + 2]!;
        ne = t0[e >>> 24]! ^ t1[(c >>> 16) & 255]! ^ t2[(b >>> 8) & 255]! ^ t3[a & 255]! ^ k[ki + 3]!;
      }
      a = na >>> 0; b = nb >>> 0; c = nc >>> 0; e = ne >>> 0;
    }
    const order = decrypt ? [[a, e, c, b], [b, a, e, c], [c, b, a, e], [e, c, b, a]] : [[a, b, c, e], [b, c, e, a], [c, e, a, b], [e, a, b, c]];
    for (let i = 0; i < 4; i++) {
      const [p, q, r, u] = order[i] as [number, number, number, number];
      const v = (((s[p >>> 24]! << 24) | (s[(q >>> 16) & 255]! << 16) | (s[(r >>> 8) & 255]! << 8) | s[u & 255]!) ^ k[ki + i]!) >>> 0;
      dst[d + 4 * i] = v >>> 24; dst[d + 4 * i + 1] = v >>> 16; dst[d + 4 * i + 2] = v >>> 8; dst[d + 4 * i + 3] = v;
    }
  }
}

/** GHASH's multiplication in GF(2^128), on four big-endian words (x = x * h). */
function gmul(x: Uint32Array, h: Uint32Array): void {
  let z0 = 0, z1 = 0, z2 = 0, z3 = 0;
  let v0 = h[0]!, v1 = h[1]!, v2 = h[2]!, v3 = h[3]!;
  for (let i = 0; i < 128; i++) {
    if ((x[i >> 5]! >>> (31 - (i & 31))) & 1) { z0 ^= v0; z1 ^= v1; z2 ^= v2; z3 ^= v3; }
    const lsb = v3 & 1;
    v3 = (v3 >>> 1) | (v2 << 31); v2 = (v2 >>> 1) | (v1 << 31); v1 = (v1 >>> 1) | (v0 << 31); v0 >>>= 1;
    if (lsb) v0 ^= 0xe1000000;
  }
  x[0] = z0; x[1] = z1; x[2] = z2; x[3] = z3;
}
class Ghash {
  readonly h = new Uint32Array(4);
  readonly y = new Uint32Array(4);
  readonly part = new Uint8Array(16);
  n = 0;
  constructor(hkey: Uint8Array) { for (let i = 0; i < 4; i++) this.h[i] = ((hkey[4 * i]! << 24) | (hkey[4 * i + 1]! << 16) | (hkey[4 * i + 2]! << 8) | hkey[4 * i + 3]!) >>> 0; }
  update(data: Uint8Array): void {
    for (const b of data) {
      this.part[this.n++] = b;
      if (this.n === 16) this.flush();
    }
  }
  /** Ends the current run of data, padding it with zeros to a whole block. */
  flush(): void {
    if (this.n === 0) return;
    this.part.fill(0, this.n);
    for (let i = 0; i < 4; i++) this.y[i]! ^= (this.part[4 * i]! << 24) | (this.part[4 * i + 1]! << 16) | (this.part[4 * i + 2]! << 8) | this.part[4 * i + 3]!;
    gmul(this.y, this.h);
    this.n = 0;
  }
  bytes(): Uint8Array {
    const out = new Uint8Array(16);
    for (let i = 0; i < 4; i++) { const w = this.y[i]!; out[4 * i] = w >>> 24; out[4 * i + 1] = w >>> 16; out[4 * i + 2] = w >>> 8; out[4 * i + 3] = w; }
    return out;
  }
}
function lengths(a: number, c: number): Uint8Array {
  const out = new Uint8Array(16), v = new DataView(out.buffer);
  v.setUint32(0, Math.floor((a * 8) / 2 ** 32)); v.setUint32(4, (a * 8) >>> 0);
  v.setUint32(8, Math.floor((c * 8) / 2 ** 32)); v.setUint32(12, (c * 8) >>> 0);
  return out;
}
function increment(counter: Uint8Array, from = 0): void {
  for (let i = 15; i >= from; i--) { counter[i] = (counter[i]! + 1) & 255; if (counter[i] !== 0) break; }
}

export type Mode = "ecb" | "cbc" | "ctr" | "cfb" | "cfb8" | "ofb" | "gcm";

/** A cipher in progress: bytes in, bytes out; final() gives what is held back (and, for CBC, the padding). */
export class CipherState {
  readonly aes: Aes;
  readonly mode: Mode;
  readonly decrypt: boolean;
  autoPadding = true;
  readonly iv: Uint8Array;
  /** CBC's last cipher block; CTR's counter; CFB's and OFB's register. */
  readonly reg = new Uint8Array(16);
  /** Bytes held until a whole block is there (ECB, CBC); for CTR, CFB, OFB the key stream's unused bytes. */
  held = new Uint8Array(0);
  stream = new Uint8Array(16);
  used = 16;
  gcm?: { ghash: Ghash; j0: Uint8Array; aad: number; text: number; tag?: Uint8Array; tagLength: number; started: boolean };
  constructor(key: Uint8Array, mode: Mode, iv: Uint8Array, decrypt: boolean, tagLength = 16) {
    this.aes = new Aes(key);
    this.mode = mode;
    this.decrypt = decrypt;
    this.iv = iv;
    this.reg.set(iv.subarray(0, 16));
    if (mode === "gcm") {
      const h = new Uint8Array(16);
      this.aes.block(h, 0, h, 0);
      const ghash = new Ghash(h);
      let j0: Uint8Array;
      if (iv.length === 12) { j0 = new Uint8Array(16); j0.set(iv); j0[15] = 1; }
      else { const g = new Ghash(h); g.update(iv); g.flush(); g.update(lengths(0, iv.length)); j0 = g.bytes(); }
      this.gcm = { ghash, j0, aad: 0, text: 0, tagLength, started: false };
      this.reg.set(j0);
      increment(this.reg, 12);
    }
  }
  setAAD(aad: Uint8Array): void {
    const g = this.gcm!;
    g.ghash.update(aad);
    g.aad += aad.length;
  }
  /** The key stream's next byte (CTR, OFB, GCM). */
  #ks(): number {
    if (this.used === 16) {
      if (this.mode === "ofb") { this.aes.block(this.reg, 0, this.reg, 0); this.stream.set(this.reg); }
      else { this.aes.block(this.reg, 0, this.stream, 0); increment(this.reg, this.mode === "gcm" ? 12 : 0); }
      this.used = 0;
    }
    return this.stream[this.used++]!;
  }
  update(data: Uint8Array): Uint8Array {
    switch (this.mode) {
      case "ctr": case "ofb": { const out = new Uint8Array(data.length); for (let i = 0; i < data.length; i++) out[i] = data[i]! ^ this.#ks(); return out; }
      case "gcm": {
        const g = this.gcm!;
        if (!g.started) { g.ghash.flush(); g.started = true; }
        const out = new Uint8Array(data.length);
        for (let i = 0; i < data.length; i++) out[i] = data[i]! ^ this.#ks();
        g.ghash.update(this.decrypt ? data : out);
        g.text += data.length;
        return out;
      }
      case "cfb": {
        const out = new Uint8Array(data.length);
        for (let i = 0; i < data.length; i++) {
          if (this.used === 16) { this.aes.block(this.reg, 0, this.stream, 0); this.used = 0; }
          const c = data[i]! ^ this.stream[this.used]!;
          out[i] = c;
          this.reg[this.used++] = this.decrypt ? data[i]! : c;
        }
        return out;
      }
      case "cfb8": {
        const out = new Uint8Array(data.length);
        for (let i = 0; i < data.length; i++) {
          this.aes.block(this.reg, 0, this.stream, 0);
          const c = data[i]! ^ this.stream[0]!;
          out[i] = c;
          this.reg.copyWithin(0, 1);
          this.reg[15] = this.decrypt ? data[i]! : c;
        }
        return out;
      }
      default: return this.#blocks(data, false);
    }
  }
  /** ECB and CBC: whole blocks out; when decrypting with padding, the last block is held until final(). */
  #blocks(data: Uint8Array, end: boolean): Uint8Array {
    const all = new Uint8Array(this.held.length + data.length);
    all.set(this.held); all.set(data, this.held.length);
    let n = all.length - (all.length % 16);
    if (this.decrypt && this.autoPadding && !end && n === all.length && n > 0) n -= 16;
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i += 16) {
      if (this.mode === "cbc") {
        if (this.decrypt) {
          this.aes.block(all, i, out, i, true);
          for (let j = 0; j < 16; j++) out[i + j]! ^= this.reg[j]!;
          this.reg.set(all.subarray(i, i + 16));
        } else {
          for (let j = 0; j < 16; j++) this.reg[j]! ^= all[i + j]!;
          this.aes.block(this.reg, 0, this.reg, 0);
          out.set(this.reg, i);
        }
      } else this.aes.block(all, i, out, i, this.decrypt);
    }
    this.held = all.slice(n);
    return out;
  }
  /** What is left; throws "bad decrypt" for wrong padding, or "unable to authenticate" for a wrong GCM tag. */
  final(): Uint8Array {
    if (this.mode === "gcm") {
      const g = this.gcm!;
      g.ghash.flush();
      g.ghash.update(lengths(g.aad, g.text));
      const s = g.ghash.bytes(), e = new Uint8Array(16);
      this.aes.block(g.j0, 0, e, 0);
      for (let i = 0; i < 16; i++) s[i]! ^= e[i]!;
      const tag = s.subarray(0, g.tagLength);
      if (this.decrypt) {
        if (!g.tag || !equal(g.tag, tag)) throw new Error("Unsupported state or unable to authenticate data");
      } else g.tag = tag;
      return new Uint8Array(0);
    }
    if (this.mode !== "ecb" && this.mode !== "cbc") return new Uint8Array(0);
    if (!this.decrypt) {
      if (this.autoPadding) {
        const pad = 16 - this.held.length;
        const last = new Uint8Array(pad).fill(pad);
        return this.#blocks(last, true);
      }
      if (this.held.length) throw badLength();
      return new Uint8Array(0);
    }
    if (this.held.length % 16) throw badLength();
    const out = this.#blocks(new Uint8Array(0), true);
    if (!this.autoPadding) return out;
    const pad = out[out.length - 1] ?? 0;
    if (out.length === 0 || pad < 1 || pad > 16 || out.subarray(out.length - pad).some((x) => x !== pad)) {
      throw Object.assign(new Error("error:1C800064:Provider routines::bad decrypt"), { code: "ERR_OSSL_BAD_DECRYPT", library: "Provider routines", reason: "bad decrypt" });
    }
    return out.subarray(0, out.length - pad);
  }
}
function badLength(): Error {
  return Object.assign(new Error("error:1C80006B:Provider routines::wrong final block length"), { code: "ERR_OSSL_WRONG_FINAL_BLOCK_LENGTH", library: "Provider routines", reason: "wrong final block length" });
}
function equal(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i]! ^ b[i]!;
  return d === 0;
}

/** The ciphers there are: key length, IV length (0 for none) and mode, by name. */
export const CIPHERS: Record<string, { key: number; iv: number; mode: Mode; block: number }> = {};
for (const bits of [128, 192, 256]) {
  for (const mode of ["ecb", "cbc", "ctr", "cfb", "cfb8", "ofb", "gcm"] as Mode[]) {
    CIPHERS[`aes-${bits}-${mode}`] = { key: bits / 8, iv: mode === "ecb" ? 0 : mode === "gcm" ? 12 : 16, mode, block: mode === "ecb" || mode === "cbc" ? 16 : 1 };
  }
  CIPHERS[`aes${bits}`] = CIPHERS[`aes-${bits}-cbc`]!;
  CIPHERS[`id-aes${bits}-gcm`] = CIPHERS[`aes-${bits}-gcm`]!;
}
