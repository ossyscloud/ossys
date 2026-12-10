// node:dgram: UDP sockets on the Net module's datagram sockets. A socket sends anywhere the relay
// helper reaches and receives the answers sent back to it (bind gives it a port to receive on); nothing outside
// can send to it first, as no one outside connects in. The browser alone has no UDP.
import { argType, nodeError } from "../errors.ts";
import { loop, type Watch } from "../loop.ts";
import { Buffer } from "./buffer.ts";
import { lookup as dnsLookup } from "./dns.ts";
import { EventEmitter } from "./events.ts";
import { ipBytes, ipText, isIP, netError, NoNet, READABLE, Ref, viaNet } from "./netcore.ts";
import type { FsDescriptor, NetSocket } from "../../../abi/src/process.ts";

type SendCb = (err: Error | null, bytes?: number) => void;
interface RemoteInfo { address: string; family: "IPv4" | "IPv6"; port: number; size: number }

export class Socket extends EventEmitter {
  readonly type: "udp4" | "udp6";
  #sock: NetSocket | null = null;
  #watch: Watch | null = null;
  readonly #ref = new Ref();
  #bound = false;
  #binding = false;
  #connected: { address: string; port: number } | null = null;
  #closed = false;
  #queue: (() => void)[] = [];

  constructor(type: "udp4" | "udp6" | { type: "udp4" | "udp6"; reuseAddr?: boolean; ipv6Only?: boolean; signal?: AbortSignal }, listener?: (msg: Buffer, rinfo: RemoteInfo) => void) {
    super();
    const o = typeof type === "string" ? { type } : type;
    if (o.type !== "udp4" && o.type !== "udp6") throw nodeError("ERR_SOCKET_BAD_TYPE", "Bad socket type specified. Valid types are: udp4, udp6", TypeError);
    this.type = o.type;
    if (listener) this.on("message", listener);
    const signal = (o as { signal?: AbortSignal }).signal;
    if (signal) { if (signal.aborted) loop.nextTick(() => this.close(), []); else signal.addEventListener("abort", () => this.close(), { once: true }); }
  }

  #make(): NetSocket {
    if (this.#sock) return this.#sock;
    let r;
    try { r = viaNet((n) => n.createSocket(this.type === "udp6", "datagram")); } catch (e) {
      throw e instanceof NoNet ? netError("network-down", "socket") : e;
    }
    if (!r.ok) throw netError(r.error, "socket");
    this.#sock = r.value;
    return r.value;
  }

  bind(...args: unknown[]): this {
    if (this.#bound || this.#binding) throw nodeError("ERR_SOCKET_ALREADY_BOUND", "Socket is already bound");
    const cb = args.find((a) => typeof a === "function") as (() => void) | undefined;
    if (cb) this.once("listening", cb);
    let port = 0, address: string | undefined;
    const a0 = args[0];
    if (a0 && typeof a0 === "object") { port = Number((a0 as { port?: number }).port ?? 0); address = (a0 as { address?: string }).address; }
    else { if (typeof a0 === "number") port = a0; if (typeof args[1] === "string") address = args[1]; }
    this.#binding = true;
    const done = (ip: string) => {
      this.#binding = false;
      try {
        const sock = this.#make();
        const r = sock.bind({ ip: ipBytes(ip)!, port });
        if (!r.ok) { this.emit("error", netError(r.error, "bind", ip, port)); return; }
      } catch (e) { this.emit("error", e); return; }
      this.#bound = true;
      this.#listen();
      this.emit("listening");
      for (const q of this.#queue.splice(0)) q();
    };
    const any = this.type === "udp6" ? "::" : "0.0.0.0";
    if (!address || isIP(address)) loop.nextTick(() => done(address || any), []);
    else dnsLookup(address, { family: this.type === "udp6" ? 6 : 4 }, (err, a) => { if (err) { this.#binding = false; this.emit("error", err); } else done(a as string); });
    return this;
  }
  #listen(): void {
    this.#ref.hold();
    this.#watch = { desc: this.#sock as unknown as FsDescriptor, want: READABLE, refed: false, ready: () => this.#receive() };
    loop.watch(this.#watch);
  }
  #receive(): void {
    for (;;) {
      const sock = this.#sock;
      if (!sock || this.#closed) return;
      const r = sock.receiveFrom(65536, 2 /* dont-wait */);
      if (!r.ok) { if (r.error !== "again" && r.error !== "intr") this.emit("error", netError(r.error, "recvmsg")); return; }
      const d = r.value;
      const address = ipText(d.sender.ip);
      this.emit("message", Buffer.from(d.data), { address, family: d.sender.ip.length === 16 ? "IPv6" : "IPv4", port: d.sender.port, size: d.size } satisfies RemoteInfo);
    }
  }
  /** Binds to any port first, if not yet bound (as Node does before a send). */
  #ensureBound(then: () => void): void {
    if (this.#bound) { then(); return; }
    this.#queue.push(then);
    if (!this.#binding) this.bind(0);
  }

  send(msg: unknown, ...rest: unknown[]): void {
    if (this.#closed) throw nodeError("ERR_SOCKET_DGRAM_NOT_RUNNING", "Not running");
    let cb = typeof rest[rest.length - 1] === "function" ? (rest.pop() as SendCb) : undefined;
    let offset = 0, length: number | undefined, port: number | undefined, address: string | undefined;
    if (rest.length >= 3 && typeof rest[0] === "number" && typeof rest[1] === "number" && (typeof msg !== "string" || rest.length === 4)) {
      [offset, length] = rest as [number, number];
      port = rest[2] as number | undefined;
      address = rest[3] as string | undefined;
    } else { port = rest[0] as number | undefined; address = rest[1] as string | undefined; }
    const parts = Array.isArray(msg) ? msg : [msg];
    for (const p of parts) if (typeof p !== "string" && !ArrayBuffer.isView(p)) throw argType("buffer", "of type string or an instance of Buffer, TypedArray, or DataView", p);
    let data: Uint8Array = Buffer.concat(parts.map((p) => (typeof p === "string" ? Buffer.from(p) : Buffer.from((p as ArrayBufferView).buffer, (p as ArrayBufferView).byteOffset, (p as ArrayBufferView).byteLength))));
    if (length !== undefined) data = data.subarray(offset, offset + length);
    if (this.#connected) {
      if (port !== undefined) throw nodeError("ERR_SOCKET_DGRAM_IS_CONNECTED", "Already connected");
      ({ port, address } = this.#connected);
    } else if (port === undefined) throw nodeError("ERR_SOCKET_DGRAM_NOT_CONNECTED", "Not connected");
    const host = address ?? (this.type === "udp6" ? "::1" : "127.0.0.1");
    cb ??= (err) => { if (err) this.emit("error", err); };
    const done = cb;
    const go = (ip: string) => this.#ensureBound(() => {
      try {
        const r = this.#sock!.sendTo(data, { ip: ipBytes(ip)!, port: Number(port) }, true);
        if (!r.ok) loop.nextTick(() => done(netError(r.error, "send", ip, Number(port))), []);
        else loop.nextTick(() => done(null, r.value), []);
      } catch (e) { loop.nextTick(() => done(e as Error), []); }
    });
    if (isIP(host)) go(host);
    else dnsLookup(host, { family: this.type === "udp6" ? 6 : 4 }, (err, a) => { if (err) done(err); else go(a as string); });
  }
  connect(port: number, address?: string | (() => void), cb?: () => void): void {
    if (typeof address === "function") { cb = address; address = undefined; }
    if (this.#connected) throw nodeError("ERR_SOCKET_DGRAM_IS_CONNECTED", "Already connected");
    const host = (address as string | undefined) ?? (this.type === "udp6" ? "::1" : "127.0.0.1");
    const go = (ip: string) => this.#ensureBound(() => {
      const r = this.#sock!.connect({ ip: ipBytes(ip)!, port }, false);
      if (!r.ok) { this.emit("error", netError(r.error, "connect", ip, port)); return; }
      this.#connected = { address: ip, port };
      this.emit("connect");
      cb?.();
    });
    if (isIP(host)) loop.nextTick(() => go(host), []);
    else dnsLookup(host, (err, a) => { if (err) this.emit("error", err); else go(a as string); });
  }
  disconnect(): void {
    if (!this.#connected) throw nodeError("ERR_SOCKET_DGRAM_NOT_CONNECTED", "Not connected");
    this.#connected = null;
  }
  remoteAddress(): { address: string; family: string; port: number } {
    if (!this.#connected) throw nodeError("ERR_SOCKET_DGRAM_NOT_CONNECTED", "Not connected");
    return { address: this.#connected.address, family: isIP(this.#connected.address) === 6 ? "IPv6" : "IPv4", port: this.#connected.port };
  }
  address(): { address: string; family: string; port: number } {
    if (!this.#bound || !this.#sock) throw nodeError("ERR_SOCKET_DGRAM_NOT_RUNNING", "Not running");
    const r = this.#sock.localAddress();
    if (!r.ok) throw netError(r.error, "getsockname");
    return { address: ipText(r.value.ip), family: r.value.ip.length === 16 ? "IPv6" : "IPv4", port: r.value.port };
  }
  close(cb?: () => void): this {
    if (this.#closed) { if (cb) loop.nextTick(cb as never, []); return this; }
    this.#closed = true;
    if (cb) this.once("close", cb);
    if (this.#watch) { loop.unwatch(this.#watch); this.#watch = null; }
    try { this.#sock?.drop(); } catch { /* gone */ }
    this.#sock = null;
    this.#ref.release();
    loop.nextTick(() => this.emit("close"), []);
    return this;
  }
  #option(which: "broadcast" | "ttl" | "receive-buffer" | "send-buffer", v: number): void {
    const r = this.#make().setOption(which, BigInt(v));
    if (!r.ok) throw netError(r.error, "setsockopt");
  }
  setBroadcast(on: boolean): void { this.#option("broadcast", on ? 1 : 0); }
  setTTL(ttl: number): number { this.#option("ttl", ttl); return ttl; }
  setRecvBufferSize(n: number): void { this.#option("receive-buffer", n); }
  setSendBufferSize(n: number): void { this.#option("send-buffer", n); }
  getRecvBufferSize(): number { const r = this.#make().getOption("receive-buffer"); return r.ok ? Number(r.value) : 0; }
  getSendBufferSize(): number { const r = this.#make().getOption("send-buffer"); return r.ok ? Number(r.value) : 0; }
  setMulticastTTL(n: number): number { return n; }
  setMulticastLoopback(on: boolean): boolean { return on; }
  setMulticastInterface(): void {}
  addMembership(): void { throw nodeError("ERR_OSSYS_NOT_SUPPORTED", "UDP multicast is not available in OSSys"); }
  dropMembership(): void { throw nodeError("ERR_OSSYS_NOT_SUPPORTED", "UDP multicast is not available in OSSys"); }
  addSourceSpecificMembership(): void { this.addMembership(); }
  dropSourceSpecificMembership(): void { this.dropMembership(); }
  ref(): this { this.#ref.ref(); return this; }
  unref(): this { this.#ref.unref(); return this; }
  getSendQueueSize(): number { return 0; }
  getSendQueueCount(): number { return 0; }
  [Symbol.asyncDispose](): Promise<void> { return new Promise((r) => this.close(() => r())); }
}

export function createSocket(type: ConstructorParameters<typeof Socket>[0], listener?: (msg: Buffer, rinfo: RemoteInfo) => void): Socket {
  return new Socket(type, listener);
}
export function makeDgram(): Record<string, unknown> { return { Socket, createSocket }; }
