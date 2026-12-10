// The browser-only transport, for when there is no relay. What a page can do is fetch, and
// making names and streams of that is not done here: a name to look up, or a
// stream to port 80 or 443, is handed to the service fetchd (programs/system/fetchd.c), an
// ordinary process the Services module starts when it is first connected to. It asks DNS over
// HTTPS, and reads the program's HTTP request and makes it again with this module's own
// http-request. Here is only the handing over: a connection to the service's socket, and frames
// each way (a type byte, a length of four bytes, the bytes; fetchd.c lists them). Nothing else
// can be done from a page, and is refused at once, saying so, with no service asked.
import { err, ok, type Caller, type FsDescriptor, type NetEchoReply, type NetError, type NetLocalImpl, type Result } from "@ossys/abi";
import type { NetPort } from "@ossys/kernel";
import { ERROR_TEXT, formatIp, parseIp, WINDOW, type DatagramConn, type Endpoint, type StreamConn, type StreamEvents, type Transport } from "./net-types.ts";

/** Where the service listens (an abstract Unix-domain name: /sys/services/fetch.json). */
export const FETCHD = "@ossys-fetchd";
const GONE = "the service Fetch (/bin/fetchd), which looks names up and carries HTTP when there is no relay, is not running (*services Fetch says why)";
/** The module itself as a caller: no signal comes for it. */
const SELF: Caller = { id: 0, kind: "module", name: "Net", onInterrupt: () => () => {} };
const utf8 = new TextEncoder();
const text = new TextDecoder();

/** A connection to the service. */
class Wire {
  readonly #end: FsDescriptor;
  #held = new Uint8Array(0);
  #writes: Promise<unknown> = Promise.resolve();
  /** Bytes given to `write` that the service's socket has not taken yet. */
  pending = 0;

  constructor(end: FsDescriptor) { this.#end = end; }

  /** Sends a frame, after those before it; `then` is called when the socket has taken it. */
  write(type: string, bytes: Uint8Array, then?: () => void): void {
    const frame = new Uint8Array(5 + bytes.length);
    frame[0] = type.charCodeAt(0);
    new DataView(frame.buffer).setUint32(1, bytes.length, true);
    frame.set(bytes, 5);
    this.pending += bytes.length;
    this.#writes = this.#writes.then(() => this.#end.writeAsync(frame)).catch(() => {}).then(() => { this.pending -= bytes.length; then?.(); });
  }

  async #take(n: number): Promise<Uint8Array | null> {
    while (this.#held.length < n) {
      const r = await this.#end.readAsync(Math.max(n - this.#held.length, 65536)).catch(() => null);
      if (!r?.ok || r.value.length === 0) return null;
      const joined = new Uint8Array(this.#held.length + r.value.length);
      joined.set(this.#held);
      joined.set(r.value, this.#held.length);
      this.#held = joined;
    }
    const out = this.#held.slice(0, n);
    this.#held = this.#held.subarray(n);
    return out;
  }

  /** The next frame; null if the service has gone without finishing. An error's bytes are its name, a space, and what to tell the user. */
  async read(): Promise<{ type: "D"; bytes: Uint8Array } | { type: "F" } | { type: "E"; error: NetError; message: string } | null> {
    const head = await this.#take(5);
    const bytes = head && await this.#take(new DataView(head.buffer, head.byteOffset).getUint32(1, true));
    if (!head || !bytes) return null;
    const type = String.fromCharCode(head[0]!);
    if (type === "D") return { type, bytes };
    if (type === "F") return { type };
    const [name = "", ...rest] = text.decode(bytes).split(" ");
    return type === "E" ? { type, error: name in ERROR_TEXT ? name as NetError : "io", message: rest.join(" ") } : null;
  }

  close(): void { void this.#end.dropAsync().catch(() => {}); }
}


export const RELAY_NEEDED = "needs the ossys-netd helper (see Configure > Network): the browser alone reaches only HTTP and HTTPS servers that allow cross-origin requests";

export class Browser implements Transport {
  readonly kind = "browser";
  readonly icmp = false;
  readonly #port: NetPort;
  readonly #log: (message: string) => void;
  /** The Unix-domain sockets this module keeps (net-local.ts): the service's is one. */
  readonly #local: NetLocalImpl;
  /** Names looked up, by the address they gave: for a request that does not say which host it is for. */
  readonly names = new Map<string, string>();
  /** Things said once. */
  readonly #said = new Set<string>();
  /** The last thing that failed, for people (status). */
  problem = "";

  constructor(port: NetPort, log: (message: string) => void, local: NetLocalImpl) {
    this.#port = port;
    this.#log = log;
    this.#local = local;
  }

  /** Logs a message the first time it is needed, and keeps it as the latest problem. */
  say(message: string): void {
    this.problem = message;
    if (this.#said.has(message)) return;
    this.#said.add(message);
    this.#log(message);
  }

  /** Connects to the service and says what is wanted of it. Refused at once if nobody listens there. */
  async #ask(type: "R" | "S", what: string): Promise<Wire | null> {
    const c = await this.#local.connect(FETCHD, new Uint8Array(0), 1, false, SELF);
    if (!c.ok) { this.say(GONE); return null; }
    const wire = new Wire(c.value.end);
    wire.write(type, utf8.encode(what));
    return wire;
  }

  async #lookup(name: string, kind: 4 | 6): Promise<Result<Uint8Array[], NetError>> {
    const wire = await this.#ask("R", `${name} ${kind}`);
    if (!wire) return err("name-unavailable");
    const found: Uint8Array[] = [];
    for (;;) {
      const f = await wire.read();
      if (f?.type === "D") { found.push(...text.decode(f.bytes).split("\n").map(parseIp).filter((a): a is Uint8Array => a !== null)); continue; }
      wire.close();
      if (f?.type === "F") return ok(found);
      if (!f || f.message) this.say(f ? f.message : `a name lookup was cut off: ${GONE}`);
      return err(f ? f.error : "name-unavailable");
    }
  }

  async resolve(name: string, family: 0 | 4 | 6): Promise<Result<Uint8Array[], NetError>> {
    const asks = family === 4 ? [this.#lookup(name, 4)] : family === 6 ? [this.#lookup(name, 6)] : [this.#lookup(name, 4), this.#lookup(name, 6)];
    const answers = await Promise.all(asks);
    const found = answers.flatMap((a) => (a.ok ? a.value : []));
    for (const ip of found) this.names.set(formatIp(ip), name);
    if (found.length) return ok(found);
    // Nothing: the name does not exist if every answer said so (or had nothing of that kind).
    const failed = answers.find((a) => !a.ok && a.error !== "no-name");
    return failed && !failed.ok ? err(failed.error) : err("no-name");
  }

  async openStream(remote: Endpoint, events: StreamEvents): Promise<Result<{ conn: StreamConn; local: Endpoint }, NetError>> {
    if (remote.port !== 80 && remote.port !== 443) {
      this.say(`a connection to port ${remote.port} ${RELAY_NEEDED}`);
      return err("network-unreachable");
    }
    // (The host by the name it was looked up by, for a request that does not say; and whether http must become https.)
    const ip = formatIp(remote.ip);
    const wire = await this.#ask("S", `${this.names.get(ip) ?? ip} ${remote.port} ${this.#port.secure === true ? 1 : 0}`);
    if (!wire) return err("network-down");
    return ok({ conn: new Carried(this, wire, events), local: { ip: new Uint8Array(remote.ip.length), port: 0 } });
  }

  openDatagram(): Promise<Result<{ conn: DatagramConn; local: Endpoint }, NetError>> {
    this.say(`UDP (other than DNS) ${RELAY_NEEDED}`);
    return Promise.resolve(err("network-unreachable"));
  }

  /** Times an HTTPS request to the host: all a page can do. The reply says it was not ICMP. */
  async echo(host: string, ip: Uint8Array | null, _sequence: number, _size: number, timeoutMs: number): Promise<Result<NetEchoReply, NetError>> {
    let address = ip;
    if (!address) {
      const found = await this.resolve(host, 0);
      if (!found.ok) return found;
      address = found.value.find((a) => a.length === 4) ?? found.value[0]!;
    }
    const target = ip ? (ip.length === 16 ? `[${formatIp(ip)}]` : formatIp(ip)) : host;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), Math.max(timeoutMs, 1));
    const start = performance.now();
    try {
      // The answer cannot be read (no-cors, and the page's cross-origin isolation then refuses
      // it), but it has had to come back before fetch settles either way: the time is a round trip.
      await this.#port.fetch(`https://${target}/`, { method: "HEAD", mode: "no-cors", cache: "no-store", credentials: "omit", signal: abort.signal });
    } catch {
      if (abort.signal.aborted) return err("timed-out");
    } finally {
      clearTimeout(timer);
    }
    return ok({ roundTripUs: Math.round((performance.now() - start) * 1000), ttl: 0, responder: address, icmp: false, method: "https" });
  }
}

/** One stream the service carries: what the program sends goes to it, and what it answers comes back as the window allows. */
class Carried implements StreamConn {
  readonly #b: Browser;
  readonly #wire: Wire;
  readonly #events: StreamEvents;
  #window = WINDOW;
  /** Bytes from the service waiting for the window to open. */
  #out: Uint8Array[] = [];
  #reading = false;
  /** The service has begun to answer: nothing more the program sends has anywhere to go. */
  #answered = false;
  #state: "open" | "ended" | "done" | "closed" = "open";

  constructor(b: Browser, wire: Wire, events: StreamEvents) {
    this.#b = b;
    this.#wire = wire;
    this.#events = events;
    this.#pump();
  }

  room(): number { return this.#state === "closed" ? 0 : this.#answered ? WINDOW : Math.max(0, WINDOW - this.#wire.pending); }

  send(bytes: Uint8Array): void {
    if (!this.#answered && this.#state === "open") this.#wire.write("D", bytes, () => this.#events.room());
  }

  /** Hands on what the window allows, reading the next frame as it empties. */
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
      if (f?.type === "D") { this.#answered = true; this.#out.push(f.bytes); }
      else if (f?.type === "F") this.#state = "ended";
      else {
        this.#b.say(f ? f.message : `a connection was cut off: ${GONE}`);
        this.close();
        this.#events.closed(f ? f.error : "connection-reset");
      }
      this.#pump();
    });
  }

  grant(n: number): void {
    this.#window += n;
    this.#pump();
  }

  shutdown(): void {
    // The program has finished writing: a request still waiting for its end is as complete as it will get.
    if (!this.#answered && this.#state === "open") this.#wire.write("F", new Uint8Array(0));
  }

  close(): void {
    if (this.#state === "closed") return;
    this.#state = "closed";
    this.#wire.close();
  }
}
