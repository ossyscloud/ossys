// Finite-field Diffie-Hellman for node:crypto: createDiffieHellman, getDiffieHellman (the MODP groups of RFC 2409 and
// RFC 3526), DiffieHellman and DiffieHellmanGroup. The groups' primes are not stored: each is 2^n - 2^(n-64) - 1 +
// 2^64 * (floor(2^(n-130) * pi) + k), worked out from pi (Machin's formula, in exact integers) the first time it is used.
// In BigInt, so not constant-time.
import { nodeError, argType } from "../../errors.ts";
import { Buffer } from "../buffer.ts";
import { bytesOf, out } from "./keys.ts";
import { bitLength, fromBig, isProbablePrime, modPow, randomBytes, toBig } from "./pk.ts";

const GROUPS: Record<string, [number, number]> = {
  modp1: [768, 149686], modp2: [1024, 129093], modp5: [1536, 741804], modp14: [2048, 124476],
  modp15: [3072, 1690314], modp16: [4096, 240904], modp17: [6144, 929484], modp18: [8192, 4743158],
};

/** floor(pi * 2^bits). */
function piBits(bits: number): bigint {
  const one = 1n << BigInt(bits + 32);
  const arctanInv = (x: bigint) => {
    let sum = 0n, term = one / x, n = 1n, sign = 1n;
    const x2 = x * x;
    while (term) { sum += sign * (term / n); term /= x2; n += 2n; sign = -sign; }
    return sum;
  };
  return (4n * (4n * arctanInv(5n) - arctanInv(239n))) >> 32n;
}
const primes = new Map<string, bigint>();
function groupPrime(name: string): bigint {
  const known = primes.get(name);
  if (known) return known;
  const [n, k] = GROUPS[name]!;
  const N = BigInt(n);
  const p = (1n << N) - (1n << (N - 64n)) - 1n + (1n << 64n) * (piBits(n - 130) + BigInt(k));
  primes.set(name, p);
  return p;
}

const DH_CHECK_P_NOT_PRIME = 1, DH_CHECK_P_NOT_SAFE_PRIME = 2, DH_NOT_SUITABLE_GENERATOR = 8;

function encoded(v: unknown, enc: unknown, name: string): Uint8Array {
  if (typeof v === "string") return bytesOf(v, enc ?? "utf8", name);
  return bytesOf(v, undefined, name);
}

const kState = Symbol("dh");
interface State { p: bigint; g: bigint; priv: bigint | null; pub: bigint | null; size: number; group: boolean; verifyError: number }

export class DiffieHellman {
  [kState]: State;
  constructor(prime: unknown, primeEncoding?: unknown, generator?: unknown, generatorEncoding?: unknown) {
    if (typeof primeEncoding !== "string" && primeEncoding !== undefined) {
      generatorEncoding = generator; generator = primeEncoding; primeEncoding = undefined;
    }
    let p: bigint;
    if (typeof prime === "number") {
      if (!Number.isInteger(prime) || prime < 2) throw nodeError("ERR_OSSL_BN_BITS_TOO_SMALL", "error:02000076:BN routines::bits too small");
      if (prime < 512) throw nodeError("ERR_OSSL_DH_MODULUS_TOO_SMALL", "error:05000067:Diffie-Hellman routines::modulus too small");
      const g0 = generator === undefined ? 2n : BigInt(typeof generator === "number" ? generator : toBig(encoded(generator, generatorEncoding, "generator")));
      p = safePrime(prime, g0);
    } else {
      if (typeof prime !== "string" && !ArrayBuffer.isView(prime) && !(prime instanceof ArrayBuffer)) throw argType("sizeOrKey", "of type number or string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView", prime);
      p = toBig(encoded(prime, primeEncoding, "prime"));
    }
    let g: bigint;
    if (generator === undefined) g = 2n;
    else if (typeof generator === "number") g = BigInt(generator);
    else g = toBig(encoded(generator, generatorEncoding, "generator"));
    if (g < 2n) throw nodeError("ERR_OSSL_DH_BAD_GENERATOR", "error:05000079:Diffie-Hellman routines::bad generator");
    this[kState] = { p, g, priv: null, pub: null, size: Math.ceil(bitLength(p) / 8), group: false, verifyError: check(p, g) };
  }
  get verifyError(): number { return this[kState].verifyError; }
  generateKeys(encoding?: string): Buffer | string {
    const s = this[kState];
    if (s.priv === null) {
      // For a known group a private value of twice the group's strength (and a bit), as OpenSSL makes.
      const bits = s.group ? 2 * strength(bitLength(s.p)) + 1 : bitLength(s.p) - 1;
      for (;;) {
        const x = toBig(randomBytes(Math.ceil(bits / 8))) >> BigInt(Math.ceil(bits / 8) * 8 - bits);
        if (x > 1n && x < s.p - 1n) { s.priv = x; break; }
      }
    }
    s.pub = modPow(s.g, s.priv, s.p);
    return out(fromBig(s.pub, s.size), encoding);
  }
  computeSecret(other: unknown, inputEncoding?: string, outputEncoding?: string): Buffer | string {
    const s = this[kState];
    if (s.priv === null) throw nodeError("ERR_CRYPTO_INVALID_STATE", "Invalid state for operation computeSecret");
    const y = toBig(encoded(other, inputEncoding, "otherPublicKey"));
    if (y <= 1n) throw nodeError("ERR_CRYPTO_INVALID_KEYLEN", "Supplied key is too small", RangeError);
    if (y >= s.p - 1n) throw nodeError("ERR_CRYPTO_INVALID_KEYLEN", "Supplied key is too large", RangeError);
    return out(fromBig(modPow(y, s.priv, s.p), s.size), outputEncoding);
  }
  getPrime(encoding?: string): Buffer | string { return out(fromBig(this[kState].p, this[kState].size), encoding); }
  getGenerator(encoding?: string): Buffer | string { const g = this[kState].g; return out(fromBig(g, Math.max(1, Math.ceil(bitLength(g) / 8))), encoding); }
  getPublicKey(encoding?: string): Buffer | string {
    const s = this[kState];
    if (s.pub === null) throw nodeError("ERR_CRYPTO_INVALID_STATE", "No public key - did you forget to generate one?");
    return out(fromBig(s.pub, s.size), encoding);
  }
  getPrivateKey(encoding?: string): Buffer | string {
    const s = this[kState];
    if (s.priv === null) throw nodeError("ERR_CRYPTO_INVALID_STATE", "No private key - did you forget to generate one?");
    return out(fromBig(s.priv, Math.max(1, Math.ceil(bitLength(s.priv) / 8))), encoding);
  }
  setPublicKey(key: unknown, encoding?: string): this { this[kState].pub = toBig(encoded(key, encoding, "key")); return this; }
  setPrivateKey(key: unknown, encoding?: string): this {
    const s = this[kState];
    s.priv = toBig(encoded(key, encoding, "key"));
    s.pub = modPow(s.g, s.priv, s.p);
    return this;
  }
}

export class DiffieHellmanGroup {
  [kState]!: State;
  constructor(name: string) {
    if (typeof name !== "string" || !(name in GROUPS)) throw nodeError("ERR_CRYPTO_UNKNOWN_DH_GROUP", "Unknown DH group");
    const p = groupPrime(name);
    this[kState] = { p, g: 2n, priv: null, pub: null, size: Math.ceil(bitLength(p) / 8), group: true, verifyError: 0 };
  }
  get verifyError(): number { return this[kState].verifyError; }
}
// The group's methods are DiffieHellman's but for the setters, which a group has not.
for (const k of ["generateKeys", "computeSecret", "getPrime", "getGenerator", "getPublicKey", "getPrivateKey"] as const) {
  Object.defineProperty(DiffieHellmanGroup.prototype, k, { value: DiffieHellman.prototype[k], writable: true, configurable: true });
}

function strength(bits: number): number { return bits >= 8192 ? 200 : bits >= 6144 ? 176 : bits >= 4096 ? 152 : bits >= 3072 ? 128 : bits >= 2048 ? 112 : 80; }

/** OpenSSL's DH_check, as far as Node reports it (verifyError). */
function check(p: bigint, g: bigint): number {
  let r = 0;
  if (!isProbablePrime(p)) r |= DH_CHECK_P_NOT_PRIME;
  else if (!isProbablePrime((p - 1n) >> 1n)) r |= DH_CHECK_P_NOT_SAFE_PRIME;
  if (g <= 1n || g >= p - 1n) r |= DH_NOT_SUITABLE_GENERATOR;
  return r;
}
/** A safe prime of `bits` bits suited to `g` (p = 23 mod 24 for 2, as OpenSSL chooses; 59 mod 60 for 5). */
function safePrime(bits: number, g: bigint): bigint {
  const [m, r] = g === 2n ? [24n, 23n] : g === 5n ? [60n, 59n] : [12n, 11n];
  for (;;) {
    let p = toBig(randomBytes(Math.ceil(bits / 8))) >> BigInt(Math.ceil(bits / 8) * 8 - bits);
    p |= 1n << BigInt(bits - 1);
    p += r - (p % m);
    if (bitLength(p) !== bits) continue;
    const q = p >> 1n;
    if (isProbablePrime(q, 2) && isProbablePrime(p, 2) && isProbablePrime(q) && isProbablePrime(p)) return p;
  }
}

export function createDiffieHellman(prime: unknown, primeEncoding?: unknown, generator?: unknown, generatorEncoding?: unknown): DiffieHellman {
  return new DiffieHellman(prime, primeEncoding, generator, generatorEncoding);
}
export function getDiffieHellman(name: string): DiffieHellmanGroup { return new DiffieHellmanGroup(name); }
void Buffer;
