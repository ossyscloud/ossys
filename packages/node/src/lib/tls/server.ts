// A TLS server: the other half of engine.ts's client, TLS 1.3 (RFC 8446) and TLS 1.2 (RFC 5246) with ECDHE and AEAD
// suites only, over any byte stream. As the client, it knows nothing of sockets and is synchronous: bytes from the
// peer go in (receive), what is to be sent comes out (the `send` callback). The certificate and key it presents may
// be chosen by the name the client asks for (SNI), at once or later (Node's SNICallback is asynchronous); a client's
// certificate, when asked for, is only read here and its signature checked: whether its chain is trusted is the
// caller's decision (x509.ts), as for the client.
//
// Chosen: the client's first suite we have; X25519, P-256 or P-384 by our order among the key shares the client sent,
// else a HelloRetryRequest for the first group we both have; the client's first signature scheme our key can make.
// Resumption (session.ts): TLS 1.3 tickets with PSK resumption by psk_dhe_ke (a NewSessionTicket after each
// handshake, when the client allows psk_dhe_ke; the binder checked; no 0-RTT early data), TLS 1.2 tickets (RFC 5077)
// and, when the program keeps them, TLS 1.2 session ids. Not done: 0-RTT, renegotiation (refused), external PSKs.
import { makeHash, type HashState } from "../crypto/hash.ts";
import { decodePoint, ec, encodePoint, randomBytes } from "../crypto/pk.ts";
import { dataOf, signDigest, verifyDigest, type KeyObject } from "../crypto/keys.ts";
import { ALERT, GROUPS, shared as S, TlsError, type Suite } from "./engine.ts";
import { alive, decodeSession, encodeSession, type Session, type TicketKeys } from "./session.ts";
import { x25519, x25519Base } from "./x25519.ts";
import { CertError, parseCert, publicKeyOf, type Cert } from "./x509.ts";

const u32 = (n: number) => Uint8Array.of((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
const { cat, u8, u16, u24, vec8, vec16, vec24, ascii, equal, hex, fail, hmac, hashLen, hkdfExtract, expandLabel, digest, prf, seqBytes, keyLen, Reader, Protection } = S;
type Protection = InstanceType<typeof S.Protection>;
type Reader = InstanceType<typeof S.Reader>;

/** What the server presents: its chain (DER, the leaf first) and the key of the leaf. */
export interface Identity { chain: Uint8Array[]; key: KeyObject }

export interface ServerOptions {
  minVersion: number;
  maxVersion: number;
  suites: Suite[];
  groups?: number[];
  /** The identity for the name the client asked for (or none), now or by `done` later; null or undefined: none. */
  identity(servername: string | null, done: (id: Identity | null, err?: Error) => void): void;
  /** The protocol to agree on from the client's (ALPN): one of them, or undefined to refuse the connection (no_application_protocol); null: no ALPN. */
  alpn?(offered: string[], servername: string | null): string | null | undefined;
  /** Whether to ask the client for its certificate. */
  requestCert?: boolean;
  /** The keys tickets are sealed with now: tickets are issued and taken only when there are some. */
  tickets?: () => TicketKeys | null;
  /** How long a session may be resumed, in seconds (Node's sessionTimeout, 300 by default). */
  lifetime?: number;
  /** TLS 1.2 session ids kept by the program (Node's 'newSession' and 'resumeSession'): ids are issued only when given. */
  sessions?: { store(id: Uint8Array, data: Uint8Array): void; lookup(id: Uint8Array, done: (data: Uint8Array | null) => void): void };
}
export interface ServerEvents {
  send(bytes: Uint8Array): void;
  data(bytes: Uint8Array): void;
  handshake(): void;
  close(): void;
  error(err: TlsError): void;
  keylog?(line: string): void;
}

type State = "hello" | "identity" | "hello2" | "c-cert" | "c-cv" | "c-fin" | "c-cert12" | "cke" | "cv12" | "ccs12" | "fin12" | "open" | "closed" | "failed";

interface Hello {
  raw: Uint8Array; random: Uint8Array; sid: Uint8Array; suites: number[]; ext: Map<number, Uint8Array>;
  servername: string | null; groups: number[] | null; shares: Map<number, Uint8Array>; schemes: number[] | null; alpn: string[] | null;
}

export class TlsServer {
  readonly #o: ServerOptions;
  readonly #ev: ServerEvents;
  #state: State = "hello";
  // what was agreed (named as the client's are, for TLSSocket)
  version = 0;
  suite: Suite | null = null;
  group = 0;
  alpn: string | null = null;
  servername: string | null = null;
  /** The client's certificate chain, when it sent one. */
  peerChain: Uint8Array[] = [];
  peerCerts: Cert[] = [];
  peerScheme = 0;
  /** The scheme our own signature was made with. */
  ownScheme = 0;
  certRequested: boolean;
  /** Whether this connection resumed a session. */
  resumed = false;
  /** (The server always presents its certificate.) */
  certSent = true;
  identity: Identity | null = null;
  finished: Uint8Array | null = null;
  peerFinished: Uint8Array | null = null;
  maxFragment = 16384;
  // handshake state
  readonly #random = randomBytes(32);
  #clientRandom = new Uint8Array(32);
  #hello: Hello | null = null;
  #hrrGroup = 0;
  #th: HashState | null = null;
  #all: Uint8Array[] = [];
  #ccsSent = false;
  #ems = false;
  #share: { priv: Uint8Array | bigint; pub: Uint8Array } | null = null;
  #hs: Uint8Array | null = null;
  #cHs: Uint8Array | null = null;
  #sHs: Uint8Array | null = null;
  #cAp: Uint8Array | null = null;
  #sAp: Uint8Array | null = null;
  #exporter: Uint8Array | null = null;
  #master: Uint8Array | null = null;
  #master13: Uint8Array | null = null;
  #sid12: Uint8Array = new Uint8Array(0);
  #ticket12 = false;
  #keys12: { c: Protection; s: Protection } | null = null;
  // records
  #r: Protection | null = null;
  #w: Protection | null = null;
  #in: Uint8Array[] = [];
  #inLen = 0;
  #hsBuf: Uint8Array = new Uint8Array(0);
  #out: Uint8Array[] = [];
  #closeSent = false;

  constructor(options: ServerOptions, events: ServerEvents) {
    this.#o = options;
    this.#ev = events;
    this.certRequested = !!options.requestCert;
  }
  get open(): boolean { return this.#state === "open"; }
  get done(): boolean { return this.#state === "open" || this.#state === "closed"; }
  get clientRandom(): Uint8Array { return this.#clientRandom; }

  /** (A server waits for the client to speak first.) */
  start(): void {}
  stop(): void { this.#state = "failed"; this.#in = []; this.#inLen = 0; this.#out = []; }
  receive(bytes: Uint8Array): void {
    if (this.#state === "failed" || this.#state === "closed") return;
    this.#in.push(bytes);
    this.#inLen += bytes.length;
    this.#guard(() => this.#records());
  }
  write(data: Uint8Array): void {
    if (this.#state !== "open") return;
    this.#guard(() => { for (let i = 0; i < data.length; i += this.maxFragment) this.#record(23, data.subarray(i, i + this.maxFragment)); });
  }
  close(): void {
    if (this.#state === "failed" || this.#closeSent) return;
    this.#closeSent = true;
    this.#guard(() => this.#record(21, Uint8Array.of(1, 0)));
  }
  keyUpdate(requestPeer = false): void {
    if (this.#state !== "open" || this.version !== 0x0304) return;
    this.#guard(() => {
      this.#record(22, this.#msg(24, u8(requestPeer ? 1 : 0)));
      this.#sAp = expandLabel(this.suite!.hash, this.#sAp!, "traffic upd", new Uint8Array(0), hashLen(this.suite!.hash));
      this.#w = this.#protect13(this.#sAp);
    });
  }
  exportKeyingMaterial(length: number, label: string, context?: Uint8Array): Uint8Array {
    const hash = this.suite!.hash;
    if (this.version === 0x0304) {
      const secret = expandLabel(hash, this.#exporter!, label, digest(hash, new Uint8Array(0)), hashLen(hash));
      return expandLabel(hash, secret, "exporter", digest(hash, context ?? new Uint8Array(0)), length);
    }
    const seed = context ? cat(this.#clientRandom, this.#random, u16(context.length), context) : cat(this.#clientRandom, this.#random);
    return prf(hash, this.#master!, label, seed, length);
  }

  #guard(f: () => void): void {
    try { f(); } catch (e) {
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

  // -- records (as the client's) --
  #record(type: number, data: Uint8Array): void {
    const w = this.#w;
    if (!w) {
      for (let i = 0; i < data.length || i === 0; i += this.maxFragment) {
        const part = data.subarray(i, i + this.maxFragment);
        this.#out.push(cat(u8(type), u16(0x0303), u16(part.length), part));
        if (!data.length) break;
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
  #records(): void {
    // (While the identity is being chosen, what follows waits.)
    while (this.#inLen >= 5 && this.#state !== "failed" && this.#state !== "closed" && this.#state !== "identity") {
      const h = this.#take(5);
      this.#in.unshift(h);
      this.#inLen += 5;
      const type = h[0]!, len = (h[3]! << 8) | h[4]!;
      if (type < 20 || type > 23 || h[1] !== 3) fail(this.#state === "hello" && h[0] === 0x47 ? "http request" : "wrong version number", ALERT.protocolVersion);
      if (len > 16384 + 2048) fail("packet length too long", ALERT.recordOverflow);
      if (this.#inLen < 5 + len) return;
      const rec = this.#take(5 + len);
      this.#onRecord(type, rec.subarray(0, 5), rec.subarray(5));
    }
  }
  #onRecord(type: number, header: Uint8Array, body: Uint8Array): void {
    if (type === 20) {
      if (body.length !== 1 || body[0] !== 1) fail("bad change cipher spec", ALERT.unexpectedMessage);
      if (this.version === 0x0304 || this.#state === "hello2") {
        if (this.#state === "open") fail("unexpected message", ALERT.unexpectedMessage);
        return;
      }
      if (this.#state !== "ccs12" || this.#hsBuf.length) fail("unexpected message", ALERT.unexpectedMessage);
      this.#r = this.#keys12!.c;
      this.#state = "fin12";
      return;
    }
    let content = body, ctype = type;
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
    this.#ev.error(S.peerAlert(desc));
  }
  #onHandshakeBytes(b: Uint8Array): void {
    if (!b.length) fail("unexpected message", ALERT.unexpectedMessage);
    this.#hsBuf = this.#hsBuf.length ? cat(this.#hsBuf, b) : b.slice();
    while (this.#hsBuf.length >= 4 && this.#state !== "failed" && this.#state !== "closed" && this.#state !== "identity") {
      const len = (this.#hsBuf[1]! << 16) | (this.#hsBuf[2]! << 8) | this.#hsBuf[3]!;
      if (len > 1 << 17) fail("excessive message size", ALERT.illegalParameter);
      if (this.#hsBuf.length < 4 + len) return;
      const raw = this.#hsBuf.slice(0, 4 + len);
      this.#hsBuf = this.#hsBuf.subarray(4 + len);
      this.#onMessage(raw[0]!, raw.subarray(4), raw);
    }
  }
  #keyChangeHere(): void { if (this.#hsBuf.length) fail("unexpected message", ALERT.unexpectedMessage); }

  // -- the transcript --
  #msg(type: number, body: Uint8Array): Uint8Array { return cat(u8(type), u24(body.length), body); }
  #add(raw: Uint8Array): void { this.#all.push(raw); this.#th?.update(raw); }
  #transcript(): Uint8Array { return this.#th!.copy().digest(); }
  #send(type: number, body: Uint8Array): void {
    const raw = this.#msg(type, body);
    this.#add(raw);
    this.#record(22, raw);
  }
  #ccs(): void {
    if (this.#ccsSent) return;
    this.#ccsSent = true;
    const w = this.#w;
    this.#w = null;
    this.#record(20, u8(1));
    this.#w = w;
  }
  #log(label: string, secret: Uint8Array): void { this.#ev.keylog?.(`${label} ${hex(this.#clientRandom)} ${hex(secret)}\n`); }

  #onMessage(type: number, body: Uint8Array, raw: Uint8Array): void {
    const r = new Reader(body);
    switch (this.#state) {
      case "hello": if (type !== 1) break; this.#clientHello(r, raw, false); return;
      case "hello2": if (type !== 1) break; this.#clientHello(r, raw, true); return;
      case "c-cert": if (type !== 11) break; this.#clientCertificate(r, raw, true); return;
      case "c-cv": if (type !== 15) break; this.#clientCertVerify(r, true); this.#add(raw); this.#state = "c-fin"; return;
      case "c-fin": if (type !== 20) break; this.#clientFinished13(body, raw); return;
      case "c-cert12": if (type !== 11) break; this.#clientCertificate(r, raw, false); return;
      case "cke": if (type !== 16) break; this.#clientKeyExchange(r, raw); return;
      case "cv12": if (type !== 15) break; this.#clientCertVerify(r, false); this.#add(raw); this.#state = "ccs12"; return;
      case "fin12": if (type !== 20) break; this.#clientFinished12(body, raw); return;
      case "open": this.#postHandshake(type, r); return;
    }
    fail("unexpected message", ALERT.unexpectedMessage);
  }

  // -- ClientHello --
  #clientHello(r: Reader, raw: Uint8Array, second: boolean): void {
    const o = this.#o;
    const legacy = r.u16();
    const random = r.bytes(32).slice();
    const sid = r.vec8().slice();
    const sl = new Reader(r.vec16());
    const suites: number[] = [];
    while (sl.left) suites.push(sl.u16());
    if (!r.vec8().includes(0)) fail("no compression specified", ALERT.illegalParameter);
    const ext = S.readExtensions(r);
    r.end();
    const list16 = (b: Uint8Array | undefined): number[] | null => { if (!b) return null; const x = new Reader(b); const l = new Reader(x.vec16()); x.end(); const out: number[] = []; while (l.left) out.push(l.u16()); return out; };
    let servername: string | null = null;
    const sni = ext.get(0);
    if (sni) {
      const x = new Reader(sni); const l = new Reader(x.vec16()); x.end();
      while (l.left) { const t = l.u8(); const name = l.vec16(); if (t === 0 && servername === null) servername = new TextDecoder().decode(name); }
    }
    const shares = new Map<number, Uint8Array>();
    const ks = ext.get(51);
    if (ks) {
      const x = new Reader(ks); const l = new Reader(x.vec16()); x.end();
      while (l.left) { const g = l.u16(); const k = l.vec16().slice(); if (shares.has(g)) fail("bad key share", ALERT.illegalParameter); shares.set(g, k); }
    }
    let alpn: string[] | null = null;
    const al = ext.get(16);
    if (al) {
      const x = new Reader(al); const l = new Reader(x.vec16()); x.end();
      alpn = [];
      while (l.left) alpn.push(new TextDecoder().decode(l.vec8()));
    }
    const hello: Hello = { raw, random, sid, suites, ext, servername, groups: list16(ext.get(10)), shares, schemes: list16(ext.get(13)), alpn };

    if (second) {
      // After a HelloRetryRequest: the same hello but for the key share asked for.
      const first = this.#hello!;
      if (!equal(random, first.random) || !equal(sid, first.sid) || !hello.shares.has(this.#hrrGroup) || hello.shares.size !== 1) fail("bad key share", ALERT.illegalParameter);
      if (!suites.includes(this.suite!.id)) fail("wrong cipher returned", ALERT.illegalParameter);
      this.#hello = hello;
      this.#serverHello13(this.#hrrGroup);
      return;
    }
    this.#hello = hello;
    this.#clientRandom = random;
    // The version: the highest both have.
    const sv = ext.get(43);
    let offered: number[];
    if (sv) { const x = new Reader(sv); const l = new Reader(x.vec8()); x.end(); offered = []; while (l.left) offered.push(l.u16()); }
    else offered = legacy >= 0x0303 ? [0x0303] : [];
    const version = [0x0304, 0x0303].find((v) => offered.includes(v) && v >= o.minVersion && v <= o.maxVersion);
    if (!version) fail("unsupported protocol", ALERT.protocolVersion);
    this.version = version!;
    this.servername = servername;
    // The identity, chosen by the name asked for: now, or when the program says.
    this.#wait<[Identity | null, Error | undefined]>((done) => o.identity(servername, (id, err) => done([id, err])), ([id, err]) => {
      if (err) fail(err.message || "SNI callback failed", ALERT.internalError);
      if (!id) fail("no shared cipher", ALERT.handshakeFailure);
      this.identity = id;
      if (this.version === 0x0304) this.#choose13(); else this.#choose12();
    });
  }
  /** Runs `start`, whose answer may come at once or later; what the client sends meanwhile waits until `then` has run. */
  #wait<T>(start: (done: (v: T) => void) => void, then: (v: T) => void): void {
    this.#state = "identity";
    let settled = false, sync = true;
    start((v) => {
      if (settled) return;
      settled = true;
      const go = () => {
        if (this.#state !== "identity") return;
        then(v);
        // (Answered later: what came meanwhile is read now.)
        if (!sync) this.#records();
      };
      if (sync) go(); else this.#guard(go);
    });
    sync = false;
  }
  /** The chain a resumed session keeps of the client's certificates. */
  #restorePeer(s: Session): void {
    this.peerChain = s.peer;
    try { this.peerCerts = s.peer.map((d) => parseCert(d)); } catch { this.peerChain = []; this.peerCerts = []; }
  }

  /** ALPN: the protocol agreed, as the program chooses it; refused if it chooses none of those offered. */
  #alpnChoice(): void {
    const offered = this.#hello!.alpn;
    if (!offered || !this.#o.alpn) return;
    const p = this.#o.alpn(offered, this.servername);
    if (p === null) return;
    if (p === undefined || !offered.includes(p)) fail("no application protocol", ALERT.noApplicationProtocol);
    this.alpn = p!;
  }
  #schemeFor(tls13: boolean): number {
    const offered = this.#hello!.schemes ?? (tls13 ? [] : [0x0401, 0x0403, 0x0201, 0x0203]);
    const scheme = S.chooseScheme(this.identity!.key, offered, tls13);
    if (scheme === null) fail("no suitable signature algorithm", ALERT.handshakeFailure);
    return scheme!;
  }

  // -- TLS 1.3 --
  #choose13(): void {
    const h = this.#hello!, o = this.#o;
    let suite: Suite | undefined;
    // A ticket offered that opens decides the suite's hash, if the client offers one of that hash.
    const psk = this.#findPsk(h, null);
    const hashOf = (id: number) => o.suites.find((s) => s.id === id)?.hash;
    if (psk) for (const id of h.suites) { suite = o.suites.find((s) => s.tls13 && s.id === id && s.hash === hashOf(psk.s.suite)); if (suite) break; }
    if (!suite) for (const id of h.suites) { suite = o.suites.find((s) => s.tls13 && s.id === id); if (suite) break; }
    if (!suite) fail("no shared cipher", ALERT.handshakeFailure);
    if (!h.groups || !h.schemes) fail("missing extension", ALERT.missingExtension);
    this.suite = suite!;
    this.#alpnChoice();
    this.ownScheme = this.#schemeFor(true);
    const ours = o.groups ?? [0x001d, 0x0017, 0x0018];
    const common = ours.filter((g) => h.groups!.includes(g));
    const shared = common.find((g) => h.shares.has(g));
    this.#th = makeHash(suite!.hash)!;
    if (shared !== undefined) {
      this.#serverHello13(shared);
      return;
    }
    if (!common.length) fail("no suitable key share", ALERT.handshakeFailure);
    // A HelloRetryRequest: the transcript starts again from a hash of the first ClientHello.
    this.#hrrGroup = common[0]!;
    const ch1 = digest(suite!.hash, h.raw);
    this.#th.update(cat(u8(254), u24(ch1.length), ch1));
    const hrr = this.#msg(2, cat(u16(0x0303), S.HRR_RANDOM, vec8(h.sid), u16(suite!.id), u8(0),
      vec16(cat(u16(43), vec16(u16(0x0304)), u16(51), vec16(u16(this.#hrrGroup))))));
    this.#add(hrr);
    this.#record(22, hrr);
    if (h.sid.length) this.#ccs();
    this.#state = "hello2";
  }
  /**
   * The first ticket of those the client offers (pre_shared_key, which must be the last extension) that opens to a TLS
   * 1.3 session for the same name, of the hash given (any if null), when the client allows psk_dhe_ke; with its
   * binder and the hello as the binder covers it.
   */
  #findPsk(h: Hello, hash: string | null): { s: Session; index: number; binder: Uint8Array; truncated: Uint8Array } | null {
    const tickets = this.#o.tickets?.();
    const body = h.ext.get(41), modes = h.ext.get(45);
    if (!tickets || !body || !modes || !new Reader(modes).vec8().includes(1)) return null;
    const raw = h.raw, at = raw.length - body.length;
    if (at < 4 || raw[at - 4] !== 0 || raw[at - 3] !== 41) fail("bad extension", ALERT.illegalParameter);
    const r = new Reader(body), ir = new Reader(r.vec16());
    const ids: Uint8Array[] = [];
    while (ir.left) { ids.push(ir.vec16()); ir.u16(); ir.u16(); }
    const rest = r.left, br = new Reader(r.vec16());
    r.end();
    const binders: Uint8Array[] = [];
    while (br.left) binders.push(br.vec8());
    if (!ids.length || ids.length !== binders.length) fail("bad extension", ALERT.illegalParameter);
    for (let i = 0; i < ids.length && i < 4; i++) {
      const s = tickets.open(ids[i]!);
      const suite = s && this.#o.suites.find((x) => x.tls13 && x.id === s.suite);
      if (s && suite && s.version === 0x0304 && s.servername === (h.servername ?? "") && (hash === null || suite.hash === hash)) {
        return { s, index: i, binder: binders[i]!, truncated: raw.subarray(0, raw.length - rest) };
      }
    }
    return null;
  }
  #serverHello13(group: number): void {
    const h = this.#hello!, suite = this.suite!, hash = suite.hash, n = hashLen(hash);
    this.group = group;
    // Resumption: the binder of the ticket chosen proves the client has its PSK (over the hello as far as the binders).
    const found = this.#findPsk(h, hash);
    if (found) {
      const early = hkdfExtract(hash, new Uint8Array(0), found.s.secret);
      const bk = expandLabel(hash, early, "res binder", digest(hash, new Uint8Array(0)), n);
      const th = this.#th!.copy();
      th.update(found.truncated);
      if (!equal(hmac(hash, expandLabel(hash, bk, "finished", new Uint8Array(0), n), th.digest()), found.binder)) fail("binder does not verify", ALERT.decryptError);
      this.resumed = true;
      this.certRequested = false;
      this.#restorePeer(found.s);
    }
    this.#add(h.raw);
    const shared = this.#agree(group, h.shares.get(group)!);
    const sh = this.#msg(2, cat(u16(0x0303), this.#random, vec8(h.sid), u16(suite.id), u8(0),
      vec16(cat(u16(43), vec16(u16(0x0304)), u16(51), vec16(cat(u16(group), vec16(this.#share!.pub))), found ? cat(u16(41), vec16(u16(found.index))) : new Uint8Array(0)))));
    this.#add(sh);
    this.#record(22, sh);
    if (h.sid.length) this.#ccs();
    this.#keyChangeHere();
    // Handshake keys.
    const early = hkdfExtract(hash, new Uint8Array(0), found ? found.s.secret : new Uint8Array(n));
    const derived = expandLabel(hash, early, "derived", digest(hash, new Uint8Array(0)), n);
    this.#hs = hkdfExtract(hash, derived, shared);
    let th = this.#transcript();
    this.#cHs = expandLabel(hash, this.#hs, "c hs traffic", th, n);
    this.#sHs = expandLabel(hash, this.#hs, "s hs traffic", th, n);
    this.#log("CLIENT_HANDSHAKE_TRAFFIC_SECRET", this.#cHs);
    this.#log("SERVER_HANDSHAKE_TRAFFIC_SECRET", this.#sHs);
    this.#w = this.#protect13(this.#sHs);
    this.#r = this.#protect13(this.#cHs);
    // EncryptedExtensions, CertificateRequest, Certificate, CertificateVerify, Finished.
    const ee: Uint8Array[] = [];
    if (this.alpn !== null) ee.push(cat(u16(16), vec16(vec16(vec8(ascii(this.alpn))))));
    if (this.servername !== null) ee.push(cat(u16(0), vec16(new Uint8Array(0))));
    this.#send(8, vec16(cat(...ee)));
    if (this.certRequested) {
      const schemes = S.SCHEMES.filter((s) => s.kind !== "rsa-pkcs1").map((s) => u16(s.id));
      this.#send(13, cat(vec8(new Uint8Array(0)), vec16(cat(u16(13), vec16(vec16(cat(...schemes)))))));
    }
    // (Resumed: the PSK authenticates; no certificate.)
    if (!found) {
      const id = this.identity!;
      this.#send(11, cat(vec8(new Uint8Array(0)), vec24(cat(...id.chain.map((c) => cat(vec24(c), u16(0)))))));
      const content = cat(new Uint8Array(64).fill(0x20), ascii("TLS 1.3, server CertificateVerify"), u8(0), this.#transcript());
      this.#send(15, cat(u16(this.ownScheme), vec16(this.#sign(this.ownScheme, content))));
    }
    const fin = hmac(hash, expandLabel(hash, this.#sHs, "finished", new Uint8Array(0), n), this.#transcript());
    this.finished = fin;
    this.#send(20, fin);
    // Application keys: ours at once, the client's after its Finished.
    const master = hkdfExtract(hash, expandLabel(hash, this.#hs, "derived", digest(hash, new Uint8Array(0)), n), new Uint8Array(n));
    th = this.#transcript();
    this.#master13 = master;
    this.#cAp = expandLabel(hash, master, "c ap traffic", th, n);
    this.#sAp = expandLabel(hash, master, "s ap traffic", th, n);
    this.#exporter = expandLabel(hash, master, "exp master", th, n);
    this.#log("CLIENT_TRAFFIC_SECRET_0", this.#cAp);
    this.#log("SERVER_TRAFFIC_SECRET_0", this.#sAp);
    this.#log("EXPORTER_SECRET", this.#exporter);
    this.#w = this.#protect13(this.#sAp);
    this.#state = this.certRequested ? "c-cert" : "c-fin";
  }
  #clientFinished13(body: Uint8Array, raw: Uint8Array): void {
    const hash = this.suite!.hash, n = hashLen(hash);
    const want = hmac(hash, expandLabel(hash, this.#cHs!, "finished", new Uint8Array(0), n), this.#transcript());
    if (!equal(want, body)) fail("digest check failed", ALERT.decryptError);
    this.peerFinished = body.slice();
    this.#add(raw);
    this.#keyChangeHere();
    this.#r = this.#protect13(this.#cAp!);
    this.#state = "open";
    this.#newTicket13();
    this.#ev.handshake();
  }
  /** A NewSessionTicket (one, with no early data) for a client that allows psk_dhe_ke, sealing the resumption PSK. */
  #newTicket13(): void {
    const tickets = this.#o.tickets?.(), modes = this.#hello!.ext.get(45);
    if (!tickets || !modes || !new Reader(modes).vec8().includes(1)) return;
    const hash = this.suite!.hash, n = hashLen(hash), nonce = new Uint8Array(1);
    const res = expandLabel(hash, this.#master13!, "res master", this.#transcript(), n);
    const lifetime = this.#lifetime(), ageAdd = new DataView(randomBytes(4).buffer).getUint32(0);
    const ticket = tickets.seal(encodeSession({
      version: 0x0304, suite: this.suite!.id, created: Date.now(), lifetime, secret: expandLabel(hash, res, "resumption", nonce, n), ems: false, ageAdd,
      ticket: new Uint8Array(0), sid: new Uint8Array(0), servername: this.servername ?? "", alpn: this.alpn ?? "", peer: this.peerChain,
    }));
    this.#record(22, this.#msg(4, cat(u32(lifetime), u32(ageAdd), vec8(nonce), vec16(ticket), vec16(new Uint8Array(0)))));
  }
  #lifetime(): number { return Math.max(0, Math.min(Math.floor(this.#o.lifetime ?? 300), 604800)); }
  #protect13(secret: Uint8Array): Protection {
    const s = this.suite!;
    return new Protection(s.aead, expandLabel(s.hash, secret, "key", new Uint8Array(0), keyLen(s.aead)), expandLabel(s.hash, secret, "iv", new Uint8Array(0), 12), true);
  }
  #postHandshake(type: number, r: Reader): void {
    if (this.version === 0x0303) {
      // A ClientHello again: renegotiation, refused with a warning as OpenSSL does.
      if (type === 1) { this.#record(21, Uint8Array.of(1, ALERT.noRenegotiation)); return; }
      fail("unexpected message", ALERT.unexpectedMessage);
    }
    if (type === 24) {
      const req = r.u8();
      r.end();
      if (req > 1) fail("bad key update", ALERT.illegalParameter);
      this.#keyChangeHere();
      this.#cAp = expandLabel(this.suite!.hash, this.#cAp!, "traffic upd", new Uint8Array(0), hashLen(this.suite!.hash));
      this.#r = this.#protect13(this.#cAp);
      if (req === 1) {
        this.#record(22, this.#msg(24, u8(0)));
        this.#sAp = expandLabel(this.suite!.hash, this.#sAp!, "traffic upd", new Uint8Array(0), hashLen(this.suite!.hash));
        this.#w = this.#protect13(this.#sAp);
      }
      return;
    }
    fail("unexpected message", ALERT.unexpectedMessage);
  }

  // -- TLS 1.2 --
  /** A session to resume, by the ticket the client presents or else (when the program keeps them) by its session id; or a full handshake. */
  #choose12(): void {
    const h = this.#hello!, o = this.#o;
    const usable = (s: Session | null): s is Session => !!s && s.version === 0x0303 && alive(s) && h.sid.length > 0 && s.servername === (h.servername ?? "")
      && s.ems === h.ext.has(23) && h.suites.includes(s.suite) && o.suites.some((x) => !x.tls13 && x.id === s.suite);
    const tickets = o.tickets?.(), presented = h.ext.get(35);
    const s = tickets && presented?.length ? tickets.open(presented) : null;
    if (usable(s)) { this.#resume12(s); return; }
    if (h.sid.length && o.sessions) {
      const sessions = o.sessions;
      this.#wait<Uint8Array | null>((done) => sessions.lookup(h.sid, done), (data) => { const k = decodeSession(data); if (usable(k)) this.#resume12(k); else this.#full12(); });
      return;
    }
    this.#full12();
  }
  /** ServerHello's extensions for TLS 1.2. */
  #ext12(): Uint8Array {
    const h = this.#hello!, ext: Uint8Array[] = [];
    const reneg = h.ext.get(0xff01);
    if (reneg && (reneg.length !== 1 || reneg[0] !== 0)) fail("renegotiation mismatch", ALERT.handshakeFailure);
    const pf = h.ext.get(11);
    if (pf && !new Reader(pf).vec8().includes(0)) fail("ec point formats", ALERT.illegalParameter);
    if (reneg || h.suites.includes(0x00ff)) ext.push(cat(u16(0xff01), vec16(vec8(new Uint8Array(0)))));
    if (this.#ems) ext.push(cat(u16(23), vec16(new Uint8Array(0))));
    if (pf) ext.push(cat(u16(11), vec16(vec8(u8(0)))));
    if (this.alpn !== null) ext.push(cat(u16(16), vec16(vec16(vec8(ascii(this.alpn))))));
    if (this.#ticket12) ext.push(cat(u16(35), vec16(new Uint8Array(0))));
    return ext.length ? vec16(cat(...ext)) : new Uint8Array(0);
  }
  /** Our random, marked as a downgrade when TLS 1.3 was ours to give. */
  #random12(): Uint8Array {
    if (this.#o.maxVersion >= 0x0304) this.#random.set(S.DOWNGRADE12, 24);
    return this.#random;
  }
  /** The abbreviated handshake: ServerHello (echoing the client's session id), our ChangeCipherSpec and Finished. */
  #resume12(s: Session): void {
    const h = this.#hello!;
    this.suite = this.#o.suites.find((x) => !x.tls13 && x.id === s.suite)!;
    this.resumed = true;
    this.certRequested = false;
    this.#ems = s.ems;
    this.#master = s.secret;
    this.#restorePeer(s);
    this.#alpnChoice();
    this.#th = makeHash(this.suite.hash)!;
    this.#add(h.raw);
    this.#send(2, cat(u16(0x0303), this.#random12(), vec8(h.sid), u16(this.suite.id), u8(0), this.#ext12()));
    this.#ev.keylog?.(`CLIENT_RANDOM ${hex(this.#clientRandom)} ${hex(this.#master)}\n`);
    this.#makeKeys12();
    this.#record(20, u8(1));
    this.#w = this.#keys12!.s;
    const fin = prf(this.suite.hash, this.#master, "server finished", this.#transcript(), 12);
    this.finished = fin;
    this.#send(20, fin);
    this.#state = "ccs12";
  }
  #makeKeys12(): void {
    const s = this.suite!, kl = keyLen(s.aead), il = s.aead === "chacha" ? 12 : 4;
    const kb = prf(s.hash, this.#master!, "key expansion", cat(this.#random, this.#clientRandom), 2 * kl + 2 * il);
    const ck = kb.subarray(0, kl), sk = kb.subarray(kl, 2 * kl), civ = kb.subarray(2 * kl, 2 * kl + il), siv = kb.subarray(2 * kl + il);
    this.#keys12 = { c: new Protection(s.aead, ck, civ.slice(), false), s: new Protection(s.aead, sk, siv.slice(), false) };
  }
  #full12(): void {
    const h = this.#hello!, o = this.#o;
    const kind = dataOf(this.identity!.key).kind;
    const auth = kind === "ec" || kind === "ed25519" ? "ecdsa" : kind === "rsa" ? "rsa" : null;
    let suite: Suite | undefined;
    for (const id of h.suites) { suite = o.suites.find((s) => !s.tls13 && s.id === id && s.auth === auth); if (suite) break; }
    if (!suite) fail("no shared cipher", ALERT.handshakeFailure);
    this.suite = suite!;
    const ours = o.groups ?? [0x001d, 0x0017, 0x0018];
    const group = h.groups ? ours.find((g) => h.groups!.includes(g)) : ours[0];
    if (group === undefined) fail("no shared group", ALERT.handshakeFailure);
    this.group = group!;
    this.#ems = h.ext.has(23);
    this.#alpnChoice();
    this.ownScheme = this.#schemeFor(false);
    this.#th = makeHash(suite!.hash)!;
    this.#add(h.raw);
    // A ticket to come if the client asked for one; a session id if the program keeps sessions.
    this.#ticket12 = !!o.tickets?.() && h.ext.has(35);
    if (o.sessions) this.#sid12 = randomBytes(32);
    const random = this.#random12();
    this.#send(2, cat(u16(0x0303), random, vec8(this.#sid12), u16(suite!.id), u8(0), this.#ext12()));
    this.#send(11, vec24(cat(...this.identity!.chain.map(vec24))));
    this.#makeShare(group!);
    const params = cat(u8(3), u16(group!), vec8(this.#share!.pub));
    this.#send(12, cat(params, u16(this.ownScheme), vec16(this.#sign(this.ownScheme, cat(this.#clientRandom, random, params)))));
    if (this.certRequested) {
      const schemes = S.SCHEMES.map((s) => u16(s.id));
      this.#send(13, cat(vec8(Uint8Array.of(1, 64)), vec16(cat(...schemes)), vec16(new Uint8Array(0))));
    }
    this.#send(14, new Uint8Array(0));
    this.#state = this.certRequested ? "c-cert12" : "cke";
  }
  #clientKeyExchange(r: Reader, raw: Uint8Array): void {
    const point = r.vec8();
    r.end();
    const pms = this.#agree(this.group, point);
    this.#add(raw);
    const s = this.suite!, hash = s.hash;
    this.#master = this.#ems
      ? prf(hash, pms, "extended master secret", this.#transcript(), 48)
      : prf(hash, pms, "master secret", cat(this.#clientRandom, this.#random), 48);
    this.#ev.keylog?.(`CLIENT_RANDOM ${hex(this.#clientRandom)} ${hex(this.#master)}\n`);
    this.#makeKeys12();
    this.#state = this.peerCerts.length ? "cv12" : "ccs12";
  }
  #clientFinished12(body: Uint8Array, raw: Uint8Array): void {
    const hash = this.suite!.hash;
    const want = prf(hash, this.#master!, "client finished", this.#transcript(), 12);
    if (!equal(want, body)) fail("digest check failed", ALERT.decryptError);
    this.peerFinished = body.slice();
    this.#add(raw);
    if (this.resumed) { this.#state = "open"; this.#ev.handshake(); return; }
    // The session, as a ticket (NewSessionTicket comes before our ChangeCipherSpec) and for the program's store.
    const session = (): Uint8Array => encodeSession({
      version: 0x0303, suite: this.suite!.id, created: Date.now(), lifetime: this.#lifetime(), secret: this.#master!, ems: this.#ems, ageAdd: 0,
      ticket: new Uint8Array(0), sid: this.#sid12, servername: this.servername ?? "", alpn: "", peer: this.peerChain,
    });
    if (this.#ticket12) this.#send(4, cat(u32(this.#lifetime()), vec16(this.#o.tickets!()!.seal(session()))));
    this.#record(20, u8(1));
    this.#w = this.#keys12!.s;
    const fin = prf(hash, this.#master!, "server finished", this.#transcript(), 12);
    this.finished = fin;
    this.#send(20, fin);
    this.#state = "open";
    if (this.#sid12.length) this.#o.sessions?.store(this.#sid12, session());
    this.#ev.handshake();
  }

  // -- the client's certificate --
  #clientCertificate(r: Reader, raw: Uint8Array, tls13: boolean): void {
    if (tls13) { const ctx = r.vec8(); if (ctx.length) fail("decode error", ALERT.decodeError); }
    const list = new Reader(r.vec24());
    r.end();
    const ders: Uint8Array[] = [];
    while (list.left) { ders.push(list.vec24().slice()); if (tls13) list.vec16(); }
    const certs: Cert[] = [];
    for (const d of ders) {
      try { certs.push(parseCert(d)); } catch (e) { if (e instanceof CertError) fail("bad certificate", ALERT.badCertificate); throw e; }
    }
    this.peerChain = ders;
    this.peerCerts = certs;
    this.#add(raw);
    this.#state = tls13 ? (certs.length ? "c-cv" : "c-fin") : "cke";
  }
  #clientCertVerify(r: Reader, tls13: boolean): void {
    const scheme = r.u16(), sig = r.vec16();
    r.end();
    const data = tls13 ? cat(new Uint8Array(64).fill(0x20), ascii("TLS 1.3, client CertificateVerify"), u8(0), this.#transcript()) : cat(...this.#all);
    const s = S.schemeById(scheme);
    if (!s || (tls13 && s.kind === "rsa-pkcs1")) fail("wrong signature type", ALERT.illegalParameter);
    let key: KeyObject;
    try { key = publicKeyOf(this.peerCerts[0]!); } catch { fail("bad certificate", ALERT.badCertificate); return; }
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

  // -- keys --
  #sign(scheme: number, data: Uint8Array): Uint8Array {
    const s = S.schemeById(scheme)!, key = this.identity!.key;
    const opts = s.kind === "ecdsa" || s.kind === "ed25519" ? key : { key, padding: s.kind === "rsa-pkcs1" ? 1 : 6, saltLength: -1 };
    return signDigest(s.hash, data, opts);
  }
  #makeShare(g: number): void {
    if (g === 0x001d) { const priv = randomBytes(32); this.#share = { priv, pub: x25519Base(priv) }; return; }
    const c = GROUPS[g]!.curve!;
    const d = ec.generate(c);
    this.#share = { priv: d, pub: encodePoint(c, ec.publicOf(c, d)) };
  }
  #agree(g: number, peer: Uint8Array): Uint8Array {
    if (!this.#share) this.#makeShare(g);
    if (g === 0x001d) {
      if (peer.length !== 32) fail("bad ecpoint", ALERT.illegalParameter);
      const z = x25519(this.#share!.priv as Uint8Array, peer);
      if (z.every((x) => x === 0)) fail("bad ecpoint", ALERT.illegalParameter);
      return z;
    }
    const c = GROUPS[g]!.curve!;
    if (peer[0] !== 4) fail("bad ecpoint", ALERT.illegalParameter);
    const Q = decodePoint(c, peer);
    if (!Q) fail("bad ecpoint", ALERT.illegalParameter);
    return ec.shared(c, this.#share!.priv as bigint, Q!);
  }
}
