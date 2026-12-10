// node:crypto: synchronous as Node's is, on code of our own (crypto/: hashes, AES, the curves and
// RSA in BigInt, DER and PEM), with the worker's own WebCrypto as `webcrypto` and `subtle`. What Node does on its
// thread pool (pbkdf2, scrypt, hkdf, generateKeyPair, randomBytes with a callback) is done at once and called back at
// the loop's next turn.
import { nodeError, argType, argValue, outOfRange } from "../errors.ts";
import { loop } from "../loop.ts";
import { Buffer, decodeText } from "./buffer.ts";
import { StringDecoder } from "./string_decoder.ts";
import { Transform, Writable } from "./stream.ts";
import { CipherState, CIPHERS } from "./crypto/aes.ts";
import { Hmac as HmacState, digestName, hashNames, hkdf, makeHash, pbkdf2, scrypt, type HashState } from "./crypto/hash.ts";
import {
  ECDH, KeyObject, bytesOf, createPrivateKey, createPublicKey, createSecretKey, diffieHellman, generateKeyPairSync, generateKeySync, out, rsaCrypt, secretBytes, signDigest, verifyDigest,
} from "./crypto/keys.ts";
import { curveNames, isProbablePrime, randomBytes as rnd, randomPrime, toBig, bigBytes } from "./crypto/pk.ts";
import { createDiffieHellman, DiffieHellman, DiffieHellmanGroup, getDiffieHellman } from "./crypto/dh.ts";
import { Certificate, X509Certificate } from "./crypto/x509.ts";
import { ChaCha20, ChaChaPolyState } from "./tls/chacha.ts";

/** chacha20 as a plain stream cipher: a 16-byte IV, the block counter (little-endian) then the nonce. */
class ChaChaState {
  readonly mode = "chacha20";
  readonly decrypt: boolean;
  autoPadding = true;
  readonly gcm = undefined;
  readonly #c: ChaCha20;
  constructor(key: Uint8Array, iv: Uint8Array, decrypt: boolean) {
    this.decrypt = decrypt;
    this.#c = new ChaCha20(key, iv.subarray(4), (iv[0]! | (iv[1]! << 8) | (iv[2]! << 16) | (iv[3]! << 24)) >>> 0);
  }
  setAAD(): void {}
  update(data: Uint8Array): Uint8Array { return this.#c.xor(data); }
  final(): Uint8Array { return new Uint8Array(0); }
}
const CHACHA: Record<string, { key: number; iv: number }> = { "chacha20-poly1305": { key: 32, iv: 12 }, chacha20: { key: 32, iv: 16 } };

type Cb<T> = (err: Error | null, value?: T) => void;
/** Calls back as Node's thread pool would: at the loop's next turn, with what `work` gave or threw. */
function later<T>(cb: Cb<T>, work: () => T): void {
  let value: T | undefined, error: Error | null = null;
  try { value = work(); } catch (e) { error = e as Error; }
  loop.defer(() => (error ? cb(error) : cb(null, value)));
}
const checkCb = (cb: unknown): void => { if (typeof cb !== "function") throw argType("callback", "of type function", cb); };
const finalized = () => nodeError("ERR_CRYPTO_HASH_FINALIZED", "Digest already called");

// ---- Hash and Hmac ----
const kState = Symbol("state");
const kDone = Symbol("done");
const kCached = Symbol("cached");
class HashBase extends Transform {
  [kState]: HashState;
  [kDone] = false;
  /** The digest, once streaming has taken it (digest() then gives it again, as Node's does). */
  [kCached]: Uint8Array | null = null;
  constructor(state: HashState, options?: object) { super(options); this[kState] = state; }
  update(data: unknown, encoding?: string): this {
    if (this[kDone]) throw finalized();
    if (typeof data !== "string" && !ArrayBuffer.isView(data)) throw argType("data", "of type string or an instance of Buffer, TypedArray, or DataView", data);
    this[kState].update(bytesOf(data, encoding));
    return this;
  }
  digest(encoding?: string): Buffer | string {
    if (this[kDone]) throw finalized();
    this[kDone] = true;
    return out(this[kCached] ?? this[kState].digest(), encoding);
  }
  _transform(chunk: Uint8Array, _enc: string, cb: (e?: Error | null) => void): void { this[kState].update(chunk); cb(); }
  _flush(cb: (e?: Error | null) => void): void {
    if (!this[kDone]) this[kCached] ??= this[kState].digest();
    if (this[kCached]) this.push(out(this[kCached]));
    cb();
  }
}
export class Hash extends HashBase {
  constructor(algorithm: string, options?: { outputLength?: number }) {
    if (typeof algorithm !== "string" && !((algorithm as unknown) instanceof HashState_)) throw argType("algorithm", "of type string", algorithm);
    const outLen = options?.outputLength;
    if (outLen !== undefined && (typeof outLen !== "number" || outLen < 0 || !Number.isInteger(outLen))) throw outOfRange("options.outputLength", ">= 0 && <= 4294967295", outLen);
    const state = (algorithm as unknown) instanceof HashState_ ? (algorithm as unknown as HashState_).state : makeHash(algorithm, outLen);
    if (!state) throw nodeError("ERR_OSSL_EVP_UNSUPPORTED", "Digest method not supported");
    if (outLen !== undefined && !/^shake/i.test(String(algorithm)) && outLen !== state.outLen && !((algorithm as unknown) instanceof HashState_)) {
      throw nodeError("ERR_OSSL_EVP_NOT_XOF_OR_INVALID_LENGTH", "error:1C8000B8:Provider routines::not XOF or invalid length");
    }
    super(state, options);
  }
  copy(options?: { outputLength?: number }): Hash {
    if (this[kDone]) throw finalized();
    const s = this[kState].copy();
    if (options?.outputLength !== undefined) (s as { outLen: number }).outLen = options.outputLength;
    return new Hash(new HashState_(s) as unknown as string, options);
  }
}
/** (A state handed to Hash's constructor by copy.) */
class HashState_ { readonly state: HashState; constructor(s: HashState) { this.state = s; } }
export class Hmac extends HashBase {
  constructor(algorithm: string, key: unknown, options?: object) {
    if (typeof algorithm !== "string") throw argType("hmac", "of type string", algorithm);
    const k = secretBytes(key, "key");
    const state = digestName(algorithm) ? HmacState.make(algorithm, k) : null;
    if (!state) throw nodeError("ERR_CRYPTO_INVALID_DIGEST", `Invalid digest: ${algorithm}`, TypeError);
    super(state, options);
  }
  digest(encoding?: string): Buffer | string {
    // A second digest of an Hmac gives an empty one, as Node's does.
    if (this[kDone]) return out(new Uint8Array(0), encoding);
    return super.digest(encoding);
  }
}

// ---- ciphers ----
const kCipher = Symbol("cipher");
const kDecoder = Symbol("decoder");
class CipherBase extends Transform {
  [kCipher]: CipherState | ChaChaPolyState | ChaChaState;
  [kDecoder]: StringDecoder | null = null;
  constructor(cipher: string, key: unknown, iv: unknown, decrypt: boolean, options?: { authTagLength?: number }) {
    if (typeof cipher !== "string") throw argType("cipher", "of type string", cipher);
    const cc = CHACHA[cipher.toLowerCase()];
    if (cc) {
      const k = secretBytes(key, "key");
      if (k.length !== cc.key) throw nodeError("ERR_CRYPTO_INVALID_KEYLEN", "Invalid key length", RangeError);
      const v = iv === null || iv === undefined ? new Uint8Array(0) : bytesOf(iv, undefined, "iv");
      if (v.length !== cc.iv) throw nodeError("ERR_CRYPTO_INVALID_IV", "Invalid initialization vector", TypeError);
      const tagLength = options?.authTagLength ?? 16;
      if (cc.iv === 12 && (tagLength < 1 || tagLength > 16)) throw nodeError("ERR_CRYPTO_INVALID_AUTH_TAG", `Invalid authentication tag length: ${tagLength}`, TypeError);
      super(options as object);
      this[kCipher] = cc.iv === 12 ? new ChaChaPolyState(k, v, decrypt, tagLength) : new ChaChaState(k, v, decrypt);
      return;
    }
    const info = CIPHERS[cipher.toLowerCase()];
    if (!info) throw nodeError("ERR_CRYPTO_UNKNOWN_CIPHER", "Unknown cipher", TypeError);
    const k = secretBytes(key, "key");
    if (k.length !== info.key) throw nodeError("ERR_CRYPTO_INVALID_KEYLEN", "Invalid key length", RangeError);
    const v = iv === null || iv === undefined ? new Uint8Array(0) : bytesOf(iv, undefined, "iv");
    if (info.mode === "gcm" ? v.length === 0 : v.length !== info.iv) throw nodeError("ERR_CRYPTO_INVALID_IV", "Invalid initialization vector", TypeError);
    let tagLength = 16;
    if (options?.authTagLength !== undefined) {
      tagLength = options.authTagLength;
      if (info.mode !== "gcm" || ![4, 8, 12, 13, 14, 15, 16].includes(tagLength)) throw nodeError("ERR_CRYPTO_INVALID_AUTH_TAG", `Invalid authentication tag length: ${tagLength}`, TypeError);
    }
    super(options as object);
    this[kCipher] = new CipherState(k, info.mode, v, decrypt, tagLength);
  }
  #text(b: Uint8Array, enc?: string): Buffer | string {
    if (!enc || enc === "buffer") return out(b);
    this[kDecoder] ??= new StringDecoder(enc);
    return this[kDecoder].write(Buffer.from(b.buffer as ArrayBuffer, b.byteOffset, b.length));
  }
  update(data: unknown, inputEncoding?: string, outputEncoding?: string): Buffer | string {
    if (typeof data !== "string" && !ArrayBuffer.isView(data)) throw argType("data", "of type string or an instance of Buffer, TypedArray, or DataView", data);
    return this.#text(this[kCipher].update(bytesOf(data, inputEncoding)), outputEncoding);
  }
  final(outputEncoding?: string): Buffer | string {
    const b = this[kCipher].final();
    if (!outputEncoding || outputEncoding === "buffer") return out(b);
    const t = this.#text(b, outputEncoding) as string;
    return t + (this[kDecoder]?.end() ?? "");
  }
  setAutoPadding(on = true): this { this[kCipher].autoPadding = !!on; return this; }
  /** (Node's second argument, { plaintextLength }, matters only for CCM, which is not here.) */
  setAAD(aad: unknown): this {
    if (this[kCipher].mode !== "gcm" && this[kCipher].mode !== "chacha20-poly1305") throw nodeError("ERR_CRYPTO_INVALID_STATE", "Invalid state for operation setAAD");
    this[kCipher].setAAD(bytesOf(aad, undefined, "buffer"));
    return this;
  }
  _transform(chunk: Uint8Array, _enc: string, cb: (e?: Error | null) => void): void { this.push(this[kCipher].update(chunk)); cb(); }
  _flush(cb: (e?: Error | null) => void): void {
    try { this.push(this[kCipher].final()); cb(); } catch (e) { cb(e as Error); }
  }
}
export class Cipheriv extends CipherBase {
  constructor(cipher: string, key: unknown, iv: unknown, options?: { authTagLength?: number }) { super(cipher, key, iv, false, options); }
  getAuthTag(): Buffer {
    const tag = this[kCipher].gcm?.tag;
    if (!tag) throw nodeError("ERR_CRYPTO_INVALID_STATE", "Invalid state for operation getAuthTag");
    return out(tag) as Buffer;
  }
}
export class Decipheriv extends CipherBase {
  constructor(cipher: string, key: unknown, iv: unknown, options?: { authTagLength?: number }) { super(cipher, key, iv, true, options); }
  setAuthTag(tag: unknown): this {
    const g = this[kCipher].gcm;
    const t = bytesOf(tag, undefined, "buffer");
    if (!g) throw nodeError("ERR_CRYPTO_INVALID_STATE", "Invalid state for operation setAuthTag");
    if (t.length < 4 || t.length > 16) throw nodeError("ERR_CRYPTO_INVALID_AUTH_TAG", `Invalid authentication tag length: ${t.length}`, TypeError);
    g.tag = new Uint8Array(t);
    g.tagLength = t.length;
    return this;
  }
}

// ---- Sign and Verify ----
const kAlg = Symbol("algorithm"), kParts = Symbol("parts");
class SignBase extends Writable {
  [kAlg]: string;
  [kParts]: Uint8Array[] = [];
  constructor(algorithm: string, options?: object) {
    if (typeof algorithm !== "string") throw argType("algorithm", "of type string", algorithm);
    if (!digestName(algorithm)) throw nodeError("ERR_OSSL_EVP_INVALID_DIGEST", "Invalid digest", TypeError);
    super(options);
    this[kAlg] = algorithm;
  }
  update(data: unknown, encoding?: string): this { this[kParts].push(new Uint8Array(bytesOf(data, encoding))); return this; }
  _write(chunk: Uint8Array, _enc: string, cb: (e?: Error | null) => void): void { this[kParts].push(new Uint8Array(chunk)); cb(); }
  data(): Uint8Array { return Buffer.concat(this[kParts]); }
}
export class Sign extends SignBase {
  sign(key: unknown, encoding?: string): Buffer | string { return out(signDigest(this[kAlg], this.data(), key), encoding); }
}
export class Verify extends SignBase {
  verify(key: unknown, signature: unknown, encoding?: string): boolean { return verifyDigest(this[kAlg], this.data(), key, bytesOf(signature, encoding, "signature")); }
}

// ---- random ----
function randomFillSync<T extends ArrayBufferView | ArrayBuffer>(buf: T, offset = 0, size?: number): T {
  if (!ArrayBuffer.isView(buf) && !(buf instanceof ArrayBuffer)) throw argType("buf", "an instance of ArrayBuffer or ArrayBufferView", buf);
  const all = buf instanceof ArrayBuffer ? new Uint8Array(buf) : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  const elem = ArrayBuffer.isView(buf) && "BYTES_PER_ELEMENT" in buf ? (buf as unknown as { BYTES_PER_ELEMENT: number }).BYTES_PER_ELEMENT : 1;
  const start = offset * elem, end = size === undefined ? all.length : start + size * elem;
  if (start > all.length || offset < 0) throw outOfRange("offset", `>= 0 && <= ${all.length}`, offset);
  if (end > all.length) throw outOfRange("size + offset", `<= ${all.length}`, (size ?? 0) + offset);
  all.set(rnd(end - start), start);
  return buf;
}
function randomBytes(size: number, cb?: Cb<Buffer>): Buffer | undefined {
  if (typeof size !== "number") throw argType("size", "of type number", size);
  if (!(size >= 0 && size <= 2 ** 31 - 1)) throw outOfRange("size", ">= 0 && <= 2147483647", size);
  if (cb !== undefined) { checkCb(cb); later(cb, () => out(rnd(size)) as Buffer); return undefined; }
  return out(rnd(size)) as Buffer;
}
function randomInt(min: number, max?: number | Cb<number>, cb?: Cb<number>): number | undefined {
  if (typeof max === "function" || max === undefined) { cb = max as Cb<number> | undefined; max = min; min = 0; }
  if (!Number.isSafeInteger(min)) throw argType("min", "a safe integer", min);
  if (!Number.isSafeInteger(max)) throw argType("max", "a safe integer", max);
  if (max <= min) throw outOfRange("max", `greater than the value of "min" (${min})`, max);
  const range = max - min;
  if (range > 2 ** 48) throw outOfRange("max - min", "<= 281474976710655", range);
  const limit = 2 ** 48 - (2 ** 48 % range);
  let n: number;
  do { const b = rnd(6); n = b[0]! * 2 ** 40 + b[1]! * 2 ** 32 + b[2]! * 2 ** 24 + b[3]! * 2 ** 16 + b[4]! * 2 ** 8 + b[5]!; } while (n >= limit);
  const v = min + (n % range);
  if (cb) { checkCb(cb); loop.defer(() => cb(null, v)); return undefined; }
  return v;
}
function randomUUID(): string {
  const b = rnd(16);
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = decodeText(b, "hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// ---- key derivation ----
function digestOf(name: unknown, what = "digest"): string {
  if (typeof name !== "string") throw argType(what, "of type string", name);
  const d = digestName(name);
  if (!d) throw nodeError("ERR_CRYPTO_INVALID_DIGEST", `Invalid digest: ${name}`, TypeError);
  return d;
}
function pbkdf2Sync(password: unknown, salt: unknown, iterations: number, keylen: number, digest: string): Buffer {
  const d = digestOf(digest);
  if (!Number.isInteger(iterations) || iterations < 1) throw outOfRange("iterations", ">= 1 && <= 2147483647", iterations);
  if (!Number.isInteger(keylen) || keylen < 0) throw outOfRange("keylen", ">= 0 && <= 2147483647", keylen);
  return out(pbkdf2(d, secretBytes(password, "password"), secretBytes(salt, "salt"), iterations, keylen)) as Buffer;
}
interface ScryptOptions { N?: number; cost?: number; r?: number; blockSize?: number; p?: number; parallelization?: number; maxmem?: number }
function scryptSync(password: unknown, salt: unknown, keylen: number, o: ScryptOptions = {}): Buffer {
  const N = o.N ?? o.cost ?? 16384, r = o.r ?? o.blockSize ?? 8, p = o.p ?? o.parallelization ?? 1, maxmem = o.maxmem ?? 32 << 20;
  if (N < 2 || (N & (N - 1)) !== 0) throw nodeError("ERR_CRYPTO_INVALID_SCRYPT_PARAMS", "Invalid scrypt params: N must be a power of 2 greater than 1", RangeError);
  if (128 * N * r > maxmem) throw nodeError("ERR_CRYPTO_INVALID_SCRYPT_PARAMS", "Invalid scrypt params: memory limit exceeded", RangeError);
  if (!Number.isInteger(keylen) || keylen < 0) throw outOfRange("keylen", ">= 0 && <= 2147483647", keylen);
  return out(scrypt(secretBytes(password, "password"), secretBytes(salt, "salt"), N, r, p, keylen)) as Buffer;
}
function hkdfSync(digest: string, ikm: unknown, salt: unknown, info: unknown, keylen: number): ArrayBuffer {
  const d = digestOf(digest);
  const n = makeHash(d)!.outLen;
  if (keylen > 255 * n) throw nodeError("ERR_CRYPTO_INVALID_KEYLEN", "Invalid key length", RangeError);
  const i = secretBytes(info, "info");
  if (i.length > 1024) throw outOfRange("info", "must not contain more than 1024 bytes", i.length);
  const r = hkdf(d, secretBytes(ikm, "ikm"), secretBytes(salt, "salt"), i, keylen);
  return r.buffer.slice(r.byteOffset, r.byteOffset + r.length) as ArrayBuffer;
}

// ---- primes ----
function primeArg(c: unknown): bigint {
  if (typeof c === "bigint") return c;
  if (ArrayBuffer.isView(c) || c instanceof ArrayBuffer) return toBig(bytesOf(c, undefined, "candidate"));
  throw argType("candidate", "of type bigint or an instance of ArrayBuffer, Buffer, TypedArray, or DataView", c);
}
function checkPrimeSync(candidate: unknown, options: { checks?: number } = {}): boolean { return isProbablePrime(primeArg(candidate), options.checks ?? 0); }
function generatePrimeSync(size: number, options: { safe?: boolean; bigint?: boolean; add?: unknown; rem?: unknown } = {}): ArrayBuffer | bigint {
  if (!Number.isInteger(size) || size < 2) throw outOfRange("size", ">= 2", size);
  if (options.add !== undefined || options.rem !== undefined) throw nodeError("ERR_OSSYS_NOT_SUPPORTED", "generatePrime's add and rem are not available in OSSys's Node");
  let p: bigint;
  if (options.safe) { do p = randomPrime(size - 1); while (!isProbablePrime(2n * p + 1n) || (2n * p + 1n).toString(2).length !== size); p = 2n * p + 1n; }
  else p = size < 3 ? 3n : randomPrime(size);
  if (options.bigint) return p;
  const b = bigBytes(p);
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.length) as ArrayBuffer;
}

const callbackForm = <A extends unknown[], T>(sync: (...a: A) => T) => (...args: unknown[]) => {
  const cb = args.pop() as Cb<T>;
  checkCb(cb);
  later(cb, () => sync(...(args as A)));
};

export const constants = Object.freeze({
  OPENSSL_VERSION_NUMBER: 0x30500040, SSL_OP_ALL: 0x80000850, SSL_OP_NO_SSLv2: 0, SSL_OP_NO_SSLv3: 0x2000000, SSL_OP_NO_TLSv1: 0x4000000,
  SSL_OP_NO_TLSv1_1: 0x10000000, SSL_OP_NO_TLSv1_2: 0x8000000, SSL_OP_NO_TLSv1_3: 0x20000000,
  RSA_PKCS1_PADDING: 1, RSA_NO_PADDING: 3, RSA_PKCS1_OAEP_PADDING: 4, RSA_X931_PADDING: 5, RSA_PKCS1_PSS_PADDING: 6,
  RSA_PSS_SALTLEN_DIGEST: -1, RSA_PSS_SALTLEN_MAX_SIGN: -2, RSA_PSS_SALTLEN_AUTO: -2,
  TLS1_VERSION: 769, TLS1_1_VERSION: 770, TLS1_2_VERSION: 771, TLS1_3_VERSION: 772,
  POINT_CONVERSION_COMPRESSED: 2, POINT_CONVERSION_UNCOMPRESSED: 4, POINT_CONVERSION_HYBRID: 6,
  defaultCoreCipherList: "TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES256-GCM-SHA384:DHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-SHA256:DHE-RSA-AES128-SHA256:ECDHE-RSA-AES256-SHA384:DHE-RSA-AES256-SHA384:ECDHE-RSA-AES256-SHA256:DHE-RSA-AES256-SHA256:HIGH:!aNULL:!eNULL:!EXPORT:!DES:!RC4:!MD5:!PSK:!SRP:!CAMELLIA",
});

const notHere = (what: string) => () => { throw nodeError("ERR_OSSYS_NOT_SUPPORTED", `${what} is not available in OSSys's Node`); };

export function makeCrypto(): Record<string, unknown> {
  const webcrypto = globalThis.crypto;
  const createHash = (alg: string, o?: { outputLength?: number }) => new Hash(alg, o);
  const createHmac = (alg: string, key: unknown, o?: object) => new Hmac(alg, key, o);
  const sign = (alg: string | null | undefined, data: unknown, key: unknown, cb?: Cb<Buffer>) => {
    const run = () => out(signDigest(alg, bytesOf(data), key)) as Buffer;
    if (cb) { checkCb(cb); later(cb, run); return undefined; }
    return run();
  };
  const verify = (alg: string | null | undefined, data: unknown, key: unknown, signature: unknown, cb?: Cb<boolean>) => {
    const run = () => verifyDigest(alg, bytesOf(data), key, bytesOf(signature, undefined, "signature"));
    if (cb) { checkCb(cb); later(cb, run); return undefined; }
    return run();
  };
  const cipherNames = [...Object.keys(CIPHERS), ...Object.keys(CHACHA)].sort();
  return {
    createHash, createHmac, Hash, Hmac,
    hash: (alg: string, data: unknown, enc: string = "hex") => {
      if (typeof data !== "string" && !ArrayBuffer.isView(data)) throw argType("input", "of type string or an instance of Buffer, TypedArray, or DataView", data);
      const h = makeHash(alg);
      if (!h) throw nodeError("ERR_OSSL_EVP_UNSUPPORTED", "Digest method not supported");
      h.update(bytesOf(data));
      return out(h.digest(), enc);
    },
    createCipheriv: (c: string, k: unknown, iv: unknown, o?: { authTagLength?: number }) => new Cipheriv(c, k, iv, o),
    createDecipheriv: (c: string, k: unknown, iv: unknown, o?: { authTagLength?: number }) => new Decipheriv(c, k, iv, o),
    Cipheriv, Decipheriv,
    createSign: (alg: string, o?: object) => new Sign(alg, o),
    createVerify: (alg: string, o?: object) => new Verify(alg, o),
    Sign, Verify, sign, verify,
    randomBytes, pseudoRandomBytes: randomBytes, prng: randomBytes, rng: randomBytes,
    randomFillSync,
    randomFill: (buf: ArrayBufferView, a?: unknown, b?: unknown, c?: unknown) => {
      const args = [a, b, c].filter((x) => x !== undefined);
      const cb = args.pop() as Cb<ArrayBufferView>;
      checkCb(cb);
      later(cb, () => randomFillSync(buf, args[0] as number | undefined, args[1] as number | undefined));
    },
    randomInt, randomUUID,
    getRandomValues: <T extends ArrayBufferView | null>(a: T) => webcrypto.getRandomValues(a as never) as T,
    webcrypto, subtle: webcrypto.subtle,
    timingSafeEqual: (a: unknown, b: unknown) => {
      const x = bytesOf(a, undefined, "buf1"), y = bytesOf(b, undefined, "buf2");
      if (x.length !== y.length) throw nodeError("ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH", "Input buffers must have the same byte length", RangeError);
      let d = 0;
      for (let i = 0; i < x.length; i++) d |= x[i]! ^ y[i]!;
      return d === 0;
    },
    pbkdf2Sync, pbkdf2: callbackForm(pbkdf2Sync),
    scryptSync, scrypt: (password: unknown, salt: unknown, keylen: number, o: unknown, cb?: unknown) => {
      if (typeof o === "function") { cb = o; o = {}; }
      checkCb(cb);
      later(cb as Cb<Buffer>, () => scryptSync(password, salt, keylen, o as ScryptOptions));
    },
    hkdfSync, hkdf: callbackForm(hkdfSync),
    KeyObject, createPrivateKey, createPublicKey, createSecretKey,
    generateKeyPairSync, generateKeyPair: (type: string, o: unknown, cb?: unknown) => {
      if (typeof o === "function") { cb = o; o = undefined; }
      checkCb(cb);
      // (It calls back with the two keys as separate arguments.)
      later<{ publicKey: unknown; privateKey: unknown }>((err, pair) => (cb as (e: Error | null, a?: unknown, b?: unknown) => void)(err, pair?.publicKey, pair?.privateKey), () => generateKeyPairSync(type, o as never));
    },
    generateKeySync, generateKey: (type: string, o: { length?: number }, cb: Cb<KeyObject>) => { checkCb(cb); later(cb, () => generateKeySync(type, o)); },
    publicEncrypt: (k: unknown, b: unknown) => rsaCrypt("publicEncrypt", k, b),
    privateDecrypt: (k: unknown, b: unknown) => rsaCrypt("privateDecrypt", k, b),
    privateEncrypt: (k: unknown, b: unknown) => rsaCrypt("privateEncrypt", k, b),
    publicDecrypt: (k: unknown, b: unknown) => rsaCrypt("publicDecrypt", k, b),
    createECDH: (curve: string) => new ECDH(curve), ECDH, diffieHellman,
    checkPrimeSync, checkPrime: (c: unknown, o: unknown, cb?: unknown) => { if (typeof o === "function") { cb = o; o = {}; } checkCb(cb); later(cb as Cb<boolean>, () => checkPrimeSync(c, o as never)); },
    generatePrimeSync, generatePrime: (s: number, o: unknown, cb?: unknown) => { if (typeof o === "function") { cb = o; o = {}; } checkCb(cb); later(cb as Cb<unknown>, () => generatePrimeSync(s, o as never)); },
    getHashes: () => hashNames(),
    getCiphers: () => cipherNames,
    getCurves: () => curveNames.slice(),
    getCipherInfo: (name: string, o: { keyLength?: number; ivLength?: number } = {}) => {
      if (typeof name !== "string") throw argType("nameOrNid", "of type string or number", name);
      const n = name.toLowerCase(), c = CIPHERS[n];
      if (!c || (o.keyLength !== undefined && o.keyLength !== c.key) || (o.ivLength !== undefined && o.ivLength !== c.iv && c.mode !== "gcm")) return undefined;
      const canonical = Object.keys(CIPHERS).find((k) => CIPHERS[k] === c && k.startsWith("aes-")) ?? n;
      return { mode: c.mode === "cfb8" ? "cfb" : c.mode, name: canonical, blockSize: c.block, ...(c.iv ? { ivLength: o.ivLength ?? c.iv } : {}), keyLength: c.key };
    },
    constants,
    getFips: () => 0,
    setFips: (on: boolean) => { if (on) throw nodeError("ERR_CRYPTO_FIPS_FORCED", "Cannot set FIPS mode, it was forced with --force-fips at startup."); },
    secureHeapUsed: () => ({ total: 0, min: 0, used: 0, utilization: 0 }),
    setEngine: notHere("crypto.setEngine"),
    createDiffieHellman, getDiffieHellman, createDiffieHellmanGroup: getDiffieHellman, DiffieHellman, DiffieHellmanGroup,
    X509Certificate, Certificate,
  };
}
void argValue;
