// node:http: HTTP/1.1 of our own over net.Socket. The client (request, get, ClientRequest, Agent
// with keep-alive, chunked bodies, 1xx and upgrades) reaches any server a TCP socket reaches: through the relay
// helper, or, port 80 alone, through the browser's fetch when there is no helper (the Net module's Fetch service
// replays what is written there). The server (createServer) is real but can only listen on a Unix socket's path:
// nothing outside connects in.
import { argType, nodeError } from "../errors.ts";
import { loop } from "../loop.ts";
import { Buffer } from "./buffer.ts";
import { EventEmitter } from "./events.ts";
import { connect as netConnect, Server as NetServer, Socket } from "./net.ts";
import { Readable, Stream } from "./stream.ts";

type Cb = (err?: Error | null) => void;
/** Bytes as Latin-1 text, one character a byte (TextDecoder's "latin1" is windows-1252). */
function latin1(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
  return s;
}
const MAX_HEADER = 16 * 1024;

export const METHODS = ["ACL", "BIND", "CHECKOUT", "CONNECT", "COPY", "DELETE", "GET", "HEAD", "LINK", "LOCK", "M-SEARCH", "MERGE", "MKACTIVITY", "MKCALENDAR", "MKCOL", "MOVE", "NOTIFY", "OPTIONS", "PATCH", "POST", "PROPFIND", "PROPPATCH", "PURGE", "PUT", "QUERY", "REBIND", "REPORT", "SEARCH", "SOURCE", "SUBSCRIBE", "TRACE", "UNBIND", "UNLINK", "UNLOCK", "UNSUBSCRIBE"];
export const STATUS_CODES: Record<number, string> = {
  100: "Continue", 101: "Switching Protocols", 102: "Processing", 103: "Early Hints", 200: "OK", 201: "Created", 202: "Accepted", 203: "Non-Authoritative Information",
  204: "No Content", 205: "Reset Content", 206: "Partial Content", 207: "Multi-Status", 208: "Already Reported", 226: "IM Used", 300: "Multiple Choices",
  301: "Moved Permanently", 302: "Found", 303: "See Other", 304: "Not Modified", 305: "Use Proxy", 307: "Temporary Redirect", 308: "Permanent Redirect",
  400: "Bad Request", 401: "Unauthorized", 402: "Payment Required", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 406: "Not Acceptable",
  407: "Proxy Authentication Required", 408: "Request Timeout", 409: "Conflict", 410: "Gone", 411: "Length Required", 412: "Precondition Failed",
  413: "Payload Too Large", 414: "URI Too Long", 415: "Unsupported Media Type", 416: "Range Not Satisfiable", 417: "Expectation Failed", 418: "I'm a Teapot",
  421: "Misdirected Request", 422: "Unprocessable Entity", 423: "Locked", 424: "Failed Dependency", 425: "Too Early", 426: "Upgrade Required",
  428: "Precondition Required", 429: "Too Many Requests", 431: "Request Header Fields Too Large", 451: "Unavailable For Legal Reasons",
  500: "Internal Server Error", 501: "Not Implemented", 502: "Bad Gateway", 503: "Service Unavailable", 504: "Gateway Timeout",
  505: "HTTP Version Not Supported", 506: "Variant Also Negotiates", 507: "Insufficient Storage", 508: "Loop Detected", 509: "Bandwidth Limit Exceeded",
  510: "Not Extended", 511: "Network Authentication Required",
};
/** Methods whose requests have no body unless one is written (no chunked encoding by default), as Node's. */
const NO_BODY_METHODS = new Set(["GET", "HEAD", "DELETE", "OPTIONS", "TRACE", "CONNECT"]);

const TOKEN = /^[\^_`a-zA-Z\-0-9!#$%&'*+.|~]+$/;
// A header's value may not hold control characters but tab.
const BAD_VALUE = /[^\t\x20-\x7e\x80-\xff]/;
export function validateHeaderName(name: unknown, label = "Header name"): void {
  if (typeof name !== "string" || !name || !TOKEN.test(name)) throw nodeError("ERR_INVALID_HTTP_TOKEN", `${label} must be a valid HTTP token ["${String(name)}"]`, TypeError);
}
export function validateHeaderValue(name: string, value: unknown): void {
  if (value === undefined) throw nodeError("ERR_HTTP_INVALID_HEADER_VALUE", `Invalid value "${String(value)}" for header "${name}"`, TypeError);
  if (BAD_VALUE.test(String(value))) throw nodeError("ERR_INVALID_CHAR", `Invalid character in header content ["${name}"]`, TypeError);
}

// ---- headers as Node gives them ----

/** Headers of which a second copy is dropped (Node's list); set-cookie is kept as a list; cookie joined by "; ". */
const SINGLE = new Set(["age", "authorization", "content-length", "content-type", "etag", "expires", "from", "host", "if-modified-since", "if-unmodified-since", "last-modified", "location", "max-forwards", "proxy-authorization", "referer", "retry-after", "server", "user-agent"]);
export function headersFrom(raw: string[]): { headers: Record<string, string | string[]>; distinct: Record<string, string[]> } {
  const headers: Record<string, string | string[]> = Object.create(null) as Record<string, string | string[]>;
  const distinct: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
  for (let i = 0; i < raw.length; i += 2) {
    const k = raw[i]!.toLowerCase(), v = raw[i + 1]!;
    (distinct[k] ??= []).push(v);
    const had = headers[k];
    if (had === undefined) headers[k] = k === "set-cookie" ? [v] : v;
    else if (k === "set-cookie") (had as string[]).push(v);
    else if (SINGLE.has(k)) continue;
    else headers[k] = `${had as string}${k === "cookie" ? "; " : ", "}${v}`;
  }
  return { headers, distinct };
}

// ---- the parser ----

interface Head { major: number; minor: number; method?: string; url?: string; status?: number; statusText?: string; raw: string[] }
/** What a message's head means for its body: decided by its headers, none, or the connection given over (an upgrade). */
type BodyRule = "auto" | "none" | "upgrade";
interface ParserEvents {
  head(h: Head): BodyRule;
  body(chunk: Uint8Array): void;
  done(rawTrailers: string[]): void;
  upgrade(rest: Uint8Array): void;
}
function parseError(code: string, message: string): Error { return Object.assign(new Error(`Parse Error: ${message}`), { code, reason: message }); }

/** HTTP/1.1 messages one after another on a connection: a request's or a response's, as `kind` says. */
class Parser {
  readonly kind: "request" | "response";
  readonly on: ParserEvents;
  #headText = "";
  #state: "head" | "length" | "size" | "data" | "data-end" | "trailers" | "close" | "upgraded" | "dead" = "head";
  #left = 0;
  #line = "";
  #trailers: string[] = [];
  constructor(kind: "request" | "response", on: ParserEvents) { this.kind = kind; this.on = on; }
  get idle(): boolean { return this.#state === "head" && this.#headText === ""; }

  /** Takes what came: throws a parse error. */
  feed(data: Uint8Array): void {
    let at = 0;
    while (at < data.length) {
      switch (this.#state) {
        case "head": at = this.#takeHead(data, at); break;
        case "length": {
          const n = Math.min(this.#left, data.length - at);
          this.on.body(data.subarray(at, at + n));
          at += n;
          this.#left -= n;
          if (this.#left === 0) this.#finish([]);
          break;
        }
        case "size": case "data-end": case "trailers": {
          const nl = data.indexOf(10, at);
          const end = nl < 0 ? data.length : nl + 1;
          this.#line += latin1(data.subarray(at, end));
          at = end;
          if (this.#line.length > MAX_HEADER) throw parseError("HPE_HEADER_OVERFLOW", "Header overflow");
          if (nl < 0) break;
          const line = this.#line.replace(/\r?\n$/, "");
          this.#line = "";
          if (this.#state === "size") {
            const size = Number.parseInt(line.split(";")[0]!.trim(), 16);
            if (!Number.isFinite(size) || !/^[0-9a-fA-F]+$/.test(line.split(";")[0]!.trim())) throw parseError("HPE_INVALID_CHUNK_SIZE", "Invalid character in chunk size");
            if (size === 0) { this.#state = "trailers"; this.#trailers = []; } else { this.#left = size; this.#state = "data"; }
          } else if (this.#state === "data-end") {
            if (line !== "") throw parseError("HPE_STRICT", "Expected CRLF after chunk");
            this.#state = "size";
          } else if (line === "") this.#finish(this.#trailers);
          else { const c = line.indexOf(":"); if (c > 0) this.#trailers.push(line.slice(0, c).trim(), line.slice(c + 1).trim()); }
          break;
        }
        case "data": {
          const n = Math.min(this.#left, data.length - at);
          this.on.body(data.subarray(at, at + n));
          at += n;
          this.#left -= n;
          if (this.#left === 0) this.#state = "data-end";
          break;
        }
        case "close": this.on.body(data.subarray(at)); at = data.length; break;
        case "upgraded": this.on.upgrade(data.subarray(at)); at = data.length; break;
        case "dead": return;
      }
    }
  }
  /** The connection's end: finishes a body read to the end, or is an error in the middle of a message. */
  end(): Error | null {
    if (this.#state === "close") { this.#finish([]); return null; }
    if (this.#state === "head" && this.#headText === "") return null;
    if (this.#state === "upgraded" || this.#state === "dead") return null;
    this.#state = "dead";
    return parseError("HPE_INVALID_EOF_STATE", "Invalid EOF state");
  }
  stop(): void { this.#state = "dead"; }

  #takeHead(data: Uint8Array, at: number): number {
    // (Blank lines before a message are allowed.)
    if (this.#headText === "") while (at < data.length && (data[at] === 13 || data[at] === 10)) at++;
    if (at >= data.length) return at;
    const prev = this.#headText.length;
    const text = this.#headText + latin1(data.subarray(at, Math.min(data.length, at + MAX_HEADER + 4)));
    const m = /\r?\n\r?\n/.exec(text.slice(Math.max(0, prev - 3)));
    if (!m) {
      if (text.length > MAX_HEADER) throw parseError("HPE_HEADER_OVERFLOW", "Header overflow");
      this.#headText = text;
      return data.length;
    }
    const end = Math.max(0, prev - 3) + m.index + m[0].length;
    if (end > MAX_HEADER) throw parseError("HPE_HEADER_OVERFLOW", "Header overflow");
    this.#headText = "";
    this.#message(text.slice(0, end));
    return at + (end - prev);
  }

  #message(text: string): void {
    const lines = text.replace(/\r?\n\r?\n$/, "").split(/\r?\n/);
    const first = lines.shift() ?? "";
    const h: Head = { major: 1, minor: 1, raw: [] };
    if (this.kind === "request") {
      const m = /^([A-Z-]+) (\S+) HTTP\/(\d)\.(\d)$/.exec(first);
      if (!m) throw parseError("HPE_INVALID_METHOD", "Invalid method encountered");
      h.method = m[1]; h.url = m[2]; h.major = Number(m[3]); h.minor = Number(m[4]);
    } else {
      const m = /^HTTP\/(\d)\.(\d) (\d{3})(?: (.*))?$/.exec(first);
      if (!m) throw parseError("HPE_INVALID_CONSTANT", "Expected HTTP/");
      h.major = Number(m[1]); h.minor = Number(m[2]); h.status = Number(m[3]); h.statusText = m[4] ?? "";
    }
    for (const line of lines) {
      if (/^[ \t]/.test(line) && h.raw.length) { h.raw[h.raw.length - 1] += ` ${line.trim()}`; continue; }
      const c = line.indexOf(":");
      if (c <= 0) throw parseError("HPE_INVALID_HEADER_TOKEN", "Invalid header token");
      h.raw.push(line.slice(0, c).trim(), line.slice(c + 1).trim());
    }
    const rule = this.on.head(h);
    if (rule === "upgrade") { this.#state = "upgraded"; return; }
    if (rule === "none") { this.#finish([]); return; }
    let te = "", cl: string | undefined;
    for (let i = 0; i < h.raw.length; i += 2) {
      const k = h.raw[i]!.toLowerCase();
      if (k === "transfer-encoding") te = `${te},${h.raw[i + 1]!.toLowerCase()}`;
      else if (k === "content-length") {
        if (cl !== undefined && cl !== h.raw[i + 1]) throw parseError("HPE_UNEXPECTED_CONTENT_LENGTH", "Duplicate Content-Length");
        cl = h.raw[i + 1];
      }
    }
    if (/(^|,)\s*chunked\s*$/.test(te)) { this.#state = "size"; return; }
    if (cl !== undefined) {
      if (!/^\d+$/.test(cl)) throw parseError("HPE_INVALID_CONTENT_LENGTH", "Invalid character in Content-Length");
      this.#left = Number(cl);
      if (this.#left === 0) this.#finish([]); else this.#state = "length";
      return;
    }
    if (this.kind === "request") this.#finish([]);
    else this.#state = "close";
  }
  #finish(trailers: string[]): void {
    this.#state = "head";
    this.on.done(trailers);
  }
}

// ---- IncomingMessage ----

export class IncomingMessage extends Readable {
  socket: Socket | null;
  httpVersionMajor = 1;
  httpVersionMinor = 1;
  httpVersion = "1.1";
  complete = false;
  aborted = false;
  headers: Record<string, string | string[]> = {};
  headersDistinct: Record<string, string[]> = {};
  rawHeaders: string[] = [];
  trailers: Record<string, string | string[]> = {};
  trailersDistinct: Record<string, string[]> = {};
  rawTrailers: string[] = [];
  method?: string;
  url = "";
  statusCode?: number;
  statusMessage?: string;
  /** Called when the reader wants more after a push was refused (the owner resumes its source). */
  _wantMore: (() => void) | null = null;
  _dumped = false;
  /** (A response's.) The request it answers. */
  req?: ClientRequest;
  constructor(socket: Socket | null) {
    super({});
    this.socket = socket;
  }
  get connection(): Socket | null { return this.socket; }
  _setHead(h: Head): void {
    this.httpVersionMajor = h.major;
    this.httpVersionMinor = h.minor;
    this.httpVersion = `${h.major}.${h.minor}`;
    this.rawHeaders = h.raw;
    const { headers, distinct } = headersFrom(h.raw);
    this.headers = headers;
    this.headersDistinct = distinct;
    if (h.method) { this.method = h.method; this.url = h.url!; }
    if (h.status) { this.statusCode = h.status; this.statusMessage = h.statusText; }
  }
  _addTrailers(raw: string[]): void {
    this.rawTrailers = raw;
    const { headers, distinct } = headersFrom(raw);
    this.trailers = headers;
    this.trailersDistinct = distinct;
  }
  _read(): void { const w = this._wantMore; this._wantMore = null; w?.(); }
  setTimeout(ms: number, cb?: () => void): this { this.socket?.setTimeout(ms, cb); return this; }
  _dump(): void { if (!this._dumped) { this._dumped = true; this.removeAllListeners("data"); this.resume(); } }
  _destroy(err: Error | null, cb: Cb): void {
    if (!this.readableEnded || !this.complete) {
      this.aborted = true;
      this.emit("aborted");
      if (this.socket && !this.socket.destroyed) this.socket.destroy(err ?? undefined);
    }
    // (An error nobody listens for is not thrown: a client that leaves does not end a server.)
    loop.nextTick(() => cb(err && this.listenerCount("error") > 0 ? err : null), []);
  }
}

// ---- OutgoingMessage ----

/** A message being sent (a request, a response): headers, then its body, framed as its headers say. */
export class OutgoingMessage extends Stream {
  socket: Socket | null = null;
  headersSent = false;
  _header: string | null = null;
  chunkedEncoding = false;
  useChunkedEncodingByDefault = true;
  sendDate = false;
  shouldKeepAlive = true;
  finished = false;
  writableEnded = false;
  writableFinished = false;
  destroyed = false;
  _closed = false;
  strictContentLength = false;
  _hasBody = true;
  _contentLength: number | null = null;
  #headers = new Map<string, [string, string | string[]]>();
  #pending: { bytes: Uint8Array; cb?: Cb }[] = [];
  #pendingBytes = 0;
  #wrote = false;
  #corked = 0;
  readonly writableHighWaterMark = 16 * 1024;
  readonly writableObjectMode = false;

  get connection(): Socket | null { return this.socket; }
  get writable(): boolean { return !this.writableEnded && !this.destroyed; }
  get closed(): boolean { return this._closed; }
  get writableLength(): number { return this.#pendingBytes + (this.socket?.writableLength ?? 0); }
  get writableCorked(): number { return this.#corked; }
  get writableNeedDrain(): boolean { return this.writableLength >= this.writableHighWaterMark; }

  setHeader(name: string, value: string | number | readonly string[]): this {
    if (this._header) throw nodeError("ERR_HTTP_HEADERS_SENT", "Cannot set headers after they are sent to the client");
    validateHeaderName(name);
    validateHeaderValue(name, value);
    this.#headers.set(name.toLowerCase(), [name, Array.isArray(value) ? value.map(String) : String(value)]);
    return this;
  }
  setHeaders(h: Headers | Map<string, string>): this { for (const [k, v] of h) this.setHeader(k, v); return this; }
  appendHeader(name: string, value: string | readonly string[]): this {
    const had = this.#headers.get(name.toLowerCase());
    if (!had) return this.setHeader(name, value);
    const list = [...(Array.isArray(had[1]) ? had[1] : [had[1] as string]), ...(Array.isArray(value) ? value : [value as string])];
    return this.setHeader(had[0], list);
  }
  getHeader(name: string): string | string[] | undefined { return this.#headers.get(String(name).toLowerCase())?.[1]; }
  getHeaders(): Record<string, string | string[]> {
    const out = Object.create(null) as Record<string, string | string[]>;
    for (const [k, [, v]] of this.#headers) out[k] = v;
    return out;
  }
  getHeaderNames(): string[] { return [...this.#headers.keys()]; }
  getRawHeaderNames(): string[] { return [...this.#headers.values()].map(([n]) => n); }
  hasHeader(name: string): boolean { return this.#headers.has(String(name).toLowerCase()); }
  removeHeader(name: string): void {
    if (this._header) throw nodeError("ERR_HTTP_HEADERS_SENT", "Cannot remove headers after they are sent to the client");
    this.#headers.delete(String(name).toLowerCase());
  }
  /** The headers to send, as name/value lines (a list's each its own line). */
  _headerLines(): [string, string][] {
    const out: [string, string][] = [];
    for (const [, [name, v]] of this.#headers) for (const one of Array.isArray(v) ? v : [v as string]) out.push([name, one]);
    return out;
  }
  /** Made by the request or response: the first line and the headers. */
  _implicitHeader(): void { throw new Error("not implemented"); }
  /** Stores the head: `first` and the headers, with what framing the body needs added. */
  _storeHeader(first: string, extra: [string, string][]): void {
    const lines = [...this._headerLines(), ...extra];
    const has = (n: string) => lines.some(([k]) => k.toLowerCase() === n);
    if (this.sendDate && !has("date")) lines.push(["Date", new Date().toUTCString()]);
    if (!has("connection")) lines.push(["Connection", this.shouldKeepAlive ? "keep-alive" : "close"]);
    else if (lines.some(([k, v]) => k.toLowerCase() === "connection" && /close/i.test(v))) this.shouldKeepAlive = false;
    if (has("transfer-encoding")) this.chunkedEncoding = lines.some(([k, v]) => k.toLowerCase() === "transfer-encoding" && /chunked/i.test(v));
    else if (!has("content-length") && this._hasBody) {
      if (this._contentLength !== null && (this._contentLength > 0 || this.useChunkedEncodingByDefault)) lines.push(["Content-Length", String(this._contentLength)]);
      else if (this._contentLength === null && this.useChunkedEncodingByDefault) {
        if (this._chunkedAllowed()) { this.chunkedEncoding = true; lines.push(["Transfer-Encoding", "chunked"]); } else this.shouldKeepAlive = false;
      }
    }
    this._header = `${first}\r\n${lines.map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n`;
  }
  /** Whether chunked encoding may be used (not for an HTTP/1.0 peer). */
  _chunkedAllowed(): boolean { return true; }

  write(chunk: unknown, encoding?: string | Cb, cb?: Cb): boolean {
    if (typeof encoding === "function") { cb = encoding; encoding = undefined; }
    if (this.writableEnded) {
      const e = nodeError("ERR_STREAM_WRITE_AFTER_END", "write after end");
      loop.nextTick(() => { cb?.(e); this.emit("error", e); }, []);
      return false;
    }
    // (The connection has gone: what is written is dropped, not kept.)
    if (this.destroyed) { const e = nodeError("ERR_STREAM_DESTROYED", "Cannot call write after a stream was destroyed"); if (cb) loop.nextTick(cb as never, [e]); return false; }
    if (chunk === null) throw nodeError("ERR_STREAM_NULL_VALUES", "May not write null values to stream", TypeError);
    if (typeof chunk !== "string" && !(chunk instanceof Uint8Array)) throw argType("chunk", "of type string or an instance of Buffer or Uint8Array", chunk);
    this.#wrote = true;
    if (!this._header) this._implicitHeader();
    return this.#body(chunk, encoding, cb);
  }
  #body(chunk: string | Uint8Array, encoding: string | undefined, cb?: Cb): boolean {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, encoding as never) : chunk;
    if (!this._hasBody) { if (cb) loop.nextTick(cb as never, []); return true; }
    if (bytes.length === 0) { if (cb) loop.nextTick(cb as never, []); return true; }
    if (this.chunkedEncoding) return this._send(Buffer.concat([Buffer.from(`${bytes.length.toString(16)}\r\n`), bytes, Buffer.from("\r\n")]), cb);
    return this._send(bytes, cb);
  }
  end(chunk?: unknown, encoding?: string | Cb, cb?: Cb): this {
    if (typeof chunk === "function") { cb = chunk as Cb; chunk = undefined; } else if (typeof encoding === "function") { cb = encoding; encoding = undefined; }
    if (this.writableEnded) { if (cb) loop.nextTick(cb as never, []); return this; }
    if (cb) this.once("finish", () => cb!());
    if (!this._header) {
      const len = chunk === undefined || chunk === null ? 0 : typeof chunk === "string" ? Buffer.byteLength(chunk, encoding as never) : (chunk as Uint8Array).length;
      if (!this.#wrote) this._contentLength = len;
      this._implicitHeader();
    }
    if (chunk !== undefined && chunk !== null) this.#body(chunk as string | Uint8Array, encoding as string | undefined);
    this.writableEnded = true;
    this.finished = true;
    const last = this.chunkedEncoding && this._hasBody ? Buffer.from("0\r\n\r\n") : new Uint8Array(0);
    this._send(last, () => { this.writableFinished = true; this._finished(); this.emit("finish"); }, true);
    return this;
  }
  /** As it finishes, before 'finish' is emitted. */
  _finished(): void {}
  flushHeaders(): void { if (!this._header) this._implicitHeader(); this._send(new Uint8Array(0)); }
  cork(): void { this.#corked++; this.socket?.cork(); }
  uncork(): void { if (this.#corked) { this.#corked--; this.socket?.uncork(); } }
  setTimeout(ms: number, cb?: () => void): this { if (this.socket) this.socket.setTimeout(ms, cb); else this.once("socket", (s: Socket) => s.setTimeout(ms, cb)); return this; }
  addTrailers(h: unknown): void { void h; /* (trailers are not sent) */ }

  /** Sends bytes, the head first: to the socket if it is attached, else kept until it is. */
  _send(bytes: Uint8Array, cb?: Cb, last = false): boolean {
    if (!this.headersSent && this._header) {
      const head = Buffer.from(this._header, "latin1");
      bytes = bytes.length ? Buffer.concat([head, bytes]) : head;
      this.headersSent = true;
    }
    void last;
    if (this.socket?.destroyed) return false;
    if (!this._attached()) {
      this.#pending.push({ bytes, cb });
      this.#pendingBytes += bytes.length;
      return this.#pendingBytes < this.writableHighWaterMark;
    }
    if (bytes.length === 0) { if (cb) loop.nextTick(cb as never, []); return true; }
    return this.socket!.write(bytes, cb);
  }
  /** Whether what is sent goes to the socket now. */
  _attached(): boolean { return this.socket !== null && !this.socket.destroyed; }
  /** Sends what was kept, now that the socket is there. */
  _flushPending(): void {
    const all = this.#pending.splice(0);
    this.#pendingBytes = 0;
    for (const { bytes, cb } of all) {
      if (bytes.length === 0) { if (cb) loop.nextTick(cb as never, []); continue; }
      this.socket!.write(bytes, cb);
    }
    if (all.length) this.socket!.once("drain", () => this.emit("drain"));
  }
  destroy(err?: Error): this {
    if (this.destroyed) return this;
    this.destroyed = true;
    if (this.socket) this.socket.destroy(err);
    else if (err) loop.nextTick(() => this.emit("error", err), []);
    return this;
  }
}

// ---- Agent ----

interface AgentOptions { keepAlive?: boolean; keepAliveMsecs?: number; maxSockets?: number; maxTotalSockets?: number; maxFreeSockets?: number; timeout?: number; scheduling?: "fifo" | "lifo"; [k: string]: unknown }
export interface RequestOptions {
  protocol?: string; host?: string; hostname?: string; port?: number | string; path?: string; method?: string; headers?: Record<string, string | number | string[]> | string[];
  auth?: string; agent?: Agent | boolean; timeout?: number; setHost?: boolean; socketPath?: string; family?: number; localAddress?: string; defaultPort?: number;
  createConnection?: (o: RequestOptions, cb?: (e: Error | null, s: Socket) => void) => Socket; signal?: AbortSignal; lookup?: unknown;
  insecureHTTPParser?: boolean; joinDuplicateHeaders?: boolean; maxHeaderSize?: number; uniqueHeaders?: string[]; servername?: string; [k: string]: unknown;
}

export class Agent extends EventEmitter {
  readonly options: AgentOptions;
  keepAlive: boolean;
  keepAliveMsecs: number;
  maxSockets: number;
  maxFreeSockets: number;
  maxTotalSockets: number;
  totalSocketCount = 0;
  // (Assigned, not class fields: a subclass's accessors for these, as agent-base has, must see the assignment.)
  declare defaultPort: number;
  declare protocol: string;
  readonly sockets: Record<string, Socket[]> = Object.create(null) as Record<string, Socket[]>;
  readonly freeSockets: Record<string, Socket[]> = Object.create(null) as Record<string, Socket[]>;
  readonly requests: Record<string, ClientRequest[]> = Object.create(null) as Record<string, ClientRequest[]>;
  constructor(options: AgentOptions = {}) {
    super();
    this.defaultPort = 80;
    this.protocol = "http:";
    this.options = { path: null, ...options };
    this.keepAlive = options.keepAlive ?? false;
    this.keepAliveMsecs = options.keepAliveMsecs ?? 1000;
    this.maxSockets = options.maxSockets ?? Infinity;
    this.maxFreeSockets = options.maxFreeSockets ?? 256;
    this.maxTotalSockets = options.maxTotalSockets ?? Infinity;
  }
  getName(o: RequestOptions = {}): string {
    if (o.socketPath) return `${o.socketPath}:`;
    return `${o.host ?? "localhost"}:${o.port ?? ""}:${o.localAddress ?? ""}${o.family === 4 || o.family === 6 ? `:${o.family}` : ""}`;
  }
  createConnection(o: RequestOptions, cb?: (e: Error | null, s: Socket) => void): Socket {
    const s = o.socketPath ? netConnect({ path: o.socketPath }) : netConnect({ host: o.host ?? "localhost", port: Number(o.port ?? this.defaultPort), family: o.family, localAddress: o.localAddress });
    void cb;
    return s;
  }
  keepSocketAlive(socket: Socket): boolean { socket.setKeepAlive(true, this.keepAliveMsecs); socket.unref(); if (this.options.timeout) socket.setTimeout(this.options.timeout); return true; }
  reuseSocket(socket: Socket, req: ClientRequest): void { req.reusedSocket = true; socket.ref(); socket.setTimeout(0); }
  addRequest(req: ClientRequest, given: RequestOptions): void {
    // The agent's own options win, as in Node: its `path` is null, so a request's path is never taken for a socket's.
    const o = { ...given, ...this.options } as RequestOptions;
    if (o.socketPath) o.path = o.socketPath;
    const name = this.getName(o);
    const free = this.freeSockets[name];
    while (free?.length) {
      const s = this.options.scheduling === "fifo" ? free.shift()! : free.pop()!;
      if (!free.length) delete this.freeSockets[name];
      if (s.destroyed) continue;
      (this.sockets[name] ??= []).push(s);
      this.reuseSocket(s, req);
      req.onSocket(s);
      return;
    }
    const busy = this.sockets[name]?.length ?? 0;
    if (busy >= this.maxSockets || this.totalSocketCount >= this.maxTotalSockets) { (this.requests[name] ??= []).push(req); return; }
    this.createSocket(req, o, (err, s) => req.onSocket(s!, err ?? undefined));
  }
  /**
   * Makes a socket for `req` by createConnection, which may return it or call back with it (as Node's agent: libraries such
   * as agent-base override this and createConnection), counts it as the agent's, and gives it to `cb`.
   */
  createSocket(req: ClientRequest, o: RequestOptions, cb: (e: Error | null, s?: Socket) => void): void {
    const opts = { ...o, ...this.options } as RequestOptions;
    if (opts.socketPath) opts.path = opts.socketPath;
    const name = this.getName(opts);
    // (As Node's: https's agent keeps TLS sessions by this name.)
    opts._agentKey = name;
    let done = false;
    const made = (err: Error | null, s?: Socket): void => {
      if (done) return;
      done = true;
      if (err || !s) { cb(err ?? new Error("no socket")); return; }
      this.totalSocketCount++;
      (this.sockets[name] ??= []).push(s);
      const gone = () => this.#remove(s, name);
      s.once("close", gone);
      s.on("free", () => this.#free(s, name, o));
      s.on("agentRemove", gone);
      cb(null, s);
    };
    void req;
    let s: Socket | undefined;
    try { s = this.createConnection(opts, made); } catch (e) { made(e as Error); return; }
    if (s) made(null, s);
  }
  #free(s: Socket, name: string, o: RequestOptions): void {
    const list = this.sockets[name];
    if (list) { const i = list.indexOf(s); if (i >= 0) list.splice(i, 1); if (!list.length) delete this.sockets[name]; }
    const waiting = this.requests[name];
    if (waiting?.length) {
      const req = waiting.shift()!;
      if (!waiting.length) delete this.requests[name];
      (this.sockets[name] ??= []).push(s);
      this.reuseSocket(s, req);
      req.onSocket(s);
      return;
    }
    const free = (this.freeSockets[name] ??= []);
    if (this.keepAlive && free.length < this.maxFreeSockets && this.keepSocketAlive(s)) {
      free.push(s);
      s.removeAllListeners("timeout");
      s.once("timeout", () => s.destroy());
      if (!s.listenerCount("error")) s.on("error", () => {});
    } else { if (!free.length) delete this.freeSockets[name]; s.destroy(); }
    void o;
  }
  #remove(s: Socket, name: string): void {
    for (const table of [this.sockets, this.freeSockets]) {
      const list = table[name];
      if (!list) continue;
      const i = list.indexOf(s);
      if (i >= 0) { list.splice(i, 1); if (table === this.sockets) this.totalSocketCount--; else this.totalSocketCount--; }
      if (!list.length) delete table[name];
    }
    // A waiting request takes the room this one leaves.
    const waiting = this.requests[name];
    if (waiting?.length) {
      const req = waiting.shift()!;
      if (!waiting.length) delete this.requests[name];
      this.createSocket(req, req._options, (err, s) => req.onSocket(s!, err ?? undefined));
    }
  }
  destroy(): void {
    for (const table of [this.sockets, this.freeSockets]) for (const list of Object.values(table)) for (const s of [...list]) s.destroy();
  }
}
export const globalAgent = new Agent({ keepAlive: true, scheduling: "lifo", timeout: 5000 });

// ---- ClientRequest ----

function abortError(): Error { return Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR" }); }
function hangUp(): Error { return Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }); }

/** A request's options, from a URL, a string, and options, as http.request takes them. */
export function requestOptions(input: unknown, options: unknown, defaults: { protocol: string; port: number }): RequestOptions {
  let o: RequestOptions = {};
  if (typeof input === "string" || input instanceof URL) {
    const u = typeof input === "string" ? new URL(input) : input;
    o = {
      protocol: u.protocol, hostname: u.hostname.startsWith("[") ? u.hostname.slice(1, -1) : u.hostname, path: `${u.pathname}${u.search}`,
      ...(u.port ? { port: Number(u.port) } : {}), ...(u.username || u.password ? { auth: `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}` } : {}),
    };
    if (options && typeof options === "object") o = { ...o, ...(options as RequestOptions) };
  } else if (input && typeof input === "object") o = { ...(input as RequestOptions) };
  o.protocol ??= defaults.protocol;
  o.host = o.hostname ?? o.host ?? "localhost";
  // (An empty port, as a parsed URL of the default port gives, is the default, as Node has it.)
  if (o.port === undefined || o.port === null || o.port === "") o.port = o.defaultPort ?? defaults.port;
  o.method = (o.method ?? "GET").toUpperCase();
  o.path ??= "/";
  // eslint-disable-next-line no-control-regex -- a path may not hold control characters or spaces
  if (/[\u0000- ]/.test(o.path)) throw nodeError("ERR_UNESCAPED_CHARACTERS", "Request path contains unescaped characters", TypeError);
  return o;
}

export class ClientRequest extends OutgoingMessage {
  readonly method: string;
  path: string;
  host: string;
  protocol: string;
  readonly agent: Agent | undefined;
  aborted = false;
  reusedSocket = false;
  maxHeadersCount: number | null = null;
  res: IncomingMessage | null = null;
  readonly _options: RequestOptions;
  #parser: Parser | null = null;
  #gotResponse = false;
  #closed = false;
  #upgrading = false;

  constructor(input: unknown, options?: unknown, cb?: (res: IncomingMessage) => void) {
    super();
    if (typeof options === "function") { cb = options as typeof cb; options = undefined; }
    const o = requestOptions(input, options, { protocol: "http:", port: 80 });
    if (o.protocol !== "http:") throw nodeError("ERR_INVALID_PROTOCOL", `Protocol "${o.protocol}" not supported. Expected "http:"`, TypeError);
    this._options = o;
    this.method = o.method!;
    this.path = o.path!;
    this.host = o.host!;
    this.protocol = o.protocol;
    this.useChunkedEncodingByDefault = !NO_BODY_METHODS.has(this.method);
    if (this.method === "HEAD") this._hasBody = true;
    const agent = o.agent === false ? new Agent() : o.agent === true || o.agent === undefined ? (o.createConnection ? undefined : globalAgent) : o.agent;
    this.agent = agent;
    this.shouldKeepAlive = !!agent?.keepAlive;
    if (cb) this.once("response", cb);
    const headers = o.headers;
    if (Array.isArray(headers)) for (let i = 0; i < headers.length; i += 2) this.appendHeader(headers[i]!, headers[i + 1]!);
    else if (headers) for (const [k, v] of Object.entries(headers)) if (v !== undefined) this.setHeader(k, v as string);
    if (o.setHost !== false && !this.hasHeader("host") && !o.socketPath) {
      const port = Number(o.port);
      const h = o.host!.includes(":") ? `[${o.host}]` : o.host!;
      this.setHeader("Host", port === (o.defaultPort ?? agent?.defaultPort ?? 80) ? h : `${h}:${port}`);
    }
    if (o.auth && !this.hasHeader("authorization")) this.setHeader("Authorization", `Basic ${Buffer.from(o.auth).toString("base64")}`);
    if (o.timeout !== undefined) this.setTimeout(o.timeout);
    if (o.signal) {
      const s = o.signal;
      if (s.aborted) loop.nextTick(() => this.destroy(abortError()), []);
      else s.addEventListener("abort", () => this.destroy(abortError()), { once: true });
    }
    // At once, as Node does: an agent may still set headers here (npm's sets Connection), before anything is written.
    if (this.destroyed) return;
    if (agent) agent.addRequest(this, o);
    else if (o.createConnection) this.onSocket(o.createConnection(o));
    else this.onSocket(new Agent().createConnection(o));
  }
  get _ended(): boolean { return this.writableEnded; }
  _implicitHeader(): void {
    this._storeHeader(`${this.method} ${this.path} HTTP/1.1`, []);
  }
  /** Given its socket (by the agent): sends what was written, and reads the response. */
  onSocket(socket: Socket, err?: Error): void {
    if (err) { this.destroy(err); return; }
    loop.nextTick(() => {
      if (this.destroyed) { socket.emit("free"); return; }
      this.socket = socket;
      this.emit("socket", socket);
      const res = new IncomingMessage(socket);
      let current: IncomingMessage | null = null;
      this.#parser = new Parser("response", {
        head: (h) => {
          if (h.status! < 200 && h.status !== 101) {
            const info = { statusCode: h.status, statusMessage: h.statusText, httpVersion: `${h.major}.${h.minor}`, httpVersionMajor: h.major, httpVersionMinor: h.minor, headers: headersFrom(h.raw).headers, rawHeaders: h.raw };
            if (h.status === 100) this.emit("continue");
            this.emit("information", info);
            return "none";
          }
          current = res;
          res._setHead(h);
          res.req = this;
          this.res = res;
          if (h.status === 101 || (this.method === "CONNECT" && h.status! >= 200 && h.status! < 300)) { this.#upgrading = true; return "upgrade"; }
          if (this.method === "HEAD" || h.status === 204 || h.status === 304) return "none";
          return "auto";
        },
        body: (chunk) => { if (current && !current.push(Buffer.from(chunk))) { socket.pause(); current._wantMore = () => socket.resume(); } },
        done: (trailers) => {
          const r = current;
          if (!r) return;
          current = null;
          r._addTrailers(trailers);
          r.complete = true;
          this.#gotResponse = true;
          const keep = this.shouldKeepAlive && r.httpVersion === "1.1" && !/close/i.test(String(r.headers.connection ?? ""));
          if (!keep) this.shouldKeepAlive = false;
          r.push(null);
          this.#respond(r);
          r.once("end", () => this.#done());
          if (r.readableFlowing === null && r.listenerCount("data") === 0 && r.listenerCount("readable") === 0) { /* emitted 'response' decides */ }
        },
        upgrade: () => {},
      });
      let responded = false;
      const onData = (d: Uint8Array) => {
        if (this.#upgrading) return;
        try { this.#parser!.feed(d); } catch (e) { socket.destroy(e as Error); return; }
        if (this.#upgrading) {
          socket.removeListener("data", onData);
          socket.removeListener("end", onEnd);
          socket.removeListener("close", onClose);
          // (What came after the head is the upgraded protocol's.)
          const head = Buffer.alloc(0);
          const ev = this.method === "CONNECT" ? "connect" : "upgrade";
          if (this.listenerCount(ev) > 0) this.emit(ev, res, socket, head);
          else socket.destroy();
          this.#closed = true;
          this.emit("close");
          return;
        }
        if (this.res && !responded && this.res.statusCode !== undefined) { responded = true; this.#respond(this.res); }
      };
      const onEnd = () => {
        const err = this.#parser?.end();
        // (Once there is a response, it is the response that failed, not the request.)
        if (err && !this.#gotResponse && !this.res) { this.#fail(hangUp()); return; }
        if (this.res && !this.res.complete) this.res.destroy(Object.assign(new Error("aborted"), { code: "ECONNRESET" }));
      };
      const onClose = () => {
        socket.removeListener("data", onData);
        if (!this.#gotResponse && !this.#upgrading) {
          if (this.res && !this.res.complete) { this.res.aborted = true; this.res.destroy(Object.assign(new Error("aborted"), { code: "ECONNRESET" })); this.#finishClose(); return; }
          this.#fail(hangUp());
          return;
        }
        this.#finishClose();
      };
      const onError = (e: Error) => { if (!this.#gotResponse) this.#fail(e); };
      socket.on("data", onData);
      socket.on("end", onEnd);
      socket.on("close", onClose);
      socket.on("error", onError);
      this.once("_detach", () => { socket.removeListener("data", onData); socket.removeListener("end", onEnd); socket.removeListener("close", onClose); socket.removeListener("error", onError); });
      if (this._options.timeout !== undefined) socket.setTimeout(this._options.timeout, () => this.emit("timeout"));
      this._flushPending();
    }, []);
  }
  #responded = false;
  #respond(r: IncomingMessage): void {
    if (this.#responded) return;
    this.#responded = true;
    const had = this.emit("response", r);
    if (!had) r._dump();
  }
  /** The response read to its end (and the request sent): the socket is let go, or closed. */
  #done(): void {
    const finish = () => {
      const s = this.socket;
      if (!s) return;
      this.emit("_detach");
      if (this.shouldKeepAlive && this.agent && !s.destroyed) { s.emit("free"); this.#finishClose(); }
      else { s.destroy(); this.#finishClose(); }
    };
    if (this.writableFinished) finish(); else this.once("finish", finish);
  }
  #finishClose(): void {
    if (this.#closed) return;
    this.#closed = true;
    loop.nextTick(() => { if (this.res && !this.res.complete) this.res.destroy(); this._closed = true; this.emit("close"); }, []);
  }
  #fail(e: Error): void {
    if (this.#closed) return;
    this.emit("error", e);
    this.#finishClose();
  }
  abort(): void {
    if (this.aborted) return;
    this.aborted = true;
    loop.nextTick(() => this.emit("abort"), []);
    this.destroy();
  }
  destroy(err?: Error): this {
    if (this.destroyed) return this;
    this.destroyed = true;
    if (this.res) this.res._dump();
    if (this.socket) this.socket.destroy(err);
    else if (err) loop.nextTick(() => this.#fail(err), []);
    else loop.nextTick(() => this.#fail(hangUp()), []);
    return this;
  }
  setNoDelay(on?: boolean): void { if (this.socket) this.socket.setNoDelay(on); else this.once("socket", (s: Socket) => s.setNoDelay(on)); }
  setSocketKeepAlive(on?: boolean, delay?: number): void { if (this.socket) this.socket.setKeepAlive(on, delay); else this.once("socket", (s: Socket) => s.setKeepAlive(on, delay)); }
  setTimeout(ms: number, cb?: () => void): this {
    if (cb) this.once("timeout", cb);
    const arm = (s: Socket) => s.setTimeout(ms, () => this.emit("timeout"));
    if (this.socket) arm(this.socket); else this.once("socket", arm);
    return this;
  }
}

// ---- the server ----

export class ServerResponse extends OutgoingMessage {
  statusCode = 200;
  statusMessage: string | undefined = undefined;
  readonly req: IncomingMessage;
  #http10: boolean;
  #onFinish: () => void;
  constructor(req: IncomingMessage, onFinish: () => void = () => {}) {
    super();
    this.req = req;
    this.sendDate = true;
    this.#http10 = req.httpVersion === "1.0";
    this.shouldKeepAlive = !this.#http10 ? !/close/i.test(String(req.headers.connection ?? "")) : /keep-alive/i.test(String(req.headers.connection ?? ""));
    if (req.method === "HEAD") this._hasBody = false;
    this.#onFinish = onFinish;
  }
  _chunkedAllowed(): boolean { return !this.#http10; }
  writeHead(status: number, message?: string | Record<string, unknown> | unknown[], headers?: Record<string, unknown> | unknown[]): this {
    if (this._header) throw nodeError("ERR_HTTP_HEADERS_SENT", "Cannot write headers after they are sent to the client");
    if (typeof message !== "string") { headers = message; message = undefined; }
    if (!Number.isInteger(status) || status < 100 || status > 999) throw nodeError("ERR_HTTP_INVALID_STATUS_CODE", `Invalid status code: ${status}`, RangeError);
    this.statusCode = status;
    if (message) this.statusMessage = message;
    if (Array.isArray(headers)) {
      if (Array.isArray(headers[0])) for (const [k, v] of headers as [string, string][]) this.appendHeader(k, v);
      else for (let i = 0; i < headers.length; i += 2) this.appendHeader(String(headers[i]), String(headers[i + 1]));
    } else if (headers) for (const [k, v] of Object.entries(headers)) if (v !== undefined) this.setHeader(k, v as string);
    this._implicitHeader();
    return this;
  }
  _implicitHeader(): void {
    if (this.statusCode === 204 || this.statusCode === 304 || (this.statusCode >= 100 && this.statusCode < 200)) this._hasBody = false;
    if (this.req.method === "HEAD") this._hasBody = false;
    this._storeHeader(`HTTP/1.1 ${this.statusCode} ${this.statusMessage ?? STATUS_CODES[this.statusCode] ?? "unknown"}`, this.shouldKeepAlive && !this.hasHeader("keep-alive") ? [["Keep-Alive", "timeout=5"]] : []);
  }
  writeContinue(cb?: () => void): void { this.socket?.write("HTTP/1.1 100 Continue\r\n\r\n", cb); }
  writeProcessing(cb?: () => void): void { this.socket?.write("HTTP/1.1 102 Processing\r\n\r\n", cb); }
  writeEarlyHints(hints: Record<string, string | string[]>, cb?: () => void): void {
    const lines = Object.entries(hints).flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).map((x) => `${k}: ${x}\r\n`)).join("");
    this.socket?.write(`HTTP/1.1 103 Early Hints\r\n${lines}\r\n`, cb);
  }
  assignSocket(s: Socket): void { this.socket = s; s.on("close", this._close); this._flushPending(); }
  detachSocket(): void { this.socket?.removeListener("close", this._close); this.socket = null; }
  /** The response is over, sent or not (its connection closed under it): 'close', once. */
  readonly _close = (): void => {
    if (this._closed) return;
    this.destroyed = true;
    this._closed = true;
    this.emit("close");
  };
  _finished(): void { this.#onFinish(); }
}

export interface ServerOptions { IncomingMessage?: typeof IncomingMessage; ServerResponse?: typeof ServerResponse; keepAlive?: boolean; maxHeaderSize?: number; requestTimeout?: number; headersTimeout?: number; keepAliveTimeout?: number; [k: string]: unknown }

export class Server extends NetServer {
  timeout = 0;
  keepAliveTimeout = 5000;
  headersTimeout = 60000;
  requestTimeout = 300000;
  maxHeadersCount: number | null = null;
  maxRequestsPerSocket = 0;
  readonly #idle = new Set<Socket>();
  constructor(options?: ServerOptions | ((req: IncomingMessage, res: ServerResponse) => void), listener?: (req: IncomingMessage, res: ServerResponse) => void) {
    super({});
    if (typeof options === "function") listener = options;
    if (listener) this.on("request", listener);
    this.on("connection", (s: Socket) => this._connection(s));
  }
  /** (https.Server wraps each connection in TLS first.) */
  _connection(s: Socket): void { this.#serve(s); }
  /** (https.Server's: a connection once secure.) */
  _serveSocket(s: Socket): void { this.#serve(s); }
  setTimeout(ms: number, cb?: () => void): this { this.timeout = ms; if (cb) this.on("timeout", cb); return this; }
  closeAllConnections(): void { for (const s of [...this._connections]) s.destroy(); }
  closeIdleConnections(): void { for (const s of [...this.#idle]) s.destroy(); }
  close(cb?: (err?: Error) => void): this { super.close(cb); this.closeIdleConnections(); return this; }

  #serve(socket: Socket): void {
    const queue: ServerResponse[] = [];
    let req: IncomingMessage | null = null;
    let upgraded = false;
    this.#idle.add(socket);
    if (this.timeout) socket.setTimeout(this.timeout, () => { if (!this.emit("timeout", socket)) socket.destroy(); });
    const next = () => {
      const res = queue[0];
      if (res && !res.socket) res.assignSocket(socket);
    };
    const parser = new Parser("request", {
      head: (h) => {
        this.#idle.delete(socket);
        const r = new IncomingMessage(socket);
        r._setHead(h);
        req = r;
        const wantsUpgrade = !!r.headers.upgrade && /upgrade/i.test(String(r.headers.connection ?? ""));
        if (h.method === "CONNECT" || (wantsUpgrade && this.listenerCount("upgrade") > 0)) {
          upgraded = true;
          return "upgrade";
        }
        const res = new ServerResponse(r, () => {
          queue.shift();
          res.detachSocket();
          loop.nextTick(res._close, []);
          if (!r.complete || !r.readableEnded) r._dump();
          if (!res.shouldKeepAlive) { socket.end(); return; }
          if (!queue.length) this.#idle.add(socket);
          next();
        });
        queue.push(res);
        if (queue.length === 1) res.assignSocket(socket);
        if (/100-continue/i.test(String(r.headers.expect ?? ""))) {
          if (this.listenerCount("checkContinue")) { loop.nextTick(() => this.emit("checkContinue", r, res), []); return "auto"; }
          res.writeContinue();
        }
        loop.nextTick(() => this.emit("request", r, res), []);
        return "auto";
      },
      body: (chunk) => { const r = req!; if (!r.push(Buffer.from(chunk))) { socket.pause(); r._wantMore = () => socket.resume(); } },
      done: (trailers) => { const r = req!; r._addTrailers(trailers); r.complete = true; r.push(null); req = null; },
      upgrade: () => {},
    });
    const onData = (d: Uint8Array) => {
      try { parser.feed(d); } catch (e) {
        const code = (e as { code?: string }).code;
        if (this.listenerCount("clientError")) this.emit("clientError", e, socket);
        else { socket.end(code === "HPE_HEADER_OVERFLOW" ? "HTTP/1.1 431 Request Header Fields Too Large\r\nConnection: close\r\n\r\n" : "HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n"); }
        return;
      }
      if (upgraded && req) {
        socket.removeListener("data", onData);
        const r = req;
        req = null;
        loop.nextTick(() => this.emit(r.method === "CONNECT" ? "connect" : "upgrade", r, socket, Buffer.alloc(0)), []);
      }
    };
    socket.on("data", onData);
    socket.on("end", () => { if (!upgraded) socket.end(); });
    socket.on("error", (e: Error) => { if (this.listenerCount("clientError")) this.emit("clientError", e, socket); });
    // The connection gone: each request not answered yet is told (before its response's 'close': this listener was there first).
    socket.on("close", () => {
      this.#idle.delete(socket);
      const left = queue.map((r) => r.req);
      if (req && !req.complete && !left.includes(req)) left.push(req);
      for (const r of left) r.destroy(Object.assign(new Error("aborted"), { code: "ECONNRESET" }));
    });
  }
}

// ---- the module ----

export function request(input: unknown, options?: unknown, cb?: (res: IncomingMessage) => void): ClientRequest {
  return new ClientRequest(input, options, cb);
}
export function get(input: unknown, options?: unknown, cb?: (res: IncomingMessage) => void): ClientRequest {
  const req = request(input, options, cb);
  req.end();
  return req;
}
export function createServer(options?: ConstructorParameters<typeof Server>[0], listener?: (req: IncomingMessage, res: ServerResponse) => void): Server {
  return new Server(options, listener);
}

export function makeHttp(): Record<string, unknown> {
  return {
    METHODS, STATUS_CODES, Agent, globalAgent, ClientRequest, IncomingMessage, OutgoingMessage, Server, ServerResponse,
    createServer, request, get, validateHeaderName, validateHeaderValue, maxHeaderSize: MAX_HEADER, setMaxIdleHTTPParsers: () => {},
  };
}
