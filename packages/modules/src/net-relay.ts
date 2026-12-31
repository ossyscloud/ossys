// The relay transport: one WebSocket to a relay (the ossys-netd helper on this machine, or a
// relay elsewhere, or OSSys Helper's job Network, ADR 0199), carrying every stream, datagram socket, name lookup and echo at once.
// It speaks tools/ossys-netd/PROTOCOL.md, version 1 (with programs' WebSockets where its WELCOME has "websocket").
import { err, ok, type NetEchoReply, type NetError, type Result } from "@ossys/abi";
import type { NetPort, WebSocketLike } from "@ossys/kernel";
import type { WsConn, WsEvents } from "./net-websocket.ts";
import { WINDOW, type DatagramConn, type DatagramEvents, type Endpoint, type StreamConn, type StreamEvents, type Transport } from "./net-types.ts";

export const OP = {
  HELLO: 0x01, OPEN_TCP: 0x02, OPEN_UDP: 0x03, DATA: 0x04, CLOSE: 0x05, SHUTDOWN: 0x06, CREDIT: 0x07, RESOLVE: 0x08, ECHO: 0x09,
  OPEN_WS: 0x0a, WS_CLOSE: 0x0b, CHALLENGE: 0x0c,
  WELCOME: 0x81, OPENED: 0x82, R_DATA: 0x84, CLOSED: 0x85, EOF: 0x86, R_CREDIT: 0x87, RESOLVED: 0x88, ECHOED: 0x89, WS_OPENED: 0x8a, WS_CLOSED: 0x8b, PROOF: 0x8c, LIST: 0x8d, ERROR: 0x8f,
} as const;

/** The largest payload a frame may carry. */
export const MAX_PAYLOAD = 65536;
/** A WebSocket stream's DATA: its first byte (WS_BINARY: binary, else text; WS_MORE: the rest of the message follows), then the bytes. */
export const WS_BINARY = 0x01, WS_MORE = 0x02;
/** Streams (and requests) open at once. */
export const MAX_STREAMS = 256;
/** Name lookups and echoes the relay will take at once; more wait their turn here. */
export const MAX_REQUESTS = 16;
/** How long the relay has to say WELCOME. */
const HANDSHAKE_MS = 5000;
/** Waits before trying a lost or missing relay again: doubling from the first to the last. */
const BACKOFF_MS = [1000, 30_000] as const;
/** The same for OSSys Helper, tried in the background (`soon`), where a closed port answers at once. */
const HELPER_BACKOFF_MS = 5000;
/** How long the first try of OSSys Helper may hold up a connection that could go another way. */
const SOON_MS = 500;

/** The protocol's error codes, as the interface's errors. */
export const RELAY_ERRORS: Record<number, NetError> = {
  1: "connection-refused", 2: "network-unreachable", 3: "host-unreachable", 4: "timed-out", 5: "connection-reset", 6: "no-name",
  7: "access", 8: "invalid", 9: "access", 10: "not-supported", 11: "too-many", 12: "address-in-use", 13: "io",
};
const relayError = (code: number): NetError => RELAY_ERRORS[code] ?? "io";

const utf8 = new TextEncoder();
const text = new TextDecoder();

/** One frame: operation, stream number, payload. */
export function frame(op: number, stream: number, payload: Uint8Array = new Uint8Array(0)): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(5 + payload.length);
  out[0] = op;
  new DataView(out.buffer).setUint32(1, stream >>> 0, true);
  out.set(payload, 5);
  return out;
}

/** An address on the wire: kind 4 or 6 and its bytes, or kind 0 and a host name. */
export function encodeAddress(ip: Uint8Array | string): Uint8Array {
  if (typeof ip === "string") {
    const name = utf8.encode(ip).subarray(0, 255);
    return Uint8Array.of(0, name.length, ...name);
  }
  return Uint8Array.of(ip.length === 16 ? 6 : 4, ...ip);
}

/** Reads an address at `at`: the address and where it ends, or null if it is malformed. */
export function decodeAddress(b: Uint8Array, at: number): { ip: Uint8Array | string; end: number } | null {
  const kind = b[at];
  if (kind === 4 && at + 5 <= b.length) return { ip: b.slice(at + 1, at + 5), end: at + 5 };
  if (kind === 6 && at + 17 <= b.length) return { ip: b.slice(at + 1, at + 17), end: at + 17 };
  if (kind === 0 && at + 2 <= b.length && at + 2 + b[at + 1]! <= b.length) return { ip: text.decode(b.subarray(at + 2, at + 2 + b[at + 1]!)), end: at + 2 + b[at + 1]! };
  return null;
}

const u16 = (n: number) => Uint8Array.of(n & 0xff, (n >> 8) & 0xff);
const u32 = (n: number) => Uint8Array.of(n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff);
const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};

type Pending<T> = (r: Result<T, NetError>) => void;

/** What one stream number is being used for. */
type Use =
  | { kind: "tcp"; events: StreamEvents; opening: Pending<{ conn: StreamConn; local: Endpoint }> | null; credit: number; window: number; owed: number }
  | { kind: "udp"; events: DatagramEvents; opening: Pending<{ conn: DatagramConn; local: Endpoint }> | null; ipv6: boolean }
  | { kind: "resolve"; done: Pending<Uint8Array[]> }
  | { kind: "echo"; done: Pending<NetEchoReply>; timer: ReturnType<typeof setTimeout> }
  /** A program's WebSocket, which the relay opens. `queue` holds frames waiting for credit; `ended` once WS_CLOSED has been told. */
  | { kind: "ws"; events: WsEvents; opening: Pending<WsConn> | null; credit: number; window: number; owed: number; queue: Uint8Array[]; queued: number; ended: boolean }
  /** CLOSE has been sent: waiting for CLOSED before the number is free. */
  | { kind: "closing" };

/**
 * What the site's gate says of its relay, asked before each connection: a ticket for it and
 * its address; none (no gate, or no relay there: use `url` and `token` as given); or refused, saying why (the account
 * does not use it, or its session has ended).
 */
export type SiteTicket = { kind: "ticket"; url: string; token: string } | { kind: "none" } | { kind: "refused"; why: string };

/** Where the relay is and the token for its HELLO; with `site`, the gate is asked first, and a ticket wins. */
export interface RelayConfig { url: string; token: string; site?: () => Promise<SiteTicket>; helper?: HelperTerms }

/** What is particular to OSSys Helper as a relay (net-helper.ts). */
export interface HelperTerms {
  /** How long the connection may take to open: the browser may be asking the user whether this site may reach this computer. */
  openMs: number;
  /** Why it could not be opened, for people. */
  absent(): Promise<string>;
  /** What the app is asked before the token is sent, and whether its answer shows that it is the one paired with. */
  prove(): { ask: Uint8Array; check(answer: Uint8Array): Promise<boolean> };
  /** The app says that it lets only the addresses on the user's list through, or that it no longer does: at each connection, and as it changes. */
  listed(on: boolean): void;
}

export class Relay implements Transport {
  readonly kind = "relay";
  readonly #port: NetPort;
  readonly config: RelayConfig;
  readonly #log: (message: string) => void;
  #ws: WebSocketLike | null = null;
  /** Where this connection goes and what its HELLO says: the configuration's, or the site's relay with a ticket. */
  #target: { url: string; token: string; site: boolean };
  /** What the relay said (ERROR on stream 0) before it closed the connection. */
  #said = "";
  #state: "idle" | "connecting" | "ready" | "down" = "idle";
  #connecting: Promise<Result<void, NetError>> | null = null;
  /** From WELCOME. */
  name = "";
  features: string[] = [];
  /** Why the relay is not in use, for people (empty while it is). */
  problem = "";
  /** How the last attempt failed ("access": the token was refused). */
  failure: NetError | null = null;
  #failures = 0;
  #retryAt = 0;
  /** When the attempt being made was begun. */
  #since = 0;
  readonly #uses = new Map<number, Use>();
  #next = 1;
  #closed = false;
  /** Requests (resolve, echo) in flight, and those waiting for one of them to finish. */
  #requests = 0;
  readonly #queue: (() => void)[] = [];

  constructor(port: NetPort, config: RelayConfig, log: (message: string) => void) {
    this.#port = port;
    this.config = config;
    this.#log = log;
    this.#target = { url: config.url, token: config.token, site: false };
  }

  /** The address of the relay in use (or last tried). */
  get url(): string { return this.#target.url; }
  /** Whether it is the site's own relay, opened with a ticket from the gate. */
  get site(): boolean { return this.#target.site; }

  get ready(): boolean { return this.#state === "ready"; }
  get icmp(): boolean { return this.features.includes("icmp"); }
  /** How many stream numbers are in use. */
  get streams(): number { return this.#uses.size; }

  /** Connects if need be. Fails at once while waiting to try again after a failure. */
  connect(): Promise<Result<void, NetError>> {
    if (this.#state === "ready") return Promise.resolve(ok(undefined));
    if (this.#connecting) return this.#connecting;
    if (this.#closed) return Promise.resolve(err("network-down"));
    if (Date.now() < this.#retryAt) return Promise.resolve(err("network-down"));
    this.#since = Date.now();
    this.#connecting = this.#prepare().then((r) => (r.ok ? this.#open() : r)).finally(() => { this.#connecting = null; });
    return this.#connecting;
  }

  /**
   * As `connect`, for a relay another can stand in for (OSSys Helper): the first attempt is waited for briefly, and
   * after a failure (or with `asked`, a person waiting for the answer, briefly again) one is made only in the background, so that a
   * connection goes the other way at once and the next finds this one if it has come.
   */
  async soon(asked = false): Promise<Result<void, NetError>> {
    if (asked) this.#retryAt = 0;
    const first = this.#failures === 0 || asked;
    const up = this.connect();
    if (this.#state === "ready") return up;
    const left = first ? this.#since + SOON_MS - Date.now() : 0;
    if (left <= 0) return err("network-down");
    return Promise.race([up, new Promise<Result<void, NetError>>((done) => setTimeout(() => done(err("network-down")), left))]);
  }
  /** Whether an attempt is being made now. */
  get trying(): boolean { return !!this.#connecting; }

  /** Where to connect: with `site`, a fresh ticket from the gate for each connection (a ticket lasts two minutes). */
  async #prepare(): Promise<Result<void, NetError>> {
    if (!this.config.site) return ok(undefined);
    const s = await this.config.site();
    if (s.kind === "ticket") this.#target = { url: s.url, token: s.token, site: true };
    else if (s.kind === "none") this.#target = { url: this.config.url, token: this.config.token, site: false };
    else {
      this.failure = "access";
      this.#fail(s.why);
      return err("network-down");
    }
    return ok(undefined);
  }

  #open(): Promise<Result<void, NetError>> {
    return new Promise((resolve) => {
      this.#state = "connecting";
      let settled = false;
      const settle = (r: Result<void, NetError>, why = "") => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (r.ok) {
          this.#state = "ready";
          this.#failures = 0;
          this.problem = "";
          this.failure = null;
        } else {
          this.failure = r.error;
          this.#fail(why);
        }
        resolve(r);
      };
      const helper = this.config.helper;
      if (helper) this.problem = "";
      const late = (ms: number) => setTimeout(() => { settle(err("network-down"), helper ? "OSSys Helper did not answer" : "the relay did not answer"); ws?.close(); }, ms);
      let timer = late(helper?.openMs ?? HANDSHAKE_MS);
      let ws: WebSocketLike;
      try {
        ws = this.#port.webSocket(this.#target.url);
      } catch (e) {
        settle(err("network-down"), `the relay's address cannot be used (${e instanceof Error ? e.message : String(e)})`);
        return;
      }
      this.#ws = ws;
      ws.binaryType = "arraybuffer";
      this.#said = "";
      const hello = () => ws.send(frame(OP.HELLO, 0, cat(Uint8Array.of(1), utf8.encode(this.#target.token))));
      const proof = helper?.prove();
      ws.onopen = () => {
        if (!proof) { hello(); return; }
        clearTimeout(timer);
        timer = late(HANDSHAKE_MS);
        ws.send(frame(OP.CHALLENGE, 0, proof.ask));
      };
      ws.onerror = () => { /* onclose follows */ };
      ws.onclose = (event) => {
        if (this.#ws !== ws) return;
        this.#ws = null;
        if (!settled && helper) void helper.absent().then((why) => settle(err("network-down"), this.problem || why));
        else if (!settled) settle(err("network-down"), this.problem || `there is no relay at ${this.#target.url}${event.code && event.code !== 1006 ? ` (closed: ${event.code})` : ""}`);
        else if (this.#state === "ready") {
          this.#log(`the relay at ${this.#target.url} has gone${this.#said ? `: ${this.#said}` : ""}`);
          this.#lost(this.#said ? `${this.config.helper ? "" : "the relay ended the connection: "}${this.#said}` : "the connection to the relay was lost");
        }
      };
      ws.onmessage = (event) => {
        if (this.#ws !== ws) return;
        const data = event.data instanceof ArrayBuffer ? new Uint8Array(event.data) : ArrayBuffer.isView(event.data) ? new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength) : null;
        if (!data || data.length < 5) {
          this.problem = "the relay sent something that is not a frame";
          ws.close();
          return;
        }
        const op = data[0]!;
        const stream = new DataView(data.buffer, data.byteOffset).getUint32(1, true);
        const payload = data.subarray(5);
        if (this.#state !== "ready") {
          if (op === OP.WELCOME) {
            try {
              const w = JSON.parse(text.decode(payload)) as { version?: number; name?: string; features?: unknown; list?: unknown };
              this.name = String(w.name ?? "");
              this.features = Array.isArray(w.features) ? w.features.map(String) : [];
              if (w.version !== 1) throw new Error(`version ${String(w.version)}`);
              // (An app of before 0.2.1 has no list, and says nothing of one: what is kept stands.)
              if (typeof w.list === "boolean") helper?.listed(w.list);
            } catch (e) {
              settle(err("network-down"), `the relay speaks another protocol (${e instanceof Error ? e.message : String(e)})`);
              ws.close();
              return;
            }
            this.#log(`relay: connected to ${this.name || "a relay"} at ${this.#target.url}${this.#target.site ? " (the site's, by ticket)" : ""} (${this.features.join(", ")})`);
            settle(ok(undefined));
          } else if (op === OP.PROOF && proof) {
            // (Another program that has taken the app's port knows nothing of the pairing: it is not sent the token.)
            void proof.check(payload).then((good) => {
              if (settled || this.#ws !== ws) return;
              if (good) { hello(); return; }
              settle(err("access"), "what answers on this computer is not the OSSys Helper this browser was paired with: pair again (Configure > Network)");
              ws.close();
            });
          } else if (op === OP.ERROR) {
            const code = payload.length >= 2 ? payload[0]! | (payload[1]! << 8) : 13;
            const message = text.decode(payload.subarray(2));
            if (helper) settle(err(code === 9 ? "access" : "network-down"), message || "OSSys Helper refused");
            else settle(err(code === 9 ? "access" : "network-down"),
              code === 9 ? (this.#target.site ? `the site's relay did not accept the ticket (${message})` : "the relay did not accept the token (Configure > Network)") : `the relay refused: ${message}`);
            ws.close();
          }
          return;
        }
        // (Why the relay is about to end the connection: an account's day used up, or the site dropped it.)
        if (op === OP.ERROR && stream === 0) this.#said = text.decode(payload.subarray(2)).slice(0, 200);
        if (op === OP.LIST && stream === 0 && payload.length) { helper?.listed(payload[0] === 1); return; }
        this.#frame(op, stream, payload);
      };
    });
  }

  /** The relay could not be reached or used: wait before trying again. */
  #fail(why: string): void {
    this.#state = "down";
    this.#failures++;
    this.problem = why;
    this.#retryAt = Date.now() + Math.min(this.config.helper ? HELPER_BACKOFF_MS : BACKOFF_MS[1], BACKOFF_MS[0] * 2 ** (this.#failures - 1));
    const ws = this.#ws;
    this.#ws = null;
    if (ws && ws.readyState <= 1) ws.close();
  }

  /** The connection went: everything that was using it fails. */
  #lost(why: string): void {
    this.#fail(why);
    const uses = [...this.#uses.values()];
    this.#uses.clear();
    for (const u of uses) {
      if (u.kind === "tcp") { if (u.opening) u.opening(err("network-down")); else u.events.closed("connection-reset"); }
      else if (u.kind === "udp") { if (u.opening) u.opening(err("network-down")); else u.events.closed("network-down"); }
      else if (u.kind === "resolve") u.done(err("name-unavailable"));
      else if (u.kind === "echo") { clearTimeout(u.timer); u.done(err("network-down")); }
      else if (u.kind === "ws") { if (u.opening) u.opening(err("network-down")); else if (!u.ended) u.events.closed(1006, "the connection to the relay was lost", false); }
    }
  }

  /** Finished with (the options changed, or the module is going). */
  close(): void {
    this.#closed = true;
    if (this.#state === "ready") this.#lost("closed");
    this.#ws?.close();
    this.#ws = null;
  }

  #send(op: number, stream: number, payload?: Uint8Array): void {
    if (this.#ws && this.#ws.readyState === 1) this.#ws.send(frame(op, stream, payload));
  }

  /** A free stream number, or null if too many are in use. Numbers go up, so that a late frame for an old stream cannot be taken for a new one. */
  #number(use: Use): number | null {
    if (this.#uses.size >= MAX_STREAMS) return null;
    while (this.#uses.has(this.#next)) this.#next = this.#next >= 0xffffffff ? 1 : this.#next + 1;
    const n = this.#next;
    this.#next = n >= 0xffffffff ? 1 : n + 1;
    this.#uses.set(n, use);
    return n;
  }

  #frame(op: number, stream: number, p: Uint8Array): void {
    const use = this.#uses.get(stream);
    if (!use) return; // for a stream already finished with
    const view = new DataView(p.buffer, p.byteOffset, p.byteLength);
    switch (op) {
      case OP.OPENED: {
        const local = p.length >= 3 ? decodeAddress(p, 2) : null;
        const endpoint = { ip: local && typeof local.ip !== "string" ? local.ip : new Uint8Array(4), port: p.length >= 2 ? view.getUint16(0, true) : 0 };
        if (use.kind === "tcp" && use.opening) {
          const done = use.opening;
          use.opening = null;
          done(ok({ conn: this.#tcpConn(stream, use), local: endpoint }));
        } else if (use.kind === "udp" && use.opening) {
          const done = use.opening;
          use.opening = null;
          done(ok({ conn: this.#udpConn(stream, use), local: endpoint }));
        }
        return;
      }
      case OP.WS_OPENED:
        if (use.kind === "ws" && use.opening) {
          const done = use.opening;
          use.opening = null;
          let said: { protocol?: unknown; extensions?: unknown } = {};
          try { said = JSON.parse(text.decode(p)) as typeof said; } catch { /* (none) */ }
          done(ok(this.#wsConn(stream, use)));
          use.events.opened(String(said.protocol ?? ""), String(said.extensions ?? ""));
        }
        return;
      case OP.WS_CLOSED:
        if (use.kind === "ws" && !use.opening && !use.ended) {
          use.ended = true;
          use.queue = [];
          use.queued = 0;
          use.events.closed(p.length >= 2 ? view.getUint16(0, true) : 1005, text.decode(p.subarray(3)), p[2] === 1);
        }
        return;
      case OP.R_DATA:
        if (use.kind === "ws" && !use.opening && p.length >= 1) {
          use.window -= p.length;
          if (use.window < 0) {
            this.#log(`relay: stream ${stream} sent beyond its credit`);
            this.#uses.set(stream, { kind: "closing" });
            this.#send(OP.CLOSE, stream);
            if (!use.ended) use.events.closed(1006, "the relay broke the rules", false);
            return;
          }
          use.events.message((p[0]! & WS_BINARY) !== 0, p.slice(1), (p[0]! & WS_MORE) !== 0);
          // (The flag byte is credit too: given back at once, as the program never reads it.)
          this.#grantWs(stream, use, 1);
          return;
        }
        if (use.kind === "tcp" && !use.opening) {
          use.window -= p.length;
          if (use.window < 0) {
            // The relay sent more than it was allowed: that is the end of the stream.
            this.#log(`relay: stream ${stream} sent beyond its credit`);
            this.#uses.set(stream, { kind: "closing" });
            this.#send(OP.CLOSE, stream);
            use.events.closed("connection-reset");
            return;
          }
          use.events.data(p.slice());
        } else if (use.kind === "udp" && !use.opening && p.length >= 3) {
          const from = decodeAddress(p, 2);
          if (from && typeof from.ip !== "string") use.events.datagram(p.slice(from.end), { ip: from.ip, port: view.getUint16(0, true) });
        }
        return;
      case OP.R_CREDIT:
        if (use.kind === "tcp" && p.length >= 4) {
          use.credit += view.getUint32(0, true);
          use.events.room();
        } else if (use.kind === "ws" && p.length >= 4) {
          use.credit += view.getUint32(0, true);
          this.#flushWs(stream, use);
        }
        return;
      case OP.EOF:
        if (use.kind === "tcp") use.events.eof();
        return;
      case OP.CLOSED: {
        this.#uses.delete(stream);
        const code = p.length >= 2 ? view.getUint16(0, true) : 0;
        if (use.kind === "tcp") { if (use.opening) use.opening(err(code ? relayError(code) : "connection-reset")); else use.events.closed(code ? relayError(code) : null); }
        else if (use.kind === "udp") { if (use.opening) use.opening(err(code ? relayError(code) : "io")); else use.events.closed(code ? relayError(code) : null); }
        else if (use.kind === "ws") { if (use.opening) use.opening(err(code ? relayError(code) : "connection-refused")); else if (!use.ended) use.events.closed(1006, "", false); }
        return;
      }
      case OP.RESOLVED:
        if (use.kind === "resolve") {
          this.#uses.delete(stream);
          const out: Uint8Array[] = [];
          let at = 1;
          for (let i = 0; i < (p[0] ?? 0); i++) {
            const a = decodeAddress(p, at);
            if (!a) break;
            if (typeof a.ip !== "string") out.push(a.ip);
            at = a.end;
          }
          use.done(out.length ? ok(out) : err("no-name"));
        }
        return;
      case OP.ECHOED:
        if (use.kind === "echo") {
          this.#uses.delete(stream);
          clearTimeout(use.timer);
          const from = p.length > 5 ? decodeAddress(p, 5) : null;
          use.done(ok({
            roundTripUs: p.length >= 4 ? view.getUint32(0, true) : 0, ttl: p[4] ?? 0,
            responder: from && typeof from.ip !== "string" ? from.ip : new Uint8Array(0), icmp: true, method: "icmp",
          }));
        }
        return;
      case OP.ERROR: {
        const e = relayError(p.length >= 2 ? view.getUint16(0, true) : 13);
        const message = text.decode(p.subarray(2));
        if (use.kind === "ws" && use.opening) {
          // (What the relay says of why is for people: the program sees the error alone.)
          this.#log(`relay: a WebSocket could not be opened: ${message || e}`);
          this.#uses.delete(stream);
          use.opening(err(e));
          return;
        }
        if (use.kind === "tcp" || use.kind === "udp" || use.kind === "ws") {
          if (use.kind === "tcp" && use.opening && e === "access" && this.config.helper) this.#log(`OSSys Helper refused a connection: ${message}`);
          if (use.kind !== "ws" && use.opening) { this.#uses.delete(stream); use.opening(err(e)); return; }
          // On an open stream it does not end it (only CLOSED does): a datagram the relay
          // would not send, say. Noted, once in a while.
          this.#log(`relay: stream ${stream}: ${message || e}`);
        } else if (use.kind === "resolve") { this.#uses.delete(stream); use.done(err(e === "timed-out" ? "name-unavailable" : e)); }
        else if (use.kind === "echo") { this.#uses.delete(stream); clearTimeout(use.timer); use.done(err(e)); }
        else this.#uses.delete(stream);
        return;
      }
    }
  }

  #tcpConn(stream: number, use: Extract<Use, { kind: "tcp" }>): StreamConn {
    let finished = false;
    return {
      room: () => (finished || this.#uses.get(stream) !== use ? 0 : use.credit),
      send: (bytes) => {
        if (finished || this.#uses.get(stream) !== use) return;
        for (let at = 0; at < bytes.length; at += MAX_PAYLOAD) {
          const piece = bytes.subarray(at, at + MAX_PAYLOAD);
          use.credit -= piece.length;
          this.#send(OP.DATA, stream, piece);
        }
      },
      grant: (n) => {
        if (finished || this.#uses.get(stream) !== use) return;
        use.owed += n;
        // Credit goes back in useful amounts, or at once when the relay is nearly stopped.
        if (use.owed >= WINDOW / 8 || use.window < WINDOW / 8) {
          this.#send(OP.CREDIT, stream, u32(use.owed));
          use.window += use.owed;
          use.owed = 0;
        }
      },
      shutdown: () => { if (!finished && this.#uses.get(stream) === use) this.#send(OP.SHUTDOWN, stream); },
      close: () => {
        if (finished) return;
        finished = true;
        if (this.#uses.get(stream) !== use) return;
        this.#uses.set(stream, { kind: "closing" });
        this.#send(OP.CLOSE, stream);
      },
    };
  }

  #udpConn(stream: number, use: Extract<Use, { kind: "udp" }>): DatagramConn {
    let finished = false;
    return {
      send: (data, to) => {
        if (!finished && this.#uses.get(stream) === use) this.#send(OP.DATA, stream, cat(u16(to.port), encodeAddress(to.ip), data));
      },
      close: () => {
        if (finished) return;
        finished = true;
        if (this.#uses.get(stream) !== use) return;
        this.#uses.set(stream, { kind: "closing" });
        this.#send(OP.CLOSE, stream);
      },
    };
  }

  /** Sends a WebSocket's frames as far as its credit goes. */
  #flushWs(stream: number, use: Extract<Use, { kind: "ws" }>): void {
    while (use.queue.length && use.credit >= use.queue[0]!.length && this.#uses.get(stream) === use) {
      const piece = use.queue.shift()!;
      use.queued -= piece.length;
      use.credit -= piece.length;
      this.#send(OP.DATA, stream, piece);
    }
    use.events.room();
  }

  #grantWs(stream: number, use: Extract<Use, { kind: "ws" }>, n: number): void {
    if (this.#uses.get(stream) !== use || use.ended) return;
    use.owed += n;
    if (use.owed >= WINDOW / 8 || use.window < WINDOW / 8) {
      this.#send(OP.CREDIT, stream, u32(use.owed));
      use.window += use.owed;
      use.owed = 0;
    }
  }

  #wsConn(stream: number, use: Extract<Use, { kind: "ws" }>): WsConn {
    let finished = false;
    const mine = () => !finished && this.#uses.get(stream) === use;
    return {
      tellsRoom: true,
      send: (binary, data) => {
        if (!mine() || use.ended) return;
        // In pieces that fit a frame, each with its flag byte; a message of nothing is one piece.
        const step = MAX_PAYLOAD - 1;
        for (let at = 0; at === 0 || at < data.length; at += step) {
          const part = data.subarray(at, at + step);
          const flags = (binary ? WS_BINARY : 0) | (at + step < data.length ? WS_MORE : 0);
          const piece = cat(Uint8Array.of(flags), part);
          use.queue.push(piece);
          use.queued += piece.length;
        }
        this.#flushWs(stream, use);
      },
      buffered: () => (mine() ? use.queued + (WINDOW - use.credit) : 0),
      grant: (n) => { if (mine()) this.#grantWs(stream, use, n); },
      close: (code, reason) => { if (mine() && !use.ended) this.#send(OP.WS_CLOSE, stream, cat(u16(code), utf8.encode(reason))); },
      abort: () => {
        if (finished) return;
        finished = true;
        if (this.#uses.get(stream) !== use) return;
        this.#uses.set(stream, { kind: "closing" });
        this.#send(OP.CLOSE, stream);
      },
    };
  }

  /** Whether this relay opens WebSockets for programs (its WELCOME says "websocket"). */
  get websockets(): boolean { return this.features.includes("websocket"); }

  /** Has the relay open a WebSocket: `headers` as given (an Origin only if among them). */
  async openWebSocket(url: string, protocols: string[], headers: [string, string][], events: WsEvents): Promise<Result<WsConn, NetError>> {
    const up = await this.connect();
    if (!up.ok) return up;
    if (!this.websockets) return err("not-supported");
    return new Promise((resolve) => {
      const n = this.#number({ kind: "ws", events, opening: resolve, credit: WINDOW, window: WINDOW, owed: 0, queue: [], queued: 0, ended: false });
      if (n === null) { resolve(err("too-many")); return; }
      this.#send(OP.OPEN_WS, n, utf8.encode(JSON.stringify({ url, protocols, headers })));
    });
  }

  async openStream(remote: Endpoint, events: StreamEvents): Promise<Result<{ conn: StreamConn; local: Endpoint }, NetError>> {
    const up = await this.connect();
    if (!up.ok) return up;
    return new Promise((resolve) => {
      const n = this.#number({ kind: "tcp", events, opening: resolve, credit: WINDOW, window: WINDOW, owed: 0 });
      if (n === null) { resolve(err("too-many")); return; }
      this.#send(OP.OPEN_TCP, n, cat(u16(remote.port), encodeAddress(remote.ip)));
    });
  }

  async openDatagram(ipv6: boolean, localPort: number, events: DatagramEvents): Promise<Result<{ conn: DatagramConn; local: Endpoint }, NetError>> {
    const up = await this.connect();
    if (!up.ok) return up;
    if (!this.features.includes("udp")) return err("not-supported");
    return new Promise((resolve) => {
      const n = this.#number({ kind: "udp", events, opening: resolve, ipv6 });
      if (n === null) { resolve(err("too-many")); return; }
      this.#send(OP.OPEN_UDP, n, cat(u16(localPort), Uint8Array.of(ipv6 ? 6 : 4)));
    });
  }

  /** Runs a request when fewer than MAX_REQUESTS are in flight. */
  async #request<T>(run: (done: Pending<T>) => void): Promise<Result<T, NetError>> {
    if (this.#requests >= MAX_REQUESTS) await new Promise<void>((go) => this.#queue.push(go));
    this.#requests++;
    try {
      return await new Promise<Result<T, NetError>>((done) => run(done));
    } finally {
      this.#requests--;
      this.#queue.shift()?.();
    }
  }

  async resolve(name: string, family: 0 | 4 | 6): Promise<Result<Uint8Array[], NetError>> {
    const up = await this.connect();
    if (!up.ok) return up;
    return this.#request((resolve) => {
      const n = this.#number({ kind: "resolve", done: resolve });
      if (n === null) { resolve(err("too-many")); return; }
      this.#send(OP.RESOLVE, n, cat(Uint8Array.of(family), utf8.encode(name)));
    });
  }

  async echo(host: string, ip: Uint8Array | null, sequence: number, size: number, timeoutMs: number): Promise<Result<NetEchoReply, NetError>> {
    const up = await this.connect();
    if (!up.ok) return up;
    if (!this.icmp) return err("not-supported");
    const wait = Math.min(Math.max(timeoutMs, 1), 0xffff);
    return this.#request((resolve) => {
      // If the relay never answers, give up a little after it should have.
      const timer = setTimeout(() => { if (this.#uses.get(n!)?.kind === "echo") this.#uses.delete(n!); resolve(err("timed-out")); }, wait + 2000);
      const n = this.#number({ kind: "echo", done: resolve, timer });
      if (n === null) { clearTimeout(timer); resolve(err("too-many")); return; }
      this.#send(OP.ECHO, n, cat(encodeAddress(ip ?? host), u16(wait), u16(sequence), u16(Math.min(size, 0xffff))));
    });
  }

}
