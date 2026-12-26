// A TLS client: TLS 1.3 (RFC 8446) and TLS 1.2 (RFC 5246) with ECDHE and AEAD suites only, over
// any byte stream. It knows nothing of sockets: bytes from the peer go in (receive), what is to be sent comes out
// (the `send` callback), with application data, the end of the handshake, the peer's close and errors as callbacks.
// Everything is synchronous. The certificates the server presents are only read here (and its signature over the
// handshake checked with the leaf's key); whether the chain is trusted is the caller's decision (x509.ts).
//
// Offered: TLS_AES_128_GCM_SHA256, TLS_AES_256_GCM_SHA384, TLS_CHACHA20_POLY1305_SHA256, and for TLS 1.2 ECDHE with
// RSA or ECDSA and AES-GCM or ChaCha20-Poly1305; key shares X25519 (sent at once) and P-256 or P-384 (on a
// HelloRetryRequest); the extended master secret; SNI and ALPN; client certificates. Not offered: anything weaker,
// RSA key exchange, renegotiation (refused), 0-RTT. Resumption (session.ts): a TLS 1.3 ticket as a PSK with
// psk_dhe_ke (the 'session' each NewSessionTicket makes), a TLS 1.2 ticket (RFC 5077) or session id.
import { Hmac, makeHash, type HashState } from "../crypto/hash.ts";
import { CURVES, decodePoint, ec, encodePoint, randomBytes, type Curve } from "../crypto/pk.ts";
import { dataOf, signDigest, verifyDigest, type KeyObject } from "../crypto/keys.ts";
import { chachaOpen, chachaSeal } from "./chacha.ts";
import { Gcm } from "./gcm.ts";
import { x25519, x25519Base } from "./x25519.ts";
import { CertError, parseCert, publicKeyOf, type Cert } from "./x509.ts";
import { alive, type Session } from "./session.ts";

// ---- suites, groups, signature schemes ----
type AeadKind = "aes128gcm" | "aes256gcm" | "chacha";
export interface Suite { id: number; name: string; standard: string; tls13: boolean; hash: "sha256" | "sha384"; aead: AeadKind; auth?: "rsa" | "ecdsa" }
export const SUITES: Suite[] = [
  { id: 0x1301, name: "TLS_AES_128_GCM_SHA256", standard: "TLS_AES_128_GCM_SHA256", tls13: true, hash: "sha256", aead: "aes128gcm" },
  { id: 0x1302, name: "TLS_AES_256_GCM_SHA384", standard: "TLS_AES_256_GCM_SHA384", tls13: true, hash: "sha384", aead: "aes256gcm" },
  { id: 0x1303, name: "TLS_CHACHA20_POLY1305_SHA256", standard: "TLS_CHACHA20_POLY1305_SHA256", tls13: true, hash: "sha256", aead: "chacha" },
  { id: 0xc02f, name: "ECDHE-RSA-AES128-GCM-SHA256", standard: "TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256", tls13: false, hash: "sha256", aead: "aes128gcm", auth: "rsa" },
  { id: 0xc02b, name: "ECDHE-ECDSA-AES128-GCM-SHA256", standard: "TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256", tls13: false, hash: "sha256", aead: "aes128gcm", auth: "ecdsa" },
  { id: 0xc030, name: "ECDHE-RSA-AES256-GCM-SHA384", standard: "TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384", tls13: false, hash: "sha384", aead: "aes256gcm", auth: "rsa" },
  { id: 0xc02c, name: "ECDHE-ECDSA-AES256-GCM-SHA384", standard: "TLS_ECDHE_ECDSA_WITH_AES_256_GCM_SHA384", tls13: false, hash: "sha384", aead: "aes256gcm", auth: "ecdsa" },
  { id: 0xcca8, name: "ECDHE-RSA-CHACHA20-POLY1305", standard: "TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256", tls13: false, hash: "sha256", aead: "chacha", auth: "rsa" },
  { id: 0xcca9, name: "ECDHE-ECDSA-CHACHA20-POLY1305", standard: "TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256", tls13: false, hash: "sha256", aead: "chacha", auth: "ecdsa" },
];
export const GROUPS: Record<number, { name: string; curve?: Curve; size: number }> = {
  0x001d: { name: "X25519", size: 253 },
  0x0017: { name: "prime256v1", curve: CURVES.prime256v1, size: 256 },
  0x0018: { name: "secp384r1", curve: CURVES.secp384r1, size: 384 },
};
const GROUP_IDS: Record<string, number> = { x25519: 0x001d, "p-256": 0x0017, prime256v1: 0x0017, secp256r1: 0x0017, "p-384": 0x0018, secp384r1: 0x0018 };
interface Scheme { id: number; name: string; hash: string | null; kind: "ecdsa" | "rsa-pss" | "rsa-pss-pss" | "rsa-pkcs1" | "ed25519"; curve?: string }
const SCHEMES: Scheme[] = [
  { id: 0x0403, name: "ecdsa_secp256r1_sha256", hash: "sha256", kind: "ecdsa", curve: "prime256v1" },
  { id: 0x0503, name: "ecdsa_secp384r1_sha384", hash: "sha384", kind: "ecdsa", curve: "secp384r1" },
  { id: 0x0603, name: "ecdsa_secp521r1_sha512", hash: "sha512", kind: "ecdsa", curve: "secp521r1" },
  { id: 0x0807, name: "ed25519", hash: null, kind: "ed25519" },
  { id: 0x0804, name: "rsa_pss_rsae_sha256", hash: "sha256", kind: "rsa-pss" },
  { id: 0x0805, name: "rsa_pss_rsae_sha384", hash: "sha384", kind: "rsa-pss" },
  { id: 0x0806, name: "rsa_pss_rsae_sha512", hash: "sha512", kind: "rsa-pss" },
  { id: 0x0809, name: "rsa_pss_pss_sha256", hash: "sha256", kind: "rsa-pss-pss" },
  { id: 0x080a, name: "rsa_pss_pss_sha384", hash: "sha384", kind: "rsa-pss-pss" },
  { id: 0x080b, name: "rsa_pss_pss_sha512", hash: "sha512", kind: "rsa-pss-pss" },
  { id: 0x0401, name: "rsa_pkcs1_sha256", hash: "sha256", kind: "rsa-pkcs1" },
  { id: 0x0501, name: "rsa_pkcs1_sha384", hash: "sha384", kind: "rsa-pkcs1" },
  { id: 0x0601, name: "rsa_pkcs1_sha512", hash: "sha512", kind: "rsa-pkcs1" },
];
const schemeById = (id: number) => SCHEMES.find((s) => s.id === id);
/** OpenSSL's way of naming a scheme (getSharedSigalgs). */
export const schemeText = (id: number): string => {
  const s = schemeById(id);
  if (!s) return `0x${id.toString(16).padStart(4, "0")}`;
  if (s.kind === "ecdsa") return `ECDSA+${s.hash!.toUpperCase()}`;
  if (s.kind === "ed25519") return "ed25519";
  if (s.kind === "rsa-pkcs1") return `RSA+${s.hash!.toUpperCase()}`;
  return `RSA-PSS+${s.hash!.toUpperCase()}`;
};

const HRR_RANDOM = Uint8Array.from([0xcf, 0x21, 0xad, 0x74, 0xe5, 0x9a, 0x61, 0x11, 0xbe, 0x1d, 0x8c, 0x02, 0x1e, 0x65, 0xb8, 0x91, 0xc2, 0xa2, 0x11, 0x16, 0x7a, 0xbb, 0x8c, 0x5e, 0x07, 0x9e, 0x09, 0xe2, 0xc8, 0xa8, 0x33, 0x9c]);
const DOWNGRADE12 = Uint8Array.from([0x44, 0x4f, 0x57, 0x4e, 0x47, 0x52, 0x44, 0x01]);
const DOWNGRADE11 = Uint8Array.from([0x44, 0x4f, 0x57, 0x4e, 0x47, 0x52, 0x44, 0x00]);

// ---- alerts and errors ----
const ALERT_NAMES: Record<number, string> = {
  0: "close notify", 10: "unexpected message", 20: "bad record mac", 22: "record overflow", 30: "decompression failure", 40: "handshake failure",
  42: "bad certificate", 43: "unsupported certificate", 44: "certificate revoked", 45: "certificate expired", 46: "certificate unknown",
  47: "illegal parameter", 48: "unknown ca", 49: "access denied", 50: "decode error", 51: "decrypt error", 70: "protocol version",
  71: "insufficient security", 80: "internal error", 86: "inappropriate fallback", 90: "user canceled", 100: "no renegotiation",
  109: "missing extension", 110: "unsupported extension", 112: "unrecognized name", 113: "bad certificate status response",
  115: "unknown psk identity", 116: "certificate required", 120: "no application protocol",
};
export const ALERT = {
  closeNotify: 0, unexpectedMessage: 10, badRecordMac: 20, recordOverflow: 22, handshakeFailure: 40, badCertificate: 42, illegalParameter: 47,
  decodeError: 50, decryptError: 51, protocolVersion: 70, internalError: 80, userCanceled: 90, noRenegotiation: 100, missingExtension: 109,
  unsupportedExtension: 110, noApplicationProtocol: 120,
};
export class TlsError extends Error {
  readonly code: string;
  readonly library = "SSL routines";
  readonly reason: string;
  /** The alert to send the peer, if any. */
  readonly alert: number | undefined;
  constructor(reason: string, alert?: number) {
    super(reason);
    this.reason = reason;
    this.code = `ERR_SSL_${reason.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`;
    this.alert = alert;
  }
}
/** The error for an alert the peer sent, as OpenSSL words it ("tlsv1 alert unknown ca", code ERR_SSL_TLSV1_ALERT_UNKNOWN_CA). */
function peerAlert(desc: number): TlsError {
  const name = ALERT_NAMES[desc] ?? `unknown alert ${desc}`;
  return new TlsError(`${desc >= 48 && desc !== 90 ? "tlsv1" : "sslv3"} alert ${name}`);
}
const fail = (reason: string, alert: number): never => { throw new TlsError(reason, alert); };

// ---- bytes ----
function cat(...parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
const u8 = (n: number) => Uint8Array.of(n & 255);
const u16 = (n: number) => Uint8Array.of((n >> 8) & 255, n & 255);
const u24 = (n: number) => Uint8Array.of((n >> 16) & 255, (n >> 8) & 255, n & 255);
const vec8 = (b: Uint8Array) => cat(u8(b.length), b);
const vec16 = (b: Uint8Array) => cat(u16(b.length), b);
const vec24 = (b: Uint8Array) => cat(u24(b.length), b);
const ascii = (s: string) => new TextEncoder().encode(s);
const equal = (a: Uint8Array, b: Uint8Array) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a[i]! ^ b[i]!; return d === 0; };
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

class Reader {
  #o = 0;
  readonly #b: Uint8Array;
  constructor(b: Uint8Array) { this.#b = b; }
  get left(): number { return this.#b.length - this.#o; }
  #need(n: number): void { if (this.#o + n > this.#b.length) fail("decode error", ALERT.decodeError); }
  u8(): number { this.#need(1); return this.#b[this.#o++]!; }
  u16(): number { this.#need(2); const v = (this.#b[this.#o]! << 8) | this.#b[this.#o + 1]!; this.#o += 2; return v; }
  u24(): number { this.#need(3); const v = (this.#b[this.#o]! << 16) | (this.#b[this.#o + 1]! << 8) | this.#b[this.#o + 2]!; this.#o += 3; return v; }
  bytes(n: number): Uint8Array { this.#need(n); const v = this.#b.subarray(this.#o, this.#o + n); this.#o += n; return v; }
  vec8(): Uint8Array { return this.bytes(this.u8()); }
  vec16(): Uint8Array { return this.bytes(this.u16()); }
  vec24(): Uint8Array { return this.bytes(this.u24()); }
  end(): void { if (this.left) fail("decode error", ALERT.decodeError); }
}
/** Extensions as a map of type to body; a type given twice is an error. */
function readExtensions(r: Reader): Map<number, Uint8Array> {
  const m = new Map<number, Uint8Array>();
  if (!r.left) return m;
  const x = new Reader(r.vec16());
  while (x.left) {
    const t = x.u16(), body = x.vec16();
    if (m.has(t)) fail("bad extension", ALERT.illegalParameter);
    m.set(t, body);
  }
  return m;
}

// ---- key derivation ----
function hmac(hash: string, key: Uint8Array, ...data: Uint8Array[]): Uint8Array {
  const h = Hmac.make(hash, key)!;
  for (const d of data) h.update(d);
  return h.digest();
}
const hashLen = (hash: string) => makeHash(hash)!.outLen;
function hkdfExtract(hash: string, salt: Uint8Array, ikm: Uint8Array): Uint8Array { return hmac(hash, salt.length ? salt : new Uint8Array(hashLen(hash)), ikm); }
function hkdfExpand(hash: string, prk: Uint8Array, info: Uint8Array, len: number): Uint8Array {
  const out = new Uint8Array(len);
  let t: Uint8Array = new Uint8Array(0);
  for (let i = 1, o = 0; o < len; i++) {
    t = hmac(hash, prk, t, info, u8(i));
    out.set(t.subarray(0, Math.min(t.length, len - o)), o);
    o += t.length;
  }
  return out;
}
function expandLabel(hash: string, secret: Uint8Array, label: string, context: Uint8Array, len: number): Uint8Array {
  return hkdfExpand(hash, secret, cat(u16(len), vec8(ascii(`tls13 ${label}`)), vec8(context)), len);
}
function digest(hash: string, data: Uint8Array): Uint8Array { const h = makeHash(hash)!; h.update(data); return h.digest(); }
/** TLS 1.2's PRF (P_hash with the suite's hash). */
function prf(hash: string, secret: Uint8Array, label: string, seed: Uint8Array, len: number): Uint8Array {
  const s = cat(ascii(label), seed);
  const out = new Uint8Array(len);
  let a = s;
  for (let o = 0; o < len;) {
    a = hmac(hash, secret, a);
    const p = hmac(hash, secret, a, s);
    out.set(p.subarray(0, Math.min(p.length, len - o)), o);
    o += p.length;
  }
  return out;
}

// ---- record protection ----
interface Aead { seal(nonce: Uint8Array, plain: Uint8Array, aad: Uint8Array): Uint8Array; open(nonce: Uint8Array, sealed: Uint8Array, aad: Uint8Array): Uint8Array | null }
function makeAead(kind: AeadKind, key: Uint8Array): Aead {
  if (kind === "chacha") return { seal: (n, p, a) => chachaSeal(key, n, p, a), open: (n, s, a) => chachaOpen(key, n, s, a) };
  const g = new Gcm(key);
  return { seal: (n, p, a) => g.seal(n, p, a), open: (n, s, a) => g.open(n, s, a) };
}
const keyLen = (k: AeadKind) => (k === "aes128gcm" ? 16 : 32);
function seqBytes(seq: number): Uint8Array {
  const b = new Uint8Array(8), hi = Math.floor(seq / 2 ** 32), lo = seq >>> 0;
  b[0] = hi >>> 24; b[1] = hi >>> 16; b[2] = hi >>> 8; b[3] = hi; b[4] = lo >>> 24; b[5] = lo >>> 16; b[6] = lo >>> 8; b[7] = lo;
  return b;
}
class Protection {
  seq = 0;
  readonly aead: Aead;
  readonly iv: Uint8Array;
  readonly tls13: boolean;
  /** TLS 1.2 AES-GCM: an explicit nonce in each record, after a 4-byte salt. */
  readonly explicit: boolean;
  constructor(kind: AeadKind, key: Uint8Array, iv: Uint8Array, tls13: boolean) {
    this.aead = makeAead(kind, key);
    this.iv = iv;
    this.tls13 = tls13;
    this.explicit = !tls13 && kind !== "chacha";
  }
  nonce(seq: Uint8Array): Uint8Array {
    if (this.explicit) return cat(this.iv, seq);
    const n = this.iv.slice();
    for (let i = 0; i < 8; i++) n[4 + i]! ^= seq[i]!;
    return n;
  }
}

// ---- the client ----
export interface ClientOptions {
  servername?: string;
  alpn?: string[];
  minVersion: number;
  maxVersion: number;
  suites: Suite[];
  groups?: number[];
  /** The client's certificate chain (DER, the leaf first) and its key, for a server that asks. */
  clientCert?: { chain: Uint8Array[]; key: KeyObject };
  /** A session to resume (offered only if it is alive, for the same name, and of a version and suite offered). */
  session?: Session | null;
}
export interface ClientEvents {
  send(bytes: Uint8Array): void;
  data(bytes: Uint8Array): void;
  /** The handshake is over: what was agreed can be read from the engine. */
  handshake(): void;
  /** The peer sent close_notify. */
  close(): void;
  error(err: TlsError): void;
  keylog?(line: string): void;
  /** A session that may be resumed later (TLS 1.3: each NewSessionTicket; TLS 1.2: at the handshake's end). */
  session?(s: Session): void;
}

type State = "start" | "sh" | "ee" | "cert-or-cr" | "cert" | "cv" | "fin" | "cert12" | "ske" | "cr-or-shd" | "shd" | "ccs12" | "fin12" | "open" | "closed" | "failed";

export class TlsClient {
  readonly #o: ClientOptions;
  readonly #ev: ClientEvents;
  #state: State = "start";
  // what was agreed
  version = 0;
  suite: Suite | null = null;
  group = 0;
  alpn: string | null = null;
  peerChain: Uint8Array[] = [];
  peerCerts: Cert[] = [];
  peerScheme = 0;
  sharedSchemes: number[] = [];
  serverSigalgs: number[] = [];
  /** Whether a client certificate was asked for, and whether one was sent. */
  certRequested = false;
  certSent = false;
  finished: Uint8Array | null = null;
  peerFinished: Uint8Array | null = null;
  // handshake state
  readonly #random = randomBytes(32);
  readonly #sessionId: Uint8Array;
  /** Whether this connection resumed a session. */
  resumed = false;
  #offer13: Session | null = null;
  #offer12: Session | null = null;
  #pskSent = false;
  #psk: Uint8Array | null = null;
  #resMaster: Uint8Array | null = null;
  #ticketExpected = false;
  #got12: { lifetime: number; ticket: Uint8Array } | null = null;
  #serverSid: Uint8Array = new Uint8Array(0);
  #serverRandom = new Uint8Array(32);
  #shares = new Map<number, { priv: Uint8Array | bigint; pub: Uint8Array }>();
  #offeredExt = new Set<number>();
  #hrr = false;
  #hrrSuite = 0;
  #cookie: Uint8Array | null = null;
  #msgs: Uint8Array[] = [];
  #th: HashState | null = null;
  #ccsSent = false;
  #ems = false;
  #crContext = new Uint8Array(0);
  #crSchemes: number[] = [];
  // secrets
  #hs: Uint8Array | null = null;
  #cHs: Uint8Array | null = null;
  #sHs: Uint8Array | null = null;
  #cAp: Uint8Array | null = null;
  #sAp: Uint8Array | null = null;
  #exporter: Uint8Array | null = null;
  #master: Uint8Array | null = null;
  #ske: { group: number; point: Uint8Array } | null = null;
  #keys12: { c: Protection; s: Protection } | null = null;
  // records
  #r: Protection | null = null;
  #w: Protection | null = null;
  #in: Uint8Array[] = [];
  #inLen = 0;
  #hsBuf: Uint8Array = new Uint8Array(0);
  #out: Uint8Array[] = [];
  maxFragment = 16384;
  #closeSent = false;

  constructor(options: ClientOptions, events: ClientEvents) {
    this.#o = options;
    this.#ev = events;
    const s = options.session;
    if (s && alive(s) && s.servername === (options.servername ?? "")) {
      const hash = SUITES.find((x) => x.id === s.suite)?.hash;
      if (s.version === 0x0304 && options.maxVersion >= 0x0304 && options.suites.some((x) => x.tls13 && x.hash === hash)) this.#offer13 = s;
      else if (s.version === 0x0303 && options.minVersion <= 0x0303 && options.suites.some((x) => x.id === s.suite)) this.#offer12 = s;
    }
    this.#sessionId = this.#offer12?.sid.length ? this.#offer12.sid : randomBytes(32);
  }
  get open(): boolean { return this.#state === "open"; }
  get done(): boolean { return this.#state === "open" || this.#state === "closed"; }
  get clientRandom(): Uint8Array { return this.#random; }

  /** Sends the ClientHello. */
  start(): void {
    this.#guard(() => {
      const ch = this.#clientHello();
      this.#state = "sh";
      this.#record(22, ch, true);
    });
  }
  /** Stops: nothing more is read or sent. */
  stop(): void { this.#state = "failed"; this.#in = []; this.#inLen = 0; this.#out = []; }
  /** Bytes from the peer. */
  receive(bytes: Uint8Array): void {
    if (this.#state === "failed" || this.#state === "closed") return;
    this.#in.push(bytes);
    this.#inLen += bytes.length;
    this.#guard(() => this.#records());
  }
  /** Application data to send (only once open). */
  write(data: Uint8Array): void {
    if (this.#state !== "open") return;
    this.#guard(() => { for (let i = 0; i < data.length || i === 0; i += this.maxFragment) { this.#record(23, data.subarray(i, i + this.maxFragment)); if (!data.length) break; } });
  }
  /** Sends close_notify. */
  close(): void {
    if (this.#state === "failed" || this.#closeSent) return;
    this.#closeSent = true;
    this.#guard(() => this.#record(21, Uint8Array.of(1, 0)));
  }
  /** TLS 1.3's KeyUpdate, asking the peer to update too if `requestPeer`. */
  keyUpdate(requestPeer = false): void {
    if (this.#state !== "open" || this.version !== 0x0304) return;
    this.#guard(() => {
      this.#record(22, this.#msg(24, u8(requestPeer ? 1 : 0)));
      this.#cAp = expandLabel(this.suite!.hash, this.#cAp!, "traffic upd", new Uint8Array(0), hashLen(this.suite!.hash));
      this.#w = this.#protect13(this.#cAp);
    });
  }
  /** RFC 5705 / RFC 8446 7.5 keying material. */
  exportKeyingMaterial(length: number, label: string, context?: Uint8Array): Uint8Array {
    const hash = this.suite!.hash;
    if (this.version === 0x0304) {
      const secret = expandLabel(hash, this.#exporter!, label, digest(hash, new Uint8Array(0)), hashLen(hash));
      return expandLabel(hash, secret, "exporter", digest(hash, context ?? new Uint8Array(0)), length);
    }
    const seed = context ? cat(this.#random, this.#serverRandom, u16(context.length), context) : cat(this.#random, this.#serverRandom);
    return prf(hash, this.#master!, label, seed, length);
  }

  #guard(f: () => void): void {
    try {
      f();
    } catch (e) {
      const err = e instanceof TlsError ? e : new TlsError(`internal error: ${(e as Error).message}`, ALERT.internalError);
      if (err.alert !== undefined && this.#state !== "failed") { try { this.#record(21, Uint8Array.of(2, err.alert)); } catch { /* nothing more to say */ } }
      this.#state = "failed";
      this.#flush();
      this.#ev.error(err);
      return;
    }
    this.#flush();
  }
  #flush(): void {
    if (!this.#out.length) return;
    const all = this.#out.length === 1 ? this.#out[0]! : cat(...this.#out);
    this.#out = [];
    this.#ev.send(all);
  }

  // -- records --
  #record(type: number, data: Uint8Array, hello = false): void {
    const w = this.#w;
    if (!w) {
      for (let i = 0; i < data.length; i += this.maxFragment) {
        const part = data.subarray(i, i + this.maxFragment);
        this.#out.push(cat(u8(type), u16(hello ? 0x0301 : 0x0303), u16(part.length), part));
      }
      return;
    }
    const seq = seqBytes(w.seq++);
    if (w.tls13) {
      const inner = cat(data, u8(type));
      const aad = cat(u8(23), u16(0x0303), u16(inner.length + 16));
      this.#out.push(cat(aad, w.aead.seal(w.nonce(seq), inner, aad)));
    } else {
      const aad = cat(seq, u8(type), u16(0x0303), u16(data.length));
      const sealed = w.aead.seal(w.nonce(seq), data, aad);
      const body = w.explicit ? cat(seq, sealed) : sealed;
      this.#out.push(cat(u8(type), u16(0x0303), u16(body.length), body));
    }
  }
  #take(n: number): Uint8Array {
    const out = new Uint8Array(n);
    let o = 0;
    while (o < n) {
      const head = this.#in[0]!;
      const k = Math.min(head.length, n - o);
      out.set(head.subarray(0, k), o);
      o += k;
      if (k === head.length) this.#in.shift(); else this.#in[0] = head.subarray(k);
    }
    this.#inLen -= n;
    return out;
  }
  #peek(n: number): Uint8Array {
    const head = this.#in[0]!;
    if (head.length >= n) return head.subarray(0, n);
    const out = this.#take(n);
    this.#in.unshift(out);
    this.#inLen += n;
    return out;
  }
  #records(): void {
    while (this.#inLen >= 5 && (this.#state as State) !== "failed" && this.#state !== "closed") {
      const h = this.#peek(5);
      const type = h[0]!, len = (h[3]! << 8) | h[4]!;
      if (type < 20 || type > 23 || h[1] !== 3) fail("wrong version number", ALERT.protocolVersion);
      if (len > 16384 + 2048) fail("packet length too long", ALERT.recordOverflow);
      if (this.#inLen < 5 + len) return;
      const rec = this.#take(5 + len);
      this.#onRecord(type, rec.subarray(0, 5), rec.subarray(5));
    }
  }
  #onRecord(type: number, header: Uint8Array, body: Uint8Array): void {
    if (type === 20) {
      if (body.length !== 1 || body[0] !== 1) fail("bad change cipher spec", ALERT.unexpectedMessage);
      if (this.version === 0x0304) {
        // TLS 1.3's change_cipher_spec for middleboxes: dropped, and allowed only while handshaking.
        if (this.#state === "open") fail("unexpected message", ALERT.unexpectedMessage);
        return;
      }
      if (this.#state !== "ccs12") fail("unexpected message", ALERT.unexpectedMessage);
      this.#keyChangeHere();
      this.#r = this.#keys12!.s;
      this.#state = "fin12";
      return;
    }
    let content = body;
    let ctype = type;
    const r = this.#r;
    if (r) {
      if (r.tls13 && type !== 23) fail("unexpected message", ALERT.unexpectedMessage);
      const seq = seqBytes(r.seq++);
      if (r.tls13) {
        const plain = r.aead.open(r.nonce(seq), body, header);
        if (!plain) fail("decryption failed or bad record mac", ALERT.badRecordMac);
        let end = plain!.length - 1;
        while (end >= 0 && plain![end] === 0) end--;
        if (end < 0) fail("unexpected message", ALERT.unexpectedMessage);
        ctype = plain![end]!;
        content = plain!.subarray(0, end);
        if (content.length > 16384) fail("record overflow", ALERT.recordOverflow);
      } else {
        let nonceSeq = seq, sealed = body;
        if (r.explicit) { if (body.length < 8) fail("decode error", ALERT.decodeError); nonceSeq = body.subarray(0, 8); sealed = body.subarray(8); }
        const aad = cat(seq, u8(type), u16(0x0303), u16(Math.max(0, sealed.length - 16)));
        const plain = r.aead.open(r.nonce(nonceSeq), sealed, aad);
        if (!plain) fail("decryption failed or bad record mac", ALERT.badRecordMac);
        content = plain!;
      }
    } else if (type === 23) fail("unexpected message", ALERT.unexpectedMessage);
    switch (ctype) {
      case 21: this.#onAlert(content); return;
      case 22: this.#onHandshakeBytes(content); return;
      case 23:
        if (this.#state !== "open") fail("unexpected message", ALERT.unexpectedMessage);
        if (content.length) this.#ev.data(content);
        return;
      default: fail("unexpected message", ALERT.unexpectedMessage);
    }
  }
  #onAlert(b: Uint8Array): void {
    if (b.length !== 2) fail("decode error", ALERT.decodeError);
    const [level, desc] = [b[0]!, b[1]!];
    if (desc === ALERT.closeNotify) {
      this.#state = this.#state === "open" ? "closed" : "failed";
      if (this.#state === "closed") this.#ev.close();
      else this.#ev.error(new TlsError("unexpected eof while reading"));
      return;
    }
    if (level === 1 && this.version !== 0x0304 && (desc === ALERT.userCanceled || desc === ALERT.noRenegotiation)) return;
    this.#state = "failed";
    this.#ev.error(peerAlert(desc));
  }
  #onHandshakeBytes(b: Uint8Array): void {
    if (!b.length) fail("unexpected message", ALERT.unexpectedMessage);
    this.#hsBuf = this.#hsBuf.length ? cat(this.#hsBuf, b) : b.slice();
    while (this.#hsBuf.length >= 4 && this.#state !== "failed" && this.#state !== "closed") {
      const len = (this.#hsBuf[1]! << 16) | (this.#hsBuf[2]! << 8) | this.#hsBuf[3]!;
      if (len > 1 << 17) fail("excessive message size", ALERT.illegalParameter);
      if (this.#hsBuf.length < 4 + len) return;
      const raw = this.#hsBuf.slice(0, 4 + len);
      this.#hsBuf = this.#hsBuf.subarray(4 + len);
      this.#onMessage(raw[0]!, raw.subarray(4), raw);
    }
  }
  /** Keys may change only at a record's end. */
  #keyChangeHere(): void { if (this.#hsBuf.length) fail("unexpected message", ALERT.unexpectedMessage); }

  // -- the transcript --
  #msg(type: number, body: Uint8Array): Uint8Array { return cat(u8(type), u24(body.length), body); }
  #add(raw: Uint8Array): void {
    this.#all12.push(raw);
    if (this.#th) this.#th.update(raw); else this.#msgs.push(raw);
  }
  #transcript(): Uint8Array { return this.#th!.copy().digest(); }
  #startTranscript(hash: string): void {
    this.#th = makeHash(hash)!;
    for (const m of this.#msgs) this.#th.update(m);
  }
  #send(type: number, body: Uint8Array): Uint8Array {
    const raw = this.#msg(type, body);
    this.#add(raw);
    this.#record(22, raw);
    return raw;
  }

  // -- ClientHello --
  #clientHello(): Uint8Array {
    const o = this.#o;
    const tls13 = o.maxVersion >= 0x0304, tls12 = o.minVersion <= 0x0303;
    const suites = o.suites.filter((s) => (s.tls13 ? tls13 : tls12));
    if (!suites.length) fail("no ciphers available", ALERT.handshakeFailure);
    const groups = o.groups ?? [0x001d, 0x0017, 0x0018];
    const ext: Uint8Array[] = [];
    const add = (t: number, body: Uint8Array) => { this.#offeredExt.add(t); ext.push(cat(u16(t), vec16(body))); };
    if (o.servername) add(0, vec16(cat(u8(0), vec16(ascii(o.servername)))));
    add(10, vec16(cat(...groups.map(u16))));
    if (tls12) add(11, vec8(u8(0)));
    add(13, vec16(cat(...SCHEMES.map((s) => u16(s.id)))));
    if (o.alpn?.length) add(16, vec16(cat(...o.alpn.map((p) => vec8(ascii(p))))));
    if (tls12) { add(23, new Uint8Array(0)); add(0xff01, vec8(new Uint8Array(0))); add(35, this.#offer12?.ticket ?? new Uint8Array(0)); }
    if (tls13) {
      add(45, vec8(u8(1)));
      if (this.#cookie) add(44, vec16(this.#cookie));
      add(43, vec8(cat(...[0x0304, 0x0303].filter((v) => v >= o.minVersion && v <= o.maxVersion).map(u16))));
      const shareGroups = this.#shares.size ? [...this.#shares.keys()] : [groups[0]!];
      const shares: Uint8Array[] = [];
      for (const g of shareGroups) shares.push(cat(u16(g), vec16(this.#share(g).pub)));
      add(51, vec16(cat(...shares)));
    }
    // The ticket as a PSK (pre_shared_key, last), with a binder over this hello as far as the binders: after a
    // HelloRetryRequest, only if it chose a suite of the PSK's hash.
    const s = this.#offer13, hash = s && SUITES.find((x) => x.id === s.suite)!.hash;
    this.#pskSent = !!s && tls13 && (!this.#hrr || SUITES.find((x) => x.id === this.#hrrSuite)?.hash === hash);
    const n = hash ? hashLen(hash) : 0;
    if (this.#pskSent) {
      const age = (Date.now() - s!.created + s!.ageAdd) >>> 0;
      add(41, cat(vec16(cat(vec16(s!.ticket), u16(age >>> 16), u16(age & 0xffff))), vec16(vec8(new Uint8Array(n)))));
    }
    const body = cat(u16(0x0303), this.#random, vec8(tls13 || this.#offer12 ? this.#sessionId : new Uint8Array(0)), vec16(cat(...suites.map((s) => u16(s.id)))), vec8(u8(0)), vec16(cat(...ext)));
    const raw = this.#msg(1, body);
    if (this.#pskSent) {
      const early = hkdfExtract(hash!, new Uint8Array(0), s!.secret);
      const bk = expandLabel(hash!, early, "res binder", digest(hash!, new Uint8Array(0)), n);
      const th = this.#th ? this.#th.copy() : makeHash(hash!)!;
      th.update(raw.subarray(0, raw.length - (3 + n)));
      raw.set(hmac(hash!, expandLabel(hash!, bk, "finished", new Uint8Array(0), n), th.digest()), raw.length - n);
    }
    this.#add(raw);
    return raw;
  }
  #share(g: number): { priv: Uint8Array | bigint; pub: Uint8Array } {
    const have = this.#shares.get(g);
    if (have) return have;
    let s: { priv: Uint8Array | bigint; pub: Uint8Array };
    if (g === 0x001d) { const priv = randomBytes(32); s = { priv, pub: x25519Base(priv) }; }
    else { const c = GROUPS[g]!.curve!; const d = ec.generate(c); s = { priv: d, pub: encodePoint(c, ec.publicOf(c, d)) }; }
    this.#shares.set(g, s);
    return s;
  }
  #agree(g: number, peer: Uint8Array): Uint8Array {
    const mine = this.#shares.get(g) ?? this.#share(g);
    if (g === 0x001d) {
      if (peer.length !== 32) fail("bad ecpoint", ALERT.illegalParameter);
      const z = x25519(mine.priv as Uint8Array, peer);
      if (z.every((x) => x === 0)) fail("bad ecpoint", ALERT.illegalParameter);
      return z;
    }
    const c = GROUPS[g]!.curve!;
    if (peer[0] !== 4) fail("bad ecpoint", ALERT.illegalParameter);
    const Q = decodePoint(c, peer);
    if (!Q) fail("bad ecpoint", ALERT.illegalParameter);
    return ec.shared(c, mine.priv as bigint, Q!);
  }

  // -- the handshake --
  #onMessage(type: number, body: Uint8Array, raw: Uint8Array): void {
    const r = new Reader(body);
    switch (this.#state) {
      case "sh": if (type !== 2) break; this.#serverHello(r, raw); return;
      case "ee": if (type !== 8) break; this.#add(raw); this.#encryptedExtensions(r); this.#state = this.resumed ? "fin" : "cert-or-cr"; return;
      case "cert-or-cr":
        if (type === 13) { this.#add(raw); this.#certRequest13(r); this.#state = "cert"; return; }
        if (type !== 11) break;
        this.#add(raw); this.#certificate(r, true); this.#state = "cv"; return;
      case "cert": if (type !== 11) break; this.#add(raw); this.#certificate(r, true); this.#state = "cv"; return;
      case "cv": if (type !== 15) break; this.#certVerify13(r); this.#add(raw); this.#state = "fin"; return;
      case "fin": if (type !== 20) break; this.#finished13(body, raw); return;
      case "cert12": if (type !== 11) break; this.#add(raw); this.#certificate(r, false); this.#state = "ske"; return;
      case "ske": if (type !== 12) break; this.#serverKeyExchange(r); this.#add(raw); this.#state = "cr-or-shd"; return;
      case "cr-or-shd":
        if (type === 13) { this.#add(raw); this.#certRequest12(r); this.#state = "shd"; return; }
        if (type !== 14) break;
        this.#add(raw); r.end(); this.#flight12(); return;
      case "shd": if (type !== 14) break; this.#add(raw); r.end(); this.#flight12(); return;
      case "ccs12": if (type !== 4 || !this.#ticketExpected) break; this.#ticketExpected = false; this.#newTicket12(r); this.#add(raw); return;
      case "fin12": if (type !== 20) break; this.#finished12(body, raw); return;
      case "open": this.#postHandshake(type, r); return;
    }
    fail("unexpected message", ALERT.unexpectedMessage);
  }

  #serverHello(r: Reader, raw: Uint8Array): void {
    const o = this.#o;
    const legacy = r.u16();
    const random = r.bytes(32).slice();
    const sid = r.vec8();
    const suiteId = r.u16();
    const comp = r.u8();
    const ext = readExtensions(r);
    r.end();
    if (comp !== 0) fail("bad compression", ALERT.illegalParameter);
    for (const t of ext.keys()) if (!this.#offeredExt.has(t) && !(t === 44 && equal(random, HRR_RANDOM))) fail("unsolicited extension", ALERT.unsupportedExtension);
    const sv = ext.get(43);
    let version: number;
    if (sv) {
      const v = new Reader(sv); version = v.u16(); v.end();
      if (version !== 0x0304 || legacy !== 0x0303 || o.maxVersion < 0x0304) fail("unsupported protocol", ALERT.illegalParameter);
    } else {
      version = legacy;
      if (version !== 0x0303 || o.minVersion > 0x0303) fail("unsupported protocol", ALERT.protocolVersion);
      if (o.maxVersion >= 0x0304) {
        const tail = random.subarray(24);
        if (equal(tail, DOWNGRADE12) || equal(tail, DOWNGRADE11)) fail("tls illegal downgrade detected", ALERT.illegalParameter);
      }
    }
    const suite = o.suites.find((s) => s.id === suiteId && s.tls13 === (version === 0x0304));
    if (!suite) fail("wrong cipher returned", ALERT.illegalParameter);
    if (this.version && this.version !== version) fail("wrong ssl version", ALERT.illegalParameter);

    if (version === 0x0304) {
      if (!equal(sid, this.#sessionId)) fail("invalid session id", ALERT.illegalParameter);
      if (equal(random, HRR_RANDOM)) { this.#helloRetry(suite!, ext, raw); return; }
      if (this.#hrr && suite!.id !== this.#hrrSuite) fail("wrong cipher returned", ALERT.illegalParameter);
      this.version = version;
      this.suite = suite!;
      this.#serverRandom = random;
      const ks = ext.get(51);
      if (!ks) fail("missing key share", ALERT.missingExtension);
      const k = new Reader(ks!);
      const g = k.u16(), pub = k.vec16();
      k.end();
      if (!this.#shares.has(g)) fail("bad key share", ALERT.illegalParameter);
      this.group = g;
      const chosen = ext.get(41);
      if (chosen) {
        // Resumed: the PSK offered (the only one) and a suite of its hash.
        const c = new Reader(chosen); const i = c.u16(); c.end();
        const s = this.#offer13!;
        if (!this.#pskSent || i !== 0 || SUITES.find((x) => x.id === s.suite)?.hash !== suite!.hash) fail("bad psk", ALERT.illegalParameter);
        this.#psk = s.secret;
        this.resumed = true;
        this.#restorePeer(s);
      }
      if (!this.#th) this.#startTranscript(suite!.hash);
      this.#add(raw);
      this.#keyChangeHere();
      this.#handshakeKeys(this.#agree(g, pub));
      this.#state = "ee";
      return;
    }
    // TLS 1.2
    this.version = version;
    this.suite = suite!;
    this.#serverRandom = random;
    const reneg = ext.get(0xff01);
    if (reneg && (reneg.length !== 1 || reneg[0] !== 0)) fail("renegotiation mismatch", ALERT.handshakeFailure);
    this.#ems = ext.has(23);
    const pf = ext.get(11);
    if (pf && !new Reader(pf).vec8().includes(0)) fail("ec point formats", ALERT.illegalParameter);
    this.#alpnFrom(ext.get(16));
    this.#startTranscript(suite!.hash);
    this.#add(raw);
    this.#ticketExpected = ext.has(35);
    const s = this.#offer12;
    if (s && sid.length && equal(sid, this.#sessionId)) {
      // Resumed (the server echoed our session id): its ChangeCipherSpec and Finished come next, then ours.
      if (suite!.id !== s.suite) fail("old session cipher not returned", ALERT.illegalParameter);
      if (s.ems !== this.#ems) fail("inconsistent extms", ALERT.handshakeFailure);
      this.resumed = true;
      this.#master = s.secret;
      this.#restorePeer(s);
      this.#ev.keylog?.(`CLIENT_RANDOM ${hex(this.#random)} ${hex(this.#master)}\n`);
      this.#makeKeys12();
      this.#state = "ccs12";
      return;
    }
    this.#serverSid = sid.slice();
    this.#state = "cert12";
  }
  /** The server's chain a resumed session keeps. */
  #restorePeer(s: Session): void {
    try { this.peerCerts = s.peer.map((d) => parseCert(d)); this.peerChain = s.peer; } catch { fail("bad certificate", ALERT.badCertificate); }
  }
  #helloRetry(suite: Suite, ext: Map<number, Uint8Array>, raw: Uint8Array): void {
    if (this.#hrr) fail("unexpected message", ALERT.unexpectedMessage);
    this.#hrr = true;
    this.#hrrSuite = suite.id;
    this.version = 0x0304;
    const ks = ext.get(51);
    const cookie = ext.get(44);
    if (!ks && !cookie) fail("bad hello retry request", ALERT.illegalParameter);
    // The transcript starts again from a hash of the first ClientHello.
    const h = makeHash(suite.hash)!;
    for (const m of this.#msgs) h.update(m);
    const ch1 = h.digest();
    this.#msgs = [];
    this.#th = makeHash(suite.hash)!;
    this.#th.update(cat(u8(254), u24(ch1.length), ch1));
    this.#th.update(raw);
    if (cookie) this.#cookie = new Reader(cookie).vec16().slice();
    if (ks) {
      const k = new Reader(ks); const g = k.u16(); k.end();
      const groups = this.#o.groups ?? [0x001d, 0x0017, 0x0018];
      if (!groups.includes(g) || this.#shares.has(g)) fail("bad key share", ALERT.illegalParameter);
      this.#shares.clear();
      this.#share(g);
    }
    this.#ccs();
    const ch2 = this.#clientHello();
    this.#record(22, ch2);
  }
  #ccs(): void {
    if (this.#ccsSent) return;
    this.#ccsSent = true;
    const w = this.#w;
    this.#w = null;
    this.#record(20, u8(1));
    this.#w = w;
  }
  #alpnFrom(b: Uint8Array | undefined): void {
    if (!b) return;
    const r = new Reader(b);
    const list = new Reader(r.vec16());
    const p = new TextDecoder().decode(list.vec8());
    list.end(); r.end();
    if (!this.#o.alpn?.includes(p)) fail("invalid alpn protocol", ALERT.illegalParameter);
    this.alpn = p;
  }
  #protect13(secret: Uint8Array): Protection {
    const s = this.suite!;
    return new Protection(s.aead, expandLabel(s.hash, secret, "key", new Uint8Array(0), keyLen(s.aead)), expandLabel(s.hash, secret, "iv", new Uint8Array(0), 12), true);
  }
  #log(label: string, secret: Uint8Array): void { this.#ev.keylog?.(`${label} ${hex(this.#random)} ${hex(secret)}\n`); }
  #handshakeKeys(shared: Uint8Array): void {
    const hash = this.suite!.hash, n = hashLen(hash), zero = new Uint8Array(n);
    const early = hkdfExtract(hash, new Uint8Array(0), this.#psk ?? zero);
    const derived = expandLabel(hash, early, "derived", digest(hash, new Uint8Array(0)), n);
    this.#hs = hkdfExtract(hash, derived, shared);
    const th = this.#transcript();
    this.#cHs = expandLabel(hash, this.#hs, "c hs traffic", th, n);
    this.#sHs = expandLabel(hash, this.#hs, "s hs traffic", th, n);
    this.#log("CLIENT_HANDSHAKE_TRAFFIC_SECRET", this.#cHs);
    this.#log("SERVER_HANDSHAKE_TRAFFIC_SECRET", this.#sHs);
    this.#r = this.#protect13(this.#sHs);
  }
  #encryptedExtensions(r: Reader): void {
    const ext = readExtensions(r);
    r.end();
    for (const t of ext.keys()) if (!this.#offeredExt.has(t) || t === 43 || t === 51 || t === 44) fail("unsolicited extension", ALERT.unsupportedExtension);
    this.#alpnFrom(ext.get(16));
  }
  #certRequest13(r: Reader): void {
    this.#crContext = r.vec8().slice();
    const ext = readExtensions(r);
    r.end();
    const sa = ext.get(13);
    if (!sa) fail("missing sigalgs extension", ALERT.missingExtension);
    const x = new Reader(sa!);
    this.#crSchemes = schemeList(x.vec16());
    x.end();
    this.certRequested = true;
  }
  #certRequest12(r: Reader): void {
    r.vec8();
    this.#crSchemes = schemeList(r.vec16());
    r.vec16();
    r.end();
    this.certRequested = true;
  }
  #certificate(r: Reader, tls13: boolean): void {
    if (tls13) { const ctx = r.vec8(); if (ctx.length) fail("decode error", ALERT.decodeError); }
    const list = new Reader(r.vec24());
    r.end();
    const ders: Uint8Array[] = [];
    while (list.left) { ders.push(list.vec24().slice()); if (tls13) list.vec16(); }
    if (!ders.length) fail("peer did not return a certificate", ALERT.decodeError);
    const certs: Cert[] = [];
    for (const d of ders) {
      try { certs.push(parseCert(d)); } catch (e) { if (e instanceof CertError) fail("bad certificate", ALERT.badCertificate); throw e; }
    }
    this.peerChain = ders;
    this.peerCerts = certs;
  }
  /** Verifies a signature by the server's leaf key with `scheme` over `data`. */
  #verifyBy(scheme: number, data: Uint8Array, sig: Uint8Array, tls13: boolean): void {
    const s = schemeById(scheme);
    if (!s || (tls13 && s.kind === "rsa-pkcs1")) fail("wrong signature type", ALERT.illegalParameter);
    let key: KeyObject;
    try { key = publicKeyOf(this.peerCerts[0]!); } catch { fail("bad certificate", ALERT.badCertificate); return; }
    const d = dataOf(key);
    const fits = s!.kind === "ecdsa" ? d.kind === "ec" && (!tls13 || d.curve.name === s!.curve)
      : s!.kind === "ed25519" ? d.kind === "ed25519"
      : s!.kind === "rsa-pss-pss" ? d.kind === "rsa-pss"
      : d.kind === "rsa";
    if (!fits) fail("wrong signature type", ALERT.illegalParameter);
    if (!tls13 && this.suite!.auth === "ecdsa" && d.kind !== "ec" && d.kind !== "ed25519") fail("wrong certificate type", ALERT.handshakeFailure);
    if (!tls13 && this.suite!.auth === "rsa" && d.kind !== "rsa" && d.kind !== "rsa-pss") fail("wrong certificate type", ALERT.handshakeFailure);
    let ok: boolean;
    try {
      if (s!.kind === "ed25519") ok = verifyDigest(null, data, key, sig);
      else if (s!.kind === "ecdsa") ok = verifyDigest(s!.hash, data, key, sig);
      else if (s!.kind === "rsa-pkcs1") ok = verifyDigest(s!.hash, data, { key, padding: 1 }, sig);
      else ok = verifyDigest(s!.hash, data, { key, padding: 6, saltLength: -1 }, sig);
    } catch { ok = false; }
    if (!ok) fail("bad signature", ALERT.decryptError);
    this.peerScheme = scheme;
  }
  #certVerify13(r: Reader): void {
    const scheme = r.u16(), sig = r.vec16();
    r.end();
    const content = cat(new Uint8Array(64).fill(0x20), ascii("TLS 1.3, server CertificateVerify"), u8(0), this.#transcript());
    this.#verifyBy(scheme, content, sig, true);
  }
  #finished13(body: Uint8Array, raw: Uint8Array): void {
    const hash = this.suite!.hash, n = hashLen(hash);
    const want = hmac(hash, expandLabel(hash, this.#sHs!, "finished", new Uint8Array(0), n), this.#transcript());
    if (!equal(want, body)) fail("digest check failed", ALERT.decryptError);
    this.peerFinished = body.slice();
    this.#add(raw);
    this.#keyChangeHere();
    const derived = expandLabel(hash, this.#hs!, "derived", digest(hash, new Uint8Array(0)), n);
    const master = hkdfExtract(hash, derived, new Uint8Array(n));
    const th = this.#transcript();
    this.#cAp = expandLabel(hash, master, "c ap traffic", th, n);
    this.#sAp = expandLabel(hash, master, "s ap traffic", th, n);
    this.#exporter = expandLabel(hash, master, "exp master", th, n);
    this.#log("CLIENT_TRAFFIC_SECRET_0", this.#cAp);
    this.#log("SERVER_TRAFFIC_SECRET_0", this.#sAp);
    this.#log("EXPORTER_SECRET", this.#exporter);
    this.#r = this.#protect13(this.#sAp);
    // Our flight: (a change_cipher_spec for middleboxes,) the certificate asked for, then Finished.
    this.#ccs();
    this.#w = this.#protect13(this.#cHs!);
    if (this.certRequested) this.#sendCertificate(true);
    const fin = hmac(hash, expandLabel(hash, this.#cHs!, "finished", new Uint8Array(0), n), this.#transcript());
    this.finished = fin;
    this.#send(20, fin);
    this.#resMaster = expandLabel(hash, master, "res master", this.#transcript(), n);
    this.#w = this.#protect13(this.#cAp);
    this.#state = "open";
    this.#ev.handshake();
  }
  /** The client's Certificate (and CertificateVerify), or an empty Certificate when it has none that suits. */
  #sendCertificate(tls13: boolean): void {
    const cc = this.#o.clientCert;
    const scheme = cc ? chooseScheme(cc.key, this.#crSchemes, tls13) : null;
    const chain = scheme ? cc!.chain : [];
    const list = cat(...chain.map((c) => (tls13 ? cat(vec24(c), u16(0)) : vec24(c))));
    this.#send(11, tls13 ? cat(vec8(this.#crContext), vec24(list)) : vec24(list));
    if (!scheme) return;
    this.certSent = true;
    const s = schemeById(scheme)!;
    const data = tls13 ? cat(new Uint8Array(64).fill(0x20), ascii("TLS 1.3, client CertificateVerify"), u8(0), this.#transcript()) : this.#transcriptBytes();
    const opts = s.kind === "ecdsa" || s.kind === "ed25519" ? cc!.key : { key: cc!.key, padding: s.kind === "rsa-pkcs1" ? 1 : 6, saltLength: -1 };
    const sig = signDigest(s.hash, data, opts);
    this.#send(15, cat(u16(scheme), vec16(sig)));
  }
  #postHandshake(type: number, r: Reader): void {
    if (this.version === 0x0303) {
      if (type === 0) { r.end(); this.#record(21, Uint8Array.of(1, ALERT.noRenegotiation)); return; }
      fail("unexpected message", ALERT.unexpectedMessage);
    }
    if (type === 4) {
      // NewSessionTicket: a session to resume by its PSK (early data, which we never send, is not looked at).
      const lifetime = r.u16() * 65536 + r.u16(), ageAdd = r.u16() * 65536 + r.u16(), nonce = r.vec8(), ticket = r.vec16().slice();
      readExtensions(r);
      r.end();
      if (!lifetime || !ticket.length || !this.#resMaster) return;
      const hash = this.suite!.hash;
      this.#ev.session?.({
        version: 0x0304, suite: this.suite!.id, created: Date.now(), lifetime: Math.min(lifetime, 604800), secret: expandLabel(hash, this.#resMaster, "resumption", nonce, hashLen(hash)),
        ems: false, ageAdd, ticket, sid: new Uint8Array(0), servername: this.#o.servername ?? "", alpn: this.alpn ?? "", peer: this.peerChain,
      });
      return;
    }
    if (type === 24) {
      const req = r.u8();
      r.end();
      if (req > 1) fail("bad key update", ALERT.illegalParameter);
      this.#keyChangeHere();
      this.#sAp = expandLabel(this.suite!.hash, this.#sAp!, "traffic upd", new Uint8Array(0), hashLen(this.suite!.hash));
      this.#r = this.#protect13(this.#sAp);
      if (req === 1) this.keyUpdateInside();
      return;
    }
    fail("unexpected message", ALERT.unexpectedMessage);
  }
  /** (A KeyUpdate in answer to the peer's, sent from inside receive.) */
  private keyUpdateInside(): void {
    this.#record(22, this.#msg(24, u8(0)));
    this.#cAp = expandLabel(this.suite!.hash, this.#cAp!, "traffic upd", new Uint8Array(0), hashLen(this.suite!.hash));
    this.#w = this.#protect13(this.#cAp);
  }

  // -- TLS 1.2 --
  #all12: Uint8Array[] = [];
  /** Every handshake message so far, whole (for TLS 1.2's CertificateVerify). */
  #transcriptBytes(): Uint8Array { return cat(...this.#all12); }
  #serverKeyExchange(r: Reader): void {
    if (r.u8() !== 3) fail("wrong curve", ALERT.illegalParameter);
    const group = r.u16();
    const point = r.vec8().slice();
    const scheme = r.u16(), sig = r.vec16();
    r.end();
    const groups = this.#o.groups ?? [0x001d, 0x0017, 0x0018];
    if (!groups.includes(group)) fail("wrong curve", ALERT.illegalParameter);
    // The bytes signed: both randoms and the parameters as sent.
    const params = cat(u8(3), u16(group), vec8(point));
    this.#verifyBy(scheme, cat(this.#random, this.#serverRandom, params), sig, false);
    this.#ske = { group, point };
    this.group = group;
  }
  #flight12(): void {
    const s = this.suite!, hash = s.hash;
    if (this.certRequested) this.#sendCertificate12();
    const { group, point } = this.#ske!;
    const mine = this.#share(group);
    const pms = this.#agree(group, point);
    this.#send(16, vec8(mine.pub));
    const sessionHash = this.#transcript();
    this.#master = this.#ems
      ? prf(hash, pms, "extended master secret", sessionHash, 48)
      : prf(hash, pms, "master secret", cat(this.#random, this.#serverRandom), 48);
    this.#ev.keylog?.(`CLIENT_RANDOM ${hex(this.#random)} ${hex(this.#master)}\n`);
    if (this.certRequested && this.certSent) this.#certVerify12();
    this.#makeKeys12();
    this.#record(20, u8(1));
    this.#w = this.#keys12!.c;
    const fin = prf(hash, this.#master, "client finished", this.#transcript(), 12);
    this.finished = fin;
    this.#send(20, fin);
    this.#state = "ccs12";
  }
  #sendCertificate12(): void {
    const cc = this.#o.clientCert;
    const scheme = cc ? chooseScheme(cc.key, this.#crSchemes, false) : null;
    const chain = scheme ? cc!.chain : [];
    this.#send(11, vec24(cat(...chain.map(vec24))));
    if (scheme) this.certSent = true;
  }
  #certVerify12(): void {
    const cc = this.#o.clientCert!;
    const scheme = chooseScheme(cc.key, this.#crSchemes, false)!;
    const s = schemeById(scheme)!;
    const opts = s.kind === "ecdsa" || s.kind === "ed25519" ? cc.key : { key: cc.key, padding: s.kind === "rsa-pkcs1" ? 1 : 6, saltLength: -1 };
    const sig = signDigest(s.hash, this.#transcriptBytes(), opts);
    this.#send(15, cat(u16(scheme), vec16(sig)));
  }
  #makeKeys12(): void {
    const s = this.suite!, kl = keyLen(s.aead), il = s.aead === "chacha" ? 12 : 4;
    const kb = prf(s.hash, this.#master!, "key expansion", cat(this.#serverRandom, this.#random), 2 * kl + 2 * il);
    const ck = kb.subarray(0, kl), sk = kb.subarray(kl, 2 * kl), civ = kb.subarray(2 * kl, 2 * kl + il), siv = kb.subarray(2 * kl + il);
    this.#keys12 = { c: new Protection(s.aead, ck, civ.slice(), false), s: new Protection(s.aead, sk, siv.slice(), false) };
  }
  #newTicket12(r: Reader): void {
    const lifetime = r.u16() * 65536 + r.u16(), ticket = r.vec16().slice();
    r.end();
    if (ticket.length) this.#got12 = { lifetime, ticket };
  }
  #finished12(body: Uint8Array, raw: Uint8Array): void {
    const hash = this.suite!.hash;
    const want = prf(hash, this.#master!, "server finished", this.#transcript(), 12);
    if (!equal(want, body)) fail("digest check failed", ALERT.decryptError);
    this.peerFinished = body.slice();
    if (this.resumed) {
      // Abbreviated: our ChangeCipherSpec and Finished come after the server's.
      this.#add(raw);
      this.#record(20, u8(1));
      this.#w = this.#keys12!.c;
      const fin = prf(hash, this.#master!, "client finished", this.#transcript(), 12);
      this.finished = fin;
      this.#send(20, fin);
    }
    this.#state = "open";
    // The session, by a ticket (new, or the one resumed) or the server's session id.
    const old = this.resumed ? this.#offer12! : null;
    const ticket = this.#got12?.ticket ?? old?.ticket ?? new Uint8Array(0), sid = old ? old.sid : this.#serverSid;
    if (ticket.length || sid.length) {
      this.#ev.session?.({
        version: 0x0303, suite: this.suite!.id, created: this.#got12 || !old ? Date.now() : old.created, lifetime: this.#got12 ? this.#got12.lifetime || 300 : old ? old.lifetime : 300,
        secret: this.#master!, ems: this.#ems, ageAdd: 0, ticket, sid, servername: this.#o.servername ?? "", alpn: "", peer: this.peerChain,
      });
    }
    this.#ev.handshake();
  }
}

/** The schemes of a list of them. */
function schemeList(b: Uint8Array): number[] {
  const l = new Reader(b);
  const out: number[] = [];
  while (l.left) out.push(l.u16());
  return out;
}
/** The first of the peer's schemes our key can sign with. */
function chooseScheme(key: KeyObject, offered: number[], tls13: boolean): number | null {
  const d = dataOf(key);
  for (const id of offered) {
    const s = schemeById(id);
    if (!s) continue;
    if (s.kind === "ecdsa" && d.kind === "ec" && (!tls13 || d.curve.name === s.curve)) return id;
    if (s.kind === "ed25519" && d.kind === "ed25519") return id;
    if (s.kind === "rsa-pss" && d.kind === "rsa") return id;
    if (s.kind === "rsa-pss-pss" && d.kind === "rsa-pss") return id;
    if (s.kind === "rsa-pkcs1" && d.kind === "rsa" && !tls13) return id;
  }
  return null;
}

/** A group's id from a name Node accepts in ecdhCurve ("X25519", "P-256", "prime256v1", "secp384r1"...). */
export function groupId(name: string): number | undefined { return GROUP_IDS[name.trim().toLowerCase()]; }
export const versionName = (v: number) => (v === 0x0304 ? "TLSv1.3" : v === 0x0303 ? "TLSv1.2" : "unknown");

/** (For the server, tls/server.ts: the pieces of the protocol both ends share.) */
export const shared = {
  HRR_RANDOM, DOWNGRADE12, SCHEMES, schemeById, schemeList, chooseScheme, peerAlert, fail, cat, u8, u16, u24, vec8, vec16, vec24, ascii, equal, hex,
  readExtensions, hmac, hashLen, hkdfExtract, hkdfExpand, expandLabel, digest, prf, seqBytes, keyLen, Reader, Protection,
};
