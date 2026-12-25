// node:net: net.Socket on the Net module's TCP sockets (ossys:net/network) or on Unix sockets
// (ossys:net/local), and net.Server on a Unix socket's path or a TCP port. A connection is made without waiting (a
// non-blocking connect, then the event loop waits for it to be writable), read when the loop says it is readable and
// written as far as it takes at once, the rest when it is writable again: the process waits only in the kernel.
// Nothing outside connects in: a server on a TCP port listens on loopback only, through
// ossys:net/local as a Unix socket does, and a connection to a loopback address goes to such a
// listener first (a pair of kernel pipes), to the Net module only if no program here listens there.
import { argType, nodeError, outOfRange } from "../errors.ts";
import { loop, type Watch } from "../loop.ts";
import { sys } from "../sys.ts";
import { Buffer } from "./buffer.ts";
import { lookup as dnsLookup, type LookupAddress } from "./dns.ts";
import { EventEmitter } from "./events.ts";
import {
  ephemeralPort, FAILED, HANG_UP, inetBytes, inetParse, ipBytes, ipText, isIP, isIPv4, isIPv6, netError, NoNet, READABLE, Ref, staysHere,
  TcpChannel, tcpConnectKeys, tcpListenKey, tcpTaken, UnixChannel, viaLocal, viaNet, WRITABLE, type Channel,
} from "./netcore.ts";
import { Duplex } from "./stream.ts";
import type { FsDescriptor, NetSocket } from "../../../abi/src/process.ts";

const CHUNK = 64 * 1024;
type Cb = (err?: Error | null) => void;

export interface ConnectOptions {
  port?: number | string; host?: string; path?: string; family?: number; localAddress?: string; localPort?: number;
  lookup?: typeof dnsLookup; timeout?: number; noDelay?: boolean; keepAlive?: boolean; keepAliveInitialDelay?: number;
  allowHalfOpen?: boolean; autoSelectFamily?: boolean; signal?: AbortSignal; onread?: unknown;
}

/** A Unix socket's name: a path, or (a leading NUL) an abstract name. The key ossys:net/local knows it by, and its bytes. */
function unixName(path: string): { key: string | null; name: Uint8Array; file: string | null } {
  if (path.startsWith("\0")) return { key: `@${path.slice(1)}`, name: new TextEncoder().encode(path), file: null };
  return { key: null, name: new TextEncoder().encode(`${path}\0`), file: sys().abs(path) };
}
/** The key of the socket a path names (its inode, as bind made it), or an error as connect gives it. */
function unixKey(path: string, syscall: string): string | Error {
  const u = unixName(path);
  if (u.key) return u.key;
  const st = sys().root.statAt(sys().walk(u.file!));
  if (!st.ok) return netError(st.error, syscall, path);
  if (st.value.kind !== "socket") return netError("connection-refused", syscall, path);
  return `fs:${st.value.dev}:${st.value.ino}`;
}

function normalizeConnect(args: unknown[]): [ConnectOptions, Cb | undefined] {
  const a0 = args[0];
  let o: ConnectOptions;
  if (a0 !== null && typeof a0 === "object" && !Array.isArray(a0)) o = { ...(a0 as ConnectOptions) };
  else if (typeof a0 === "string" && !/^\d+$/.test(a0)) o = { path: a0 };
  else { o = { port: a0 as number }; if (typeof args[1] === "string") o.host = args[1]; }
  const cb = args.find((x) => typeof x === "function") as Cb | undefined;
  return [o, cb];
}

// ---- Socket ----

export class Socket extends Duplex {
  connecting = false;
  bytesRead = 0;
  #written = 0;
  remoteAddress?: string;
  remotePort?: number;
  remoteFamily?: string;
  localAddress?: string;
  localPort?: number;
  localFamily?: string;
  timeout?: number;
  _host: string | null = null;
  #channel: Channel | null = null;
  #watch: Watch | null = null;
  #reading = false;
  #out: { bytes: Uint8Array; cb: Cb }[] = [];
  #finalCb: Cb | null = null;
  readonly #ref = new Ref();
  #timer: ReturnType<typeof loop.timer> | null = null;
  #hadError = false;
  #unix = false;
  #path = "";

  constructor(options: { allowHalfOpen?: boolean; readable?: boolean; writable?: boolean; signal?: AbortSignal; fd?: number } = {}) {
    super({ allowHalfOpen: options.allowHalfOpen ?? false, emitClose: false, autoDestroy: true, decodeStrings: false } as never);
    if (options.fd !== undefined) throw nodeError("ERR_OSSYS_NOT_SUPPORTED", "net.Socket({ fd }) is not available in OSSys's Node", Error);
    if (options.signal) {
      const s = options.signal;
      if (s.aborted) loop.nextTick(() => this.destroy(abortError()), []);
      else s.addEventListener("abort", () => this.destroy(abortError()), { once: true });
    }
  }

  // -- connecting --

  connect(...args: unknown[]): this {
    const [o, cb] = normalizeConnect(args);
    if (cb) this.once("connect", cb);
    if (this.#channel || this.connecting) throw nodeError("ERR_SOCKET_CLOSED_BEFORE_CONNECTION", "Socket is already connected or connecting");
    if (this.destroyed) { this._undestroy(); }
    this.connecting = true;
    if (o.timeout) this.setTimeout(o.timeout);
    this.#ref.hold();
    if (o.path !== undefined && o.path !== null && o.path !== "") { this.#connectUnix(String(o.path)); return this; }
    const port = Number(o.port);
    if (o.port === undefined || o.port === "" || !Number.isInteger(port) || port < 0 || port > 65535) {
      throw nodeError("ERR_SOCKET_BAD_PORT", `Port should be >= 0 and < 65536. Received ${typeof o.port === "string" ? `type string ('${o.port}')` : `type ${typeof o.port} (${String(o.port)})`}.`, RangeError);
    }
    const host = o.host ?? "localhost";
    this._host = host;
    if (o.noDelay) this.setNoDelay(true);
    if (o.keepAlive) this.setKeepAlive(true, o.keepAliveInitialDelay);
    if (isIP(host)) { loop.nextTick(() => this.#tryAll([{ address: host, family: isIP(host) }], port, []), []); return this; }
    const look = o.lookup ?? dnsLookup;
    look(host, { family: o.family, all: true } as never, ((err: Error | null, list?: LookupAddress[] | string, family?: number) => {
      if (this.destroyed) return;
      const all = typeof list === "string" ? [{ address: list, family: family ?? isIP(list) }] : list ?? [];
      this.emit("lookup", err, all[0]?.address, all[0]?.family, host);
      if (err) { this.#fail(err); return; }
      this.#tryAll(all, port, []);
    }) as never);
    return this;
  }

  /** Tries each address in turn, as Node does when it chooses between families. */
  #tryAll(list: LookupAddress[], port: number, errors: Error[]): void {
    if (this.destroyed) return;
    const next = list.shift();
    if (!next) {
      const e = errors.length === 1 ? errors[0]! : Object.assign(new AggregateError(errors, errors.map((x) => x.message).join("; ")), { code: (errors[0] as { code?: string } | undefined)?.code ?? "ECONNREFUSED" });
      this.#fail(errors.length ? e : netError("no-name", "connect", this._host ?? ""));
      return;
    }
    const v6 = next.family === 6 || isIPv6(next.address);
    if (staysHere(next.address, port) && this.#tryHere(next.address, v6, port)) return;
    let sock: NetSocket;
    try {
      const r = viaNet((n) => n.createSocket(v6, "stream"));
      if (!r.ok) { errors.push(netError(r.error, "connect", next.address, port)); this.#tryAll(list, port, errors); return; }
      sock = r.value;
    } catch (e) {
      this.#fail(e instanceof NoNet ? netError("network-down", "connect", next.address, port) : (e as Error));
      return;
    }
    const remote = { ip: ipBytes(next.address)!, port };
    const c = sock.connect(remote, true);
    const done = (err: Error | null) => {
      if (err) { try { sock.drop(); } catch { /* gone */ } errors.push(err); this.#tryAll(list, port, errors); return; }
      this.remoteAddress = next.address;
      this.remotePort = port;
      this.remoteFamily = v6 ? "IPv6" : "IPv4";
      try {
        const l = sock.localAddress();
        if (l.ok) { this.localAddress = ipText(l.value.ip); this.localPort = l.value.port; this.localFamily = l.value.ip.length === 16 ? "IPv6" : "IPv4"; }
      } catch { /* not known */ }
      this.#connected(new TcpChannel(sock));
    };
    if (c.ok) { done(null); return; }
    if (c.error !== "in-progress" && c.error !== "again") { done(netError(c.error, "connect", next.address, port)); return; }
    const w: Watch = {
      desc: sock as unknown as FsDescriptor, want: WRITABLE, refed: false,
      ready: () => {
        loop.unwatch(w);
        if (this.#watch === w) this.#watch = null;
        let err: string | undefined;
        try { err = sock.takeError(); } catch { err = "connection-reset"; }
        done(err ? netError(err, "connect", next.address, port) : null);
      },
    };
    this.#watch = w;
    loop.watch(w);
  }

  /** A connection to a loopback address, to a program here listening there: false if none does. */
  #tryHere(address: string, v6: boolean, port: number): boolean {
    const to = ipBytes(address)!;
    const mapped = v6 && to.subarray(0, 10).every((b) => b === 0) && to[10] === 0xff && to[11] === 0xff;
    const me = { ip: v6 ? Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, mapped ? 0xff : 0, mapped ? 0xff : 0, mapped ? 127 : 0, 0, 0, 1) : Uint8Array.of(127, 0, 0, 1), port: ephemeralPort() };
    const name = new Uint8Array([...inetBytes(me), ...inetBytes({ ip: to, port })]);
    for (const key of tcpConnectKeys(to, port)) {
      let r;
      try { r = viaLocal((l) => l.connect(key, name, 1, true)); } catch { return false; }
      if (!r.ok) { if (r.error === "connection-refused" || r.error === "invalid") continue; return false; }
      this.remoteAddress = address;
      this.remotePort = port;
      this.remoteFamily = v6 ? "IPv6" : "IPv4";
      this.localAddress = mapped ? "::ffff:127.0.0.1" : ipText(me.ip);
      this.localPort = me.port;
      this.localFamily = this.remoteFamily;
      this.#connected(new UnixChannel(r.value.end));
      return true;
    }
    return false;
  }

  #connectUnix(path: string): void {
    this.#unix = true;
    this.#path = path;
    const key = unixKey(path, "connect");
    if (key instanceof Error) { loop.nextTick(() => this.#fail(key), []); return; }
    let r;
    try { r = viaLocal((l) => l.connect(key, new Uint8Array(0), 1, true)); } catch (e) {
      const err = e instanceof NoNet ? netError("connection-refused", "connect", path) : (e as Error);
      loop.nextTick(() => this.#fail(err), []);
      return;
    }
    if (!r.ok) { const err = netError(r.error, "connect", path); loop.nextTick(() => this.#fail(err), []); return; }
    const end = r.value.end;
    loop.nextTick(() => this.#connected(new UnixChannel(end)), []);
  }

  /** Connected: over `channel` from now on. */
  /** A loopback TCP connection's two addresses as the kernel gave them (handed on with the socket to another process). */
  _peerName?: Uint8Array;
  /** The descriptor of a connection to a server here (one of the kernel's socket pairs), else null. */
  _descriptor(): FsDescriptor | null { return this.#channel instanceof UnixChannel ? this.#channel.desc : null; }
  _attach(channel: Channel, unix: boolean): void {
    this.#unix = unix;
    this.#channel = channel;
    this.#ref.hold();
  }
  #connected(channel: Channel): void {
    if (this.destroyed) { channel.close(); return; }
    this.connecting = false;
    this.#channel = channel;
    this.emit("connect");
    this.emit("ready");
    this.#update();
    this.#flush();
  }
  #fail(err: Error): void {
    this.connecting = false;
    this.destroy(err);
  }

  // -- reading and writing --

  /** Watches the connection for what is wanted now: input while reading, room while there is something to write. */
  #update(): void {
    const ch = this.#channel;
    if (!ch || this.destroyed) return;
    const want = (this.#reading ? READABLE : 0) | (this.#out.length ? WRITABLE : 0);
    if (!want) { if (this.#watch) { loop.unwatch(this.#watch); this.#watch = null; } return; }
    if (!this.#watch) {
      this.#watch = { desc: ch.pollable, want, refed: false, ready: (bits) => this.#ready(bits) };
      loop.watch(this.#watch);
    } else this.#watch.want = want;
  }
  #ready(bits: number): void {
    if (bits & WRITABLE || ((bits & (HANG_UP | FAILED)) && this.#out.length)) this.#flush();
    if (this.destroyed) return;
    if (this.#reading && bits & (READABLE | HANG_UP | FAILED)) this.#pull(bits);
    if ((bits & FAILED) && !(bits & READABLE) && !this.destroyed) this.destroy(this.#channel!.failure());
    this.#update();
  }
  #pull(bits: number): void {
    const ch = this.#channel!;
    for (;;) {
      const r = ch.read(CHUNK);
      if (r === "again") {
        if (bits & HANG_UP && !(bits & READABLE)) { this.#eof(); }
        return;
      }
      if (r instanceof Error) { this.destroy(r); return; }
      if (r === "end") { this.#eof(); return; }
      this.bytesRead += r.length;
      this.#touch();
      if (!this.push(Buffer.from(r.buffer, r.byteOffset, r.length))) { this.#reading = false; return; }
      // (A 'data' listener may have destroyed the socket, and closed the channel with it.)
      if (this.destroyed) return;
    }
  }
  #eof(): void {
    this.#reading = false;
    this.push(null);
    if (!this.allowHalfOpen && !this.writableEnded) this.end();
  }
  _read(): void {
    this.#reading = true;
    if (this.#channel) this.#update();
  }
  _write(chunk: unknown, enc: string, cb: Cb): void {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, enc as never) : (chunk as Uint8Array);
    this.#out.push({ bytes, cb });
    if (this.#channel) this.#flush();
  }
  /** Writes what the connection takes now; the rest when it is writable again. */
  #flush(): void {
    const ch = this.#channel;
    if (!ch) return;
    while (this.#out.length) {
      const head = this.#out[0]!;
      if (head.bytes.length === 0) { this.#out.shift(); head.cb(); continue; }
      const r = ch.write(head.bytes);
      if (r === "again") break;
      if (r instanceof Error) { const all = this.#out.splice(0); this.destroy(r); for (const o of all) o.cb(r); return; }
      this.#written += r;
      this.#touch();
      if (r < head.bytes.length) { head.bytes = head.bytes.subarray(r); continue; }
      this.#out.shift();
      head.cb();
    }
    if (!this.#out.length && this.#finalCb) { const cb = this.#finalCb; this.#finalCb = null; ch.shutdownWrite(); cb(); }
    this.#update();
  }
  _final(cb: Cb): void {
    if (this.#channel && !this.#out.length) { this.#channel.shutdownWrite(); cb(); return; }
    this.#finalCb = cb;
    if (this.#channel) this.#flush();
  }
  _destroy(err: Error | null, cb: Cb): void {
    if (err) this.#hadError = true;
    this.connecting = false;
    if (this.#watch) { loop.unwatch(this.#watch); this.#watch = null; }
    if (this.#timer) { loop.clearTimer(this.#timer); this.#timer = null; }
    this.#channel?.close();
    this.#channel = null;
    this.#ref.release();
    cb(err);
    loop.nextTick(() => this.emit("close", this.#hadError), []);
  }
  _undestroy(): void {
    const r = this._readableState as unknown as Record<string, unknown>, w = this._writableState as unknown as Record<string, unknown>;
    for (const s of [r, w]) Object.assign(s, { destroyed: false, closed: false, closeEmitted: false, errored: null, errorEmitted: false });
    Object.assign(r, { ended: false, endEmitted: false });
    Object.assign(w, { ended: false, ending: false, finished: false, finalCalled: false, prefinished: false });
  }

  // -- the rest of net.Socket --

  get bytesWritten(): number { return this.#written; }
  get pending(): boolean { return !this.#channel || this.connecting; }
  get readyState(): string {
    if (this.connecting) return "opening";
    if (!this.#channel) return "closed";
    if (this.readable && this.writable) return "open";
    return this.readable ? "readOnly" : this.writable ? "writeOnly" : "closed";
  }
  get bufferSize(): number { return this.writableLength; }
  get _handle(): object | null { return this.#channel ? { fd: -1 } : null; }
  address(): { address: string; family: string; port: number } | string | Record<string, never> {
    if (this.#unix) return this.#path;
    return this.localAddress ? { address: this.localAddress, family: this.localFamily!, port: this.localPort! } : {};
  }
  setNoDelay(on = true): this { this.#option("no-delay", on ? 1n : 0n); return this; }
  setKeepAlive(on = false, delay?: number): this {
    void delay; this.#option("keep-alive", on ? 1n : 0n);
    return this;
  }
  #option(which: "no-delay" | "keep-alive", v: bigint): void {
    const ch = this.#channel;
    if (ch instanceof TcpChannel) { try { ch.sock.setOption(which, v); } catch { /* gone */ } }
  }
  setTimeout(ms: number, cb?: () => void): this {
    if (typeof ms !== "number" || ms < 0) throw outOfRange("msecs", "a non-negative finite number", ms);
    if (cb) { if (ms === 0) this.removeListener("timeout", cb); else this.once("timeout", cb); }
    this.timeout = ms;
    if (this.#timer) { loop.clearTimer(this.#timer); this.#timer = null; }
    if (ms > 0) { this.#timer = loop.timer(() => this.emit("timeout"), ms, [], false); this.#timer.unref(); }
    return this;
  }
  #touch(): void { if (this.#timer && this.timeout) this.#timer.refresh(); }
  ref(): this { this.#ref.ref(); return this; }
  unref(): this { this.#ref.unref(); return this; }
  destroySoon(): void { if (this.writable) this.end(); if (this.writableFinished) this.destroy(); else this.once("finish", () => this.destroy()); }
  resetAndDestroy(): this { return this.destroy(); }
  get autoSelectFamilyAttemptedAddresses(): string[] { return this.remoteAddress ? [`${this.remoteAddress}:${this.remotePort}`] : []; }
}

function abortError(): Error { return Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR" }); }

// ---- Server ----

export class Server extends EventEmitter {
  #listener: FsDescriptor | null = null;
  #watch: Watch | null = null;
  readonly #ref = new Ref();
  #path = "";
  #file: string | null = null;
  /** Listening on a TCP port: the address as asked for, and the port. */
  #tcp: { address: string; family: string; port: number } | null = null;
  #connections = new Set<Socket>();
  #closing = false;
  maxConnections?: number;
  readonly allowHalfOpen: boolean;
  readonly pauseOnConnect: boolean;

  constructor(options?: { allowHalfOpen?: boolean; pauseOnConnect?: boolean } | ((s: Socket) => void), listener?: (s: Socket) => void) {
    super();
    if (typeof options === "function") { listener = options; options = {}; }
    this.allowHalfOpen = options?.allowHalfOpen ?? false;
    this.pauseOnConnect = options?.pauseOnConnect ?? false;
    if (listener) this.on("connection", listener);
  }
  get listening(): boolean { return this.#listener !== null || this.#shared !== null; }
  /** Listening through cluster's primary (a worker's server): what to tell it when closed. */
  #shared: { release: () => void } | null = null;
  /** (cluster's primary.) Takes each accepted connection's end instead of making a Socket of it. */
  _handoff: ((end: FsDescriptor, peerName: Uint8Array) => void) | null = null;

  listen(...args: unknown[]): this {
    const cb = args.find((x) => typeof x === "function") as (() => void) | undefined;
    if (cb) this.once("listening", cb);
    let o: { path?: string; port?: number | string; host?: string; backlog?: number } = {};
    const a0 = args[0];
    if (a0 !== null && typeof a0 === "object") o = a0 as typeof o;
    else if (typeof a0 === "string" && !/^\d+$/.test(a0)) o = { path: a0, backlog: typeof args[1] === "number" ? args[1] : undefined };
    else {
      // (port, host, backlog, callback), each but the port left out as Node allows.
      o = { port: a0 as number };
      const rest = args.slice(1).filter((x) => typeof x !== "function");
      if (typeof rest[0] === "string") o.host = rest.shift() as string;
      if (typeof rest[0] === "number") o.backlog = rest[0];
    }
    if (this.#listener || this.#shared) throw nodeError("ERR_SERVER_ALREADY_LISTEN", "Listen method has been called more than once without closing.");
    if (clusterHook.listen && !(o as { exclusive?: boolean }).exclusive && clusterHook.listen(this, o)) return this;
    if (o.path === undefined) {
      const port = o.port === undefined || o.port === null ? 0 : Number(o.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw nodeError("ERR_SOCKET_BAD_PORT", `options.port should be >= 0 and < 65536. Received ${String(o.port)}.`, RangeError);
      const backlog = o.backlog ?? 511;
      // (As Node: no host is :: ; a name is looked up and its first address listened on.)
      if (!o.host) this.#listenTcp("::", port, backlog);
      else if (isIP(o.host)) this.#listenTcp(o.host, port, backlog);
      else {
        this.#ref.hold();
        dnsLookup(o.host, {} as never, ((err: Error | null, address?: string) => {
          this.#ref.release();
          if (err || !address) { this.emit("error", err ?? netError("no-name", "listen", o.host)); return; }
          this.#listenTcp(address, port, backlog);
        }) as never);
      }
      return this;
    }
    this.#listen(String(o.path), o.backlog ?? 511);
    return this;
  }
  /** Listens on loopback, on `port` or, for 0, one from the ephemeral range. */
  #listenTcp(address: string, port: number, backlog: number): void {
    const ip = ipBytes(address)!;
    const fail = (e: Error) => { loop.nextTick(() => this.emit("error", e), []); };
    for (let i = 0; i < 32; i++) {
      const p = port || ephemeralPort();
      const key = tcpListenKey(ip, p);
      let r;
      try {
        if (tcpTaken(key, p)) { if (port === 0) continue; fail(netError("address-in-use", "listen", address, port)); return; }
        r = viaLocal((l) => l.listen(key, inetBytes({ ip, port: p }), 1, Math.max(0, backlog)));
      } catch (e) { fail(e instanceof NoNet ? netError("not-supported", "listen", address, port) : (e as Error)); return; }
      if (!r.ok) { if (r.error === "address-in-use" && port === 0) continue; fail(netError(r.error, "listen", address, port)); return; }
      this.#tcp = { address, family: ip.length === 16 ? "IPv6" : "IPv4", port: p };
      this.#started(r.value, address);
      return;
    }
    fail(netError("address-in-use", "listen", address, port));
  }
  #listen(path: string, backlog: number): void {
    const u = unixName(path);
    let key = u.key;
    if (!key) {
      const s = sys();
      const r = s.root.makeNodeAt(s.walk(u.file!), "socket", 0o777 & ~s.umask);
      if (!r.ok) { const e = netError(r.error, "listen", path); loop.nextTick(() => this.emit("error", e), []); return; }
      const k = unixKey(path, "listen");
      if (k instanceof Error) { loop.nextTick(() => this.emit("error", k), []); return; }
      key = k;
      this.#file = u.file;
    }
    let r;
    try { r = viaLocal((l) => l.listen(key, u.name, 1, Math.max(0, backlog))); } catch (e) {
      this.#unlink();
      const err = e instanceof NoNet ? netError("not-supported", "listen", path) : (e as Error);
      loop.nextTick(() => this.emit("error", err), []);
      return;
    }
    if (!r.ok) { this.#unlink(); const e = netError(r.error, "listen", path); loop.nextTick(() => this.emit("error", e), []); return; }
    this.#started(r.value, path);
  }
  #started(listener: FsDescriptor, path: string): void {
    this.#listener = listener;
    this.#path = path;
    this.#ref.hold();
    this.#watch = { desc: listener, want: READABLE, refed: false, ready: () => this.#accept() };
    loop.watch(this.#watch);
    loop.nextTick(() => this.emit("listening"), []);
  }
  /** A loopback TCP connection's ends (the connecting one's address, then the one it connected to) as this server's family shows them. */
  #ends(s: Socket, names: Uint8Array): void {
    const v6 = this.#tcp!.family === "IPv6";
    const text = (ip: Uint8Array) => {
      const mapped = ip.length === 16 && ip.subarray(0, 10).every((b) => b === 0) && ip[10] === 0xff && ip[11] === 0xff;
      if (v6) return ip.length === 4 ? `::ffff:${ip.join(".")}` : mapped ? `::ffff:${[...ip.subarray(12)].join(".")}` : ipText(ip);
      return ip.length === 16 ? (mapped ? [...ip.subarray(12)].join(".") : "127.0.0.1") : ipText(ip);
    };
    const them = inetParse(names), me = inetParse(names, them.end);
    Object.assign(s, { remoteAddress: text(them.ip), remotePort: them.port, remoteFamily: this.#tcp!.family, localAddress: text(me.ip), localPort: me.port, localFamily: this.#tcp!.family });
  }
  #accept(): void {
    for (;;) {
      const l = this.#listener;
      if (!l) return;
      const r = l.accept(false);
      if (!r.ok) { if (r.error !== "again" && r.error !== "intr") this.emit("error", netError(r.error, "accept", this.#path)); return; }
      if (this.maxConnections !== undefined && this.#connections.size >= this.maxConnections) { r.value.end.drop(); continue; }
      if (this._handoff) { this._handoff(r.value.end, r.value.peerName); continue; }
      this.#take(r.value.end, r.value.peerName);
    }
  }
  #take(end: FsDescriptor, peerName: Uint8Array): void {
    const s = new Socket({ allowHalfOpen: this.allowHalfOpen });
    s._attach(new UnixChannel(end), !this.#tcp);
    if (this.#tcp && peerName.length >= 32) { this.#ends(s, peerName); s._peerName = peerName; }
    (s as unknown as { server: Server }).server = this;
    this.#connections.add(s);
    s.once("close", () => { this.#connections.delete(s); this.#maybeClosed(); });
    if (this.pauseOnConnect) s.pause();
    this.emit("connection", s);
  }
  #unlink(): void {
    if (!this.#file) return;
    const s = sys();
    try { s.root.unlinkAt(s.walk(this.#file)); } catch { /* gone */ }
    this.#file = null;
  }
  /** (A cluster worker's server.) Listening where the primary listens for it: `where` is its address or path. */
  _listenShared(where: { address: string; family: string; port: number } | string, release: () => void): void {
    this.#shared = { release };
    if (typeof where === "string") this.#path = where; else this.#tcp = where;
    this.#ref.hold();
    loop.nextTick(() => this.emit("listening"), []);
  }
  /** (A cluster worker's server.) A connection the primary accepted and handed over. */
  _adopt(end: FsDescriptor, peerName?: Uint8Array): void {
    if (!this.#shared) { end.drop(); return; }
    this.#take(end, peerName ?? new Uint8Array(0));
  }
  close(cb?: (err?: Error) => void): this {
    if (cb) {
      if (!this.#listener && !this.#shared) loop.nextTick(() => cb(nodeError("ERR_SERVER_NOT_RUNNING", "Server is not running.")), []);
      else this.once("close", cb);
    }
    if (this.#shared) {
      const { release } = this.#shared;
      this.#shared = null;
      this.#tcp = null;
      this.#ref.release();
      release();
      this.#closing = true;
      this.#maybeClosed();
      return this;
    }
    if (!this.#listener) return this;
    if (this.#watch) { loop.unwatch(this.#watch); this.#watch = null; }
    try { this.#listener.drop(); } catch { /* gone */ }
    this.#listener = null;
    this.#tcp = null;
    this.#unlink();
    this.#ref.release();
    this.#closing = true;
    this.#maybeClosed();
    return this;
  }
  #maybeClosed(): void {
    if (this.#closing && this.#connections.size === 0) { this.#closing = false; loop.nextTick(() => this.emit("close"), []); }
  }
  address(): string | { address: string; family: string; port: number } | null { return this.#listener || this.#shared ? this.#tcp ? { ...this.#tcp } : this.#path : null; }
  getConnections(cb: (err: Error | null, n: number) => void): this { loop.nextTick(() => cb(null, this.#connections.size), []); return this; }
  ref(): this { this.#ref.ref(); return this; }
  unref(): this { this.#ref.unref(); return this; }
  [Symbol.asyncDispose](): Promise<void> { return new Promise((r) => { if (this.#listener) this.close(() => r()); else r(); }); }
  /** (For http.Server.) The connections open now. */
  get _connections(): Set<Socket> { return this.#connections; }
}

// ---- what cluster and child_process's send(message, socket) use ----

/** Set by node:cluster in a worker: a server's listen() asks the primary, which listens and hands connections over. */
export const clusterHook: { listen?: (server: Server, o: { path?: string; port?: number | string; host?: string; backlog?: number }) => boolean } = {};

/** A connection's end that came from another process, as a net.Socket (with its addresses, for loopback TCP). */
export function adoptSocket(end: FsDescriptor, peerName?: Uint8Array): Socket {
  const s = new Socket();
  const tcp = !!peerName && peerName.length >= 32;
  s._attach(new UnixChannel(end), !tcp);
  if (tcp) {
    const them = inetParse(peerName), me = inetParse(peerName, them.end);
    const fam = (ip: Uint8Array) => ip.length === 16 ? "IPv6" : "IPv4";
    Object.assign(s, { remoteAddress: ipText(them.ip), remotePort: them.port, remoteFamily: fam(them.ip), localAddress: ipText(me.ip), localPort: me.port, localFamily: fam(me.ip), _peerName: peerName });
  }
  return s;
}
/** The descriptor a net.Socket can be handed to another process by, or null. */
export function socketDescriptor(x: unknown): FsDescriptor | null { return x instanceof Socket ? x._descriptor() : null; }

// ---- the module ----

export function connect(...args: unknown[]): Socket {
  const [o] = normalizeConnect(args);
  const s = new Socket({ allowHalfOpen: o.allowHalfOpen, signal: o.signal });
  if (o.timeout) s.setTimeout(o.timeout);
  return s.connect(...args);
}
export function createServer(options?: ConstructorParameters<typeof Server>[0], listener?: (s: Socket) => void): Server {
  return new Server(options, listener);
}

class SocketAddress {
  readonly address: string; readonly port: number; readonly family: "ipv4" | "ipv6"; readonly flowlabel: number;
  constructor(o: { address?: string; port?: number; family?: "ipv4" | "ipv6"; flowlabel?: number } = {}) {
    this.family = o.family ?? (o.address && isIPv6(o.address) ? "ipv6" : "ipv4");
    this.address = o.address ?? (this.family === "ipv6" ? "::" : "127.0.0.1");
    this.port = o.port ?? 0;
    this.flowlabel = o.flowlabel ?? 0;
  }
  static parse(s: string): SocketAddress | undefined {
    const m = /^\[?([^\]]+?)\]?(?::(\d+))?$/.exec(s);
    if (!m || !isIP(m[1])) return undefined;
    return new SocketAddress({ address: m[1], port: m[2] ? Number(m[2]) : 0 });
  }
}
class BlockList {
  readonly #rules: ((a: string, f: string) => boolean)[] = [];
  readonly rules: string[] = [];
  addAddress(a: string, f = "ipv4"): void { this.#rules.push((x, y) => x === a && y === f); this.rules.push(`Address: ${f.toUpperCase()} ${a}`); }
  addRange(s: string, e: string, f = "ipv4"): void {
    const n = (x: string) => [...(ipBytes(x) ?? [])].reduce((v, b) => v * 256n + BigInt(b), 0n);
    this.#rules.push((x, y) => y === f && n(x) >= n(s) && n(x) <= n(e));
    this.rules.push(`Range: ${f.toUpperCase()} ${s}-${e}`);
  }
  addSubnet(net: string, prefix: number, f = "ipv4"): void {
    const bits = f === "ipv6" ? 128 : 32;
    const n = (x: string) => [...(ipBytes(x) ?? [])].reduce((v, b) => v * 256n + BigInt(b), 0n);
    const mask = ((1n << BigInt(bits)) - 1n) ^ ((1n << BigInt(bits - prefix)) - 1n);
    this.#rules.push((x, y) => y === f && (n(x) & mask) === (n(net) & mask));
    this.rules.push(`Subnet: ${f.toUpperCase()} ${net}/${prefix}`);
  }
  check(a: string | SocketAddress, f = "ipv4"): boolean {
    const addr = typeof a === "string" ? a : a.address;
    const fam = typeof a === "string" ? f : a.family;
    return this.#rules.some((r) => r(addr, fam));
  }
}

let autoSelect = true, autoTimeout = 250;
export function makeNet(): Record<string, unknown> {
  return {
    Socket, Stream: Socket, Server, connect, createConnection: connect, createServer, isIP, isIPv4, isIPv6, SocketAddress, BlockList,
    getDefaultAutoSelectFamily: () => autoSelect, setDefaultAutoSelectFamily: (v: boolean) => { autoSelect = !!v; },
    getDefaultAutoSelectFamilyAttemptTimeout: () => autoTimeout,
    setDefaultAutoSelectFamilyAttemptTimeout: (v: number) => { if (typeof v !== "number") throw argType("value", "of type number", v); autoTimeout = Math.max(10, v); },
  };
}
