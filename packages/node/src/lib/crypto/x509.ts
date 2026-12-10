// crypto.X509Certificate, and the plain object Node makes of a certificate (getPeerCertificate, toLegacyObject), over
// the reading in ../tls/x509.ts.
import { argType, nodeError } from "../../errors.ts";
import { Buffer } from "../buffer.ts";
import * as A from "./asn1.ts";
import { bigBytes, bitLength, encodePoint } from "./pk.ts";
import { bytesOf, createPrivateKey, createPublicKey, dataOf, KeyObject } from "./keys.ts";
import {
  altNameText, commonNames, fingerprint, hostMatches, infoAccess, ipEqual, ipOf, nameObject, nameText, parseCert, publicKeyOf,
  sameName, serialHex, signedBy, sigAlgName, timeText, CertError, OIDS, type Cert,
} from "../tls/x509.ts";

const upperHex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("").toUpperCase();

/** The object Node makes of a certificate (getPeerCertificate's, X509Certificate.toLegacyObject's). */
export function legacyObject(c: Cert): Record<string, unknown> {
  const o: Record<string, unknown> = { subject: nameObject(c.subject), issuer: nameObject(c.issuer) };
  const alt = altNameText(c);
  if (alt !== undefined) o.subjectaltname = alt;
  const ia = infoAccess(c);
  if (ia) o.infoAccess = ia.object;
  o.ca = c.ca;
  try {
    const k = publicKeyOf(c), d = dataOf(k);
    if (d.kind === "rsa" || d.kind === "rsa-pss") {
      o.modulus = upperHex(bigBytes(d.pub.n));
      o.bits = bitLength(d.pub.n);
      o.exponent = `0x${d.pub.e.toString(16)}`;
      o.pubkey = Buffer.from(k.export({ format: "der", type: "spki" }) as Uint8Array);
    } else if (d.kind === "ec") {
      o.bits = bitLength(d.curve.n);
      o.pubkey = Buffer.from(encodePoint(d.curve, d.Q));
      o.asn1Curve = d.curve.name;
      const nist = d.curve.aliases.find((a) => a.startsWith("P-"));
      if (nist) o.nistCurve = nist;
    } else if (d.kind === "ed25519" || d.kind === "x25519") {
      o.bits = 253;
      o.pubkey = Buffer.from(d.pub);
    }
  } catch { /* a key this code cannot read */ }
  o.valid_from = timeText(c.notBefore);
  o.valid_to = timeText(c.notAfter);
  o.fingerprint = fingerprint(c, "sha1");
  o.fingerprint256 = fingerprint(c, "sha256");
  o.fingerprint512 = fingerprint(c, "sha512");
  if (c.extKeyUsage) o.ext_key_usage = c.extKeyUsage.slice();
  o.serialNumber = serialHex(c);
  o.raw = Buffer.from(c.der);
  return o;
}

function certFrom(buffer: unknown): Cert {
  if (typeof buffer !== "string" && !ArrayBuffer.isView(buffer) && !(buffer instanceof ArrayBuffer)) {
    throw argType("buffer", "of type string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView", buffer);
  }
  const bytes = bytesOf(buffer, "utf8", "buffer");
  const text = new TextDecoder("latin1").decode(bytes.subarray(0, 64));
  let der = bytes;
  if (text.includes("-----BEGIN")) {
    const pem = A.pemDecode(new TextDecoder("latin1").decode(bytes).replace(/(TRUSTED|X509) CERTIFICATE/g, "CERTIFICATE"));
    if (!pem) throw unsupported();
    der = pem.der;
  }
  try { return parseCert(new Uint8Array(A.read(der).der)); } catch (e) { if (e instanceof CertError || e instanceof A.DerError) throw unsupported(); throw e; }
}
const unsupported = () => nodeError("ERR_OSSL_PEM_NO_START_LINE", "error:0480006C:PEM routines::no start line");

const kCert = Symbol("cert");
export class X509Certificate {
  [kCert]: Cert;
  constructor(buffer: unknown) {
    this[kCert] = certFrom(buffer);
  }
  /** (For tls: one made from a certificate already read.) */
  static _of(c: Cert): X509Certificate { const x = Object.create(X509Certificate.prototype) as X509Certificate; x[kCert] = c; return x; }
  get ca(): boolean { return this[kCert].ca; }
  get fingerprint(): string { return fingerprint(this[kCert], "sha1"); }
  get fingerprint256(): string { return fingerprint(this[kCert], "sha256"); }
  get fingerprint512(): string { return fingerprint(this[kCert], "sha512"); }
  get extKeyUsage(): string[] | undefined { return this[kCert].extKeyUsage?.slice(); }
  get keyUsage(): string[] | undefined { return this.extKeyUsage; }
  get infoAccess(): string | undefined { return infoAccess(this[kCert])?.text; }
  get issuer(): string { return nameText(this[kCert].issuer); }
  get subject(): string { return nameText(this[kCert].subject); }
  get subjectAltName(): string | undefined { return altNameText(this[kCert]); }
  get issuerCertificate(): undefined { return undefined; }
  get publicKey(): KeyObject { return publicKeyOf(this[kCert]); }
  get raw(): Buffer { return Buffer.from(this[kCert].der); }
  get serialNumber(): string { return serialHex(this[kCert]); }
  get validFrom(): string { return timeText(this[kCert].notBefore); }
  get validTo(): string { return timeText(this[kCert].notAfter); }
  get validFromDate(): Date { return new Date(this[kCert].notBefore); }
  get validToDate(): Date { return new Date(this[kCert].notAfter); }
  get signatureAlgorithm(): string | undefined { return sigAlgName(this[kCert].sigAlg.oid); }
  get signatureAlgorithmOid(): string { return this[kCert].sigAlg.oid; }
  checkEmail(email: string, options?: { subject?: "default" | "always" | "never" }): string | undefined {
    if (typeof email !== "string") throw argType("email", "of type string", email);
    const c = this[kCert], want = email.toLowerCase();
    const alt = c.san?.email ?? [];
    if (alt.some((m) => m.toLowerCase() === want)) return email;
    const subjectMode = options?.subject ?? "default";
    if (subjectMode === "never" || (subjectMode === "default" && alt.length)) return undefined;
    const fromSubject = c.subject.rdns.flat().filter((a) => a.oid === "1.2.840.113549.1.9.1").map((a) => a.value.toLowerCase());
    return fromSubject.includes(want) ? email : undefined;
  }
  checkHost(name: string, options?: { subject?: "default" | "always" | "never"; wildcards?: boolean; partialWildcards?: boolean; multiLabelWildcards?: boolean; singleLabelSubdomains?: boolean }): string | undefined {
    if (typeof name !== "string") throw argType("name", "of type string", name);
    const c = this[kCert], wild = options?.wildcards ?? true;
    const dns = c.san?.dns ?? [];
    const partial = options?.partialWildcards ?? true;
    const hit = dns.find((p) => hostMatches(name, p, wild && (partial || p.split(".")[0] === "*")));
    if (hit !== undefined) return hit;
    const subjectMode = options?.subject ?? "default";
    if (subjectMode === "never" || (subjectMode === "default" && dns.length)) return undefined;
    return commonNames(c.subject).find((cn) => hostMatches(name, cn, wild));
  }
  checkIP(ip: string): string | undefined {
    if (typeof ip !== "string") throw argType("ip", "of type string", ip);
    const want = ipOf(ip);
    if (!want) throw nodeError("ERR_INVALID_ARG_VALUE", `The argument 'ip' is invalid. Received '${ip}'`, TypeError);
    const norm = (b: Uint8Array) => (b.length === 16 && b.subarray(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff ? b.subarray(12) : b);
    return (this[kCert].san?.ip ?? []).some((b) => ipEqual(norm(b), want)) ? ip : undefined;
  }
  checkIssued(other: X509Certificate): boolean {
    if (!(other instanceof X509Certificate)) throw argType("otherCert", "an instance of X509Certificate", other);
    const issuer = other[kCert], c = this[kCert];
    if (!sameName(issuer.subject, c.issuer)) return false;
    return issuer.keyUsage === null || !!(issuer.keyUsage & 0x0400);
  }
  checkPrivateKey(pkey: unknown): boolean {
    if (!(pkey instanceof KeyObject) || pkey.type !== "private") throw argType("pkey", "an instance of KeyObject", pkey);
    const mine = this.publicKey.export({ format: "der", type: "spki" }) as Uint8Array;
    const theirs = createPublicKey(pkey).export({ format: "der", type: "spki" }) as Uint8Array;
    return mine.length === theirs.length && mine.every((x, i) => x === theirs[i]);
  }
  verify(pkey: unknown): boolean {
    if (!(pkey instanceof KeyObject) || pkey.type !== "public") throw argType("pkey", "an instance of KeyObject", pkey);
    return signedBy(this[kCert], pkey);
  }
  toJSON(): string { return this.toString(); }
  toString(): string { return A.pemEncode("CERTIFICATE", this[kCert].der); }
  toLegacyObject(): Record<string, unknown> { return legacyObject(this[kCert]); }
  get [Symbol.toStringTag](): string { return "X509Certificate"; }
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `X509Certificate {\n  subject: '${this.subject}',\n  subjectAltName: ${JSON.stringify(this.subjectAltName)},\n  issuer: '${this.issuer}',\n  infoAccess: ${JSON.stringify(this.infoAccess)},\n  validFrom: '${this.validFrom}',\n  validTo: '${this.validTo}',\n  validFromDate: ${this.validFromDate.toISOString()},\n  validToDate: ${this.validToDate.toISOString()},\n  fingerprint: '${this.fingerprint}',\n  fingerprint256: '${this.fingerprint256}',\n  fingerprint512: '${this.fingerprint512}',\n  keyUsage: ${JSON.stringify(this.keyUsage)},\n  serialNumber: '${this.serialNumber}'\n}`;
  }
}

/** crypto.Certificate: SPKAC (Netscape's signed public key and challenge), read and checked. */
export const Certificate = {
  exportChallenge(spkac: unknown, encoding?: string): Buffer {
    try { return Buffer.from(A.kids(A.kids(A.readAll(spkacBytes(spkac, encoding)))[0])[1]!.body); } catch { return Buffer.alloc(0); }
  },
  exportPublicKey(spkac: unknown, encoding?: string): Buffer {
    try {
      const spki = A.kids(A.kids(A.readAll(spkacBytes(spkac, encoding)))[0])[0]!.der;
      return Buffer.from(createPublicKey({ key: spki, format: "der", type: "spki" }).export({ format: "pem", type: "spki" }) as string);
    } catch { return Buffer.alloc(0); }
  },
  verifySpkac(spkac: unknown, encoding?: string): boolean {
    try {
      const [pkac, alg, sig] = A.kids(A.readAll(spkacBytes(spkac, encoding)));
      const key = createPublicKey({ key: A.kids(pkac)[0]!.der, format: "der", type: "spki" });
      const fake = { der: new Uint8Array(0), tbs: pkac!.der, sigAlg: { oid: A.oidOf(A.kids(alg)[0]), params: A.kids(alg)[1] }, innerSigAlg: alg!.der, outerSigAlg: alg!.der, signature: A.bitsOf(sig) } as unknown as Cert;
      return signedBy(fake, key);
    } catch { return false; }
  },
};
function spkacBytes(spkac: unknown, encoding?: string): Uint8Array {
  const b = typeof spkac === "string" ? bytesOf(spkac, encoding ?? "utf8") : bytesOf(spkac, undefined, "spkac");
  // Given as text, SPKAC is base64.
  const t = new TextDecoder("latin1").decode(b).trim();
  return /^[A-Za-z0-9+/=\s]+$/.test(t) ? bytesOf(t.replace(/\s+/g, ""), "base64") : b;
}
void createPrivateKey; void OIDS;
