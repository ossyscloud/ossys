// The WireGuard tunnel (ADR 0114): loaded by the Net module only when a tunnel is set (ossys:tunnel's set-config), so
// that with none Net's only cost is one test of a field (`net.tunnel`). The tunnel itself is the service Tunnel
// (/bin/tunneld, toolchains/ports/tunneld/tunneld.c: lwIP and wireguard-lwip), a process the Services module starts
// when its socket is first connected to; this is what hands it work. One control connection carries the
// configuration and, both ways, the encrypted packets, which go to and come from the peer's endpoint as UDP through
// the relay (never routed again); one connection more for each stream or echo. The frames (a type byte, a length of
// four bytes, the bytes) are listed at the top of tunneld.c. Only modules may connect to its socket (net-local.ts).
//
// Here too: a standard WireGuard configuration file read (`parseConf`), key pairs made (`newKeyPair`), and the
// configuration kept sealed in this browser's storage (`loadKept`, `keep`), as the storage's own secrets are.
//
// A session (0.3): a tunnel an application sets for a while (!PIA's), the user's own put aside and kept with it, and
// the one port on which it may have connections taken in through its tunnel (`setForward`, `#arrived`).
//
// The user may keep several tunnels (0.4, ADR 0191), one of them in use: `Tunnel` is always that one (or a session's), and
// the rest are configurations held by `control` and kept sealed, which nothing here routes to or starts.
//
// And programs' HTTP requests (ADR 0143): what Net's http-request would give the browser's fetch, which cannot go through
// a tunnel, is handed, when its address is one the tunnel carries, to the service Carrier (/bin/carrierd,
// toolchains/ports/carrierd/carrierd.c: libcurl), whose sockets are a program's own and so are routed here like any
// other (`Tunnel.road`, `Tunnel.carry`). Its frames are listed at the top of carrierd.c; its socket is a module's alone too.
import { err, ok, type Caller, type FsDescriptor, type NetEchoReply, type NetError, type NetHttpHeader, type NetHttpRequest, type NetLocalImpl, type Result, type TunnelPrefix, type TunnelSessionStatus, type TunnelTunnelConfig, type TunnelTunnelStatus, type TunnelAdded, type TunnelKeptTunnel } from "@ossys/abi";
import { buildQuery, TYPE } from "./net-dns.ts";
import { ERROR_TEXT, formatIp, parseIp, sameIp, WINDOW, type DatagramConn, type DatagramEvents, type Endpoint, type StreamConn, type StreamEvents, type Transport } from "./net-types.ts";

/** Where the service listens (/sys/services/tunnel.json). */
export const TUNNELD = "@ossys-tunnel";
/** Where the service Carrier listens (/sys/services/carrier.json): under the tunnel's name, so guarded with it. */
export const CARRIERD = "@ossys-tunnel-http";
const GONE = "the service Tunnel (/bin/tunneld), which carries the WireGuard tunnel, is not running (*services Tunnel says why)";
const SELF: Caller = { id: 0, kind: "module", name: "Net", onInterrupt: () => () => {} };
const utf8 = new TextEncoder();
const text = new TextDecoder();
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
/**
 * Base64 of bytes as bytes of ASCII: a key so written is never a JavaScript string (which cannot be wiped), and the
 * caller zeroes it after use.
 */
function b64Bytes(b: Uint8Array): Uint8Array {
  const out = new Uint8Array(Math.ceil(b.length / 3) * 4);
  for (let i = 0, o = 0; i < b.length; i += 3, o += 4) {
    const n = (b[i]! << 16) | ((b[i + 1] ?? 0) << 8) | (b[i + 2] ?? 0);
    out[o] = B64.charCodeAt(n >> 18);
    out[o + 1] = B64.charCodeAt((n >> 12) & 63);
    out[o + 2] = i + 1 < b.length ? B64.charCodeAt((n >> 6) & 63) : 0x3d;
    out[o + 3] = i + 2 < b.length ? B64.charCodeAt(n & 63) : 0x3d;
  }
  return out;
}
/** Base64 as a string: for what is not secret (public keys). */
export const b64 = (b: Uint8Array) => text.decode(b64Bytes(b));
/** The bytes of base64 text (padded, nothing else in it), or null: decoded here, so no string ever holds the bytes (atob's would). */
function unb64(t: string): Uint8Array | null {
  if (t.length % 4) return null;
  const pad = t.endsWith("==") ? 2 : t.endsWith("=") ? 1 : 0;
  const out = new Uint8Array((t.length / 4) * 3 - pad);
  for (let i = 0, o = 0; i < t.length; i += 4) {
    let n = 0;
    for (let j = 0; j < 4; j++) {
      const c = t.charCodeAt(i + j), v = c === 0x3d && i + j >= t.length - pad ? 0 : B64.indexOf(t[i + j]!);
      if (v < 0) { out.fill(0); return null; }
      n = (n << 6) | v;
    }
    for (let j = 2; j >= 0; j--, n >>= 8) if (o + j < out.length) out[o + j] = n & 0xff;
    o += 3;
  }
  return out;
}
/** An IPv4 address and port as the bytes of a sockaddr_in: what a local listener's accept is told of a connection's ends (posix.ts, "Loopback TCP"). */
function sockaddr(ip: Uint8Array, port: number): number[] { return [2, 0, port >> 8, port & 0xff, ...ip, 0, 0, 0, 0, 0, 0, 0, 0]; }
/** The refusal of an address the tunnel carries while it cannot: what a user can act on, said once. */
const DOWN = "is in the tunnel's AllowedIPs, and the tunnel is not working, so it is refused (never sent outside the tunnel): see Configure > Network or `tunnel status`";
/** How long the relay's UDP to the endpoint is waited for after the relay is lost, the sessions kept meanwhile. */
const ROAM_MS = 120_000;

/** What the tunnel needs of the Net module. */
export interface TunnelHost {
  transport(): Promise<Result<Transport, NetError>>;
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
      // (One frame alone is written as it is: not copied again.)
      const all = batch.length === 1 ? batch[0]!.frame : new Uint8Array(batch.reduce((n, f) => n + f.frame.length, 0));
      let at = 0;
      if (batch.length > 1) for (const f of batch) { all.set(f.frame, at); at += f.frame.length; }
      await this.#end.writeAsync(all).catch(() => {});
      // (The configuration's frame holds the private key: wiped, as is the copy that was written.)
      for (const f of batch) { if (f.frame[0] === 0x43) { f.frame.fill(0); all.fill(0); } this.pending -= f.frame.length - 5; f.then?.(); }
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

/**
 * The X25519 points of small order, as libsodium lists them (the top bit is left out of the comparison, as X25519 leaves
 * it out): a peer's public key that is one of them makes the shared secret all zeros whatever the private key, which
 * anyone can then work out. WireGuard refuses them; so does Net, before any is handed to the service (whose X25519, in
 * wg-monocypher.h, refuses an all-zero result as well).
 */
const LOW_ORDER = ["00", "01", "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800", "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f"]
  .map((h) => Uint8Array.from(h.padEnd(64, "0").match(/../g)!, (x) => parseInt(x, 16)));
const lowOrder = (k: Uint8Array) => LOW_ORDER.some((p) => p.every((b, i) => b === (i === 31 ? k[i]! & 0x7f : k[i])));

/** Splits "host:port" or "[v6]:port". */
function hostPort(endpoint: string): { host: string; port: number } | null {
  const m = /^\[([0-9a-fA-F:.]+)\]:(\d{1,5})$/.exec(endpoint) ?? /^([^:\s]+):(\d{1,5})$/.exec(endpoint);
  const port = m ? Number(m[2]) : 0;
  return m && port >= 1 && port <= 65535 ? { host: m[1]!, port } : null;
}
/** An IPv4 address written as IPv6 (::ffff:a.b.c.d) is the IPv4 address, as `routes` takes it: reached by IPv4. */
const unmapped = (ip: Uint8Array) => ip.length === 16 && ip[10] === 0xff && ip[11] === 0xff && ip.subarray(0, 10).every((b) => b === 0) ? ip.slice(12) : ip;
const endpointIpOf = (endpoint: string) => { const at = hostPort(endpoint); const ip = at ? parseIp(at.host) : null; return ip ? unmapped(ip) : null; };

export class Tunnel implements Transport {
  readonly kind = "tunnel";
  readonly icmp = true;
  readonly #host: TunnelHost;
  readonly #local: NetLocalImpl;
  readonly #config: TunnelTunnelConfig;
  readonly #routes: Route[];
  /** AllowedIPs has 0.0.0.0/0: every address is the tunnel's (a name is refused even when it cannot be looked up). */
  readonly #everything: boolean;
  /** 0.0.0.0/0 and no IPv6 range: every IPv6 destination is routed here to be refused, never sent outside the tunnel. */
  readonly #allV6: boolean;
  /** The tunnel's IPv4 and IPv6 addresses (the first of each family in Address; either may be absent, not both). */
  readonly #address: Uint8Array | null;
  readonly #address6: Uint8Array | null;
  /** The endpoint's address, once known: never routed into the tunnel (its own packets go to it outside). */
  #endpointIp: Uint8Array | null;
  #on = true;
  #control: Promise<Result<Wire, NetError>> | null = null;
  #wire: Wire | null = null;
  #dgram: DatagramConn | null = null;
  #state: "idle" | "connecting" | "up" | "failed" = "idle";
  #problem = "";
  /** Another has taken its place, or it was forgotten: its keys are wiped, and it is never started again. */
  #closed = false;
  readonly #statusWaiters: ((s: Map<string, string>) => void)[] = [];

  /** A tunnel for the configuration, or what is wrong with it. */
  static make(config: TunnelTunnelConfig, host: TunnelHost, local: NetLocalImpl): Tunnel | string {
    const key = (k: Uint8Array) => k.length === 32;
    if (!key(config.privateKey)) return "the private key must be 32 bytes";
    if (!key(config.publicKey)) return "the peer's public key must be 32 bytes";
    if (lowOrder(config.publicKey)) return "the peer's public key is a point of small order, which would make the shared secret known to anyone: not a real key";
    if (config.presharedKey.length && !key(config.presharedKey)) return "the preshared key must be 32 bytes";
    if (config.addresses.some((a) => (a.ip.length !== 4 && a.ip.length !== 16) || a.bits > a.ip.length * 8)) return "an Address entry is not an address with a prefix";
    const v4 = config.addresses.find((a) => a.ip.length === 4), v6 = config.addresses.find((a) => a.ip.length === 16);
    if (!v4 && !v6) return "the tunnel needs an address (Address)";
    if (config.mtu && (config.mtu < 1280 || config.mtu > 1420)) return "the MTU must be from 1280 to 1420";
    if (!hostPort(config.endpoint)) return "the endpoint must be host:port";
    if (!config.allowedIps.length) return "no AllowedIPs";
    if (config.allowedIps.length > 64) return "at most 64 AllowedIPs";
    if (config.allowedIps.some((a) => (a.ip.length !== 4 && a.ip.length !== 16) || a.bits > a.ip.length * 8)) return "an AllowedIPs entry is not an address with a prefix";
    if (config.dns.some((d) => d.length !== 4 && d.length !== 16)) return "a DNS entry is not an address";
    if (config.dns.length > 16 || config.addresses.length > 16) return "at most 16 addresses and 16 DNS servers";
    if (config.endpoint.length > 261) return "the endpoint is too long for a host name and port";
    return new Tunnel(config, host, local, v4?.ip ?? null, v6?.ip ?? null, "");
  }

  /**
   * A tunnel held shut: this browser keeps one whose configuration could not be read (or set again), so which addresses
   * it carried is not known. It routes every address but the machine's own and refuses it, names too, saying `why`,
   * until it is cleared or a configuration is imported in its place (fail closed): never what was meant to go through a
   * tunnel sent outside it. Nothing of it is kept, and it starts no service.
   */
  static shut(why: string, host: TunnelHost, local: NetLocalImpl): Tunnel {
    const all = [{ ip: new Uint8Array(4), bits: 0 }, { ip: new Uint8Array(16), bits: 0 }];
    return new Tunnel({ privateKey: new Uint8Array(0), addresses: [], dns: [], mtu: 0, publicKey: new Uint8Array(0), presharedKey: new Uint8Array(0), endpoint: "", allowedIps: all, keepalive: 0 }, host, local, null, null, why);
  }

  /** Why this tunnel is held shut (`Tunnel.shut`); "" for one made from a configuration. */
  readonly blocked: string;

  private constructor(config: TunnelTunnelConfig, host: TunnelHost, local: NetLocalImpl, address: Uint8Array | null, address6: Uint8Array | null, blocked: string) {
    this.blocked = blocked;
    this.#config = { ...config, privateKey: config.privateKey.slice(), presharedKey: config.presharedKey.slice() };
    this.#host = host;
    this.#local = local;
    this.#address = address;
    this.#address6 = address6;
    this.#routes = config.allowedIps.map((a) => ({ net: a.ip.slice(), bits: a.bits }));
    this.#everything = this.#routes.some((r) => r.net.length === 4 && r.bits === 0);
    this.#allV6 = this.#everything && !this.#routes.some((r) => r.net.length === 16);
    this.#endpointIp = endpointIpOf(config.endpoint);
  }

  /** The service's last status: what *net shows of it (connections, TCP connections, memory), for finding a leak. */
  #said = new Map<string, string>();
  get service(): string {
    const s = this.#said;
    return this.#wire && s.has("streams") ? `; tunneld: ${s.get("streams")} connections, ${s.get("tcp")} TCP, ${Math.round(Number(s.get("memory")) / 1024)} KiB` : "";
  }

  /** The configuration, as kept (keys and all: for the sealed store alone). */
  get config(): TunnelTunnelConfig { return this.#config; }
  get on(): boolean { return this.#on; }
  /** Whether names are looked up through the tunnel: while it is on and its configuration names DNS servers it can reach. */
  get resolves(): boolean { return !!this.blocked || (this.#on && this.#config.dns.some((d) => d.length === 4 || this.carries6)); }
  /** Whether IPv6 goes through the tunnel: it has an IPv6 address and AllowedIPs an IPv6 range (else IPv6 routed here is refused). */
  get carries6(): boolean { return this.#address6 !== null && !this.#allV6 && this.#routes.some((r) => r.net.length === 16); }

  /**
   * Whether a connection to `ip` goes through the tunnel: in AllowedIPs while the tunnel is on. Never the machine's
   * own addresses (127.0.0.0/8, ::1, the any-address), whatever AllowedIPs says. An IPv6 address there is routed
   * here, carried when the tunnel has an IPv6 Address (`carries6`), else refused: never sent outside the tunnel; every
   * IPv6 address is routed here to be refused while AllowedIPs has 0.0.0.0/0 and no IPv6 range (a full tunnel would
   * otherwise leave IPv6 outside it).
   */
  routes(ip: Uint8Array): boolean {
    if (!this.#on) return false;
    // (An IPv4 address mapped into IPv6, ::ffff:a.b.c.d, is the IPv4 address: a literal so written is not a way round.)
    if (ip.length === 16 && ip[10] === 0xff && ip[11] === 0xff && ip.subarray(0, 10).every((b) => b === 0)) ip = ip.subarray(12);
    if (ip.length === 4 ? ip[0] === 127 || ip.every((b) => b === 0) : ip.every((b, i) => b === (i === 15 ? 1 : 0)) || ip.every((b) => b === 0)) return false;
    if (this.#endpointIp && sameIp(ip, this.#endpointIp)) return false;
    return (ip.length === 16 && this.#allV6) || this.#routes.some((r) => inPrefix(ip, r));
  }

  /** The refusal of an IPv6 destination routed here that the tunnel cannot carry, logged once. */
  refuse6<T>(): Result<T, NetError> {
    if (this.blocked) return this.#shut("IPv6");
    if (!this.#told6) this.#host.log(`tunnel: IPv6 destinations ${this.#allV6 ? "are refused while the tunnel is on (AllowedIPs has 0.0.0.0/0 and no IPv6 range)" : "in AllowedIPs are refused, as the tunnel has no IPv6 Address"}: they are never sent outside it`);
    this.#told6 = true;
    return err("network-unreachable");
  }
  #told6 = false;

  /** The refusal of an IPv4 destination routed here when the configuration's Address is IPv6 alone, logged once. */
  refuse4<T>(): Result<T, NetError> {
    if (this.blocked) return this.#shut("IPv4");
    if (!this.#told4) this.#host.log("tunnel: IPv4 destinations in AllowedIPs are refused, as the tunnel has no IPv4 Address: they are never sent outside it");
    this.#told4 = true;
    return err("network-unreachable");
  }
  #told4 = false;

  /** A refusal while the tunnel is held shut, the reason logged once. */
  #shut<T>(what: string): Result<T, NetError> {
    if (!this.#toldShut) this.#host.log(`tunnel: ${what} refused, and everything else the tunnel might carry: ${this.blocked}`);
    this.#toldShut = true;
    return err("network-unreachable");
  }
  #toldShut = false;

  /**
   * The road of a program's HTTP request (Net's http-request, an upload, a kept download) to `url`: "browser", the
   * browser's fetch as without a tunnel, when its host is not, and is not looked up as, an address the tunnel carries;
   * "service", by the service Carrier (`carry`), when it is, since the browser's fetch cannot go through the tunnel;
   * "refused" when its name cannot be looked up (so it may be one), or the tunnel is held shut. Looked up through the
   * tunnel's DNS or the relay, never the browser alone, whose lookups are HTTP requests themselves (the service
   * Fetch's); with neither the tunnel cannot be working, and a name is refused only under 0.0.0.0/0. Each refusal logged
   * once, as a WebSocket's is. OSSys's own requests (the image, the gate, storage, updates) are the page's and its
   * modules', which never come here.
   */
  async road(url: string, resolve: (name: string) => Promise<Result<Uint8Array[], NetError>>): Promise<"browser" | "service" | "refused"> {
    if (!this.#on) return "browser";
    if (this.blocked) { this.#shut("a program's HTTP request"); return "refused"; }
    let host: string;
    try { host = new URL(url).hostname.replace(/^\[|\]$/g, ""); } catch { return "browser"; }
    const ip = parseIp(host);
    let found: Result<Uint8Array[], NetError> | null = ip ? ok([ip.length === 16 && ip.subarray(0, 12).every((b, i) => b === (i < 10 ? 0 : 0xff)) ? ip.slice(12) : ip]) : null;
    if (!found && !this.resolves) {
      const t = await this.#host.transport();
      if (!t.ok || t.value.kind !== "relay") found = this.#everything ? err("network-unreachable") : ok([]);
    }
    found ??= await resolve(host);
    if (found.ok) return found.value.some((a) => this.routes(a)) ? "service" : "browser";
    const line = `a program's HTTP request to ${host} is refused: its name could not be looked up${this.resolves ? " through the tunnel" : ""}, so it may be an address the tunnel carries`;
    if (this.#on && !this.#told.has(line)) this.#host.log(line);
    this.#told.add(line);
    return "refused";
  }

  /** Whether a redirect the browser would not follow while the tunnel is on can be followed by the service: only with a relay (without one the service's sockets would be the browser's requests again). */
  async follows(): Promise<boolean> {
    const t = await this.#host.transport();
    return !this.blocked && t.ok && t.value.kind === "relay";
  }

  /**
   * A program's HTTP request made by the service Carrier (ADR 0143), which makes it with sockets of its own: each of its
   * connections, each hop of a redirect and each name it looks up is routed by Net as any program's is, so through the
   * tunnel where the tunnel carries the address and refused where it cannot, never sent outside it. `body` goes whole
   * (the caller has it whole for fetch too). The answer comes when the response's head has: its body is then read a
   * piece at a time (`reader`), the service holding the transfer while nothing reads. A timeout or the caller's
   * interrupt before then closes the connection, which gives the request up. `follow` false: a redirect is the answer,
   * not followed (the model's requests, whose key is for one address: net-model.ts).
   */
  async carry(request: NetHttpRequest, body: Uint8Array, caller: Caller, follow = true): Promise<Result<Carried, NetError>> {
    let url: URL;
    try { url = new URL(request.url); } catch { return err("invalid"); }
    url.hash = "";
    const method = request.method.toUpperCase() || "GET";
    // (What goes to the service is lines: a method, a header's name or a value that could make another line is refused.)
    const headers = request.headers.filter((h) => !UNSENT.has(h.name.toLowerCase()));
    if (!/^[A-Z]+$/.test(method) || headers.some((h) => !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(h.name) || /[\0\r\n]/.test(h.value))) return err("invalid");
    // (While there has been no handshake the service's connection would be refused at once: said here, without it.)
    if (this.#state === "failed" && this.#wire) { this.#refused(url.hostname); return err("network-unreachable"); }
    const head = utf8.encode(`${method}\n${url.href}\n${headers.map((h) => `${h.name}: ${h.value.trim()}\n`).join("")}`);
    let wire: Wire | null = null, ended: NetError | null = null;
    const end = (why: NetError) => { ended = why; wire?.close(); };
    const timer = request.timeoutMs > 0 ? setTimeout(() => end("timed-out"), request.timeoutMs) : undefined;
    const stop = caller.onInterrupt(() => end("intr"));
    try {
      // (Twice: a connection made as the service ended, idle, is lost with it, and the next starts it again.)
      for (let tries = 0; tries < 2; tries++) {
        const c = await this.#service(CARRIERD);
        if (ended) { if (c.ok) void c.value.end.dropAsync().catch(() => {}); return err(ended); }
        if (!c.ok) break;
        wire = new Wire(c.value.end);
        if (!follow) wire.write("N", new Uint8Array(0));
        wire.write("Q", head);
        if (method !== "GET" && method !== "HEAD") for (let at = 0; at < body.length; at += 262144) wire.write("D", body.subarray(at, at + 262144));
        wire.write("F", new Uint8Array(0));
        const f = await wire.read();
        if (ended) return err(ended);
        if (f?.type === "H") {
          const [status = "", from = "", statusText = "", ...lines] = text.decode(f.bytes).split("\n");
          const out: NetHttpHeader[] = [];
          for (const l of lines) { const at = l.indexOf(":"); if (at > 0) out.push({ name: l.slice(0, at).trim().toLowerCase(), value: l.slice(at + 1).trim() }); }
          return ok({ status: Number(status) || 0, statusText, url: from || url.href, headers: out, reader: new CarriedBody(wire) });
        }
        wire.close();
        if (f?.type === "E") {
          const e = said(f.bytes);
          this.#host.log(`a program's HTTP request to ${url.host}, made through the tunnel, failed: ${e.message || ERROR_TEXT[e.error]}`);
          return err(e.error);
        }
      }
      this.#host.log(`a program's HTTP request to ${url.host} is refused: the address is in the tunnel's AllowedIPs, and the service Carrier (/bin/carrierd), which makes such requests through the tunnel, is not running (*services Carrier says why)`);
      return err("network-unreachable");
    } finally {
      stop();
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  readonly #told = new Set<string>();

  #fail(message: string): void {
    this.#problem = message;
    this.#host.log(`tunnel: ${message}`);
  }

  /** The C frame's bytes, for the endpoint found: made here, the keys' base64 written straight into them, never a string; the caller wipes them. */
  #configFrame(endpoint: string): Uint8Array {
    const parts: Uint8Array[] = [utf8.encode("private "), b64Bytes(this.#config.privateKey), utf8.encode(`\npublic ${b64(this.#config.publicKey)}\n`),
      ...(this.#config.presharedKey.length ? [utf8.encode("psk "), b64Bytes(this.#config.presharedKey), utf8.encode("\n")] : []),
      utf8.encode(`${[...(this.#address ? [`address ${formatIp(this.#address)}/32`] : []), ...(this.carries6 ? [`address ${formatIp(this.#address6!)}/128`] : []),
        `mtu ${this.#config.mtu || 1420}`, `keepalive ${this.#config.keepalive}`,
        ...this.#routes.filter((r) => r.net.length === 4 || this.carries6).map((r) => `allowed ${prefixText(r)}`), `endpoint ${endpoint}`].join("\n")}\n`)];
    const bytes = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    parts.reduce((at, p) => { bytes.set(p, at); return at + p.length; }, 0);
    for (const p of parts) p.fill(0);
    return bytes;
  }

  /** The control connection, made when first wanted: the relay's datagram stream to the endpoint, then the service, configured. */
  #start(): Promise<Result<Wire, NetError>> {
    if (this.blocked) return Promise.resolve(this.#shut("the tunnel"));
    this.#control ??= (async (): Promise<Result<Wire, NetError>> => {
      this.#state = "connecting";
      const t = await this.#host.transport();
      if (!t.ok || t.value.kind !== "relay") {
        this.#fail("the tunnel sends UDP, which needs the ossys-netd helper or the site's relay (Configure > Network)");
        return err("network-unreachable");
      }
      const at = hostPort(this.#config.endpoint)!;
      // (The endpoint's name is looked up outside the tunnel, by the relay: it is how the tunnel is reached.)
      // Either family: a name's IPv4 address when it has one, else its IPv6 one; a literal as written. The one chosen
      // is kept to (no other is tried if it does not answer).
      const literal = endpointIpOf(this.#config.endpoint);
      const found = literal ? ok([literal]) : await t.value.resolve(at.host, 0);
      const ip = found.ok ? found.value.find((a) => a.length === 4) ?? found.value.find((a) => a.length === 16) : undefined;
      if (!ip) { this.#fail(`the endpoint ${at.host} has no address${found.ok ? "" : ` (${ERROR_TEXT[found.error]})`}`); return err("network-unreachable"); }
      const ipv6 = ip.length === 16;
      const endpoint: Endpoint = { ip, port: at.port };
      this.#endpointIp = ip;
      let wire: Wire | null = null;
      const events: DatagramEvents = {
        datagram: (data, from) => { if (sameIp(from.ip, endpoint.ip) && from.port === endpoint.port) wire?.write("P", data); },
        closed: () => { if (wire && this.#wire === wire) void this.#roam(wire, events, ipv6); else { this.#fail("the relay's UDP stream to the endpoint closed"); this.#stop(); } },
      };
      const d = await t.value.openDatagram(ipv6, 0, events);
      if (!d.ok) { this.#fail(`the relay would not carry UDP to the endpoint (${ERROR_TEXT[d.error]})`); return err(d.error); }
      // (The service a tunnel replaced a moment ago used ends by itself, and may take the connection and go without a
      // word: asked again then, a new one is started.)
      let f: Awaited<ReturnType<Wire["read"]>> = null;
      for (let tries = 0; !f && tries < 5 && this.#on; tries++) {
        if (tries) await new Promise((r) => setTimeout(r, 100 * tries));
        const c = await this.#service();
        if (!c.ok) break;
        wire = new Wire(c.value.end);
        const conf = this.#configFrame(ipv6 ? `[${formatIp(ip)}]:${at.port}` : `${formatIp(ip)}:${at.port}`);
        wire.write("C", conf);
        conf.fill(0);
        f = await wire.read();
        if (f?.type !== "K") wire.close();
        // (One that has not yet seen the replaced tunnel go still has that one's configuration: asked again too.)
        if (f?.type === "E" && said(f.bytes).message.includes("already configured")) f = null;
      }
      if (f?.type !== "K" || !wire || !this.#on) { // (off, or replaced, meanwhile: nothing of it is left)
        wire?.close();
        d.value.conn.close();
        if (this.#on) this.#fail(f?.type === "E" ? `the configuration was refused: ${said(f.bytes).message}` : GONE);
        return err(f?.type === "E" ? "invalid" : "network-down");
      }
      this.#wire = wire;
      this.#dgram = d.value.conn;
      if (this.#forward) wire.write("L", utf8.encode(String(this.#forward)));
      this.#problem = "";
      void this.#serve(wire, endpoint);
      return ok(wire);
    })().then((r) => { if (!r.ok) { this.#control = null; this.#state = "failed"; } return r; });
    return this.#control;
  }

  /** Reads the control connection: packets for the peer go out by the relay; status answers to whoever asked. */
  async #serve(wire: Wire, endpoint: Endpoint): Promise<void> {
    for (;;) {
      const f = await wire.read();
      if (!f) break;
      if (f.type === "P") this.#dgram?.send(f.bytes.slice(), endpoint);
      else if (f.type === "S") {
        const s = new Map(text.decode(f.bytes).split("\n").filter(Boolean).map((l) => l.split(" ", 2) as [string, string]));
        this.#said = s;
        this.#state = s.get("up") === "1" ? "up" : this.#state === "failed" ? "failed" : "connecting";
        if (this.#state === "up") this.#problem = this.#lastRefusal = "";
        this.#statusWaiters.splice(0).forEach((w) => w(s));
      } else if (f.type === "A") void this.#arrived(wire, text.decode(f.bytes));
    }
    if (this.#wire === wire) { if (this.#on) this.#fail(`the tunnel stopped: ${GONE}`); this.#stop(); }
  }

  /**
   * The relay's UDP to the endpoint was lost (the relay dropped, or its connection was made again): opened again as soon
   * as the relay is back, while the service and its sessions go on, as WireGuard roams. tunneld is told (R), and makes a
   * handshake at once, so that the peer learns the new address even when it is the one with data to send. Packets for
   * the peer meanwhile are lost, and TCP inside sends them again. Given up after ROAM_MS: then as when the service ends.
   */
  async #roam(wire: Wire, events: DatagramEvents, ipv6: boolean): Promise<void> {
    this.#dgram = null;
    this.#host.log("tunnel: the relay's UDP stream to the endpoint was lost: opening it again");
    for (const until = Date.now() + ROAM_MS; Date.now() < until;) {
      await new Promise((r) => setTimeout(r, 1000));
      if (this.#wire !== wire) return;
      const t = await this.#host.transport();
      if (this.#wire !== wire) return;
      if (!t.ok || t.value.kind !== "relay") continue;
      const d = await t.value.openDatagram(ipv6, 0, events);
      if (this.#wire !== wire) { if (d.ok) d.value.conn.close(); return; }
      if (!d.ok) continue;
      this.#dgram = d.value.conn;
      wire.write("R", new Uint8Array(0));
      this.#host.log("tunnel: the relay is back: the tunnel goes on");
      return;
    }
    this.#fail("the relay's UDP stream to the endpoint was lost, and the relay did not come back");
    this.#stop();
  }

  /** Lets the service and the relay's stream go (the service then ends); the next use starts them again. */
  #stop(): void {
    this.#wire?.close();
    this.#dgram?.close();
    this.#wire = this.#dgram = null;
    this.#control = null;
    if (this.#state !== "failed") this.#state = "idle";
    this.#endpointIp = endpointIpOf(this.#config.endpoint);
    this.#statusWaiters.splice(0).forEach((w) => w(new Map()));
  }

  /** A connection to the service: tried for 5 s while no one listens (the Services module starting it again after a failure). */
  async #service(where = TUNNELD): Promise<Awaited<ReturnType<NetLocalImpl["connect"]>>> {
    for (let tries = 0; ; tries++) {
      const c = await this.#local.connect(where, new Uint8Array(0), 1, false, SELF);
      if (c.ok || c.error !== "connection-refused" || tries >= 25) return c;
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  /**
   * A connection to the service for one stream, echo or UDP socket, after the control connection. While there has been
   * no handshake (`failed`, the service trying again in the background), refused at once: not after 15 s more. The
   * service says when one is made (an S frame unasked), and from then on what is routed goes again.
   */
  async #ask(type: "T" | "I" | "U", what: string): Promise<Result<Wire, NetError>> {
    if (this.#state === "failed" && this.#wire) return err("network-unreachable");
    const ctl = await this.#start();
    if (!ctl.ok) return ctl;
    const c = await this.#service();
    if (!c.ok) { if (this.#on) this.#fail(GONE); return err("network-down"); }
    // (Another tunnel took this one's place meanwhile: the service that answered may be the new one's, and what was asked
    // of this tunnel ends with it, never goes through another.)
    if (this.#wire !== ctl.value) { void c.value.end.dropAsync().catch(() => {}); return err("network-unreachable"); }
    const wire = new Wire(c.value.end);
    wire.write(type, utf8.encode(what));
    return ok(wire);
  }

  async openStream(remote: Endpoint, events: StreamEvents): Promise<Result<{ conn: StreamConn; local: Endpoint }, NetError>> {
    if (this.blocked) return this.#shut(formatIp(remote.ip));
    if (remote.ip.length !== 4 ? !this.carries6 : !this.#address) return remote.ip.length !== 4 ? this.refuse6() : this.refuse4();
    const w = await this.#ask("T", `${formatIp(remote.ip)} ${remote.port}`);
    if (!w.ok) { this.#refused(formatIp(remote.ip)); return w; }
    const f = await w.value.read();
    if (f?.type === "K") return ok({ conn: new Tunnelled(w.value, events), local: { ip: (remote.ip.length === 4 ? this.#address : this.#address6)!, port: 0 } });
    w.value.close();
    // (A connection that fails is the program's to hear of, not the tunnel's state: logged, not kept as its problem.)
    if (f?.type === "E") { const e = this.#heard(f.bytes); if (e.message) this.#host.log(`tunnel: ${formatIp(remote.ip)}:${remote.port}: ${e.message}`); return err(e.error); }
    return err("connection-reset");
  }

  // ---- Connections taken in: one port, asked for by a session (setForward), closed as shipped ----

  #forward = 0;
  #taken = 0;
  /** The port connections are taken in on (0: none), and how many have been handed to a program since it was set. */
  get forward(): number { return this.#forward; }
  get taken(): number { return this.#taken; }

  /** Takes TCP connections in on `port` of the tunnel's IPv4 address, or (0) no more, those taken in ended. What is wrong, or "". */
  async setForward(port: number): Promise<string> {
    if (port && (port < 1024 || port > 65535)) return "only a port from 1024 to 65535 can be taken in";
    if (port && (!this.#on || !this.#address)) return "connections are taken in only while the tunnel is on and has an IPv4 address";
    this.#forward = port;
    this.#taken = 0;
    if (!port) { this.#wire?.write("L", utf8.encode("0")); return ""; }
    const w = await this.#start();
    if (!w.ok) { this.#forward = 0; return this.#problem || ERROR_TEXT[w.error]; }
    w.value.write("L", utf8.encode(String(port)));
    if ((await this.#asked()).get("listen") === String(port)) return "";
    this.#forward = 0;
    return `port ${port} is in use by a connection inside the tunnel: try again shortly`;
  }

  /**
   * A connection has come in on the forwarded port: "id address port". It goes to the program here that listens on that
   * port on every address, as a loopback connection does (net-local.ts, posix.ts's "tcp:*4:<port>"), told where it
   * really comes from. One that listens on 127.0.0.1 alone asked not to be reached from outside, and a confined
   * personality's listeners are under names of their own: neither is looked for. Nor may a sender claim to be this machine.
   */
  async #arrived(wire: Wire, what: string): Promise<void> {
    const [id = "", from = "", fromPort = ""] = what.split(" ");
    const port = this.#forward, ip = parseIp(from);
    const refuse = () => wire.write("X", utf8.encode(id));
    if (!port || !this.#address || ip?.length !== 4 || ip[0] === 127 || ip[0] === 0) return refuse();
    const name = Uint8Array.from([...sockaddr(ip, Number(fromPort)), ...sockaddr(this.#address, port)]);
    let end: FsDescriptor | null = null;
    for (const key of [`tcp:*4:${port}`, `tcp:*6:${port}`]) {
      const c = await this.#local.connect(key, name, 1, false, SELF);
      if (c.ok) { end = c.value.end as FsDescriptor; break; }
    }
    if (!end) {
      const line = `tunnel: a connection to the forwarded port ${port} was refused: no program here listens on that port on every address (0.0.0.0)`;
      if (!this.#told.has(line)) this.#host.log(line);
      this.#told.add(line);
      return refuse();
    }
    const drop = () => void end.dropAsync().catch(() => {});
    const c = await this.#service();
    if (!c.ok) { drop(); return refuse(); }
    const w = new Wire(c.value.end);
    w.write("J", utf8.encode(id));
    if ((await w.read())?.type !== "K") { w.close(); return drop(); }
    this.#taken++;
    void splice(w, end).finally(() => { w.close(); drop(); });
  }

  /** An E frame read; a handshake that was never made is the tunnel's problem, kept for its status. */
  #heard(bytes: Uint8Array): { error: NetError; message: string } {
    const e = said(bytes);
    if (e.error === "timed-out" && e.message.startsWith("no handshake") && this.#state !== "up") { this.#problem = e.message; this.#state = "failed"; }
    return e;
  }

  /** Logs a refusal; the same one again only after the tunnel has worked in between (a program trying again and again logs once). */
  #refused(what: string): void {
    if (!this.#on) return; // (turned off, or replaced, meanwhile: it is not that the tunnel does not work)
    const line = `tunnel: ${what} ${DOWN}${this.#problem ? ` (${this.#problem})` : ""}`;
    if (line !== this.#lastRefusal) this.#host.log(line);
    this.#lastRefusal = line;
  }
  #lastRefusal = "";

  /** A UDP socket inside the tunnel, both families (an IPv6 destination it cannot carry is refused before: never sent outside). */
  async openDatagram(ipv6: boolean, _localPort: number, events: DatagramEvents): Promise<Result<{ conn: DatagramConn; local: Endpoint }, NetError>> {
    if (this.blocked) return this.#shut("UDP");
    const w = await this.#ask("U", "");
    if (!w.ok) { this.#refused("UDP"); return w; }
    const f = await w.value.read();
    if (f?.type !== "K") { w.value.close(); return err(f?.type === "E" ? said(f.bytes).error : "network-down"); }
    const conn = new TunnelDatagrams(w.value, events, (bytes) => this.#heard(bytes));
    return ok({ conn, local: { ip: (ipv6 && this.#address6) || this.#address || this.#address6!, port: Number(text.decode(f.bytes)) || 0 } });
  }

  /**
   * The addresses of a name, asked of the configuration's DNS servers through the tunnel: A, and AAAA while the tunnel
   * carries IPv6 (an IPv6 address it could not carry would only be refused). Two tries of each server, 2 s each.
   */
  async resolve(name: string): Promise<Result<Uint8Array[], NetError>> {
    if (this.blocked) { this.#shut(`the name ${name}`); return err("name-unavailable"); }
    let answered: ((r: Result<Uint8Array[], NetError> | null) => void) | null = null;
    let id = 0;
    const d = await this.openDatagram(false, 0, {
      datagram: (data) => { const r = parseDnsAnswer(data, id); if (r) answered?.(r); },
      closed: (e) => answered?.(err(e ?? "name-unavailable")),
    });
    if (!d.ok) return err(d.error === "network-unreachable" || d.error === "network-down" ? "name-unavailable" : d.error);
    const ask = async (server: Uint8Array, type: number): Promise<Result<Uint8Array[], NetError> | null> => {
      for (let tries = 0; tries < 2 && this.#on; tries++) {
        id = crypto.getRandomValues(new Uint16Array(1))[0]!;
        const query = buildQuery(id, name, type);
        const r = await new Promise<Result<Uint8Array[], NetError> | null>((resolve) => {
          answered = resolve;
          setTimeout(() => resolve(null), 2000);
          d.value.conn.send(query, { ip: server, port: 53 });
        });
        if (r) return r;
      }
      return null;
    };
    try {
      if (name.split(".").some((l) => l.length > 63)) return err("no-name");
      for (const server of this.#config.dns.filter((s) => s.length === 4 || this.carries6)) {
        const a = await ask(server, TYPE.A);
        if (!a || !(a.ok || a.error === "no-name")) continue; // (this server failed: the next)
        // (AAAA too, unless the name does not exist at all.)
        const aaaa = this.carries6 && a.ok ? await ask(server, TYPE.AAAA) : null;
        const all = [...(a.ok ? a.value : []), ...(aaaa?.ok ? aaaa.value : [])];
        return all.length ? ok(all) : err("no-name");
      }
      if (this.#on) this.#host.log(`tunnel: no DNS server through the tunnel answered for ${name}${this.#problem ? ` (${this.#problem})` : ""}`);
      return err("name-unavailable");
    } finally {
      d.value.conn.close();
    }
  }

  async echo(_host: string, ip: Uint8Array | null, sequence: number, size: number, timeoutMs: number): Promise<Result<NetEchoReply, NetError>> {
    if (!ip) return err("network-unreachable");
    if (this.blocked) return this.#shut(formatIp(ip));
    if (ip.length === 16 ? !this.carries6 : !this.#address) return ip.length === 16 ? this.refuse6() : this.refuse4();
    const w = await this.#ask("I", `${formatIp(ip)} ${sequence} ${Math.min(size, 1400)} ${timeoutMs}`);
    if (!w.ok) { this.#refused(formatIp(ip)); return w; }
    const f = await w.value.read();
    w.value.close();
    if (f?.type === "D") {
      const [us = "0", ttl = "0"] = text.decode(f.bytes).split(" ");
      return ok({ roundTripUs: Math.min(Number(us), 0xffffffff), ttl: Number(ttl) & 0xff, responder: ip, icmp: true, method: "icmp" });
    }
    return err(f?.type === "E" ? this.#heard(f.bytes).error : "connection-reset");
  }

  /**
   * On: the handshake is made now (`now` false: at the first use, as at a start from the kept configuration). Off:
   * AllowedIPs go as without a tunnel, and the service ends.
   */
  async setOn(on: boolean, now = true): Promise<Result<void, string>> {
    if (this.#closed) return err("another tunnel has taken its place, or it was forgotten");
    this.#on = on;
    if (!on) { this.#forward = 0; this.#stop(); this.#state = "idle"; this.#problem = ""; return ok(undefined); }
    if (!now) return ok(undefined);
    const r = await this.#start();
    return r.ok ? ok(undefined) : err(this.#problem || ERROR_TEXT[r.error]);
  }

  /** The service's status, asked now; empty while it is not running. */
  #asked(): Promise<Map<string, string>> {
    if (!this.#wire) return Promise.resolve(new Map());
    const answer = new Promise<Map<string, string>>((resolve) => this.#statusWaiters.push(resolve));
    this.#wire.write("S", new Uint8Array(0));
    return answer;
  }

  async status(): Promise<TunnelTunnelStatus> {
    const s = await this.#asked();
    if (this.blocked) return { state: "failed", endpoint: "", handshakeAgeMs: -1n, sent: 0n, received: 0n, allowedIps: this.#routes.map(prefixText), dns: [], message: this.blocked };
    return {
      state: !this.#on ? "off" : this.#state, endpoint: this.#config.endpoint,
      handshakeAgeMs: BigInt(s.get("handshake") ?? "-1"), sent: BigInt(s.get("sent") ?? "0"), received: BigInt(s.get("received") ?? "0"),
      allowedIps: this.#routes.map(prefixText), dns: this.#config.dns.map(formatIp), message: this.#problem,
    };
  }

  /** Forgotten: the key is wiped, the service ends. */
  close(): void {
    this.#closed = true;
    this.#on = false;
    this.#stop();
    this.#config.privateKey.fill(0);
    this.#config.presharedKey.fill(0);
  }
}

/** Request headers that are the connection's own, or Net's (as its fetch leaves them out: the service sets its own). */
const UNSENT = new Set(["host", "connection", "content-length", "transfer-encoding", "keep-alive", "upgrade", "te", "accept-encoding", "expect", "ossys-keep"]);

/** A response the service Carrier is making: its head, and its body to be read. */
export interface Carried { status: number; statusText: string; url: string; headers: NetHttpHeader[]; reader: CarriedBody }

/** A carried response's body, read as a stream's reader is (one read at a time, in order); `cancel` gives the rest up. */
export class CarriedBody {
  readonly #wire: Wire;
  #last: Promise<unknown> = Promise.resolve();
  #done = false;
  constructor(wire: Wire) { this.#wire = wire; }
  read(): Promise<{ done: boolean; value?: Uint8Array }> {
    const next = this.#last.then(async () => {
      if (this.#done) return { done: true };
      const f = await this.#wire.read();
      if (f?.type === "D") return { done: false, value: f.bytes };
      this.#done = true;
      this.#wire.close();
      if (f?.type !== "F") throw new Error("the response broke off");
      return { done: true };
    });
    this.#last = next.catch(() => {});
    return next;
  }
  /** The whole of what is left. */
  async bytes(): Promise<Uint8Array> {
    const pieces: Uint8Array[] = [];
    for (let r = await this.read(); !r.done; r = await this.read()) pieces.push(r.value!);
    const all = new Uint8Array(pieces.reduce((n, p) => n + p.length, 0));
    pieces.reduce((at, p) => { all.set(p, at); return at + p.length; }, 0);
    return all;
  }
  cancel(): Promise<void> { this.#done = true; this.#wire.close(); return Promise.resolve(); }
}

/**
 * A connection taken in, `w` to the service and `end` to the program that accepted it: bytes both ways, each direction
 * held to its reader's pace and ended by itself; done when both have ended, either side has gone, or the program has
 * closed its end altogether (so a far end that never closes holds nothing here).
 */
async function splice(w: Wire, end: FsDescriptor): Promise<void> {
  const out = async () => {
    for (;;) {
      const r = await end.readAsync(65536);
      if (!r.ok) throw new Error(r.error);
      if (!r.value.length) break;
      await new Promise<void>((done) => w.write("D", r.value, done));
    }
    await new Promise<void>((done) => w.write("F", new Uint8Array(0), done));
  };
  const back = async () => {
    for (let f = await w.read(); f?.type !== "F"; f = await w.read()) {
      if (f?.type !== "D" || !(await end.writeAsync(f.bytes)).ok) throw new Error("gone");
    }
    await end.shutDownAsync(false, true);
  };
  const sent = out();
  const closed = sent.then(() => end.pollAsync(0, -1)); // (asks for nothing: answered when the program's end has gone)
  await Promise.race([Promise.all([sent, back()]), closed]).catch(() => {});
  // (Whichever way it ended, the caller lets both ends go, which ends what still waits.)
  closed.catch(() => {});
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

/** A UDP socket inside the tunnel: each D frame one datagram, the other end's address (its length first) and port before the data. */
class TunnelDatagrams implements DatagramConn {
  readonly #wire: Wire;
  #closed = false;

  constructor(wire: Wire, events: DatagramEvents, heard: (bytes: Uint8Array) => { error: NetError }) {
    this.#wire = wire;
    void (async () => {
      for (;;) {
        const f = await wire.read();
        if (this.#closed) return;
        const n = f?.type === "D" ? f.bytes[0]! : 0;
        if ((n === 4 || n === 16) && f!.bytes.length >= 3 + n) events.datagram(f!.bytes.slice(3 + n), { ip: f!.bytes.slice(1, 1 + n), port: (f!.bytes[1 + n]! << 8) | f!.bytes[2 + n]! });
        else if (f?.type !== "D") { this.close(); events.closed(f?.type === "E" ? heard(f.bytes).error : null); return; }
      }
    })();
  }

  send(data: Uint8Array, to: Endpoint): void {
    if (this.#closed) return;
    const n = to.ip.length, frame = new Uint8Array(3 + n + data.length);
    frame[0] = n;
    frame.set(to.ip, 1);
    frame[1 + n] = to.port >> 8;
    frame[2 + n] = to.port & 0xff;
    frame.set(data, 3 + n);
    this.#wire.write("D", frame);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#wire.close();
  }
}

// ---- DNS through the tunnel ------------------------------------------------------------------------

/** The addresses (A and AAAA records) in an answer to question `id`; null if it is not that answer. */
function parseDnsAnswer(m: Uint8Array, id: number): Result<Uint8Array[], NetError> | null {
  if (m.length < 12 || ((m[0]! << 8) | m[1]!) !== id || !(m[2]! & 0x80)) return null;
  const rcode = m[3]! & 0x0f;
  if (rcode === 3) return err("no-name");
  if (rcode !== 0) return err("name-unavailable");
  const skipName = (at: number): number => {
    while (at < m.length) {
      const n = m[at]!;
      if (n === 0) return at + 1;
      if ((n & 0xc0) === 0xc0) return at + 2;
      at += 1 + n;
    }
    return m.length;
  };
  let at = 12;
  for (let q = (m[4]! << 8) | m[5]!; q > 0; q--) at = skipName(at) + 4;
  const found: Uint8Array[] = [];
  for (let a = (m[6]! << 8) | m[7]!; a > 0 && at < m.length; a--) {
    at = skipName(at);
    if (at + 10 > m.length) break;
    const type = (m[at]! << 8) | m[at + 1]!, length = (m[at + 8]! << 8) | m[at + 9]!;
    if (((type === 1 && length === 4) || (type === 28 && length === 16)) && at + 10 + length <= m.length) found.push(m.slice(at + 10, at + 10 + length));
    at += 10 + length;
  }
  return ok(found); // (none, for a name with no records of this type: the caller says "no-name" if no type has any)
}

// ---- A WireGuard configuration file ---------------------------------------------------------------

/** The keys of each section that OSSys reads, and those it knows but does not use (said so, not dropped silently). */
const READ = { interface: ["privatekey", "address", "dns", "mtu"], peer: ["publickey", "presharedkey", "endpoint", "allowedips", "persistentkeepalive"] };
const NOT_USED: Record<string, string> = {
  listenport: "OSSys does not listen for the peer: it always starts the handshake",
  table: "there is no routing table here: AllowedIPs are the routes", fwmark: "there is no routing table here",
  preup: "scripts are not run", postup: "scripts are not run", predown: "scripts are not run", postdown: "scripts are not run",
  saveconfig: "the configuration is kept by Configure",
};

function prefixOf(text: string): TunnelPrefix | null {
  const [a = "", bits] = text.split("/");
  const ip = parseIp(a.trim());
  if (!ip) return null;
  if (bits !== undefined && !/^\s*\d{1,3}\s*$/.test(bits)) return null;
  const n = bits === undefined ? ip.length * 8 : Number(bits);
  return n >= 0 && n <= ip.length * 8 ? { ip, bits: n } : null;
}

/**
 * A standard WireGuard configuration file ([Interface] and one [Peer]) as a configuration, with what was not used of it
 * (keys OSSys knows and does not use, unknown keys, search domains), or what is wrong.
 * `key` is the private key for a file without a PrivateKey, the one made by New key or another, of which `whose` is said.
 */
export function parseConf(textIn: string, key: Uint8Array | null, whose = "the key made by New key is used"): { config: TunnelTunnelConfig; notes: string[] } | string {
  if (textIn.length > 65536) return "the file is larger than 64 KiB: not a WireGuard configuration";
  const notes: string[] = [];
  const config: TunnelTunnelConfig = { privateKey: new Uint8Array(0), addresses: [], dns: [], mtu: 0, publicKey: new Uint8Array(0), presharedKey: new Uint8Array(0), endpoint: "", allowedIps: [], keepalive: 0 };
  let section = "", peers = 0;
  const lines = textIn.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.replace(/#.*/, "").trim();
    if (!line) continue;
    const head = /^\[(.+)\]$/.exec(line);
    if (head) {
      section = head[1]!.trim().toLowerCase();
      if (section === "peer" && ++peers > 1) return "the file has more than one [Peer]: OSSys's tunnel has one peer";
      if (section !== "interface" && section !== "peer") notes.push(`line ${i + 1}: the section [${head[1]}] is not WireGuard's: ignored`);
      continue;
    }
    const m = /^([A-Za-z]+)\s*=\s*(.*)$/.exec(line);
    if (!m) return `line ${i + 1} is not "Key = value"`;
    const name = m[1]!.toLowerCase(), value = m[2]!.trim();
    if (section !== "interface" && section !== "peer") { if (!section) return `line ${i + 1}: "${m[1]}" comes before [Interface]`; continue; }
    if (!(READ[section] as string[]).includes(name)) {
      notes.push(Object.hasOwn(NOT_USED, name) ? `${m[1]} (line ${i + 1}) is not used: ${NOT_USED[name]}` : `${m[1]} (line ${i + 1}) is not a key of [${section === "peer" ? "Peer" : "Interface"}] that OSSys knows: ignored`);
      continue;
    }
    const list = value.split(",").map((v) => v.trim()).filter(Boolean);
    const key32 = (what: string): Uint8Array | string => { const k = unb64(value); return k && k.length === 32 ? k : `${what} (line ${i + 1}) is not a key: 44 characters of base64`; };
    switch (name) {
      case "privatekey": { const k = key32("PrivateKey"); if (typeof k === "string") return k; config.privateKey = k; break; }
      case "publickey": { const k = key32("PublicKey"); if (typeof k === "string") return k; config.publicKey = k; break; }
      case "presharedkey": { const k = key32("PresharedKey"); if (typeof k === "string") return k; config.presharedKey = k; break; }
      case "address":
        for (const a of list) {
          const p = prefixOf(a);
          if (!p) return `Address (line ${i + 1}): "${a}" is not an address`;
          config.addresses.push(p);
        }
        break;
      case "dns":
        for (const a of list) {
          const ip = parseIp(a);
          if (!ip) notes.push(`DNS ${a} is not used: search domains are not kept`);
          else config.dns.push(ip);
        }
        break;
      case "mtu": config.mtu = /^\d{1,5}$/.test(value) ? Number(value) : NaN; if (!Number.isInteger(config.mtu)) return `MTU (line ${i + 1}) is not a number`; break;
      case "endpoint": config.endpoint = value; break;
      case "allowedips":
        for (const a of list) { const p = prefixOf(a); if (!p) return `AllowedIPs (line ${i + 1}): "${a}" is not an address with a prefix`; config.allowedIps.push(p); }
        break;
      case "persistentkeepalive": config.keepalive = value === "off" ? 0 : /^\d{1,5}$/.test(value) ? Number(value) : NaN; if (!Number.isInteger(config.keepalive) || config.keepalive < 0 || config.keepalive > 65535) return `PersistentKeepalive (line ${i + 1}) is not a number of seconds`; break;
    }
  }
  if (!peers) return "the file has no [Peer]";
  if (!config.privateKey.length) {
    if (!key) return "the file has no PrivateKey: press New key first (its public key goes to the server), or add one";
    config.privateKey = key.slice();
    notes.push(`no PrivateKey in the file: ${whose}`);
  }
  if (!config.publicKey.length) return "the [Peer] has no PublicKey";
  if (!config.endpoint) return "the [Peer] has no Endpoint: OSSys always starts the handshake, so it needs one";
  // (What the file means for names, said when it is not what one might expect: as Tunnel.resolves and resolve decide.)
  const carries6 = config.addresses.some((a) => a.ip.length === 16) && config.allowedIps.some((a) => a.ip.length === 16);
  for (const d of config.dns) if (d.length === 16 && !carries6) notes.push(`DNS ${formatIp(d)} is never asked: it is an IPv6 address, and this tunnel does not carry IPv6 (that needs an IPv6 Address and an IPv6 range in AllowedIPs)`);
  if (config.allowedIps.some((a) => a.bits === 0) && !config.dns.some((d) => d.length === 4 || carries6)) {
    notes.push(`AllowedIPs sends everything through the tunnel, but ${config.dns.length ? "no DNS server it can reach is" : "no DNS server is"} named: names are still looked up outside it, by the relay (the computer running ossys-netd, or the site's relay; while there is none, the browser's DNS over HTTPS), which sees each name looked up; the connections to the addresses found go through the tunnel. Add a DNS line with a name server reached through the tunnel to look names up there`);
  }
  return { config, notes };
}

/** A configuration as the text of a file, without its private key or its preshared key: what may be shown of one. */
export function textOf(c: TunnelTunnelConfig): string {
  const list = (l: TunnelPrefix[]) => l.map((a) => `${formatIp(a.ip)}/${a.bits}`).join(", ");
  return ["[Interface]", ...(c.addresses.length ? [`Address = ${list(c.addresses)}`] : []), ...(c.dns.length ? [`DNS = ${c.dns.map(formatIp).join(", ")}`] : []),
    ...(c.mtu ? [`MTU = ${c.mtu}`] : []), "", "[Peer]", `PublicKey = ${b64(c.publicKey)}`, `Endpoint = ${c.endpoint}`, `AllowedIPs = ${list(c.allowedIps)}`,
    ...(c.keepalive ? [`PersistentKeepalive = ${c.keepalive}`] : [])].join("\n") + "\n";
}

// ---- Keys ------------------------------------------------------------------------------------------

/** PKCS #8's wrapping of an X25519 private key, before its 32 bytes. */
const PKCS8 = Uint8Array.of(0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20);

/** A new key pair, made here (WebCrypto's X25519); or why not. The private key never leaves the Net module. */
export async function newKeyPair(): Promise<{ privateKey: Uint8Array; publicKey: Uint8Array } | string> {
  try {
    const pair = await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"]) as CryptoKeyPair;
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
    const privateKey = pkcs8.slice(pkcs8.length - 32);
    pkcs8.fill(0);
    return { privateKey, publicKey: new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)) };
  } catch (e) {
    return `this browser cannot make an X25519 key (${e instanceof Error ? e.message : String(e)}): make one with wg genkey elsewhere and put it in the file`;
  }
}

/**
 * The public key of a private key, base64; "" where this browser cannot say. X25519 of the key and the curve's base
 * point (9), which is the public key: the private key is imported as one that cannot be read out again (exporting it
 * as JWK, as before, put it in a string, which cannot be wiped).
 */
export async function publicKeyOf(privateKey: Uint8Array): Promise<string> {
  const der = new Uint8Array(PKCS8.length + 32);
  der.set(PKCS8);
  der.set(privateKey, PKCS8.length);
  try {
    const k = await crypto.subtle.importKey("pkcs8", der, { name: "X25519" }, false, ["deriveBits"]);
    const base = await crypto.subtle.importKey("raw", Uint8Array.of(9, ...new Uint8Array(31)), { name: "X25519" }, true, []);
    return b64(new Uint8Array(await crypto.subtle.deriveBits({ name: "X25519", public: base }, k, 256)));
  } catch {
    return "";
  } finally {
    der.fill(0);
  }
}

// ---- Kept in this browser --------------------------------------------------------------------------

/**
 * What is kept of the tunnel: the configuration (keys and all) and whether it is on, or a key made by New key before any
 * configuration. In IndexedDB (this browser's storage, which no program reaches), sealed by AES-GCM under a key that
 * cannot be read out (a non-extractable WebCrypto key kept beside it), as the storage's own secrets are; never in
 * /home, Choices, a snapshot or a log. Log out forgets it with the rest (forgetAccount in the page's account.ts).
 */
export interface Kept {
  config: TunnelTunnelConfig | null;
  on: boolean;
  key: Uint8Array | null;
  /** The configuration is a session's (set-session), and the user's own tunnel put aside meanwhile, if there is one. */
  session?: boolean;
  aside?: Aside | null;
  /** What the application that sets sessions keeps (keep-ticket). */
  ticket?: Uint8Array | null;
  /** The user's several tunnels (0.4), kept in a record of its own; absent for one alone under the name it is given by itself. */
  list?: List | null;
}
/** One of the user's tunnels: `config` null for the one in use, whose configuration is the tunnel's own (or what is put aside). */
export interface Slot { id: number; name: string; config: TunnelTunnelConfig | null }
export interface List { chosen: number; next: number; slots: Slot[] }
export interface Aside { config: TunnelTunnelConfig; on: boolean }
export const KEPT_DB = "ossys-tunnel";

/** One transaction on the store: what `act` asks is done whole or not at all, and has been written when this answers. */
function kept<T>(mode: IDBTransactionMode, act: (s: IDBObjectStore) => IDBRequest[]): Promise<T[]> {
  return new Promise((done, fail) => {
    const open = indexedDB.open(KEPT_DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore("kept");
    open.onerror = () => fail(open.error);
    open.onsuccess = () => {
      const db = open.result, tx = db.transaction("kept", mode), asked = act(tx.objectStore("kept"));
      tx.oncomplete = () => { done(asked.map((r) => r.result as T)); db.close(); };
      tx.onabort = () => { fail(tx.error); db.close(); };
    };
  });
}

/** Whether this place keeps anything (IndexedDB: a page's workers have it; Node's do not). */
export const canKeep = () => typeof indexedDB !== "undefined";

/**
 * The record sealed (since 1.5): bytes, never JSON, so the keys are never in a string. "OSTK" and 1; flags (1 on, 2 a
 * configuration follows, 4 a New key's private key follows); that key (32 bytes); then the configuration: its private
 * key and the peer's public key (32 bytes each), the preshared key's length (0 or 32) and it, the MTU and keepalive (two
 * bytes each, high first), the endpoint (its length in two bytes, then UTF-8), and the addresses, AllowedIPs and DNS
 * servers, each list a count (one byte) of entries (an address's length, 4 or 16, the address, and but for DNS its
 * prefix length). Then, since tunnel 0.3, each only if its flag is set: the user's own tunnel put aside (16: a byte, 1 if
 * it was on, and a configuration as above) and the ticket (32: its length in two bytes, and it); 8 says that the
 * configuration is a session's.
 *
 * It holds the tunnel in use alone, and its form is not to change: an older OSSys in this browser reads it (one that finds
 * bytes it does not know holds the tunnel shut). The user's others are in the second record (`listRecordOf`), which an older one
 * neither reads nor writes.
 */
const MAGIC = [0x4f, 0x53, 0x54, 0x4b, 1];
/** The second record: "OSTL" and 1; the number of the one in use and the next to be given (four bytes each, high first); a count (one byte) of tunnels, each its number, its name (a length in one byte, then UTF-8), and 1 and a configuration as in the first record, or 0 for the one in use, whose configuration is there. */
const LIST_MAGIC = [0x4f, 0x53, 0x54, 0x4c, 1];

function writer(magic: number[]) {
  const out: number[] = [...magic];
  const put = (b: Uint8Array) => { for (const x of b) out.push(x); };
  const u16 = (n: number) => out.push((n >> 8) & 0xff, n & 0xff);
  const list = (l: Uint8Array[] | TunnelPrefix[]) => {
    out.push(l.length);
    for (const e of l) { const ip = e instanceof Uint8Array ? e : e.ip; out.push(ip.length); put(ip); if (!(e instanceof Uint8Array)) out.push(e.bits); }
  };
  const conf = (c: TunnelTunnelConfig) => {
    put(c.privateKey); put(c.publicKey); out.push(c.presharedKey.length); put(c.presharedKey);
    u16(c.mtu); u16(c.keepalive);
    const e = utf8.encode(c.endpoint);
    u16(e.length); put(e);
    list(c.addresses); list(c.allowedIps); list(c.dns);
  };
  /** The bytes, what they were gathered in wiped. */
  const done = () => { const bytes = Uint8Array.from(out); out.fill(0); return bytes; };
  return { u8: (n: number) => void out.push(n), u16, u32: (n: number) => { u16(n >>> 16); u16(n & 0xffff); }, put, conf, done };
}

export function recordOf(k: Kept): Uint8Array<ArrayBuffer> {
  const w = writer(MAGIC);
  w.u8((k.on ? 1 : 0) | (k.config ? 2 : 0) | (k.key ? 4 : 0) | (k.session ? 8 : 0) | (k.aside ? 16 : 0) | (k.ticket?.length ? 32 : 0));
  if (k.key) w.put(k.key);
  if (k.config) w.conf(k.config);
  if (k.aside) { w.u8(k.aside.on ? 1 : 0); w.conf(k.aside.config); }
  if (k.ticket?.length) { w.u16(k.ticket.length); w.put(k.ticket); }
  return w.done();
}

export function listRecordOf(l: List): Uint8Array<ArrayBuffer> {
  const w = writer(LIST_MAGIC);
  w.u32(l.chosen); w.u32(l.next); w.u8(l.slots.length);
  for (const s of l.slots) {
    const name = utf8.encode(s.name);
    w.u32(s.id); w.u8(name.length); w.put(name); w.u8(s.config ? 1 : 0);
    if (s.config) w.conf(s.config);
  }
  return w.done();
}

function reader(b: Uint8Array, magic: number[]) {
  if (!magic.every((m, i) => b[i] === m)) throw new Error("not a kept tunnel");
  let at = magic.length;
  const take = (n: number) => { if (at + n > b.length) throw new Error("a kept tunnel cut short"); const r = b.slice(at, at + n); at += n; return r; };
  const u8 = () => take(1)[0]!;
  const u16 = () => { const r = take(2); return (r[0]! << 8) | r[1]!; };
  const ip = () => { const n = u8(); if (n !== 4 && n !== 16) throw new Error("a kept address is not one"); return take(n); };
  const prefixes = () => Array.from({ length: u8() }, () => ({ ip: ip(), bits: u8() }));
  const conf = (): TunnelTunnelConfig => {
    const privateKey = take(32), publicKey = take(32), presharedKey = take(u8()), mtu = u16(), keepalive = u16(), endpoint = text.decode(take(u16()));
    return { privateKey, publicKey, presharedKey, mtu, keepalive, endpoint, addresses: prefixes(), allowedIps: prefixes(), dns: Array.from({ length: u8() }, ip) };
  };
  return { take, u8, u16, u32: () => u16() * 65536 + u16(), conf, end: () => { if (at !== b.length) throw new Error("a kept tunnel has bytes after its end"); } };
}

/** The second record read back; throws if it is not one. */
export function listOf(b: Uint8Array): List {
  const r = reader(b, LIST_MAGIC);
  const chosen = r.u32(), next = r.u32();
  const slots = Array.from({ length: r.u8() }, (): Slot => ({ id: r.u32(), name: text.decode(r.take(r.u8())), config: r.u8() ? r.conf() : null }));
  r.end();
  return { chosen, next, slots };
}

/**
 * A record read back: this format, or 1.4.0's JSON (`old`, which the caller writes again in this one). Throws if it is
 * neither.
 */
export function keptOf(b: Uint8Array): Kept & { old: boolean } {
  if (b[0] === 0x7b) return { ...fromJson(text.decode(b)), old: true };
  const { take, u8, u16, conf, end } = reader(b, MAGIC);
  const flags = u8();
  const key = flags & 4 ? take(32) : null;
  const config = flags & 2 ? conf() : null;
  const aside = flags & 16 ? { on: u8() === 1, config: conf() } : null;
  const ticket = flags & 32 ? take(u16()) : null;
  end();
  return { on: (flags & 1) !== 0, key, config, old: false, ...(flags & 8 ? { session: true } : {}), ...(aside ? { aside } : {}), ...(ticket ? { ticket } : {}) };
}

/** 1.4.0's kept record: JSON, keys in base64. Read only, to be written again as a record of bytes. */
function fromJson(t: string): Kept {
  type Wire = { ip: string; bits: number };
  const j = JSON.parse(t) as { on: boolean; key: string | null; config: (Omit<TunnelTunnelConfig, "privateKey" | "publicKey" | "presharedKey" | "addresses" | "allowedIps" | "dns"> & { privateKey: string; publicKey: string; presharedKey: string; addresses: Wire[]; allowedIps: Wire[]; dns: string[] }) | null };
  const bytes = (s: string) => unb64(s) ?? new Uint8Array(0);
  const c = j.config;
  return {
    on: j.on, key: j.key ? bytes(j.key) : null,
    config: c && { ...c, privateKey: bytes(c.privateKey), publicKey: bytes(c.publicKey), presharedKey: bytes(c.presharedKey),
      addresses: c.addresses.map((a) => ({ ip: bytes(a.ip), bits: a.bits })), allowedIps: c.allowedIps.map((a) => ({ ip: bytes(a.ip), bits: a.bits })), dns: c.dns.map(bytes) },
  };
}

interface Sealed { key: CryptoKey; iv: Uint8Array<ArrayBuffer>; sealed: ArrayBuffer }
/** Bytes sealed under a key of their own, and wiped. */
async function seal(plain: Uint8Array<ArrayBuffer>): Promise<Sealed> {
  try {
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    return { key, iv, sealed: await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plain) };
  } finally {
    plain.fill(0);
  }
}
/** What `read` makes of sealed bytes, which are wiped after; "unreadable" if they will not open or it will not read them. */
async function unseal<T>(r: Sealed, read: (plain: Uint8Array) => T): Promise<T | "unreadable"> {
  let plain: Uint8Array | null = null;
  try {
    plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: r.iv }, r.key, r.sealed));
    return read(plain);
  } catch {
    return "unreadable";
  } finally {
    plain?.fill(0);
  }
}

/** Keeps the tunnel's state (null: forgets it), both records in one transaction, so that one never speaks of a change the other does not have. */
export async function keep(k: Kept | null): Promise<void> {
  if (!canKeep()) return;
  if (!k || (!k.config && !k.key && !k.ticket?.length && !k.list)) {
    // (The whole database, its sealing key with it: so nothing says a tunnel is kept, and the next start opens nothing.)
    await new Promise<void>((done, fail) => { const r = indexedDB.deleteDatabase(KEPT_DB); r.onsuccess = () => done(); r.onerror = () => fail(r.error); r.onblocked = () => done(); });
    return;
  }
  // (Both made into bytes now, before anything is waited for: a tunnel replaced meanwhile has its keys wiped.)
  const one = recordOf(k), rest = k.list ? listRecordOf(k.list) : null;
  const [sealed, list] = await Promise.all([seal(one), rest && seal(rest)]);
  await kept("readwrite", (s) => [s.put(sealed, "tunnel"), list ? s.put(list, "list") : s.delete("list")]);
}

/** What was kept. `old`: in 1.4.0's format. `shut`: the tunnel in use will not open, though the list of the user's others did. `lost`: the list will not. */
export type Loaded = Kept & { old: boolean; shut?: boolean; lost?: boolean };
/** What was kept; null if nothing is, or "unreadable" if the tunnel in use is and will not open, nor is there a list. */
export async function loadKept(): Promise<Loaded | null | "unreadable"> {
  if (!canKeep()) return null;
  let one: Sealed | undefined, rest: Sealed | undefined;
  try {
    [one, rest] = await kept<Sealed | undefined>("readonly", (s) => [s.get("tunnel"), s.get("list")]);
  } catch {
    return "unreadable";
  }
  const list = rest ? await unseal(rest, listOf) : null, lost = list === "unreadable";
  const k = one ? await unseal(one, keptOf) : null;
  if (k === "unreadable") return !list || lost ? k : { config: null, on: true, key: null, old: false, list, shut: true };
  return k || list ? { ...(k ?? { config: null, on: false, key: null, old: false }), ...(lost ? { lost } : { list }) } : null;
}

// ---- The interface's work ---------------------------------------------------------------------------

/** What the interface needs of the Net module. */
export interface TunnelNet extends TunnelHost {
  tunnel: Tunnel | null;
  forgetNames(): void;
  /** `was` is no longer the tunnel in force. `both`: it was on and so is the one in its place, so what was open ends rather than moves. */
  replaced?(was: Tunnel, both: boolean): void;
}

/** The most tunnels the user may keep, and the most characters in the name of one. */
const MOST_TUNNELS = 16, NAME_MOST = 40;
/** A tunnel's name as it is kept (its spaces single), or what is wrong with it. */
function nameOf(name: string): { name: string } | string {
  if (/\p{C}/u.test(name)) return "a tunnel's name is letters, digits and signs on one line";
  name = name.trim().replace(/\s+/gu, " ");
  return [...name].length > NAME_MOST ? `a tunnel's name is ${NAME_MOST} characters at most` : { name };
}
const copyOf = (c: TunnelTunnelConfig): TunnelTunnelConfig => ({ ...c, privateKey: c.privateKey.slice(), presharedKey: c.presharedKey.slice() });
const wipe = (c: TunnelTunnelConfig | null | undefined) => { c?.privateKey.fill(0); c?.presharedKey.fill(0); };

/** The work of ossys:tunnel's methods, on the Net module's tunnel, each change kept (`store.keep`: tests give their own store). */
export function control(net: TunnelNet, local: NetLocalImpl, store: { load(): Promise<Loaded | null | "unreadable">; keep(k: Kept | null): Promise<void> } = { load: loadKept, keep }, told: (summary: string, body: string, caller: Caller) => void = () => {}) {
  /** A key New key made while no tunnel was set, or next-key made, for the next file without one. */
  let key: Uint8Array | null = null;
  // A session (0.3): whether the tunnel in force is one's, the user's own put aside, the key for the next set-session
  // (in memory alone), and what the application keeps.
  let session = false, aside: Aside | null = null, next: Uint8Array | null = null, ticket: Uint8Array | null = null;
  const forgetAside = () => { wipe(aside?.config); aside = null; };
  /** The tunnel in force is the user's own from now on: no session, and what was put aside replaced. */
  const own = () => { session = false; forgetAside(); };
  // The user's tunnels (0.4), and which of them is in use (0: none). That one's configuration is the tunnel's in force, or
  // what is put aside during a session; the rest are here, and are nothing but kept.
  let slots: Slot[] = [], chosen = 0, nextId = 1;
  const inUse = () => slots.find((x) => x.id === chosen);
  /** The configuration of the one in use; null with none, or while it could not be read. */
  const mine = () => (session ? aside?.config : net.tunnel?.blocked ? null : net.tunnel?.config) ?? null;
  const configOf = (x: Slot) => (x.id === chosen ? mine() : x.config);
  const hostOf = (c: TunnelTunnelConfig) => { const h = hostPort(c.endpoint)?.host ?? "", n = nameOf(h.slice(0, NAME_MOST)); return (typeof n === "string" ? "" : n.name) || "Tunnel"; };
  const taken = (name: string, but = 0) => slots.some((x) => x.id !== but && x.name.toLowerCase() === name.toLowerCase());
  /** `name`, or it with a number after it if another tunnel has it. */
  const free = (name: string) => {
    let out = name;
    for (let n = 2; taken(out); n++) out = `${[...name].slice(0, NAME_MOST - 3).join("")} ${n}`;
    return out;
  };
  const put = (name: string, config: TunnelTunnelConfig | null) => { const x = { id: nextId++, name, config }; slots.push(x); return x; };
  /** The one in use has a place in the list: after a configuration was set where there was none (import-config, set-config, an older OSSys). */
  const settle = () => {
    const c = mine();
    if (c && !inUse()) chosen = put(free(hostOf(c)), null).id;
    // (The one in use has its configuration in force, never a second copy here.)
    const x = inUse();
    if (c && x) { wipe(x.config); x.config = null; }
  };
  // Each change is kept in the order it was made, as things stand when its turn comes. (A tunnel held shut is never kept:
  // what this browser keeps stays as it was, to be cleared, or another imported or chosen over it.)
  let turn: Promise<void> = Promise.resolve();
  const save = () => {
    settle();
    return (turn = turn.then(async () => {
      if (net.tunnel?.blocked) return;
      const c = mine(), alone = slots.length === 1 && c && slots[0]!.name === hostOf(c);
      await store.keep({ config: net.tunnel?.config ?? null, on: net.tunnel?.on ?? false, key, session, aside, ticket, list: slots.length && !alone ? { chosen, next: nextId, slots } : null });
    }).catch((e: unknown) => net.log(`tunnel: could not keep the configuration in this browser (${e instanceof Error ? e.message : String(e)})`)));
  };
  const shutWhy = (what: string) => `this browser keeps a WireGuard tunnel, but ${what}, so every address it might carry is refused, names too, rather than sent outside it. Forget the tunnel (Configure > Network, or tunnel forget) to go without it, or import its configuration file again`;
  const notShut = (): Result<never, string> | null => net.tunnel?.blocked ? err(`${net.tunnel.blocked}: nothing else can be done with it`) : null;
  /**
   * One tunnel takes the other's place, in one step: nothing is awaited here, so there is no moment without either.
   * `same`: it is the same one with a new key, not another.
   */
  const use = (t: Tunnel | null, same = false) => {
    const was = net.tunnel, both = !same && !!was?.on && !!t?.on;
    was?.close();
    net.tunnel = t;
    net.forgetNames();
    if (was) net.replaced?.(was, both);
  };
  /** The one in use is forgotten, and the first of the others is in use instead, off: nothing is routed through a tunnel. */
  const dropMine = () => {
    slots = slots.filter((x) => x.id !== chosen);
    chosen = 0;
    let t: Tunnel | null = null;
    const first = slots[0];
    if (first?.config) {
      const made = Tunnel.make(first.config, net, local);
      if (typeof made !== "string") { t = made; void t.setOn(false); chosen = first.id; wipe(first.config); first.config = null; }
    }
    use(t);
    own();
  };
  const missing = "there is no such tunnel (it may have been forgotten meanwhile)";
  /** What is said when the user's tunnel was changed, as for import-config. */
  const goes = (c: TunnelTunnelConfig) => `Traffic to the tunnel's addresses now goes to ${c.endpoint}; if you did not ask for this, clear it in Configure > Network.`;
  /** A private key for a text that names none: next-key's or New key's, else a new one. */
  const keyFor = async (textIn: string): Promise<{ key: Uint8Array | null; whose?: string } | string> => {
    if (key || /^\s*PrivateKey\s*=/im.test(textIn)) return { key };
    const pair = await newKeyPair();
    return typeof pair === "string" ? pair : { key: pair.privateKey, whose: "a new key pair was made: give its public key to the server" };
  };
  return {
    /**
     * Sets again what this browser keeps, as it was (on or off), before anything is routed; 1.4.0's record is written
     * again in this one's form. One that cannot be read, or set again, holds the tunnel shut (`Tunnel.shut`), and the
     * reason is the answer, for the user to be told; "" otherwise.
     */
    async restore(): Promise<string> {
      const k = await store.load().catch(() => "unreadable" as const);
      const shut = (why: string) => { use(Tunnel.shut(why, net, local)); net.log(`tunnel: ${why}`); return why; };
      if (k === "unreadable") return shut(shutWhy("its configuration could not be read"));
      if (!k) return "";
      if (k.lost) net.log("tunnel: the user's other tunnels, kept in this browser, could not be read: only the one in use is there");
      if (k.list) {
        // (One in the list that the first record has not is not in use; one there that is not in the list was put there by an older OSSys.)
        ({ chosen, next: nextId } = k.list);
        slots = k.list.slots.filter((x) => x.id === chosen || (x.config && typeof Tunnel.make(x.config, net, local) !== "string"));
        if (!inUse()) chosen = 0;
      }
      if (k.shut) return shut(shutWhy("its configuration could not be read"));
      key = k.key;
      ticket = k.ticket ?? null;
      const theirs = k.session ? k.aside?.config : k.config;
      if (!theirs && slots.length) {
        // (No configuration of the user's in the first record: the first of the others is in use, off, unless a session is.)
        slots = slots.filter((x) => x.config);
        chosen = 0;
        const first = slots[0];
        if (first) { chosen = first.id; const c = first.config!; first.config = null; if (k.session) k.aside = { on: false, config: c }; else { k.config = c; k.on = false; } }
      }
      if (!k.config) { if (k.old) await save(); return ""; }
      const t = Tunnel.make(k.config, net, local);
      k.config.privateKey.fill(0);
      k.config.presharedKey.fill(0);
      if (typeof t === "string") {
        const x = inUse();
        if (x && k.session && k.aside) x.config = k.aside.config; // (a session's was at fault: the user's own is still there to be chosen again)
        return shut(shutWhy(`its configuration could not be set again (${t})`));
      }
      await t.setOn(k.on, false);
      use(t);
      session = !!k.session;
      aside = k.aside ?? null;
      settle();
      if (k.old) await save();
      return "";
    },
    async setConfig(config: TunnelTunnelConfig): Promise<Result<void, string>> {
      const t = Tunnel.make(config, net, local);
      config.privateKey.fill(0); // (the tunnel has its own copy; the caller's, as it came, is wiped)
      config.presharedKey.fill(0);
      if (typeof t === "string") return err(t);
      use(t);
      own();
      await save();
      return ok(undefined);
    },
    async clear(): Promise<void> {
      dropMine();
      key?.fill(0);
      next?.fill(0);
      ticket?.fill(0);
      key = next = ticket = null;
      if (slots.length) await save();
      else await (turn = turn.then(() => store.keep(null)).catch(() => {}));
    },
    async setOn(on: boolean): Promise<Result<void, string>> {
      if (!net.tunnel) return err("no tunnel is set: import a configuration file first");
      const shut = notShut();
      if (shut) return shut;
      const r = await net.tunnel.setOn(on);
      net.forgetNames();
      await save();
      return r;
    },
    async importConfig(textIn: string): Promise<Result<string[], string>> {
      const p = parseConf(textIn, key);
      if (typeof p === "string") return err(p);
      const t = Tunnel.make(p.config, net, local);
      p.config.privateKey.fill(0);
      if (typeof t === "string") return err(t);
      // (On if the tunnel it replaces was: swapped in one step, nothing awaited between, so no address either carries is
      // ever routed outside meanwhile. Its handshake is made at the first use, as at a start from the kept configuration.)
      void t.setOn(net.tunnel?.on ?? false, false);
      use(t);
      own();
      key?.fill(0);
      key = null;
      await save();
      return ok(p.notes);
    },
    async newKey(): Promise<Result<string, string>> {
      const shut = notShut();
      if (shut) return shut;
      if (session) return err("the tunnel in force is an application's, which registers its own keys: disconnect there first");
      const pair = await newKeyPair();
      if (typeof pair === "string") return err(pair);
      if (net.tunnel) {
        const was = net.tunnel;
        const t = Tunnel.make({ ...was.config, privateKey: pair.privateKey }, net, local);
        if (typeof t === "string") return err(t);
        void t.setOn(was.on, false);
        use(t, true);
        pair.privateKey.fill(0);
      } else {
        key?.fill(0);
        key = pair.privateKey;
      }
      await save();
      return ok(b64(pair.publicKey));
    },
    async sessionKey(): Promise<Result<string, string>> {
      const shut = notShut();
      if (shut) return shut;
      const pair = await newKeyPair();
      if (typeof pair === "string") return err(pair);
      next?.fill(0);
      next = pair.privateKey;
      return ok(b64(pair.publicKey));
    },
    async setSession(config: TunnelTunnelConfig, caller: Caller): Promise<Result<void, string>> {
      const shut = notShut();
      if (shut) return shut;
      if (config.privateKey.length || !next) return err("a session uses the key session-key makes");
      const t = Tunnel.make({ ...config, privateKey: next }, net, local);
      config.presharedKey.fill(0);
      if (typeof t === "string") return err(t);
      next.fill(0);
      next = null;
      const was = net.tunnel, from = was?.config.endpoint;
      // (The user's own, copied before `use` wipes it. Then the one takes the other's place in one step.)
      if (!session && was) aside = { on: was.on, config: { ...was.config, privateKey: was.config.privateKey.slice(), presharedKey: was.config.presharedKey.slice() } };
      const fresh = !session;
      session = true;
      use(t, !fresh);
      await save();
      if (fresh || from !== t.config.endpoint) told("The tunnel's configuration was set", `Traffic to the tunnel's addresses now goes to ${t.config.endpoint}, for an application${aside ? "; your own tunnel is put aside until it ends" : ""}.`, caller);
      return t.setOn(true);
    },
    async endSession(caller: Caller): Promise<Result<void, string>> {
      if (!session) return ok(undefined);
      const back = aside;
      const t = back ? Tunnel.make(back.config, net, local) : null;
      if (typeof t === "string") return err(t); // (it was in force before: cannot be)
      if (t && back) await t.setOn(back.on, false);
      use(t);
      own();
      await save();
      told("The application's tunnel ended", t ? `Your own tunnel, to ${t.config.endpoint}, is back, ${t.on ? "on" : "off"}, as it was.` : "Programs' connections go as without a tunnel.", caller);
      return ok(undefined);
    },
    // ---- The user's own tunnels (ossys:tunnel/tunnels, Configure's and the tunnel command's alone) ----
    kept: (): Promise<TunnelKeptTunnel[]> => Promise.resolve(slots.map((x) => ({ id: x.id, name: x.name, endpoint: configOf(x)?.endpoint ?? "", chosen: x.id === chosen }))),
    async add(nameIn: string, textIn: string, caller: Caller): Promise<Result<TunnelAdded, string>> {
      const n = nameOf(nameIn);
      if (typeof n === "string") return err(n);
      const k = await keyFor(textIn);
      if (typeof k === "string") return err(k);
      const p = parseConf(textIn, k.key, k.whose);
      if (k.key !== key) k.key?.fill(0);
      if (typeof p === "string") return err(p);
      const t = Tunnel.make(p.config, net, local);
      const no = typeof t === "string" ? t : slots.length >= MOST_TUNNELS ? `at most ${MOST_TUNNELS} tunnels are kept: forget one first` : "";
      const shut = notShut();
      if (typeof t === "string" || no || shut) { wipe(p.config); if (typeof t !== "string") t.close(); return shut ?? err(no); }
      if (key && p.config.privateKey.every((b, i) => b === key![i])) { key.fill(0); key = null; }
      const x = put(free(n.name || hostOf(p.config)), p.config);
      if (slots.length > 1) t.close(); // (made to see that it can be)
      else {
        chosen = x.id;
        x.config = null;
        // (Off, and during a session put aside with nothing in force changed.)
        if (session) { t.close(); aside = { on: false, config: p.config }; } else { void t.setOn(false); use(t); wipe(p.config); told("The tunnel's configuration was set", goes(t.config), caller); }
      }
      await save();
      return ok({ id: x.id, name: x.name, notes: p.notes });
    },
    async change(id: number, textIn: string, caller: Caller): Promise<Result<string[], string>> {
      const shut = notShut();
      if (shut) return shut;
      const x = slots.find((o) => o.id === id), was = x && configOf(x);
      if (!x || !was) return err(missing);
      const p = parseConf(textIn, was.privateKey, "the tunnel keeps the key it has");
      if (typeof p === "string") return err(p);
      if (!p.config.presharedKey.length && was.presharedKey.length && was.publicKey.every((b, i) => b === p.config.publicKey[i])) {
        p.config.presharedKey = was.presharedKey.slice();
        p.notes.push("no PresharedKey in the file: the tunnel keeps the one it has");
      }
      const t = Tunnel.make(p.config, net, local);
      if (typeof t === "string") { wipe(p.config); return err(t); }
      if (id === chosen && !session) {
        void t.setOn(net.tunnel!.on, false);
        use(t);
        wipe(p.config);
        told("The tunnel's configuration was set", goes(t.config), caller);
      } else {
        t.close();
        wipe(was);
        if (id === chosen) aside = { on: aside!.on, config: p.config }; else x.config = p.config;
      }
      await save();
      return ok(p.notes);
    },
    text: (id: number): Promise<Result<string, string>> => {
      const x = slots.find((o) => o.id === id), c = x && configOf(x);
      return Promise.resolve(c ? ok(textOf(c)) : err(missing));
    },
    async rename(id: number, nameIn: string): Promise<Result<void, string>> {
      const x = slots.find((o) => o.id === id), n = nameOf(nameIn), shut = notShut();
      if (shut) return shut;
      if (!x) return err(missing);
      if (typeof n === "string") return err(n);
      if (!n.name) return err("a tunnel needs a name");
      if (taken(n.name, id)) return err(`another tunnel is called ${n.name}`);
      x.name = n.name;
      await save();
      return ok(undefined);
    },
    async remove(id: number, caller: Caller): Promise<Result<void, string>> {
      const x = slots.find((o) => o.id === id);
      if (!x) return err(missing);
      if (id !== chosen) {
        const shut = notShut();
        if (shut) return shut;
        wipe(x.config);
        slots = slots.filter((o) => o !== x);
      } else {
        if (session) return err("it is put aside for an application's tunnel, which gives it back when it ends: disconnect there first");
        const had = net.tunnel?.config.endpoint;
        dropMine();
        if (had) told("The tunnel's configuration was cleared", `No traffic goes to ${had} any more.`, caller);
      }
      await save();
      return ok(undefined);
    },
    async choose(id: number, caller: Caller): Promise<Result<void, string>> {
      const x = slots.find((o) => o.id === id);
      if (!x) return err(missing);
      if (session) return err("the tunnel in force is an application's: disconnect there first");
      if (id === chosen) return notShut() ?? ok(undefined);
      const t = x.config ? Tunnel.make(x.config, net, local) : missing;
      if (typeof t === "string") return err(t);
      // (All in one step: on as the one before was, or was held shut, its place in the list given its configuration back.)
      const was = net.tunnel, on = !!was?.on, left = inUse();
      void t.setOn(on, false);
      if (left && was && !was.blocked) left.config = copyOf(was.config);
      else if (!left?.config) slots = slots.filter((o) => o !== left); // (it could not be read: nothing of it is left to keep)
      wipe(x.config);
      x.config = null;
      chosen = id;
      use(t);
      const saved = save();
      told("Another tunnel is in use", on ? `Traffic to its addresses now goes to ${t.config.endpoint} (${x.name}); if you did not ask for this, choose again in Configure > Network.` : `${x.name}, to ${t.config.endpoint}: it is off.`, caller);
      await saved;
      return on ? t.setOn(true) : ok(undefined);
    },
    async nextKey(): Promise<Result<string, string>> {
      const pair = await newKeyPair();
      if (typeof pair === "string") return err(pair);
      const shut = notShut();
      if (shut) { pair.privateKey.fill(0); return shut; }
      key?.fill(0);
      key = pair.privateKey;
      await save();
      return ok(b64(pair.publicKey));
    },
    async publicKeyOf(id: number): Promise<string> {
      const x = slots.find((o) => o.id === id), k = id ? x && configOf(x)?.privateKey : key;
      return k ? publicKeyOf(k) : "";
    },
    session: (): Promise<TunnelSessionStatus> => Promise.resolve({ active: session, aside: aside?.config.endpoint ?? "", forward: net.tunnel?.forward ?? 0, taken: net.tunnel?.taken ?? 0 }),
    async keepTicket(bytes: Uint8Array): Promise<Result<void, string>> {
      const shut = notShut();
      if (shut) return shut;
      if (bytes.length > 8192) return err("at most 8 KiB is kept");
      ticket?.fill(0);
      ticket = bytes.length ? bytes.slice() : null;
      await save();
      return ok(undefined);
    },
    ticket: (): Promise<Uint8Array> => Promise.resolve(ticket?.slice() ?? new Uint8Array(0)),
    async setForward(port: number, caller: Caller): Promise<Result<void, string>> {
      if (!port) { await net.tunnel?.setForward(0); return ok(undefined); }
      if (!session || !net.tunnel) return err("connections are taken in only through an application's tunnel (set-session)");
      const was = net.tunnel.forward, why = was === port ? "" : await net.tunnel.setForward(port);
      if (why) return err(why);
      if (was !== port) told("A port is open to the internet", `Connections to port ${port} of the tunnel's address now reach the program here that listens on that port on every address, if there is one; no other port is open.`, caller);
      return ok(undefined);
    },
    async publicKey(): Promise<string> {
      const k = net.tunnel?.config.privateKey ?? key;
      return k ? publicKeyOf(k) : "";
    },
  };
}
