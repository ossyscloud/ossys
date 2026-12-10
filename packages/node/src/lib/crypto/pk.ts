// Public-key arithmetic for node:crypto, in BigInt: Ed25519 (RFC 8032), X25519 (RFC 7748), ECDSA and ECDH on the
// NIST curves P-256, P-384 and P-521 and on secp256k1, and RSA (RFC 8017: PKCS #1 v1.5 and PSS signatures, OAEP and
// v1.5 encryption, key generation). Not constant-time: what JavaScript's integers allow.
import { digestOnce, makeHash } from "./hash.ts";

// ---- integers ----
export function toBig(b: Uint8Array): bigint {
  let hex = "";
  for (const x of b) hex += x.toString(16).padStart(2, "0");
  return hex ? BigInt(`0x${hex}`) : 0n;
}
export function fromBig(n: bigint, len: number): Uint8Array {
  const out = new Uint8Array(len);
  for (let i = len - 1; i >= 0 && n > 0n; i--, n >>= 8n) out[i] = Number(n & 255n);
  return out;
}
/** The fewest bytes that hold n (one for zero). */
export function bigBytes(n: bigint): Uint8Array { return fromBig(n, Math.max(1, Math.ceil(bitLength(n) / 8))); }
export function bitLength(n: bigint): number { return n === 0n ? 0 : n.toString(2).length; }
const le = (b: Uint8Array) => toBig(new Uint8Array(b).reverse());
const toLe = (n: bigint, len: number) => fromBig(n, len).reverse();
export const mod = (a: bigint, m: bigint): bigint => { const r = a % m; return r < 0n ? r + m : r; };
export function modPow(b: bigint, e: bigint, m: bigint): bigint {
  let r = 1n;
  b = mod(b, m);
  for (; e > 0n; e >>= 1n, b = (b * b) % m) if (e & 1n) r = (r * b) % m;
  return r;
}
export function modInv(a: bigint, m: bigint): bigint {
  let [r0, r1, s0, s1] = [mod(a, m), m, 1n, 0n];
  while (r1 !== 0n) { const q = r0 / r1; [r0, r1] = [r1, r0 - q * r1]; [s0, s1] = [s1, s0 - q * s1]; }
  if (r0 !== 1n) throw new Error("not invertible");
  return mod(s0, m);
}
const gcd = (a: bigint, b: bigint): bigint => { while (b) [a, b] = [b, a % b]; return a; };

export function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 65536) crypto.getRandomValues(out.subarray(i, Math.min(n, i + 65536)));
  return out;
}
/** A random integer in [1, n - 1]. */
function randomBelow(n: bigint): bigint {
  const bytes = Math.ceil(bitLength(n) / 8), extra = BigInt(bytes * 8 - bitLength(n));
  for (;;) { const k = toBig(randomBytes(bytes)) >> extra; if (k > 0n && k < n) return k; }
}

// ---- Ed25519 ----
const P25519 = 2n ** 255n - 19n;
const L25519 = 2n ** 252n + 27742317777372353535851937790883648493n;
let ED: { d: bigint; d2: bigint; i: bigint; B: Ext } | null = null;
type Ext = [bigint, bigint, bigint, bigint];
function ed(): NonNullable<typeof ED> {
  if (ED) return ED;
  const p = P25519;
  const d = mod(-121665n * modInv(121666n, p), p);
  const i = modPow(2n, (p - 1n) / 4n, p);
  const y = mod(4n * modInv(5n, p), p);
  const x = edX(y, 0, d, i, p)!;
  ED = { d, d2: mod(2n * d, p), i, B: [x, y, 1n, mod(x * y, p)] };
  return ED;
}
function edX(y: bigint, sign: number, d: bigint, i: bigint, p: bigint): bigint | null {
  const x2 = mod((y * y - 1n) * modInv(d * y * y + 1n, p), p);
  if (x2 === 0n) return sign ? null : 0n;
  let x = modPow(x2, (p + 3n) / 8n, p);
  if (mod(x * x - x2, p) !== 0n) x = mod(x * i, p);
  if (mod(x * x - x2, p) !== 0n) return null;
  if (Number(x & 1n) !== sign) x = p - x;
  return x;
}
function edAdd(P: Ext, Q: Ext): Ext {
  const p = P25519, { d2 } = ed();
  const A = mod((P[1] - P[0]) * (Q[1] - Q[0]), p), B = mod((P[1] + P[0]) * (Q[1] + Q[0]), p);
  const C = mod(P[3] * d2 * Q[3], p), D = mod(P[2] * 2n * Q[2], p);
  const E = B - A, F = D - C, G = D + C, H = B + A;
  return [mod(E * F, p), mod(G * H, p), mod(F * G, p), mod(E * H, p)];
}
function edMul(s: bigint, P: Ext): Ext {
  let Q: Ext = [0n, 1n, 1n, 0n];
  for (let i = bitLength(s) - 1; i >= 0; i--) { Q = edAdd(Q, Q); if ((s >> BigInt(i)) & 1n) Q = edAdd(Q, P); }
  return Q;
}
function edEncode(P: Ext): Uint8Array {
  const zi = modInv(P[2], P25519);
  const x = mod(P[0] * zi, P25519), y = mod(P[1] * zi, P25519);
  return toLe(y | ((x & 1n) << 255n), 32);
}
function edDecode(b: Uint8Array): Ext | null {
  if (b.length !== 32) return null;
  const n = le(b), y = n & ((1n << 255n) - 1n);
  if (y >= P25519) return null;
  const { d, i } = ed();
  const x = edX(y, Number(n >> 255n), d, i, P25519);
  return x === null ? null : [x, y, 1n, mod(x * y, P25519)];
}
function edSecret(seed: Uint8Array): { a: bigint; prefix: Uint8Array } {
  const h = digestOnce("sha512", seed);
  const a = h.slice(0, 32);
  a[0]! &= 248; a[31]! &= 127; a[31]! |= 64;
  return { a: le(a), prefix: h.slice(32) };
}
const cat = (...parts: Uint8Array[]) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };
export const ed25519 = {
  publicKey(seed: Uint8Array): Uint8Array { return edEncode(edMul(edSecret(seed).a, ed().B)); },
  sign(seed: Uint8Array, msg: Uint8Array): Uint8Array {
    const { a, prefix } = edSecret(seed);
    const A = edEncode(edMul(a, ed().B));
    const r = mod(le(digestOnce("sha512", cat(prefix, msg))), L25519);
    const R = edEncode(edMul(r, ed().B));
    const k = mod(le(digestOnce("sha512", cat(R, A, msg))), L25519);
    return cat(R, toLe(mod(r + k * a, L25519), 32));
  },
  verify(pub: Uint8Array, msg: Uint8Array, sig: Uint8Array): boolean {
    if (sig.length !== 64) return false;
    const A = edDecode(pub), R = sig.subarray(0, 32), S = le(sig.subarray(32));
    if (!A || S >= L25519 || !edDecode(R)) return false;
    const k = mod(le(digestOnce("sha512", cat(R, pub, msg))), L25519);
    // [S]B - [k]A must encode as R.
    const kA = edMul(k, A);
    const check = edAdd(edMul(S, ed().B), [P25519 - kA[0], kA[1], kA[2], P25519 - kA[3]]);
    const e = edEncode(check);
    return e.every((x, j) => x === R[j]);
  },
};

// ---- X25519 ----
export function x25519(scalar: Uint8Array, u: Uint8Array): Uint8Array {
  const p = P25519, k0 = new Uint8Array(scalar);
  k0[0]! &= 248; k0[31]! &= 127; k0[31]! |= 64;
  const k = le(k0), x1 = le(u) & ((1n << 255n) - 1n);
  let x2 = 1n, z2 = 0n, x3 = x1, z3 = 1n, swap = 0n;
  for (let t = 254n; t >= 0n; t--) {
    const kt = (k >> t) & 1n;
    if (swap ^ kt) { [x2, x3] = [x3, x2]; [z2, z3] = [z3, z2]; }
    swap = kt;
    const A = x2 + z2, AA = mod(A * A, p), B = x2 - z2, BB = mod(B * B, p), E = AA - BB;
    const C = x3 + z3, D = x3 - z3, DA = mod(D * A, p), CB = mod(C * B, p);
    x3 = mod((DA + CB) ** 2n, p); z3 = mod(x1 * (DA - CB) ** 2n, p);
    x2 = mod(AA * BB, p); z2 = mod(E * (AA + 121665n * E), p);
  }
  if (swap) { x2 = x3; z2 = z3; }
  return toLe(mod(x2 * modPow(z2, p - 2n, p), p), 32);
}
export const x25519Base = (scalar: Uint8Array) => x25519(scalar, toLe(9n, 32));

// ---- short Weierstrass curves ----
export interface Curve { name: string; p: bigint; a: bigint; b: bigint; n: bigint; G: [bigint, bigint]; size: number; oid: string; aliases: string[] }
const h = (s: string) => BigInt(`0x${s}`);
export const CURVES: Record<string, Curve> = {};
function curve(name: string, oid: string, aliases: string[], p: bigint, a: bigint, b: string, n: string, gx: string, gy: string): void {
  const c: Curve = { name, p, a: mod(a, p), b: h(b), n: h(n), G: [h(gx), h(gy)], size: Math.ceil(bitLength(p) / 8), oid, aliases };
  for (const k of [name, ...aliases]) CURVES[k] = c;
}
{
  const p256 = 2n ** 256n - 2n ** 224n + 2n ** 192n + 2n ** 96n - 1n;
  curve("prime256v1", "1.2.840.10045.3.1.7", ["P-256", "secp256r1"], p256, -3n, "5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604b",
    "ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551", "6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296", "4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5");
  curve("secp384r1", "1.3.132.0.34", ["P-384"], 2n ** 384n - 2n ** 128n - 2n ** 96n + 2n ** 32n - 1n, -3n,
    "b3312fa7e23ee7e4988e056be3f82d19181d9c6efe8141120314088f5013875ac656398d8a2ed19d2a85c8edd3ec2aef",
    "ffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973",
    "aa87ca22be8b05378eb1c71ef320ad746e1d3b628ba79b9859f741e082542a385502f25dbf55296c3a545e3872760ab7",
    "3617de4a96262c6f5d9e98bf9292dc29f8f41dbd289a147ce9da3113b5f0b8c00a60b1ce1d7e819d7a431d7c90ea0e5f");
  curve("secp521r1", "1.3.132.0.35", ["P-521"], 2n ** 521n - 1n, -3n,
    "0051953eb9618e1c9a1f929a21a0b68540eea2da725b99b315f3b8b489918ef109e156193951ec7e937b1652c0bd3bb1bf073573df883d2c34f1ef451fd46b503f00",
    "01fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffa51868783bf2f966b7fcc0148f709a5d03bb5c9b8899c47aebb6fb71e91386409",
    "00c6858e06b70404e9cd9e3ecb662395b4429c648139053fb521f828af606b4d3dbaa14b5e77efe75928fe1dc127a2ffa8de3348b3c1856a429bf97e7e31c2e5bd66",
    "011839296a789a3bc0045c8a5fb42c7d1bd998f54449579b446817afbd17273e662c97ee72995ef42640c550b9013fad0761353c7086a272c24088be94769fd16650");
  curve("secp256k1", "1.3.132.0.10", [], 2n ** 256n - 2n ** 32n - 977n, 0n, "7",
    "fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141", "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798", "483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8");
}
export const curveNames = ["prime256v1", "secp256k1", "secp384r1", "secp521r1"];
/** The JWK name of a curve. */
export const jwkCurve = (c: Curve): string => c.aliases.find((a) => a.startsWith("P-")) ?? c.name;

type Jac = [bigint, bigint, bigint];
function jDouble(c: Curve, [X, Y, Z]: Jac): Jac {
  const p = c.p;
  if (Y === 0n || Z === 0n) return [0n, 1n, 0n];
  const YY = mod(Y * Y, p), S = mod(4n * X * YY, p), Z2 = mod(Z * Z, p);
  const M = mod(3n * X * X + c.a * Z2 * Z2, p);
  const X3 = mod(M * M - 2n * S, p);
  return [X3, mod(M * (S - X3) - 8n * YY * YY, p), mod(2n * Y * Z, p)];
}
function jAdd(c: Curve, P: Jac, Q: Jac): Jac {
  if (P[2] === 0n) return Q;
  if (Q[2] === 0n) return P;
  const p = c.p;
  const Z1Z1 = mod(P[2] * P[2], p), Z2Z2 = mod(Q[2] * Q[2], p);
  const U1 = mod(P[0] * Z2Z2, p), U2 = mod(Q[0] * Z1Z1, p);
  const S1 = mod(P[1] * Z2Z2 * Q[2], p), S2 = mod(Q[1] * Z1Z1 * P[2], p);
  if (U1 === U2) return S1 === S2 ? jDouble(c, P) : [0n, 1n, 0n];
  const H = mod(U2 - U1, p), R = mod(S2 - S1, p), HH = mod(H * H, p), HHH = mod(HH * H, p), V = mod(U1 * HH, p);
  const X3 = mod(R * R - HHH - 2n * V, p);
  return [X3, mod(R * (V - X3) - S1 * HHH, p), mod(H * P[2] * Q[2], p)];
}
function jMul(c: Curve, k: bigint, P: [bigint, bigint]): Jac {
  let R: Jac = [0n, 1n, 0n];
  const J: Jac = [P[0], P[1], 1n];
  for (let i = bitLength(k) - 1; i >= 0; i--) { R = jDouble(c, R); if ((k >> BigInt(i)) & 1n) R = jAdd(c, R, J); }
  return R;
}
function affine(c: Curve, [X, Y, Z]: Jac): [bigint, bigint] | null {
  if (Z === 0n) return null;
  const zi = modInv(Z, c.p), zi2 = mod(zi * zi, c.p);
  return [mod(X * zi2, c.p), mod(Y * zi2 * zi, c.p)];
}
export function onCurve(c: Curve, [x, y]: [bigint, bigint]): boolean {
  return x < c.p && y < c.p && mod(y * y - (x * x * x + c.a * x + c.b), c.p) === 0n;
}
/** A point from its encoding (uncompressed 04, compressed 02/03, hybrid 06/07), or null. */
export function decodePoint(c: Curve, b: Uint8Array): [bigint, bigint] | null {
  const n = c.size;
  if ((b[0] === 4 || b[0] === 6 || b[0] === 7) && b.length === 2 * n + 1) {
    const pt: [bigint, bigint] = [toBig(b.subarray(1, n + 1)), toBig(b.subarray(n + 1))];
    return onCurve(c, pt) ? pt : null;
  }
  if ((b[0] === 2 || b[0] === 3) && b.length === n + 1) {
    const x = toBig(b.subarray(1));
    if (x >= c.p) return null;
    // Every curve here has p = 3 mod 4, so a square root is a power.
    let y = modPow(mod(x * x * x + c.a * x + c.b, c.p), (c.p + 1n) / 4n, c.p);
    if (Number(y & 1n) !== (b[0] & 1)) y = c.p - y;
    const pt: [bigint, bigint] = [x, y];
    return onCurve(c, pt) ? pt : null;
  }
  return null;
}
export function encodePoint(c: Curve, [x, y]: [bigint, bigint], form: "uncompressed" | "compressed" | "hybrid" = "uncompressed"): Uint8Array {
  if (form === "compressed") return cat(Uint8Array.of(2 + Number(y & 1n)), fromBig(x, c.size));
  return cat(Uint8Array.of(form === "hybrid" ? 6 + Number(y & 1n) : 4), fromBig(x, c.size), fromBig(y, c.size));
}
export const ec = {
  generate(c: Curve): bigint { return randomBelow(c.n); },
  publicOf(c: Curve, d: bigint): [bigint, bigint] { return affine(c, jMul(c, d, c.G))!; },
  /** ECDH: the x coordinate of d times the other side's point. */
  shared(c: Curve, d: bigint, Q: [bigint, bigint]): Uint8Array {
    const S = affine(c, jMul(c, d, Q));
    if (!S) throw new Error("Failed to compute ECDH key");
    return fromBig(S[0], c.size);
  },
  /** The hash as an integer of the order's length (SEC 1, 4.1.3). */
  e(c: Curve, digest: Uint8Array): bigint {
    const bits = bitLength(c.n);
    let e = toBig(digest);
    if (digest.length * 8 > bits) e >>= BigInt(digest.length * 8 - bits);
    return e;
  },
  sign(c: Curve, d: bigint, digest: Uint8Array): [bigint, bigint] {
    const e = ec.e(c, digest);
    for (;;) {
      const k = randomBelow(c.n);
      const R = affine(c, jMul(c, k, c.G))!;
      const r = mod(R[0], c.n);
      if (r === 0n) continue;
      const s = mod(modInv(k, c.n) * (e + r * d), c.n);
      if (s !== 0n) return [r, s];
    }
  },
  verify(c: Curve, Q: [bigint, bigint], digest: Uint8Array, r: bigint, s: bigint): boolean {
    if (r <= 0n || r >= c.n || s <= 0n || s >= c.n) return false;
    const w = modInv(s, c.n), e = ec.e(c, digest);
    const X = affine(c, jAdd(c, jMul(c, mod(e * w, c.n), c.G), jMul(c, mod(r * w, c.n), Q)));
    return X !== null && mod(X[0], c.n) === r;
  },
};

// ---- RSA ----
export interface RsaPublic { n: bigint; e: bigint }
export interface RsaPrivate extends RsaPublic { d: bigint; p: bigint; q: bigint; dp: bigint; dq: bigint; qi: bigint }

let SMALL: bigint[] | null = null;
function smallPrimes(): bigint[] {
  if (SMALL) return SMALL;
  const out: bigint[] = [];
  for (let n = 3; out.length < 300; n += 2) if (out.every((p) => n % Number(p) !== 0)) out.push(BigInt(n));
  SMALL = out;
  return out;
}
export function isProbablePrime(n: bigint, rounds = 0): boolean {
  if (n < 2n) return false;
  for (const p of [2n, ...smallPrimes()]) { if (n === p) return true; if (n % p === 0n) return false; }
  let d = n - 1n, s = 0;
  while (!(d & 1n)) { d >>= 1n; s++; }
  const bits = bitLength(n);
  rounds ||= bits >= 1300 ? 2 : bits >= 850 ? 3 : bits >= 650 ? 4 : bits >= 300 ? 8 : 20;
  next: for (let i = 0; i < rounds; i++) {
    const a = 2n + randomBelow(n - 3n);
    let x = modPow(a, d, n);
    if (x === 1n || x === n - 1n) continue;
    for (let r = 1; r < s; r++) { x = (x * x) % n; if (x === n - 1n) continue next; }
    return false;
  }
  return true;
}
/** A random prime of exactly `bits` bits (the top two set, so that two make a modulus of twice the length). */
export function randomPrime(bits: number, accept: (p: bigint) => boolean = () => true): bigint {
  const bytes = Math.ceil(bits / 8), drop = BigInt(bytes * 8 - bits);
  for (;;) {
    let p = toBig(randomBytes(bytes)) >> drop;
    p |= (3n << BigInt(bits - 2)) | 1n;
    if (isProbablePrime(p) && accept(p)) return p;
  }
}
export function rsaGenerate(bits: number, e = 65537n): RsaPrivate {
  for (;;) {
    const p = randomPrime(bits - (bits >> 1), (x) => gcd(e, x - 1n) === 1n);
    const q = randomPrime(bits >> 1, (x) => gcd(e, x - 1n) === 1n);
    if (p === q) continue;
    const n = p * q;
    if (bitLength(n) !== bits) continue;
    const lambda = ((p - 1n) * (q - 1n)) / gcd(p - 1n, q - 1n);
    const d = modInv(e, lambda);
    const [P, Q] = p > q ? [p, q] : [q, p];
    return { n, e, d, p: P, q: Q, dp: d % (P - 1n), dq: d % (Q - 1n), qi: modInv(Q, P) };
  }
}
export const rsaBytes = (k: RsaPublic) => Math.ceil(bitLength(k.n) / 8);
function rsaPrivateOp(k: RsaPrivate, m: bigint): bigint {
  if (!k.p || !k.q) return modPow(m, k.d, k.n);
  const m1 = modPow(m, k.dp, k.p), m2 = modPow(m, k.dq, k.q);
  return m2 + k.q * mod(k.qi * (m1 - m2), k.p);
}
function mgf1(hash: string, seed: Uint8Array, len: number): Uint8Array {
  const out = new Uint8Array(len), c = new Uint8Array(4);
  for (let i = 0, o = 0; o < len; i++) {
    new DataView(c.buffer).setUint32(0, i);
    const d = digestOnce(hash, cat(seed, c));
    out.set(d.subarray(0, Math.min(d.length, len - o)), o);
    o += d.length;
  }
  return out;
}
const OIDS: Record<string, string> = {
  md5: "1.2.840.113549.2.5", sha1: "1.3.14.3.2.26", sha224: "2.16.840.1.101.3.4.2.4", sha256: "2.16.840.1.101.3.4.2.1",
  sha384: "2.16.840.1.101.3.4.2.2", sha512: "2.16.840.1.101.3.4.2.3", "sha512-224": "2.16.840.1.101.3.4.2.5", "sha512-256": "2.16.840.1.101.3.4.2.6",
  "sha3-224": "2.16.840.1.101.3.4.2.7", "sha3-256": "2.16.840.1.101.3.4.2.8", "sha3-384": "2.16.840.1.101.3.4.2.9", "sha3-512": "2.16.840.1.101.3.4.2.10",
};
/** DigestInfo (PKCS #1's DER of the hash's identifier and the hash), built rather than kept as prefixes. */
function digestInfo(hash: string, digest: Uint8Array): Uint8Array {
  const oid = OIDS[hash];
  if (!oid) throw new Error("Digest method not supported for RSA signatures");
  const parts = oid.split(".").map(Number);
  const body: number[] = [parts[0]! * 40 + parts[1]!];
  for (const v of parts.slice(2)) { const s: number[] = []; let x = v; do { s.unshift(x & 127); x = Math.floor(x / 128); } while (x); for (let i = 0; i < s.length - 1; i++) s[i]! |= 128; body.push(...s); }
  const oidDer = [6, body.length, ...body];
  const alg = [0x30, oidDer.length + 2, ...oidDer, 5, 0];
  const oct = [4, digest.length, ...digest];
  const inner = [...alg, ...oct];
  return Uint8Array.from([0x30, inner.length, ...inner]);
}
export interface RsaOptions { padding?: number; saltLength?: number; hash: string; mgf1Hash?: string; label?: Uint8Array }
export const RSA_PKCS1_PADDING = 1, RSA_NO_PADDING = 3, RSA_PKCS1_OAEP_PADDING = 4, RSA_PKCS1_PSS_PADDING = 6;
export const RSA_PSS_SALTLEN_DIGEST = -1, RSA_PSS_SALTLEN_MAX_SIGN = -2, RSA_PSS_SALTLEN_AUTO = -2;

export const rsa = {
  sign(k: RsaPrivate, digest: Uint8Array, o: RsaOptions): Uint8Array {
    const len = rsaBytes(k);
    let em: Uint8Array;
    if (o.padding === RSA_PKCS1_PSS_PADDING) {
      const emBits = bitLength(k.n) - 1, emLen = Math.ceil(emBits / 8), hLen = digest.length;
      let sLen = o.saltLength ?? RSA_PSS_SALTLEN_MAX_SIGN;
      if (sLen === RSA_PSS_SALTLEN_DIGEST) sLen = hLen; else if (sLen < 0) sLen = emLen - hLen - 2;
      if (emLen < hLen + sLen + 2) throw new Error("error:0200006E:rsa routines::data too large for key size");
      const salt = randomBytes(sLen);
      const H = digestOnce(o.hash, cat(new Uint8Array(8), digest, salt));
      const db = new Uint8Array(emLen - hLen - 1);
      db[db.length - sLen - 1] = 1;
      db.set(salt, db.length - sLen);
      const mask = mgf1(o.mgf1Hash ?? o.hash, H, db.length);
      for (let i = 0; i < db.length; i++) db[i]! ^= mask[i]!;
      db[0]! &= 0xff >> (8 * emLen - emBits);
      em = cat(db, H, Uint8Array.of(0xbc));
    } else {
      const t = digestInfo(o.hash, digest);
      if (len < t.length + 11) throw new Error("error:0200006E:rsa routines::data too large for key size");
      em = new Uint8Array(len).fill(0xff);
      em[0] = 0; em[1] = 1; em[len - t.length - 1] = 0;
      em.set(t, len - t.length);
    }
    return fromBig(rsaPrivateOp(k, toBig(em)), len);
  },
  verify(k: RsaPublic, digest: Uint8Array, sig: Uint8Array, o: RsaOptions): boolean {
    const len = rsaBytes(k);
    if (sig.length !== len) return false;
    const s = toBig(sig);
    if (s >= k.n) return false;
    const m = modPow(s, k.e, k.n);
    if (o.padding === RSA_PKCS1_PSS_PADDING) {
      const emBits = bitLength(k.n) - 1, emLen = Math.ceil(emBits / 8), hLen = digest.length;
      const em = fromBig(m, emLen);
      if (em[emLen - 1] !== 0xbc || bitLength(m) > emBits) return false;
      const db = em.slice(0, emLen - hLen - 1), H = em.subarray(emLen - hLen - 1, emLen - 1);
      const mask = mgf1(o.mgf1Hash ?? o.hash, H, db.length);
      for (let i = 0; i < db.length; i++) db[i]! ^= mask[i]!;
      db[0]! &= 0xff >> (8 * emLen - emBits);
      let i = 0;
      while (i < db.length && db[i] === 0) i++;
      if (db[i] !== 1) return false;
      const salt = db.subarray(i + 1);
      const want = o.saltLength === RSA_PSS_SALTLEN_DIGEST ? hLen : o.saltLength !== undefined && o.saltLength >= 0 ? o.saltLength : -1;
      if (want >= 0 && salt.length !== want) return false;
      const H2 = digestOnce(o.hash, cat(new Uint8Array(8), digest, salt));
      return H2.every((x, j) => x === H[j]);
    }
    const em = fromBig(m, len), t = digestInfo(o.hash, digest);
    const want = new Uint8Array(len).fill(0xff);
    want[0] = 0; want[1] = 1; want[len - t.length - 1] = 0; want.set(t, len - t.length);
    let d = 0;
    for (let i = 0; i < len; i++) d |= em[i]! ^ want[i]!;
    return d === 0;
  },
  /** publicEncrypt (OAEP, v1.5 type 2, none) and privateEncrypt (v1.5 type 1, none). */
  encrypt(k: RsaPublic | RsaPrivate, data: Uint8Array, o: RsaOptions, priv: boolean): Uint8Array {
    const len = rsaBytes(k);
    let em: Uint8Array;
    if (o.padding === RSA_NO_PADDING) {
      if (data.length !== len) throw new Error("error:0200006E:rsa routines::data too large for key size");
      em = data;
    } else if (o.padding === RSA_PKCS1_OAEP_PADDING && !priv) {
      const hLen = makeHash(o.hash)!.outLen;
      if (data.length > len - 2 * hLen - 2) throw new Error("error:0200006E:rsa routines::data too large for key size");
      const db = new Uint8Array(len - hLen - 1);
      db.set(digestOnce(o.hash, o.label ?? new Uint8Array(0)));
      db[db.length - data.length - 1] = 1;
      db.set(data, db.length - data.length);
      const seed = randomBytes(hLen);
      const dbMask = mgf1(o.mgf1Hash ?? o.hash, seed, db.length);
      for (let i = 0; i < db.length; i++) db[i]! ^= dbMask[i]!;
      const seedMask = mgf1(o.mgf1Hash ?? o.hash, db, hLen);
      for (let i = 0; i < hLen; i++) seed[i]! ^= seedMask[i]!;
      em = cat(Uint8Array.of(0), seed, db);
    } else {
      if (data.length > len - 11) throw new Error("error:0200006E:rsa routines::data too large for key size");
      em = new Uint8Array(len);
      em[1] = priv ? 1 : 2;
      const ps = em.subarray(2, len - data.length - 1);
      if (priv) ps.fill(0xff);
      else for (let i = 0; i < ps.length; i++) { let b = 0; while (b === 0) b = randomBytes(1)[0]!; ps[i] = b; }
      em.set(data, len - data.length);
    }
    const m = toBig(em);
    if (m >= k.n) throw new Error("error:0200006E:rsa routines::data too large for modulus");
    return fromBig(priv ? rsaPrivateOp(k as RsaPrivate, m) : modPow(m, k.e, k.n), len);
  },
  /** privateDecrypt (OAEP, v1.5 type 2, none) and publicDecrypt (v1.5 type 1, none). */
  decrypt(k: RsaPublic | RsaPrivate, data: Uint8Array, o: RsaOptions, priv: boolean): Uint8Array {
    const len = rsaBytes(k);
    const c = toBig(data);
    if (data.length > len || c >= k.n) throw new Error("error:0200006C:rsa routines::data greater than mod len");
    const em = fromBig(priv ? rsaPrivateOp(k as RsaPrivate, c) : modPow(c, k.e, k.n), len);
    if (o.padding === RSA_NO_PADDING) return em;
    if (o.padding === RSA_PKCS1_OAEP_PADDING && priv) {
      const hLen = makeHash(o.hash)!.outLen;
      const seed = em.slice(1, 1 + hLen), db = em.slice(1 + hLen);
      const seedMask = mgf1(o.mgf1Hash ?? o.hash, db, hLen);
      for (let i = 0; i < hLen; i++) seed[i]! ^= seedMask[i]!;
      const dbMask = mgf1(o.mgf1Hash ?? o.hash, seed, db.length);
      for (let i = 0; i < db.length; i++) db[i]! ^= dbMask[i]!;
      const lHash = digestOnce(o.hash, o.label ?? new Uint8Array(0));
      let ok = em[0] === 0 && lHash.every((x, j) => x === db[j]);
      let i = hLen;
      while (i < db.length && db[i] === 0) i++;
      ok &&= db[i] === 1;
      if (!ok) throw new Error("error:02000079:rsa routines::oaep decoding error");
      return db.slice(i + 1);
    }
    const type = priv ? 2 : 1;
    if (em[0] !== 0 || em[1] !== type) throw new Error(priv ? "error:0200009F:rsa routines::pkcs decoding error" : "error:0200008A:rsa routines::invalid padding");
    let i = 2;
    while (i < len && em[i] !== 0) { if (type === 1 && em[i] !== 0xff) throw new Error("error:0200008A:rsa routines::invalid padding"); i++; }
    if (i >= len || i < 10) throw new Error("error:0200009F:rsa routines::pkcs decoding error");
    return em.slice(i + 1);
  },
};
