// X.509 certificates (RFC 5280) for TLS and crypto.X509Certificate: reading them, the names and extensions Node
// shows, checking signatures, and building and checking a chain to a trusted root as OpenSSL does for a TLS client
// (Node's error codes and messages; the last error found is the one reported, as Node's verify callback leaves it).
// No revocation checking, as in Node by default.
import * as A from "../crypto/asn1.ts";
import { digestOnce } from "../crypto/hash.ts";
import { createPublicKey, dataOf, verifyDigest, type KeyObject } from "../crypto/keys.ts";
import { bitLength } from "../crypto/pk.ts";
import { ipBytes } from "../netcore.ts";

export const OIDS = {
  basicConstraints: "2.5.29.19", keyUsage: "2.5.29.15", extKeyUsage: "2.5.29.37", subjectAltName: "2.5.29.17", nameConstraints: "2.5.29.30",
  certificatePolicies: "2.5.29.32", policyMappings: "2.5.29.33", policyConstraints: "2.5.29.36", inhibitAnyPolicy: "2.5.29.54",
  subjectKeyId: "2.5.29.14", authorityKeyId: "2.5.29.35", crlDistribution: "2.5.29.31", authorityInfoAccess: "1.3.6.1.5.5.7.1.1",
  serverAuth: "1.3.6.1.5.5.7.3.1", clientAuth: "1.3.6.1.5.5.7.3.2", anyEku: "2.5.29.37.0",
};
/** Extensions this code understands, or may leave unchecked as OpenSSL does by default (policies), when critical. */
const HANDLED = new Set([
  OIDS.basicConstraints, OIDS.keyUsage, OIDS.extKeyUsage, OIDS.subjectAltName, OIDS.nameConstraints, OIDS.certificatePolicies,
  OIDS.policyMappings, OIDS.policyConstraints, OIDS.inhibitAnyPolicy, OIDS.subjectKeyId, OIDS.authorityKeyId,
]);

/** Short names of name attributes, as OpenSSL prints them. */
const SHORT: Record<string, string> = {
  "2.5.4.3": "CN", "2.5.4.6": "C", "2.5.4.7": "L", "2.5.4.8": "ST", "2.5.4.10": "O", "2.5.4.11": "OU", "2.5.4.5": "serialNumber",
  "2.5.4.9": "street", "2.5.4.12": "title", "2.5.4.42": "GN", "2.5.4.4": "SN", "2.5.4.43": "initials", "2.5.4.44": "generationQualifier",
  "2.5.4.46": "dnQualifier", "2.5.4.65": "pseudonym", "2.5.4.15": "businessCategory", "2.5.4.17": "postalCode", "2.5.4.97": "organizationIdentifier",
  "1.2.840.113549.1.9.1": "emailAddress", "0.9.2342.19200300.100.1.25": "DC", "0.9.2342.19200300.100.1.1": "UID",
  "1.3.6.1.4.1.311.60.2.1.1": "jurisdictionL", "1.3.6.1.4.1.311.60.2.1.2": "jurisdictionST", "1.3.6.1.4.1.311.60.2.1.3": "jurisdictionC",
};

export interface Attr { oid: string; value: string }
export interface Name { rdns: Attr[][]; der: Uint8Array; key: string }
export interface GeneralNames { dns: string[]; ip: Uint8Array[]; email: string[]; uri: string[]; dirs: Name[]; other: number }
export interface Cert {
  der: Uint8Array;
  tbs: Uint8Array;
  version: number;
  serial: Uint8Array;
  sigAlg: { oid: string; params?: A.Node };
  innerSigAlg: Uint8Array;
  outerSigAlg: Uint8Array;
  issuer: Name;
  subject: Name;
  notBefore: Date;
  notAfter: Date;
  spki: Uint8Array;
  signature: Uint8Array;
  extensions: Map<string, { critical: boolean; value: Uint8Array }>;
  san: GeneralNames | null;
  ca: boolean;
  pathLen: number | null;
  keyUsage: number | null;
  extKeyUsage: string[] | null;
}

export class CertError extends Error {}

// ---- reading ----
function str(n: A.Node): string {
  const b = n.body;
  switch (n.tag) {
    case 0x0c: return new TextDecoder().decode(b);
    case 0x1e: { let s = ""; for (let i = 0; i + 1 < b.length; i += 2) s += String.fromCharCode((b[i]! << 8) | b[i + 1]!); return s; }
    case 0x1c: { let s = ""; for (let i = 0; i + 3 < b.length; i += 4) s += String.fromCodePoint(((b[i]! << 24) | (b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!) >>> 0); return s; }
    default: { let s = ""; for (const x of b) s += String.fromCharCode(x); return s; }
  }
}
function readName(n: A.Node): Name {
  const rdns: Attr[][] = [];
  for (const set of A.kids(n)) {
    const attrs: Attr[] = [];
    for (const atv of A.kids(set, 0x31)) {
      const [o, v] = A.kids(atv);
      attrs.push({ oid: A.oidOf(o), value: v ? str(v) : "" });
    }
    rdns.push(attrs);
  }
  const key = rdns.map((r) => r.map((a) => `${a.oid}=${a.value.trim().replace(/\s+/g, " ").toLowerCase()}`).sort().join("+")).join(",");
  return { rdns, der: n.der, key };
}
function readTime(n: A.Node): Date {
  const s = str(n);
  let m: RegExpExecArray | null;
  if (n.tag === 0x17 && (m = /^(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)Z$/.exec(s))) {
    const yy = Number(m[1]);
    return new Date(Date.UTC(yy >= 50 ? 1900 + yy : 2000 + yy, Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])));
  }
  if (n.tag === 0x18 && (m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(?:\.\d+)?Z$/.exec(s))) {
    return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])));
  }
  throw new CertError("bad time");
}
export function readGeneralNames(n: A.Node): GeneralNames {
  const g: GeneralNames = { dns: [], ip: [], email: [], uri: [], dirs: [], other: 0 };
  for (const k of n.kids ?? []) {
    switch (k.tag) {
      case 0x82: g.dns.push(str(k)); break;
      case 0x87: g.ip.push(new Uint8Array(k.body)); break;
      case 0x81: g.email.push(str(k)); break;
      case 0x86: g.uri.push(str(k)); break;
      case 0xa4: g.dirs.push(readName(k.kids![0]!)); break;
      default: g.other++;
    }
  }
  return g;
}

export function parseCert(der: Uint8Array): Cert {
  try {
    const top = A.readAll(der);
    const [tbsNode, algNode, sigNode] = A.kids(top) as [A.Node, A.Node, A.Node];
    const t = A.kids(tbsNode);
    let i = 0;
    let version = 1;
    if (t[0]!.tag === 0xa0) { version = Number(A.intOf(t[0]!.kids![0])) + 1; i = 1; }
    const serialNode = t[i]!;
    if (serialNode.tag !== 0x02) throw new CertError("serial");
    const innerAlg = t[i + 1]!;
    const issuer = readName(t[i + 2]!);
    const [nb, na] = A.kids(t[i + 3]);
    const subject = readName(t[i + 4]!);
    const spki = t[i + 5]!.der;
    const extensions = new Map<string, { critical: boolean; value: Uint8Array }>();
    for (const x of t.slice(i + 6)) {
      if (x.tag !== 0xa3) continue;
      for (const e of A.kids(x.kids![0])) {
        const ek = A.kids(e);
        const oid = A.oidOf(ek[0]);
        const critical = ek.length === 3 && ek[1]!.tag === 0x01 && ek[1]!.body[0] !== 0;
        if (extensions.has(oid)) throw new CertError("duplicate extension");
        extensions.set(oid, { critical, value: A.octetsOf(ek[ek.length - 1]) });
      }
    }
    const [algOid, algParams] = A.kids(algNode);
    const c: Cert = {
      der, tbs: tbsNode.der, version, serial: serialNode.body, sigAlg: { oid: A.oidOf(algOid), params: algParams },
      innerSigAlg: innerAlg.der, outerSigAlg: algNode.der,
      issuer, subject, notBefore: readTime(nb!), notAfter: readTime(na!), spki, signature: A.bitsOf(sigNode), extensions,
      san: null, ca: false, pathLen: null, keyUsage: null, extKeyUsage: null,
    };
    const bc = extensions.get(OIDS.basicConstraints);
    if (bc) {
      const k = A.readAll(bc.value).kids ?? [];
      for (const x of k) {
        if (x.tag === 0x01) c.ca = x.body[0] !== 0;
        else if (x.tag === 0x02) c.pathLen = Number(A.intOf(x));
      }
    }
    const ku = extensions.get(OIDS.keyUsage);
    if (ku) {
      const b = A.bitsOf(A.readAll(ku.value));
      c.keyUsage = ((b[0] ?? 0) << 8) | (b[1] ?? 0);
    }
    const eku = extensions.get(OIDS.extKeyUsage);
    if (eku) c.extKeyUsage = A.kids(A.readAll(eku.value)).map((x) => A.oidOf(x));
    const san = extensions.get(OIDS.subjectAltName);
    if (san) c.san = readGeneralNames(A.readAll(san.value));
    return c;
  } catch (e) {
    if (e instanceof CertError) throw e;
    throw new CertError(`not a certificate: ${(e as Error).message}`);
  }
}

/** Key usage bits (as read: bit 15 is digitalSignature). */
export const KU = { digitalSignature: 0x8000, keyEncipherment: 0x2000, keyAgreement: 0x0800, keyCertSign: 0x0400 };

export function publicKeyOf(c: Cert): KeyObject {
  const any = c as Cert & { key?: KeyObject };
  any.key ??= createPublicKey({ key: c.spki, format: "der", type: "spki" });
  return any.key;
}

// ---- signatures ----
const SIG_HASH: Record<string, [string, "rsa" | "ec"]> = {
  "1.2.840.113549.1.1.5": ["sha1", "rsa"], "1.2.840.113549.1.1.14": ["sha224", "rsa"], "1.2.840.113549.1.1.11": ["sha256", "rsa"],
  "1.2.840.113549.1.1.12": ["sha384", "rsa"], "1.2.840.113549.1.1.13": ["sha512", "rsa"], "1.2.840.113549.1.1.4": ["md5", "rsa"],
  "1.2.840.10045.4.1": ["sha1", "ec"], "1.2.840.10045.4.3.1": ["sha224", "ec"], "1.2.840.10045.4.3.2": ["sha256", "ec"],
  "1.2.840.10045.4.3.3": ["sha384", "ec"], "1.2.840.10045.4.3.4": ["sha512", "ec"],
};
const HASH_OID: Record<string, string> = {
  "1.3.14.3.2.26": "sha1", "2.16.840.1.101.3.4.2.4": "sha224", "2.16.840.1.101.3.4.2.1": "sha256", "2.16.840.1.101.3.4.2.2": "sha384", "2.16.840.1.101.3.4.2.3": "sha512",
};
/** The digest a signature algorithm uses ("" for Ed25519), or null for one not known. */
export function sigDigest(c: Cert): string | null {
  const o = c.sigAlg.oid;
  if (SIG_HASH[o]) return SIG_HASH[o]![0];
  if (o === "1.3.101.112") return "";
  if (o === "1.2.840.113549.1.1.10") return pssParams(c.sigAlg.params).hash;
  return null;
}
export function sigAlgName(oid: string): string | undefined {
  return ({
    "1.2.840.113549.1.1.5": "sha1WithRSAEncryption", "1.2.840.113549.1.1.11": "sha256WithRSAEncryption", "1.2.840.113549.1.1.12": "sha384WithRSAEncryption",
    "1.2.840.113549.1.1.13": "sha512WithRSAEncryption", "1.2.840.113549.1.1.14": "sha224WithRSAEncryption", "1.2.840.113549.1.1.10": "rsassaPss",
    "1.2.840.10045.4.3.2": "ecdsa-with-SHA256", "1.2.840.10045.4.3.3": "ecdsa-with-SHA384", "1.2.840.10045.4.3.4": "ecdsa-with-SHA512", "1.2.840.10045.4.1": "ecdsa-with-SHA1",
    "1.3.101.112": "ED25519",
  } as Record<string, string>)[oid];
}
function pssParams(p: A.Node | undefined): { hash: string; saltLength: number } {
  let hash = "sha1", saltLength = 20;
  for (const k of p?.kids ?? []) {
    if (k.tag === 0xa0) hash = HASH_OID[A.oidOf(k.kids![0]!.kids![0])] ?? "?";
    else if (k.tag === 0xa2) saltLength = Number(A.intOf(k.kids![0]));
  }
  return { hash, saltLength };
}
/** Whether `c` was signed by the key `key`. */
export function signedBy(c: Cert, key: KeyObject): boolean {
  // The two copies of the algorithm must agree (RFC 5280, 4.1.1.2).
  if (c.innerSigAlg.length !== c.outerSigAlg.length || c.innerSigAlg.some((x, i) => x !== c.outerSigAlg[i])) return false;
  const type = key.asymmetricKeyType;
  const o = c.sigAlg.oid;
  try {
    if (o === "1.3.101.112") return type === "ed25519" && verifyDigest(null, c.tbs, key, c.signature);
    if (o === "1.2.840.113549.1.1.10") {
      if (type !== "rsa" && type !== "rsa-pss") return false;
      const p = pssParams(c.sigAlg.params);
      return verifyDigest(p.hash, c.tbs, { key, padding: 6, saltLength: p.saltLength }, c.signature);
    }
    const s = SIG_HASH[o];
    if (!s) return false;
    if (s[1] === "rsa") return type === "rsa" && verifyDigest(s[0], c.tbs, { key, padding: 1 }, c.signature);
    return type === "ec" && verifyDigest(s[0], c.tbs, key, c.signature);
  } catch { return false; }
}

// ---- names ----
export function sameName(a: Name, b: Name): boolean { return a.key === b.key; }
export function selfIssued(c: Cert): boolean { return sameName(c.issuer, c.subject); }
const escapeValue = (v: string) => (/[,+"\\<>;\n\r\0]/.test(v) || /^[ #]| $/.test(v) ? JSON.stringify(v) : v);
/** "C=US\nO=Example\nCN=example.com", as Node's X509Certificate shows a name. */
export function nameText(n: Name): string {
  return n.rdns.map((r) => r.map((a) => `${SHORT[a.oid] ?? a.oid}=${escapeValue(a.value)}`).join("+")).join("\n");
}
/** { C: "US", CN: "x" }, as getPeerCertificate shows a name; a name given twice becomes an array. */
export function nameObject(n: Name): Record<string, string | string[]> {
  const o: Record<string, string | string[]> = Object.create(null) as Record<string, string | string[]>;
  for (const r of n.rdns) for (const a of r) {
    const k = SHORT[a.oid] ?? a.oid;
    const prev = o[k];
    o[k] = prev === undefined ? a.value : Array.isArray(prev) ? [...prev, a.value] : [prev, a.value];
  }
  return o;
}
export function commonNames(n: Name): string[] { return n.rdns.flat().filter((a) => a.oid === "2.5.4.3").map((a) => a.value); }

export function ipString(b: Uint8Array): string {
  if (b.length === 4) return [...b].join(".");
  if (b.length === 16) { const p: string[] = []; for (let i = 0; i < 16; i += 2) p.push(((b[i]! << 8) | b[i + 1]!).toString(16).toUpperCase()); return p.join(":"); }
  return `<invalid length=${b.length}>`;
}
// eslint-disable-next-line no-control-regex -- Node quotes names holding control characters
const quoteAlt = (v: string) => (/[,"\\\0-\x1f\x7f]/.test(v) ? JSON.stringify(v) : v);
/** "DNS:a.example, IP Address:1.2.3.4": the subject alternative names as Node shows them. */
export function altNameText(c: Cert): string | undefined {
  const ext = c.extensions.get(OIDS.subjectAltName);
  if (!ext) return undefined;
  const parts: string[] = [];
  for (const k of A.readAll(ext.value).kids ?? []) {
    switch (k.tag) {
      case 0x82: parts.push(`DNS:${quoteAlt(str(k))}`); break;
      case 0x87: parts.push(`IP Address:${ipString(k.body)}`); break;
      case 0x81: parts.push(`email:${quoteAlt(str(k))}`); break;
      case 0x86: parts.push(`URI:${quoteAlt(str(k))}`); break;
      case 0xa4: parts.push(`DirName:${quoteAlt(nameText(readName(k.kids![0]!)).replace(/\n/g, "/"))}`); break;
      case 0x88: parts.push(`Registered ID:${A.oidOf({ ...k, tag: 0x06 })}`); break;
      default: parts.push("othername:<unsupported>");
    }
  }
  return parts.join(", ");
}
/** "OCSP - URI:http://...\nCA Issuers - URI:http://...\n" (Node's infoAccess), and the same as an object. */
export function infoAccess(c: Cert): { text: string; object: Record<string, string[]> } | undefined {
  const ext = c.extensions.get(OIDS.authorityInfoAccess);
  if (!ext) return undefined;
  const object: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
  let text = "";
  for (const ad of A.kids(A.readAll(ext.value))) {
    const [m, loc] = A.kids(ad);
    const method = ({ "1.3.6.1.5.5.7.48.1": "OCSP", "1.3.6.1.5.5.7.48.2": "CA Issuers" } as Record<string, string>)[A.oidOf(m)] ?? A.oidOf(m);
    if (loc?.tag !== 0x86) continue;
    const key = `${method} - URI`;
    (object[key] ??= []).push(str(loc));
    text += `${key}:${quoteAlt(str(loc))}\n`;
  }
  return { text, object };
}
/** OpenSSL's way of writing a time: "Jan  1 00:00:00 2025 GMT". */
export function timeText(d: Date): string {
  const mon = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()]!;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${mon} ${String(d.getUTCDate()).padStart(2, " ")} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} ${d.getUTCFullYear()} GMT`;
}
const hexColons = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0").toUpperCase()).join(":");
export function fingerprint(c: Cert, hash: string): string { return hexColons(digestOnce(hash, c.der)); }
export function serialHex(c: Cert): string {
  let b = c.serial;
  while (b.length > 1 && b[0] === 0) b = b.subarray(1);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("").toUpperCase();
}

// ---- host names ----
/** RFC 6125 matching of `host` against `pattern` (one leftmost wildcard, at least three labels, never in an IDN label). */
export function hostMatches(host: string, pattern: string, wildcards = true): boolean {
  host = host.toLowerCase().replace(/\.$/, "");
  pattern = pattern.toLowerCase().replace(/\.$/, "");
  // eslint-disable-next-line no-control-regex -- a name holding control characters matches nothing
  if (/[\0-\x1f\x7f]/.test(pattern)) return false;
  const hp = host.split("."), pp = pattern.split(".");
  if (hp.length !== pp.length || hp.includes("") || pp.includes("")) return false;
  for (let i = 1; i < pp.length; i++) if (pp[i] !== hp[i]) return false;
  const first = pp[0]!;
  if (!first.includes("*")) return first === hp[0];
  if (!wildcards || pp.length < 3 || first.startsWith("xn--") || first.indexOf("*") !== first.lastIndexOf("*")) return false;
  const [pre, post] = first.split("*") as [string, string];
  const h = hp[0]!;
  return h.length >= pre.length + post.length && h.startsWith(pre) && h.endsWith(post);
}
export function ipEqual(a: Uint8Array, b: Uint8Array): boolean { return a.length === b.length && a.every((x, i) => x === b[i]); }
/** An IPv4 address mapped into IPv6 compares as the IPv4 address. */
export function ipOf(text: string): Uint8Array | null {
  const b = ipBytes(text);
  if (b && b.length === 16 && b.subarray(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff) return b.slice(12);
  return b;
}

// ---- the trusted roots ----
export class TrustStore {
  readonly certs: Cert[] = [];
  readonly #bySubject = new Map<string, Cert[]>();
  readonly #ders = new Set<string>();
  add(c: Cert): void {
    const k = derKey(c.der);
    if (this.#ders.has(k)) return;
    this.#ders.add(k);
    this.certs.push(c);
    const list = this.#bySubject.get(c.subject.key);
    if (list) list.push(c); else this.#bySubject.set(c.subject.key, [c]);
  }
  /** Adds every certificate of PEM text (or of DER), skipping what does not parse. */
  addText(text: string): void {
    for (const m of text.match(/-----BEGIN (?:TRUSTED |X509 )?CERTIFICATE-----[\s\S]+?-----END (?:TRUSTED |X509 )?CERTIFICATE-----/g) ?? []) {
      const pem = A.pemDecode(m.replace(/(TRUSTED|X509) CERTIFICATE/g, "CERTIFICATE"));
      if (!pem) continue;
      try { this.add(parseCert(pem.der)); } catch { /* skipped */ }
    }
  }
  bySubject(n: Name): Cert[] { return this.#bySubject.get(n.key) ?? []; }
  has(c: Cert): boolean { return this.#ders.has(derKey(c.der)); }
}
function derKey(b: Uint8Array): string { let s = ""; for (let i = 0; i < b.length; i += 4096) s += String.fromCharCode(...b.subarray(i, i + 4096)); return s; }

// ---- verifying a chain ----
export interface VerifyError { code: string; message: string; depth: number }
const MESSAGES: Record<string, string> = {
  UNABLE_TO_GET_ISSUER_CERT: "unable to get issuer certificate",
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: "unable to get local issuer certificate",
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: "unable to verify the first certificate",
  UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY: "unable to decode issuer public key",
  CERT_SIGNATURE_FAILURE: "certificate signature failure",
  CERT_NOT_YET_VALID: "certificate is not yet valid",
  CERT_HAS_EXPIRED: "certificate has expired",
  DEPTH_ZERO_SELF_SIGNED_CERT: "self-signed certificate",
  SELF_SIGNED_CERT_IN_CHAIN: "self-signed certificate in certificate chain",
  CERT_CHAIN_TOO_LONG: "certificate chain too long",
  INVALID_CA: "invalid CA certificate",
  PATH_LENGTH_EXCEEDED: "path length constraint exceeded",
  INVALID_PURPOSE: "unsupported certificate purpose",
  UNHANDLED_CRITICAL_EXTENSION: "unhandled critical extension",
  KEYUSAGE_NO_CERTSIGN: "key usage does not include certificate signing",
  PERMITTED_VIOLATION: "permitted subtree violation",
  EXCLUDED_VIOLATION: "excluded subtree violation",
  UNSUPPORTED_CONSTRAINT_TYPE: "unsupported name constraint type",
  UNSUPPORTED_CONSTRAINT_SYNTAX: "unsupported or invalid name constraint syntax",
  CA_MD_TOO_WEAK: "CA signature digest algorithm too weak",
  EE_KEY_TOO_SMALL: "EE certificate key too weak",
  CA_KEY_TOO_SMALL: "CA certificate key too weak",
};
export const verifyMessage = (code: string) => MESSAGES[code] ?? code.toLowerCase().replace(/_/g, " ");

export interface VerifyResult { chain: Cert[]; trusted: boolean; error: VerifyError | null }

/**
 * Builds a chain from `presented` (the leaf first, then what the server sent, in any order) to a certificate of
 * `store`, then checks it for a TLS server (`purpose` "server") or client: extensions, key sizes and digests, each
 * signature and validity period from the root down, and name constraints.
 */
export function verifyChain(presented: Cert[], store: TrustStore, now = new Date(), purpose: "server" | "client" = "server", maxDepth = 100): VerifyResult {
  let error: VerifyError | null = null;
  const fail = (code: string, depth: number) => { error = { code, message: verifyMessage(code), depth }; };
  const chain: Cert[] = [presented[0]!];
  const pool = presented.slice(1);
  let trusted = false;
  let complete = false;
  // Building: trusted issuers first, then what the server sent.
  for (;;) {
    const cur = chain[chain.length - 1]!;
    if (store.has(cur)) { trusted = true; complete = true; break; }
    if (chain.length > maxDepth + 1) { fail("CERT_CHAIN_TOO_LONG", chain.length - 1); break; }
    const fromStore = store.bySubject(cur.issuer).find((c) => issued(c, cur));
    if (fromStore) { chain.push(fromStore); trusted = true; complete = true; break; }
    if (selfIssued(cur) && safeSigned(cur, cur)) {
      complete = true;
      fail(chain.length === 1 ? "DEPTH_ZERO_SELF_SIGNED_CERT" : "SELF_SIGNED_CERT_IN_CHAIN", chain.length - 1);
      break;
    }
    const i = pool.findIndex((c) => !chain.includes(c) && issued(c, cur));
    if (i < 0) {
      fail(chain.length === 1 ? "UNABLE_TO_VERIFY_LEAF_SIGNATURE" : "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", chain.length - 1);
      break;
    }
    chain.push(pool.splice(i, 1)[0]!);
  }
  const top = chain.length - 1;
  const anchor = trusted ? top : -1;
  // Extensions, from the leaf up.
  let plainCas = 0;
  for (let d = 0; d < chain.length; d++) {
    const c = chain[d]!;
    for (const [oid, e] of c.extensions) if (e.critical && !HANDLED.has(oid)) fail("UNHANDLED_CRITICAL_EXTENSION", d);
    if (d === 0) {
      const want = purpose === "server" ? OIDS.serverAuth : OIDS.clientAuth;
      if (c.extKeyUsage && !c.extKeyUsage.includes(want) && !c.extKeyUsage.includes(OIDS.anyEku)) fail("INVALID_PURPOSE", d);
      if (c.keyUsage !== null && !(c.keyUsage & (KU.digitalSignature | KU.keyEncipherment | KU.keyAgreement))) fail("INVALID_PURPOSE", d);
      continue;
    }
    const v1Root = d === anchor && c.version === 1 && selfIssued(c);
    if (!c.ca && !v1Root) fail("INVALID_CA", d);
    if (c.keyUsage !== null && !(c.keyUsage & KU.keyCertSign)) fail("KEYUSAGE_NO_CERTSIGN", d);
    if (c.extKeyUsage && !c.extKeyUsage.includes(purpose === "server" ? OIDS.serverAuth : OIDS.clientAuth) && !c.extKeyUsage.includes(OIDS.anyEku)) fail("INVALID_PURPOSE", d);
    if (c.pathLen !== null && plainCas > c.pathLen) fail("PATH_LENGTH_EXCEEDED", d);
    if (!selfIssued(c)) plainCas++;
  }
  // Key sizes and digests (OpenSSL's security level 2), all but the trust anchor.
  for (let d = 0; d < chain.length; d++) {
    if (d === anchor) continue;
    const c = chain[d]!;
    try {
      const k = publicKeyOf(c), data = dataOf(k);
      if ((data.kind === "rsa" || data.kind === "rsa-pss") && bitLength(data.pub.n) < 2048) fail(d === 0 ? "EE_KEY_TOO_SMALL" : "CA_KEY_TOO_SMALL", d);
    } catch { /* reported when its signature is checked */ }
    if (d < top || !trusted) {
      const dig = sigDigest(c);
      if ((dig === "sha1" || dig === "md5") && !(d === top && selfIssued(c))) fail("CA_MD_TOO_WEAK", d);
    }
  }
  // Signatures and times, from the top down.
  for (let d = top; d >= 0; d--) {
    const c = chain[d]!;
    if (d < top) {
      let key: KeyObject | null = null;
      try { key = publicKeyOf(chain[d + 1]!); } catch { fail("UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY", d); }
      if (key && !signedBy(c, key)) fail("CERT_SIGNATURE_FAILURE", d);
    }
    if (now < c.notBefore) fail("CERT_NOT_YET_VALID", d);
    if (now > c.notAfter) fail("CERT_HAS_EXPIRED", d);
  }
  // Name constraints of each CA on what is below it.
  if (complete) for (let d = 1; d < chain.length; d++) {
    const nc = chain[d]!.extensions.get(OIDS.nameConstraints);
    if (!nc) continue;
    let cons: Constraints;
    try { cons = readConstraints(nc.value); } catch { fail("UNSUPPORTED_CONSTRAINT_SYNTAX", d); continue; }
    for (let j = d - 1; j >= 0; j--) {
      const below = chain[j]!;
      if (j > 0 && selfIssued(below)) continue;
      const r = checkConstraints(cons, below, j === 0);
      if (r) fail(r, j);
    }
  }
  return { chain, trusted, error };
}
/** Whether `issuer` could have issued `c`: names, key identifiers where both have them, and its signature. */
function issued(issuer: Cert, c: Cert): boolean {
  if (!sameName(issuer.subject, c.issuer)) return false;
  const aki = c.extensions.get(OIDS.authorityKeyId), ski = issuer.extensions.get(OIDS.subjectKeyId);
  if (aki && ski) {
    try {
      const id = A.readAll(aki.value).kids?.find((k) => k.tag === 0x80)?.body;
      const own = A.octetsOf(A.readAll(ski.value));
      if (id && (id.length !== own.length || id.some((x, i) => x !== own[i]))) return false;
    } catch { /* not comparable */ }
  }
  return safeSigned(c, issuer);
}
function safeSigned(c: Cert, issuer: Cert): boolean {
  try { return signedBy(c, publicKeyOf(issuer)); } catch { return false; }
}

// ---- name constraints (dNSName, iPAddress, rfc822Name, directoryName; URI and others refused when they apply) ----
interface Subtrees { dns: string[]; ip: Uint8Array[]; email: string[]; dirs: Name[]; other: Set<number> }
interface Constraints { permitted: Subtrees | null; excluded: Subtrees | null }
function readSubtrees(n: A.Node): Subtrees {
  const s: Subtrees = { dns: [], ip: [], email: [], dirs: [], other: new Set() };
  for (const st of n.kids ?? []) {
    const base = st.kids![0]!;
    switch (base.tag) {
      case 0x82: s.dns.push(str(base).toLowerCase()); break;
      case 0x87: s.ip.push(new Uint8Array(base.body)); break;
      case 0x81: s.email.push(str(base).toLowerCase()); break;
      case 0xa4: s.dirs.push(readName(base.kids![0]!)); break;
      default: s.other.add(base.tag);
    }
  }
  return s;
}
function readConstraints(der: Uint8Array): Constraints {
  const c: Constraints = { permitted: null, excluded: null };
  for (const k of A.readAll(der).kids ?? []) {
    if (k.tag === 0xa0) c.permitted = readSubtrees(k);
    else if (k.tag === 0xa1) c.excluded = readSubtrees(k);
  }
  return c;
}
function dnsWithin(name: string, base: string): boolean {
  name = name.toLowerCase().replace(/\.$/, "");
  if (base === "") return true;
  if (base.startsWith(".")) return name.endsWith(base);
  return name === base || name.endsWith(`.${base}`);
}
function ipWithin(ip: Uint8Array, base: Uint8Array): boolean {
  const n = base.length / 2;
  if (ip.length !== n) return false;
  for (let i = 0; i < n; i++) if ((ip[i]! & base[n + i]!) !== (base[i]! & base[n + i]!)) return false;
  return true;
}
function emailWithin(mail: string, base: string): boolean {
  mail = mail.toLowerCase();
  if (base.includes("@")) return mail === base;
  const host = mail.slice(mail.lastIndexOf("@") + 1);
  return base.startsWith(".") ? host.endsWith(base) : host === base;
}
function dirWithin(n: Name, base: Name): boolean {
  if (base.rdns.length > n.rdns.length) return false;
  const k = (r: Attr[]) => r.map((a) => `${a.oid}=${a.value.trim().replace(/\s+/g, " ").toLowerCase()}`).sort().join("+");
  return base.rdns.every((r, i) => k(r) === k(n.rdns[i]!));
}
function checkConstraints(cons: Constraints, c: Cert, leaf: boolean): string | null {
  const names = c.san ?? { dns: [], ip: [], email: [], uri: [], dirs: [], other: 0 };
  const dns = [...names.dns];
  if (leaf && !names.dns.length) for (const cn of commonNames(c.subject)) if (/^[a-z0-9*][a-z0-9.*-]*\.[a-z0-9-]+$/i.test(cn)) dns.push(cn);
  const mails = [...names.email, ...c.subject.rdns.flat().filter((a) => a.oid === "1.2.840.113549.1.9.1").map((a) => a.value)];
  const dirs = c.subject.rdns.length ? [c.subject, ...names.dirs] : names.dirs;
  for (const set of [cons.permitted, cons.excluded]) {
    if (!set) continue;
    if (set.other.has(0x86) && names.uri.length) return "UNSUPPORTED_CONSTRAINT_TYPE";
    if ([...set.other].some((t) => t !== 0x86) && names.other) return "UNSUPPORTED_CONSTRAINT_TYPE";
  }
  const p = cons.permitted, x = cons.excluded;
  const check = <T>(items: T[], perm: unknown[] | undefined, excl: unknown[] | undefined, within: (a: T, b: never) => boolean): string | null => {
    for (const it of items) {
      if (excl?.some((b) => within(it, b as never))) return "EXCLUDED_VIOLATION";
      if (perm?.length && !perm.some((b) => within(it, b as never))) return "PERMITTED_VIOLATION";
    }
    return null;
  };
  return check(dns, p?.dns, x?.dns, dnsWithin) ?? check(names.ip, p?.ip, x?.ip, ipWithin) ?? check(mails, p?.email, x?.email, emailWithin) ?? check(dirs, p?.dirs, x?.dirs, dirWithin);
}
