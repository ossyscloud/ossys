// X25519 (RFC 7748) in constant time, for TLS's key exchange: field elements are sixteen limbs of 16 bits held in
// doubles (every product and sum stays well inside 2^53), carries are taken with floor division, never a branch on a
// secret, and the Montgomery ladder swaps by a mask. No BigInt: its arithmetic takes time by the size of the values.

type Fe = Float64Array;
const fe = (init?: readonly number[]): Fe => { const r = new Float64Array(16); if (init) r.set(init); return r; };
/** 121665, (A - 2) / 4 for curve25519. */
const A24 = fe([0xdb41, 1]);

/** Carries each limb into the next; the top limb's carry comes round to the bottom times 38 (2^256 = 38 mod p). */
function carry(o: Fe): void {
  for (let i = 0; i < 16; i++) {
    o[i]! += 65536;
    const c = Math.floor(o[i]! / 65536);
    if (i < 15) o[i + 1]! += c - 1; else o[0]! += 38 * (c - 1);
    o[i]! -= c * 65536;
  }
}
/** Swaps p and q when bit is 1, leaves them when it is 0, the same work either way. */
function swap(p: Fe, q: Fe, bit: number): void {
  const mask = -bit | 0;
  for (let i = 0; i < 16; i++) {
    const t = mask & ((p[i]! | 0) ^ (q[i]! | 0));
    p[i] = (p[i]! | 0) ^ t;
    q[i] = (q[i]! | 0) ^ t;
  }
}
function add(o: Fe, a: Fe, b: Fe): void { for (let i = 0; i < 16; i++) o[i] = a[i]! + b[i]!; }
function sub(o: Fe, a: Fe, b: Fe): void { for (let i = 0; i < 16; i++) o[i] = a[i]! - b[i]!; }
const T = new Float64Array(31);
function mul(o: Fe, a: Fe, b: Fe): void {
  T.fill(0);
  for (let i = 0; i < 16; i++) { const x = a[i]!; for (let j = 0; j < 16; j++) T[i + j]! += x * b[j]!; }
  for (let i = 0; i < 15; i++) T[i]! += 38 * T[i + 16]!;
  for (let i = 0; i < 16; i++) o[i] = T[i]!;
  carry(o);
  carry(o);
}
/** a^(p-2): the inverse, by a fixed chain (p - 2 = 2^255 - 21: every bit set but 2 and 4). */
function invert(o: Fe, a: Fe): void {
  const c = fe();
  c.set(a);
  for (let i = 253; i >= 0; i--) {
    mul(c, c, c);
    if (i !== 2 && i !== 4) mul(c, c, a);
  }
  o.set(c);
}
/** The element's canonical 32 bytes, little-endian (reduced below p by two masked subtractions). */
function pack(out: Uint8Array, n: Fe): void {
  const t = fe(), m = fe();
  t.set(n);
  carry(t); carry(t); carry(t);
  for (let j = 0; j < 2; j++) {
    m[0] = t[0]! - 0xffed;
    for (let i = 1; i < 15; i++) {
      m[i] = t[i]! - 0xffff - ((m[i - 1]! >> 16) & 1);
      m[i - 1] = m[i - 1]! & 0xffff;
    }
    m[15] = t[15]! - 0x7fff - ((m[14]! >> 16) & 1);
    const borrow = (m[15]! >> 16) & 1;
    m[14] = m[14]! & 0xffff;
    swap(t, m, 1 - borrow);
  }
  for (let i = 0; i < 16; i++) { out[2 * i] = t[i]! & 0xff; out[2 * i + 1] = (t[i]! >> 8) & 0xff; }
}
function unpack(o: Fe, b: Uint8Array): void {
  for (let i = 0; i < 16; i++) o[i] = b[2 * i]! + (b[2 * i + 1]! << 8);
  o[15] = o[15]! & 0x7fff;
}

/** scalar * u: the shared secret (or, with u = 9, the public key). */
export function x25519(scalar: Uint8Array, u: Uint8Array): Uint8Array {
  const k = new Uint8Array(32);
  k.set(scalar.subarray(0, 32));
  k[0]! &= 248; k[31]! &= 127; k[31]! |= 64;
  const x1 = fe(), x2 = fe([1]), z2 = fe(), x3 = fe(), z3 = fe([1]);
  const a = fe(), aa = fe(), b = fe(), bb = fe(), e = fe(), c = fe(), d = fe(), da = fe(), cb = fe();
  unpack(x1, u);
  x3.set(x1);
  let swapped = 0;
  for (let t = 254; t >= 0; t--) {
    const bit = (k[t >> 3]! >> (t & 7)) & 1;
    swapped ^= bit;
    swap(x2, x3, swapped); swap(z2, z3, swapped);
    swapped = bit;
    add(a, x2, z2); mul(aa, a, a);
    sub(b, x2, z2); mul(bb, b, b);
    sub(e, aa, bb);
    add(c, x3, z3); sub(d, x3, z3);
    mul(da, d, a); mul(cb, c, b);
    add(x3, da, cb); mul(x3, x3, x3);
    sub(z3, da, cb); mul(z3, z3, z3); mul(z3, z3, x1);
    mul(x2, aa, bb);
    mul(z2, e, A24); add(z2, z2, aa); mul(z2, z2, e);
  }
  swap(x2, x3, swapped); swap(z2, z3, swapped);
  invert(z2, z2);
  mul(x2, x2, z2);
  const out = new Uint8Array(32);
  pack(out, x2);
  k.fill(0);
  return out;
}
const BASE = (() => { const b = new Uint8Array(32); b[0] = 9; return b; })();
export const x25519Base = (scalar: Uint8Array): Uint8Array => x25519(scalar, BASE);
