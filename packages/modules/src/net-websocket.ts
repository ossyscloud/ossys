// Programs' WebSockets (net 0.5.0): the handle a program holds (`WebSocket`), and the browser's own
// WebSocket as one of the two ways of carrying one (the other is the relay's, net-relay.ts). Which carries it is
// decided in net.ts, at the opening.
//
// What is held is bounded both ways. Going out, a send waits while more than SEND_LIMIT bytes are on their way (in
// the browser, its `bufferedAmount`; through the relay, what waits for its credit and what is in flight). Coming in,
// the relay sends no more than the credit the program's reading gives back (so a slow reader slows the server down);
// the browser's WebSocket cannot be held back, so a reader that falls INBOX_LIMIT behind loses the connection (1008).
import { err, ok, NetReadiness, type Caller, type NetError, type NetTransport, type NetWebsocketImpl, type NetWebsocketInfo, type NetWebsocketMessage, type NetWebsocketState, type Result } from "@ossys/abi";
import type { WebSocketLike } from "@ossys/kernel";

/** The most a send's piece may be (one call's worth), and a whole message, either way. */
export const PIECE_LIMIT = 1024 * 1024;
export const MESSAGE_LIMIT = 16 * 1024 * 1024;
/** Bytes on their way out before a send waits. */
export const SEND_LIMIT = 1024 * 1024;
/** Bytes come in and not yet read before the browser's WebSocket is closed (the relay's are held back by its credit). */
export const INBOX_LIMIT = 4 * 1024 * 1024;
/** The most one receive hands back. */
const RECEIVE_LIMIT = 256 * 1024;
/** WebSockets open at once, for every program together. */
export const WEBSOCKET_LIMIT = 256;
/** How often a sender waiting for the browser to send what it holds looks again (the browser says nothing when it has). */
const DRAIN_LOOK_MS = 20;

const utf8 = new TextEncoder();
const strict = new TextDecoder("utf-8", { fatal: true });

/** What a transport tells a WebSocket. */
export interface WsEvents {
  opened(protocol: string, extensions: string): void;
  /** A message, or a piece of one (`more`: the rest of it follows). */
  message(binary: boolean, data: Uint8Array, more: boolean): void;
  /** More may be sent now. */
  room(): void;
  /** It has closed (or never opened: `failed` says why). */
  closed(code: number, reason: string, clean: boolean, failed?: NetError): void;
}

/** A transport's end of a WebSocket. */
export interface WsConn {
  /** Sends a whole message. */
  send(binary: boolean, data: Uint8Array): void;
  /** Bytes sent and not yet on their way. */
  buffered(): number;
  /** Whether `room` is told when buffered() falls (else the WebSocket looks now and then). */
  readonly tellsRoom: boolean;
  /** The program has read this many bytes: more may come. */
  grant(n: number): void;
  /** The closing handshake. */
  close(code: number, reason: string): void;
  /** Finished with, whatever the state: nothing more is told. */
  abort(): void;
}

/** The browser's WebSocket (or a test's stand-in for it) as a transport's end. */
export function browserWebSocket(ws: WebSocketLike, events: WsEvents): WsConn {
  let opened = false, done = false;
  ws.binaryType = "arraybuffer";
  ws.onopen = () => { opened = true; events.opened(ws.protocol ?? "", ws.extensions ?? ""); };
  ws.onmessage = (e) => {
    if (done) return;
    if (typeof e.data === "string") events.message(false, utf8.encode(e.data), false);
    else if (e.data instanceof ArrayBuffer) events.message(true, new Uint8Array(e.data), false);
    else if (ArrayBuffer.isView(e.data)) events.message(true, new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength).slice(), false);
  };
  ws.onerror = () => { /* onclose follows */ };
  ws.onclose = (e) => {
    if (done) return;
    done = true;
    // (A browser says nothing of why a WebSocket failed to open: no server, TLS, a refusal, a subprotocol not offered.)
    if (!opened) events.closed(1006, "", false, "connection-refused");
    else events.closed(e.code ?? 1005, e.reason ?? "", e.wasClean ?? (e.code !== undefined && e.code !== 1006));
  };
  return {
    tellsRoom: false,
    send: (binary, data) => { if (ws.readyState === 1) ws.send(binary ? data.slice() : strict.decode(data)); },
    buffered: () => ws.bufferedAmount ?? 0,
    grant: () => {},
    // (A page may close with 1000 or 3000 to 4999 only: any other code of ours goes as none.)
    close: (code, reason) => { try { if (code === 1000 || (code >= 3000 && code <= 4999)) ws.close(code, reason); else ws.close(); } catch { ws.close(); } },
    abort: () => { done = true; if (ws.readyState < 2) ws.close(1000); },
  };
}

let open = 0;

/** A program's WebSocket. */
export class WebSocket implements NetWebsocketImpl {
  readonly url: string;
  readonly carriedBy: NetTransport;
  #state: NetWebsocketState = "connecting";
  #protocol = "";
  #extensions = "";
  #closeCode = 0;
  #closeReason = "";
  #clean = false;
  /** Why it failed to open, if it did. */
  failed: NetError | null = null;
  #conn: WsConn | null = null;
  readonly #inbox: { binary: boolean; data: Uint8Array; more: boolean }[] = [];
  #inSize = 0;
  /** A message being sent in pieces. */
  #outgoing: { binary: boolean; pieces: Uint8Array[]; size: number } | null = null;
  readonly #waiters = new Set<() => void>();
  #drain: ReturnType<typeof setInterval> | undefined;
  #counted = false;
  readonly #log: (message: string) => void;

  constructor(url: string, carriedBy: NetTransport, log: (message: string) => void) {
    this.url = url;
    this.carriedBy = carriedBy;
    this.#log = log;
  }

  /** Room for one more, counted until it closes; false if there are too many. */
  static take(): boolean {
    if (open >= WEBSOCKET_LIMIT) return false;
    open++;
    return true;
  }
  /** Counts this one (it was taken). */
  counted(): void { this.#counted = true; }

  get state(): NetWebsocketState { return this.#state; }

  /** What its transport tells it. */
  readonly events: WsEvents = {
    opened: (protocol, extensions) => {
      if (this.#state !== "connecting") return;
      this.#state = "open";
      this.#protocol = protocol;
      this.#extensions = extensions;
      this.#wake();
    },
    message: (binary, data, more) => {
      if (this.#state === "closed") return;
      if (data.length > MESSAGE_LIMIT) {
        // (The relay closes on a message this large before it is sent on; the browser's comes whole.)
        this.#conn?.close(1009, "message too big");
        this.#ended(1009, "message too big", false);
        this.#conn?.abort();
        return;
      }
      this.#inbox.push({ binary, data, more });
      this.#inSize += data.length;
      if (this.carriedBy === "browser" && this.#inSize > INBOX_LIMIT && this.#inbox.length > 1) {
        // The browser cannot be asked to read more slowly: the program has fallen too far behind.
        this.#log(`a WebSocket to ${this.url} was closed: its program left more than ${INBOX_LIMIT >> 20} MiB unread`);
        this.#conn?.close(1008, "the receiver fell too far behind");
        this.#ended(1008, "the receiver fell too far behind", false);
        this.#conn?.abort();
        return;
      }
      this.#wake();
    },
    room: () => this.#wake(),
    closed: (code, reason, clean, failed) => {
      if (failed && this.#state === "connecting") this.failed = failed;
      this.#ended(code, reason, clean);
    },
  };

  /** Given its transport's end (null: it could not be opened, and `failed` says why). */
  attach(conn: WsConn): void { this.#conn = conn; if (this.#state === "closed") conn.abort(); }

  /** Told once, when it has closed. */
  onEnd: () => void = () => {};
  /** Ended from here (a tunnel now carries its address, and it is outside): as a connection lost. */
  cut(): void {
    this.events.closed(1006, "", false, "network-unreachable");
    this.#conn?.abort();
  }

  #ended(code: number, reason: string, clean: boolean): void {
    if (this.#state === "closed") return;
    this.#state = "closed";
    this.#closeCode = code;
    this.#closeReason = reason;
    this.#clean = clean;
    this.#outgoing = null;
    this.#stopDrain();
    if (this.#counted) { this.#counted = false; open--; }
    this.onEnd();
    this.#wake();
  }

  #wake(): void { for (const w of [...this.#waiters]) w(); }

  /** Waits for a change, `timeoutMs` (negative: no limit) or a signal. */
  wait(caller: Caller, timeoutMs: number): Promise<"woken" | "timeout" | "intr"> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (how: "woken" | "timeout" | "intr") => {
        this.#waiters.delete(woken);
        forget();
        if (timer !== undefined) clearTimeout(timer);
        if (this.#waiters.size === 0) this.#stopDrain();
        resolve(how);
      };
      const woken = () => done("woken");
      const forget = caller.onInterrupt(() => done("intr"));
      if (timeoutMs >= 0) timer = setTimeout(() => done("timeout"), timeoutMs);
      this.#waiters.add(woken);
      // A transport that does not say when it has sent what it held is looked at now and then while someone waits for room.
      if (this.#conn && !this.#conn.tellsRoom && this.#state === "open" && this.#buffered() >= SEND_LIMIT && this.#drain === undefined) {
        this.#drain = setInterval(() => { if (this.#buffered() < SEND_LIMIT) this.#wake(); }, DRAIN_LOOK_MS);
      }
    });
  }

  #stopDrain(): void {
    if (this.#drain !== undefined) clearInterval(this.#drain);
    this.#drain = undefined;
  }

  #buffered(): number { return this.#conn && this.#state !== "closed" ? this.#conn.buffered() : 0; }

  async send(data: Uint8Array, binary: boolean, more: boolean, timeoutMs: number, caller: Caller): Promise<Result<void, NetError>> {
    if (data.length > PIECE_LIMIT) return err("message-size");
    const deadline = timeoutMs < 0 ? Infinity : Date.now() + timeoutMs;
    for (;;) {
      if (this.#state === "closing" || this.#state === "closed") return err("pipe");
      if (this.#state === "open") {
        // A piece of a message already begun is always taken (its message is held here until its last piece); a new message waits for room.
        if (this.#outgoing || this.#buffered() < SEND_LIMIT) break;
      }
      const left = deadline - Date.now();
      if (left <= 0) return err("again");
      const how = await this.wait(caller, deadline === Infinity ? -1 : left);
      if (how === "intr") return err("intr");
    }
    const out = this.#outgoing ?? { binary, pieces: [], size: 0 };
    if (out.size + data.length > MESSAGE_LIMIT) { this.#outgoing = null; return err("message-size"); }
    out.pieces.push(data.slice());
    out.size += data.length;
    if (more) { this.#outgoing = out; return ok(undefined); }
    this.#outgoing = null;
    const whole = out.pieces.length === 1 ? out.pieces[0]! : join(out.pieces, out.size);
    if (!out.binary) {
      try { strict.decode(whole); } catch { return err("invalid"); }
    }
    this.#conn!.send(out.binary, whole);
    return ok(undefined);
  }

  async receive(len: number, timeoutMs: number, caller: Caller): Promise<Result<NetWebsocketMessage | undefined, NetError>> {
    const most = Math.max(1, Math.min(len, RECEIVE_LIMIT));
    const deadline = timeoutMs < 0 ? Infinity : Date.now() + timeoutMs;
    for (;;) {
      const first = this.#inbox[0];
      if (first) {
        if (first.data.length <= most) {
          this.#inbox.shift();
          this.#inSize -= first.data.length;
          this.#conn?.grant(first.data.length);
          return ok({ binary: first.binary, data: first.data, more: first.more });
        }
        const piece = first.data.slice(0, most);
        first.data = first.data.subarray(most);
        this.#inSize -= piece.length;
        this.#conn?.grant(piece.length);
        return ok({ binary: first.binary, data: piece, more: true });
      }
      if (this.#state === "closed") return ok(undefined);
      const left = deadline - Date.now();
      if (left <= 0) return err("again");
      const how = await this.wait(caller, deadline === Infinity ? -1 : left);
      if (how === "intr") return err("intr");
    }
  }

  startClose(code: number, reason: string): Result<void, NetError> {
    if (code !== 1000 && (code < 3000 || code > 4999)) return err("invalid");
    if (utf8.encode(reason).length > 123) return err("invalid");
    if (this.#state === "closing" || this.#state === "closed") return ok(undefined);
    this.#state = "closing";
    this.#outgoing = null;
    this.#conn?.close(code, reason);
    this.#wake();
    return ok(undefined);
  }

  #readiness(): number {
    const R = NetReadiness;
    let r = 0;
    if (this.#inbox.length || this.#state === "closed") r |= R.readable;
    if (this.#state === "closing" || this.#state === "closed" || (this.#state === "open" && (this.#outgoing || this.#buffered() < SEND_LIMIT))) r |= R.writable;
    if (this.#state === "closed") r |= R.hangUp;
    return r;
  }

  async poll(want: number, timeoutMs: number, caller: Caller): Promise<Result<number, NetError>> {
    const deadline = timeoutMs < 0 ? Infinity : Date.now() + timeoutMs;
    for (;;) {
      const now = this.#readiness();
      if (now & (want | NetReadiness.hangUp) || timeoutMs === 0) return ok(now);
      const left = deadline - Date.now();
      if (left <= 0) return ok(now);
      const how = await this.wait(caller, deadline === Infinity ? -1 : left);
      if (how === "intr") return err("intr");
    }
  }

  info(): NetWebsocketInfo {
    return {
      state: this.#state, url: this.url, protocol: this.#protocol, extensions: this.#extensions,
      closeCode: this.#closeCode, closeReason: this.#closeReason, clean: this.#clean,
      buffered: Math.min(this.#buffered() + (this.#outgoing?.size ?? 0), 0xffffffff), carriedBy: this.carriedBy,
    };
  }

  drop(): void {
    if (this.#state === "open") this.#conn?.close(1000, "");
    if (this.#state === "connecting") this.#conn?.abort();
    // (What is still on its way goes; nothing more is told here.)
    const conn = this.#conn;
    this.#ended(this.#state === "closed" ? this.#closeCode : 1000, this.#closeReason, this.#clean);
    if (conn && this.#state === "closed") setTimeout(() => conn.abort(), 5000);
  }
}

function join(pieces: Uint8Array[], size: number): Uint8Array {
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of pieces) { out.set(p, at); at += p.length; }
  return out;
}

/** The checks a WebSocket's address, subprotocols and headers must pass, whatever carries it: null, or why not ("invalid"). */
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
/** Headers the opening handshake sets itself. */
const HANDSHAKE = new Set(["host", "connection", "upgrade", "sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions", "sec-websocket-protocol", "sec-websocket-accept", "content-length", "transfer-encoding"]);
export function checkWebSocket(url: string, protocols: string[], headers: { name: string; value: string }[]): URL | null {
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== "ws:" && u.protocol !== "wss:") return null;
  if (u.hash) return null;
  if (protocols.some((p) => !TOKEN.test(p)) || new Set(protocols).size !== protocols.length) return null;
  if (headers.some((h) => !TOKEN.test(h.name) || HANDSHAKE.has(h.name.toLowerCase()) || /[\r\n\0]/.test(h.value))) return null;
  return u;
}
