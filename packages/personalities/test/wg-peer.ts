// A WireGuard peer for tests (ADR 0114), in Node: the responder's side of the handshake (Noise IKpsk2, as the
// WireGuard paper and wireguard.com/protocol give it) on Node's OpenSSL (X25519, ChaCha20-Poly1305) and a BLAKE2s of
// its own (RFC 7693: Node has no keyed BLAKE2s, which mac1 is), so a different implementation from tunneld's; and
// inside the tunnel at `inner` and `inner6` (or at any address, as an exit to the internet would, with `exit`) the least
// of IPv4 and IPv6: ICMP and ICMPv6 echo, a UDP echo and a TCP echo on port 7 (in order only, sent again from the first
// byte not acknowledged after 300 ms), and DNS on port 53 answering the A records in `names` and the AAAA records in
// `names6`; and on port 80 a small HTTP/1.1 server (`#http`: connections kept, a redirect, a gzip body, a body echoed). A port may be handed to a server of this machine
// (`bridges`), and connections made into the initiator from any address, as from the internet (`dial`).
// Test code only.
import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, randomBytes } from "node:crypto";
import { createSocket, type Socket } from "node:dgram";
import { connect, type Socket as TcpSocket } from "node:net";
import { gzipSync } from "node:zlib";

// ---- BLAKE2s (RFC 7693), HMAC and the KDF over it -------------------------------------------------

const IV = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
const SIGMA = [[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3], [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4], [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8], [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13], [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9], [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11], [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10], [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5], [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0]];
const rotr = (x: number, n: number) => ((x >>> n) | (x << (32 - n))) >>> 0;

/** BLAKE2s with an `outLen`-byte result, keyed if `key` is not empty. */
export function blake2s(outLen: number, key: Uint8Array, data: Uint8Array): Uint8Array {
  const h = IV.slice();
  h[0] = (h[0]! ^ 0x01010000 ^ (key.length << 8) ^ outLen) >>> 0;
  const input = key.length ? Buffer.concat([Buffer.alloc(64, 0).fill(Buffer.from(key), 0, key.length), data]) : Buffer.from(data);
  const blocks = Math.max(1, Math.ceil(input.length / 64));
  for (let b = 0; b < blocks; b++) {
    const last = b === blocks - 1;
    const block = Buffer.alloc(64);
    input.copy(block, 0, b * 64, Math.min(input.length, b * 64 + 64));
    const m = Array.from({ length: 16 }, (_, i) => block.readUInt32LE(i * 4));
    const t = last ? input.length : (b + 1) * 64;
    const v = [...h, ...IV];
    v[12] = (v[12]! ^ t) >>> 0;
    if (last) v[14] = ~v[14]! >>> 0;
    const g = (a: number, bb: number, c: number, d: number, x: number, y: number) => {
      v[a] = (v[a]! + v[bb]! + x) >>> 0; v[d] = rotr(v[d]! ^ v[a]!, 16);
      v[c] = (v[c]! + v[d]!) >>> 0; v[bb] = rotr(v[bb]! ^ v[c]!, 12);
      v[a] = (v[a]! + v[bb]! + y) >>> 0; v[d] = rotr(v[d]! ^ v[a]!, 8);
      v[c] = (v[c]! + v[d]!) >>> 0; v[bb] = rotr(v[bb]! ^ v[c]!, 7);
    };
    for (const s of SIGMA) {
      g(0, 4, 8, 12, m[s[0]!]!, m[s[1]!]!); g(1, 5, 9, 13, m[s[2]!]!, m[s[3]!]!); g(2, 6, 10, 14, m[s[4]!]!, m[s[5]!]!); g(3, 7, 11, 15, m[s[6]!]!, m[s[7]!]!);
      g(0, 5, 10, 15, m[s[8]!]!, m[s[9]!]!); g(1, 6, 11, 12, m[s[10]!]!, m[s[11]!]!); g(2, 7, 8, 13, m[s[12]!]!, m[s[13]!]!); g(3, 4, 9, 14, m[s[14]!]!, m[s[15]!]!);
    }
    for (let i = 0; i < 8; i++) h[i] = (h[i]! ^ v[i]! ^ v[i + 8]!) >>> 0;
  }
  const out = Buffer.alloc(32);
  h.forEach((w, i) => out.writeUInt32LE(w, i * 4));
  return out.subarray(0, outLen);
}

const cat = (...p: Uint8Array[]) => Buffer.concat(p);
const HASH = (...p: Uint8Array[]) => new Uint8Array(createHash("blake2s256").update(cat(...p)).digest());
const MAC = (key: Uint8Array, data: Uint8Array) => blake2s(16, key, data);
function HMAC(key: Uint8Array, data: Uint8Array): Uint8Array {
  const k = Buffer.alloc(64);
  Buffer.from(key).copy(k);
  const pad = (c: number) => Buffer.from(k.map((b) => b ^ c));
  return HASH(pad(0x5c), HASH(pad(0x36), data));
}
function KDF(n: number, key: Uint8Array, input: Uint8Array): Uint8Array[] {
  const t0 = HMAC(key, input);
  const out: Uint8Array[] = [];
  let prev: Uint8Array = new Uint8Array(0);
  for (let i = 1; i <= n; i++) { prev = HMAC(t0, cat(prev, Uint8Array.of(i))); out.push(prev); }
  return out;
}

// ---- X25519 and the AEAD, Node's ---------------------------------------------------------------

export interface KeyPair { privateKey: Uint8Array; publicKey: Uint8Array }
export function keyPair(): KeyPair {
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  return { privateKey: Buffer.from(privateKey.export({ format: "jwk" }).d!, "base64url"), publicKey: Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url") };
}
function DH(priv: Uint8Array, pub: Uint8Array): Uint8Array {
  const privateKey = createPrivateKey({ key: cat(Buffer.from("302e020100300506032b656e04220420", "hex"), priv), format: "der", type: "pkcs8" });
  const publicKey = createPublicKey({ key: cat(Buffer.from("302a300506032b656e032100", "hex"), pub), format: "der", type: "spki" });
  return new Uint8Array(diffieHellman({ privateKey, publicKey }));
}
const nonce = (counter: bigint) => { const n = Buffer.alloc(12); n.writeBigUInt64LE(counter, 4); return n; };
function seal(key: Uint8Array, counter: bigint, plain: Uint8Array, ad: Uint8Array): Uint8Array {
  const c = createCipheriv("chacha20-poly1305", key, nonce(counter), { authTagLength: 16 });
  c.setAAD(ad, { plaintextLength: plain.length });
  return cat(c.update(plain), c.final(), c.getAuthTag());
}
function open(key: Uint8Array, counter: bigint, sealed: Uint8Array, ad: Uint8Array): Uint8Array | null {
  if (sealed.length < 16) return null;
  try {
    const d = createDecipheriv("chacha20-poly1305", key, nonce(counter), { authTagLength: 16 });
    d.setAAD(ad, { plaintextLength: sealed.length - 16 });
    d.setAuthTag(sealed.subarray(sealed.length - 16));
    return cat(d.update(sealed.subarray(0, sealed.length - 16)), d.final());
  } catch { return null; }
}

// ---- The peer ----------------------------------------------------------------------------------

const CONSTRUCTION = new TextEncoder().encode("Noise_IKpsk2_25519_ChaChaPoly_BLAKE2s");
const IDENTIFIER = new TextEncoder().encode("WireGuard v1 zx2c4 Jason@zx2c4.com");
const LABEL_MAC1 = new TextEncoder().encode("mac1----");

interface Session { local: number; remote: number; send: Uint8Array; recv: Uint8Array; sent: bigint; confirmed: boolean }
interface Tcb { rport: number; rcvNxt: number; dataStart: number; sndNxt: number; sndWnd: number; shift: number; buf: Buffer; store: Buffer; finRecv: boolean; finSeq: number | null; progress: number; self: Uint8Array; lport: number; asked: Buffer; socket?: TcpSocket; ended?: boolean; dialled?: Dialled }
/** A connection made into the initiator: what came back, and how it stands. */
export interface Dialled { state: "asked" | "open" | "refused" | "closed"; text: string; write(data: string): void; end(): void }

const seqLt = (a: number, b: number) => ((a - b) | 0) < 0;
/** Data received, put after what waits to be echoed: in the room after it, else in a new store twice the size (not a copy of all of it each time). */
function append(t: Tcb, data: Uint8Array): void {
  const start = t.buf.length ? t.buf.byteOffset - t.store.byteOffset : 0, end = start + t.buf.length;
  if (end + data.length <= t.store.length) {
    t.store.set(data, end);
    t.buf = t.store.subarray(start, end + data.length);
    return;
  }
  const store = Buffer.allocUnsafe(Math.max(2 * (t.buf.length + data.length), 1 << 19));
  t.buf.copy(store);
  store.set(data, t.buf.length);
  t.store = store;
  t.buf = store.subarray(0, t.buf.length + data.length);
}
function checksum(...parts: Uint8Array[]): number {
  const b = cat(...parts);
  let sum = 0;
  for (let i = 0; i + 1 < b.length; i += 2) sum += (b[i]! << 8) | b[i + 1]!;
  if (b.length & 1) sum += b[b.length - 1]! << 8;
  while (sum >> 16) sum = (sum & 0xffff) + (sum >> 16);
  return ~sum & 0xffff;
}

export class WgPeer {
  readonly keys = keyPair();
  readonly inner: Uint8Array;
  /** What it has seen: handshakes made, keepalives, echoes answered, TCP connections, and every inner destination. */
  readonly seen = { handshakes: 0, keepalives: 0, echoes: 0, connections: 0, datagrams: 0, destinations: new Set<string>(), destinations6: new Set<string>(), questions: [] as string[], largest: 0, requests: [] as string[] };
  /** The MTU inside the tunnel: what it sends larger is cut into IPv4 fragments (and fragments it receives are put together). */
  mtu = 1420;
  readonly #fragments = new Map<number, { parts: Map<number, Buffer>; end: number }>();
  /** Whether it answers nothing at all, as an endpoint out of reach. */
  silent = false;
  /** Whether it answers at any address, not only at `inner`. */
  exit = false;
  /** The names its DNS answers, with their IPv4 addresses. */
  readonly names = new Map<string, string>();
  /** The names its DNS answers with IPv6 addresses (as 16 bytes). */
  readonly names6 = new Map<string, Uint8Array>();
  /** Its IPv6 address inside the tunnel, if it has one. */
  readonly inner6: Uint8Array | null;
  /** The address the packet being answered was sent to: the replies' source. */
  #self: Uint8Array = new Uint8Array(4);
  readonly #socket: Socket;
  readonly #host: string;
  /** The initiator's public key: whoever registers one (a VPN provider's server) sets it. */
  #initiator: Uint8Array;
  /** Ports inside the tunnel handed to a TCP server on this machine's loopback: the port there. */
  readonly bridges = new Map<number, number>();
  readonly #psk: Uint8Array;
  #sessions: Session[] = [];
  #to: { address: string; port: number } | null = null;
  readonly #tcbs = new Map<number, Tcb>();
  readonly #timer: ReturnType<typeof setInterval>;
  port = 0;

  /** `host`: the address its socket is bound to, 127.0.0.1 or (an endpoint reached by IPv6) ::1. */
  constructor(initiatorPublic: Uint8Array, inner: string, psk: Uint8Array = new Uint8Array(32), inner6: Uint8Array | null = null, host = "127.0.0.1") {
    this.#host = host;
    this.#initiator = initiatorPublic;
    this.#psk = psk;
    this.inner = Uint8Array.from(inner.split(".").map(Number));
    this.inner6 = inner6;
    this.#socket = createSocket(host.includes(":") ? "udp6" : "udp4");
    this.#socket.on("message", (m, from) => this.#packet(new Uint8Array(m), from));
    this.#timer = setInterval(() => this.#resend(), 100);
  }

  async start(): Promise<number> {
    // (Rejects where the machine has no such address: no IPv6 loopback, say.)
    await new Promise<void>((r, no) => { this.#socket.once("error", no); this.#socket.bind(0, this.#host, () => { this.#socket.off("error", no); r(); }); });
    this.port = this.#socket.address().port;
    return this.port;
  }
  close(): void { clearInterval(this.#timer); this.#socket.close(); }
  /** As if it had restarted: every session and connection forgotten (the keys and the port kept). */
  register(initiatorPublic: Uint8Array): void { this.#initiator = initiatorPublic; this.forget(); }
  forget(): void { this.#sessions = []; this.#tcbs.clear(); this.#to = null; }

  #packet(m: Uint8Array, from: { address: string; port: number }): void {
    if (this.silent) return;
    if (m[0] === 1 && m.length === 148) this.#initiation(m, from);
    else if (m[0] === 4 && m.length >= 32) this.#data(m, from);
  }

  #initiation(m: Uint8Array, from: { address: string; port: number }): void {
    if (Buffer.compare(MAC(HASH(LABEL_MAC1, this.keys.publicKey), m.subarray(0, 116)), m.subarray(116, 132)) !== 0) return;
    let C: Uint8Array | undefined = HASH(CONSTRUCTION);
    let H = HASH(HASH(C, IDENTIFIER), this.keys.publicKey);
    const ePub = m.subarray(8, 40);
    [C] = KDF(1, C!, ePub);
    H = HASH(H, ePub);
    let k: Uint8Array;
    [C, k] = KDF(2, C!, DH(this.keys.privateKey, ePub)) as [Uint8Array, Uint8Array];
    const sPub = open(k, 0n, m.subarray(40, 88), H);
    if (!sPub || Buffer.compare(sPub, this.#initiator) !== 0) return;
    H = HASH(H, m.subarray(40, 88));
    [C, k] = KDF(2, C, DH(this.keys.privateKey, sPub)) as [Uint8Array, Uint8Array];
    if (!open(k, 0n, m.subarray(88, 116), H)) return;
    H = HASH(H, m.subarray(88, 116));
    // The response.
    const e = keyPair();
    const local = randomBytes(4).readUInt32LE(0), remote = Buffer.from(m).readUInt32LE(4);
    [C] = KDF(1, C, e.publicKey);
    H = HASH(H, e.publicKey);
    [C] = KDF(1, C!, DH(e.privateKey, ePub));
    [C] = KDF(1, C!, DH(e.privateKey, sPub));
    const [C3, T, k3] = KDF(3, C!, this.#psk) as [Uint8Array, Uint8Array, Uint8Array];
    C = C3;
    k = k3;
    H = HASH(H, T);
    const empty = seal(k, 0n, new Uint8Array(0), H);
    const r = Buffer.alloc(92);
    r[0] = 2;
    r.writeUInt32LE(local, 4);
    r.writeUInt32LE(remote, 8);
    Buffer.from(e.publicKey).copy(r, 12);
    Buffer.from(empty).copy(r, 44);
    Buffer.from(MAC(HASH(LABEL_MAC1, this.#initiator), r.subarray(0, 60))).copy(r, 60);
    const [recv, send] = KDF(2, C, new Uint8Array(0)) as [Uint8Array, Uint8Array];
    this.#sessions = [{ local, remote, send, recv, sent: 0n, confirmed: false }, ...this.#sessions].slice(0, 3);
    this.seen.handshakes++;
    this.#socket.send(r, from.port, from.address);
  }

  #data(m: Uint8Array, from: { address: string; port: number }): void {
    const b = Buffer.from(m);
    const s = this.#sessions.find((x) => x.local === b.readUInt32LE(4));
    const plain = s && open(s.recv, b.readBigUInt64LE(8), m.subarray(16), new Uint8Array(0));
    if (!s || !plain) return;
    s.confirmed = true;
    this.#to = from;
    if (plain.length === 0) { this.seen.keepalives++; return; }
    this.#owed ||= Date.now();
    this.#ip(Buffer.from(plain));
  }

  /** Sends an IP packet to the initiator, through the newest confirmed session. */
  #send(packet: Uint8Array): void {
    const s = this.#sessions.find((x) => x.confirmed);
    if (!s || !this.#to) return;
    const padded = Buffer.alloc(Math.ceil(packet.length / 16) * 16);
    Buffer.from(packet).copy(padded);
    const head = Buffer.alloc(16);
    head[0] = 4;
    head.writeUInt32LE(s.remote, 4);
    head.writeBigUInt64LE(s.sent, 8);
    const out = cat(head, seal(s.send, s.sent++, padded, new Uint8Array(0)));
    this.#socket.send(out, this.#to.port, this.#to.address);
    this.#owed = 0;
  }
  /** When data came with nothing sent back since: WireGuard's passive keepalive goes 10 s after (as Linux's and wireguard-go's). */
  #owed = 0;

  /** An IP packet out, cut into fragments if it is larger than the MTU. */
  #out(p: Buffer): void {
    if (p.length <= this.mtu || p[0]! >> 4 === 6) { this.#send(p); return; }
    const body = p.subarray(20), step = (this.mtu - 20) & ~7, id = randomBytes(2).readUInt16BE(0);
    for (let at = 0; at < body.length; at += step) {
      const h = Buffer.from(p.subarray(0, 20)), piece = body.subarray(at, at + step);
      h.writeUInt16BE(20 + piece.length, 2);
      h.writeUInt16BE(id, 4);
      h.writeUInt16BE((at + step < body.length ? 0x2000 : 0) | (at >> 3), 6);
      h.writeUInt16BE(0, 10);
      h.writeUInt16BE(checksum(h), 10);
      this.#send(cat(h, piece));
    }
  }

  /** A fragment kept; the whole packet once every piece is in (by IP id; no timeouts: test code). */
  #reassemble(p: Buffer): Buffer | null {
    const flags = p.readUInt16BE(6), at = (flags & 0x1fff) * 8, id = p.readUInt16BE(4);
    const f = this.#fragments.get(id) ?? { parts: new Map<number, Buffer>(), end: -1 };
    this.#fragments.set(id, f);
    const piece = p.subarray(20, p.readUInt16BE(2));
    f.parts.set(at, Buffer.from(piece));
    if (!(flags & 0x2000)) f.end = at + piece.length;
    let have = 0;
    for (const b of f.parts.values()) have += b.length;
    if (f.end < 0 || have < f.end) return null;
    this.#fragments.delete(id);
    const body = Buffer.concat([...f.parts].sort((a, b) => a[0] - b[0]).map(([, b]) => b));
    const h = Buffer.from(p.subarray(0, 20));
    h.writeUInt16BE(20 + body.length, 2);
    h.writeUInt16BE(0, 6);
    return cat(h, body);
  }

  #ip(p: Buffer): void {
    if (p[0]! >> 4 === 6) { this.#ip6(p); return; }
    if (p[0]! >> 4 !== 4 || p.length < 20) return;
    this.seen.largest = Math.max(this.seen.largest, p.length);
    if (p.readUInt16BE(6) & 0x3fff) { const whole = this.#reassemble(p); if (!whole) return; p = whole; }
    const hl = (p[0]! & 15) * 4, total = p.readUInt16BE(2), proto = p[9]!;
    const src = p.subarray(12, 16), dst = p.subarray(16, 20);
    this.seen.destinations.add([...dst].join("."));
    if (!this.exit && Buffer.compare(dst, this.inner) !== 0) return;
    this.#self = Uint8Array.from(dst);
    this.#serve(proto, src, p.subarray(hl, total));
  }

  /** An IPv6 packet (no extension headers: test code), answered as IPv4's are. */
  #ip6(p: Buffer): void {
    if (p.length < 40) return;
    const proto = p[6]!, src = p.subarray(8, 24), dst = p.subarray(24, 40);
    this.seen.destinations6.add(Buffer.from(dst).toString("hex"));
    if (!this.exit && (!this.inner6 || Buffer.compare(dst, this.inner6) !== 0)) return;
    this.#self = Uint8Array.from(dst);
    this.#serve(proto === 58 ? 1 : proto, Uint8Array.from(src), p.subarray(40, 40 + p.readUInt16BE(4)));
  }

  /** What came to `#self` from `src`: ICMP (or ICMPv6, given as 1) echo, DNS, the UDP and TCP echoes. */
  #serve(proto: number, src: Uint8Array, body: Buffer): void {
    const v6 = src.length === 16;
    if (proto === 1 && body[0] === (v6 ? 128 : 8)) {
      const reply = Buffer.from(body);
      reply[0] = v6 ? 129 : 0;
      reply.writeUInt16BE(0, 2);
      if (!v6) reply.writeUInt16BE(checksum(reply), 2);
      this.seen.echoes++;
      this.#out(this.#ipv4(v6 ? 58 : 1, src, reply));
    } else if (proto === 17 && body.readUInt16BE(2) === 53) {
      this.#dns(src, body);
    } else if (proto === 17 && body.readUInt16BE(2) === 7) {
      this.seen.datagrams++;
      const u = Buffer.from(body.subarray(0, body.readUInt16BE(4)));
      u.writeUInt16BE(body.readUInt16BE(2), 0);
      u.writeUInt16BE(body.readUInt16BE(0), 2);
      u.writeUInt16BE(0, 6);
      this.#out(this.#ipv4(17, src, u));
    } else if (proto === 6) this.#tcp(src, body);
  }

  /** A DNS question answered: an A record from `names`, or "no such name". */
  #dns(src: Uint8Array, body: Buffer): void {
    const q = body.subarray(8);
    const labels: string[] = [];
    let at = 12;
    while (at < q.length && q[at]) { labels.push(q.subarray(at + 1, at + 1 + q[at]!).toString()); at += 1 + q[at]!; }
    const name = labels.join("."), question = q.subarray(12, at + 5), aaaa = q.readUInt16BE(at + 1) === 28;
    this.seen.questions.push(aaaa ? `${name} AAAA` : name);
    const v4 = this.names.get(name), v6 = this.names6.get(name), known = v4 !== undefined || v6 !== undefined;
    const ip = aaaa ? v6 : v4 && Uint8Array.from(v4.split(".").map(Number));
    const head = Buffer.alloc(12);
    q.copy(head, 0, 0, 2);
    head.writeUInt16BE(known ? 0x8180 : 0x8183, 2);
    head.writeUInt16BE(1, 4);
    head.writeUInt16BE(ip ? 1 : 0, 6);
    const answer = ip ? cat(Uint8Array.of(0xc0, 12, 0, aaaa ? 28 : 1, 0, 1, 0, 0, 0, 60, 0, ip.length), ip) : new Uint8Array(0);
    const dns = cat(head, question, answer);
    const u = Buffer.alloc(8);
    u.writeUInt16BE(53, 0);
    u.writeUInt16BE(body.readUInt16BE(0), 2);
    u.writeUInt16BE(8 + dns.length, 4);
    this.#send(this.#ipv4(17, src, cat(u, dns)));
  }

  /** An IP packet to `to`: IPv4's, or IPv6's for an IPv6 address (with its checksums over the pseudo-header). */
  #ipv4(proto: number, to: Uint8Array, body: Uint8Array, from: Uint8Array = this.#self): Buffer {
    if (to.length === 16) {
      const h = Buffer.alloc(40);
      h[0] = 0x60;
      h.writeUInt16BE(body.length, 4);
      h[6] = proto;
      h[7] = 64;
      Buffer.from(from).copy(h, 8);
      Buffer.from(to).copy(h, 24);
      const b = Buffer.from(body), at = proto === 6 ? 16 : proto === 17 ? 6 : 2;
      b.writeUInt16BE(0, at);
      b.writeUInt16BE(checksum(from, to, Uint8Array.of(0, 0, body.length >> 8, body.length & 0xff, 0, 0, 0, proto), b) || (proto === 17 ? 0xffff : 0), at);
      return cat(h, b);
    }
    const h = Buffer.alloc(20);
    h[0] = 0x45;
    h.writeUInt16BE(20 + body.length, 2);
    h[8] = 64;
    h[9] = proto;
    Buffer.from(from).copy(h, 12);
    Buffer.from(to).copy(h, 16);
    h.writeUInt16BE(checksum(h), 10);
    if (proto === 6 || proto === 17) {
      const pseudo = cat(from, to, Uint8Array.of(0, proto, body.length >> 8, body.length & 0xff));
      const b = Buffer.from(body);
      b.writeUInt16BE(checksum(pseudo, b) || (proto === 17 ? 0xffff : 0), proto === 6 ? 16 : 6);
      return cat(h, b);
    }
    return cat(h, body);
  }

  #segment(to: Uint8Array, t: Tcb, seq: number, flags: number, data: Uint8Array = new Uint8Array(0), options: Uint8Array = new Uint8Array(0)): void {
    const head = Buffer.alloc(20 + options.length);
    head.writeUInt16BE(t.lport, 0);
    head.writeUInt16BE(t.rport, 2);
    head.writeUInt32BE(seq >>> 0, 4);
    head.writeUInt32BE(t.rcvNxt >>> 0, 8);
    head[12] = ((20 + options.length) / 4) << 4;
    head[13] = flags | 0x10;
    head.writeUInt16BE(32767, 14); // (scaled by 3: 256 KiB)
    Buffer.from(options).copy(head, 20);
    this.#send(this.#ipv4(6, to, cat(head, data), t.self));
  }

  #key(t: { lport: number; rport: number }): number { return t.rport * 65536 + t.lport; }

  /** Connects from `from`:`fromPort` to the initiator's `to`:`port`, through the tunnel. */
  dial(from: string, fromPort: number, to: string, port: number): Dialled {
    const v4 = (a: string) => Uint8Array.from(a.split(".").map(Number)), dst = v4(to);
    const iss = randomBytes(4).readUInt32BE(0);
    const t: Tcb = { rport: port, lport: fromPort, rcvNxt: 0, dataStart: (iss + 1) >>> 0, sndNxt: (iss + 1) >>> 0, sndWnd: 0, shift: 0, buf: Buffer.alloc(0), store: Buffer.alloc(0), finRecv: false, finSeq: null, progress: Date.now(), self: v4(from), asked: Buffer.alloc(0) };
    const d: Dialled = { state: "asked", text: "", write: (data) => { append(t, Buffer.from(data)); this.#push(dst, t); }, end: () => { t.ended = true; this.#push(dst, t); } };
    t.dialled = d;
    this.#tcbs.set(this.#key(t), t);
    this.#peerAddress.set(this.#key(t), dst);
    const syn = Buffer.alloc(20);
    syn.writeUInt16BE(fromPort, 0);
    syn.writeUInt16BE(port, 2);
    syn.writeUInt32BE(iss, 4);
    syn[12] = 5 << 4;
    syn[13] = 0x02;
    syn.writeUInt16BE(32767, 14);
    this.#send(this.#ipv4(6, dst, syn, t.self));
    return d;
  }

  /** Sends what the window allows, and the FIN once everything is sent. */
  #push(to: Uint8Array, t: Tcb): void {
    for (;;) {
      const sent = (t.sndNxt - t.dataStart) | 0, inFlight = sent;
      if (sent >= t.buf.length || inFlight >= t.sndWnd) break;
      const n = Math.min(1380, t.buf.length - sent, t.sndWnd - inFlight);
      this.#segment(to, t, t.sndNxt, 0x08, t.buf.subarray(sent, sent + n));
      t.sndNxt = (t.sndNxt + n) >>> 0;
    }
    if ((t.socket || t.dialled ? t.ended : t.finRecv) && t.finSeq === null && ((t.sndNxt - t.dataStart) | 0) === t.buf.length) {
      t.finSeq = t.sndNxt;
      this.#segment(to, t, t.sndNxt, 0x01);
      t.sndNxt = (t.sndNxt + 1) >>> 0;
    }
  }

  #tcp(src: Uint8Array, s: Buffer): void {
    const rport = s.readUInt16BE(0), seq = s.readUInt32BE(4), ack = s.readUInt32BE(8), off = (s[12]! >> 4) * 4, flags = s[13]!, win = s.readUInt16BE(14);
    const data = s.subarray(off);
    const lport = s.readUInt16BE(2), key = this.#key({ lport, rport });
    if (flags & 0x04) {
      const gone = this.#tcbs.get(key);
      if (gone?.dialled) gone.dialled.state = gone.dialled.state === "asked" ? "refused" : "closed";
      gone?.socket?.destroy();
      this.#tcbs.delete(key);
      return;
    }
    const dialled = this.#tcbs.get(key)?.dialled, bridge = this.bridges.get(lport);
    if (dialled && flags & 0x02) {
      const t = this.#tcbs.get(key)!;
      t.rcvNxt = (seq + 1) >>> 0;
      t.sndWnd = win;
      dialled.state = "open";
      this.#segment(src, t, t.sndNxt, 0);
      this.#push(src, t);
      return;
    }
    if (lport !== 7 && lport !== 80 && !dialled && bridge === undefined) {
      // Nothing listens there: refused (RST and ACK).
      const head = Buffer.alloc(20);
      head.writeUInt16BE(s.readUInt16BE(2), 0);
      head.writeUInt16BE(rport, 2);
      head.writeUInt32BE((seq + data.length + (flags & 0x02 ? 1 : 0)) >>> 0, 8);
      head[12] = 5 << 4;
      head[13] = 0x14;
      this.#send(this.#ipv4(6, src, head));
      return;
    }
    if (flags & 0x02) {
      let shift = -1;
      for (let i = 20; i < off;) {
        const kind = s[i]!;
        if (kind === 0) break;
        if (kind === 1) { i++; continue; }
        if (kind === 3) shift = s[i + 2]!;
        i += s[i + 1]! || 1;
      }
      const iss = randomBytes(4).readUInt32BE(0);
      const t: Tcb = { rport, rcvNxt: (seq + 1) >>> 0, dataStart: (iss + 1) >>> 0, sndNxt: (iss + 1) >>> 0, sndWnd: win, shift: Math.max(shift, 0), buf: Buffer.alloc(0), store: Buffer.alloc(0), finRecv: false, finSeq: null, progress: Date.now(), self: this.#self, lport, asked: Buffer.alloc(0) };
      this.#tcbs.set(key, t);
      if (bridge !== undefined) {
        const to = Uint8Array.from(src);
        t.socket = connect(bridge, "127.0.0.1");
        t.socket.on("data", (d: Buffer) => { append(t, d); this.#push(to, t); });
        t.socket.on("close", () => { t.ended = true; this.#push(to, t); });
        t.socket.on("error", () => {});
      }
      this.seen.connections++;
      this.#segment(src, t, iss, 0x02, new Uint8Array(0), shift >= 0 ? Uint8Array.of(2, 4, 1380 >> 8, 1380 & 0xff, 1, 3, 3, 3) : Uint8Array.of(2, 4, 1380 >> 8, 1380 & 0xff));
      return;
    }
    const t = this.#tcbs.get(key);
    if (!t) return;
    t.sndWnd = win << t.shift;
    if (seqLt(t.dataStart, ack)) {
      const n = Math.min((ack - t.dataStart) | 0, t.buf.length);
      t.buf = t.buf.subarray(n);
      t.dataStart = (t.dataStart + n) >>> 0;
      t.progress = Date.now();
      if (t.finSeq !== null && ack === ((t.finSeq + 1) >>> 0)) {
        if (t.finRecv) { this.#tcbs.delete(key); return; }
        t.dataStart = t.sndNxt; // (The other way is still open: what comes on it is taken.)
      }
    }
    let ackNow = false;
    if (data.length || flags & 0x01) {
      ackNow = true;
      if (seq === t.rcvNxt) {
        if (t.socket) t.socket.write(data);
        else if (dialled) dialled.text += Buffer.from(data).toString();
        else if (lport === 80) this.#http(t, data);
        else append(t, data);
        t.rcvNxt = (t.rcvNxt + data.length) >>> 0;
        if (flags & 0x01) { t.rcvNxt = (t.rcvNxt + 1) >>> 0; t.finRecv = true; t.socket?.end(); if (dialled) dialled.state = "closed"; }
      }
    }
    const before = t.sndNxt;
    this.#push(src, t);
    if (ackNow && before === t.sndNxt) this.#segment(src, t, t.sndNxt, 0);
    this.#peerAddress.set(key, src);
  }
  readonly #peerAddress = new Map<number, Uint8Array>();

  /**
   * What came to port 80: each whole request answered, on a connection kept for the next (`seen.requests`: the
   * connection's port, the method, the path and the Host). `/redirect?to=<url>` is a 302 to there, `/gzip` a body sent
   * gzipped, `/echo` the request's body back, `/big` 300,000 bytes, `/never` nothing at all; anything else a line naming the Host and the path.
   */
  #http(t: Tcb, data: Uint8Array): void {
    t.asked = Buffer.concat([t.asked, data]);
    for (;;) {
      const end = t.asked.indexOf("\r\n\r\n");
      if (end < 0) return;
      const [first = "", ...lines] = t.asked.subarray(0, end).toString("latin1").split("\r\n");
      const headers = new Map(lines.map((l) => [l.slice(0, l.indexOf(":")).toLowerCase(), l.slice(l.indexOf(":") + 1).trim()] as [string, string]));
      const length = Number(headers.get("content-length") ?? 0);
      if (t.asked.length < end + 4 + length) return;
      const sent = t.asked.subarray(end + 4, end + 4 + length);
      t.asked = t.asked.subarray(end + 4 + length);
      const [method = "", target = "/"] = first.split(" ");
      const url = new URL(target, "http://peer");
      this.seen.requests.push(`${t.rport} ${method} ${target} ${headers.get("host")}`);
      let status = "200 OK", body: Uint8Array = Buffer.from(`hello from ${headers.get("host")}${url.pathname} (${headers.get("user-agent")}; ${headers.get("accept-encoding")}; ${[...headers.keys()].sort().join(",")})\n`);
      const extra = ["Set-Cookie: seen=1", "X-Peer: wg"];
      if (url.pathname === "/redirect") { status = "302 Found"; extra.push(`Location: ${url.searchParams.get("to")}`); body = Buffer.from("elsewhere\n"); }
      else if (url.pathname === "/gzip") { extra.push("Content-Encoding: gzip"); body = gzipSync(Buffer.from("squeezed ".repeat(1000))); }
      else if (url.pathname === "/echo") { extra.push(`X-Method: ${method}`, `X-Type: ${headers.get("content-type") ?? "none"}`); body = sent; }
      else if (url.pathname === "/never") continue;
      else if (url.pathname === "/big") body = Buffer.alloc(300_000, 0x62);
      append(t, cat(Buffer.from(`HTTP/1.1 ${status}\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\n${extra.join("\r\n")}\r\n\r\n`), method === "HEAD" ? new Uint8Array(0) : body));
    }
  }

  /** Anything sent and not acknowledged for 300 ms is sent again from the first byte not acknowledged. */
  #resend(): void {
    if (this.#owed && Date.now() - this.#owed >= 10_000) this.#send(new Uint8Array(0));
    for (const [key, t] of this.#tcbs) {
      if (t.sndNxt === t.dataStart || Date.now() - t.progress < 300) continue;
      t.sndNxt = t.dataStart;
      if (t.finSeq !== null && t.buf.length === 0) t.finSeq = null;
      t.progress = Date.now();
      this.#push(this.#peerAddress.get(key)!, t);
    }
  }
}
