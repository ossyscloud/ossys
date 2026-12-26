// node:https: requests carried by the Net module's `http-request` (the browser's fetch; Node's own in
// tests and the `ossys` command), so that the process needs no TLS of its own. A request is sent whole when it ends,
// and its response is read as it arrives. What that cannot do as Node does: the browser follows redirects itself and
// shows only the headers CORS lets a page see, and it reaches only servers that allow requests from other sites.
// A request to a program here listening on loopback goes over our own TLS. https.createServer is an http.Server whose
// connections are wrapped by our TLS server first (it listens on loopback, as every server here does).
import { nodeError } from "../errors.ts";
import { loop } from "../loop.ts";
import { Buffer } from "./buffer.ts";
import { EventEmitter } from "./events.ts";
import { HttpFailed, listenedHere, netHttp, readBody } from "./fetch.ts";
import { Agent as HttpAgent, ClientRequest, IncomingMessage, OutgoingMessage, requestOptions, Server as HttpServer, type RequestOptions } from "./http.ts";
import type { Socket } from "./net.ts";
import { viaNet } from "./netcore.ts";
import { ServerTls, connect as tlsConnect, type SecureContext, type SecureOptions, type TlsServerOptions } from "./tls.ts";
import type { NetHttpBody } from "../../../abi/src/process.ts";

/**
 * Headers this path does not send. In a browser the request is a page's fetch to another site, and a header that is not
 * CORS-safelisted makes the browser ask the server first (a preflight), which servers that never expected browsers refuse:
 * the npm registry answers 404, so npm's own headers (npm-command, npm-auth-type, npm-session, pacote-*: its statistics)
 * would stop every install. User-Agent too: Firefox would send it and ask first; Chromium sends its own whatever is given.
 * Dropped here for every program, so that one runs alike in the browser and in Node.
 */
const CROSS_SITE_UNSENT = /^(npm-|pacote-|user-agent$)/i;

/** The options that make a request one for our own TLS (below), and that keep apart an agent's connections. */
const TLS_OPTIONS = ["ca", "cert", "key", "pfx", "passphrase", "ciphers", "ecdhCurve", "minVersion", "maxVersion", "secureProtocol", "rejectUnauthorized", "checkServerIdentity", "servername", "secureContext", "ALPNProtocols"] as const;

export class Agent extends HttpAgent {
  readonly maxCachedSessions: number;
  /** TLS sessions by connection name, the oldest first (Node's `_sessionCache`). */
  readonly _sessionCache: { map: Record<string, Buffer>; list: string[] } = { map: Object.create(null) as Record<string, Buffer>, list: [] };
  constructor(options?: ConstructorParameters<typeof HttpAgent>[0]) {
    super(options);
    this.defaultPort = 443;
    this.protocol = "https:";
    this.maxCachedSessions = typeof options?.maxCachedSessions === "number" ? options.maxCachedSessions : 100;
  }
  /**
   * A TLS connection of our own (used only when a request goes by tls.connect: see request below), resuming the session
   * last had for the same name; a new session is kept for the next, and one whose connection failed is forgotten.
   */
  override createConnection(o: RequestOptions): never {
    const host = o.host ?? "localhost";
    const key = typeof o._agentKey === "string" ? o._agentKey : undefined;
    const session = key !== undefined ? this._getSession(key) : undefined;
    const t = tlsConnect({ ...(session ? { session } : {}), ...o, host, port: Number(o.port ?? 443), path: o.socketPath, servername: o.servername ?? (o.socketPath ? undefined : host) } as never);
    if (key !== undefined) {
      t.on("session", (s: Buffer) => this._cacheSession(key, s));
      t.once("close", (err: boolean) => { if (err) this._evictSession(key); });
    }
    return t as never;
  }
  _getSession(key: string): Buffer | undefined { return this._sessionCache.map[key]; }
  _cacheSession(key: string, session: Buffer): void {
    if (this.maxCachedSessions === 0) return;
    const c = this._sessionCache;
    if (c.map[key]) { c.map[key] = session; return; }
    if (c.list.length >= this.maxCachedSessions) delete c.map[c.list.shift()!];
    c.list.push(key);
    c.map[key] = session;
  }
  _evictSession(key: string): void {
    const c = this._sessionCache, i = c.list.indexOf(key);
    if (i === -1) return;
    c.list.splice(i, 1);
    delete c.map[key];
  }
  override getName(o: RequestOptions = {}): string {
    let name = super.getName(o);
    for (const k of TLS_OPTIONS) { const v = o[k]; name += `:${v === undefined ? "" : typeof v === "string" || typeof v === "boolean" ? String(v) : JSON.stringify(v)}`; }
    return name;
  }
}
export const globalAgent = new Agent({ keepAlive: true, scheduling: "lifo", timeout: 5000 });

/** What a request's 'socket' event gives: a stand-in, there being no socket in this process. */
class FetchSocket extends EventEmitter {
  readonly encrypted = true;
  readonly authorized = true;
  readonly alpnProtocol = "http/1.1";
  remoteAddress?: string;
  remotePort?: number;
  destroyed = false;
  readonly #req: HttpsRequest;
  constructor(req: HttpsRequest) { super(); this.#req = req; }
  setTimeout(ms: number, cb?: () => void): this { this.#req.setTimeout(ms, cb); return this; }
  setNoDelay(): this { return this; }
  setKeepAlive(): this { return this; }
  ref(): this { return this; }
  unref(): this { return this; }
  getPeerCertificate(): Record<string, never> { return {}; }
  getProtocol(): string { return "TLSv1.3"; }
  destroy(err?: Error): this { if (!this.destroyed) { this.destroyed = true; this.#req.destroy(err); } return this; }
  end(): this { return this; }
}

export class HttpsRequest extends OutgoingMessage {
  readonly method: string;
  readonly path: string;
  readonly host: string;
  readonly protocol = "https:";
  readonly agent: HttpAgent | undefined;
  readonly reusedSocket = false;
  aborted = false;
  res: IncomingMessage | null = null;
  readonly #url: string;
  readonly #parts: Uint8Array[] = [];
  #timer: ReturnType<typeof loop.timer> | null = null;
  #timeoutMs = 0;
  #done = false;
  #body: NetHttpBody | null = null;

  constructor(input: unknown, options?: unknown, cb?: (res: IncomingMessage) => void) {
    super();
    if (typeof options === "function") { cb = options as typeof cb; options = undefined; }
    const o: RequestOptions = requestOptions(input, options, { protocol: "https:", port: 443 });
    if (o.protocol !== "https:") throw nodeError("ERR_INVALID_PROTOCOL", `Protocol "${o.protocol}" not supported. Expected "https:"`, TypeError);
    this.method = o.method!;
    this.path = o.path!;
    this.host = o.host!;
    this.agent = o.agent instanceof HttpAgent ? o.agent : globalAgent;
    this.useChunkedEncodingByDefault = false;
    const h = o.host!.includes(":") ? `[${o.host}]` : o.host!;
    this.#url = `https://${h}${Number(o.port) === 443 ? "" : `:${o.port}`}${o.path}`;
    if (cb) this.once("response", cb);
    const headers = o.headers;
    if (Array.isArray(headers)) for (let i = 0; i < headers.length; i += 2) this.appendHeader(headers[i]!, headers[i + 1]!);
    else if (headers) for (const [k, v] of Object.entries(headers)) if (v !== undefined) this.setHeader(k, v as string);
    if (o.auth && !this.hasHeader("authorization")) this.setHeader("Authorization", `Basic ${Buffer.from(o.auth).toString("base64")}`);
    if (o.timeout !== undefined) this.setTimeout(o.timeout);
    if (o.signal) {
      const s = o.signal;
      const abort = () => this.destroy(Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR" }));
      if (s.aborted) loop.nextTick(abort, []); else s.addEventListener("abort", abort, { once: true });
    }
    const socket = new FetchSocket(this);
    loop.nextTick(() => { if (!this.destroyed) this.emit("socket", socket); }, []);
    (this as { socket: unknown }).socket = null;
  }
  _implicitHeader(): void { this._header = ""; }
  _attached(): boolean { return false; }
  _send(bytes: Uint8Array, cb?: (e?: Error | null) => void, last = false): boolean {
    if (bytes.length) this.#parts.push(bytes);
    if (cb) loop.nextTick(cb as never, []);
    if (last) void this.#go();
    return true;
  }
  setTimeout(ms: number, cb?: () => void): this {
    if (cb) this.once("timeout", cb);
    this.#timeoutMs = ms;
    this.#arm();
    return this;
  }
  #arm(): void {
    if (this.#timer) { loop.clearTimer(this.#timer); this.#timer = null; }
    if (this.#timeoutMs > 0 && !this.#done) { this.#timer = loop.timer(() => this.emit("timeout"), this.#timeoutMs, [], false); this.#timer.unref(); }
  }
  async #go(): Promise<void> {
    const lines = this._headerLines().filter(([k]) => !/^(host|connection|content-length|transfer-encoding|keep-alive)$/i.test(k) && !CROSS_SITE_UNSENT.test(k));
    let res;
    try {
      res = await netHttp({ method: this.method, url: this.#url, headers: lines, body: Buffer.concat(this.#parts) });
    } catch (e) {
      if (this.destroyed) return;
      let err = e instanceof HttpFailed ? Object.assign(new Error(`${e.code === "ENOTFOUND" ? "getaddrinfo ENOTFOUND" : "request to"} ${this.host}: ${e.message}`), { code: e.code }) : (e as Error);
      // (What a browser asks the server about first, and the server refused: only OSSys's own TLS can send it, with the relay.)
      if (e instanceof HttpFailed && e.code !== "ENOTFOUND" && asksFirst({ method: this.method, headers: this._headerLines().flat() })) {
        err = Object.assign(new Error(`${err.message} (a browser asks the server before sending this request to another site, and it refused; with the ossys-netd helper running, OSSys sends it over its own TLS)`), { code: (err as { code?: string }).code });
      }
      this.#finish();
      this.emit("error", err);
      this.emit("close");
      return;
    }
    if (this.destroyed) { void res.body.dropAsync(); return; }
    this.#arm();
    const r = new IncomingMessage(null);
    // The transport's fetch has already undone any content-encoding (gzip, br): the body comes as it was before, so the
    // headers that describe the encoded body are taken away, lest a program (npm's minipass-fetch) decode it again.
    const encoded = res.headers.some(([k, v]) => k.toLowerCase() === "content-encoding" && !/^identity$/i.test(v.trim()));
    const raw = (encoded ? res.headers.filter(([k]) => !/^(content-encoding|content-length)$/i.test(k)) : res.headers).flat();
    r._setHead({ major: 1, minor: 1, status: res.status, statusText: res.statusText, raw });
    r.req = this as never;
    this.res = r;
    this.#body = res.body;
    const pump = async () => {
      try {
        for (;;) {
          if (this.destroyed) return;
          const piece = await readBody(res.body);
          this.#arm();
          if (!piece.length) break;
          if (!r.push(Buffer.from(piece))) await new Promise<void>((resolve) => { r._wantMore = resolve; });
        }
        r.complete = true;
        r.push(null);
      } catch (e) { r.destroy(Object.assign(new Error("aborted"), { code: "ECONNRESET", cause: e })); }
      this.#finish();
    };
    r.once("end", () => { this.emit("close"); });
    if (!this.emit("response", r)) r._dump();
    void pump();
  }
  #finish(): void {
    this.#done = true;
    if (this.#timer) { loop.clearTimer(this.#timer); this.#timer = null; }
    if (this.#body) { void this.#body.dropAsync(); this.#body = null; }
  }
  abort(): void { if (!this.aborted) { this.aborted = true; loop.nextTick(() => this.emit("abort"), []); this.destroy(); } }
  destroy(err?: Error): this {
    if (this.destroyed) return this;
    this.destroyed = true;
    this.#finish();
    if (this.res && !this.res.complete) this.res.destroy(Object.assign(new Error("aborted"), { code: "ECONNRESET" }));
    loop.nextTick(() => { if (err) this.emit("error", err); this.emit("close"); }, []);
    return this;
  }
  setNoDelay(): void {}
  setSocketKeepAlive(): void {}
}

/**
 * Most requests go through the Net module's http-request (above), which needs no TLS in the process and works in the
 * browser without the relay helper. A request goes over a TLS connection of our own (tls.connect, through the
 * relay) when it asks what http-request cannot give: roots of its own (ca), a client certificate, its own identity
 * check or rejectUnauthorized: false, or a body a browser would ask the server about first (asksFirst), given to it or
 * to its agent while the relay is up; a Unix socket (socketPath); a createConnection of its own; or a program here
 * listening where it points (loopback, localhost), relay or not.
 */
export function request(input: unknown, options?: unknown, cb?: (res: IncomingMessage) => void): HttpsRequest | ClientRequest {
  if (typeof options === "function") { cb = options as typeof cb; options = undefined; }
  const o = requestOptions(input, options, { protocol: "https:", port: 443 });
  const agentOptions = (o.agent instanceof HttpAgent ? o.agent.options : {}) as Record<string, unknown>;
  // Only what http-request cannot give: roots or a certificate of the request's own, no checking, a check of its own.
  // (npm's agent carries rejectUnauthorized: true and null ca, cert and key: those keep to http-request.)
  const given = (k: string) => { const v = o[k] ?? agentOptions[k]; return v !== undefined && v !== null; };
  const wantsTls = ["ca", "cert", "key", "pfx", "checkServerIdentity", "secureContext"].some(given) || o.rejectUnauthorized === false || agentOptions.rejectUnauthorized === false || asksFirst(o);
  if (o.protocol === "https:" && (o.socketPath || o.createConnection || here(o) || (wantsTls && relayUp()))) {
    const agent = o.agent === undefined || o.agent === true ? (o.createConnection ? undefined : globalAgent) : o.agent === false ? new Agent() : o.agent;
    // (secureEndpoint: an agent of the program's own, as agent-base's, then makes a TLS connection, not a plain one.)
    const req = new ClientRequest({ ...o, protocol: "http:", defaultPort: 443, agent, secureEndpoint: true }, undefined, cb);
    req.protocol = "https:";
    return req;
  }
  return new HttpsRequest(o, undefined, cb);
}
/**
 * Whether a browser would ask the server first (a preflight) before sending this request's body to another site: a
 * method other than GET, HEAD and POST, or a POST whose body is not a form or plain text, or is compressed (npm audit's
 * gzipped JSON, npm publish's PUT). Servers that never expected browsers refuse the question (the npm registry answers
 * it 404), so such a request goes over our own TLS while the relay is up, and only then.
 */
function asksFirst(o: RequestOptions): boolean {
  const method = String(o.method ?? "GET").toUpperCase();
  if (method === "GET" || method === "HEAD") return false;
  if (method !== "POST") return true;
  const h = o.headers;
  const pairs: [string, unknown][] = Array.isArray(h) ? h.flatMap((_, i) => (i % 2 ? [] : [[String(h[i]), h[i + 1]] as [string, unknown]])) : Object.entries(h ?? {});
  return pairs.some(([k, v]) => /^content-encoding$/i.test(k) || (/^content-type$/i.test(k) && !/^\s*(application\/x-www-form-urlencoded|multipart\/form-data|text\/plain)\s*(;|$)/i.test(String(v))));
}
/** Whether a program here listens where the request points. */
function here(o: RequestOptions): boolean {
  const host = String(o.hostname ?? o.host ?? "localhost");
  try { return listenedHere(new URL(`https://${host.includes(":") ? `[${host}]` : host}:${Number(o.port ?? 443)}/`)); } catch { return false; }
}
let relayAt = 0, relayWas = false;
/** Whether the Net module's transport is the relay (asked at most every five seconds). */
function relayUp(): boolean {
  if (Date.now() - relayAt < 5000) return relayWas;
  try { relayWas = viaNet((n) => n.status()).transport === "relay"; } catch { relayWas = false; }
  relayAt = Date.now();
  return relayWas;
}
export function get(input: unknown, options?: unknown, cb?: (res: IncomingMessage) => void): HttpsRequest | ClientRequest {
  const req = request(input, options, cb);
  req.end();
  return req;
}

/** https.Server: an http.Server whose connections our TLS server wraps first (ALPN "http/1.1" unless told otherwise). */
export class Server extends HttpServer {
  readonly _tls: ServerTls;
  constructor(options?: TlsServerOptions | ((req: IncomingMessage, res: unknown) => void), listener?: (req: IncomingMessage, res: unknown) => void) {
    if (typeof options === "function") { listener = options; options = {}; }
    const o = options ?? {};
    super(o as never, listener as never);
    this._tls = new ServerTls(o, ["http/1.1"]);
  }
  override _connection(raw: Socket): void {
    this._tls.wrap(this, raw, (t) => { this.emit("secureConnection", t); this._serveSocket(t as unknown as Socket); });
  }
  addContext(hostname: string, context: SecureOptions | SecureContext): void { this._tls.addContext(hostname, context); }
  setSecureContext(options: SecureOptions): void { this._tls.setSecureContext(options); }
  getTicketKeys(): Buffer { return this._tls.getTicketKeys(); }
  setTicketKeys(keys: Uint8Array): void { this._tls.setTicketKeys(keys); }
}
export function createServer(options?: TlsServerOptions | ((req: IncomingMessage, res: unknown) => void), listener?: (req: IncomingMessage, res: unknown) => void): Server {
  return new Server(options, listener);
}

export function makeHttps(): Record<string, unknown> {
  return { Agent, globalAgent, request, get, Server, createServer };
}
