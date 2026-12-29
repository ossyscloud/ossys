// A relay written from tools/ossys-netd/PROTOCOL.md, in the same Node process as the kernel: it serves the Net
// module through an in-memory stand-in for a WebSocket, and makes real TCP and UDP connections on this machine.
// For tests (the default) names come from a table and echoes are pretended (Node cannot send ICMP), with a round
// trip and TTL the tests can check, and every frame is noted. For the `ossys` command (`system`, packages/cli)
// names are the machine's own (node:dns), there are no echoes (no "icmp": `ping` then times HTTPS round trips),
// datagram sockets are bound on every address, and nothing is noted. Programs' WebSockets are opened
// with Node's own WebSocket, which takes headers. Its `port()` is also the browser's way out in tests: a WebSocket
// to anything but a relay's address (a path starting /ossys-) is Node's own, as the browser-only tier's would be the browser's.
import { createSocket, type Socket as UdpSocket } from "node:dgram";
import { lookup } from "node:dns/promises";
import { connect, type Socket as TcpSocket } from "node:net";
import type { NetPort, WebSocketLike } from "@ossys/kernel";

const utf8 = new TextEncoder();
const text = new TextDecoder();

export const WINDOW = 262144;

function frame(op: number, stream: number, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
  const out = new Uint8Array(5 + payload.length);
  out[0] = op;
  new DataView(out.buffer).setUint32(1, stream, true);
  out.set(payload, 5);
  return out;
}
const u16 = (n: number) => Uint8Array.of(n & 0xff, n >> 8);
const u32 = (n: number) => Uint8Array.of(n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, n >>> 24);
const cat = (...p: Uint8Array[]) => { const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0)); let a = 0; for (const x of p) { o.set(x, a); a += x.length; } return o; };
function addr(ip: string): Uint8Array {
  if (ip.includes(":")) {
    const out = new Uint8Array(17);
    out[0] = 6;
    const [h, t = ""] = ip.split("::");
    const hs = h ? h.split(":") : [], ts = t ? t.split(":") : [];
    const words = [...hs, ...new Array(8 - hs.length - ts.length).fill("0"), ...ts].map((w) => Number.parseInt(w, 16));
    words.forEach((w, i) => { out[1 + i * 2] = w >> 8; out[2 + i * 2] = w & 0xff; });
    return out;
  }
  return Uint8Array.of(4, ...ip.split(".").map(Number));
}
function readAddr(b: Uint8Array, at: number): { host: string; end: number } {
  if (b[at] === 4) return { host: [...b.subarray(at + 1, at + 5)].join("."), end: at + 5 };
  if (b[at] === 6) {
    const w = Array.from({ length: 8 }, (_, i) => ((b[at + 1 + i * 2]! << 8) | b[at + 2 + i * 2]!).toString(16));
    return { host: w.join(":"), end: at + 17 };
  }
  const len = b[at + 1]!;
  return { host: text.decode(b.subarray(at + 2, at + 2 + len)), end: at + 2 + len };
}

interface Tcp { kind: "tcp"; sock: TcpSocket; credit: number; window: number; held: Buffer[]; owed: number }
interface Udp { kind: "udp"; sock: UdpSocket }
/** A program's WebSocket, opened here. `held`: pieces (and, last, the close) waiting for credit; `out`: a message from OSSys being put together. */
interface Ws { kind: "ws"; sock: WebSocket; credit: number; window: number; owed: number; held: (Uint8Array | { code: number; reason: string; clean: boolean })[]; out: Uint8Array[]; outBinary: boolean }

/** One WebSocket connection to the relay, as the relay sees it. */
class Session {
  readonly relay: NodeRelay;
  readonly #toClient: (b: Uint8Array) => void;
  readonly #close: () => void;
  welcomed = false;
  readonly streams = new Map<number, Tcp | Udp | Ws>();
  /** Connections being made, which count as streams, as they do at ossys-netd. */
  #opening = 0;
  constructor(relay: NodeRelay, toClient: (b: Uint8Array) => void, close: () => void) {
    this.relay = relay;
    this.#toClient = toClient;
    this.#close = close;
  }
  send(op: number, stream: number, payload?: Uint8Array) { if (!this.relay.system) this.relay.sent.push({ op, stream, size: payload?.length ?? 0 }); this.#toClient(frame(op, stream, payload)); }
  error(stream: number, code: number, message: string) { this.send(0x8f, stream, cat(u16(code), utf8.encode(message))); }

  receive(b: Uint8Array): void {
    const op = b[0]!, stream = new DataView(b.buffer, b.byteOffset).getUint32(1, true), p = b.subarray(5);
    if (!this.relay.system) this.relay.received.push({ op, stream, size: p.length });
    const v = new DataView(p.buffer, p.byteOffset, p.byteLength);
    if (!this.welcomed) {
      if (op !== 0x01 || p[0] !== 1 || text.decode(p.subarray(1)) !== this.relay.token) { this.error(0, 9, "wrong token"); this.end(); return; }
      this.welcomed = true;
      this.send(0x81, 0, utf8.encode(JSON.stringify({ version: 1, name: this.relay.name, features: this.relay.features })));
      return;
    }
    const s = this.streams.get(stream);
    switch (op) {
      case 0x02: { // OPEN_TCP
        if (this.streams.size + this.#opening >= this.relay.maxStreams) { this.relay.refused++; this.error(stream, 11, "too many streams"); return; }
        this.#opening++;
        const port = v.getUint16(0, true);
        const host = readAddr(p, 2).host;
        const ip = this.relay.names[host]?.[0] ?? host;
        const sock = connect({ host: ip, port });
        const t: Tcp = { kind: "tcp", sock, credit: WINDOW, window: WINDOW, held: [], owed: 0 };
        let opened = false;
        sock.on("connect", () => {
          opened = true;
          this.#opening--;
          this.streams.set(stream, t);
          this.send(0x82, stream, cat(u16(sock.localPort ?? 0), addr(sock.localAddress ?? "0.0.0.0")));
        });
        sock.on("data", (d: Buffer) => { t.held.push(d); this.#flush(stream, t); });
        sock.on("end", () => { t.held.push(Buffer.alloc(0)); this.#flush(stream, t); });
        sock.on("error", (e: NodeJS.ErrnoException) => {
          if (!opened) { this.#opening--; this.error(stream, e.code === "ECONNREFUSED" ? 1 : 13, e.message); return; }
          if (this.streams.get(stream) === t) { this.streams.delete(stream); this.send(0x85, stream, u16(5)); }
        });
        return;
      }
      case 0x03: { // OPEN_UDP
        const sock = createSocket(p[2] === 6 ? "udp6" : "udp4");
        sock.on("error", (e: NodeJS.ErrnoException) => this.error(stream, e.code === "EADDRINUSE" ? 12 : 13, e.message));
        sock.bind(v.getUint16(0, true), this.relay.system ? (p[2] === 6 ? "::" : "0.0.0.0") : p[2] === 6 ? "::1" : "127.0.0.1", () => {
          this.streams.set(stream, { kind: "udp", sock });
          this.send(0x82, stream, cat(u16(sock.address().port), addr(sock.address().address)));
        });
        sock.on("message", (m, from) => this.send(0x84, stream, cat(u16(from.port), addr(from.address), m)));
        return;
      }
      case 0x0a: { // OPEN_WS
        if (!this.relay.features.includes("websocket")) { this.error(stream, 10, "no websocket"); return; }
        let ask: { url: string; protocols: string[]; headers: [string, string][] };
        try { ask = JSON.parse(text.decode(p)) as typeof ask; } catch { this.error(stream, 8, "bad OPEN_WS"); return; }
        this.relay.wsOpened.push(ask);
        let sock: WebSocket;
        try { sock = new WebSocket(ask.url, { protocols: ask.protocols, headers: Object.fromEntries(ask.headers) } as unknown as string[]); } catch (e) { this.error(stream, 8, String(e)); return; }
        sock.binaryType = "arraybuffer";
        const w: Ws = { kind: "ws", sock, credit: WINDOW, window: WINDOW, owed: 0, held: [], out: [], outBinary: false };
        let opened = false;
        sock.onopen = () => {
          opened = true;
          this.streams.set(stream, w);
          this.send(0x8a, stream, utf8.encode(JSON.stringify({ protocol: sock.protocol, extensions: sock.extensions })));
        };
        sock.onmessage = (e: MessageEvent) => {
          const binary = typeof e.data !== "string";
          const data = binary ? new Uint8Array(e.data as ArrayBuffer) : utf8.encode(e.data as string);
          for (let at = 0; at === 0 || at < data.length; at += 65535) {
            w.held.push(cat(Uint8Array.of((binary ? 1 : 0) | (at + 65535 < data.length ? 2 : 0)), data.subarray(at, at + 65535)));
          }
          this.#flushWs(stream, w);
        };
        sock.onclose = (e: CloseEvent) => {
          if (!opened) { this.error(stream, 1, `the WebSocket could not be opened (${e.code})`); return; }
          w.held.push({ code: e.code, reason: e.reason, clean: e.wasClean });
          this.#flushWs(stream, w);
        };
        sock.onerror = () => {};
        return;
      }
      case 0x0b: // WS_CLOSE
        if (s?.kind === "ws") { try { s.sock.close(v.getUint16(0, true), text.decode(p.subarray(2))); } catch { s.sock.close(); } }
        return;
      case 0x04: // DATA
        if (s?.kind === "ws") {
          s.window -= p.length;
          if (s.window < 0) { this.streams.delete(stream); s.sock.close(); this.send(0x85, stream, u16(8)); return; }
          if (!s.out.length) s.outBinary = (p[0]! & 1) !== 0;
          s.out.push(p.slice(1));
          if (!(p[0]! & 2)) {
            const whole = cat(...s.out.splice(0));
            s.sock.send(s.outBinary ? whole : text.decode(whole));
          }
          // Credit back as a server takes the bytes (unless a test holds it, as a server that reads nothing would).
          s.owed += p.length;
          if (!this.relay.wsHold && (s.owed >= 32768 || s.window < 32768)) { s.window += s.owed; this.send(0x87, stream, u32(s.owed)); s.owed = 0; }
          return;
        }
        if (s?.kind === "tcp") {
          s.window -= p.length;
          if (s.window < 0) { this.streams.delete(stream); s.sock.destroy(); this.send(0x85, stream, u16(8)); return; }
          const n = p.length;
          s.sock.write(Buffer.from(p), () => {
            // Credit back once the bytes are with the operating system, in steps of 32 KiB at least.
            s.owed += n;
            if (s.owed >= 32768 || s.window + s.owed >= WINDOW) { s.window += s.owed; this.send(0x87, stream, u32(s.owed)); s.owed = 0; }
          });
        } else if (s?.kind === "udp") {
          const to = readAddr(p, 2);
          s.sock.send(p.subarray(to.end), v.getUint16(0, true), this.relay.names[to.host]?.[0] ?? to.host);
        }
        return;
      case 0x05: // CLOSE
        if (!s) return;
        this.streams.delete(stream);
        if (s.kind === "tcp") s.sock.destroy(); else s.sock.close();
        this.send(0x85, stream, u16(0));
        return;
      case 0x06: if (s?.kind === "tcp") s.sock.end(); return;
      case 0x07:
        if (s?.kind === "tcp") { s.credit += v.getUint32(0, true); this.#flush(stream, s); }
        else if (s?.kind === "ws") { s.credit += v.getUint32(0, true); this.#flushWs(stream, s); }
        return;
      case 0x08: { // RESOLVE
        const name = text.decode(p.subarray(1));
        if (this.relay.system) {
          void lookup(name, { all: true, family: p[0] === 4 ? 4 : p[0] === 6 ? 6 : 0 }).then(
            (all) => all.length ? this.send(0x88, stream, cat(Uint8Array.of(Math.min(all.length, 255)), ...all.slice(0, 255).map((a) => addr(a.address)))) : this.error(stream, 6, `${name} does not resolve`),
            (e: NodeJS.ErrnoException) => this.error(stream, 6, `${name} does not resolve (${e.code ?? e.message})`));
          return;
        }
        const found = (this.relay.names[name] ?? []).filter((a) => p[0] === 0 || (p[0] === 6) === a.includes(":"));
        setTimeout(() => {
          if (!found.length) this.error(stream, 6, `${name} does not resolve`);
          else this.send(0x88, stream, cat(Uint8Array.of(found.length), ...found.map(addr)));
        }, this.relay.resolveDelayMs);
        return;
      }
      case 0x09: { // ECHO
        const target = readAddr(p, 0);
        if (!this.relay.features.includes("icmp")) { this.error(stream, 10, "no icmp"); return; }
        const ip = this.relay.names[target.host]?.[0] ?? target.host;
        this.relay.echoes.push({ host: target.host, sequence: v.getUint16(target.end + 2, true), size: v.getUint16(target.end + 4, true) });
        if (this.relay.echoLost) return;
        setTimeout(() => this.send(0x89, stream, cat(u32(this.relay.echoMicros), Uint8Array.of(57), addr(this.relay.echoFrom ?? ip))), 2);
        return;
      }
    }
  }

  /** Sends what the socket has read, as far as credit allows; stops reading from it when there is none. */
  #flush(stream: number, t: Tcp): void {
    while (t.held.length && this.streams.get(stream) === t) {
      const first = t.held[0]!;
      if (first.length === 0) { t.held.shift(); this.send(0x86, stream); continue; }
      if (t.credit <= 0) break;
      const n = Math.min(first.length, t.credit, 65536);
      this.send(0x84, stream, first.subarray(0, n));
      t.credit -= n;
      this.relay.outstanding = Math.max(this.relay.outstanding, WINDOW - t.credit);
      if (n === first.length) t.held.shift(); else t.held[0] = first.subarray(n);
    }
    if (t.held.length) t.sock.pause(); else t.sock.resume();
  }

  /** A WebSocket's pieces as far as credit allows, and its close after them (Node's WebSocket cannot be paused: what waits is held here). */
  #flushWs(stream: number, w: Ws): void {
    while (w.held.length && this.streams.get(stream) === w) {
      const first = w.held[0]!;
      if (!(first instanceof Uint8Array)) {
        w.held.shift();
        this.streams.delete(stream);
        this.send(0x8b, stream, cat(u16(first.code), Uint8Array.of(first.clean ? 1 : 0), utf8.encode(first.reason)));
        this.send(0x85, stream, u16(0));
        return;
      }
      if (w.credit < first.length) break;
      w.held.shift();
      w.credit -= first.length;
      this.relay.outstanding = Math.max(this.relay.outstanding, WINDOW - w.credit);
      this.send(0x84, stream, first);
    }
  }

  end(): void {
    for (const s of this.streams.values()) { if (s.kind === "tcp") s.sock.destroy(); else s.sock.close(); }
    this.streams.clear();
    this.#close();
  }
}

export class NodeRelay {
  /** Real names and no echoes, for use rather than tests (see the top of this file). */
  readonly system: boolean;
  token = "sesame";
  name = "fake-relay 0.1";
  features = ["tcp", "udp", "dns", "icmp", "websocket"];
  /** Programs' WebSockets opened (what OPEN_WS asked for). */
  wsOpened: { url: string; protocols: string[]; headers: [string, string][] }[] = [];
  /** Gives no credit back for what OSSys sends on a WebSocket, as a server that reads nothing. */
  wsHold = false;
  names: Record<string, string[]> = { "echo.test": ["127.0.0.1"], "two.test": ["127.0.0.1", "::1"], "six.test": ["::1"] };
  echoMicros = 1500;
  echoLost = false;
  /** The address echo replies come from, if not the one pinged (as an unconnected ICMP socket may be answered). */
  echoFrom: string | undefined;
  resolveDelayMs = 0;
  /** The most streams at once: an open past it is refused at once (too-many), as a site's relay refuses an account's. */
  maxStreams = 256;
  /** Opens refused so. */
  refused = 0;
  /** Frames sent to and received from ossys. */
  sent: { op: number; stream: number; size: number }[] = [];
  received: { op: number; stream: number; size: number }[] = [];
  echoes: { host: string; sequence: number; size: number }[] = [];
  /** The most bytes ever sent on one stream without credit coming back. */
  outstanding = 0;
  /** Whether a WebSocket to the relay can be opened at all. */
  up = true;
  connects = 0;
  readonly sessions: { session: Session; ws: FakeWebSocket }[] = [];
  /** Fetches, for the browser tier (none, unless a test sets one). */
  fetch: (url: string, init?: RequestInit) => Promise<Response> = () => Promise.reject(new TypeError("no network in this test"));

  constructor(options: { system?: boolean; token?: string } = {}) {
    this.system = options.system ?? false;
    if (options.token !== undefined) this.token = options.token;
    if (this.system) {
      this.name = "Node";
      this.features = ["tcp", "udp", "dns", "websocket"];
      this.names = {};
      this.fetch = (url, init) => fetch(url, init);
    }
  }

  port(): NetPort {
    return {
      webSocket: (url, protocols) => (new URL(url).pathname.startsWith("/ossys-") ? new FakeWebSocket(this, url) : new WebSocket(url, protocols) as unknown as WebSocketLike),
      fetch: (url, init) => this.fetch(url, init),
    };
  }

  /** Drops every connection, as a relay that has stopped would. */
  kill(): void {
    for (const { session, ws } of this.sessions.splice(0)) { session.end(); ws.lost(); }
  }

  open(ws: FakeWebSocket): Session {
    const session = new Session(this, (b) => ws.deliver(b), () => ws.lost());
    this.sessions.push({ session, ws });
    return session;
  }
}

class FakeWebSocket implements WebSocketLike {
  binaryType = "blob";
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly #session: Session | null = null;

  constructor(relay: NodeRelay, url: string) {
    relay.connects++;
    if (!relay.up) {
      setTimeout(() => { this.readyState = 3; this.onerror?.({}); this.onclose?.({ code: 1006 }); }, 1);
      return;
    }
    void url;
    this.#session = relay.open(this);
    setTimeout(() => { this.readyState = 1; this.onopen?.({}); }, 1);
  }
  send(data: Uint8Array<ArrayBuffer> | string): void {
    if (this.readyState !== 1 || typeof data === "string") return;
    const bytes = data.slice();
    setImmediate(() => this.#session?.receive(bytes));
  }
  deliver(b: Uint8Array): void {
    if (this.readyState !== 1) return;
    const copy = b.slice().buffer;
    setImmediate(() => { if (this.readyState === 1) this.onmessage?.({ data: copy }); });
  }
  lost(): void {
    if (this.readyState === 3) return;
    // (After what has already been sent has arrived.)
    setImmediate(() => setImmediate(() => {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose?.({ code: 1006 });
    }));
  }
  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.#session?.end();
    setImmediate(() => this.onclose?.({ code: 1000 }));
  }
}
