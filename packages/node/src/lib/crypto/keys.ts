// node:crypto's keys: KeyObject (secret, public, private), what they are made from and exported as (PEM, DER, JWK;
// SPKI, PKCS #8 with or without a passphrase, PKCS #1, SEC 1, a certificate's public key), key generation, signing
// and verifying, RSA encryption, ECDH and diffieHellman.
import { nodeError, argType, argValue } from "../../errors.ts";
import { Buffer, encodeText, decodeText } from "../buffer.ts";
import * as A from "./asn1.ts";
import { CipherState, CIPHERS } from "./aes.ts";
import { digestName, digestOnce, makeHash, pbkdf2 } from "./hash.ts";
import {
  CURVES, bigBytes, bitLength, decodePoint, ec, ed25519, encodePoint, fromBig, jwkCurve, onCurve, randomBytes, rsa, rsaGenerate, toBig, x25519, x25519Base,
  RSA_PKCS1_OAEP_PADDING, RSA_PKCS1_PADDING, RSA_PKCS1_PSS_PADDING, RSA_PSS_SALTLEN_AUTO, RSA_PSS_SALTLEN_MAX_SIGN,
  type Curve, type RsaPrivate, type RsaPublic,
} from "./pk.ts";

type Data =
  | { kind: "secret"; bytes: Uint8Array }
  | { kind: "rsa"; pub: RsaPublic; priv?: RsaPrivate }
  | { kind: "rsa-pss"; pub: RsaPublic; priv?: RsaPrivate }
  | { kind: "ec"; curve: Curve; Q: [bigint, bigint]; d?: bigint }
  | { kind: "ed25519"; pub: Uint8Array; seed?: Uint8Array }
  | { kind: "x25519"; pub: Uint8Array; seed?: Uint8Array };

/** Bytes from what node:crypto accepts as data: a string (in `enc`, utf8 by default), a typed array, a DataView, an ArrayBuffer. */
export function bytesOf(v: unknown, enc?: unknown, name = "data"): Uint8Array {
  if (typeof v === "string") return encodeText(v, enc ?? "utf8");
  if (v instanceof Uint8Array) return v;
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  if (v instanceof ArrayBuffer || v instanceof SharedArrayBuffer) return new Uint8Array(v);
  throw argType(name, "of type string or an instance of Buffer, TypedArray, or DataView", v);
}
export const out = (b: Uint8Array, enc?: unknown): Buffer | string => (enc && enc !== "buffer" ? decodeText(b, enc) : Buffer.from(b.buffer as ArrayBuffer, b.byteOffset, b.length));
const b64u = (b: Uint8Array) => decodeText(b, "base64url");
const unb64u = (s: unknown, what: string): Uint8Array => { if (typeof s !== "string") throw nodeError("ERR_CRYPTO_INVALID_JWK", `Invalid JWK ${what}`, TypeError); return encodeText(s, "base64url"); };
const kData = Symbol("keyData");

export class KeyObject {
  readonly type: "secret" | "public" | "private";
  [kData]: Data;
  constructor(type: "secret" | "public" | "private", data: Data) {
    if (data === undefined) throw nodeError("ERR_ILLEGAL_CONSTRUCTOR", "Illegal constructor", TypeError);
    this.type = type;
    this[kData] = data;
  }
  static from(key: unknown): KeyObject {
    void key;
    throw nodeError("ERR_OSSYS_NOT_SUPPORTED", "KeyObject.from(CryptoKey) is not available in OSSys's Node: export the CryptoKey with subtle.exportKey and import that");
  }
  get asymmetricKeyType(): string | undefined { const d = this[kData]; return d.kind === "secret" ? undefined : d.kind; }
  get asymmetricKeyDetails(): Record<string, unknown> | undefined {
    const d = this[kData];
    if (d.kind === "rsa" || d.kind === "rsa-pss") return { modulusLength: bitLength(d.pub.n), publicExponent: d.pub.e };
    if (d.kind === "ec") return { namedCurve: d.curve.name };
    return d.kind === "secret" ? undefined : {};
  }
  get symmetricKeySize(): number | undefined { const d = this[kData]; return d.kind === "secret" ? d.bytes.length : undefined; }
  equals(other: KeyObject): boolean {
    if (!(other instanceof KeyObject)) throw argType("otherKeyObject", "an instance of KeyObject", other);
    if (other.type !== this.type) return false;
    const a = this.export(this.type === "secret" ? {} : { format: "der", type: this.type === "public" ? "spki" : "pkcs8" }) as Uint8Array;
    const b = other.export(other.type === "secret" ? {} : { format: "der", type: other.type === "public" ? "spki" : "pkcs8" }) as Uint8Array;
    return a.length === b.length && a.every((x, i) => x === b[i]);
  }
  export(options: { format?: string; type?: string; cipher?: string; passphrase?: unknown } = {}): Buffer | string | Record<string, unknown> {
    const d = this[kData];
    if (d.kind === "secret") return options.format === "jwk" ? { kty: "oct", k: b64u(d.bytes) } : out(d.bytes);
    if (options.format === "jwk") return toJwk(d, this.type === "private");
    const format = options.format ?? (this.type === "public" ? "pem" : undefined);
    if (format !== "pem" && format !== "der") throw argValue("options.format", format, "must be one of: undefined, 'pem', 'der', 'jwk'");
    let der: Uint8Array, label: string;
    if (this.type === "public") {
      const type = options.type ?? "spki";
      if (type === "pkcs1") { if (d.kind !== "rsa") throw onlyRsa("pkcs1"); der = rsaPublicDer(d.pub); label = "RSA PUBLIC KEY"; }
      else if (type === "spki") { der = spki(d); label = "PUBLIC KEY"; }
      else throw argValue("options.type", type, "must be one of: 'pkcs1', 'spki'");
    } else {
      const type = options.type;
      if (type === "pkcs1") { if (d.kind !== "rsa") throw onlyRsa("pkcs1"); der = rsaPrivateDer(d.priv!); label = "RSA PRIVATE KEY"; }
      else if (type === "sec1") { if (d.kind !== "ec") throw nodeError("ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS", "The selected key encoding sec1 can only be used for EC keys.", Error); der = sec1(d, true); label = "EC PRIVATE KEY"; }
      else if (type === "pkcs8") { der = pkcs8(d); label = "PRIVATE KEY"; }
      else throw argValue("options.type", type, "must be one of: 'pkcs1', 'pkcs8', 'sec1'");
      if (options.cipher !== undefined) {
        if (type !== "pkcs8") throw nodeError("ERR_OSSYS_NOT_SUPPORTED", "Only PKCS #8 keys can be encrypted in OSSys's Node");
        der = encryptPkcs8(der, options.cipher, bytesOf(options.passphrase, "utf8", "passphrase"));
        label = "ENCRYPTED PRIVATE KEY";
      }
    }
    return format === "pem" ? A.pemEncode(label, der) : out(der);
  }
  toCryptoKey(): never { throw nodeError("ERR_OSSYS_NOT_SUPPORTED", "KeyObject.toCryptoKey is not available in OSSys's Node: use subtle.importKey"); }
  get [Symbol.toStringTag](): string { return "KeyObject"; }
}
const onlyRsa = (t: string) => nodeError("ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS", `The selected key encoding ${t} can only be used for RSA keys.`, Error);
export const dataOf = (k: KeyObject): Data => k[kData];

// ---- DER structures ----
const rsaPublicDer = (k: RsaPublic) => A.seq(A.int(k.n), A.int(k.e));
const rsaPrivateDer = (k: RsaPrivate) => A.seq(A.int(0), A.int(k.n), A.int(k.e), A.int(k.d), A.int(k.p), A.int(k.q), A.int(k.dp), A.int(k.dq), A.int(k.qi));
function algId(d: Exclude<Data, { kind: "secret" }>): Uint8Array {
  if (d.kind === "rsa") return A.seq(A.oid(A.OID.rsa), A.nul());
  if (d.kind === "rsa-pss") return A.seq(A.oid(A.OID.rsaPss));
  if (d.kind === "ec") return A.seq(A.oid(A.OID.ec), A.oid(d.curve.oid));
  return A.seq(A.oid(d.kind === "ed25519" ? A.OID.ed25519 : A.OID.x25519));
}
function spki(d: Exclude<Data, { kind: "secret" }>): Uint8Array {
  const key = d.kind === "rsa" || d.kind === "rsa-pss" ? rsaPublicDer(d.pub) : d.kind === "ec" ? encodePoint(d.curve, d.Q) : d.pub;
  return A.seq(algId(d), A.bits(key));
}
function sec1(d: Extract<Data, { kind: "ec" }>, withCurve: boolean): Uint8Array {
  return A.seq(A.int(1), A.octets(fromBig(d.d!, Math.ceil(bitLength(d.curve.n) / 8))), ...(withCurve ? [A.ctx(0, A.oid(d.curve.oid))] : []), A.ctx(1, A.bits(encodePoint(d.curve, d.Q))));
}
function pkcs8(d: Exclude<Data, { kind: "secret" }>): Uint8Array {
  const key = d.kind === "rsa" || d.kind === "rsa-pss" ? rsaPrivateDer(d.priv!) : d.kind === "ec" ? sec1(d, false) : A.octets(d.seed!);
  return A.seq(A.int(0), algId(d), A.octets(key));
}

function readRsaPublic(der: Uint8Array): RsaPublic {
  const k = A.kids(A.readAll(der));
  return { n: A.intOf(k[0]), e: A.intOf(k[1]) };
}
function readRsaPrivate(der: Uint8Array): RsaPrivate {
  const k = A.kids(A.readAll(der));
  const [n, e, d, p, q, dp, dq, qi] = k.slice(1, 9).map((x) => A.intOf(x)) as [bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint];
  return { n, e, d, p, q, dp, dq, qi };
}
function curveByOid(o: string): Curve {
  const c = Object.values(CURVES).find((x) => x.oid === o);
  if (!c) throw nodeError("ERR_OSSL_EC_UNKNOWN_GROUP", "error:1E08010C:DECODER routines::unsupported");
  return c;
}
function readSpki(der: Uint8Array): Data {
  const [alg, key] = A.kids(A.readAll(der));
  const [o, params] = A.kids(alg);
  const id = A.oidOf(o), bits = A.bitsOf(key);
  switch (id) {
    case A.OID.rsa: case A.OID.rsaPss: return { kind: id === A.OID.rsa ? "rsa" : "rsa-pss", pub: readRsaPublic(bits) };
    case A.OID.ec: {
      const curve = curveByOid(A.oidOf(params));
      const Q = decodePoint(curve, bits);
      if (!Q) throw invalidKey();
      return { kind: "ec", curve, Q };
    }
    case A.OID.ed25519: case A.OID.x25519: return { kind: id === A.OID.ed25519 ? "ed25519" : "x25519", pub: new Uint8Array(bits) };
  }
  throw unsupportedKey(id);
}
function readSec1(der: Uint8Array, curve?: Curve): Extract<Data, { kind: "ec" }> {
  const k = A.kids(A.readAll(der));
  let c = curve;
  let pub: Uint8Array | undefined;
  for (const x of k.slice(2)) {
    if (x.tag === 0xa0) c = curveByOid(A.oidOf(x.kids![0]));
    if (x.tag === 0xa1) pub = A.bitsOf(x.kids![0]);
  }
  if (!c) throw invalidKey();
  const d = toBig(A.octetsOf(k[1]));
  const Q = pub ? decodePoint(c, pub) : ec.publicOf(c, d);
  if (!Q) throw invalidKey();
  return { kind: "ec", curve: c, Q, d };
}
function readPkcs8(der: Uint8Array): Data {
  const k = A.kids(A.readAll(der));
  const [o, params] = A.kids(k[1]);
  const id = A.oidOf(o), key = A.octetsOf(k[2]);
  switch (id) {
    case A.OID.rsa: case A.OID.rsaPss: { const priv = readRsaPrivate(key); return { kind: id === A.OID.rsa ? "rsa" : "rsa-pss", pub: { n: priv.n, e: priv.e }, priv }; }
    case A.OID.ec: return readSec1(key, curveByOid(A.oidOf(params)));
    case A.OID.ed25519: case A.OID.x25519: {
      const seed = new Uint8Array(A.octetsOf(A.readAll(key)));
      return id === A.OID.ed25519 ? { kind: "ed25519", seed, pub: ed25519.publicKey(seed) } : { kind: "x25519", seed, pub: x25519Base(seed) };
    }
  }
  throw unsupportedKey(id);
}
function spkiOfCertificate(der: Uint8Array): Uint8Array {
  const tbs = A.kids(A.kids(A.readAll(der))[0]);
  const start = tbs[0]!.tag === 0xa0 ? 1 : 0;
  return tbs[start + 5]!.der;
}
const invalidKey = () => nodeError("ERR_OSSL_UNSUPPORTED", "error:1E08010C:DECODER routines::unsupported");
const unsupportedKey = (id: string) => nodeError("ERR_OSSYS_NOT_SUPPORTED", `Keys of the algorithm ${id === A.OID.ed448 ? "Ed448" : id === A.OID.x448 ? "X448" : id} are not available in OSSys's Node`);

// ---- encrypted PKCS #8 (PBES2 with PBKDF2 and AES-CBC) ----
const PRF: Record<string, string> = { [A.OID.hmacSha1]: "sha1", [A.OID.hmacSha224]: "sha224", [A.OID.hmacSha256]: "sha256", [A.OID.hmacSha384]: "sha384", [A.OID.hmacSha512]: "sha512" };
const AES_CBC: Record<string, number> = { [A.OID.aes128cbc]: 16, [A.OID.aes192cbc]: 24, [A.OID.aes256cbc]: 32 };
function decryptPkcs8(der: Uint8Array, pass: Uint8Array): Uint8Array {
  const [alg, data] = A.kids(A.readAll(der));
  const [o, params] = A.kids(alg);
  if (A.oidOf(o) !== A.OID.pbes2) throw nodeError("ERR_OSSYS_NOT_SUPPORTED", "Only PBES2 encrypted keys are available in OSSys's Node");
  const [kdf, scheme] = A.kids(params);
  const [kdfOid, kdfParams] = A.kids(kdf);
  if (A.oidOf(kdfOid) !== A.OID.pbkdf2) throw nodeError("ERR_OSSYS_NOT_SUPPORTED", "Only PBKDF2 encrypted keys are available in OSSys's Node");
  const kp = A.kids(kdfParams);
  const salt = A.octetsOf(kp[0]), iterations = Number(A.intOf(kp[1]));
  const prfNode = kp.slice(2).find((x) => x.tag === 0x30);
  const prf = prfNode ? PRF[A.oidOf(prfNode.kids![0])] : "sha1";
  const [encOid, ivNode] = A.kids(scheme);
  const keyLen = AES_CBC[A.oidOf(encOid)];
  if (!prf || !keyLen) throw nodeError("ERR_OSSYS_NOT_SUPPORTED", "This encryption of a key is not available in OSSys's Node");
  const key = pbkdf2(prf, pass, salt, iterations, keyLen);
  const st = new CipherState(key, "cbc", A.octetsOf(ivNode), true);
  try {
    const a = st.update(A.octetsOf(data)), b = st.final();
    const plain = new Uint8Array(a.length + b.length);
    plain.set(a); plain.set(b, a.length);
    A.readAll(plain);
    return plain;
  } catch { throw badPassphrase(); }
}
function encryptPkcs8(der: Uint8Array, cipher: string, pass: Uint8Array): Uint8Array {
  const c = CIPHERS[String(cipher).toLowerCase()];
  if (!c || c.mode !== "cbc") throw nodeError("ERR_OSSYS_NOT_SUPPORTED", `The cipher ${cipher} for keys is not available in OSSys's Node (AES-CBC is)`);
  const salt = randomBytes(16), iv = randomBytes(16), iterations = 2048;
  const key = pbkdf2("sha256", pass, salt, iterations, c.key);
  const st = new CipherState(key, "cbc", iv, false);
  const a = st.update(der), b = st.final();
  const enc = new Uint8Array(a.length + b.length);
  enc.set(a); enc.set(b, a.length);
  const encOid = c.key === 16 ? A.OID.aes128cbc : c.key === 24 ? A.OID.aes192cbc : A.OID.aes256cbc;
  return A.seq(
    A.seq(A.oid(A.OID.pbes2), A.seq(
      A.seq(A.oid(A.OID.pbkdf2), A.seq(A.octets(salt), A.int(iterations), A.seq(A.oid(A.OID.hmacSha256), A.nul()))),
      A.seq(A.oid(encOid), A.octets(iv)))),
    A.octets(enc));
}
const badPassphrase = () => nodeError("ERR_OSSL_BAD_DECRYPT", "error:1C800064:Provider routines::bad decrypt");

// ---- JWK ----
function toJwk(d: Exclude<Data, { kind: "secret" }>, priv: boolean): Record<string, unknown> {
  if (d.kind === "rsa" || d.kind === "rsa-pss") {
    const j: Record<string, unknown> = { kty: "RSA", n: b64u(bigBytes(d.pub.n)), e: b64u(bigBytes(d.pub.e)) };
    if (priv) { const k = d.priv!; Object.assign(j, { d: b64u(bigBytes(k.d)), p: b64u(bigBytes(k.p)), q: b64u(bigBytes(k.q)), dp: b64u(bigBytes(k.dp)), dq: b64u(bigBytes(k.dq)), qi: b64u(bigBytes(k.qi)) }); }
    return j;
  }
  if (d.kind === "ec") {
    const n = d.curve.size;
    const j: Record<string, unknown> = { kty: "EC", x: b64u(fromBig(d.Q[0], n)), y: b64u(fromBig(d.Q[1], n)), crv: jwkCurve(d.curve) };
    if (priv) j.d = b64u(fromBig(d.d!, Math.ceil(bitLength(d.curve.n) / 8)));
    return j;
  }
  const j: Record<string, unknown> = { kty: "OKP", crv: d.kind === "ed25519" ? "Ed25519" : "X25519", x: b64u(d.pub) };
  if (priv) j.d = b64u(d.seed!);
  return j;
}
function fromJwk(j: Record<string, unknown>, wantPrivate: boolean): { data: Data; priv: boolean } {
  if (j === null || typeof j !== "object") throw argType("key.key", "of type object", j);
  if (j.kty === "RSA") {
    const n = toBig(unb64u(j.n, "RSA key")), e = toBig(unb64u(j.e, "RSA key"));
    if (j.d === undefined) return { data: { kind: "rsa", pub: { n, e } }, priv: false };
    const f = (k: string) => toBig(unb64u(j[k], "RSA key"));
    return { data: { kind: "rsa", pub: { n, e }, priv: { n, e, d: f("d"), p: f("p"), q: f("q"), dp: f("dp"), dq: f("dq"), qi: f("qi") } }, priv: true };
  }
  if (j.kty === "EC") {
    const c = CURVES[String(j.crv)];
    if (!c) throw nodeError("ERR_CRYPTO_INVALID_JWK", "Invalid JWK EC key", TypeError);
    const Q: [bigint, bigint] = [toBig(unb64u(j.x, "EC key")), toBig(unb64u(j.y, "EC key"))];
    if (!onCurve(c, Q)) throw nodeError("ERR_CRYPTO_INVALID_JWK", "Invalid JWK EC key", TypeError);
    return j.d === undefined ? { data: { kind: "ec", curve: c, Q }, priv: false } : { data: { kind: "ec", curve: c, Q, d: toBig(unb64u(j.d, "EC key")) }, priv: true };
  }
  if (j.kty === "OKP") {
    const kind = j.crv === "Ed25519" ? "ed25519" : j.crv === "X25519" ? "x25519" : null;
    if (!kind) throw nodeError("ERR_OSSYS_NOT_SUPPORTED", `JWK curve ${String(j.crv)} is not available in OSSys's Node`);
    const pub = unb64u(j.x, "OKP key");
    return j.d === undefined ? { data: { kind, pub }, priv: false } : { data: { kind, pub, seed: unb64u(j.d, "OKP key") }, priv: true };
  }
  void wantPrivate;
  throw nodeError("ERR_CRYPTO_INVALID_JWK", "Invalid JWK data", TypeError);
}

// ---- making keys ----
interface KeyInput { key?: unknown; format?: string; type?: string; passphrase?: unknown; encoding?: string }
/** A key from what createPrivateKey and createPublicKey are given; `want` says which is wanted (a public key may come from a private one). */
function parse(input: unknown, want: "public" | "private"): KeyObject {
  if (input instanceof KeyObject) {
    if (input.type === "secret") throw nodeError("ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE", `Invalid key object type secret, expected ${want}.`, TypeError);
    if (want === "private" && input.type !== "private") throw nodeError("ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE", `Invalid key object type public, expected private.`, TypeError);
    return want === "public" && input.type === "private" ? publicOf(input) : input;
  }
  const o: KeyInput = typeof input === "string" || ArrayBuffer.isView(input) || input instanceof ArrayBuffer ? { key: input } : (input as KeyInput);
  if (o === null || typeof o !== "object") throw argType("key", "of type string or an instance of ArrayBuffer, Buffer, TypedArray, DataView, KeyObject, or CryptoKey", input);
  if (o.key instanceof KeyObject) return parse(o.key, want);
  const format = o.format ?? "pem";
  const pass = o.passphrase === undefined ? undefined : bytesOf(o.passphrase, "utf8", "passphrase");
  if (format === "jwk") {
    const { data, priv } = fromJwk(o.key as Record<string, unknown>, want === "private");
    if (want === "private" && !priv) throw nodeError("ERR_CRYPTO_INVALID_JWK", "Invalid JWK private key", TypeError);
    const k = new KeyObject(priv ? "private" : "public", data);
    return want === "public" && priv ? publicOf(k) : k;
  }
  const raw = bytesOf(o.key, o.encoding ?? "utf8", "key");
  let data: Data, priv: boolean;
  if (format === "pem") {
    const pem = A.pemDecode(typeof o.key === "string" ? o.key : decodeText(raw, "latin1"));
    if (!pem) throw nodeError("ERR_OSSL_UNSUPPORTED", "error:1E08010C:DECODER routines::unsupported");
    if (pem.headers["Proc-Type"]?.includes("ENCRYPTED")) throw nodeError("ERR_OSSYS_NOT_SUPPORTED", "Keys encrypted in the old PEM way are not available in OSSys's Node (PKCS #8 encrypted keys are)");
    ({ data, priv } = fromDer(pem.der, { PRIVATE: "pkcs8", "ENCRYPTED PRIVATE": "encrypted", "RSA PRIVATE": "pkcs1-private", "EC PRIVATE": "sec1", PUBLIC: "spki", "RSA PUBLIC": "pkcs1-public", CERTIFICATE: "certificate" }[pem.label.replace(/ KEY$/, "")] ?? "", pass));
  } else if (format === "der") {
    const type = o.type;
    const kind = type === "pkcs1" ? (want === "private" ? "pkcs1-private" : guessPkcs1(raw)) : type === "pkcs8" ? (isEncrypted(raw) ? "encrypted" : "pkcs8") : type === "sec1" ? "sec1" : type === "spki" ? "spki" : "";
    if (!kind) throw argValue("key.type", type, "must be one of: 'pkcs1', 'spki', 'pkcs8', 'sec1'");
    ({ data, priv } = fromDer(raw, kind, pass));
  } else throw argValue("key.format", format, "must be one of: undefined, 'pem', 'der', 'jwk'");
  if (want === "private" && !priv) throw nodeError("ERR_OSSL_UNSUPPORTED", "error:1E08010C:DECODER routines::unsupported");
  const k = new KeyObject(priv ? "private" : "public", data);
  return want === "public" && priv ? publicOf(k) : k;
}
const guessPkcs1 = (der: Uint8Array) => (A.kids(A.readAll(der)).length > 2 ? "pkcs1-private" : "pkcs1-public");
function isEncrypted(der: Uint8Array): boolean {
  try { const k = A.kids(A.readAll(der)); return k.length === 2 && k[0]!.tag === 0x30; } catch { return false; }
}
function fromDer(der: Uint8Array, kind: string, pass: Uint8Array | undefined): { data: Data; priv: boolean } {
  try {
    switch (kind) {
      case "pkcs8": return { data: readPkcs8(der), priv: true };
      case "encrypted":
        if (!pass) throw nodeError("ERR_MISSING_PASSPHRASE", "Passphrase required for encrypted key", TypeError);
        return { data: readPkcs8(decryptPkcs8(der, pass)), priv: true };
      case "pkcs1-private": { const priv = readRsaPrivate(der); return { data: { kind: "rsa", pub: { n: priv.n, e: priv.e }, priv }, priv: true }; }
      case "sec1": return { data: readSec1(der), priv: true };
      case "spki": return { data: readSpki(der), priv: false };
      case "pkcs1-public": return { data: { kind: "rsa", pub: readRsaPublic(der) }, priv: false };
      case "certificate": return { data: readSpki(spkiOfCertificate(der)), priv: false };
    }
  } catch (e) {
    if (e instanceof A.DerError) throw nodeError("ERR_OSSL_UNSUPPORTED", "error:1E08010C:DECODER routines::unsupported");
    throw e;
  }
  throw nodeError("ERR_OSSL_UNSUPPORTED", "error:1E08010C:DECODER routines::unsupported");
}
function publicOf(k: KeyObject): KeyObject {
  const d = k[kData];
  if (d.kind === "secret") return k;
  if (d.kind === "rsa" || d.kind === "rsa-pss") return new KeyObject("public", { kind: d.kind, pub: d.pub });
  if (d.kind === "ec") return new KeyObject("public", { kind: "ec", curve: d.curve, Q: d.Q });
  return new KeyObject("public", { kind: d.kind, pub: d.pub });
}

export function createPrivateKey(key: unknown): KeyObject { return parse(key, "private"); }
export function createPublicKey(key: unknown): KeyObject { return parse(key, "public"); }
export function createSecretKey(key: unknown, encoding?: string): KeyObject {
  if (key instanceof KeyObject) throw argType("key", "of type string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView", key);
  return new KeyObject("secret", { kind: "secret", bytes: new Uint8Array(bytesOf(key, encoding, "key")) });
}
/** A secret key's bytes, from a KeyObject or from bytes. */
export function secretBytes(key: unknown, name = "key", enc?: unknown): Uint8Array {
  if (key instanceof KeyObject) {
    const d = key[kData];
    if (d.kind !== "secret") throw nodeError("ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE", `Invalid key object type ${key.type}, expected secret.`, TypeError);
    return d.bytes;
  }
  return bytesOf(key, enc, name);
}

// ---- key generation ----
type Encoding = { type?: string; format?: string; cipher?: string; passphrase?: unknown };
export function generateKeyPairSync(type: string, options: { modulusLength?: number; publicExponent?: number | bigint; namedCurve?: string; publicKeyEncoding?: Encoding; privateKeyEncoding?: Encoding } = {}): { publicKey: unknown; privateKey: unknown } {
  let data: Data;
  switch (type) {
    case "rsa": case "rsa-pss": {
      const bits = options.modulusLength;
      if (typeof bits !== "number") throw argType("options.modulusLength", "of type number", bits);
      const priv = rsaGenerate(bits, BigInt(options.publicExponent ?? 65537));
      data = { kind: type, pub: { n: priv.n, e: priv.e }, priv };
      break;
    }
    case "ec": {
      const c = CURVES[String(options.namedCurve)];
      if (typeof options.namedCurve !== "string") throw argType("options.namedCurve", "of type string", options.namedCurve);
      if (!c) throw nodeError("ERR_CRYPTO_INVALID_CURVE", "Invalid EC curve name", TypeError);
      const d = ec.generate(c);
      data = { kind: "ec", curve: c, d, Q: ec.publicOf(c, d) };
      break;
    }
    case "ed25519": { const seed = randomBytes(32); data = { kind: "ed25519", seed, pub: ed25519.publicKey(seed) }; break; }
    case "x25519": { const seed = randomBytes(32); data = { kind: "x25519", seed, pub: x25519Base(seed) }; break; }
    case "ed448": case "x448": case "dsa": case "dh":
      throw nodeError("ERR_OSSYS_NOT_SUPPORTED", `Generating ${type} keys is not available in OSSys's Node`);
    default: throw argValue("type", type, "must be a supported key type");
  }
  const privateKey = new KeyObject("private", data), publicKey = publicOf(privateKey);
  const enc = (k: KeyObject, e?: Encoding) => (e ? k.export(e.format === "jwk" ? { format: "jwk" } : (e as never)) : k);
  return { publicKey: enc(publicKey, options.publicKeyEncoding), privateKey: enc(privateKey, options.privateKeyEncoding) };
}
export function generateKeySync(type: string, options: { length?: number } = {}): KeyObject {
  const length = options.length;
  if (typeof length !== "number") throw argType("options.length", "of type number", length);
  if (type === "aes" && ![128, 192, 256].includes(length)) throw argValue("options.length", length, "must be one of: 128, 192, 256");
  if (type !== "aes" && type !== "hmac") throw argValue("type", type, "must be one of: 'aes', 'hmac'");
  return createSecretKey(randomBytes(Math.floor(length / 8)));
}

// ---- signing ----
interface SignOptions { key?: unknown; padding?: number; saltLength?: number; dsaEncoding?: string; passphrase?: unknown; format?: string; type?: string; encoding?: string }
function signOptions(key: unknown): SignOptions {
  return key !== null && typeof key === "object" && !(key instanceof KeyObject) && !ArrayBuffer.isView(key) && "key" in key ? (key as SignOptions) : {};
}
function ecdsaDer(r: bigint, s: bigint): Uint8Array { return A.seq(A.int(r), A.int(s)); }
export function signDigest(algorithm: string | null | undefined, data: Uint8Array, key: unknown): Uint8Array {
  const k = parse(key, "private"), d = k[kData], o = signOptions(key);
  if (d.kind === "ed25519") {
    if (algorithm) throw nodeError("ERR_OSSL_EVP_INVALID_DIGEST", "Invalid digest");
    return ed25519.sign(d.seed!, data);
  }
  const hash = digestName(algorithm ?? "sha256");
  if (!hash) throw nodeError("ERR_OSSL_EVP_INVALID_DIGEST", "Invalid digest", TypeError);
  const digest = digestOnce(hash, data);
  if (d.kind === "rsa" || d.kind === "rsa-pss") {
    return rsa.sign(d.priv!, digest, { hash, padding: d.kind === "rsa-pss" ? RSA_PKCS1_PSS_PADDING : o.padding ?? RSA_PKCS1_PADDING, saltLength: o.saltLength ?? RSA_PSS_SALTLEN_MAX_SIGN });
  }
  if (d.kind === "ec") {
    const [r, s] = ec.sign(d.curve, d.d!, digest);
    if (o.dsaEncoding === "ieee-p1363") { const n = Math.ceil(bitLength(d.curve.n) / 8); const sig = new Uint8Array(2 * n); sig.set(fromBig(r, n)); sig.set(fromBig(s, n), n); return sig; }
    return ecdsaDer(r, s);
  }
  throw nodeError("ERR_OSSL_EVP_OPERATION_NOT_SUPPORTED_FOR_THIS_KEYTYPE", "operation not supported for this keytype");
}
export function verifyDigest(algorithm: string | null | undefined, data: Uint8Array, key: unknown, sig: Uint8Array): boolean {
  const k = parse(key, "public"), d = k[kData], o = signOptions(key);
  if (d.kind === "ed25519") return ed25519.verify(d.pub, data, sig);
  const hash = digestName(algorithm ?? "sha256");
  if (!hash) throw nodeError("ERR_OSSL_EVP_INVALID_DIGEST", "Invalid digest", TypeError);
  const digest = digestOnce(hash, data);
  if (d.kind === "rsa" || d.kind === "rsa-pss") {
    return rsa.verify(d.pub, digest, sig, { hash, padding: d.kind === "rsa-pss" ? RSA_PKCS1_PSS_PADDING : o.padding ?? RSA_PKCS1_PADDING, saltLength: o.saltLength ?? RSA_PSS_SALTLEN_AUTO });
  }
  if (d.kind === "ec") {
    let r: bigint, s: bigint;
    if (o.dsaEncoding === "ieee-p1363") {
      const n = Math.ceil(bitLength(d.curve.n) / 8);
      if (sig.length !== 2 * n) return false;
      r = toBig(sig.subarray(0, n)); s = toBig(sig.subarray(n));
    } else {
      try { const kk = A.kids(A.readAll(sig)); r = A.intOf(kk[0]); s = A.intOf(kk[1]); } catch { return false; }
    }
    return ec.verify(d.curve, d.Q, digest, r, s);
  }
  throw nodeError("ERR_OSSL_EVP_OPERATION_NOT_SUPPORTED_FOR_THIS_KEYTYPE", "operation not supported for this keytype");
}

// ---- RSA encryption ----
interface CryptOptions { key?: unknown; padding?: number; oaepHash?: string; oaepLabel?: unknown; passphrase?: unknown }
export function rsaCrypt(op: "publicEncrypt" | "privateDecrypt" | "privateEncrypt" | "publicDecrypt", key: unknown, buffer: unknown): Buffer {
  const o: CryptOptions = signOptions(key) as CryptOptions;
  const priv = op === "privateDecrypt" || op === "privateEncrypt";
  const k = parse(key, priv ? "private" : "public"), d = k[kData];
  if (d.kind !== "rsa") throw nodeError("ERR_OSSL_EVP_OPERATION_NOT_SUPPORTED_FOR_THIS_KEYTYPE", "operation not supported for this keytype");
  const padding = o.padding ?? (op === "publicEncrypt" || op === "privateDecrypt" ? RSA_PKCS1_OAEP_PADDING : RSA_PKCS1_PADDING);
  if (op === "privateDecrypt" && padding === RSA_PKCS1_PADDING) {
    throw nodeError("ERR_INVALID_ARG_VALUE", "RSA_PKCS1_PADDING is no longer supported for private decryption, this can be reverted with --security-revert=CVE-2023-46809", TypeError);
  }
  const hash = digestName(o.oaepHash ?? "sha1");
  if (!hash) throw nodeError("ERR_OSSL_EVP_INVALID_DIGEST", "Invalid digest", TypeError);
  const opts = { padding, hash, label: o.oaepLabel === undefined ? undefined : bytesOf(o.oaepLabel, undefined, "oaepLabel") };
  const data = bytesOf(buffer, undefined, "buffer");
  const r = op === "publicEncrypt" || op === "privateEncrypt" ? rsa.encrypt(priv ? d.priv! : d.pub, data, opts, priv) : rsa.decrypt(priv ? d.priv! : d.pub, data, opts, priv);
  return out(r) as Buffer;
}

// ---- key agreement ----
export function diffieHellman(options: { privateKey?: unknown; publicKey?: unknown }): Buffer {
  const pr = options?.privateKey, pu = options?.publicKey;
  if (!(pr instanceof KeyObject) || pr.type !== "private") throw argType("options.privateKey", "an instance of KeyObject", pr);
  if (!(pu instanceof KeyObject) || pu.type === "secret") throw argType("options.publicKey", "an instance of KeyObject", pu);
  const a = pr[kData], b = pu[kData];
  if (a.kind === "x25519" && b.kind === "x25519") return out(x25519(a.seed!, b.pub)) as Buffer;
  if (a.kind === "ec" && b.kind === "ec" && a.curve === b.curve) return out(ec.shared(a.curve, a.d!, b.Q)) as Buffer;
  throw nodeError("ERR_CRYPTO_INCOMPATIBLE_KEY", "Incompatible key types for Diffie-Hellman: the keys must be of the same type and curve", Error);
}

export class ECDH {
  readonly #curve: Curve;
  #d: bigint | null = null;
  #Q: [bigint, bigint] | null = null;
  constructor(curve: string) {
    if (typeof curve !== "string") throw argType("curve", "of type string", curve);
    const c = CURVES[curve];
    if (!c) throw nodeError("ERR_CRYPTO_INVALID_CURVE", "Invalid EC curve name", TypeError);
    this.#curve = c;
  }
  static convertKey(key: unknown, curve: string, inEnc?: string, outEnc?: string, format?: string): Buffer | string {
    const c = CURVES[curve];
    if (!c) throw nodeError("ERR_CRYPTO_INVALID_CURVE", "Invalid EC curve name", TypeError);
    const Q = decodePoint(c, bytesOf(key, inEnc, "key"));
    if (!Q) throw nodeError("ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY", "Public key is not valid for specified curve");
    return out(encodePoint(c, Q, (format ?? "uncompressed") as never), outEnc);
  }
  generateKeys(enc?: string, format?: string): Buffer | string {
    this.#d = ec.generate(this.#curve);
    this.#Q = ec.publicOf(this.#curve, this.#d);
    return this.getPublicKey(enc, format);
  }
  computeSecret(other: unknown, inEnc?: string, outEnc?: string): Buffer | string {
    const Q = decodePoint(this.#curve, bytesOf(other, inEnc, "otherPublicKey"));
    if (!Q) throw nodeError("ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY", "Public key is not valid for specified curve");
    if (this.#d === null) throw new Error("Failed to compute ECDH key");
    return out(ec.shared(this.#curve, this.#d, Q), outEnc);
  }
  getPrivateKey(enc?: string): Buffer | string {
    if (this.#d === null) throw nodeError("ERR_CRYPTO_INVALID_STATE", "Failed to get ECDH private key");
    return out(fromBig(this.#d, Math.ceil(bitLength(this.#curve.n) / 8)), enc);
  }
  getPublicKey(enc?: string, format?: string): Buffer | string {
    if (!this.#Q) throw nodeError("ERR_CRYPTO_INVALID_STATE", "Failed to get ECDH public key");
    return out(encodePoint(this.#curve, this.#Q, (format ?? "uncompressed") as never), enc);
  }
  setPrivateKey(key: unknown, enc?: string): void {
    const d = toBig(bytesOf(key, enc, "privateKey"));
    if (d <= 0n || d >= this.#curve.n) throw nodeError("ERR_CRYPTO_INVALID_KEYTYPE", "Private key is not valid for specified curve.", Error);
    this.#d = d;
    this.#Q = ec.publicOf(this.#curve, d);
  }
  setPublicKey(key: unknown, enc?: string): void {
    const Q = decodePoint(this.#curve, bytesOf(key, enc, "publicKey"));
    if (!Q) throw nodeError("ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY", "Public key is not valid for specified curve");
    this.#Q = Q;
  }
}
export { makeHash };
