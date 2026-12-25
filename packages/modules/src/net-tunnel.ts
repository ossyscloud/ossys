// The WireGuard tunnel (ADR 0114): loaded by the Net module only when a tunnel is set (ossys:tunnel's set-config), so
// that with none Net's only cost is one test of a field (`net.tunnel`). The tunnel itself is the service Tunnel
// (/bin/tunneld, toolchains/ports/tunneld/tunneld.c: lwIP and wireguard-lwip), a process the Services module starts
// when its socket is first connected to; this is what hands it work. One control connection carries the
// configuration and, both ways, the encrypted packets, which go to and come from the peer's endpoint as UDP through
// the relay (never routed again); one connection more for each stream or echo. The frames (a type byte, a length of
// four bytes, the bytes) are listed at the top of tunneld.c. Only modules may connect to its socket (net-local.ts).
import { err, ok, type Caller, type FsDescriptor, type NetEchoReply, type NetError, type NetLocalImpl, type Result, type TunnelTunnelConfig, type TunnelTunnelStatus } from "@ossys/abi";
import { ERROR_TEXT, formatIp, parseIp, sameIp, WINDOW, type DatagramConn, type Endpoint, type StreamConn, type StreamEvents, type Transport } from "./net-types.ts";

/** Where the service listens (/sys/services/tunnel.json). */
export const TUNNELD = "@ossys-tunnel";
const GONE = "the service Tunnel (/bin/tunneld), which carries the WireGuard tunnel, is not running (*services Tunnel says why)";
const SELF: Caller = { id: 0, kind: "module", name: "Net", onInterrupt: () => () => {} };
const utf8 = new TextEncoder();
const text = new TextDecoder();
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));

/** What the tunnel needs of the Net module. */
export interface TunnelHost {
  transport(): Promise<Result<Transport, NetError>>;
  resolve(name: string, family: number): Promise<Result<Uint8Array[], NetError>>;
  log(message: string): void;
}

/** A connection to the service: frames, those written while one is on its way sent together in the next write. */
class Wire {
  readonly #end: FsDescriptor;
  #held: Uint8Array = new Uint8Array(0);
  #queue: { frame: Uint8Array; then: (() => void) | undefined }[] = [];
  #writing = false;
  /** Bytes given to `write` that the service's socket has not taken yet. */
  pending = 0;

  constructor(end: FsDescriptor) { this.#end = end; }

  write(type: string, bytes: Uint8Array, then?: () => void): void {
    const frame = new Uint8Array(5 + bytes.length);
    frame[0] = type.charCodeAt(0);
    new DataView(frame.buffer).setUint32(1, bytes.length, true);
    frame.set(bytes, 5);
    this.pending += bytes.length;
    this.#queue.push({ frame, then });
    if (!this.#writing) void this.#flush();
  }

  async #flush(): Promise<void> {
    this.#writing = true;
    while (this.#queue.length) {
      const batch = this.#queue;
      this.#queue = [];
      const all = new Uint8Array(batch.reduce((n, f) => n + f.frame.length, 0));
      let at = 0;
      for (const f of batch) { all.set(f.frame, at); at += f.frame.length; }
      await this.#end.writeAsync(all).catch(() => {});
      all.fill(0); // (the configuration's frame holds the private key)
      for (const f of batch) { this.pending -= f.frame.length - 5; f.then?.(); }
    }
    this.#writing = false;
  }

  async #take(n: number): Promise<Uint8Array | null> {
    while (this.#held.length < n) {
      const r = await this.#end.readAsync(Math.max(n - this.#held.length, 262144)).catch(() => null);
      if (!r?.ok || r.value.length === 0) return null;
      if (!this.#held.length) { this.#held = r.value; continue; }
      const joined = new Uint8Array(this.#held.length + r.value.length);
      joined.set(this.#held);
      joined.set(r.value, this.#held.length);
      this.#held = joined;
    }
    const out = this.#held.subarray(0, n);
    this.#held = this.#held.subarray(n);
    return out;
  }

  /** The next frame; null if the service has gone. */
  async read(): Promise<{ type: string; bytes: Uint8Array } | null> {
    const head = await this.#take(5);
    const bytes = head && await this.#take(new DataView(head.buffer, head.byteOffset).getUint32(1, true));
    return head && bytes ? { type: String.fromCharCode(head[0]!), bytes } : null;
  }

  close(): void { void this.#end.dropAsync().catch(() => {}); }
}

/** An E frame: an error of the Net interface by name, and what to tell the user. */
function said(bytes: Uint8Array): { error: NetError; message: string } {
  const [name = "", ...rest] = text.decode(bytes).split(" ");
  return { error: name in ERROR_TEXT ? name as NetError : "io", message: rest.join(" ") };
}

interface Route { net: Uint8Array; bits: number }
function inPrefix(ip: Uint8Array, r: Route): boolean {
  if (ip.length !== r.net.length) return false;
  let bits = r.bits;
  for (let i = 0; bits > 0; i++, bits -= 8) {
    const mask = bits >= 8 ? 0xff : (0xff << (8 - bits)) & 0xff;
    if ((ip[i]! & mask) !== (r.net[i]! & mask)) return false;
  }
  return true;
}
const prefixText = (r: Route) => `${formatIp(r.net)}/${r.bits}`;

/** Splits "host:port" or "[v6]:port". */
function hostPort(endpoint: string): { host: string; port: number } | null {
  const m = /^\[([0-9a-fA-F:.]+)\]:(\d{1,5})$/.exec(endpoint) ?? /^([^:\s]+):(\d{1,5})$/.exec(endpoint);
  const port = m ? Number(m[2]) : 0;
  return m && port >= 1 && port <= 65535 ? { host: m[1]!, port } : null;
}

export class Tunnel implements Transport {
  readonly kind = "tunnel";
  readonly icmp = true;
  readonly #host: TunnelHost;
  readonly #local: NetLocalImpl;
  readonly #config: TunnelTunnelConfig;
  readonly #routes: Route[];
  readonly #address: Uint8Array;
  #on = true;
  #control: Promise<Result<Wire, NetError>> | null = null;
  #wire: Wire | null = null;
  #dgram: DatagramConn | null = null;
  #state: "idle" | "connecting" | "up" | "failed" = "idle";
  #problem = "";
  readonly #statusWaiters: ((s: Map<string, string>) => void)[] = [];

  /** A tunnel for the configuration, or what is wrong with it. */
  static make(config: TunnelTunnelConfig, host: TunnelHost, local: NetLocalImpl): Tunnel | string {
    const key = (k: Uint8Array) => k.length === 32;
    if (!key(config.privateKey)) return "the private key must be 32 bytes";
    if (!key(config.publicKey)) return "the peer's public key must be 32 bytes";
    if (config.presharedKey.length && !key(config.presharedKey)) return "the preshared key must be 32 bytes";
    const v4 = config.addresses.find((a) => a.ip.length === 4 && a.bits <= 32);
    if (!v4) return "the tunnel needs an IPv4 address (Address); IPv6 inside the tunnel is not built yet";
    if (config.mtu && (config.mtu < 1280 || config.mtu > 1420)) return "the MTU must be from 1280 to 1420";
    if (!hostPort(config.endpoint)) return "the endpoint must be host:port";
    if (!config.allowedIps.length) return "no AllowedIPs";
    if (config.allowedIps.length > 64) return "at most 64 AllowedIPs";
    if (config.allowedIps.some((a) => (a.ip.length !== 4 && a.ip.length !== 16) || a.bits > a.ip.length * 8)) return "an AllowedIPs entry is not an address with a prefix";
    if (config.dns.some((d) => d.length !== 4 && d.length !== 16)) return "a DNS entry is not an address";
    return new Tunnel(config, host, local, v4.ip);
  }

  private constructor(config: TunnelTunnelConfig, host: TunnelHost, local: NetLocalImpl, address: Uint8Array) {
    this.#config = { ...config, privateKey: config.privateKey.slice(), presharedKey: config.presharedKey.slice() };
    this.#host = host;
    this.#local = local;
    this.#address = address;
    this.#routes = config.allowedIps.map((a) => ({ net: a.ip.slice(), bits: a.bits }));
  }

  /**
   * Whether a connection to `ip` goes through the tunnel: in AllowedIPs while the tunnel is on. Never the machine's
   * own addresses (127.0.0.0/8, ::1, the any-address), whatever AllowedIPs says. An IPv6 address there is routed
   * here to be refused (IPv6 inside the tunnel is not built): never sent outside the tunnel.
   */
  routes(ip: Uint8Array): boolean {
    if (!this.#on) return false;
    if (ip.length === 4 ? ip[0] === 127 || ip.every((b) => b === 0) : ip.every((b, i) => b === (i === 15 ? 1 : 0)) || ip.every((b) => b === 0)) return false;
    return this.#routes.some((r) => inPrefix(ip, r));
  }

  #fail(message: string): void {
    this.#problem = message;
    this.#host.log(`tunnel: ${message}`);
  }

  /** The control connection, made when first wanted: the relay's datagram stream to the endpoint, then the service, configured. */
  #start(): Promise<Result<Wire, NetError>> {
    this.#control ??= (async (): Promise<Result<Wire, NetError>> => {
      this.#state = "connecting";
      const t = await this.#host.transport();
      if (!t.ok || t.value.kind !== "relay") {
        this.#fail("the tunnel sends UDP, which needs the ossys-netd helper or the site's relay (Configure > Network)");
        return err("network-unreachable");
      }
      const at = hostPort(this.#config.endpoint)!;
      const found = parseIp(at.host) ? ok([parseIp(at.host)!]) : await this.#host.resolve(at.host, 4);
      const ip = found.ok ? found.value.find((a) => a.length === 4) : undefined;
      if (!ip) { this.#fail(`the endpoint ${at.host} has no IPv4 address${found.ok ? "" : ` (${ERROR_TEXT[found.error]})`}`); return err("network-unreachable"); }
      const endpoint: Endpoint = { ip, port: at.port };
      let wire: Wire | null = null;
      const d = await t.value.openDatagram(false, 0, {
        datagram: (data, from) => { if (sameIp(from.ip, endpoint.ip) && from.port === endpoint.port) wire?.write("P", data); },
        closed: () => { this.#fail("the relay's UDP stream to the endpoint closed"); this.#stop(); },
      });
      if (!d.ok) { this.#fail(`the relay would not carry UDP to the endpoint (${ERROR_TEXT[d.error]})`); return err(d.error); }
      const c = await this.#local.connect(TUNNELD, new Uint8Array(0), 1, false, SELF);
      if (!c.ok) { d.value.conn.close(); this.#fail(GONE); return err("network-down"); }
      wire = new Wire(c.value.end);
      const lines = [`private ${b64(this.#config.privateKey)}`, `public ${b64(this.#config.publicKey)}`,
        ...(this.#config.presharedKey.length ? [`psk ${b64(this.#config.presharedKey)}`] : []),
        `address ${formatIp(this.#address)}/32`, `mtu ${this.#config.mtu || 1420}`, `keepalive ${this.#config.keepalive}`,
        ...this.#routes.filter((r) => r.net.length === 4).map((r) => `allowed ${prefixText(r)}`), `endpoint ${formatIp(ip)}:${at.port}`];
      const configText = utf8.encode(`${lines.join("\n")}\n`);
      wire.write("C", configText);
      configText.fill(0);
      const f = await wire.read();
      if (f?.type !== "K") {
        wire.close();
        d.value.conn.close();
        this.#fail(f?.type === "E" ? `the configuration was refused: ${said(f.bytes).message}` : GONE);
        return err(f?.type === "E" ? "invalid" : "network-down");
      }
      this.#wire = wire;
      this.#dgram = d.value.conn;
      this.#problem = "";
      void this.#serve(wire, d.value.conn, endpoint);
      return ok(wire);
    })().then((r) => { if (!r.ok) { this.#control = null; this.#state = "failed"; } return r; });
    return this.#control;
  }

  /** Reads the control connection: packets for the peer go out by the relay; status answers to whoever asked. */
  async #serve(wire: Wire, dgram: DatagramConn, endpoint: Endpoint): Promise<void> {
    for (;;) {
      const f = await wire.read();
      if (!f) break;
      if (f.type === "P") dgram.send(f.bytes.slice(), endpoint);
      else if (f.type === "S") {
        const s = new Map(text.decode(f.bytes).split("\n").filter(Boolean).map((l) => l.split(" ", 2) as [string, string]));
        this.#state = s.get("up") === "1" ? "up" : "connecting";
        this.#statusWaiters.splice(0).forEach((w) => w(s));
      }
    }
    if (this.#wire === wire) { if (this.#on) this.#fail(`the tunnel stopped: ${GONE}`); this.#stop(); }
  }

  /** Lets the service and the relay's stream go (the service then ends); the next use starts them again. */
  #stop(): void {
    this.#wire?.close();
    this.#dgram?.close();
    this.#wire = this.#dgram = null;
    this.#control = null;
    if (this.#state !== "failed") this.#state = "idle";
    this.#statusWaiters.splice(0).forEach((w) => w(new Map()));
  }

  /** A connection to the service for one stream or echo, after the control connection. */
  async #ask(type: "T" | "I", what: string): Promise<Result<Wire, NetError>> {
    const ctl = await this.#start();
    if (!ctl.ok) return ctl;
    const c = await this.#local.connect(TUNNELD, new Uint8Array(0), 1, false, SELF);
    if (!c.ok) { this.#fail(GONE); return err("network-down"); }
    const wire = new Wire(c.value.end);
    wire.write(type, utf8.encode(what));
    return ok(wire);
  }

  async openStream(remote: Endpoint, events: StreamEvents): Promise<Result<{ conn: StreamConn; local: Endpoint }, NetError>> {
    if (remote.ip.length !== 4) { this.#host.log("tunnel: IPv6 inside the tunnel is not built yet: refused, not sent outside it"); return err("network-unreachable"); }
    const w = await this.#ask("T", `${formatIp(remote.ip)} ${remote.port}`);
    if (!w.ok) return w;
    const f = await w.value.read();
    if (f?.type === "K") return ok({ conn: new Tunnelled(w.value, events), local: { ip: this.#address, port: 0 } });
    w.value.close();
    // (A connection that fails is the program's to hear of, not the tunnel's state: logged, not kept as its problem.)
    if (f?.type === "E") { const e = said(f.bytes); if (e.message) this.#host.log(`tunnel: ${formatIp(remote.ip)}:${remote.port}: ${e.message}`); return err(e.error); }
    return err("connection-reset");
  }

  /** Programs' UDP through the tunnel is not built yet: refused, never sent outside it. */
  openDatagram(): Promise<Result<{ conn: DatagramConn; local: Endpoint }, NetError>> { return Promise.resolve(err("network-unreachable")); }
  sendDatagram(): Result<number, NetError> {
    this.#host.log("tunnel: UDP through the tunnel is not built yet: refused, not sent outside it");
    return err("network-unreachable");
  }

  resolve(): Promise<Result<Uint8Array[], NetError>> { return Promise.resolve(err("name-unavailable")); }

  async echo(_host: string, ip: Uint8Array | null, sequence: number, size: number, timeoutMs: number): Promise<Result<NetEchoReply, NetError>> {
    if (!ip || ip.length !== 4) return err("network-unreachable");
    const w = await this.#ask("I", `${formatIp(ip)} ${sequence} ${Math.min(size, 1400)} ${timeoutMs}`);
    if (!w.ok) return w;
    const f = await w.value.read();
    w.value.close();
    if (f?.type === "D") {
      const [us = "0", ttl = "0"] = text.decode(f.bytes).split(" ");
      return ok({ roundTripUs: Math.min(Number(us), 0xffffffff), ttl: Number(ttl) & 0xff, responder: ip, icmp: true, method: "icmp" });
    }
    return err(f?.type === "E" ? said(f.bytes).error : "connection-reset");
  }

  /** On: the handshake is made now. Off: AllowedIPs go as without a tunnel, and the service ends. */
  async setOn(on: boolean): Promise<Result<void, string>> {
    this.#on = on;
    if (!on) { this.#stop(); this.#state = "idle"; this.#problem = ""; return ok(undefined); }
    const r = await this.#start();
    return r.ok ? ok(undefined) : err(this.#problem || ERROR_TEXT[r.error]);
  }

  async status(): Promise<TunnelTunnelStatus> {
    let s = new Map<string, string>();
    if (this.#wire) {
      const answer = new Promise<Map<string, string>>((resolve) => this.#statusWaiters.push(resolve));
      this.#wire.write("S", new Uint8Array(0));
      s = await answer;
    }
    return {
      state: !this.#on ? "off" : this.#state, endpoint: this.#config.endpoint,
      handshakeAgeMs: BigInt(s.get("handshake") ?? "-1"), sent: BigInt(s.get("sent") ?? "0"), received: BigInt(s.get("received") ?? "0"),
      allowedIps: this.#routes.map(prefixText), dns: this.#config.dns.map(formatIp), message: this.#problem,
    };
  }

  /** Forgotten: the key is wiped, the service ends. */
  close(): void {
    this.#on = false;
    this.#stop();
    this.#config.privateKey.fill(0);
    this.#config.presharedKey.fill(0);
  }
}

/** One stream through the tunnel: what the program sends goes to the service, and what comes back is handed on as the window allows. */
class Tunnelled implements StreamConn {
  readonly #wire: Wire;
  readonly #events: StreamEvents;
  #window = WINDOW;
  #out: Uint8Array[] = [];
  #reading = false;
  #state: "open" | "ended" | "done" | "closed" = "open";

  constructor(wire: Wire, events: StreamEvents) {
    this.#wire = wire;
    this.#events = events;
    this.#pump();
  }

  room(): number { return this.#state === "closed" ? 0 : Math.max(0, WINDOW - this.#wire.pending); }

  send(bytes: Uint8Array): void {
    if (this.#state !== "closed") this.#wire.write("D", bytes, () => this.#events.room());
  }

  #pump(): void {
    while (this.#out.length && this.#window > 0 && this.#state !== "closed") {
      const first = this.#out[0]!;
      const n = Math.min(first.length, this.#window);
      if (n === first.length) this.#out.shift();
      else this.#out[0] = first.subarray(n);
      this.#window -= n;
      this.#events.data(first.slice(0, n));
    }
    if (this.#state === "closed" || this.#state === "done" || this.#out.length) return;
    if (this.#state === "ended") { this.#state = "done"; this.#events.eof(); return; }
    if (this.#reading || this.#window <= 0) return;
    this.#reading = true;
    void this.#wire.read().then((f) => {
      this.#reading = false;
      if (this.#state === "closed") return;
      if (f?.type === "D") this.#out.push(f.bytes);
      else if (f?.type === "F") this.#state = "ended";
      else {
        this.close();
        this.#events.closed(f?.type === "E" ? said(f.bytes).error : "connection-reset");
      }
      this.#pump();
    });
  }

  grant(n: number): void {
    this.#window += n;
    this.#pump();
  }

  shutdown(): void { if (this.#state !== "closed") this.#wire.write("F", new Uint8Array(0)); }

  close(): void {
    if (this.#state === "closed") return;
    this.#state = "closed";
    this.#wire.close();
  }
}
