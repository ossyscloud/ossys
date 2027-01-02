// Net: sockets, names, echoes and HTTP (ossys:net/network), over whichever
// transport there is: the relay (net-relay.ts: the ossys-netd helper the user runs, or a
// relay elsewhere), or the browser alone (net-browser.ts: DNS over HTTPS, and HTTP and HTTPS
// through fetch, both the work of the service fetchd, a process). Programs do not
// know which carries them; `status` says.
//
// The choice is the stored options network.mode ("Automatic": the relay if it answers, else
// the browser; "Relay only"; "Browser only"; "Off"), network.relay (its address) and
// network.token. They are read from the host's copy of the stored options whenever a
// transport is wanted (the Wimp keeps that copy up to date), so this module needs no desktop
// and a program cannot point it anywhere else.
//
// Behind a sign-in gate, the relay is the site's own when the user has named none (no token,
// and the address empty or the helper's default): before each connection the gate is asked for a ticket
// (`/gate/api/relay-ticket`, the page's own origin, with its cookie), which the HELLO carries; an account the gate does
// not allow networking gets none, and Automatic then uses the browser alone. With no gate (a 404, or not the gate's
// answer) it is the local helper, as before; with no answer yet (a failed request, a 5xx) the local helper for that
// connection, and the next asks again. A relay the user names keeps its pairing token.
//
// It runs in a worker of its own: what comes from the network (the relay's
// frames, DNS answers) is parsed here and not in the kernel's worker. The WebSocket and fetch
// are that worker's own (`ctx.host.net`, as ever: tests give a stand-in), and the stored options
// are asked of the kernel each time they are read. Nothing below knows which worker it is in.
//
// Names are also answered as DNS: /etc/resolv.conf names DNS_ADDRESS, and a datagram to port
// 53 there is read as a question and answered from here, through the transport in use, so
// that musl's resolver (getaddrinfo, gethostbyname) works unchanged.
//
// Programs' WebSockets (net 0.5.0) are carried by this worker's own WebSocket in Automatic mode when
// they have no headers of their own and the browser allows the address (the relay if that fails), else by the relay
// where it can (its WELCOME says "websocket"): net-websocket.ts.
//
// It also keeps what sign-in pages send back to OSSys's own /oauth/callback.html, for the program that
// chose its state (net-redirect.ts).
//
// A WireGuard tunnel (ossys:tunnel, ADR 0114) carries what is sent to the peer's AllowedIPs, once one is set, and
// the lookups of names while its configuration names DNS servers: net-tunnel.ts, loaded only then (or at the start,
// when this browser keeps one). Until then `net.tunnel` is null, and testing it is all it costs.
//
// The language model Angus talks to (ossys:model, ADR 0170), its key and its requests, are net-model.ts, loaded at that
// interface's first call and never before.
//
// OSSys Helper, the app on the user's own computer (ADR 0199), is a second relay beside the first once this browser is
// paired with it (net-helper.ts, loaded only then, or for ossys:helper): network.first says which of the two is tried first
// ("This computer", as shipped, or "The site": the site's relay, or the one the user named). It is never waited for long
// (`Relay.soon`): a connection it does not take at once goes the other way, and the next finds it if it has started. Unless the
// app has said that it lets only the addresses on the user's list through (`Net.listed`, kept with the pairing): then it is by the app or not at all.
import { err, ok, NetReadiness, NetReceiveFlags, type Caller, type NetLocalImpl, type NetAddress, type NetDatagram, type NetEchoReply, type NetError, type NetHttpBody, type NetHttpBodyImpl, type NetHttpRequest, type NetHttpResponse, type NetHttpUpload, type NetHttpUploadImpl, type DesktopConsent, type DesktopWimp, type KernelProcess, type SystemPersonalities, type NetHttpHeader, type NetSocketImpl, type NetSocketKind, type NetSocketOption, type NetStatus, type Result, type TunnelTunnelStatus } from "@ossys/abi";
import type { ModuleDefinition, NetPort } from "@ossys/kernel";
import { Browser, RELAY_NEEDED } from "./net-browser.ts";
import { buildAnswer, parseQuery, RCODE, TYPE } from "./net-dns.ts";
import { clearKept, findKept, forgetShared, keepResponse, keepWanted } from "./net-keep.ts";
import { createLocal } from "./net-local.ts";
import { Redirects } from "./net-redirect.ts";
import { Relay, type RelayConfig, type SiteTicket } from "./net-relay.ts";
import type { ModelNet } from "./net-model.ts";
import type { Tunnel } from "./net-tunnel.ts";
import { browserWebSocket, checkWebSocket, WebSocket, type WsConn } from "./net-websocket.ts";
import { DNS_ADDRESS, either, ERROR_TEXT, formatIp, isAny, localName, parseIp, sameIp, type DatagramConn, type Endpoint, type StreamConn, type Transport } from "./net-types.ts";

export const DEFAULT_RELAY = "ws://127.0.0.1:7677/ossys-net/1";
export const MODES = ["Automatic", "Relay only", "Browser only", "Off"] as const;
/** Ports a browser will not open a connection to (the Fetch standard's "bad ports"): a WebSocket to one goes through the relay. */
const BAD_PORTS = new Set([0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);
type Mode = (typeof MODES)[number];

/** The most one receive hands back: well inside the 1 MiB call ring. */
const RECEIVE_LIMIT = 256 * 1024;
/** Datagrams kept for a socket before more are dropped, as a full socket buffer would. */
const QUEUE_LIMIT = 256;
/** How long answers are remembered. */
const NAME_TTL_MS = 60_000;
const NO_NAME_TTL_MS = 10_000;
/** How long an ICMP socket waits for each echo reply. */
const ICMP_TIMEOUT_MS = 10_000;

const LISTED = "OSSys Helper allows only the addresses on its list, and is not there: start it on this computer and turn its Network on, or forget it in Configure > Network";

/** A relay address that may be used: ws:// only to this machine (a remote relay must be wss://). */
export function checkRelayAddress(url: string): string | null {
  let u: URL;
  try { u = new URL(url); } catch { return `the relay address '${url}' is not a URL`; }
  if (u.protocol === "wss:") return null;
  if (u.protocol !== "ws:") return "the relay address must start ws:// (this machine) or wss://";
  if (!["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)) return "a relay on another machine must be reached with wss://";
  return null;
}

/** The address as it may be shown: no user, password or query, where a token might have been put. */
export function shownAddress(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname}${u.search ? "?…" : ""}`;
  } catch { return url.replace(/\?.*$/, ""); }
}

const toAddress = (e: Endpoint): NetAddress => ({ ip: e.ip, port: e.port });

const LOOP4 = Uint8Array.of(127, 0, 0, 1), LOOP6 = parseIp("::1")!;
/** 127.0.0.0/8 or ::1: the machine's own address, where UDP stays inside OSSys (the note of 23 Dec 2026 to ADR 0080). */
const isLoopback = (ip: Uint8Array) => (ip.length === 4 ? ip[0] === 127 : sameIp(ip, LOOP6));
/** An IPv4 address as IPv6 (::ffff:a.b.c.d), as an IPv6 socket is told it. */
const mapped = (ip: Uint8Array) => (ip.length === 4 ? Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, ...ip) : ip);
/** A UDP port's holder by the address it was bound to: the address, or "*4"/"*6" for its family's any-address. */
const udpKey = (ip: Uint8Array) => (isAny(ip) ? (ip.length === 4 ? "*4" : "*6") : formatIp(ip));
type Hear = (d: NetDatagram) => void;
/** Who hears UDP on the machine's own address: by port, then by address (`udpKey`). */
type UdpPorts = Map<number, Map<string, Hear>>;

/** An IPv4 address mapped into IPv6 (::ffff:a.b.c.d), as the IPv4 address. */
function unmap(ip: Uint8Array): Uint8Array {
  if (ip.length === 16 && ip.subarray(0, 10).every((b) => b === 0) && ip[10] === 0xff && ip[11] === 0xff) return ip.slice(12);
  return ip;
}

/** The internet checksum (RFC 1071). */
function checksum(b: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i + 1 < b.length; i += 2) sum += (b[i]! << 8) | b[i + 1]!;
  if (b.length & 1) sum += b[b.length - 1]! << 8;
  while (sum >> 16) sum = (sum & 0xffff) + (sum >> 16);
  return ~sum & 0xffff;
}

/** `answer`, or "intr" as soon as a signal comes for the caller (the work itself goes on, for whoever else waits on it and to be remembered). */
function unlessInterrupted<T>(answer: Promise<Result<T, NetError>>, caller: Caller): Promise<Result<T, NetError>> {
  return new Promise((resolve, reject) => {
    const forget = caller.onInterrupt(() => resolve(err("intr")));
    void answer.then(resolve, reject).finally(forget);
  });
}

/** Waits for `wake` to be called, `timeoutMs` to pass (negative: never) or a signal. */
function waitOn(list: Set<() => void>, caller: Caller, timeoutMs: number): Promise<"woken" | "timeout" | "intr"> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (how: "woken" | "timeout" | "intr") => {
      list.delete(woken);
      forget();
      if (timer !== undefined) clearTimeout(timer);
      resolve(how);
    };
    const woken = () => done("woken");
    const forget = caller.onInterrupt(() => done("intr"));
    if (timeoutMs >= 0) timer = setTimeout(() => done("timeout"), timeoutMs);
    list.add(woken);
  });
}

/** `site`: no relay named by the user, so the site's own if the gate gives a ticket (else the helper's default). */
interface Config { mode: Mode; url: string; token: string; site: boolean; siteFirst: boolean }
/** OSSys Helper's port on this computer (net-helper.ts's HELPER_PORT, whose code is not loaded for this): programs never reach it. */
const HELPER_PORT = 7678;

/** A ticket the gate may give (tools/ossys-netd/PROTOCOL.md, "Tickets"), as text: nothing else is sent in a HELLO. */
const TICKET = /^t1\.[A-Za-z0-9_-]{1,2000}\.[A-Za-z0-9_-]{43}$/;

/** What the sockets share: the stored options, the transports, and names looked up. */
export class Net {
  readonly #port: NetPort | undefined;
  readonly #options: () => [string, string][];
  readonly log: (message: string) => void;
  config: Config = { mode: "Automatic", url: DEFAULT_RELAY, token: "", site: false, siteFirst: false };
  /** Until when the gate is not asked again for a ticket (it said there is no relay for this page, or no gate answered). */
  #noSiteUntil = 0;
  relay: Relay | null = null;
  /** OSSys Helper on this computer, once this browser is paired with it. */
  helper: Relay | null = null;
  #listed = false;
  /** Whether what programs send goes by OSSys Helper or not at all, as it has a list of allowed addresses: no other relay, nor the browser in a relay's place. */
  get listed(): boolean { return this.#listed; }
  set listed(on: boolean) {
    if (this.#listed === on) return;
    this.#listed = on;
    this.#names.clear();
    if (!on) return;
    // (What was open another way ends.)
    this.relay?.close();
    this.relay = null;
    for (const ws of [...this.webSockets.keys()]) if (ws.carriedBy === "browser") ws.cut();
  }
  /** Its models (net-helper.ts), for net-model.ts. */
  helperModels?: ModelNet["helperModels"];
  useHelper(config: RelayConfig | null): void {
    this.helper?.close();
    this.helper = config && this.#port ? new Relay(this.#port, config, this.log) : null;
    this.#names.clear();
  }
  readonly browser: Browser | null;
  /** Why the relay address cannot be used, if it cannot. */
  #addressProblem: string | null = null;
  readonly #names = new Map<string, { until: number; answer: Promise<Result<Uint8Array[], NetError>> }>();
  #ident = 0;
  /**
   * The datagram sockets here by UDP port, then by `udpKey`: a datagram to the machine's own address goes to one of them
   * at once, with no relay and no network. Ports are UDP's own space (not loopback TCP's); 0 takes one from 32768 to 60999.
   */
  readonly #udp = new Map<string, UdpPorts>();
  #nextUdp = 32768;
  readonly #off = new Set<string>();
  /** The WireGuard tunnel, while one is set (net-tunnel.ts). */
  tunnel: Tunnel | null = null;
  /** Forgets the names looked up (the tunnel's DNS came or went). */
  forgetNames(): void { this.#names.clear(); }
  /** The sockets that go outside this machine, and programs' WebSockets, while they are open: for `replaced`. */
  readonly going = new Set<Socket>();
  readonly webSockets = new Map<WebSocket, Uint8Array[] | null>();
  /** Aborted, and made anew, when one tunnel takes another's place (`both`, below): what was begun before ends with it. */
  #change = new AbortController();
  /** What ends a request made outside a tunnel when another takes its place; null with none set. */
  get changing(): AbortSignal | null { return this.tunnel ? this.#change.signal : null; }
  /**
   * A tunnel is no longer the one in force (net-tunnel.ts's `use`, in the same step as the other took its place). `both`:
   * it was on and the other is (ADR 0191): what was open through it ends, never going on through the other, and so does
   * what was open outside it to an address the other carries. The service Carrier's connections end at any replacement:
   * it keeps them for its next request, which may be routed otherwise.
   */
  replaced(was: Tunnel, both: boolean): void {
    const now = this.tunnel;
    for (const s of [...this.going]) s.replaced(was, both, (ip) => !!now?.routes(ip));
    if (!both) return;
    this.#change.abort();
    this.#change = new AbortController();
    for (const [ws, to] of [...this.webSockets]) if (!to || to.some((ip) => now!.routes(ip))) ws.cut();
  }
  /**
   * The road of a program's HTTP request (net-tunnel.ts's `road`); refused if another tunnel took the place of the one
   * asked meanwhile. And what ends it, if it goes by the browser, when one does later.
   */
  async road(url: string): Promise<{ road: "browser" | "service" | "refused"; change: AbortSignal | null }> {
    for (;;) {
      const t = this.tunnel, change = this.#change;
      const road = t?.on ? await t.road(url, (h) => this.resolve(h, 0)) : "browser";
      if (this.#change !== change) return { road: "refused", change: null };
      if (this.tunnel === t) return { road, change: this.changing };
    }
  }

  constructor(port: NetPort | undefined, options: () => [string, string][], log: (message: string) => void, local: NetLocalImpl) {
    this.#port = port;
    this.#options = options;
    this.log = log;
    this.browser = port ? new Browser(port, log, local) : null;
    this.refresh();
  }

  /** Reads the stored options again; a changed relay address or token means a new connection. */
  refresh(): void {
    const o = new Map(this.#options());
    const mode = (MODES as readonly string[]).includes(o.get("network.mode") ?? "") ? o.get("network.mode") as Mode : "Automatic";
    const url = (o.get("network.relay") ?? "").trim() || DEFAULT_RELAY, token = o.get("network.token") ?? "";
    const next: Config = { mode, url, token, site: url === DEFAULT_RELAY && token === "", siteFirst: o.get("network.first") === "The site" };
    const changed = next.url !== this.config.url || next.token !== this.config.token || next.site !== this.config.site;
    if (changed || next.mode !== this.config.mode) this.#names.clear();
    this.config = next;
    if (changed || (!this.relay && !this.#addressProblem)) {
      this.relay?.close();
      this.relay = null;
      this.#addressProblem = checkRelayAddress(next.url);
      if (!this.#addressProblem && this.#port) this.relay = new Relay(this.#port, { url: next.url, token: next.token, ...(next.site ? { site: () => this.#siteTicket() } : {}) }, this.log);
    }
  }

  /**
   * Asks the gate for a ticket for the site's relay, before each connection to it. No gate
   * (a 404, or an answer that is not the gate's JSON): the local helper, as without one, and not asked again for ten
   * minutes. No answer worth keeping (the request failed in the browser, or a 5xx or 429 came, as from a proxy while
   * the gate restarts): the local helper for now, remembered not at all, so the next connection asks again. An account
   * not allowed networking: refused, saying why (asked again in five minutes, in case an admin allows it).
   */
  async #siteTicket(): Promise<SiteTicket> {
    if (!this.#port || Date.now() < this.#noSiteUntil) return { kind: "none" };
    let r: Response;
    try {
      r = await this.#port.fetch("/gate/api/relay-ticket", { credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json" } });
    } catch (e) {
      // (Offline, or a host with no page of its own to ask, as in Node: the local helper. Said once, for tracing, by a
      // page served over https, as a gate's is: in Node and on plain http it is the usual case and says nothing.)
      if (this.#port.secure) this.say(`relay: the site's gate could not be asked for a ticket (${e instanceof Error ? e.message : String(e)}): asked again at the next connection`);
      return { kind: "none" };
    }
    if (r.status >= 500 || r.status === 429) {
      this.say(`relay: the site's gate did not answer for a ticket (${r.status}): asked again at the next connection`);
      return { kind: "none" };
    }
    const json = (r.headers.get("content-type") ?? "").startsWith("application/json");
    // (Read from its body as a stream: in Node tests the response is a stand-in carried from the host's thread.)
    const said = json ? await new Response(r.body).text().then((t) => JSON.parse(t) as { ticket?: unknown; url?: unknown; error?: unknown }).catch(() => null) : null;
    if (!said) { this.#noSiteUntil = Date.now() + 10 * 60_000; return { kind: "none" }; }
    if (r.status === 404) { this.#noSiteUntil = Date.now() + 10 * 60_000; return { kind: "none" }; }
    if (r.status === 403) {
      this.#noSiteUntil = Date.now() + 5 * 60_000;
      return { kind: "refused", why: "this account does not use the site's relay (its admin decides)" };
    }
    if (r.status === 401) return { kind: "refused", why: "the OSSys session has ended: sign in again to use the site's relay" };
    if (r.status !== 200 || typeof said.ticket !== "string" || !TICKET.test(said.ticket) || typeof said.url !== "string" || checkRelayAddress(said.url)) {
      return { kind: "refused", why: `the site's gate gave no usable ticket (${typeof said.error === "string" ? said.error.slice(0, 100) : r.status})` };
    }
    return { kind: "ticket", url: said.url, token: said.ticket };
  }

  /** Says something once (to the log). */
  say(message: string): void {
    if (this.#off.has(message)) return;
    this.#off.add(message);
    this.log(message);
  }

  /**
   * The transport to use now, connecting to a relay if it is wanted and not there yet. `asked`: a person waits to be told
   * which it is, so OSSys Helper is tried now even if it was not there a moment ago.
   */
  async transport(asked = false): Promise<Result<Transport, NetError>> {
    const before = this.#listed, t = await this.#choose(asked);
    // (OSSys Helper said meanwhile that it has a list: what was chosen without knowing is not used.)
    return this.#listed && !before ? this.#choose(asked) : t;
  }
  async #choose(asked: boolean): Promise<Result<Transport, NetError>> {
    this.refresh();
    const { mode } = this.config;
    if (mode === "Off") { this.say("networking is off (Configure > Network)"); return err("network-down"); }
    if (!this.#port) return err("network-down");
    const { helper } = this;
    if (this.#listed) {
      // (There is no other way: one being tried is waited for, as the browser may be asking the user about it.)
      if (helper && ((await helper.soon(asked)).ok || (await helper.connect()).ok)) return ok(helper);
      this.say(`refused: ${LISTED}`);
      return err("network-down");
    }
    // (Whether it has a list is asked of it even where something else comes first: waited for once, then in the background.)
    if (helper && !helper.ready && (this.config.siteFirst || mode === "Browser only")) { await helper.soon(asked); if (this.#listed) return this.#choose(asked); }
    if (mode === "Browser only") return ok(this.browser!);
    if (helper && !this.config.siteFirst && (await helper.soon(asked)).ok) return ok(helper);
    if (this.relay) {
      const up = await this.relay.connect();
      if (up.ok) return ok(this.relay);
      if (helper && this.config.siteFirst && (await helper.soon(asked)).ok) return ok(helper);
      // (With no other way, one being tried is waited for: the browser may be asking the user about it.)
      if (mode === "Relay only" && helper?.trying && (await helper.connect()).ok) return ok(helper);
      if (mode === "Relay only") { this.say(`no relay: ${this.relay.problem}`); return err(up.error === "access" || this.relay.failure === "access" ? "access" : "network-down"); }
    } else if (helper && ((await helper.soon(asked)).ok || (mode === "Relay only" && (await helper.connect()).ok))) return ok(helper);
    else if (mode === "Relay only") {
      this.say(`no relay: ${this.#addressProblem ?? "there is no way to reach one"}`);
      return err("network-down");
    }
    return ok(this.browser!);
  }

  /** A relay on the user's own computer, for what only that reaches (net-model.ts): OSSys Helper, else ossys-netd; never the site's. */
  async nearRelay(): Promise<Relay | null> {
    this.refresh();
    if (this.config.mode === "Off" || (this.config.mode === "Browser only" && !this.#listed)) return null;
    if (this.#listed) { const t = await this.transport(); return t.ok ? (t.value as Relay) : null; }
    const theirs = async () => (this.relay && (await this.relay.connect()).ok && !this.relay.site ? this.relay : null);
    const helper = async () => (this.helper && (await this.helper.soon()).ok ? this.helper : null);
    // (One the user named goes on doing what it did; the site's never does it.)
    return this.config.site ? (await helper()) ?? theirs() : (await theirs()) ?? helper();
  }

  async status(): Promise<NetStatus> {
    const t = await this.transport(true);
    const { helper } = this;
    const beside = helper && !helper.ready ? ` OSSys Helper, on this computer, is not in use: ${helper.problem || (helper.trying ? "it is being tried (the browser may be asking you about it)" : "it was not tried")}.` : "";
    const { mode } = this.config;
    const relay = shownAddress(this.relay?.url ?? this.config.url);
    const why = this.#addressProblem ?? this.relay?.problem ?? "";
    const base = { mode, relay, relayName: "", features: [] as string[] };
    if (!t.ok) {
      const message = mode === "Off" ? "Networking is off. Choose another mode in Configure > Network."
        : !this.#port ? "There is no network here."
          : this.#listed ? `${LISTED}.${helper?.problem ? ` (${helper.problem}.)` : ""}`
          : `Relay only, and the relay cannot be used: ${why || ERROR_TEXT[t.error]}. ${this.relay?.site ? "This is the site's relay." : "Start ossys-netd, or check the address and token in Configure > Network."}${beside}`;
      return { ...base, transport: "none", message };
    }
    if (t.value.kind === "relay") {
      const r = t.value as Relay;
      const said = { ...base, transport: "relay" as const, relay: shownAddress(r.url), relayName: r.name, features: r.features };
      if (r === helper) return { ...said, message: `Using ${r.name || "OSSys Helper"} on this computer.${this.#listed ? " It allows only the addresses on its list." : ""}` };
      return { ...said, message: (r.site ? `Using the site's relay (${r.name || "ossys-netd"}) at ${relay}, by this account's tickets.` : `Using ${r.name || "the relay"} at ${relay}.`) + beside };
    }
    const lead = mode === "Browser only" ? "Browser only" : `No relay at ${relay}${why ? ` (${why})` : ""}, so the browser alone`;
    const problem = this.browser?.problem ? ` Last: ${this.browser.problem}.` : "";
    return {
      ...base, transport: "browser", features: ["dns", "http", "websocket"],
      message: `${lead}: names by DNS over HTTPS, HTTP and HTTPS to servers that allow cross-origin requests, and WebSockets (with the page's Origin). Anything else ${RELAY_NEEDED}.${problem}${beside}`,
    };
  }

  /** A lookup's answer, or "name-unavailable" at once if another tunnel takes the place of the one set. */
  #unlessChanged(answer: Promise<Result<Uint8Array[], NetError>>): Promise<Result<Uint8Array[], NetError>> {
    const change = this.changing;
    if (!change) return answer;
    return new Promise((done, fail) => {
      const ended = () => done(err("name-unavailable"));
      change.addEventListener("abort", ended, { once: true });
      void answer.then(done, fail).finally(() => change.removeEventListener("abort", ended));
    });
  }

  /** The addresses of a name, remembered for a while. `family` filters them (0: both). */
  async resolve(name: string, family: number): Promise<Result<Uint8Array[], NetError>> {
    const keep = (all: Uint8Array[]): Result<Uint8Array[], NetError> => {
      const some = family === 4 ? all.filter((a) => a.length === 4) : family === 6 ? all.filter((a) => a.length === 16) : all;
      return some.length ? ok(some) : err("no-name");
    };
    const literal = parseIp(name);
    if (literal) return keep([literal]);
    const local = localName(name);
    if (local) return keep(local);
    if (!name || name.length > 253) return err("no-name");
    this.refresh();
    const key = name.toLowerCase().replace(/\.$/, "");
    const known = this.#names.get(key);
    // (A lookup under way as another tunnel takes this one's place ends: its answer is not the new one's, and the question
    // is not put again to whoever answers for the new one. The program may ask again.)
    if (known && known.until > Date.now()) {
      const r = await this.#unlessChanged(known.answer);
      return r.ok ? keep(r.value) : r;
    }
    const entry = {
      until: Infinity,
      answer: this.tunnel?.resolves ? this.tunnel.resolve(key)
        : this.transport().then(async (t): Promise<Result<Uint8Array[], NetError>> => (t.ok ? t.value.resolve(key, 0) : err(t.error === "network-down" ? "name-unavailable" : t.error))),
    };
    this.#names.set(key, entry);
    const r = await this.#unlessChanged(entry.answer);
    // Answers are kept; a name that does not exist for less long; a failure not at all.
    if (r.ok) entry.until = Date.now() + NAME_TTL_MS;
    else if (r.error === "no-name") entry.until = Date.now() + NO_NAME_TTL_MS;
    else if (this.#names.get(key) === entry) this.#names.delete(key);
    return r.ok ? keep(r.value) : r;
  }

  /** Answers a DNS question sent to DNS_ADDRESS, or null if it is not one. */
  async answerDns(query: Uint8Array): Promise<Uint8Array | null> {
    const q = parseQuery(query);
    if (!q) return null;
    if (q.klass !== 1 || (q.type !== TYPE.A && q.type !== TYPE.AAAA) || !q.name) return buildAnswer(q, RCODE.OK);
    // Both kinds are looked up together, so that a name with only IPv4 addresses is "no AAAA
    // records" (NOERROR, empty) and not "no such name", which would end musl's search.
    const r = await this.resolve(q.name, 0);
    if (r.ok) return buildAnswer(q, RCODE.OK, r.value);
    return buildAnswer(q, r.error === "no-name" ? RCODE.NXDOMAIN : RCODE.SERVFAIL);
  }

  async echo(host: string, sequence: number, size: number, timeoutMs: number): Promise<Result<NetEchoReply, NetError>> {
    const ip = parseIp(host), tunnel = this.tunnel, change = this.#change;
    if (tunnel) {
      // (A name is looked up first: if it is in AllowedIPs the echo goes through the tunnel, never outside it.)
      const found = ip ? ok([unmap(ip)]) : await this.resolve(host, 0);
      if (this.#change !== change) return err("network-unreachable"); // (another took its place)
      const to = found.ok ? found.value.find((a) => a.length === 4 && tunnel.routes(a)) ?? found.value.find((a) => tunnel.routes(a)) : undefined;
      if (to) return tunnel.echo(host, to, sequence, size, timeoutMs);
      // (A name that could not be looked up while the tunnel is on is not handed to the relay or the browser, which
      // would look it up and reach it outside the tunnel.)
      if (!found.ok && tunnel.on) return err<NetError>(found.error);
    }
    const t = await this.transport();
    if (this.#change !== change || (ip && this.tunnel?.routes(unmap(ip)))) return err("network-unreachable");
    if (!t.ok) return t;
    if (t.value.kind === "relay" && t.value.icmp) return t.value.echo(host, ip ? unmap(ip) : null, sequence, size, timeoutMs);
    if (this.config.mode === "Relay only" || this.#listed) return err<NetError>("not-supported");
    return this.browser!.echo(host, ip, sequence, size, timeoutMs);
  }

  nextIdent(): number { this.#ident = (this.#ident % 0xffff) + 1; return this.#ident; }

  /**
   * The UDP ports of the machine's own address held here: everyone's, and for each confined personality (`scope`, its
   * name) its programs' own, as net/local's names are kept apart (ADR 0098, 0169): neither finds the other's sockets.
   */
  udpPorts(scope: string): UdpPorts {
    let t = this.#udp.get(scope);
    if (!t) this.#udp.set(scope, (t = new Map()));
    return t;
  }

  /** Takes UDP port `port` at `ip` for `hear` (0: a free one), as Linux allows (one address once, the any-address alone); the port, or null. */
  udpBind(udp: UdpPorts, ip: Uint8Array, port: number, hear: Hear): number | null {
    const at = udpKey(ip);
    const free = (p: number) => { const h = udp.get(p); return !h || (!at.startsWith("*") && !h.has(at) && !h.has("*4") && !h.has("*6")); };
    for (let i = 0; port === 0 && i <= 60999 - 32768; i++) {
      const p = this.#nextUdp;
      this.#nextUdp = p >= 60999 ? 32768 : p + 1;
      if (free(p)) port = p;
    }
    if (port === 0 || !free(port)) return null;
    const h = udp.get(port) ?? new Map<string, Hear>();
    udp.set(port, h.set(at, hear));
    return port;
  }
  udpFree(udp: UdpPorts, ip: Uint8Array, port: number, hear: Hear): void {
    const h = udp.get(port);
    if (h?.get(udpKey(ip)) === hear) h.delete(udpKey(ip));
    if (h && !h.size) udp.delete(port);
  }
  /** Who hears UDP to `ip`:`port` here: bound to it, or to the any-address (IPv6's takes IPv4 too). */
  udpFind(udp: UdpPorts, ip: Uint8Array, port: number): Hear | undefined {
    const h = udp.get(port);
    return h && (h.get(formatIp(ip)) ?? (ip.length === 4 ? h.get("*4") : undefined) ?? h.get("*6"));
  }

  get port(): NetPort | undefined { return this.#port; }

  /**
   * Opens a program's WebSocket, waiting until it is open or has failed. In Automatic mode the browser
   * carries one given no headers whose address it allows (not ws: from an https: page, not a port it refuses), and if
   * the browser's open fails the relay is tried once, if it is up (the note of 5 Dec 2026); the relay carries one with
   * headers, or one the browser may not open, and every one in Relay only. The browser sends the page's Origin and can
   * be given no headers.
   */
  async openWebSocket(url: string, protocols: string[], headers: NetHttpHeader[], timeoutMs: number, caller: Caller): Promise<Result<WebSocket, NetError>> {
    const u = checkWebSocket(url, protocols, headers);
    if (!u) return err("invalid");
    if (u.protocol === "ws:" && Number(u.port) === HELPER_PORT) { this.say(`a program's WebSocket to port ${HELPER_PORT} is refused: it is OSSys Helper's`); return err("access"); }
    const name = u.hostname.replace(/^\[|\]$/g, ""), literal = parseIp(name);
    const tunnel = this.tunnel;
    let to = literal ? [literal] : localName(name);
    if (tunnel?.on) {
      // (Neither the browser nor the relay can carry one through the tunnel: one to an address it carries is refused, never sent outside it.)
      const found = await this.resolve(name, 0);
      if (!found.ok || found.value.some((a) => tunnel.routes(a))) { this.say(`a program's WebSocket to ${u.host} is refused: ${found.ok ? "the address is in the tunnel's AllowedIPs, and WebSockets do not go through the tunnel" : "its name could not be looked up through the tunnel"}`); return err("network-unreachable"); }
      to = found.value;
    }
    const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : Infinity;
    this.refresh();
    if (this.config.mode === "Automatic" && !this.#listed && this.#port && !headers.length && this.#browserMay(u)) {
      const first = await this.#openOn(null, u, protocols, headers, deadline, caller, { to, tunnel });
      if (first.ok || first.error === "intr" || first.error === "timed-out" || first.error === "too-many") return first;
      const t = await this.transport();
      if (!t.ok || t.value.kind !== "relay" || !(t.value as Relay).websockets) return first;
      this.log(`the browser could not open a WebSocket to ${u.href} (${first.error}): trying the relay`);
      // (A relay lost while it was tried, as when it has just gone and this worker has not yet heard: the browser's answer, as with none.)
      const second = await this.#openOn(t.value as Relay, u, protocols, headers, deadline, caller, { to, tunnel });
      return !second.ok && second.error === "network-down" ? first : second;
    }
    const t = await this.transport();
    if (!t.ok) return t;
    let relay: Relay | null = null;
    if (t.value.kind === "relay") {
      relay = t.value as Relay;
      if (!relay.websockets) {
        this.say(`the relay ${relay.name || "in use"} does not open WebSockets (an older ossys-netd?)`);
        if (this.config.mode === "Relay only" || this.#listed || headers.length) return err("not-supported");
        relay = null;
      }
    }
    if (!relay) {
      if (headers.length) { this.say("a WebSocket with headers of its own needs the ossys-netd helper: the browser alone cannot set them"); return err("not-supported"); }
      if (u.protocol === "ws:" && this.#port!.secure) { this.say(`ws: from an https: page is mixed content, which the browser refuses: ${url} needs wss:, or the ossys-netd helper`); return err("network-unreachable"); }
    }
    return this.#openOn(relay, u, protocols, headers, deadline, caller, { to, tunnel });
  }

  /**
   * Whether the browser itself may open a WebSocket to `u`: not ws: from an https: page, nor a port it refuses, nor this
   * site's own host (`#ownHost`).
   */
  #browserMay(u: URL): boolean {
    if (u.protocol === "ws:" && this.#port!.secure) return false;
    if (ownHost(u)) return false;
    return !BAD_PORTS.has(Number(u.port || (u.protocol === "wss:" ? 443 : 80)));
  }

  /** Opens a WebSocket on the relay given, or in the browser (null), waiting until `deadline`. */
  async #openOn(relay: Relay | null, u: URL, protocols: string[], headers: NetHttpHeader[], deadline: number, caller: Caller, seen: { to: Uint8Array[] | null; tunnel: Tunnel | null }): Promise<Result<WebSocket, NetError>> {
    // (Another tunnel took the place of the one its address was held against.)
    if (this.tunnel !== seen.tunnel && this.tunnel?.on) return err("network-unreachable");
    if (!WebSocket.take()) return err("too-many");
    const ws = new WebSocket(u.href, relay ? "relay" : "browser", this.log);
    ws.counted();
    this.webSockets.set(ws, seen.to);
    ws.onEnd = () => this.webSockets.delete(ws);
    let abandoned = false;
    const attach = (conn: WsConn) => {
      // (Given up on before the relay answered: let go at once.)
      if (abandoned) conn.abort(); else ws.attach(conn);
    };
    if (relay) {
      void relay.openWebSocket(u.href, protocols, headers.map((h): [string, string] => [h.name, h.value]), ws.events).then((r) => {
        if (r.ok) attach(r.value);
        else ws.events.closed(1006, "", false, r.error);
      });
    } else {
      // A program's WebSocket to this site's own host is never the browser's: its handshake would carry the site's
      // cookies, the sign-in gate's session among them, and a WebSocket's answers are not held back as a fetch's are by
      // CORS. (The relay carries one there, without them. The sandbox's host: the worker's port refuses it.)
      if (ownHost(u)) {
        this.say(`a program's WebSocket to this site's own address (${u.host}) goes only through the ossys-netd helper: the browser would send it the site's cookies`);
        ws.drop();
        return err("network-unreachable");
      }
      let socket;
      try { socket = this.#port!.webSocket(u.href, protocols); } catch (e) {
        this.say(`the browser would not open a WebSocket to ${u.href}: ${e instanceof Error ? e.message : String(e)}`);
        ws.drop();
        return err("network-unreachable");
      }
      attach(browserWebSocket(socket, ws.events));
    }
    for (;;) {
      if (ws.state === "open") return ok(ws);
      if (ws.state === "closed") { ws.drop(); return err(ws.failed ?? "connection-refused"); }
      const left = deadline - Date.now();
      const how = left <= 0 ? "timeout" : await ws.wait(caller, deadline === Infinity ? -1 : left);
      if (how === "intr" || how === "timeout") { abandoned = true; ws.drop(); return err(how === "intr" ? "intr" : "timed-out"); }
    }
  }

  close(): void { this.relay?.close(); this.helper?.close(); }
}

const DEFAULTS: Partial<Record<NetSocketOption, bigint>> = { "receive-buffer": 262144n, "send-buffer": 262144n, ttl: 64n };

/** A socket: what a program's file descriptor refers to. */
export class Socket implements NetSocketImpl {
  readonly #net: Net;
  readonly ipv6: boolean;
  readonly kind: NetSocketKind;
  #state: Socket["state"] = "fresh";
  get state(): "fresh" | "connecting" | "connected" | "failed" { return this.#state; }
  #local: Endpoint | null = null;
  #peer: Endpoint | null = null;
  #error: NetError | null = null;
  readonly #options = new Map<NetSocketOption, bigint>();
  readonly #waiters = new Set<() => void>();
  #dropped = false;
  // Streams.
  #conn: StreamConn | null = null;
  #inbox: Uint8Array[] = [];
  #inSize = 0;
  #eof = false;
  /** Set when the transport has ended the stream: null for an ordinary end. */
  #ended: NetError | null | undefined = undefined;
  #readShut = false;
  #writeShut = false;
  // Datagrams.
  #queue: NetDatagram[] = [];
  #dgram: DatagramConn | null = null;
  #opening: Promise<Result<DatagramConn, NetError>> | null = null;
  /** Its UDP through the tunnel (net-tunnel.ts), once it sends there. */
  #tunnelled: Promise<Result<{ conn: DatagramConn }, NetError>> | null = null;
  /** The tunnel it goes through (`#conn`'s, or `#tunnelled`'s), if one. */
  #over: Tunnel | null = null;
  /** Which attempt to connect this is: what is still said of one before it is not listened to. */
  #attempt = 0;
  /** A UDP socket that went through a tunnel another took the place of: it is finished with. */
  #gone = false;
  #ident = 0;
  /** The address its UDP port is held at in the Net's table (`#claim`), and the port bind asked for. */
  #at: Uint8Array | null = null;
  #wantPort = 0;
  readonly #hear: Hear = (d) => this.#deliver(this.ipv6 ? { ...d, sender: { ip: mapped(d.sender.ip), port: d.sender.port } } : d);

  /** The ports of the machine's own address this socket is among (`Net.udpPorts`). */
  readonly #udp: UdpPorts;

  /** `carrier`: the service Carrier's, whose connections are kept for its next request. */
  readonly #carrier: boolean;

  constructor(net: Net, ipv6: boolean, kind: NetSocketKind, scope: string, carrier = false) {
    this.#net = net;
    this.#carrier = carrier;
    this.#udp = net.udpPorts(scope);
    this.ipv6 = ipv6;
    this.kind = kind;
  }

  #wake(): void { for (const w of [...this.#waiters]) w(); }

  /** A tunnel gave way to another (`Net.replaced`): what this has open through it, or outside to where the other goes, ends. */
  replaced(was: Tunnel, both: boolean, routes: (ip: Uint8Array) => boolean): void {
    if (this.kind === "stream") {
      if (!(this.#carrier || (both && (this.#over === was || (this.#peer && routes(this.#peer.ip)))))) return;
      this.#attempt++;
      this.#conn?.close();
      if (this.#state === "connecting") { this.#state = "failed"; this.#error = "network-unreachable"; }
      else if (this.#ended === undefined) { this.#ended = this.#error = "connection-reset"; this.#eof = true; }
    } else if (both && this.#over === was && this.#tunnelled) {
      this.#gone = true;
      this.#error = "network-down";
      void this.#tunnelled.then((t) => { if (t.ok) t.value.conn.close(); });
      this.#dgram?.close();
      this.#tunnelled = this.#dgram = null;
    }
    this.#wake();
  }

  #micros(which: NetSocketOption): number {
    const us = this.#options.get(which) ?? 0n;
    return us > 0n ? Math.max(1, Number(us / 1000n)) : -1;
  }

  /** Checks that an address suits this socket; IPv4 mapped into IPv6 becomes IPv4. */
  #fit(a: NetAddress): Endpoint | NetError {
    if (a.ip.length !== 4 && a.ip.length !== 16) return "invalid";
    if (!this.ipv6 && a.ip.length !== 4) return "family-not-supported";
    return { ip: unmap(a.ip), port: a.port };
  }

  bind(local: NetAddress): MaybeAsync<void> {
    const at = this.#fit(local);
    if (typeof at === "string") return err(at);
    if (this.#local) return err("invalid");
    if (this.kind === "icmp") { this.#ident = at.port || this.#net.nextIdent(); this.#local = { ip: at.ip, port: this.#ident }; return ok(undefined); }
    if (this.kind === "stream") { this.#local = at; return ok(undefined); }
    if (!this.#claim(at.ip, at.port)) return err("address-in-use");
    // On the machine's own address, or any port: nothing more until it sends outside. A port of its own elsewhere is
    // asked of the relay now (so that "in use" there is known); with no relay it is still this system's.
    this.#wantPort = at.port;
    if (at.port === 0 || isLoopback(at.ip)) return ok(undefined);
    return this.#openDatagram(at.port).then((r) => (r.ok || (r.error !== "address-in-use" && r.error !== "access") ? ok(undefined) : (this.#release(), this.#local = null, err(r.error))));
  }

  /** Holds a UDP port in the Net's table at `ip` (0: any free one): datagrams to the machine's own address reach it so. */
  #claim(ip: Uint8Array, port: number): boolean {
    const p = this.#net.udpBind(this.#udp, ip, port, this.#hear);
    if (p === null) return false;
    this.#at = ip;
    this.#local = { ip, port: p };
    return true;
  }
  #release(): void {
    if (this.#at && this.#local) this.#net.udpFree(this.#udp, this.#at, this.#local.port, this.#hear);
    this.#at = null;
  }

  async connect(remote: NetAddress, nonblocking: boolean, caller: Caller): Promise<Result<void, NetError>> {
    const to = this.#fit(remote);
    if (typeof to === "string") return err(to);
    if (this.kind !== "stream") {
      // A datagram socket only remembers where to send (port 0 with no address: forget it), and is given a port.
      this.#peer = isAny(to.ip) && to.port === 0 ? null : isAny(to.ip) ? { ip: to.ip.length === 4 ? LOOP4 : LOOP6, port: to.port } : to;
      if (this.#peer && this.kind === "datagram" && !this.#local) this.#claim(new Uint8Array(this.ipv6 ? 16 : 4), 0);
      return ok(undefined);
    }
    if (this.#state === "connected") return err("is-connected");
    if (this.#state === "connecting" && nonblocking) return err("already");
    if (this.#state !== "connecting") this.#start(to);
    if (nonblocking) return err("in-progress");
    for (;;) {
      // (#start and the transport change the state while this waits.)
      const state = this.#state as Socket["state"];
      if (state === "connected") return ok(undefined);
      if (state === "failed") {
        const e = this.#error ?? "connection-refused";
        this.#error = null;
        return err(e);
      }
      const how = await waitOn(this.#waiters, caller, this.#micros("send-timeout"));
      if (how === "intr") return err("intr");
      if (how === "timeout") return err("in-progress");
    }
  }

  #start(to: Endpoint): void {
    this.#state = "connecting";
    this.#peer = to;
    this.#error = null;
    this.#eof = false;
    this.#ended = undefined;
    const net = this.#net, attempt = ++this.#attempt;
    net.going.add(this);
    const events = {
      data: (bytes: Uint8Array) => { if (attempt !== this.#attempt) return; this.#inbox.push(bytes); this.#inSize += bytes.length; this.#wake(); },
      eof: () => { if (attempt !== this.#attempt) return; this.#eof = true; this.#wake(); },
      room: () => this.#wake(),
      closed: (e: NetError | null) => {
        if (attempt !== this.#attempt) return;
        this.#ended = e;
        if (e) this.#error = e;
        this.#eof = true;
        this.#wake();
      },
    };
    void (async () => {
      let r: Result<{ conn: StreamConn; local: Endpoint }, NetError>;
      this.#over = null;
      if (sameIp(to.ip, DNS_ADDRESS)) r = err("connection-refused"); // DNS here is datagrams only
      // (OSSys Helper is OSSys's own to speak to, whoever carries the connection: a program that could reach it by ossys-netd could name any Origin.)
      else if (to.port === HELPER_PORT && (isLoopback(to.ip) || isAny(to.ip))) r = err("access");
      else if (net.tunnel?.routes(to.ip)) r = await (this.#over = net.tunnel).openStream(to, events);
      else {
        const t = await net.transport();
        if (attempt !== this.#attempt) return;
        // (A tunnel may have come to carry the address while the transport was waited for.)
        r = net.tunnel?.routes(to.ip) ? await (this.#over = net.tunnel).openStream(to, events) : t.ok ? await t.value.openStream(to, events) : t;
      }
      if (this.#dropped || attempt !== this.#attempt) { if (r.ok) r.value.conn.close(); return; }
      if (r.ok) {
        this.#conn = r.value.conn;
        this.#local = r.value.local;
        this.#state = "connected";
      } else {
        this.#state = "failed";
        this.#error = r.error;
      }
      this.#wake();
    })();
  }

  async send(data: Uint8Array, nonblocking: boolean, caller: Caller): Promise<Result<number, NetError>> {
    if (this.kind !== "stream") {
      const e = this.#peer && this.takeError(); // (a connected socket's "refused", from its last datagram)
      return e ? err(e) : this.#peer ? this.sendTo(data, toAddress(this.#peer), nonblocking, caller) : err("destination-required");
    }
    for (;;) {
      if (this.#state === "connecting") {
        if (nonblocking) return err("again");
      } else if (this.#state !== "connected") {
        const e = this.#error;
        this.#error = null;
        return err(e ?? "not-connected");
      } else if (this.#writeShut) return err("pipe");
      else if (this.#ended !== undefined) {
        const e = this.#error;
        this.#error = null;
        return err(e ?? "pipe");
      } else {
        if (data.length === 0) return ok(0);
        const room = this.#conn!.room();
        if (room > 0) {
          const n = Math.min(room, data.length);
          this.#conn!.send(data.subarray(0, n));
          return ok(n);
        }
        if (nonblocking) return err("again");
      }
      const how = await waitOn(this.#waiters, caller, this.#micros("send-timeout"));
      if (how === "intr") return err("intr");
      if (how === "timeout") return err("again");
    }
  }

  async sendTo(data: Uint8Array, remote: NetAddress, nonblocking: boolean, caller: Caller): Promise<Result<number, NetError>> {
    if (this.kind === "stream") return this.#state === "connected" ? this.send(data, nonblocking, caller) : err("not-connected");
    const to = this.#fit(remote);
    if (typeof to === "string") return err(to);
    if (this.kind === "icmp") return this.#echo(data, to);
    if (sameIp(to.ip, DNS_ADDRESS)) {
      // A question for the resolver here (anything to another port there goes nowhere).
      if (to.port === 53) {
        void this.#net.answerDns(data).then((answer) => {
          if (answer && !this.#dropped) this.#deliver({ data: answer, size: answer.length, sender: { ip: this.ipv6 ? mapped(DNS_ADDRESS) : DNS_ADDRESS, port: 53 }, ttl: 0 });
        });
      }
      return ok(data.length);
    }
    if (data.length > 65507) return err("message-size");
    if (this.#gone) return err("network-down");
    const tunnel = this.#net.tunnel;
    if (tunnel?.routes(to.ip)) {
      if (to.ip.length === 16 && !tunnel.carries6) return tunnel.refuse6();
      if (this.#over !== tunnel) this.#tunnelled = null; // (one turned off, and another turned on since)
      this.#over = tunnel;
      this.#net.going.add(this);
      const mine = this.#tunnelled ??= tunnel.openDatagram(this.ipv6, 0, {
        datagram: (bytes, from) => { if (!this.#gone) this.#deliver({ data: bytes, size: bytes.length, sender: toAddress(from), ttl: 0 }); },
        closed: (e) => { if (this.#tunnelled !== mine) return; if (e) this.#error = e; this.#tunnelled = null; this.#wake(); },
      });
      const t = await mine;
      if (this.#gone) return err("network-down");
      if (!t.ok) { if (this.#tunnelled === mine) this.#tunnelled = null; return t; }
      if (!this.#local) this.#claim(new Uint8Array(this.ipv6 ? 16 : 4), 0);
      t.value.conn.send(data, to);
      return ok(data.length);
    }
    if (!this.#local && !this.#claim(new Uint8Array(this.ipv6 ? 16 : 4), 0)) return err("address-in-use");
    const loop = isLoopback(to.ip) || isAny(to.ip);
    if (loop) {
      // To the machine's own address: to a socket here bound there, at once, with the sender's address as its own would be.
      const ip = isAny(to.ip) ? (to.ip.length === 4 ? LOOP4 : LOOP6) : to.ip;
      const hear = this.#net.udpFind(this.#udp, ip, to.port);
      const mine = this.#at && !isAny(this.#at) && this.#at.length === ip.length ? this.#at : ip.length === 4 ? LOOP4 : LOOP6;
      if (hear) { hear({ data: data.slice(), size: data.length, sender: { ip: mine, port: this.#local!.port }, ttl: 64 }); return ok(data.length); }
    }
    // (Elsewhere, or a port of the machine's own no one here holds: the relay, which reaches the computer's own.)
    const conn = await this.#openDatagram(this.#wantPort);
    // (None: to the machine's own address it is lost, as there; a connected socket hears "refused" at its next call.)
    if (!conn.ok && loop) { if (this.#peer && this.kind === "datagram") this.#error = "connection-refused"; return ok(data.length); }
    if (!conn.ok) return conn;
    // (A tunnel may have come to carry the address while the relay was waited for.)
    if (this.#gone || this.#net.tunnel?.routes(to.ip)) return this.sendTo(data, remote, nonblocking, caller);
    conn.value.send(data, to);
    return ok(data.length);
  }

  #deliver(d: NetDatagram): void {
    if (this.#readShut) return;
    // A connected datagram socket hears only from its peer.
    if (this.#peer && this.kind === "datagram" && !(sameIp(unmap(d.sender.ip), this.#peer.ip) && d.sender.port === this.#peer.port)) return;
    if (this.#queue.length >= QUEUE_LIMIT) return;
    this.#queue.push(d);
    this.#wake();
  }

  #openDatagram(port: number): Promise<Result<DatagramConn, NetError>> {
    if (this.#dgram) return Promise.resolve(ok(this.#dgram));
    this.#opening ??= (async (): Promise<Result<DatagramConn, NetError>> => {
      const t = await this.#net.transport();
      if (!t.ok) return t;
      const r = await t.value.openDatagram(this.ipv6, port, {
        datagram: (data, from) => this.#deliver({ data, size: data.length, sender: toAddress(from), ttl: 0 }),
        closed: (e) => { if (e) this.#error = e; this.#dgram = null; this.#wake(); },
      });
      if (!r.ok) return r;
      if (this.#dropped) { r.value.conn.close(); return err("io"); }
      this.#dgram = r.value.conn;
      if (r.value.local.port && r.value.local.port !== this.#local?.port) {
        // (The relay's port is its port here too, if free: replies from this system come back to it.)
        const at = this.#at ?? new Uint8Array(this.ipv6 ? 16 : 4);
        this.#release();
        this.#claim(at, r.value.local.port);
      }
      if (r.value.local.port) this.#local = r.value.local;
      return ok(r.value.conn);
    })().finally(() => { this.#opening = null; });
    return this.#opening;
  }

  /** An ICMP echo request: sent as an echo, whose answer comes back as an echo reply datagram. */
  #echo(data: Uint8Array, to: Endpoint): Result<number, NetError> {
    const request = this.ipv6 && to.ip.length === 16 ? 128 : 8;
    if (data.length < 8 || data[0] !== request || data[1] !== 0) return err("invalid");
    if (!this.#ident) { this.#ident = this.#net.nextIdent(); this.#local = { ip: new Uint8Array(this.ipv6 ? 16 : 4), port: this.#ident }; }
    const sequence = (data[6]! << 8) | data[7]!;
    const payload = data.slice(8);
    void this.#net.echo(formatIp(to.ip), sequence, payload.length, ICMP_TIMEOUT_MS).then((r) => {
      if (this.#dropped || !r.ok || !r.value.icmp) return; // no answer: the program sees it as lost
      // (Only from the address pinged: a reply another host sent to the relay's ICMP socket is not this one's.)
      if (r.value.responder.length && !sameIp(unmap(r.value.responder), unmap(to.ip))) return;
      // The reply as the network would have brought it: the same identifier, sequence and data.
      const reply = new Uint8Array(8 + payload.length);
      reply[0] = request === 8 ? 0 : 129;
      reply[4] = this.#ident >> 8;
      reply[5] = this.#ident & 0xff;
      reply[6] = sequence >> 8;
      reply[7] = sequence & 0xff;
      reply.set(payload, 8);
      if (request === 8) { const c = checksum(reply); reply[2] = c >> 8; reply[3] = c & 0xff; }
      const from = to.ip;
      this.#deliver({ data: reply, size: reply.length, sender: { ip: from, port: 0 }, ttl: r.value.ttl });
    });
    return ok(data.length);
  }

  async receive(len: number, flags: number, caller: Caller): Promise<Result<Uint8Array, NetError>> {
    if (this.kind !== "stream") {
      const d = await this.receiveFrom(len, flags, caller);
      return d.ok ? ok(d.value.data) : d;
    }
    const peek = (flags & NetReceiveFlags.peek) !== 0;
    for (;;) {
      if (this.#inSize > 0 && !this.#readShut) return ok(this.#take(Math.min(len, RECEIVE_LIMIT), peek));
      if (this.#error && this.#ended !== undefined) {
        const e = this.#error;
        this.#error = null;
        return err(e);
      }
      if (this.#eof || this.#readShut || this.#ended !== undefined) return ok(new Uint8Array(0));
      if (this.#state === "fresh") return err("not-connected");
      if (this.#state === "failed") {
        const e = this.#error;
        this.#error = null;
        return err(e ?? "not-connected");
      }
      if (len === 0) return ok(new Uint8Array(0));
      if (flags & NetReceiveFlags.dontWait) return err("again");
      const how = await waitOn(this.#waiters, caller, this.#micros("receive-timeout"));
      if (how === "intr") return err("intr");
      if (how === "timeout") return err("again");
    }
  }

  #take(len: number, peek: boolean): Uint8Array {
    const out = new Uint8Array(Math.min(len, this.#inSize));
    let at = 0, i = 0;
    while (at < out.length) {
      const chunk = this.#inbox[i]!;
      const n = Math.min(chunk.length, out.length - at);
      out.set(chunk.subarray(0, n), at);
      at += n;
      if (peek) { i++; continue; }
      if (n === chunk.length) this.#inbox.shift();
      else this.#inbox[0] = chunk.subarray(n);
    }
    if (!peek) {
      this.#inSize -= out.length;
      this.#conn?.grant(out.length);
    }
    return out;
  }

  async receiveFrom(len: number, flags: number, caller: Caller): Promise<Result<NetDatagram, NetError>> {
    if (this.kind === "stream") {
      const r = await this.receive(len, flags, caller);
      return r.ok ? ok({ data: r.value, size: r.value.length, sender: toAddress(this.#peer ?? { ip: new Uint8Array(4), port: 0 }), ttl: 0 }) : r;
    }
    for (;;) {
      const e = this.#peer && this.takeError();
      if (e) return err(e);
      const next = this.#queue[0];
      if (next) {
        if (!(flags & NetReceiveFlags.peek)) this.#queue.shift();
        return ok({ ...next, data: next.data.length > len ? next.data.slice(0, len) : next.data });
      }
      if (this.#gone) return err("network-down");
      if (this.#readShut || this.#dropped) return ok({ data: new Uint8Array(0), size: 0, sender: { ip: new Uint8Array(this.ipv6 ? 16 : 4), port: 0 }, ttl: 0 });
      if (flags & NetReceiveFlags.dontWait) return err("again");
      const how = await waitOn(this.#waiters, caller, this.#micros("receive-timeout"));
      if (how === "intr") return err("intr");
      if (how === "timeout") return err("again");
    }
  }

  shutdown(receive: boolean, send: boolean): Result<void, NetError> {
    if (this.kind === "stream" && this.#state !== "connected") return err("not-connected");
    if (receive) this.#readShut = true;
    if (send && !this.#writeShut) {
      this.#writeShut = true;
      if (this.#ended === undefined) this.#conn?.shutdown();
    }
    this.#wake();
    return ok(undefined);
  }

  #readiness(): number {
    const R = NetReadiness;
    let r = this.#error || this.#gone ? R.failed : 0;
    if (this.kind !== "stream") return r | (this.#queue.length || this.#readShut ? R.readable : 0) | R.writable;
    if (this.#state === "connecting") return r;
    if (this.#state === "fresh") return r | R.writable | R.hangUp;
    if (this.#state === "failed") return r | R.readable | R.writable | R.hangUp;
    const gone = this.#ended !== undefined;
    if (this.#inSize > 0 || this.#eof || this.#readShut || gone) r |= R.readable;
    if (gone || this.#writeShut || this.#conn!.room() > 0) r |= R.writable;
    if (gone || (this.#eof && this.#writeShut)) r |= R.hangUp;
    return r;
  }

  async poll(want: number, timeoutMs: number, caller: Caller): Promise<Result<number, NetError>> {
    const deadline = timeoutMs < 0 ? Infinity : Date.now() + timeoutMs;
    for (;;) {
      const now = this.#readiness();
      if (now & (want | NetReadiness.hangUp | NetReadiness.failed) || timeoutMs === 0) return ok(now);
      const left = deadline - Date.now();
      if (left <= 0) return ok(now);
      const how = await waitOn(this.#waiters, caller, deadline === Infinity ? -1 : left);
      if (how === "intr") return err("intr");
    }
  }

  localAddress(): Result<NetAddress, NetError> {
    return ok(toAddress(this.#local ?? { ip: new Uint8Array(this.ipv6 ? 16 : 4), port: 0 }));
  }

  peerAddress(): Result<NetAddress, NetError> {
    if (!this.#peer || (this.kind === "stream" && this.#state !== "connected")) return err("not-connected");
    return ok(toAddress(this.#peer));
  }

  takeError(): NetError | undefined {
    const e = this.#error;
    this.#error = null;
    return e ?? undefined;
  }

  setOption(which: NetSocketOption, value: bigint): Result<void, NetError> {
    if (value < 0n) return err("invalid");
    this.#options.set(which, value);
    return ok(undefined);
  }

  getOption(which: NetSocketOption): Result<bigint, NetError> {
    return ok(this.#options.get(which) ?? DEFAULTS[which] ?? 0n);
  }

  pending(): number {
    return this.kind === "stream" ? this.#inSize : (this.#queue[0]?.data.length ?? 0);
  }

  drop(): void {
    this.#dropped = true;
    this.#net.going.delete(this);
    this.#release();
    this.#conn?.close();
    this.#dgram?.close();
    void this.#tunnelled?.then((t) => { if (t.ok) t.value.conn.close(); });
    this.#conn = null;
    this.#dgram = null;
    this.#wake();
  }
}

type MaybeAsync<T> = Result<T, NetError> | Promise<Result<T, NetError>>;

/** A response body being read as it comes. */
class Body implements NetHttpBodyImpl {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array> | null;
  #held: Uint8Array = new Uint8Array(0);
  constructor(reader: ReadableStreamDefaultReader<Uint8Array> | null) { this.#reader = reader; }
  async read(len: number, caller: Caller): Promise<Result<Uint8Array, NetError>> {
    const most = Math.min(len, RECEIVE_LIMIT);
    if (this.#held.length === 0 && this.#reader) {
      let stop = () => {};
      const interrupted = new Promise<"intr">((resolve) => { stop = caller.onInterrupt(() => resolve("intr")); });
      try {
        const r = await Promise.race([this.#reader.read(), interrupted]);
        if (r === "intr") return err("intr");
        if (!r.done && r.value) this.#held = r.value;
      } catch {
        return err("connection-reset");
      } finally {
        stop();
      }
    }
    const out = this.#held.slice(0, most);
    this.#held = this.#held.subarray(out.length);
    return ok(out);
  }
  drop(): void { void this.#reader?.cancel().catch(() => {}); }
}

/** The most one request body may come to, and the most kept for every caller together before they are sent. */
export const UPLOAD_LIMIT = 16 * 1024 * 1024;
const UPLOADS_LIMIT = 4 * UPLOAD_LIMIT;
let uploadsHeld = 0;

/** A request body being collected: fetch wants it whole (a stream as a request body is not in every browser). */
type Fetch = (request: NetHttpRequest, body: Uint8Array, caller: Caller) => Promise<Result<NetHttpResponse, NetError>>;
class Upload implements NetHttpUploadImpl {
  readonly #fetch: Fetch;
  #pieces: Uint8Array[] | null = [];
  #size = 0;
  constructor(fetch: Fetch) { this.#fetch = fetch; }
  #take(data: Uint8Array): NetError | null {
    if (!this.#pieces) return "invalid";
    if (this.#size + data.length > UPLOAD_LIMIT) return "message-size";
    if (uploadsHeld + data.length > UPLOADS_LIMIT) return "too-many";
    if (data.length) this.#pieces.push(data.slice());
    this.#size += data.length;
    uploadsHeld += data.length;
    return null;
  }
  write(data: Uint8Array): Result<void, NetError> {
    const no = this.#take(data);
    return no ? err(no) : ok(undefined);
  }
  async send(request: NetHttpRequest, caller: Caller): Promise<Result<NetHttpResponse, NetError>> {
    const no = this.#take(request.body);
    if (no) return err(no);
    const body = new Uint8Array(this.#size);
    let at = 0;
    for (const piece of this.#pieces!) { body.set(piece, at); at += piece.length; }
    this.drop();
    return this.#fetch(request, body, caller);
  }
  drop(): void {
    uploadsHeld -= this.#size;
    this.#size = 0;
    this.#pieces = null;
  }
}

const FORBIDDEN_REQUEST = new Set(["host", "connection", "content-length", "transfer-encoding", "keep-alive", "upgrade", "te", "accept-encoding", "ossys-keep"]);
/** A body from bytes in hand. */
const bodyOf = (bytes: Uint8Array) => new Body(new Response(bytes as Uint8Array<ArrayBuffer>).body!.getReader()) as unknown as NetHttpBody;

let tunnelLoading: Promise<typeof import("./net-tunnel.ts")> | null = null;
/** What this browser keeps: a tunnel (net-tunnel.ts's KEPT_DB), a pairing (net-helper.ts's), asked without loading their code. Node's workers have no IndexedDB. */
const databases = async (): Promise<(string | undefined)[]> => (typeof indexedDB === "undefined" ? [] : ((await indexedDB.databases?.().catch(() => null)) ?? [{ name: "ossys-tunnel" }, { name: "ossys-helper" }]).map((d) => d.name));
const NO_TUNNEL: TunnelTunnelStatus = { state: "none", endpoint: "", handshakeAgeMs: -1n, sent: 0n, received: 0n, allowedIps: [], dns: [], message: "" };

/** This site's own host name, as the kernel's worker names it in Net's boot arguments (`site=`), else where this worker was loaded from. */
let site = "";
/** Whether `u` is this site's own host: its cookies are the site's whatever the port. */
function ownHost(u: URL): boolean {
  const here = site || (globalThis as { location?: { hostname?: string } }).location?.hostname;
  return !!here && u.hostname.toLowerCase() === here.toLowerCase();
}

export default {
  manifest: {
    // (The Wimp, optional, only to say that the tunnel's configuration was changed, and to ask before Angus's record is cleared: looked up then, ADR 0030.)
    title: "Net", version: "0.21.3", kind: "js", entry: "modules/net", isolation: "worker",
    exports: ["ossys:net/network@0.5.0", "ossys:net/local@0.5.0", "ossys:tunnel/tunnel@0.4.0", "ossys:tunnel/tunnels@0.4.0", "ossys:model/keeper@0.6.0", "ossys:model/asker@0.6.0", "ossys:model/local@0.6.0", "ossys:helper/pairing@0.4.0", "ossys:helper/usage@0.4.0", "ossys:helper/about@0.4.0"], grantOnly: ["ossys:model/local@0.6.0", "ossys:helper/pairing@0.4.0", "ossys:helper/usage@0.4.0", "ossys:helper/about@0.4.0", "ossys:tunnel/tunnel@0.4.0", "ossys:tunnel/tunnels@0.4.0", "ossys:model/keeper@0.6.0", "ossys:model/asker@0.6.0"], imports: ["ossys:kernel/process@0.2"], optional: ["ossys:system/personalities@0.2", "ossys:desktop/wimp@0.36", "ossys:desktop/consent@0.4"],
    commands: [{ name: "net", syntax: "*net", help: "Says what carries network traffic (the relay, the browser alone, or nothing), and why." }],
  },
  async init(ctx, args = "") {
    // Who is using OSSys (`user=<name>:<uid>:<gid>`, as the Env module is told): kept downloads are that account's alone.
    const user = /(?:^|\s)user=([a-z][a-z0-9_-]{0,31}:\d+):/.exec(args)?.[1] ?? "user";
    site = /(?:^|\s)site=([^\s]+)/.exec(args)?.[1] ?? "";
    void forgetShared();
    let procs: Promise<KernelProcess> | undefined;
    // Named Unix-domain sockets (net-local.ts): nothing to do with the transports, but the browser-only one reaches its service by one.
    let personas: Promise<SystemPersonalities | null> | undefined;
    const local = createLocal(() => (procs ??= ctx.lookup("ossys:kernel/process@0.2")),
      () => (personas ??= (ctx.lookup("ossys:system/personalities@0.2") as Promise<SystemPersonalities>).catch(() => null)));
    const net = new Net(ctx.host.net, () => ctx.host.display?.options ?? [], (m) => ctx.log(m), local);
    // What sign-in pages send back to OSSys's own page, for the program that chose its state (net-redirect.ts).
    const redirects = new Redirects();
    /** The host's fetch as a method: http-request, and an upload's send. */
    const fetchFor: Fetch = async (request, body, caller) => {
      // (A response the caller asked to have kept, or to forget all kept: net-keep.ts.)
      const keep = keepWanted(request.headers);
      if (keep?.clear) {
        try { return ok({ status: 200, statusText: "OK", url: request.url, headers: [], body: bodyOf(new TextEncoder().encode(String(await clearKept(user)))) }); }
        catch { return err("not-supported"); }
      }
      if (!ctx.host.net) return err("network-down");
      const method0 = request.method.toUpperCase() || "GET";
      if (keep && method0 === "GET") {
        const hit = await findKept(user, request.url, keep).catch(() => null);
        if (hit) {
          const headers: NetHttpHeader[] = [];
          hit.response.headers.forEach((value, name) => headers.push({ name, value }));
          headers.push({ name: "ossys-kept", value: "yes" });
          return ok({ status: 200, statusText: hit.response.statusText || "OK", url: request.url, headers, body: bodyOf(hit.body) });
        }
      }
      net.refresh();
      if (net.config.mode === "Off") return err("network-down");
      if (!/^https?:\/\//i.test(request.url)) return err("invalid");
      // While a tunnel is on, a request to an address it carries is made by the service Carrier, whose sockets go through
      // it, since the browser's fetch cannot (ADR 0143; net-tunnel.ts). Every other request goes on as without a tunnel.
      const carried = async (): Promise<Result<NetHttpResponse, NetError>> => {
        const c = await net.tunnel!.carry(request, body, caller);
        if (!c.ok) return c;
        const { status, statusText, url, headers, reader } = c.value;
        if (keep && method0 === "GET" && status === 200) {
          try {
            const bytes = await reader.bytes();
            await keepResponse(user, request.url, new Response(null, { status, statusText, headers: headers.map((h): [string, string] => [h.name, h.value]) }), bytes, keep)
              .catch((e: unknown) => ctx.log(`could not keep ${request.url}: ${e instanceof Error ? e.message : String(e)}`));
            return ok({ status, statusText, url, headers, body: bodyOf(bytes) });
          } catch { return err("connection-reset"); }
        }
        return ok({ status, statusText, url, headers, body: new Body(reader as unknown as ReadableStreamDefaultReader<Uint8Array>) as unknown as NetHttpBody });
      };
      const { road, change } = await net.road(request.url);
      if (road !== "browser") return road === "service" ? carried() : err("network-unreachable");
      const abort = new AbortController();
      const timer = request.timeoutMs > 0 ? setTimeout(() => abort.abort(), request.timeoutMs) : undefined;
      let interrupted = false;
      const stop = caller.onInterrupt(() => { interrupted = true; abort.abort(); });
      try {
        const method = request.method.toUpperCase() || "GET";
        const r = await ctx.host.net.fetch(request.url, {
          method, headers: request.headers.filter((h) => !FORBIDDEN_REQUEST.has(h.name.toLowerCase())).map((h): [string, string] => [h.name, h.value]),
          body: method === "GET" || method === "HEAD" ? undefined : new Uint8Array(body), redirect: net.tunnel?.on ? "manual" : "follow", credentials: "omit", signal: either(abort.signal, change),
        });
        // (While a tunnel is on the browser follows no redirect: it does not say where one leads, and would follow it to
        // an address the tunnel carries from outside the tunnel. A GET or HEAD is made again by the service, which
        // follows it with each hop routed; anything else, which may not be made twice, is refused.)
        if (r.type === "opaqueredirect" && (method === "GET" || method === "HEAD") && await net.tunnel?.follows()) return await carried();
        if (r.type === "opaqueredirect") { net.say(`a program's request to ${new URL(request.url).host} was redirected, and redirects are not followed by the browser while the tunnel is on: it is refused`); return err("network-unreachable"); }
        const headers: NetHttpHeader[] = [];
        r.headers.forEach((value, name) => headers.push({ name, value }));
        if (keep && method === "GET" && r.status === 200) {
          const bytes = new Uint8Array(await r.arrayBuffer());
          await keepResponse(user, request.url, r, bytes, keep).catch((e: unknown) => ctx.log(`could not keep ${request.url}: ${e instanceof Error ? e.message : String(e)}`));
          return ok({ status: r.status, statusText: r.statusText, url: r.url || request.url, headers, body: bodyOf(bytes) });
        }
        return ok({ status: r.status, statusText: r.statusText, url: r.url || request.url, headers, body: new Body(r.body ? r.body.getReader() : null) as unknown as NetHttpBody });
      } catch (e) {
        if (abort.signal.aborted) return err(interrupted ? "intr" : "timed-out");
        net.say(`fetch of ${request.url} failed (${e instanceof Error ? e.message : String(e)}): the server may not allow cross-origin requests`);
        return err("network-unreachable");
      } finally {
        stop();
        if (timer !== undefined) clearTimeout(timer);
      }
    };
    // The tunnel's interface: Configure's, the tunnel command's and !PIA's alone. Its code is loaded at the first call, or now if
    // this browser keeps a tunnel, which is set again before anything is routed.
    const tunnelCode = () => (tunnelLoading ??= import("./net-tunnel.ts"));
    let tunnels: ReturnType<typeof import("./net-tunnel.ts")["control"]> | undefined;
    const control = async () => (tunnels ??= (await tunnelCode()).control(net, local, undefined, (...a) => told(...a)));
    for (const program of ["/apps/!Configure", "/bin/tunnel", "/apps/Internet/!PIA"]) ctx.grant?.(program, "ossys:tunnel/tunnel@0.3");
    // (The user's own tunnels, an interface apart: not !PIA's, whose sessions see nothing of them.)
    for (const program of ["/apps/!Configure", "/bin/tunnel"]) ctx.grant?.(program, "ossys:tunnel/tunnels@0.4");
    // Angus's model: its key set by Configure alone, asked by Angus alone (two interfaces: a grant goes by the name).
    let models: Promise<ReturnType<typeof import("./net-model.ts")["control"]>> | undefined;
    /** The page's own question before Angus's record is cleared (ADR 0175): asked by this module, so that no program can clear it alone. */
    const clearing = async (caller: Caller): Promise<Result<boolean, string>> => {
      const page = await (ctx.lookup("ossys:desktop/consent@0.4") as Promise<DesktopConsent>).catch(() => null);
      const q = await page?.askAsync("clear-record", [], false);
      if (!q?.ok) return err(q?.error ?? "There is no screen to ask on.");
      const stop = caller.onInterrupt(() => void q.value.withdrawAsync().catch(() => {}));
      try { return ok((await q.value.answerAsync()).yes); } catch { return err("The question could not be answered."); } finally { stop(); void q.value.dropAsync().catch(() => {}); }
    };
    const model = () => (models ??= import("./net-model.ts").then((m) => m.control(net, ctx.host.net, (line) => ctx.log(line), undefined, clearing)));
    ctx.grant?.("/apps/!Configure", "ossys:model/keeper@0.1");
    ctx.grant?.("/apps/Utilities/!Angus", "ossys:model/asker@0.1");
    // OSSys Helper's pairing: Configure's alone, so that no program starts one (ADR 0199).
    let helpers: Promise<ReturnType<typeof import("./net-helper.ts")["control"]>> | undefined;
    const helper = () => (helpers ??= import("./net-helper.ts").then(async (m) => { const c = m.control(net, ctx.host.net, (line) => ctx.log(line), "OSSys"); if ((await databases()).includes(m.HELPER_DB)) await c.restore(); return c; }));
    ctx.grant?.("/apps/!Configure", "ossys:helper/pairing@0.1");
    // How busy the whole computer is: for the applet that shows it, and not every program's to know (ADR 0204).
    ctx.grant?.("/apps/Utilities/!Usage", "ossys:helper/usage@0.3");
    for (const app of ["/apps/!Configure", "/apps/Utilities/!Tasks"]) ctx.grant?.(app, "ossys:helper/about@0.4");
    net.helperModels = async () => (await helper()).models;
    // (OSSys Helper's model for the command ask, and no other provider's: any program may run it.)
    ctx.grant?.("/bin/ask", "ossys:model/local@0.6");
    const keeps = await databases();
    const shut = keeps.includes("ossys-tunnel") ? await (await control()).restore() : "";
    if (keeps.includes("ossys-helper")) await helper();
    // Any program may run /bin/tunnel, so each change of the configuration is said, as the system's, naming where the
    // traffic now goes and which program changed it (as the kernel found it: only a granted one can), and logged.
    let wimp: Promise<DesktopWimp | null> | undefined;
    // A kept tunnel held shut (it could not be read) is said as the system's too, once the desktop is there (the Wimp
    // loads after Net: looked for each second for two minutes, then a few seconds more for its screen).
    if (shut) {
      void (async () => {
        for (let i = 0; i < 120; i++) {
          const w = await (ctx.lookup("ossys:desktop/wimp@0.36") as Promise<DesktopWimp>).catch(() => null);
          if (w) { await new Promise((r) => setTimeout(r, 5000)); if (net.tunnel?.blocked) await w.notifyAsync("The kept tunnel could not be read", shut, 2, 0).catch(() => {}); return; }
          await new Promise((r) => setTimeout(r, 1000));
        }
      })();
    }
    const told = (summary: string, body: string, caller: Caller) => {
      const by = caller.kind === "process" ? ` By ${caller.program ?? `process ${caller.id}`}.` : "";
      ctx.log(`tunnel: ${summary.toLowerCase()}. ${body}${by}`);
      void (wimp ??= (ctx.lookup("ossys:desktop/wimp@0.36") as Promise<DesktopWimp>).catch(() => null))
        .then((w) => w?.notifyAsync(summary, `${body}${by}`, 1, 0)).catch(() => {});
    };
    const set = <T,>(r: Result<T, string>, caller: Caller) => {
      if (r.ok && net.tunnel) told("The tunnel's configuration was set", `Traffic to the tunnel's addresses now goes to ${net.tunnel.config.endpoint}; if you did not ask for this, clear it in Configure > Network.`, caller);
      return r;
    };
    return {
      exports: {
        "ossys:net/local@0.5.0": local,
        "ossys:tunnel/tunnels@0.4.0": {
          kept: async () => (await control()).kept(), add: async (name, text, caller) => (await control()).add(name, text, caller), change: async (id, text, caller) => (await control()).change(id, text, caller),
          text: async (id) => (await control()).text(id), rename: async (id, name) => (await control()).rename(id, name), remove: async (id, caller) => (await control()).remove(id, caller),
          choose: async (id, caller) => (await control()).choose(id, caller), nextKey: async () => (await control()).nextKey(), publicKeyOf: async (id) => (await control()).publicKeyOf(id),
        },
        "ossys:tunnel/tunnel@0.4.0": {
          setConfig: async (config, caller) => set(await (await control()).setConfig(config), caller),
          clear: async (caller) => {
            const had = net.tunnel?.config.endpoint;
            await (await control()).clear();
            if (had) told("The tunnel's configuration was cleared", `No traffic goes to ${had} any more.`, caller);
          },
          setOn: async (on) => (await control()).setOn(on),
          status: () => net.tunnel?.status() ?? NO_TUNNEL,
          importConfig: async (text, caller) => set(await (await control()).importConfig(text), caller),
          newKey: async () => (await control()).newKey(),
          publicKey: async () => (await control()).publicKey(),
          // (An application's tunnel, and what it may take in: all in net-tunnel.ts.)
          sessionKey: async () => (await control()).sessionKey(), setSession: async (c, caller) => (await control()).setSession(c, caller), endSession: async (caller) => (await control()).endSession(caller),
          session: async () => (await control()).session(), keepTicket: async (t) => (await control()).keepTicket(t), ticket: async () => (await control()).ticket(), setForward: async (p, caller) => (await control()).setForward(p, caller),
        },
        "ossys:model/keeper@0.6.0": {
          codeModel: async () => (await model()).codeModel(), setCodeModel: async (name) => (await model()).setCodeModel(name),
          status: async () => (await model()).status(),
          set: async (provider, address, name, limit, key) => (await model()).set(provider, address, name, limit, key),
          forget: async () => (await model()).forget(),
          choices: async () => (await model()).choices(), setChoice: async (name, on) => (await model()).setChoice(name, on),
          rules: async () => (await model()).rules(), setRule: async (name, asking) => (await model()).setRule(name, asking),
          recorded: async (before, most) => (await model()).recorded(before, most), clearRecord: async (caller) => (await model()).clearRecord(caller),
          models: async (caller) => (await model()).models(caller), test: async (caller) => (await model()).test(caller),
        },
        "ossys:model/asker@0.6.0": {
          codeModel: async () => (await model()).codeModel(),
          status: async () => (await model()).status(), choices: async () => (await model()).choices(), rules: async () => (await model()).rules(), ask: async (body, caller) => (await model()).ask(body, caller),
          begin: async () => (await model()).begin(), models: async (caller) => (await model()).models(caller),
          note: async (answer, what, sent) => (await model()).note(answer, what, sent), recorded: async (before, most) => (await model()).recorded(before, most), clearRecord: async (caller) => (await model()).clearRecord(caller),
        },
        "ossys:model/local@0.6.0": { model: async () => (await model()).local.model(), ask: async (body, caller) => (await model()).local.ask(body, caller) },
        "ossys:helper/pairing@0.4.0": {
          pairFor: async (_job, caller) => (await helper()).pair(caller), services: async () => (await helper()).services(), refresh: async () => (await helper()).refresh(), statusFor: async (job) => (await helper()).status(job),
          status: async () => (await helper()).status(), pair: async (caller) => (await helper()).pair(caller), outcome: async (caller) => (await helper()).outcome(caller),
          cancel: async () => (await helper()).cancel(), forget: async () => (await helper()).forget(),
        },
        // (With no pairing none of the helper's code is loaded, and a call is this line.)
        "ossys:helper/about@0.4.0": { version: async () => (helpers ? (await helpers).version() : "") },
        "ossys:helper/usage@0.4.0": { latest: async (cards) => (helpers ? (await helpers).usage.latest(cards) : err("not-paired")) },
        "ossys:net/network@0.5.0": {
          createSocket: async (ipv6, kind, caller) => {
            if (kind === "icmp" && !net.tunnel) {
              const t = await net.transport();
              if (!t.ok || !t.value.icmp) {
                net.say(`ICMP ${t.ok && t.value.kind === "relay" ? "is not allowed by the relay's system (its WELCOME has no \"icmp\")" : RELAY_NEEDED}`);
                return err("not-supported");
              }
            }
            return ok(new Socket(net, ipv6, kind, caller.confined?.name ?? "", /(?:^|\/)carrierd$/.test(caller.name)));
          },
          resolve: (name, family, caller) => unlessInterrupted(net.resolve(name, family), caller),
          echo: (host, sequence, size, timeoutMs, caller) => unlessInterrupted(net.echo(host, sequence, size, timeoutMs), caller),
          status: () => net.status(),
          httpRequest: (request, caller) => fetchFor(request, request.body, caller),
          createUpload: () => ok(new Upload(fetchFor) as unknown as NetHttpUpload),
          redirectUri: () => redirects.uri(),
          takeRedirect: (state, timeoutMs, caller) => redirects.take(state, timeoutMs, caller),
          websocketOpen: (url, protocols, headers, timeoutMs, caller) => net.openWebSocket(url, protocols, headers, timeoutMs, caller),
        },
      },
      async command(_name, _tail, out) {
        const s = await net.status();
        await out.write(`Transport: ${s.transport}\nMode     : ${s.mode}\nRelay    : ${s.relay}${s.relayName ? ` (${s.relayName})` : ""}\n`);
        if (s.features.length) await out.write(`Features : ${s.features.join(", ")}\n`);
        if (net.tunnel) { const t = await net.tunnel.status(); await out.write(`Tunnel   : ${t.state}, to ${t.endpoint} (AllowedIPs ${t.allowedIps.join(", ")})${t.message ? `: ${t.message}` : ""}${net.tunnel.service}\n`); }
        await out.write(`${s.message}\n`);
        return 0;
      },
      final() { net.tunnel?.close(); net.close(); redirects.close(); },
    };
  },
} satisfies ModuleDefinition;
