// DER and PEM for node:crypto's keys: reading and writing the structures keys come in (SPKI, PKCS #8 and its
// encrypted form, PKCS #1, SEC 1, X.509 certificates' public keys).

export interface Node { tag: number; body: Uint8Array; der: Uint8Array; kids?: Node[] }

export class DerError extends Error {}

/** Reads one DER element at `at` (the whole of `b` by default); constructed elements have their children read too. */
export function read(b: Uint8Array, at = 0): Node & { end: number } {
  if (at + 2 > b.length) throw new DerError("truncated");
  const tag = b[at]!;
  let len = b[at + 1]!, off = at + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 4 || off + n > b.length) throw new DerError("bad length");
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + b[off + i]!;
    off += n;
  }
  if (off + len > b.length) throw new DerError("truncated");
  const node: Node & { end: number } = { tag, body: b.subarray(off, off + len), der: b.subarray(at, off + len), end: off + len };
  if (tag & 0x20) {
    node.kids = [];
    for (let i = off; i < off + len;) { const k = read(b, i); node.kids.push(k); i = k.end; }
  }
  return node;
}
export function readAll(b: Uint8Array): Node {
  const n = read(b);
  if (n.end !== b.length) throw new DerError("trailing data");
  return n;
}

// ---- writing ----
function lenBytes(n: number): number[] {
  if (n < 128) return [n];
  const out: number[] = [];
  for (; n > 0; n = Math.floor(n / 256)) out.unshift(n & 255);
  return [0x80 | out.length, ...out];
}
export function tlv(tag: number, ...parts: Uint8Array[]): Uint8Array {
  const len = parts.reduce((n, p) => n + p.length, 0);
  const head = [tag, ...lenBytes(len)];
  const out = new Uint8Array(head.length + len);
  out.set(head);
  let o = head.length;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
export const seq = (...parts: Uint8Array[]) => tlv(0x30, ...parts);
export const octets = (b: Uint8Array) => tlv(0x04, b);
export const bits = (b: Uint8Array) => tlv(0x03, Uint8Array.of(0), b);
export const nul = () => Uint8Array.of(5, 0);
export const ctx = (n: number, ...parts: Uint8Array[]) => tlv(0xa0 | n, ...parts);
export function int(n: bigint | number): Uint8Array {
  let v = BigInt(n);
  const out: number[] = [];
  do { out.unshift(Number(v & 255n)); v >>= 8n; } while (v > 0n);
  if (out[0]! & 0x80) out.unshift(0);
  return tlv(0x02, Uint8Array.from(out));
}
export function oid(s: string): Uint8Array {
  const parts = s.split(".").map(Number);
  const body: number[] = [parts[0]! * 40 + parts[1]!];
  for (const v of parts.slice(2)) {
    const enc: number[] = [];
    let x = v;
    do { enc.unshift(x & 127); x = Math.floor(x / 128); } while (x);
    for (let i = 0; i < enc.length - 1; i++) enc[i]! |= 128;
    body.push(...enc);
  }
  return tlv(0x06, Uint8Array.from(body));
}

// ---- reading helpers ----
export function oidOf(n: Node | undefined): string {
  if (!n || n.tag !== 0x06) throw new DerError("expected an object identifier");
  const b = n.body, parts = [Math.floor(b[0]! / 40), b[0]! % 40];
  for (let i = 1, v = 0; i < b.length; i++) { v = v * 128 + (b[i]! & 127); if (!(b[i]! & 128)) { parts.push(v); v = 0; } }
  return parts.join(".");
}
export function intOf(n: Node | undefined): bigint {
  if (!n || n.tag !== 0x02) throw new DerError("expected an integer");
  let v = 0n;
  for (const x of n.body) v = (v << 8n) | BigInt(x);
  return n.body.length && n.body[0]! & 0x80 ? v - (1n << BigInt(n.body.length * 8)) : v;
}
export function bitsOf(n: Node | undefined): Uint8Array {
  if (!n || n.tag !== 0x03) throw new DerError("expected a bit string");
  return n.body.subarray(1);
}
export function octetsOf(n: Node | undefined): Uint8Array {
  if (!n || n.tag !== 0x04) throw new DerError("expected an octet string");
  return n.body;
}
export function kids(n: Node | undefined, tag = 0x30): Node[] {
  if (!n || n.tag !== tag || !n.kids) throw new DerError("expected a sequence");
  return n.kids;
}

// ---- PEM ----
export interface Pem { label: string; der: Uint8Array; headers: Record<string, string> }
export function pemDecode(text: string): Pem | null {
  const m = /-----BEGIN ([A-Z0-9 ]+)-----\r?\n([\s\S]*?)-----END \1-----/.exec(text);
  if (!m) return null;
  const headers: Record<string, string> = {};
  let body = m[2]!;
  const split = body.indexOf("\n\n") >= 0 ? body.split(/\r?\n\r?\n/) : null;
  if (split && /^[A-Za-z-]+:/.test(split[0]!)) {
    for (const line of split[0]!.split(/\r?\n/)) { const i = line.indexOf(":"); if (i > 0) headers[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
    body = split.slice(1).join("\n");
  }
  const bin = atob(body.replace(/[^A-Za-z0-9+/=]/g, ""));
  const der = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) der[i] = bin.charCodeAt(i);
  return { label: m[1]!, der, headers };
}
export function pemEncode(label: string, der: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < der.length; i += 8192) bin += String.fromCharCode(...der.subarray(i, i + 8192));
  const b64 = btoa(bin);
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 64) lines.push(b64.slice(i, i + 64));
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

export const OID = {
  rsa: "1.2.840.113549.1.1.1", rsaPss: "1.2.840.113549.1.1.10", ec: "1.2.840.10045.2.1",
  ed25519: "1.3.101.112", x25519: "1.3.101.110", ed448: "1.3.101.113", x448: "1.3.101.111",
  pbes2: "1.2.840.113549.1.5.13", pbkdf2: "1.2.840.113549.1.5.12",
  hmacSha1: "1.2.840.113549.2.7", hmacSha224: "1.2.840.113549.2.8", hmacSha256: "1.2.840.113549.2.9", hmacSha384: "1.2.840.113549.2.10", hmacSha512: "1.2.840.113549.2.11",
  aes128cbc: "2.16.840.1.101.3.4.1.2", aes192cbc: "2.16.840.1.101.3.4.1.22", aes256cbc: "2.16.840.1.101.3.4.1.42",
};
