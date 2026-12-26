// node:tls: a TLS client of our own (tls/engine.ts: TLS 1.3 and 1.2, ECDHE and AEAD only) over the
// runtime's net.Socket (the Net module's TCP, through the relay helper, or a Unix socket) or any duplex stream a
// program gives it, with the server's chain checked against the system's roots (tls/x509.ts) and its name against
// the host's, as Node does. And a server of our own (tls/server.ts) for programs here to connect to: tls.Server and
// createServer, and the TLS half of https.createServer and http2.createSecureServer. Nothing outside OSSys connects in.
import { argType, nodeError } from "../errors.ts";
import { loop } from "../loop.ts";
import { sys } from "../sys.ts";
import { FsOpenFlags } from "../../../abi/src/process.ts";
import { Buffer } from "./buffer.ts";
import { createPrivateKey, type KeyObject } from "./crypto/keys.ts";
import * as A from "./crypto/asn1.ts";
import { legacyObject, X509Certificate } from "./crypto/x509.ts";
import { isIP } from "./netcore.ts";
import { EventEmitter } from "./events.ts";
import { connect as netConnect, Server as NetServer, Socket } from "./net.ts";
import { processObject } from "./process.ts";
import type { Duplex } from "./stream.ts";
import { GROUPS, groupId, schemeText, SUITES, TlsClient, TlsError, versionName, type Suite } from "./tls/engine.ts";
import { TlsServer, type Identity, type ServerOptions } from "./tls/server.ts";
import { decodeSession, encodeSession, TicketKeys } from "./tls/session.ts";
import { hostMatches, ipOf, parseCert, TrustStore, verifyChain, type Cert, type VerifyResult } from "./tls/x509.ts";

type Cb = (err?: Error | null) => void;

// ---- the roots ----
function readText(path: string): string | null {
  const s = sys();
  const f = s.root.openAt(path.startsWith("/") ? s.walk(path) : path, FsOpenFlags.read, 0);
  if (!f.ok) return null;
  const parts: Uint8Array[] = [];
  for (;;) { const r = f.value.read(1 << 20); if (!r.ok || !r.value.length) break; parts.push(r.value); }
  f.value.drop();
  return new TextDecoder().decode(Buffer.concat(parts));
}
const PEM_CERT = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;
let bundled: string[] | null = null;
/** The system's root certificates (/etc/ssl/certs/ca-certificates.crt), as Node's own list. */
function rootCertificates(): string[] {
  bundled ??= Object.freeze((readText("etc/ssl/certs/ca-certificates.crt") ?? "").match(PEM_CERT) ?? []) as string[];
  return bundled;
}
let extra: string[] | null = null;
function extraCertificates(): string[] {
  if (extra) return extra;
  const file = processObject().env.NODE_EXTRA_CA_CERTS;
  let list: string[] = [];
  if (file) {
    const text = readText(file);
    if (text === null) processObject().emitWarning(`Ignoring extra certs from \`${file}\`, load failed: error:80000002:system library::No such file or directory`);
    else list = text.match(PEM_CERT) ?? [];
  }
  extra = Object.freeze(list) as string[];
  return extra;
}
let defaultList: string[] | null = null;
let defaultStore: TrustStore | null = null;
function defaultCertificates(): string[] { return defaultList ?? [...rootCertificates(), ...extraCertificates()]; }
function defaultTrust(): TrustStore {
  if (defaultStore) return defaultStore;
  defaultStore = new TrustStore();
  defaultStore.addText(defaultCertificates().join("\n"));
  return defaultStore;
}

// ---- secure contexts ----
type Material = string | Uint8Array | (string | Uint8Array | { pem?: string | Uint8Array; buf?: string | Uint8Array; passphrase?: string })[];
export interface SecureOptions {
  ca?: Material; cert?: Material; key?: Material; passphrase?: string; pfx?: unknown; ciphers?: string; ecdhCurve?: string;
  minVersion?: string; maxVersion?: string; secureProtocol?: string; sigalgs?: string; [k: string]: unknown;
}
const textOf = (m: unknown): string => (typeof m === "string" ? m : ArrayBuffer.isView(m) ? new TextDecoder("latin1").decode(m as Uint8Array) : "");
const VERSIONS: Record<string, number> = { "TLSv1.3": 0x0304, "TLSv1.2": 0x0303, "TLSv1.1": 0x0302, TLSv1: 0x0301 };

export class SecureContext {
  readonly context: Record<string, unknown>;
  /** What a client made with this context does: its roots, certificate, suites, versions and groups. */
  readonly _store: TrustStore | null;
  readonly _client: { chain: Uint8Array[]; key: KeyObject } | undefined;
  readonly _suites: Suite[];
  readonly _min: number;
  readonly _max: number;
  readonly _groups: number[] | undefined;
  constructor(options: SecureOptions = {}) {
    this.context = { ...options };
    if (options.pfx !== undefined) throw nodeError("ERR_OSSYS_NOT_SUPPORTED", "PKCS #12 (pfx) is not available in OSSys's Node: give cert and key in PEM");
    // Roots: those given (instead of the default ones), or the default (as for Node, null is the default: npm's agent gives it).
    if (options.ca !== undefined && options.ca !== null) {
      const store = new TrustStore();
      for (const c of [options.ca].flat()) store.addText(textOf(c));
      this._store = store;
    } else this._store = null;
    // The client's own certificate and key.
    if ((options.cert !== undefined && options.cert !== null) || (options.key !== undefined && options.key !== null)) {
      const chain: Uint8Array[] = [];
      for (const c of [options.cert ?? []].flat()) for (const m of textOf(c).match(PEM_CERT) ?? []) chain.push(A.pemDecode(m)!.der);
      const keys = [options.key ?? []].flat();
      const first = keys[0] as unknown;
      if (chain.length && first !== undefined) {
        const k = first !== null && typeof first === "object" && !ArrayBuffer.isView(first) && "pem" in first
          ? createPrivateKey({ key: (first as { pem: string }).pem, passphrase: (first as { passphrase?: string }).passphrase ?? options.passphrase })
          : createPrivateKey({ key: first as string, passphrase: options.passphrase });
        this._client = { chain, key: k };
      }
    }
    // Versions.
    let min = VERSIONS[options.minVersion ?? String(api.DEFAULT_MIN_VERSION)], max = VERSIONS[options.maxVersion ?? String(api.DEFAULT_MAX_VERSION)];
    if (options.minVersion !== undefined && min === undefined) throw nodeError("ERR_TLS_INVALID_PROTOCOL_VERSION", `${options.minVersion} is not a valid minimum TLS protocol version`, TypeError);
    if (options.maxVersion !== undefined && max === undefined) throw nodeError("ERR_TLS_INVALID_PROTOCOL_VERSION", `${options.maxVersion} is not a valid maximum TLS protocol version`, TypeError);
    if (options.secureProtocol) {
      const sp = options.secureProtocol;
      if (/^TLSv1_3/.test(sp)) min = max = 0x0304;
      else if (/^TLSv1_2/.test(sp)) min = max = 0x0303;
      else if (/^(TLS|SSLv23)_/.test(sp)) { /* any */ }
      else throw nodeError("ERR_TLS_INVALID_PROTOCOL_METHOD", `Unknown method: ${sp}`, TypeError);
    }
    min = Math.max(min ?? 0x0303, 0x0303);
    max ??= 0x0304;
    // Suites (an OpenSSL cipher string, TLS 1.3's names among them, as Node takes it).
    let suites = SUITES;
    if (options.ciphers !== undefined) {
      suites = pickSuites(String(options.ciphers));
      if (!suites.some((s) => s.tls13)) max = Math.min(max, 0x0303);
      if (!suites.some((s) => !s.tls13)) min = Math.max(min, 0x0304);
      if (!suites.length) throw Object.assign(new Error("No cipher match"), { code: "ERR_SSL_NO_CIPHER_MATCH", library: "SSL routines", reason: "no cipher match" });
    }
    if (max < min) throw Object.assign(new Error("no protocols available"), { code: "ERR_SSL_NO_PROTOCOLS_AVAILABLE" });
    this._suites = suites;
    this._min = min;
    this._max = max;
    if (options.ecdhCurve !== undefined && options.ecdhCurve !== "auto") {
      const ids = String(options.ecdhCurve).split(":").map(groupId).filter((x): x is number => x !== undefined);
      if (!ids.length) throw nodeError("ERR_CRYPTO_INVALID_CURVE", "Failed to set ECDH curve", TypeError);
      this._groups = ids;
    } else this._groups = undefined;
  }
}
/** The suites an OpenSSL cipher string names: TLS 1.3's by their names, TLS 1.2's by name or by family words. */
function pickSuites(spec: string): Suite[] {
  const tls12 = SUITES.filter((s) => !s.tls13);
  const matches = (word: string): Suite[] => {
    const w = word.toUpperCase();
    const exact = SUITES.filter((s) => s.name === w || s.standard === w);
    if (exact.length) return exact;
    if (w.startsWith("TLS_")) return [];
    if (["DEFAULT", "HIGH", "ALL", "ECDHE", "EECDH", "AEAD", "TLSV1.2", "SECURE"].includes(w)) return tls12;
    return tls12.filter((s) => w.split("+").every((p) => (p === "AESGCM" || p === "AES" ? s.aead !== "chacha" : s.name.includes(p))));
  };
  let chosen: Suite[] = [];
  for (const raw of spec.split(/[:, ]+/).filter(Boolean)) {
    if (raw.startsWith("@")) continue;
    const found = matches(raw.replace(/^[!+-]/, ""));
    if (raw.startsWith("!") || raw.startsWith("-")) chosen = chosen.filter((s) => !found.includes(s));
    else for (const s of found) if (!chosen.includes(s)) chosen.push(s);
  }
  return chosen;
}
export function createSecureContext(options?: SecureOptions): SecureContext { return new SecureContext(options); }

// ---- the identity of the server ----
interface PeerCert { subject?: { CN?: string | string[] }; subjectaltname?: string }
/** Node's check of a certificate's names (subjectaltname's DNS and IP entries, else the subject's CN) against `host`. */
export function checkServerIdentity(hostname: string, cert: PeerCert): Error | undefined {
  const host = String(hostname);
  const alt = (cert.subjectaltname ?? "").split(/, (?=(?:[^"]*"[^"]*")*[^"]*$)/).filter(Boolean).map((a) => a.replace(/^([A-Za-z ]+):"(.*)"$/, (_m, k: string, v: string) => `${k}:${JSON.parse(`"${v}"`) as string}`));
  const dns = alt.filter((a) => a.startsWith("DNS:")).map((a) => a.slice(4));
  const ips = alt.filter((a) => a.startsWith("IP Address:")).map((a) => a.slice(11));
  let ok: boolean;
  let reason: string;
  const ip = ipOf(host.replace(/^\[|\]$/g, ""));
  if (isIP(host.replace(/^\[|\]$/g, ""))) {
    ok = ips.some((x) => { const b = ipOf(x); return !!b && !!ip && b.length === ip.length && b.every((v, i) => v === ip[i]); });
    reason = `IP: ${host} is not in the cert's list: ${ips.join(", ")}`;
  } else if (dns.length || alt.some((a) => a.startsWith("URI:"))) {
    ok = dns.some((p) => hostMatches(host, p));
    reason = `Host: ${host}. is not in the cert's altnames: ${alt.join(", ")}`;
  } else {
    const cn = cert.subject?.CN;
    const cns = Array.isArray(cn) ? cn : cn ? [cn] : [];
    ok = cns.some((c) => hostMatches(host, c));
    reason = cns.length ? `Host: ${host}. is not cert's CN: ${cns.join(", ")}` : "Cert does not contain a DNS name";
  }
  if (ok) return undefined;
  const e = nodeError("ERR_TLS_CERT_ALTNAME_INVALID", `Hostname/IP does not match certificate's altnames: ${reason}`);
  return Object.assign(e, { reason, host, cert });
}

// ---- TLSSocket ----
export interface TlsConnectOptions extends SecureOptions {
  host?: string; port?: number | string; path?: string; socket?: Duplex; servername?: string; ALPNProtocols?: unknown; rejectUnauthorized?: boolean;
  checkServerIdentity?: (host: string, cert: object) => Error | undefined; secureContext?: SecureContext; timeout?: number; session?: unknown;
  allowHalfOpen?: boolean; signal?: AbortSignal; family?: number; localAddress?: string; lookup?: unknown; isServer?: boolean;
  /** (A server's socket.) */
  server?: EventEmitter; requestCert?: boolean; SNICallback?: (servername: string, cb: (err: Error | null, ctx?: SecureContext) => void) => void;
  ALPNCallback?: (o: { servername: string | undefined; protocols: string[] }) => string | undefined;
  /** (A server's socket: its server's ticket keys, sessionTimeout and session store.) */
  _tickets?: () => TicketKeys | null; _lifetime?: number; _sessions?: ServerOptions["sessions"];
}
type Raw = Duplex & Partial<Pick<Socket, "setTimeout" | "setNoDelay" | "setKeepAlive" | "ref" | "unref" | "remoteAddress" | "remotePort" | "remoteFamily" | "localAddress" | "localPort" | "localFamily" | "connecting" | "bytesWritten">>;

function alpnList(v: unknown): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (Array.isArray(v)) return v.map((x) => (typeof x === "string" ? x : new TextDecoder().decode(x as Uint8Array)));
  if (ArrayBuffer.isView(v)) {
    const b = v as Uint8Array, out: string[] = [];
    for (let i = 0; i < b.length;) { const n = b[i]!; out.push(new TextDecoder().decode(b.subarray(i + 1, i + 1 + n))); i += 1 + n; }
    return out;
  }
  throw argType("options.ALPNProtocols", "an instance of Array, Buffer, TypedArray, or DataView", v);
}
function rejectByDefault(): boolean {
  const v = processObject().env.NODE_TLS_REJECT_UNAUTHORIZED;
  if (v === "0") {
    if (!warned) { warned = true; processObject().emitWarning("Setting the NODE_TLS_REJECT_UNAUTHORIZED environment variable to '0' makes TLS connections and HTTPS requests insecure by disabling certificate verification."); }
    return false;
  }
  return true;
}
let warned = false;

export class TLSSocket extends Socket {
  readonly encrypted = true;
  authorized = false;
  authorizationError: string | null = null;
  alpnProtocol: string | false | null = null;
  servername: string | false = false;
  _secureEstablished = false;
  #raw: Raw | null = null;
  #engine: TlsClient | TlsServer | null = null;
  readonly #server: boolean;
  #ctx: SecureContext;
  #o: TlsConnectOptions;
  #hostname = "localhost";
  #fromConnect = false;
  #ownRaw = false;
  #started = false;
  #queued: { chunk: Uint8Array; cb: Cb }[] = [];
  #finalCb: Cb | null = null;
  #sendCb: Cb | null = null;
  #rawPaused = false;
  #verified: VerifyResult | null = null;
  #ended = false;
  /** (A client's) the latest session the server gave, as a program keeps it. */
  #session: Buffer | undefined;

  constructor(socket?: Duplex | null, options: TlsConnectOptions = {}) {
    super({ allowHalfOpen: options.allowHalfOpen ?? false });
    this.#server = !!options.isServer;
    if (this.#server && options.ALPNCallback && options.ALPNProtocols) throw nodeError("ERR_TLS_ALPN_CALLBACK_WITH_PROTOCOLS", "The ALPNCallback and ALPNProtocols TLS options are mutually exclusive", TypeError);
    this.#o = options;
    this.#ctx = options.secureContext instanceof SecureContext ? options.secureContext : new SecureContext(options);
    this.connecting = true;
    if (socket) this.#attach(socket as Raw);
  }

  /** Wraps the transport, and starts the handshake once it is connected. */
  #attach(raw: Raw): void {
    this.#raw = raw;
    raw.on("data", (d: Uint8Array) => { if (!this.destroyed) this.#engine?.receive(d); });
    raw.on("end", () => this.#rawEnd());
    raw.on("error", (e: Error) => this.destroy(e));
    raw.on("close", () => { if (!this.destroyed) { if (!this.#ended && this._secureEstablished) { this.#ended = true; this.push(null); } this.destroy(); } });
    raw.on("timeout", () => this.emit("timeout"));
    if (raw.connecting) raw.once("connect", () => { this.#copyAddresses(); if (this.#ownRaw) this.emit("connect"); this._start(); });
    // (A server's engine is there before the client's first bytes can be.)
    else if (this.#server) { this.#copyAddresses(); this._start(); }
    else { this.#copyAddresses(); loop.nextTick(() => this._start(), []); }
  }
  #copyAddresses(): void {
    const r = this.#raw;
    if (!r) return;
    for (const k of ["remoteAddress", "remotePort", "remoteFamily", "localAddress", "localPort", "localFamily"] as const) (this as Record<string, unknown>)[k] = r[k];
  }
  /** (tls.connect's) Begins the handshake. */
  _start(): void {
    if (this.#started || this.destroyed || !this.#raw) return;
    this.#started = true;
    const o = this.#o, ctx = this.#ctx;
    if (this.#server) { this.#startServer(); return; }
    const host = o.host ?? (this.#raw as { _host?: string })._host ?? "localhost";
    this.#hostname = o.servername || host || "localhost";
    const sni = o.servername === "" ? undefined : o.servername ?? (isIP(host) ? undefined : host);
    if (sni) this.servername = sni;
    this.#engine = new TlsClient({
      servername: sni && !isIP(sni) ? sni : undefined,
      alpn: alpnList(o.ALPNProtocols),
      minVersion: ctx._min, maxVersion: ctx._max, suites: ctx._suites, groups: ctx._groups, clientCert: ctx._client,
      session: ArrayBuffer.isView(o.session) ? decodeSession(o.session as Uint8Array) : null,
    }, {
      send: (b) => { const cb = this.#sendCb; this.#sendCb = null; if (this.#raw && !this.#raw.destroyed) this.#raw.write(b, cb ?? undefined); else cb?.(); },
      data: (b) => {
        this.bytesRead += b.length;
        if (!this.push(Buffer.from(b.buffer as ArrayBuffer, b.byteOffset, b.length)) && !this.#rawPaused) { this.#rawPaused = true; this.#raw?.pause(); }
      },
      handshake: () => this.#secure(),
      close: () => { if (!this.#ended) { this.#ended = true; this.push(null); if (!this.allowHalfOpen && !this.writableEnded) this.end(); } },
      error: (e: TlsError) => this.destroy(e),
      keylog: (line) => { if (this.listenerCount("keylog")) this.emit("keylog", Buffer.from(line)); },
      session: (s) => { this.#session = Buffer.from(encodeSession(s)); this.emit("session", this.#session); },
    });
    this.#engine.start();
  }
  #startServer(): void {
    const o = this.#o, ctx = this.#ctx;
    const own = (c: SecureContext | undefined): Identity | null => c?._client ?? null;
    const alpn = alpnList(o.ALPNProtocols);
    this.#engine = new TlsServer({
      minVersion: ctx._min, maxVersion: ctx._max, suites: ctx._suites, groups: ctx._groups, requestCert: !!o.requestCert,
      tickets: o._tickets, lifetime: o._lifetime, sessions: o._sessions,
      identity: (name, done) => {
        if (name) this.servername = name;
        if (!name || !o.SNICallback) { done(own(ctx)); return; }
        o.SNICallback(name, (err, chosen) => {
          const c = chosen === undefined || chosen === null ? ctx : chosen instanceof SecureContext ? chosen : new SecureContext(chosen as SecureOptions);
          done(own(c) ?? own(ctx), err ?? undefined);
        });
      },
      alpn: o.ALPNCallback
        ? (protocols, servername) => o.ALPNCallback!({ servername: servername ?? undefined, protocols })
        : alpn ? (protocols) => alpn.find((p) => protocols.includes(p)) : undefined,
    }, {
      send: (b) => { const cb = this.#sendCb; this.#sendCb = null; if (this.#raw && !this.#raw.destroyed) this.#raw.write(b, cb ?? undefined); else cb?.(); },
      data: (b) => {
        this.bytesRead += b.length;
        if (!this.push(Buffer.from(b.buffer as ArrayBuffer, b.byteOffset, b.length)) && !this.#rawPaused) { this.#rawPaused = true; this.#raw?.pause(); }
      },
      handshake: () => this.#secure(),
      close: () => { if (!this.#ended) { this.#ended = true; this.push(null); if (!this.allowHalfOpen && !this.writableEnded) this.end(); } },
      error: (e: TlsError) => this.destroy(e),
      keylog: (line) => { if (this.listenerCount("keylog")) this.emit("keylog", Buffer.from(line)); },
    });
  }
  /** A server's end of the handshake: the client's certificate checked if it was asked for, then 'secure'. */
  #secureServer(): void {
    const e = this.#engine!, o = this.#o;
    if (o.requestCert) {
      if (e.peerCerts.length) {
        this.#verified = verifyChain(e.peerCerts, this.#ctx._store ?? defaultTrust());
        if (this.#verified.error) this.authorizationError = this.#verified.error.code;
      } else this.authorizationError = "UNABLE_TO_GET_ISSUER_CERT";
      this.authorized = this.authorizationError === null;
      if (!this.authorized && o.rejectUnauthorized !== false) {
        const err = e.peerCerts.length ? Object.assign(new Error(this.#verified!.error!.message), { code: this.authorizationError }) : new TlsError("peer did not return a certificate");
        this.destroy(err);
        return;
      }
    }
    this.emit("secure");
    if (this.destroyed) return;
    const queued = this.#queued.splice(0);
    for (const q of queued) this.#send(q.chunk, q.cb);
    if (this.#finalCb) { const cb = this.#finalCb; this.#finalCb = null; this._final(cb); }
  }
  #secure(): void {
    const e = this.#engine!, o = this.#o;
    this.connecting = false;
    this._secureEstablished = true;
    this.alpnProtocol = e.alpn ?? false;
    if (this.#server) { this.#secureServer(); return; }
    // The server's chain, then its name, as Node checks them.
    this.#verified = verifyChain(e.peerCerts, this.#ctx._store ?? defaultTrust());
    let err: Error | undefined;
    if (this.#verified.error) err = Object.assign(new Error(this.#verified.error.message), { code: this.#verified.error.code });
    else err = (o.checkServerIdentity ?? checkServerIdentity)(this.#hostname, this.getPeerCertificate(true) as PeerCert) ?? undefined;
    this.authorized = !err;
    if (err) {
      this.authorizationError = (err as { code?: string }).code ?? err.message;
      if (o.rejectUnauthorized ?? rejectByDefault()) { this.destroy(err); return; }
    }
    this.emit(this.#fromConnect ? "secureConnect" : "secure");
    if (this.destroyed) return;
    const queued = this.#queued.splice(0);
    for (const q of queued) this.#send(q.chunk, q.cb);
    if (this.#finalCb) { const cb = this.#finalCb; this.#finalCb = null; this._final(cb); }
  }
  #rawEnd(): void {
    if (!this._secureEstablished) {
      const err = this.#server ? Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })
        : Object.assign(new Error("Client network socket disconnected before secure TLS connection was established"), { code: "ECONNRESET", host: this.#o.host, port: this.#o.port });
      this.destroy(err);
      return;
    }
    if (!this.#ended) { this.#ended = true; this.push(null); }
    if (!this.allowHalfOpen && !this.writableEnded) this.end();
  }
  #send(chunk: Uint8Array, cb: Cb): void {
    if (!chunk.length) { cb(); return; }
    this.#sendCb = cb;
    this.#engine!.write(chunk);
    const left = this.#sendCb as Cb | null;
    if (left) { this.#sendCb = null; left(); }
  }
  override _read(): void {
    if (this.#rawPaused) { this.#rawPaused = false; this.#raw?.resume(); }
  }
  override _write(chunk: unknown, enc: string, cb: Cb): void {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, enc as never) : (chunk as Uint8Array);
    if (this._secureEstablished && this.#engine?.open) this.#send(bytes, cb);
    else if (this._secureEstablished) cb(nodeError("ERR_STREAM_DESTROYED", "Cannot call write after a stream was destroyed"));
    else this.#queued.push({ chunk: bytes, cb });
  }
  override _final(cb: Cb): void {
    if (!this._secureEstablished) { this.#finalCb = cb; return; }
    this.#engine?.close();
    const r = this.#raw;
    if (r && !r.writableEnded) r.end();
    cb();
  }
  override _destroy(err: Error | null, cb: Cb): void {
    this.connecting = false;
    this.#engine?.stop();
    const r = this.#raw;
    if (r && !r.destroyed) r.destroy();
    for (const q of this.#queued.splice(0)) q.cb(err ?? nodeError("ERR_STREAM_DESTROYED", "Cannot call write after a stream was destroyed"));
    cb(err);
    loop.nextTick(() => this.emit("close", !!err), []);
  }

  // -- what Node's TLSSocket tells --
  override get pending(): boolean { return !this._secureEstablished; }
  override get readyState(): string { return this.connecting ? "opening" : this.destroyed ? "closed" : this.readable && this.writable ? "open" : this.readable ? "readOnly" : this.writable ? "writeOnly" : "closed"; }
  override get bytesWritten(): number { return this.#raw?.bytesWritten ?? 0; }
  override get _handle(): object | null { return this.#raw && !this.destroyed ? { fd: -1 } : null; }
  override setTimeout(ms: number, cb?: () => void): this {
    if (cb) { if (ms === 0) this.removeListener("timeout", cb); else this.once("timeout", cb); }
    this.timeout = ms;
    this.#raw?.setTimeout?.(ms);
    return this;
  }
  override setNoDelay(on = true): this { this.#raw?.setNoDelay?.(on); return this; }
  override setKeepAlive(on = false, delay?: number): this { this.#raw?.setKeepAlive?.(on, delay); return this; }
  override ref(): this { this.#raw?.ref?.(); return this; }
  override unref(): this { this.#raw?.unref?.(); return this; }
  getPeerCertificate(detailed = false): Record<string, unknown> | null {
    if (this.destroyed && !this.#engine) return null;
    const certs = this.#engine?.peerCerts ?? [];
    if (!certs.length) return {};
    const chain: Cert[] = this.#verified?.chain.length ? this.#verified.chain : certs;
    const objs = chain.map(legacyObject);
    if (detailed) {
      for (let i = 0; i < objs.length; i++) {
        const next = objs[i + 1];
        if (next) objs[i]!.issuerCertificate = next;
        else if (chain[i]!.issuer.key === chain[i]!.subject.key) objs[i]!.issuerCertificate = objs[i];
      }
    }
    return objs[0]!;
  }
  getPeerX509Certificate(): X509Certificate | undefined { const c = this.#engine?.peerCerts[0]; return c ? X509Certificate._of(c) : undefined; }
  #ownLeaf(): Uint8Array | undefined { const e = this.#engine; return e instanceof TlsServer ? e.identity?.chain[0] : this.#ctx._client?.chain[0]; }
  getCertificate(): Record<string, unknown> | null {
    const c = this.#ownLeaf();
    return c && this.#engine?.certSent ? legacyObject(parseCert(c)) : null;
  }
  getX509Certificate(): X509Certificate | undefined { const c = this.#ownLeaf(); return c ? X509Certificate._of(parseCert(c)) : undefined; }
  getProtocol(): string | null { return this.#engine?.version ? versionName(this.#engine.version) : null; }
  getCipher(): { name: string; standardName: string; version: string } | null {
    const s = this.#engine?.suite;
    return s ? { name: s.name, standardName: s.standard, version: s.tls13 ? "TLSv1.3" : "TLSv1.2" } : null;
  }
  getEphemeralKeyInfo(): Record<string, unknown> {
    const g = GROUPS[this.#engine?.group ?? 0];
    return g ? { type: "ECDH", name: g.name, size: g.size } : {};
  }
  getSharedSigalgs(): string[] { const e = this.#engine; const p = e instanceof TlsServer ? e.ownScheme : e?.peerScheme; return p ? [schemeText(p)] : []; }
  getFinished(): Buffer | undefined { const f = this.#engine?.finished; return f ? Buffer.from(f) : undefined; }
  getPeerFinished(): Buffer | undefined { const f = this.#engine?.peerFinished; return f ? Buffer.from(f) : undefined; }
  exportKeyingMaterial(length: number, label: string, context?: Uint8Array): Buffer {
    if (!this._secureEstablished || !this.#engine) throw nodeError("ERR_SOCKET_CLOSED", "Socket is closed");
    return Buffer.from(this.#engine.exportKeyingMaterial(length, label, context));
  }
  /** (A client's) the session to give a later tls.connect as `session`, once the server has given one. */
  getSession(): Buffer | undefined { return this.#session; }
  getTLSTicket(): Buffer | undefined { const s = decodeSession(this.#session); return s?.ticket.length ? Buffer.from(s.ticket) : undefined; }
  isSessionReused(): boolean { return this.#engine?.resumed ?? false; }
  setSession(session: string | Uint8Array): void {
    if (!this.#started) this.#o = { ...this.#o, session: typeof session === "string" ? Buffer.from(session, "latin1") : session };
  }
  setServername(name: string): void { if (typeof name !== "string") throw argType("name", "of type string", name); if (!this.#started) this.#o = { ...this.#o, servername: name }; }
  setMaxSendFragment(size: number): boolean {
    if (size < 512 || size > 16384) return false;
    if (this.#engine) this.#engine.maxFragment = size;
    return true;
  }
  renegotiate(_options: unknown, cb?: (err: Error | null) => void): boolean {
    const err = nodeError("ERR_TLS_RENEGOTIATION_DISABLED", "TLS session renegotiation disabled for this socket");
    if (cb) loop.nextTick(() => cb(err), []);
    return false;
  }
  disableRenegotiation(): void {}
  enableTrace(): void {}
  /** (tls.connect's) Gives the socket its transport: it emits 'secureConnect', and 'connect' too if connect made the transport. */
  _fromConnect(raw: Duplex, own: boolean): void {
    this.#fromConnect = true;
    this.#ownRaw = own;
    this.#attach(raw as Raw);
  }
}

// ---- connect ----
function normalize(args: unknown[]): [TlsConnectOptions, (() => void) | undefined] {
  const cb = args.find((a) => typeof a === "function") as (() => void) | undefined;
  const rest = args.filter((a) => typeof a !== "function");
  let o: TlsConnectOptions = {};
  if (typeof rest[0] === "object" && rest[0] !== null) o = { ...(rest[0] as TlsConnectOptions) };
  else {
    if (typeof rest[0] === "string" && !/^\d+$/.test(rest[0])) o.path = rest[0];
    else o.port = rest[0] as number;
    let i = 1;
    if (typeof rest[i] === "string") o.host = rest[i++] as string;
    if (typeof rest[i] === "object" && rest[i] !== null) o = { ...(rest[i] as TlsConnectOptions), ...o };
  }
  return [o, cb];
}
export function connect(...args: unknown[]): TLSSocket {
  const [o, cb] = normalize(args);
  if (!o.socket && !o.path) o.host ??= "localhost";
  const t = new TLSSocket(null, o);
  const raw = o.socket ?? netConnect({ host: o.host, port: o.port, path: o.path, family: o.family, localAddress: o.localAddress, lookup: o.lookup, signal: o.signal } as never);
  t._fromConnect(raw, !o.socket);
  if (o.timeout) t.setTimeout(o.timeout);
  if (cb) t.once("secureConnect", cb);
  return t;
}

// ---- servers ----
export interface TlsServerOptions extends SecureOptions {
  requestCert?: boolean; rejectUnauthorized?: boolean; ALPNProtocols?: unknown; ALPNCallback?: TlsConnectOptions["ALPNCallback"];
  SNICallback?: TlsConnectOptions["SNICallback"]; handshakeTimeout?: number; secureContext?: SecureContext; allowHalfOpen?: boolean; pauseOnConnect?: boolean;
  ticketKeys?: Uint8Array; sessionTimeout?: number;
}
function ticketKeysOf(keys: unknown, name: string): Uint8Array {
  if (!ArrayBuffer.isView(keys) || keys.byteLength !== 48) throw nodeError("ERR_INVALID_ARG_VALUE", `The property '${name}' must be exactly 48 bytes. Received ${keys === undefined ? "undefined" : ArrayBuffer.isView(keys) ? `${keys.byteLength} bytes` : typeof keys}`, TypeError);
  return new Uint8Array(keys.buffer, keys.byteOffset, 48);
}
/**
 * The TLS of a server (tls.Server, https.Server, http2's secure server): its context, the contexts added for names, and
 * the wrapping of each connection in a server's TLSSocket. Errors before the handshake ends are the server's
 * 'tlsClientError'; `onSecure` is given each socket once it is secure.
 */
export class ServerTls {
  ctx: SecureContext;
  readonly o: TlsServerOptions;
  readonly #names: [RegExp, SecureContext][] = [];
  /** The keys its tickets are sealed with: new at the server's start unless given, until setTicketKeys. */
  #tickets: TicketKeys;
  constructor(options: TlsServerOptions, alpnDefault?: string[]) {
    this.o = { ...options };
    this.#tickets = new TicketKeys(options.ticketKeys === undefined ? undefined : ticketKeysOf(options.ticketKeys, "options.ticketKeys"));
    if (options.sessionTimeout !== undefined && (!Number.isInteger(options.sessionTimeout) || options.sessionTimeout < 0)) {
      throw nodeError("ERR_OUT_OF_RANGE", `The value of "options.sessionTimeout" is out of range. It must be >= 0 && <= 2147483647. Received ${String(options.sessionTimeout)}`, RangeError);
    }
    if (alpnDefault && this.o.ALPNProtocols === undefined && !this.o.ALPNCallback) this.o.ALPNProtocols = alpnDefault;
    if (this.o.ALPNCallback && this.o.ALPNProtocols !== undefined) throw nodeError("ERR_TLS_ALPN_CALLBACK_WITH_PROTOCOLS", "The ALPNCallback and ALPNProtocols TLS options are mutually exclusive", TypeError);
    this.ctx = options.secureContext instanceof SecureContext ? options.secureContext : new SecureContext(options);
  }
  addContext(hostname: string, context: SecureOptions | SecureContext): void {
    if (typeof hostname !== "string") throw argType("hostname", "of type string", hostname);
    const re = new RegExp(`^${hostname.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^.]*")}$`, "i");
    this.#names.push([re, context instanceof SecureContext ? context : new SecureContext(context)]);
  }
  setSecureContext(options: SecureOptions): void { this.ctx = new SecureContext(options); }
  getTicketKeys(): Buffer { return Buffer.from(this.#tickets.bytes); }
  /** New keys: tickets sealed under the old ones no longer open (their connections make full handshakes). */
  setTicketKeys(keys: Uint8Array): void { this.#tickets = new TicketKeys(ticketKeysOf(keys, "keys")); }
  wrap(server: EventEmitter, raw: Socket, onSecure: (t: TLSSocket) => void): TLSSocket {
    const o = this.o;
    const sni = o.SNICallback ?? ((name: string, cb: (err: Error | null, ctx?: SecureContext) => void) => {
      // (The context added last for a name it matches wins, as Node's.)
      for (let i = this.#names.length - 1; i >= 0; i--) if (this.#names[i]![0].test(name)) { cb(null, this.#names[i]![1]); return; }
      cb(null, undefined);
    });
    // TLS 1.2 session ids, kept by the program when it listens for 'newSession' or 'resumeSession' (Node's external store).
    const keeps = server.listenerCount("newSession") > 0 || server.listenerCount("resumeSession") > 0;
    const sessions: ServerOptions["sessions"] = keeps ? {
      store: (id, data) => { server.emit("newSession", Buffer.from(id), Buffer.from(data), () => {}); },
      lookup: (id, done) => {
        if (!server.listenerCount("resumeSession")) { done(null); return; }
        server.emit("resumeSession", Buffer.from(id), (err: Error | null, data?: Uint8Array | null) => done(!err && ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null));
      },
    } : undefined;
    const t = new TLSSocket(raw, {
      isServer: true, server, secureContext: this.ctx, requestCert: !!o.requestCert, rejectUnauthorized: o.rejectUnauthorized ?? true,
      ALPNProtocols: o.ALPNProtocols, ALPNCallback: o.ALPNCallback, SNICallback: sni, allowHalfOpen: o.allowHalfOpen ?? false,
      _tickets: () => this.#tickets, _lifetime: o.sessionTimeout ?? 300, _sessions: sessions,
    });
    let secure = false;
    const timer = (o.handshakeTimeout ?? 120000) > 0 ? loop.timer(() => {
      if (secure || t.destroyed) return;
      t.destroy(nodeError("ERR_TLS_HANDSHAKE_TIMEOUT", "TLS handshake timeout"));
    }, o.handshakeTimeout ?? 120000, [], false).unref() : null;
    if (server.listenerCount("keylog")) t.on("keylog", (line: Uint8Array) => server.emit("keylog", line, t));
    t.on("error", (e: Error) => {
      if (secure) return;
      if (timer) loop.clearTimer(timer);
      if (server.listenerCount("tlsClientError")) server.emit("tlsClientError", e, t);
    });
    t.on("secure", () => { secure = true; if (timer) loop.clearTimer(timer); onSecure(t); });
    return t;
  }
}

/** tls.Server: a net.Server whose connections are TLS, given to 'secureConnection' once secure. */
export class Server extends NetServer {
  readonly _tls: ServerTls;
  constructor(options?: TlsServerOptions | ((s: TLSSocket) => void), listener?: (s: TLSSocket) => void) {
    if (typeof options === "function") { listener = options; options = {}; }
    const o = options ?? {};
    super({ allowHalfOpen: o.allowHalfOpen ?? false, pauseOnConnect: o.pauseOnConnect ?? false });
    this._tls = new ServerTls(o);
    if (listener) this.on("secureConnection", listener);
    this.on("connection", (raw: Socket) => this._tls.wrap(this, raw, (t) => this.emit("secureConnection", t)));
  }
  addContext(hostname: string, context: SecureOptions | SecureContext): void { this._tls.addContext(hostname, context); }
  setSecureContext(options: SecureOptions): void { this._tls.setSecureContext(options); }
  getTicketKeys(): Buffer { return this._tls.getTicketKeys(); }
  setTicketKeys(keys: Uint8Array): void { this._tls.setTicketKeys(keys); }
}
export function createServer(options?: TlsServerOptions | ((s: TLSSocket) => void), listener?: (s: TLSSocket) => void): Server { return new Server(options, listener); }

// ---- the module ----
const api: Record<string, unknown> = {};
export function makeTls(): Record<string, unknown> {
  Object.assign(api, {
    TLSSocket, connect, createSecureContext, SecureContext, checkServerIdentity, createServer, Server,
    getCiphers: () => ["aes128-gcm-sha256", "aes256-gcm-sha384", "chacha20-poly1305", "ecdhe-ecdsa-aes128-gcm-sha256", "ecdhe-ecdsa-aes256-gcm-sha384", "ecdhe-ecdsa-chacha20-poly1305", "ecdhe-rsa-aes128-gcm-sha256", "ecdhe-rsa-aes256-gcm-sha384", "ecdhe-rsa-chacha20-poly1305", "tls_aes_128_gcm_sha256", "tls_aes_256_gcm_sha384", "tls_chacha20_poly1305_sha256"],
    getCACertificates: (type = "default") => {
      if (type === "default") return defaultCertificates();
      if (type === "bundled" || type === "system") return rootCertificates();
      if (type === "extra") return extraCertificates();
      throw nodeError("ERR_INVALID_ARG_VALUE", `The argument 'type' must be one of: 'default', 'system', 'bundled', 'extra'. Received '${String(type)}'`, TypeError);
    },
    setDefaultCACertificates: (certs: unknown) => {
      if (!Array.isArray(certs)) throw argType("certs", "an instance of Array", certs);
      defaultList = certs.map((c) => (typeof c === "string" ? c : A.pemEncode("CERTIFICATE", c as Uint8Array)));
      defaultStore = null;
    },
    convertALPNProtocols: (protocols: unknown, out: { ALPNProtocols?: Buffer }) => {
      const list = alpnList(protocols);
      if (list) out.ALPNProtocols = Buffer.concat(list.map((p) => { const b = Buffer.from(p); return Buffer.concat([Buffer.from([b.length]), b]); }));
    },
    DEFAULT_ECDH_CURVE: "auto", DEFAULT_MIN_VERSION: "TLSv1.2", DEFAULT_MAX_VERSION: "TLSv1.3",
    DEFAULT_CIPHERS: "TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-CHACHA20-POLY1305:ECDHE-ECDSA-CHACHA20-POLY1305",
    CLIENT_RENEG_LIMIT: 3, CLIENT_RENEG_WINDOW: 600,
  });
  Object.defineProperty(api, "rootCertificates", { get: rootCertificates, enumerable: true, configurable: true });
  return api;
}
api.DEFAULT_MIN_VERSION = "TLSv1.2";
api.DEFAULT_MAX_VERSION = "TLSv1.3";
