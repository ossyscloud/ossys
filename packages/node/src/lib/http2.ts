// node:http2: HTTP/2 of our own (RFC 9113) over net.Socket and our TLS client: frames, HPACK (http2/hpack.ts),
// streams with flow control both ways, SETTINGS, PING, RST_STREAM and GOAWAY; the core API (connect,
// ClientHttp2Session.request, a server's 'stream' event and ServerHttp2Stream.respond) and the compatibility API
// (createServer's (req, res)). A client reaches h2 over TLS by ALPN or h2c over plain TCP; a server serves h2c on
// loopback or a Unix socket, and h2 over our TLS server (createSecureServer, with allowHTTP1). Server push is not
// offered (a client says SETTINGS_ENABLE_PUSH 0, and pushStream says the peer refused it).
import { argType, nodeError } from "../errors.ts";
import { loop } from "../loop.ts";
import { Buffer } from "./buffer.ts";
import { EventEmitter } from "./events.ts";
import { HpackDecoder, HpackEncoder, HpackError, type Header } from "./http2/hpack.ts";
import { Server as HttpServer, STATUS_CODES } from "./http.ts";
import { connect as netConnect, Server as NetServer, type Socket } from "./net.ts";
import { ServerTls, type SecureContext, type SecureOptions, type TlsServerOptions } from "./tls.ts";
import { Duplex, Readable, Stream } from "./stream.ts";
import { builtin as requireBuiltin } from "../registry.ts";

type Cb = (err?: Error | null) => void;
type Headers = Record<string | symbol, string | string[] | number | undefined>;

const HEADERS = ["status", "method", "authority", "scheme", "path", "protocol", "accept-charset", "accept-encoding", "accept-language", "accept-ranges", "accept", "access-control-allow-credentials", "access-control-allow-headers", "access-control-allow-methods", "access-control-allow-origin", "access-control-expose-headers", "access-control-max-age", "access-control-request-headers", "access-control-request-method", "age", "allow", "authorization", "cache-control", "connection", "content-disposition", "content-encoding", "content-language", "content-length", "content-location", "content-md5", "content-range", "content-type", "cookie", "date", "dnt", "etag", "expect", "expires", "forwarded", "from", "host", "if-match", "if-modified-since", "if-none-match", "if-range", "if-unmodified-since", "last-modified", "link", "location", "max-forwards", "prefer", "priority", "proxy-authenticate", "proxy-authorization", "range", "referer", "refresh", "retry-after", "server", "set-cookie", "strict-transport-security", "trailer", "transfer-encoding", "te", "tk", "upgrade-insecure-requests", "upgrade", "user-agent", "vary", "via", "warning", "www-authenticate", "x-content-type-options", "x-frame-options", "http2-settings", "x-xss-protection", "alt-svc", "content-security-policy", "early-data", "expect-ct", "origin", "purpose", "timing-allow-origin", "x-forwarded-for"];
const PSEUDO = new Set(["status", "method", "authority", "scheme", "path", "protocol"]);
const METHODS = ["ACL", "BASELINE-CONTROL", "BIND", "CHECKIN", "CHECKOUT", "CONNECT", "COPY", "DELETE", "GET", "HEAD", "LABEL", "LINK", "LOCK", "MERGE", "MKACTIVITY", "MKCALENDAR", "MKCOL", "MKREDIRECTREF", "MKWORKSPACE", "MOVE", "OPTIONS", "ORDERPATCH", "PATCH", "POST", "PRI", "PROPFIND", "PROPPATCH", "PUT", "REBIND", "REPORT", "SEARCH", "TRACE", "UNBIND", "UNCHECKOUT", "UNLINK", "UNLOCK", "UPDATE", "UPDATEREDIRECTREF", "VERSION-CONTROL"];
const ERRORS = ["NO_ERROR", "PROTOCOL_ERROR", "INTERNAL_ERROR", "FLOW_CONTROL_ERROR", "SETTINGS_TIMEOUT", "STREAM_CLOSED", "FRAME_SIZE_ERROR", "REFUSED_STREAM", "CANCEL", "COMPRESSION_ERROR", "CONNECT_ERROR", "ENHANCE_YOUR_CALM", "INADEQUATE_SECURITY", "HTTP_1_1_REQUIRED"];
const NO_ERROR = 0, PROTOCOL_ERROR = 1, INTERNAL_ERROR = 2, FLOW_CONTROL_ERROR = 3, STREAM_CLOSED = 5, FRAME_SIZE_ERROR = 6, REFUSED_STREAM = 7, CANCEL = 8, COMPRESSION_ERROR = 9;
const errorName = (code: number) => `NGHTTP2_${ERRORS[code] ?? "UNKNOWN"}`;

/** HTTP_STATUS_ names as Node has them, from the reason phrases (`Not Found` is HTTP_STATUS_NOT_FOUND). */
const statusName = (text: string) => text.toUpperCase().replace(/['()]/g, "").replace(/[^A-Z0-9]+/g, "_").replace(/_$/, "");

// ---- frames ----
const DATA = 0, HEADERS_F = 1, PRIORITY = 2, RST_STREAM = 3, SETTINGS = 4, PUSH_PROMISE = 5, PING = 6, GOAWAY = 7, WINDOW_UPDATE = 8, CONTINUATION = 9;
const END_STREAM = 1, ACK = 1, END_HEADERS = 4, PADDED = 8, PRIORITY_FLAG = 0x20;
const PREFACE = Uint8Array.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n", (c) => c.charCodeAt(0));
const DEFAULT_WINDOW = 65535;

interface Settings { headerTableSize?: number; enablePush?: boolean; maxConcurrentStreams?: number; initialWindowSize?: number; maxFrameSize?: number; maxHeaderListSize?: number; maxHeaderSize?: number; enableConnectProtocol?: boolean }
const SETTING_IDS: [keyof Settings, number][] = [["headerTableSize", 1], ["enablePush", 2], ["maxConcurrentStreams", 3], ["initialWindowSize", 4], ["maxFrameSize", 5], ["maxHeaderListSize", 6], ["enableConnectProtocol", 8]];
const defaults = (): Required<Omit<Settings, "maxHeaderSize">> & { maxHeaderSize: number } => ({ headerTableSize: 4096, enablePush: true, initialWindowSize: DEFAULT_WINDOW, maxFrameSize: 16384, maxConcurrentStreams: 4294967295, maxHeaderListSize: 65535, maxHeaderSize: 65535, enableConnectProtocol: false });

function checkSettings(s: Settings): void {
  if (s === null || typeof s !== "object") throw argType("settings", "of type object", s);
  const range = (k: keyof Settings, lo: number, hi: number) => {
    const v = s[k];
    if (v !== undefined && (typeof v !== "number" || !Number.isInteger(v) || v < lo || v > hi)) throw nodeError("ERR_HTTP2_INVALID_SETTING_VALUE", `Invalid value for setting "${k}": ${String(v)}`, RangeError);
  };
  range("headerTableSize", 0, 2 ** 32 - 1); range("initialWindowSize", 0, 2 ** 31 - 1); range("maxFrameSize", 16384, 2 ** 24 - 1);
  range("maxConcurrentStreams", 0, 2 ** 32 - 1); range("maxHeaderListSize", 0, 2 ** 32 - 1); range("maxHeaderSize", 0, 2 ** 32 - 1);
  for (const k of ["enablePush", "enableConnectProtocol"] as const) if (s[k] !== undefined && typeof s[k] !== "boolean") throw nodeError("ERR_HTTP2_INVALID_SETTING_VALUE", `Invalid value for setting "${k}": ${String(s[k])}`, TypeError);
}
export function getPackedSettings(s: Settings = {}): Buffer {
  checkSettings(s);
  const out: number[] = [];
  const list = { ...s, maxHeaderListSize: s.maxHeaderListSize ?? s.maxHeaderSize };
  for (const [k, id] of SETTING_IDS) {
    const v = list[k];
    if (v === undefined) continue;
    const n = typeof v === "boolean" ? Number(v) : v;
    out.push(id >> 8, id & 255, (n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
  }
  return Buffer.from(out);
}
export function getUnpackedSettings(buf: Uint8Array, options: { validate?: boolean } = {}): Settings {
  if (!(buf instanceof Uint8Array)) throw argType("buf", "an instance of Buffer or TypedArray", buf);
  if (buf.length % 6) throw nodeError("ERR_HTTP2_INVALID_PACKED_SETTINGS_LENGTH", "Packed settings length must be a multiple of six", RangeError);
  const s: Settings = {};
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  for (let i = 0; i < buf.length; i += 6) {
    const id = v.getUint16(i), n = v.getUint32(i + 2);
    const name = SETTING_IDS.find(([, x]) => x === id)?.[0];
    if (!name) continue;
    (s as Record<string, unknown>)[name] = name === "enablePush" || name === "enableConnectProtocol" ? n !== 0 : n;
    if (name === "maxHeaderListSize") s.maxHeaderSize = n;
  }
  if (options.validate) checkSettings(s);
  return s;
}

export const sensitiveHeaders = Symbol("nodejs.http2.sensitiveHeaders");
const CONNECTION_HEADERS = new Set(["connection", "upgrade", "http2-settings", "te", "transfer-encoding", "keep-alive", "proxy-connection"]);
const SINGLE_VALUE = new Set([":status", ":method", ":authority", ":scheme", ":path", ":protocol", "age", "authorization", "access-control-allow-credentials", "access-control-max-age", "access-control-request-method", "content-encoding", "content-language", "content-length", "content-location", "content-md5", "content-range", "content-type", "date", "dnt", "etag", "expires", "from", "host", "if-match", "if-modified-since", "if-none-match", "if-range", "if-unmodified-since", "last-modified", "location", "max-forwards", "proxy-authorization", "range", "referer", "retry-after", "tk", "upgrade-insecure-requests", "user-agent", "x-content-type-options"]);

/** A header object as a list for HPACK: names lowercased, pseudo-headers first, connection headers refused. */
function headerList(h: Headers, pseudoAllowed: Set<string>): { list: Header[]; sensitive: Set<string> } {
  const pseudo: Header[] = [], rest: Header[] = [];
  const sensitive = new Set<string>(((h[sensitiveHeaders] as unknown as string[] | undefined) ?? []).map((n) => n.toLowerCase()));
  for (const key of Object.keys(h)) {
    const value = h[key];
    if (value === undefined) continue;
    const name = key.toLowerCase();
    if (name.startsWith(":")) {
      if (!pseudoAllowed.has(name)) throw nodeError("ERR_HTTP2_INVALID_PSEUDOHEADER", `"${name}" is an invalid pseudoheader or is used incorrectly`, TypeError);
      if (Array.isArray(value)) throw nodeError("ERR_HTTP2_HEADER_SINGLE_VALUE", `Header field "${name}" must only have a single value`, TypeError);
      pseudo.push([name, String(value)]);
      continue;
    }
    if (CONNECTION_HEADERS.has(name) && !(name === "te" && String(value).toLowerCase() === "trailers")) throw nodeError("ERR_HTTP2_INVALID_CONNECTION_HEADERS", `HTTP/1 Connection specific headers are forbidden: "${name}"`, TypeError);
    if (Array.isArray(value)) {
      if (SINGLE_VALUE.has(name) && value.length > 1) throw nodeError("ERR_HTTP2_HEADER_SINGLE_VALUE", `Header field "${name}" must only have a single value`, TypeError);
      for (const v of value) rest.push([name, String(v)]);
    } else rest.push([name, String(value)]);
  }
  return { list: [...pseudo, ...rest], sensitive };
}
/** A received header list as Node's object (repeats joined, set-cookie a list, cookie by "; "), and the raw list. */
function headerObject(list: Header[]): { headers: Headers; raw: string[] } {
  const headers: Headers = Object.create(null) as Headers;
  const raw: string[] = [];
  for (const [n, v] of list) {
    raw.push(n, v);
    const had = headers[n];
    if (had === undefined) headers[n] = n === "set-cookie" ? [v] : v;
    else if (n === "set-cookie") (had as string[]).push(v);
    else if (n === "cookie") headers[n] = `${had as string}; ${v}`;
    else if (!SINGLE_VALUE.has(n)) headers[n] = `${had as string}, ${v}`;
  }
  return { headers, raw };
}

function sessionError(code: number): Error { return nodeError("ERR_HTTP2_SESSION_ERROR", `Session closed with error code ${code}`); }
function streamError(code: number): Error { return nodeError("ERR_HTTP2_STREAM_ERROR", `Stream closed with error code ${errorName(code)}`); }
class ProtocolError extends Error {
  readonly code: number;
  readonly stream: number;
  constructor(code: number, message: string, stream = 0) { super(message); this.code = code; this.stream = stream; }
}

// ---- streams ----

export class Http2Stream extends Duplex {
  id: number | undefined;
  readonly session: Http2Session;
  sentHeaders: Headers | undefined;
  sentTrailers: Headers | undefined;
  sentInfoHeaders: Headers[] | undefined;
  rstCode: number | undefined;
  aborted = false;
  endAfterHeaders = false;
  /** What the peer lets us send on this stream. */
  _sendWindow: number;
  _out: { bytes: Uint8Array; cb: Cb }[] = [];
  _finalCb: Cb | null = null;
  _sentEnd = false;
  _gotEnd = false;
  _headersSent = false;
  _waitForTrailers = false;
  /** Bytes the program has been given that the peer has not had credit for. */
  #unacked = 0;
  #starved = false;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #timeout = 0;

  constructor(session: Http2Session, id: number | undefined) {
    super({ allowHalfOpen: true, decodeStrings: false, autoDestroy: true, emitClose: true } as never);
    this.session = session;
    this.id = id;
    this._sendWindow = session._remote.initialWindowSize;
    this.on("pause", () => {});
  }
  get pending(): boolean { return this.id === undefined; }
  get closed(): boolean { return this.destroyed || (this._sentEnd && this._gotEnd); }
  get bufferSize(): number { return this.writableLength; }
  get headersSent(): boolean { return this._headersSent; }
  get pushAllowed(): boolean { return false; }
  get state(): Record<string, number> {
    const st = this.closed ? 7 : this._sentEnd && this._gotEnd ? 7 : this._gotEnd ? 5 : this._sentEnd ? 4 : 2;
    return { localWindowSize: this.session._local.initialWindowSize - this.#unacked, state: st, localClose: Number(this._sentEnd), remoteClose: Number(this._gotEnd), sumDependencyWeight: 0, weight: 16 };
  }
  priority(): void {}
  setTimeout(ms: number, cb?: () => void): this {
    this.#timeout = ms;
    if (cb) this.once("timeout", cb);
    this._touch();
    return this;
  }
  _touch(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    if (this.#timeout > 0 && !this.destroyed) { this.#timer = setTimeout(() => this.emit("timeout"), this.#timeout); (this.#timer as { unref?(): void }).unref?.(); }
  }
  /** Ends the stream with RST_STREAM `code` (NO_ERROR by default). */
  close(code = NO_ERROR, cb?: () => void): void {
    if (typeof code !== "number" || code < 0 || code > 2 ** 32 - 1) throw nodeError("ERR_OUT_OF_RANGE", `The value of "code" is out of range. Received ${String(code)}`, RangeError);
    if (cb) this.once("close", cb);
    if (this.rstCode !== undefined) return;
    this.rstCode = code;
    if (this.id !== undefined && !(this._sentEnd && this._gotEnd)) this.session._frame(RST_STREAM, 0, this.id, u32(code));
    this._gone(code === NO_ERROR || code === CANCEL ? null : streamError(code));
  }
  sendTrailers(headers: Headers): void {
    if (this.destroyed || this._sentEnd) throw nodeError("ERR_HTTP2_INVALID_STREAM", "The stream has been destroyed");
    if (!this._waitForTrailers) throw nodeError("ERR_HTTP2_TRAILERS_NOT_READY", "Trailing headers cannot be sent until after the wantTrailers event is emitted");
    if (this.sentTrailers) throw nodeError("ERR_HTTP2_TRAILERS_ALREADY_SENT", "Trailing headers have already been sent");
    const { list, sensitive } = headerList(headers, new Set());
    this.sentTrailers = headers;
    this._sentEnd = true;
    this.session._headers(this.id!, list, sensitive, true);
    this._afterEnd();
  }

  _read(): void {
    if (this.#starved) { this.#starved = false; this._credit(); }
  }
  /** DATA from the peer: given to the program, and credit returned as it is taken. */
  _data(bytes: Uint8Array, padding: number): void {
    this._touch();
    this.#unacked += bytes.length + padding;
    if (bytes.length && !this.push(Buffer.from(bytes))) this.#starved = true;
    else this._credit();
  }
  _credit(): void {
    if (this.#unacked >= this.session._local.initialWindowSize / 2 && !this._gotEnd && this.id !== undefined) {
      this.session._frame(WINDOW_UPDATE, 0, this.id, u32(this.#unacked));
      this.#unacked = 0;
    }
  }
  _write(chunk: unknown, enc: string, cb: Cb): void {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, enc as never) : (chunk as Uint8Array);
    this._touch();
    if (this._sentEnd) { cb(nodeError("ERR_STREAM_WRITE_AFTER_END", "write after end")); return; }
    this._beforeData();
    this._out.push({ bytes, cb });
    this.session._pump();
  }
  _final(cb: Cb): void {
    this._beforeData();
    this._finalCb = cb;
    this.session._pump();
  }
  /** A server stream answers 200 if the program writes before it responds. */
  _beforeData(): void {}
  /** Called by the session when everything written has gone and the end is wanted. */
  _endNow(): void {
    const cb = this._finalCb!;
    this._finalCb = null;
    if (this._waitForTrailers && !this._sentEnd) {
      // (DATA's end is held for the trailers: 'wantTrailers', then sendTrailers ends the stream.)
      cb();
      this.emit("wantTrailers");
      return;
    }
    if (!this._sentEnd) { this._sentEnd = true; this.session._frame(DATA, END_STREAM, this.id!, new Uint8Array(0)); }
    cb();
    this._afterEnd();
  }
  _afterEnd(): void { if (this._gotEnd) this.session._forget(this); }
  _remoteEnd(): void {
    this._gotEnd = true;
    this.push(null);
    if (this._sentEnd) this.session._forget(this);
  }
  /** The stream is over: reset by either end, or its session gone. */
  _gone(err: Error | null): void {
    if (this.id !== undefined) this.session._forget(this);
    if (!this._gotEnd && !this.readableEnded) { this.aborted = true; this.emit("aborted"); }
    for (const o of this._out.splice(0)) o.cb(err ?? streamError(this.rstCode ?? CANCEL));
    this.destroy(err ?? undefined);
  }
  _destroy(err: Error | null, cb: Cb): void {
    if (this.#timer) clearTimeout(this.#timer);
    if (this.rstCode === undefined && !(this._sentEnd && this._gotEnd)) {
      const code = err ? INTERNAL_ERROR : CANCEL;
      this.rstCode = code;
      if (this.id !== undefined && !this.session.destroyed) this.session._frame(RST_STREAM, 0, this.id, u32(code));
    } else this.rstCode ??= NO_ERROR;
    if (this.id !== undefined) this.session._forget(this);
    cb(err);
  }
}

export class ClientHttp2Stream extends Http2Stream {
  _responded = false;
}

export class ServerHttp2Stream extends Http2Stream {
  /** Sends the response's headers (`:status` 200 unless given), and ends the stream at once with `endStream`. */
  respond(headers: Headers = {}, options: { endStream?: boolean; waitForTrailers?: boolean } = {}): void {
    if (this.destroyed || this.closed) throw nodeError("ERR_HTTP2_INVALID_STREAM", "The stream has been destroyed");
    if (this._headersSent) throw nodeError("ERR_HTTP2_HEADERS_SENT", "Response has already been initiated.");
    const h: Headers = { ...headers };
    if (headers[sensitiveHeaders]) h[sensitiveHeaders] = headers[sensitiveHeaders];
    const status = Number(h[":status"] ?? 200);
    if (!Number.isInteger(status) || status < 200 || status > 599) throw nodeError("ERR_HTTP2_STATUS_INVALID", `Invalid status code: ${String(h[":status"])}`, RangeError);
    h[":status"] = status;
    if (h.date === undefined && h.Date === undefined) h.date = new Date().toUTCString();
    let end = !!options.endStream;
    if (status === 204 || status === 205 || status === 304 || (this.sentHeaders?.[":method"] === "HEAD")) end = true;
    const { list, sensitive } = headerList(h, new Set([":status"]));
    this._headersSent = true;
    this.sentHeaders = h;
    this._waitForTrailers = !!options.waitForTrailers;
    this.session._headers(this.id!, list, sensitive, end);
    if (end) { this._sentEnd = true; this.end(); this._afterEnd(); }
  }
  /** Informational (1xx) headers before the response. */
  additionalHeaders(headers: Headers): void {
    if (this._headersSent) throw nodeError("ERR_HTTP2_HEADERS_AFTER_RESPOND", "Cannot specify additional headers after response initiated");
    const status = Number(headers[":status"] ?? 100);
    if (status < 100 || status > 199) throw nodeError("ERR_HTTP2_INVALID_INFO_STATUS", `Invalid informational status code: ${status}`, RangeError);
    const { list, sensitive } = headerList({ ...headers, ":status": status }, new Set([":status"]));
    (this.sentInfoHeaders ??= []).push(headers);
    this.session._headers(this.id!, list, sensitive, false);
  }
  pushStream(_headers: Headers, options: unknown, cb?: (err: Error | null) => void): void {
    const f = typeof options === "function" ? options as (err: Error | null) => void : cb;
    loop.nextTick(() => f?.(nodeError("ERR_HTTP2_PUSH_DISABLED", "HTTP/2 client has disabled push streams")), []);
  }
  respondWithFile(path: string, headers: Headers = {}, options: { offset?: number; length?: number; statCheck?: (stat: unknown, headers: Headers, opts: unknown) => boolean | void; onError?: (err: Error) => void; waitForTrailers?: boolean } = {}): void {
    const fs = requireBuiltin("fs") as { stat(p: string, cb: (e: Error | null, s?: { size: number; isFile(): boolean; mtime: Date }) => void): void; createReadStream(p: string, o: object): Readable };
    fs.stat(path, (err, st) => {
      if (err || !st?.isFile()) {
        const e = err ?? nodeError("ERR_HTTP2_SEND_FILE", "Directories cannot be sent");
        if (options.onError) options.onError(e); else this.destroy(e);
        return;
      }
      const h: Headers = { ...headers };
      if (options.statCheck && options.statCheck(st, h, options) === false) return;
      const offset = options.offset ?? 0;
      const length = Math.max(0, Math.min(options.length ?? st.size - offset, st.size - offset));
      h["content-length"] ??= length;
      h["last-modified"] ??= st.mtime.toUTCString();
      this.respond(h, { waitForTrailers: options.waitForTrailers });
      if (!length) { this.end(); return; }
      fs.createReadStream(path, { start: offset, end: offset + length - 1 }).on("error", (e: Error) => this.destroy(e)).pipe(this);
    });
  }
  respondWithFD(fd: number | { fd: number }, headers: Headers = {}, options: { offset?: number; length?: number; waitForTrailers?: boolean } = {}): void {
    const fs = requireBuiltin("fs") as { fstatSync(fd: number): { size: number }; createReadStream(p: null, o: object): Readable };
    const n = typeof fd === "number" ? fd : fd.fd;
    const size = fs.fstatSync(n).size;
    const offset = options.offset ?? 0;
    const length = Math.max(0, Math.min(options.length ?? size - offset, size - offset));
    this.respond({ "content-length": length, ...headers }, { waitForTrailers: options.waitForTrailers });
    if (!length) { this.end(); return; }
    fs.createReadStream(null, { fd: n, start: offset, end: offset + length - 1, autoClose: false }).pipe(this);
  }
  _beforeData(): void { if (!this._headersSent && !this.destroyed) this.respond(); }
}


const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const u32 = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n >>> 0); return b; };

// ---- sessions ----

export class Http2Session extends EventEmitter {
  readonly type: number;
  socket: Socket;
  _local: ReturnType<typeof defaults>;
  _remote: ReturnType<typeof defaults>;
  #enc = new HpackEncoder();
  #dec = new HpackDecoder();
  #in = new Uint8Array(0);
  #prefaceSeen: boolean;
  #streams = new Map<number, Http2Stream>();
  #nextId: number;
  #lastPeerId = 0;
  #block: { id: number; flags: number; parts: Uint8Array[]; promised?: number } | null = null;
  #sendWindow = DEFAULT_WINDOW;
  #connUnacked = 0;
  #pendingSettings: (Cb | undefined)[] = [];
  #pings: { payload: Uint8Array; start: number; cb?: (err: Error | null, ms: number, payload: Buffer) => void }[] = [];
  #goawaySent = false;
  _goawayGot: number | null = null;
  #closing = false;
  #destroyed = false;
  #closed = false;
  connecting = true;
  encrypted = false;
  alpnProtocol: string | undefined;
  originSet: string[] | undefined;
  /** Frames asked for before the preface and SETTINGS went (a request made as soon as connect() returns). */
  #early: [number, number, number, Uint8Array][] = [];

  constructor(type: number, socket: Socket, options: { settings?: Settings; maxSessionMemory?: number } = {}) {
    super();
    this.type = type;
    this.socket = socket;
    this.#nextId = type === 1 ? 1 : 2;
    this.#prefaceSeen = type === 1;
    this._remote = defaults();
    this._local = { ...defaults(), ...(type === 1 ? { enablePush: false } : {}), ...(options.settings ?? {}) };
    if (options.settings) checkSettings(options.settings);
    this.#dec.limit = this._local.headerTableSize;
    socket.on("data", (d: Uint8Array) => this.#feed(d));
    socket.on("end", () => { if (!this.#destroyed) this.destroy(); });
    socket.on("error", (e: Error) => { if (!this.#destroyed) this.destroy(e); });
    socket.on("close", () => { if (!this.#destroyed) this.destroy(); });
    socket.on("timeout", () => this.emit("timeout"));
  }
  get destroyed(): boolean { return this.#destroyed; }
  get closed(): boolean { return this.#closing || this.#closed || this.#destroyed; }
  get localSettings(): Settings { return { ...this._local }; }
  get remoteSettings(): Settings { return { ...this._remote }; }
  get pendingSettingsAck(): boolean { return this.#pendingSettings.length > 0; }
  get state(): Record<string, number> {
    return { effectiveLocalWindowSize: DEFAULT_WINDOW, effectiveRecvDataLength: this.#connUnacked, nextStreamID: this.#nextId, localWindowSize: DEFAULT_WINDOW - this.#connUnacked, lastProcStreamID: this.#lastPeerId, remoteWindowSize: this.#sendWindow, outboundQueueSize: 0, deflateDynamicTableSize: 0, inflateDynamicTableSize: 0 };
  }

  /** The start: the client's preface, then our SETTINGS. */
  _start(): void {
    this.connecting = false;
    if (this.type === 1) this.socket.write(PREFACE);
    const settings = getPackedSettings({ ...this._local, maxHeaderSize: undefined, maxHeaderListSize: this._local.maxHeaderListSize });
    this.#pendingSettings.push(undefined);
    this._frame(SETTINGS, 0, 0, settings);
    for (const f of this.#early.splice(0)) this._frame(...f);
    this.emit("connect", this, this.socket);
  }

  settings(s: Settings, cb?: Cb): void {
    if (this.#destroyed) throw nodeError("ERR_HTTP2_INVALID_SESSION", "The session has been destroyed");
    checkSettings(s);
    if (cb !== undefined && typeof cb !== "function") throw argType("callback", "of type function", cb);
    Object.assign(this._local, s);
    if (s.headerTableSize !== undefined) this.#dec.limit = s.headerTableSize;
    this.#pendingSettings.push(cb);
    this._frame(SETTINGS, 0, 0, getPackedSettings(s));
  }
  ping(payload?: Uint8Array | ((err: Error | null, ms: number, payload: Buffer) => void), cb?: (err: Error | null, ms: number, payload: Buffer) => void): boolean {
    if (typeof payload === "function") { cb = payload; payload = undefined; }
    const p = payload ?? new Uint8Array(8);
    if (p.length !== 8) throw nodeError("ERR_HTTP2_PING_LENGTH", "HTTP2 ping payload must be 8 bytes", RangeError);
    if (this.#destroyed) throw nodeError("ERR_HTTP2_INVALID_SESSION", "The session has been destroyed");
    this.#pings.push({ payload: p, start: performance.now(), cb });
    this._frame(PING, 0, 0, p);
    return true;
  }
  goaway(code = NO_ERROR, lastStreamID = this.#lastPeerId, opaqueData: Uint8Array = new Uint8Array(0)): void {
    if (this.#destroyed) throw nodeError("ERR_HTTP2_INVALID_SESSION", "The session has been destroyed");
    this.#goawaySent = true;
    const b = new Uint8Array(8 + opaqueData.length);
    b.set(u32(lastStreamID & 0x7fffffff)); b.set(u32(code), 4); b.set(opaqueData, 8);
    this._frame(GOAWAY, 0, 0, b);
  }
  /** Says GOAWAY and ends the session when its streams are done. */
  close(cb?: () => void): void {
    if (this.#closed || this.#destroyed) { if (cb) loop.nextTick(cb, []); return; }
    this.#closing = true;
    if (cb) this.once("close", cb);
    if (!this.#goawaySent && !this.connecting) this.goaway(NO_ERROR);
    this.#maybeEnd();
  }
  destroy(error?: Error | number, code?: number): void {
    if (this.#destroyed) return;
    if (typeof error === "number") { code = error; error = undefined; }
    code ??= error ? INTERNAL_ERROR : NO_ERROR;
    if (!this.#goawaySent && !this.socket.destroyed && !this.connecting && code !== NO_ERROR) { try { this.goaway(code); } catch { /* gone */ } }
    this.#destroyed = true;
    this.#closed = true;
    const err = error ?? (code !== NO_ERROR ? sessionError(code) : null);
    for (const s of [...this.#streams.values()]) s._gone(err ?? (s._gotEnd && s._sentEnd ? null : nodeError("ERR_HTTP2_STREAM_CANCEL", "The pending stream has been canceled")));
    this.#streams.clear();
    if (this.socket.writableLength) this.socket.end(); else this.socket.destroy();
    loop.nextTick(() => { if (err) this.emit("error", err); this.emit("close"); }, []);
  }
  setTimeout(ms: number, cb?: () => void): this { this.socket.setTimeout(ms); if (cb) this.once("timeout", cb); return this; }
  ref(): void { (this.socket as { ref?(): void }).ref?.(); }
  unref(): void { (this.socket as { unref?(): void }).unref?.(); }
  setLocalWindowSize(n: number): void {
    if (!Number.isInteger(n) || n < 0 || n > 2 ** 31 - 1) throw nodeError("ERR_OUT_OF_RANGE", `The value of "windowSize" is out of range. Received ${String(n)}`, RangeError);
    if (n > DEFAULT_WINDOW) this._frame(WINDOW_UPDATE, 0, 0, u32(n - DEFAULT_WINDOW));
  }

  // -- writing --

  _frame(type: number, flags: number, id: number, payload: Uint8Array): void {
    if (this.socket.destroyed || !this.socket.writable) return;
    if (this.connecting) { this.#early.push([type, flags, id, payload]); return; }
    const b = new Uint8Array(9 + payload.length);
    b[0] = payload.length >>> 16; b[1] = (payload.length >>> 8) & 255; b[2] = payload.length & 255;
    b[3] = type; b[4] = flags; new DataView(b.buffer).setUint32(5, id >>> 0); b.set(payload, 9);
    this.socket.write(b);
  }
  _headers(id: number, list: Header[], sensitive: Set<string>, end: boolean): void {
    const block = this.#enc.encode(list, sensitive);
    const max = this._remote.maxFrameSize;
    for (let at = 0, first = true; first || at < block.length; first = false) {
      const part = block.subarray(at, at + max);
      at += part.length;
      const last = at >= block.length;
      this._frame(first ? HEADERS_F : CONTINUATION, (last ? END_HEADERS : 0) | (first && end ? END_STREAM : 0), id, part);
    }
  }
  /** Sends what streams have written, as far as the windows let. */
  _pump(): void {
    for (const s of this.#streams.values()) {
      if (s.id === undefined) continue;
      while (s._out.length && this.#sendWindow > 0 && s._sendWindow > 0) {
        const head = s._out[0]!;
        const n = Math.min(head.bytes.length, this.#sendWindow, s._sendWindow, this._remote.maxFrameSize);
        if (head.bytes.length === 0) { s._out.shift(); head.cb(); continue; }
        this._frame(DATA, 0, s.id, head.bytes.subarray(0, n));
        this.#sendWindow -= n; s._sendWindow -= n;
        if (n < head.bytes.length) head.bytes = head.bytes.subarray(n);
        else { s._out.shift(); head.cb(); }
      }
      if (!s._out.length && s._finalCb && s._headersSent) s._endNow();
    }
  }
  _forget(s: Http2Stream): void {
    if (s.id !== undefined && this.#streams.get(s.id) === s) {
      this.#streams.delete(s.id);
      if (!s.destroyed && s._sentEnd && s._gotEnd) loop.nextTick(() => { if (!s.destroyed) s.destroy(); }, []);
    }
    this.#maybeEnd();
  }
  #maybeEnd(): void {
    if (this.#closing && !this.#streams.size && !this.#destroyed) { this.#closing = false; this.destroy(); }
  }

  /** A new stream of ours (the client's request). */
  _open(s: Http2Stream): number {
    if (this.#nextId > 2 ** 31 - 1) throw nodeError("ERR_HTTP2_OUT_OF_STREAMS", "No stream ID is available because maximum stream ID has been reached");
    const id = this.#nextId;
    this.#nextId += 2;
    s.id = id;
    s._sendWindow = this._remote.initialWindowSize;
    this.#streams.set(id, s);
    return id;
  }

  // -- reading --

  #feed(d: Uint8Array): void {
    if (this.#destroyed) return;
    let buf = this.#in.length ? Buffer.concat([this.#in, d]) : d;
    try {
      if (!this.#prefaceSeen) {
        if (buf.length < PREFACE.length) {
          if (!same(PREFACE.subarray(0, buf.length), buf)) throw new ProtocolError(PROTOCOL_ERROR, "bad preface");
          this.#in = Buffer.from(buf); return;
        }
        if (!same(PREFACE, buf.subarray(0, PREFACE.length))) throw new ProtocolError(PROTOCOL_ERROR, "bad preface");
        this.#prefaceSeen = true;
        buf = buf.subarray(PREFACE.length);
      }
      let p = 0;
      while (buf.length - p >= 9) {
        const len = (buf[p]! << 16) | (buf[p + 1]! << 8) | buf[p + 2]!;
        if (len > this._local.maxFrameSize) throw new ProtocolError(FRAME_SIZE_ERROR, "frame too large");
        if (buf.length - p < 9 + len) break;
        const type = buf[p + 3]!, flags = buf[p + 4]!;
        const id = ((buf[p + 5]! << 24) | (buf[p + 6]! << 16) | (buf[p + 7]! << 8) | buf[p + 8]!) & 0x7fffffff;
        const payload = buf.subarray(p + 9, p + 9 + len);
        p += 9 + len;
        this.#onFrame(type, flags, id, payload);
        if (this.#destroyed) return;
      }
      this.#in = p < buf.length ? Buffer.from(buf.subarray(p)) : new Uint8Array(0);
    } catch (e) {
      if (e instanceof ProtocolError) {
        if (e.stream) { this.#reset(e.stream, e.code); return; }
        this.emit("frameError", 0, e.code, 0);
        try { this.goaway(e.code); } catch { /* gone */ }
        this.destroy(sessionError(e.code), e.code);
      } else if (e instanceof HpackError) {
        try { this.goaway(COMPRESSION_ERROR); } catch { /* gone */ }
        this.destroy(sessionError(COMPRESSION_ERROR), COMPRESSION_ERROR);
      } else throw e;
    }
  }
  #reset(id: number, code: number): void {
    this._frame(RST_STREAM, 0, id, u32(code));
    const s = this.#streams.get(id);
    if (s) { s.rstCode = code; s._gone(streamError(code)); }
  }
  #unpad(flags: number, b: Uint8Array): [Uint8Array, number] {
    if (!(flags & PADDED)) return [b, 0];
    const pad = b[0]!;
    if (pad >= b.length) throw new ProtocolError(PROTOCOL_ERROR, "bad padding");
    return [b.subarray(1, b.length - pad), pad + 1];
  }
  #onFrame(type: number, flags: number, id: number, payload: Uint8Array): void {
    if (this.#block && type !== CONTINUATION) throw new ProtocolError(PROTOCOL_ERROR, "expected CONTINUATION");
    switch (type) {
      case DATA: {
        if (!id) throw new ProtocolError(PROTOCOL_ERROR, "DATA on stream 0");
        const [data, pad] = this.#unpad(flags, payload);
        this.#connUnacked += payload.length;
        if (this.#connUnacked >= DEFAULT_WINDOW / 2) { this._frame(WINDOW_UPDATE, 0, 0, u32(this.#connUnacked)); this.#connUnacked = 0; }
        const s = this.#streams.get(id);
        if (!s || s._gotEnd) { if (id > this.#lastPeerId && id > this.#nextId - 2) throw new ProtocolError(PROTOCOL_ERROR, "DATA on an idle stream"); this._frame(RST_STREAM, 0, id, u32(STREAM_CLOSED)); return; }
        s._data(data, payload.length - data.length + (pad ? 0 : 0));
        if (flags & END_STREAM) s._remoteEnd();
        return;
      }
      case HEADERS_F: {
        if (!id) throw new ProtocolError(PROTOCOL_ERROR, "HEADERS on stream 0");
        let [block] = this.#unpad(flags, payload);
        if (flags & PRIORITY_FLAG) block = block.subarray(5);
        this.#block = { id, flags, parts: [block] };
        if (flags & END_HEADERS) this.#endBlock();
        return;
      }
      case CONTINUATION: {
        if (!this.#block || this.#block.id !== id) throw new ProtocolError(PROTOCOL_ERROR, "unexpected CONTINUATION");
        this.#block.parts.push(payload);
        if (flags & END_HEADERS) this.#endBlock();
        return;
      }
      case PRIORITY: return;
      case RST_STREAM: {
        if (payload.length !== 4) throw new ProtocolError(FRAME_SIZE_ERROR, "RST_STREAM size");
        const code = new DataView(payload.buffer, payload.byteOffset).getUint32(0);
        const s = this.#streams.get(id);
        if (s) { s.rstCode = code; s._gone(code === NO_ERROR || (code === CANCEL && s.readableEnded) ? null : streamError(code)); }
        return;
      }
      case SETTINGS: {
        if (id) throw new ProtocolError(PROTOCOL_ERROR, "SETTINGS on a stream");
        if (flags & ACK) {
          const cb = this.#pendingSettings.shift();
          this.emit("localSettings", this.localSettings);
          cb?.(null);
          return;
        }
        if (payload.length % 6) throw new ProtocolError(FRAME_SIZE_ERROR, "SETTINGS size");
        const s = getUnpackedSettings(payload);
        if (s.initialWindowSize !== undefined) {
          if (s.initialWindowSize > 2 ** 31 - 1) throw new ProtocolError(FLOW_CONTROL_ERROR, "window too large");
          const delta = s.initialWindowSize - this._remote.initialWindowSize;
          for (const st of this.#streams.values()) st._sendWindow += delta;
        }
        if (s.maxFrameSize !== undefined && (s.maxFrameSize < 16384 || s.maxFrameSize > 2 ** 24 - 1)) throw new ProtocolError(PROTOCOL_ERROR, "bad SETTINGS_MAX_FRAME_SIZE");
        Object.assign(this._remote, s);
        if (s.headerTableSize !== undefined) this.#enc.setMaxSize(s.headerTableSize);
        this._frame(SETTINGS, ACK, 0, new Uint8Array(0));
        this.emit("remoteSettings", this.remoteSettings);
        this._pump();
        return;
      }
      case PUSH_PROMISE: {
        // (We said ENABLE_PUSH 0: a push is a protocol error.)
        throw new ProtocolError(PROTOCOL_ERROR, "PUSH_PROMISE with push disabled");
      }
      case PING: {
        if (payload.length !== 8) throw new ProtocolError(FRAME_SIZE_ERROR, "PING size");
        if (flags & ACK) {
          const i = this.#pings.findIndex((x) => same(x.payload, payload));
          const ping = this.#pings.splice(i < 0 ? 0 : i, 1)[0];
          ping?.cb?.(null, performance.now() - ping.start, Buffer.from(payload));
        } else { this._frame(PING, ACK, 0, payload); this.emit("ping", Buffer.from(payload)); }
        return;
      }
      case GOAWAY: {
        const v = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
        const last = v.getUint32(0) & 0x7fffffff, code = v.getUint32(4);
        this._goawayGot = last;
        this.emit("goaway", code, last, Buffer.from(payload.subarray(8)));
        for (const [sid, s] of this.#streams) if (sid > last && (sid % 2) === (this.type === 1 ? 1 : 0)) { s.rstCode = REFUSED_STREAM; s._gone(nodeError("ERR_HTTP2_GOAWAY_SESSION", "New streams cannot be created after receiving a GOAWAY")); }
        if (code !== NO_ERROR) { this.destroy(sessionError(code), code); return; }
        this.#closing = true;
        this.#maybeEnd();
        return;
      }
      case WINDOW_UPDATE: {
        const n = new DataView(payload.buffer, payload.byteOffset).getUint32(0) & 0x7fffffff;
        if (!n) throw new ProtocolError(PROTOCOL_ERROR, "WINDOW_UPDATE of 0", id);
        if (!id) { this.#sendWindow += n; if (this.#sendWindow > 2 ** 31 - 1) throw new ProtocolError(FLOW_CONTROL_ERROR, "window overflow"); }
        else { const s = this.#streams.get(id); if (s) s._sendWindow += n; }
        this._pump();
        return;
      }
      default: return;
    }
  }
  #endBlock(): void {
    const { id, flags, parts } = this.#block!;
    this.#block = null;
    const list = this.#dec.decode(parts.length === 1 ? parts[0]! : Buffer.concat(parts));
    const { headers, raw } = headerObject(list);
    const end = (flags & END_STREAM) !== 0;
    const s = this.#streams.get(id);
    if (s) this._streamHeaders(s, headers, flags, raw, end);
    else this._newStream(id, headers, flags, raw, end);
  }
  _streamHeaders(s: Http2Stream, headers: Headers, flags: number, raw: string[], end: boolean): void {
    s._touch();
    if (s instanceof ClientHttp2Stream && !s._responded) {
      const status = Number(headers[":status"]);
      if (status >= 100 && status < 200) { s.emit(status === 100 ? "continue" : "headers", headers, flags, raw); if (status !== 100) return; return; }
      s._responded = true;
      s.endAfterHeaders = end;
      s.emit("response", headers, flags, raw);
    } else s.emit("trailers", headers, flags, raw);
    if (end) s._remoteEnd();
  }
  _newStream(id: number, headers: Headers, flags: number, raw: string[], end: boolean): void {
    if (this.type === 1 || id % 2 === 0 || id <= this.#lastPeerId) throw new ProtocolError(PROTOCOL_ERROR, "bad stream id");
    this.#lastPeerId = id;
    if (this.#goawaySent || this.#closing) { this._frame(RST_STREAM, 0, id, u32(REFUSED_STREAM)); return; }
    const s = new ServerHttp2Stream(this, id);
    this.#streams.set(id, s);
    s.sentHeaders = undefined;
    (s as unknown as { _requestHeaders: Headers })._requestHeaders = headers;
    s.endAfterHeaders = end;
    if (headers[":method"] === "HEAD") s.sentHeaders = { ":method": "HEAD" };
    if (end) s._remoteEnd();
    this.emit("stream", s, headers, flags, raw);
  }
}

export class ClientHttp2Session extends Http2Session {
  readonly #authority: string;
  readonly #scheme: string;
  constructor(socket: Socket, options: { settings?: Settings }, authority: string, scheme: string) {
    super(1, socket, options);
    this.#authority = authority;
    this.#scheme = scheme;
  }
  /** A request: its headers sent now (`:method` GET, `:path` /, the session's scheme and authority unless given). */
  request(headers: Headers = {}, options: { endStream?: boolean; waitForTrailers?: boolean; signal?: AbortSignal } = {}): ClientHttp2Stream {
    if (this.destroyed) throw nodeError("ERR_HTTP2_INVALID_SESSION", "The session has been destroyed");
    if (this.closed || this._goawayGot !== null) throw nodeError("ERR_HTTP2_GOAWAY_SESSION", "New streams cannot be created after receiving a GOAWAY");
    const h: Headers = { ...headers };
    if (headers[sensitiveHeaders]) h[sensitiveHeaders] = headers[sensitiveHeaders];
    h[":method"] ??= "GET";
    const method = String(h[":method"]).toUpperCase();
    const connect = method === "CONNECT" && h[":protocol"] === undefined;
    if (!connect) { h[":scheme"] ??= this.#scheme; h[":path"] ??= "/"; }
    h[":authority"] ??= this.#authority;
    for (const k of Object.keys(h)) if (k !== k.toLowerCase() && !k.startsWith(":")) { h[k.toLowerCase()] = h[k]; delete h[k]; }
    const { list, sensitive } = headerList(h, new Set([":method", ":scheme", ":path", ":authority", ":protocol"]));
    const s = new ClientHttp2Stream(this, undefined);
    s.sentHeaders = h;
    const end = options.endStream ?? (method === "GET" || method === "HEAD" || method === "DELETE");
    s._waitForTrailers = !!options.waitForTrailers;
    const id = this._open(s);
    s._headersSent = true;
    this._headers(id, list, sensitive, end && !s._waitForTrailers);
    if (end) { if (!s._waitForTrailers) s._sentEnd = true; s.end(); }
    if (options.signal) {
      const abort = () => s.destroy(Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR" }));
      if (options.signal.aborted) loop.nextTick(abort, []); else options.signal.addEventListener("abort", abort, { once: true });
    }
    loop.nextTick(() => s.emit("ready"), []);
    return s;
  }
}
export class ServerHttp2Session extends Http2Session {
  readonly server: Http2Server | undefined;
  constructor(socket: Socket, options: { settings?: Settings }, server?: Http2Server) {
    super(0, socket, options);
    this.server = server;
  }
  altsvc(): void {}
  origin(): void {}
}

// ---- the client ----

export function connect(authority: string | URL, options?: Record<string, unknown> | ((s: ClientHttp2Session, socket: Socket) => void), listener?: (s: ClientHttp2Session, socket: Socket) => void): ClientHttp2Session {
  if (typeof options === "function") { listener = options; options = {}; }
  const o = (options ?? {}) as Record<string, unknown> & { settings?: Settings; createConnection?: (u: URL, o: object) => Socket; protocol?: string };
  const url = typeof authority === "string" ? new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(authority) ? authority : `http://${authority}`) : authority;
  const protocol = String(o.protocol ?? url.protocol);
  if (protocol !== "http:" && protocol !== "https:") throw nodeError("ERR_HTTP2_UNSUPPORTED_PROTOCOL", `protocol "${protocol}" is unsupported.`);
  const secure = protocol === "https:";
  const host = url.hostname.replace(/^\[|\]$/g, "") || "localhost";
  const port = url.port ? Number(url.port) : secure ? 443 : 80;
  let socket: Socket;
  if (o.createConnection) socket = o.createConnection(url, o);
  else if (secure) {
    const tls = requireBuiltin("tls") as { connect(o: object): Socket };
    socket = tls.connect({ ...o, host, port, servername: o.servername ?? (/^[\d.:]+$/.test(host) ? undefined : host), ALPNProtocols: ["h2"] });
  } else socket = netConnect({ host, port, ...(o as object) } as never);
  const authorityText = url.port ? `${url.hostname}:${url.port}` : url.hostname;
  const session = new ClientHttp2Session(socket, o, authorityText, secure ? "https" : "http");
  session.encrypted = secure;
  if (listener) session.once("connect", listener);
  const ready = () => {
    const alpn = (socket as { alpnProtocol?: string | false }).alpnProtocol;
    if (secure && !o.createConnection && alpn !== "h2") {
      session.destroy(nodeError("ERR_HTTP2_ERROR", `Protocol error: the server did not offer h2 by ALPN (it said ${alpn ? `"${alpn}"` : "nothing"})`));
      return;
    }
    session.alpnProtocol = secure ? "h2" : "h2c";
    session.originSet = secure ? [url.origin] : undefined;
    session._start();
  };
  const already = !(socket as { connecting?: boolean }).connecting && !(socket as { pending?: boolean }).pending && (!secure || (socket as { alpnProtocol?: unknown }).alpnProtocol !== null);
  if (o.createConnection && already) loop.nextTick(ready, []);
  else socket.once(secure && !o.createConnection ? "secureConnect" : "connect", ready);
  return session;
}

// ---- the server ----

type ServerOptions = Record<string, unknown> & { settings?: Settings };

export class Http2Server extends NetServer {
  timeout = 0;
  readonly #options: ServerOptions;
  readonly #sessions = new Set<ServerHttp2Session>();
  constructor(options?: Record<string, unknown> | ((req: Http2ServerRequest, res: Http2ServerResponse) => void), onRequest?: (req: Http2ServerRequest, res: Http2ServerResponse) => void) {
    super({});
    if (typeof options === "function") { onRequest = options; options = {}; }
    this.#options = (options ?? {}) as ServerOptions;
    if (this.#options.settings) checkSettings(this.#options.settings);
    if (onRequest) this.on("request", onRequest);
    this.on("connection", (socket: Socket) => this._connection(socket));
  }
  /** (The secure server wraps each connection in TLS first.) */
  _connection(socket: Socket): void { this.#serve(socket); }
  /** (The secure server's: a connection once secure, with the protocol agreed.) */
  _serveSocket(socket: Socket, alpn: string): void { this.#serve(socket, alpn); }
  setTimeout(ms: number, cb?: () => void): this { this.timeout = ms; if (cb) this.on("timeout", cb); return this; }
  updateSettings(s: Settings): void { checkSettings(s); this.#options.settings = { ...this.#options.settings, ...s }; for (const x of this.#sessions) x.settings(s); }
  #serve(socket: Socket, alpn = "h2c"): void {
    const session = new ServerHttp2Session(socket, this.#options, this);
    this.#sessions.add(session);
    session.on("close", () => this.#sessions.delete(session));
    session.on("error", (e: Error) => { if (this.listenerCount("sessionError")) this.emit("sessionError", e, session); });
    session.on("stream", (stream: ServerHttp2Stream, headers: Headers, flags: number, raw: string[]) => {
      if (this.timeout) stream.setTimeout(this.timeout, () => { if (!this.emit("timeout", stream)) stream.close(CANCEL); });
      stream.on("error", (e: Error) => { if (this.listenerCount("streamError")) this.emit("streamError", e); });
      if (this.listenerCount("request")) {
        const req = new Http2ServerRequest(stream, headers, raw);
        const res = new Http2ServerResponse(stream, req);
        this.emit("request", req, res);
      }
      this.emit("stream", stream, headers, flags, raw);
    });
    if (this.timeout) session.setTimeout(this.timeout, () => { if (!this.emit("timeout", session)) session.close(); });
    this.emit("session", session);
    session.alpnProtocol = alpn;
    session._start();
  }
}

/**
 * http2.createSecureServer: HTTP/2 over our TLS server, agreed by ALPN ("h2"). With allowHTTP1, a client that agrees
 * "http/1.1" (or none) is served HTTP/1.1, its requests given to the same 'request' listeners, as Node does; without it,
 * 'unknownProtocol', then the connection is closed.
 */
export class Http2SecureServer extends Http2Server {
  readonly _tls: ServerTls;
  readonly #http1: HttpServer | null;
  constructor(options?: Record<string, unknown> | ((req: Http2ServerRequest, res: Http2ServerResponse) => void), onRequest?: (req: Http2ServerRequest, res: Http2ServerResponse) => void) {
    if (typeof options === "function") { onRequest = options; options = {}; }
    const o = options ?? {};
    super(o, onRequest);
    const h1 = !!o.allowHTTP1;
    this._tls = new ServerTls(o as TlsServerOptions, h1 ? ["h2", "http/1.1"] : ["h2"]);
    this.#http1 = h1 ? new HttpServer() : null;
    if (this.#http1) this.#http1.on("request", (req: unknown, res: unknown) => this.emit("request", req, res));
  }
  override _connection(raw: Socket): void {
    this._tls.wrap(this, raw, (t) => {
      this.emit("secureConnection", t);
      if (t.alpnProtocol === "h2") { this._serveSocket(t, "h2"); return; }
      if (this.#http1) { this.#http1._serveSocket(t); return; }
      if (!this.emit("unknownProtocol", t)) t.destroy();
    });
  }
  addContext(hostname: string, context: SecureOptions | SecureContext): void { this._tls.addContext(hostname, context); }
  setSecureContext(options: SecureOptions): void { this._tls.setSecureContext(options); }
  getTicketKeys(): Buffer { return this._tls.getTicketKeys(); }
  setTicketKeys(keys: Uint8Array): void { this._tls.setTicketKeys(keys); }
}

// ---- the compatibility API ----

export class Http2ServerRequest extends Readable {
  readonly stream: ServerHttp2Stream;
  readonly headers: Headers;
  readonly rawHeaders: string[];
  trailers: Headers = {};
  rawTrailers: string[] = [];
  complete = false;
  aborted = false;
  readonly httpVersion = "2.0";
  readonly httpVersionMajor = 2;
  readonly httpVersionMinor = 0;
  #url: string;
  constructor(stream: ServerHttp2Stream, headers: Headers, raw: string[]) {
    super({ autoDestroy: false } as never);
    this.stream = stream; this.headers = headers; this.rawHeaders = raw;
    this.#url = String(headers[":path"] ?? "");
    stream.on("data", (d: Buffer) => { if (!this.push(d)) stream.pause(); });
    stream.on("end", () => { this.complete = true; this.push(null); });
    stream.on("trailers", (t: Headers, _f: number, r: string[]) => { this.trailers = t; this.rawTrailers = r; });
    stream.on("aborted", () => { this.aborted = true; this.emit("aborted"); });
    stream.on("close", () => { if (!this.complete) this.destroy(); this.emit("close"); });
    stream.on("error", () => {});
  }
  _read(): void { this.stream.resume(); }
  get method(): string { return String(this.headers[":method"]); }
  get authority(): string { return String(this.headers[":authority"] ?? this.headers.host ?? ""); }
  get scheme(): string { return String(this.headers[":scheme"] ?? ""); }
  get url(): string { return this.#url; }
  set url(v: string) { this.#url = v; }
  get socket(): Socket { return this.stream.session.socket; }
  get connection(): Socket { return this.socket; }
  setTimeout(ms: number, cb?: () => void): this { this.stream.setTimeout(ms, cb); return this; }
}

export class Http2ServerResponse extends Stream {
  readonly stream: ServerHttp2Stream;
  readonly req: Http2ServerRequest;
  statusCode = 200;
  statusMessage = "";
  sendDate = true;
  #headers = new Map<string, [string, string | string[] | number]>();
  #trailers: Headers = {};
  #ended = false;
  constructor(stream: ServerHttp2Stream, req: Http2ServerRequest) {
    super();
    this.stream = stream; this.req = req;
    stream.on("wantTrailers", () => stream.sendTrailers(this.#trailers));
    stream.on("finish", () => this.emit("finish"));
    stream.on("close", () => this.emit("close"));
    stream.on("drain", () => this.emit("drain"));
    stream.on("error", () => {});
  }
  get headersSent(): boolean { return this.stream.headersSent; }
  get finished(): boolean { return this.#ended; }
  get writableEnded(): boolean { return this.#ended; }
  get writableFinished(): boolean { return this.stream.writableFinished; }
  get writable(): boolean { return !this.#ended && !this.stream.destroyed; }
  get socket(): Socket { return this.stream.session.socket; }
  get connection(): Socket { return this.socket; }
  setHeader(name: string, value: string | string[] | number): this {
    if (this.headersSent) throw nodeError("ERR_HTTP2_HEADERS_SENT", "Response has already been initiated.");
    this.#headers.set(name.toLowerCase(), [name, value]);
    return this;
  }
  appendHeader(name: string, value: string | string[]): this {
    const had = this.#headers.get(name.toLowerCase());
    const add = Array.isArray(value) ? value : [value];
    return this.setHeader(name, had ? [...(Array.isArray(had[1]) ? had[1] : [String(had[1])]), ...add] : value);
  }
  getHeader(name: string): string | string[] | number | undefined { return this.#headers.get(name.toLowerCase())?.[1]; }
  getHeaders(): Headers { const o: Headers = Object.create(null) as Headers; for (const [k, [, v]] of this.#headers) o[k] = v; return o; }
  getHeaderNames(): string[] { return [...this.#headers.keys()]; }
  hasHeader(name: string): boolean { return this.#headers.has(name.toLowerCase()); }
  removeHeader(name: string): void {
    if (this.headersSent) throw nodeError("ERR_HTTP2_HEADERS_SENT", "Response has already been initiated.");
    this.#headers.delete(name.toLowerCase());
  }
  addTrailers(t: Headers): void { Object.assign(this.#trailers, t); }
  writeHead(status: number, message?: string | Headers | unknown[], headers?: Headers | unknown[]): this {
    // (HTTP/2 has no status message: one given is left out.)
    if (typeof message !== "string") headers = message;
    if (this.headersSent) throw nodeError("ERR_HTTP2_HEADERS_SENT", "Response has already been initiated.");
    this.statusCode = status;
    if (Array.isArray(headers)) for (let i = 0; i < headers.length; i += 2) this.setHeader(String(headers[i]), headers[i + 1] as string);
    else if (headers) for (const [k, v] of Object.entries(headers)) if (v !== undefined) this.setHeader(k, v);
    this.#respond();
    return this;
  }
  flushHeaders(): void { if (!this.headersSent) this.#respond(); }
  writeContinue(): void { this.stream.additionalHeaders({ ":status": 100 }); }
  writeEarlyHints(hints: Record<string, string | string[]>): void { this.stream.additionalHeaders({ ":status": 103, ...hints }); }
  createPushResponse(_h: Headers, cb: (err: Error | null) => void): void { loop.nextTick(() => cb(nodeError("ERR_HTTP2_PUSH_DISABLED", "HTTP/2 client has disabled push streams")), []); }
  setTimeout(ms: number, cb?: () => void): this { this.stream.setTimeout(ms, cb); return this; }
  #respond(endStream = false): void {
    const h: Headers = { ":status": this.statusCode };
    for (const [k, [, v]] of this.#headers) h[k] = v;
    if (!this.sendDate) h.date = undefined;
    const trailers = Object.keys(this.#trailers).length > 0;
    this.stream.respond(h, { endStream, waitForTrailers: trailers });
  }
  write(chunk: unknown, encoding?: string | Cb, cb?: Cb): boolean {
    if (typeof encoding === "function") { cb = encoding; encoding = undefined; }
    if (this.#ended) { const e = nodeError("ERR_STREAM_WRITE_AFTER_END", "write after end"); if (cb) loop.nextTick(cb as (...a: unknown[]) => void, [e]); else this.emit("error", e); return false; }
    if (!this.headersSent) this.#respond();
    return this.stream.write(chunk, encoding as never, cb as never);
  }
  end(chunk?: unknown, encoding?: string | Cb, cb?: Cb): this {
    if (typeof chunk === "function") { cb = chunk as Cb; chunk = undefined; }
    if (typeof encoding === "function") { cb = encoding; encoding = undefined; }
    if (this.#ended) { if (cb) loop.nextTick(cb as () => void, []); return this; }
    this.#ended = true;
    if (!this.headersSent) {
      if (chunk === undefined || chunk === null) { this.#respond(Object.keys(this.#trailers).length === 0 && this.req.method !== "HEAD"); if (!this.stream.writableEnded) this.stream.end(); if (cb) this.stream.once("finish", cb as () => void); return this; }
      this.#respond();
    }
    if (chunk !== undefined && chunk !== null) this.stream.end(chunk, encoding as never, cb as never);
    else this.stream.end(cb as never);
    return this;
  }
}

export function createServer(options?: Record<string, unknown> | ((req: Http2ServerRequest, res: Http2ServerResponse) => void), onRequest?: (req: Http2ServerRequest, res: Http2ServerResponse) => void): Http2Server {
  return new Http2Server(options, onRequest);
}
export function createSecureServer(options?: Record<string, unknown> | ((req: Http2ServerRequest, res: Http2ServerResponse) => void), onRequest?: (req: Http2ServerRequest, res: Http2ServerResponse) => void): Http2SecureServer {
  return new Http2SecureServer(options, onRequest);
}

export function makeHttp2(): Record<string, unknown> {
  const constants: Record<string, number | string> = {};
  ERRORS.forEach((e, i) => { constants[`NGHTTP2_${e}`] = i; });
  Object.assign(constants, { NGHTTP2_SESSION_SERVER: 0, NGHTTP2_SESSION_CLIENT: 1, NGHTTP2_STREAM_STATE_IDLE: 1, NGHTTP2_STREAM_STATE_OPEN: 2, NGHTTP2_STREAM_STATE_RESERVED_LOCAL: 3, NGHTTP2_STREAM_STATE_RESERVED_REMOTE: 4, NGHTTP2_STREAM_STATE_HALF_CLOSED_LOCAL: 5, NGHTTP2_STREAM_STATE_HALF_CLOSED_REMOTE: 6, NGHTTP2_STREAM_STATE_CLOSED: 7, NGHTTP2_DEFAULT_WEIGHT: 16, NGHTTP2_FLAG_NONE: 0, NGHTTP2_FLAG_END_STREAM: 1, NGHTTP2_FLAG_END_HEADERS: 4, NGHTTP2_FLAG_ACK: 1, NGHTTP2_FLAG_PADDED: 8, NGHTTP2_FLAG_PRIORITY: 32, DEFAULT_SETTINGS_HEADER_TABLE_SIZE: 4096, DEFAULT_SETTINGS_ENABLE_PUSH: 1, DEFAULT_SETTINGS_MAX_CONCURRENT_STREAMS: 0xffffffff, DEFAULT_SETTINGS_INITIAL_WINDOW_SIZE: 65535, DEFAULT_SETTINGS_MAX_FRAME_SIZE: 16384, DEFAULT_SETTINGS_MAX_HEADER_LIST_SIZE: 65535, DEFAULT_SETTINGS_ENABLE_CONNECT_PROTOCOL: 0, MAX_MAX_FRAME_SIZE: 16777215, MIN_MAX_FRAME_SIZE: 16384, MAX_INITIAL_WINDOW_SIZE: 2147483647, NGHTTP2_SETTINGS_HEADER_TABLE_SIZE: 1, NGHTTP2_SETTINGS_ENABLE_PUSH: 2, NGHTTP2_SETTINGS_MAX_CONCURRENT_STREAMS: 3, NGHTTP2_SETTINGS_INITIAL_WINDOW_SIZE: 4, NGHTTP2_SETTINGS_MAX_FRAME_SIZE: 5, NGHTTP2_SETTINGS_MAX_HEADER_LIST_SIZE: 6, NGHTTP2_SETTINGS_ENABLE_CONNECT_PROTOCOL: 8, PADDING_STRATEGY_NONE: 0, PADDING_STRATEGY_ALIGNED: 1, PADDING_STRATEGY_MAX: 2, PADDING_STRATEGY_CALLBACK: 1 });
  for (const h of HEADERS) constants[`HTTP2_HEADER_${h.toUpperCase().replace(/-/g, "_")}`] = PSEUDO.has(h) ? `:${h}` : h;
  for (const m of METHODS) constants[`HTTP2_METHOD_${m.replace(/-/g, "_")}`] = m;
  for (const [code, text] of Object.entries(STATUS_CODES)) constants[`HTTP_STATUS_${statusName(text)}`] = Number(code);
  return {
    constants, connect, createServer, createSecureServer, Http2Server, Http2SecureServer,
    performServerHandshake: (socket: Socket, options?: Record<string, unknown>) => { const s = new ServerHttp2Session(socket, options ?? {}); s.alpnProtocol = "h2c"; s._start(); return s; },
    getDefaultSettings: () => { const d: Settings = defaults(); return d; }, getPackedSettings, getUnpackedSettings, sensitiveHeaders,
    Http2ServerRequest, Http2ServerResponse, Http2Session, Http2Stream, ClientHttp2Session, ServerHttp2Session, ClientHttp2Stream, ServerHttp2Stream,
  };
}
