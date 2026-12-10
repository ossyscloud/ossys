// Certificates made for the TLS tests with the host's crypto: a CA, intermediates and leaves of RSA, ECDSA and Ed25519
// keys, with what a test needs to vary (names, dates, extensions). DER is written here; the host signs.
import * as hc from "node:crypto";

type Bytes = Uint8Array;
function len(n: number): number[] {
  if (n < 128) return [n];
  const out: number[] = [];
  for (; n > 0; n = Math.floor(n / 256)) out.unshift(n & 255);
  return [0x80 | out.length, ...out];
}
const tlv = (tag: number, ...parts: Bytes[]): Bytes => { const body = Buffer.concat(parts); return Buffer.concat([Buffer.from([tag, ...len(body.length)]), body]); };
const seq = (...p: Bytes[]) => tlv(0x30, ...p);
const set = (...p: Bytes[]) => tlv(0x31, ...p);
const ctx = (n: number, ...p: Bytes[]) => tlv(0xa0 | n, ...p);
function oid(s: string): Bytes {
  const p = s.split(".").map(Number);
  const out = [p[0]! * 40 + p[1]!];
  for (const v of p.slice(2)) { const e: number[] = []; let x = v; do { e.unshift(x & 127); x = Math.floor(x / 128); } while (x); for (let i = 0; i < e.length - 1; i++) e[i]! |= 128; out.push(...e); }
  return tlv(6, Buffer.from(out));
}
function int(n: number | bigint): Bytes { let h = BigInt(n).toString(16); if (h.length % 2) h = `0${h}`; let b = Buffer.from(h, "hex"); if (b[0]! & 0x80) b = Buffer.concat([Buffer.from([0]), b]); return tlv(2, b); }
const utf8 = (s: string) => tlv(0x0c, Buffer.from(s));
const bool = (v: boolean) => tlv(1, Buffer.from([v ? 0xff : 0]));
const octets = (b: Bytes) => tlv(4, b);
const bits = (b: Bytes) => tlv(3, Buffer.from([0]), b);
function time(d: Date): Bytes {
  const p = (n: number) => String(n).padStart(2, "0");
  const y = d.getUTCFullYear();
  const s = `${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  return y < 2050 ? tlv(0x17, Buffer.from(`${p(y % 100)}${s}`)) : tlv(0x18, Buffer.from(`${y}${s}`));
}
const name = (cn: string, o = "OSSys tests") => seq(set(seq(oid("2.5.4.6"), tlv(0x13, Buffer.from("GB")))), set(seq(oid("2.5.4.10"), utf8(o))), set(seq(oid("2.5.4.3"), utf8(cn))));
function ext(id: string, critical: boolean, value: Bytes): Bytes { return seq(oid(id), ...(critical ? [bool(true)] : []), octets(value)); }
function ipBytes(ip: string): Bytes {
  if (ip.includes(":")) { const parts = ip.split(":"); const out = Buffer.alloc(16); let j = 0; for (let i = 0; i < parts.length; i++) { if (parts[i] === "") { j += 8 - parts.filter(Boolean).length; continue; } out.writeUInt16BE(parseInt(parts[i]!, 16), 2 * j++); } return out; }
  return Buffer.from(ip.split(".").map(Number));
}

export interface Made { cert: string; der: Buffer; key: hc.KeyObject; keyPem: string }
export interface CertOptions {
  cn: string; issuer?: Made; issuerCn?: string; keyType?: "rsa" | "ec" | "ec384" | "ed25519"; ca?: boolean; pathLen?: number;
  dns?: string[]; ips?: string[]; notBefore?: Date; notAfter?: Date; eku?: string[]; keyUsage?: number; extra?: Bytes[]; hash?: string; serial?: number;
  pss?: boolean;
}
function keyPair(t: CertOptions["keyType"]): { publicKey: hc.KeyObject; privateKey: hc.KeyObject } {
  if (t === "ec") return hc.generateKeyPairSync("ec", { namedCurve: "P-256" });
  if (t === "ec384") return hc.generateKeyPairSync("ec", { namedCurve: "P-384" });
  if (t === "ed25519") return hc.generateKeyPairSync("ed25519");
  return hc.generateKeyPairSync("rsa", { modulusLength: 2048 });
}
const issuerNames = new WeakMap<object, string>();
export function makeCert(o: CertOptions): Made {
  const pair = keyPair(o.keyType);
  const signer = o.issuer?.key ?? pair.privateKey;
  const st = signer.asymmetricKeyType;
  const hash = o.hash ?? (signer.asymmetricKeyDetails?.namedCurve === "secp384r1" ? "sha384" : "sha256");
  const hashOid: Record<string, string> = { sha256: "2.16.840.1.101.3.4.2.1", sha384: "2.16.840.1.101.3.4.2.2", sha1: "1.3.14.3.2.26" };
  const alg = st === "ed25519" ? seq(oid("1.3.101.112"))
    : st === "ec" ? seq(oid(hash === "sha384" ? "1.2.840.10045.4.3.3" : hash === "sha1" ? "1.2.840.10045.4.1" : "1.2.840.10045.4.3.2"))
    : o.pss ? seq(oid("1.2.840.113549.1.1.10"), seq(ctx(0, seq(oid(hashOid[hash]!), tlv(5, Buffer.alloc(0)))), ctx(1, seq(oid("1.2.840.113549.1.1.8"), seq(oid(hashOid[hash]!), tlv(5, Buffer.alloc(0))))), ctx(2, int(32))))
    : seq(oid(hash === "sha384" ? "1.2.840.113549.1.1.12" : hash === "sha1" ? "1.2.840.113549.1.1.5" : "1.2.840.113549.1.1.11"), tlv(5, Buffer.alloc(0)));
  const exts: Bytes[] = [];
  if (o.ca !== undefined) exts.push(ext("2.5.29.19", true, seq(...(o.ca ? [bool(true)] : []), ...(o.pathLen !== undefined ? [int(o.pathLen)] : []))));
  if (o.keyUsage !== undefined) { const ku = o.keyUsage; exts.push(ext("2.5.29.15", true, bits(Buffer.from([(ku >> 8) & 255, ku & 255])))); }
  if (o.dns || o.ips) exts.push(ext("2.5.29.17", false, seq(...(o.dns ?? []).map((d) => tlv(0x82, Buffer.from(d))), ...(o.ips ?? []).map((i) => tlv(0x87, ipBytes(i))))));
  if (o.eku) exts.push(ext("2.5.29.37", false, seq(...o.eku.map(oid))));
  exts.push(...(o.extra ?? []));
  const spki = pair.publicKey.export({ format: "der", type: "spki" });
  const nb = o.notBefore ?? new Date(Date.now() - 86400_000), na = o.notAfter ?? new Date(Date.now() + 30 * 86400_000);
  const issuerCn = o.issuer ? issuerNames.get(o.issuer)! : o.issuerCn ?? o.cn;
  const tbs = seq(ctx(0, int(2)), int(o.serial ?? Math.floor(Math.random() * 2 ** 40)), alg, name(issuerCn), seq(time(nb), time(na)), name(o.cn), spki, ...(exts.length ? [ctx(3, seq(...exts))] : []));
  const sig = st === "ed25519" ? hc.sign(null, tbs, signer) : o.pss ? hc.sign(hash, tbs, { key: signer, padding: hc.constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }) : hc.sign(hash, tbs, signer);
  const der = Buffer.from(seq(tbs, alg, bits(sig)));
  const made: Made = { der, cert: `-----BEGIN CERTIFICATE-----\n${der.toString("base64").replace(/.{64}/g, "$&\n")}\n-----END CERTIFICATE-----\n`.replace("\n\n", "\n"), key: pair.privateKey, keyPem: pair.privateKey.export({ format: "pem", type: "pkcs8" }) as string };
  issuerNames.set(made, o.cn);
  return made;
}
export const EKU_SERVER = "1.3.6.1.5.5.7.3.1", EKU_CLIENT = "1.3.6.1.5.5.7.3.2";
