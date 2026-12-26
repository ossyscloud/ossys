// What carries HTTPS for a Node program: the Net module's `http-request` (the browser's fetch, or, in
// Node, Node's), so that no TLS engine is needed in the process. On it: the global fetch (with the worker's own
// Request, Response, Headers and FormData), https.request, and the global WebSocket on the Net module's WebSockets,
// with the browser's interface as Node 24 has it.
import { nodeError } from "../errors.ts";
import { loop, type Watch } from "../loop.ts";
import { Buffer } from "./buffer.ts";
import { request as httpRequest, type IncomingMessage } from "./http.ts";
import { request as httpsRequest } from "./https.ts";
import { FAILED, HANG_UP, ipBytes, listensAt, NoNet, READABLE, Ref, staysHere, tcpConnectKeys, viaNet, viaNetAsync, WRITABLE } from "./netcore.ts";
import type { FsDescriptor, NetError, NetHttpBody, NetHttpHeader, NetWebsocket } from "../../../abi/src/process.ts";

/**
 * A request body larger than INLINE goes to the Net module in pieces of PIECE (net 0.3.0's upload), written by blocking
 * calls, which the module answers at once (it only keeps them), as Python's ossys.net does. A body is read in pieces of
 * at most 256 KiB, the most the Net module gives at once.
 */
const INLINE = 768 * 1024;
const PIECE = 256 * 1024;
const BODY_MOST = 16 * 1024 * 1024;

export interface NetRequest { method: string; url: string; headers: [string, string][]; body: Uint8Array; timeoutMs?: number }
export interface NetResponse { status: number; statusText: string; url: string; headers: [string, string][]; body: NetHttpBody }

const WHY: Partial<Record<NetError, string>> = {
  "network-down": "OSSys has no network now (Configure ▸ Network)",
  "network-unreachable": "the transport OSSys has cannot reach that address",
  "connection-refused": "the server refused, or does not allow requests from other sites (CORS)",
  "message-size": "the request's body is larger than 16 MiB",
  "timed-out": "it took too long",
  "no-name": "the name was not found",
};
export class HttpFailed extends Error {
  readonly code: string;
  readonly error: NetError | "none";
  constructor(error: NetError | "none", url: string) {
    super(`${error === "none" ? "OSSys has no networking" : WHY[error] ?? error}: ${url}`);
    this.error = error;
    this.code = error === "timed-out" ? "ETIMEDOUT" : error === "no-name" ? "ENOTFOUND" : error === "connection-refused" ? "ECONNREFUSED" : "ENETUNREACH";
  }
}

/** Makes an HTTP or HTTPS request through the Net module; resolves with the response once its head is in. */
export async function netHttp(r: NetRequest): Promise<NetResponse> {
  const headers: NetHttpHeader[] = r.headers.map(([name, value]) => ({ name, value }));
  const request = { method: r.method, url: r.url, headers, body: r.body.length <= INLINE ? r.body : new Uint8Array(0), timeoutMs: r.timeoutMs ?? 0 };
  if (r.body.length > BODY_MOST) throw new HttpFailed("message-size", r.url);
  let res;
  try {
    if (r.body.length <= INLINE) res = await viaNetAsync((n) => n.httpRequestAsync(request));
    else {
      const up = viaNet((n) => n.createUpload());
      if (!up.ok) throw new HttpFailed(up.error, r.url);
      for (let at = 0; at < r.body.length; at += PIECE) {
        const w = up.value.write(r.body.subarray(at, at + PIECE));
        if (!w.ok) { void up.value.dropAsync(); throw new HttpFailed(w.error, r.url); }
      }
      res = await loop.hold(up.value.sendAsync(request));
      void up.value.dropAsync();
    }
  } catch (e) {
    if (e instanceof NoNet) throw new HttpFailed("none", r.url);
    throw e;
  }
  if (!res.ok) throw new HttpFailed(res.error, r.url);
  const v = res.value;
  return { status: v.status, statusText: v.statusText, url: v.url, headers: v.headers.map((h) => [h.name, h.value]), body: v.body };
}

// ---- http: and https: to a program here ----

/**
 * Whether a program here listens where an http: or https: URL points (a loopback address, or localhost): then node:http
 * carries it, or node:https over our own TLS, not the Net module.
 */
export function listenedHere(url: URL): boolean {
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  const ips = host === "localhost" || host.endsWith(".localhost") ? ["127.0.0.1", "::1"] : staysHere(host, port) ? [host] : [];
  try { return ips.some((a) => tcpConnectKeys(ipBytes(a)!, port).some(listensAt)); } catch { return false; }
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
/** A request to a program here by node:http or node:https, following redirects as fetch does (at most 20), with its body read as the Net module's is. */
function hereHttp(r: NetRequest, left = 20): Promise<NetResponse> {
  return new Promise((resolve, reject) => {
    const send = r.url.startsWith("https:") ? httpsRequest : httpRequest;
    const req = send(r.url, { method: r.method, headers: Object.fromEntries(r.headers) }, (res: IncomingMessage) => {
      const status = res.statusCode ?? 0;
      const to = res.headers.location;
      if (REDIRECTS.has(status) && typeof to === "string" && left > 0) {
        res.resume();
        const next = new URL(to, r.url);
        const get = status === 303 || ((status === 301 || status === 302) && r.method === "POST");
        const again: NetRequest = { ...r, url: next.href, ...(get ? { method: "GET", body: new Uint8Array(0) } : {}) };
        (listenedHere(next) ? hereHttp(again, left - 1) : netHttp(again)).then(resolve, reject);
        return;
      }
      // (Read as asked: paused between reads, so a large body waits in the connection.)
      const pieces: Uint8Array[] = [];
      let ended = false, failed: Error | null = null, wake: (() => void) | null = null;
      res.pause();
      res.on("data", (c: Uint8Array) => { pieces.push(c); res.pause(); wake?.(); });
      res.on("end", () => { ended = true; wake?.(); });
      res.on("error", (e: Error) => { failed = e; wake?.(); });
      const body = {
        async readAsync(len: number) {
          while (!pieces.length && !ended && !failed) { res.resume(); await new Promise<void>((w) => { wake = w; }); wake = null; }
          if (failed && !pieces.length) return { ok: false as const, error: "connection-reset" as NetError };
          const head = pieces.shift();
          if (!head) return { ok: true as const, value: new Uint8Array(0) };
          if (head.length > len) pieces.unshift(head.subarray(len));
          return { ok: true as const, value: head.subarray(0, len) };
        },
        async dropAsync() { res.destroy(); },
      };
      const headers: [string, string][] = [];
      for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) headers.push([res.rawHeaders[i]!.toLowerCase(), res.rawHeaders[i + 1]!]);
      resolve({ status, statusText: res.statusMessage ?? "", url: r.url, headers, body: body as unknown as NetHttpBody });
    });
    req.on("error", reject);
    req.end(r.body.length ? Buffer.from(r.body) : undefined);
  });
}

/** The next piece of a response's body (empty at its end). */
export async function readBody(body: NetHttpBody, len = PIECE): Promise<Uint8Array> {
  const r = await loop.hold(body.readAsync(len));
  if (!r.ok) throw new HttpFailed(r.error, "");
  return r.value;
}

// ---- fetch ----

function abortError(signal?: AbortSignal): unknown {
  const reason = signal?.reason as unknown;
  if (reason !== undefined) return reason;
  return new DOMException("This operation was aborted", "AbortError");
}
const NULL_BODY = new Set([101, 103, 204, 205, 304]);

function dataUrl(url: URL): Response {
  const comma = url.pathname.indexOf(",");
  if (comma < 0) throw new TypeError("fetch failed: a data: URL with no comma");
  const meta = decodeURIComponent(url.pathname.slice(0, comma));
  const rest = url.href.slice(url.href.indexOf(",") + 1).replace(/#.*$/, "");
  const base64 = /;base64$/i.test(meta);
  const bytes = base64 ? Buffer.from(decodeURIComponent(rest), "base64") : Buffer.from(decodeURIComponent(rest), "latin1");
  return new Response(bytes, { headers: { "content-type": (base64 ? meta.slice(0, -7) : meta) || "text/plain;charset=US-ASCII" } });
}

/** The global fetch: Node's (undici's) behaviour, carried by the Net module. */
export async function fetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const req = input instanceof Request ? input : null;
  const url = new URL(req ? req.url : String(input));
  const signal = init.signal ?? req?.signal ?? undefined;
  if (signal?.aborted) throw abortError(signal);
  if (url.protocol === "data:") return dataUrl(url);
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new TypeError("fetch failed", { cause: nodeError("ERR_OSSYS_NOT_SUPPORTED", `fetch of ${url.protocol} URLs is not available in OSSys's Node`) });
  const method = (init.method ?? req?.method ?? "GET").toUpperCase();
  // The headers as given (a Request's own are filtered by the browser's rules, which Node's are not).
  const headers = new Headers(req?.headers);
  if (init.headers) new Headers(init.headers).forEach((v, k) => headers.set(k, v));
  let body = new Uint8Array(0);
  const given = init.body ?? null;
  if (given !== null && given !== undefined) {
    if (method === "GET" || method === "HEAD") throw new TypeError("Request with GET/HEAD method cannot have body.");
    const r = new Request("http://x/", { method: "POST", body: given as BodyInit, duplex: "half" } as RequestInit);
    body = new Uint8Array(await loop.hold(r.arrayBuffer()));
    const type = r.headers.get("content-type");
    if (type && !headers.has("content-type")) headers.set("content-type", type);
  } else if (req && req.body) body = new Uint8Array(await loop.hold(req.arrayBuffer()));
  const list: [string, string][] = [];
  headers.forEach((v, k) => list.push([k, v]));
  if (!headers.has("accept")) list.push(["accept", "*/*"]);
  if (!headers.has("user-agent")) list.push(["user-agent", "node"]);

  let aborted = false;
  let reject: ((e: unknown) => void) | null = null;
  const onAbort = () => { aborted = true; reject?.(abortError(signal)); };
  signal?.addEventListener("abort", onAbort, { once: true });
  let res: NetResponse;
  try {
    res = await new Promise<NetResponse>((resolve, rej) => {
      reject = rej;
      (listenedHere(url) ? hereHttp : netHttp)({ method, url: url.href, headers: list, body }).then(resolve, rej);
    });
  } catch (e) {
    signal?.removeEventListener("abort", onAbort);
    if (aborted) throw e;
    throw new TypeError("fetch failed", { cause: e });
  }
  const h = res.body;
  const stream = NULL_BODY.has(res.status) || method === "HEAD" ? null : new ReadableStream<Uint8Array>({
    async pull(c) {
      if (aborted) { c.error(abortError(signal)); void h.dropAsync(); return; }
      try {
        const piece = await readBody(h);
        if (piece.length === 0) { c.close(); signal?.removeEventListener("abort", onAbort); void h.dropAsync(); } else c.enqueue(piece);
      } catch (e) { c.error(new TypeError("terminated", { cause: e })); void h.dropAsync(); }
    },
    cancel() { void h.dropAsync(); },
  }, { highWaterMark: 0 });
  if (!stream) void h.dropAsync();
  const response = new Response(stream, { status: res.status < 200 ? 200 : res.status, statusText: res.statusText, headers: res.headers });
  Object.defineProperty(response, "url", { value: res.url || url.href, enumerable: true });
  Object.defineProperty(response, "redirected", { value: !!res.url && res.url !== url.href, enumerable: true });
  return response;
}

// ---- WebSocket ----

const CONNECTING = 0, OPEN = 1, CLOSING = 2, CLOSED = 3;
const utf8 = new TextEncoder();

class CloseEventOf extends Event {
  readonly code: number; readonly reason: string; readonly wasClean: boolean;
  constructor(type: string, init: { code?: number; reason?: string; wasClean?: boolean } = {}) {
    super(type);
    this.code = init.code ?? 0; this.reason = init.reason ?? ""; this.wasClean = init.wasClean ?? false;
  }
}
const CloseEventClass: typeof CloseEventOf = (globalThis as unknown as { CloseEvent?: typeof CloseEventOf }).CloseEvent ?? CloseEventOf;

/** The global WebSocket, on the Net module's (through the relay helper, or the browser's own). */
export class WebSocket extends EventTarget {
  static readonly CONNECTING = CONNECTING;
  static readonly OPEN = OPEN;
  static readonly CLOSING = CLOSING;
  static readonly CLOSED = CLOSED;
  readonly CONNECTING = CONNECTING;
  readonly OPEN = OPEN;
  readonly CLOSING = CLOSING;
  readonly CLOSED = CLOSED;
  readonly url: string;
  readyState = CONNECTING;
  protocol = "";
  extensions = "";
  binaryType: "blob" | "arraybuffer" = "blob";
  onopen: ((e: Event) => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  onclose: ((e: Event) => void) | null = null;
  #ws: NetWebsocket | null = null;
  #watch: Watch | null = null;
  readonly #ref = new Ref();
  #out: { data: Uint8Array; binary: boolean }[] = [];
  #outBytes = 0;
  #pieces: Uint8Array[] = [];
  #pieceBinary = false;
  #closeAsked: { code: number; reason: string } | null = null;
  #ended = false;

  constructor(url: string | URL, protocols: string | string[] = []) {
    super();
    const u = new URL(String(url));
    if (u.protocol === "http:") u.protocol = "ws:";
    else if (u.protocol === "https:") u.protocol = "wss:";
    if (u.protocol !== "ws:" && u.protocol !== "wss:") throw new DOMException(`The URL's scheme must be either 'http', 'https', 'ws', or 'wss'. '${u.protocol}' is not allowed.`, "SyntaxError");
    if (u.hash) throw new DOMException("The URL contains a fragment identifier.", "SyntaxError");
    this.url = u.href;
    const list = typeof protocols === "string" ? [protocols] : [...protocols];
    if (new Set(list).size !== list.length) throw new DOMException("The subprotocol names are not unique.", "SyntaxError");
    this.#ref.hold();
    void this.#open(list);
  }
  get bufferedAmount(): number { return this.#outBytes; }

  async #open(protocols: string[]): Promise<void> {
    let r;
    try { r = await viaNetAsync((n) => n.websocketOpenAsync(this.url, protocols, [], 0)); } catch (e) {
      void e;
      this.#fail();
      return;
    }
    if (!r.ok) { this.#fail(); return; }
    this.#ws = r.value;
    if (this.readyState === CLOSING && this.#closeAsked) {
      try { this.#ws.startClose(this.#closeAsked.code, this.#closeAsked.reason); } catch { /* gone */ }
    } else {
      const info = this.#ws.info();
      this.protocol = info.protocol;
      this.extensions = info.extensions;
      this.readyState = OPEN;
      this.#fire(new Event("open"));
    }
    this.#update();
    this.#flush();
  }
  #fail(): void {
    this.readyState = CLOSED;
    this.#fire(new Event("error"));
    this.#ended = true;
    this.#fire(new CloseEventClass("close", { code: 1006, reason: "", wasClean: false }));
    this.#ref.release();
  }
  #fire(e: Event): void {
    const handler = (this as unknown as Record<string, unknown>)[`on${e.type}`];
    try { if (typeof handler === "function") handler.call(this, e); } catch (x) { loop.onError(x); }
    try { this.dispatchEvent(e); } catch (x) { loop.onError(x); }
    loop.runTicks();
  }
  #update(): void {
    if (!this.#ws || this.#ended) return;
    const want = READABLE | (this.#out.length ? WRITABLE : 0);
    if (!this.#watch) {
      this.#watch = { desc: this.#ws as unknown as FsDescriptor, want, refed: false, ready: (bits) => this.#ready(bits) };
      loop.watch(this.#watch);
    } else this.#watch.want = want;
  }
  #ready(bits: number): void {
    if (bits & WRITABLE) this.#flush();
    if (bits & (READABLE | HANG_UP | FAILED)) this.#receive();
    this.#update();
  }
  #receive(): void {
    const ws = this.#ws!;
    for (;;) {
      let r;
      try { r = ws.receive(256 * 1024, 0); } catch { this.#closed(); return; }
      if (!r.ok) { if (r.error === "again" || r.error === "intr") return; this.#closed(); return; }
      const m = r.value;
      if (!m) { this.#closed(); return; }
      if (!this.#pieces.length) this.#pieceBinary = m.binary;
      this.#pieces.push(m.data);
      if (m.more) continue;
      const all = Buffer.concat(this.#pieces);
      this.#pieces = [];
      if (this.readyState !== OPEN) continue;
      let data: unknown;
      if (!this.#pieceBinary) data = new TextDecoder().decode(all);
      else if (this.binaryType === "arraybuffer") data = all.buffer.slice(all.byteOffset, all.byteOffset + all.byteLength);
      else data = new Blob([all as Uint8Array<ArrayBuffer>]);
      this.#fire(new MessageEvent("message", { data, origin: new URL(this.url).origin }));
    }
  }
  #closed(): void {
    if (this.#ended) return;
    this.#ended = true;
    let code = 1006, reason = "", clean = false;
    try { const i = this.#ws!.info(); code = i.closeCode; reason = i.closeReason; clean = i.clean; } catch { /* gone */ }
    if (this.#watch) { loop.unwatch(this.#watch); this.#watch = null; }
    try { this.#ws?.drop(); } catch { /* gone */ }
    this.#ws = null;
    this.readyState = CLOSED;
    this.#out = [];
    this.#outBytes = 0;
    if (!clean && code === 1006) this.#fire(new Event("error"));
    this.#fire(new CloseEventClass("close", { code, reason, wasClean: clean }));
    this.#ref.release();
  }
  send(data: string | ArrayBufferLike | ArrayBufferView | Blob): void {
    if (this.readyState === CONNECTING) throw new DOMException("Still in CONNECTING state.", "InvalidStateError");
    if (this.readyState !== OPEN) return;
    if (data instanceof Blob) { void loop.hold(data.arrayBuffer()).then((b) => this.#queue(new Uint8Array(b), true)); return; }
    if (typeof data === "string") this.#queue(utf8.encode(data), false);
    else if (ArrayBuffer.isView(data)) this.#queue(new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice(), true);
    else this.#queue(new Uint8Array(data as ArrayBuffer).slice(), true);
  }
  #queue(data: Uint8Array, binary: boolean): void {
    this.#out.push({ data, binary });
    this.#outBytes += data.length;
    this.#flush();
    this.#update();
  }
  #flush(): void {
    const ws = this.#ws;
    if (!ws) return;
    while (this.#out.length) {
      const m = this.#out[0]!;
      const piece = Math.min(m.data.length, 1 << 20);
      let r;
      try { r = ws.send(m.data.subarray(0, piece), m.binary, piece < m.data.length, 0); } catch { return; }
      if (!r.ok) { if (r.error === "again" || r.error === "intr") return; this.#out = []; this.#outBytes = 0; return; }
      this.#outBytes -= piece;
      if (piece < m.data.length) m.data = m.data.subarray(piece); else this.#out.shift();
    }
  }
  close(code?: number, reason = ""): void {
    if (code !== undefined && code !== 1000 && !(code >= 3000 && code <= 4999)) throw new DOMException(`The code must be either 1000, or between 3000 and 4999. ${code} is neither.`, "InvalidAccessError");
    if (utf8.encode(reason).length > 123) throw new DOMException("The message must not be greater than 123 bytes.", "SyntaxError");
    if (this.readyState === CLOSING || this.readyState === CLOSED) return;
    this.readyState = CLOSING;
    this.#closeAsked = { code: code ?? 1000, reason };
    if (this.#ws) { try { this.#ws.startClose(code ?? 1000, reason); } catch { /* gone */ } }
  }
}

/** Puts fetch and WebSocket in place of the worker's own (which would go round the Net module). */
/**
 * A body read by the worker's own Response, Request or Blob (`text()`, `json()`...) is native work, which may settle only
 * after a task of the worker's own: Firefox's does, and a program whose last work was such a read ended before it, under
 * load (a `fetch` of a data: URL then `.text()`). Each such read keeps the process alive until it settles, as undici's
 * reads, all in JavaScript, do in Node.
 */
function holdBodyReads(): void {
  for (const kind of [Response, Request, Blob]) {
    const proto = kind.prototype as unknown as Record<string, unknown>;
    for (const name of ["arrayBuffer", "text", "json", "blob", "formData", "bytes"]) {
      const was = Object.getOwnPropertyDescriptor(proto, name);
      const read = was?.value as ((...args: unknown[]) => Promise<unknown>) | undefined;
      if (typeof read !== "function" || HELD.has(read)) continue;
      const held = { [name](this: unknown, ...args: unknown[]) { return loop.hold(read.apply(this, args)); } }[name]!;
      HELD.add(held);
      Object.defineProperty(proto, name, { ...was, value: held });
    }
  }
}
const HELD = new WeakSet<object>();

export function installNetGlobals(define: (name: string, value: unknown) => void): void {
  holdBodyReads();
  define("fetch", fetch);
  define("WebSocket", WebSocket);
  if (typeof (globalThis as { CloseEvent?: unknown }).CloseEvent !== "function") define("CloseEvent", CloseEventOf);
}
