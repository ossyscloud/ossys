// The language model Angus talks to (ossys:model, ADR 0170): loaded by the Net module at the interface's first call, so
// that until then it costs a start nothing. It keeps where the model is (provider, address, model, the day's limit) and
// the key, and makes the requests: Configure sets the key and nothing gets it back; Angus gives a request's body and gets
// the answer's, and chooses neither the address, the path nor a header.
//
// The key: sealed in this browser's IndexedDB (`KEPT_DB`) by AES-GCM under a key that cannot be read out, as the
// tunnel's is (net-tunnel.ts), with the address as associated data, so that it opens for that address alone. It is
// opened for each request and is in no field between them. It goes into one header of a request to that address and
// nowhere else: not into a log, an error, a status or an answer (what a server writes back of it is blanked: `Blanked`).
// Redirects are refused, never followed. Log out deletes the database (forgetAccount in the page's account.ts).
//
// Beside it stands the record of what Angus did (ADR 0175): Angus adds a line before each thing it does, nothing changes one,
// and they are cleared only once the page has asked the user, which this module has it do.
//
// A model of OSSys Helper's (ADR 0201) is asked through net-helper-models.ts, which has the connection: nothing here applies to it but the limits.
//
// Three roads for the others: https: by the browser's fetch; https: to an address the WireGuard tunnel carries by the service Carrier
// (net-tunnel.ts's `carry`, told to follow nothing); http:, allowed only to this computer or a private network, by a
// stream of the relay helper's (`plainHttp`), so that a program here listening on the same port of 127.0.0.1 is never
// asked in its place, and the page's Content-Security-Policy stays as it is.
import { err, ok, type Caller, type ModelAnswer, type ModelAnswerImpl, type ModelAsking, type ModelChoice, type ModelEntry, type ModelFailure, type ModelProvider, type ModelReply, type ModelRequestImpl, type ModelRule, type ModelSettings, type NetError, type NetHttpHeader, type Result } from "@ossys/abi";
import type { NetPort } from "@ossys/kernel";
import type { Tunnel } from "./net-tunnel.ts";
import type { models } from "./net-helper-models.ts";
import { either, parseIp, type Endpoint, type StreamConn, type StreamEvents, type Transport } from "./net-types.ts";

const utf8 = new TextEncoder(), text = new TextDecoder();
export const KEPT_DB = "ossys-model";
/** Where the named providers are (each one's documentation, 29 Dec 2026). */
export const ADDRESSES: Partial<Record<ModelProvider, string>> = {
  openai: "https://api.openai.com/v1", anthropic: "https://api.anthropic.com/v1", openrouter: "https://openrouter.ai/api/v1",
};
const ANTHROPIC_VERSION = "2026-10-21";
/** How long a server may take to begin its answer. */
const HEAD_MS = 120_000;
const READ_MOST = 256 * 1024;
const KEY_MOST = 4096;
/** Bytes of a request, pictures and all: more than one call holds, so a long one comes in parts (`begin`, ADR 0185). */
const BODY_MOST = 6_000_000;

/** What is kept: the settings as they are, and the key sealed for the address. */
export interface Kept {
  provider: ModelProvider;
  address: string;
  model: string;
  /** The one for what is about programming, if it is another. */
  code?: string;
  dailyLimit: number;
  key: { by: CryptoKey; iv: Uint8Array<ArrayBuffer>; sealed: ArrayBuffer } | null;
}
export interface Store {
  load(): Promise<Kept | null>; save(k: Kept | null): Promise<void>;
  /** What the user changed of TICKS and RULES (undefined: nothing), as it was found. */
  loadChoices(): Promise<unknown>; saveChoices(c: Record<string, boolean | ModelAsking> | null): Promise<void>;
  /** The record: its lines below `before`, the newest first; one added, and those numbered up to `gone` let go. */
  lines(before: number, most: number): Promise<ModelEntry[]>; add(line: ModelEntry, gone: number): Promise<void>;
}
/** How many lines of the record are kept, how many are given at once, and how long a line's two parts may be. */
export const RECORD_MOST = 4000;
const RECORD_GIVEN = 200, WHAT_MOST = 1200, SENT_MOST = 200;
const NOTHING: Kept = { provider: "none", address: "", model: "", dailyLimit: 0, key: null };

/** What Angus may do (ADR 0171): each choice as it is shipped, and what it counts as where what the user chose cannot be read. */
const TICKS: Record<string, { shipped: boolean; safe: boolean }> = { "window-titles": { shipped: true, safe: false }, "confine-commands": { shipped: true, safe: true }, "inside-acts": { shipped: true, safe: false } };
/** When each kind of action asks first, as shipped (ADR 0179 has the reasons). What cannot be read is `always`. */
const RULES: Record<string, ModelAsking> = {
  "ask-look": "never", "ask-arrange": "never", "ask-close": "always", "ask-read": "once", "ask-write": "always", "ask-pages": "once", "ask-open-addresses": "always",
  "ask-open-reviewed": "never", "ask-open-others": "once", "ask-open-documents": "never", "ask-open-files": "once", "ask-commands": "once", "ask-try": "always", "ask-settings": "once",
};
const ASKINGS: readonly unknown[] = ["never", "once", "always"] satisfies ModelAsking[];

/** This browser's IndexedDB; in Node, which has none, nothing is kept beyond the module. */
export const browserStore: Store = {
  load: async () => ((await find("model")) as Kept | undefined) ?? null,
  save: (k) => put("model", k),
  loadChoices: () => find("choices"),
  saveChoices: (c) => put("choices", c),
  lines: (before, most) => (typeof indexedDB === "undefined" ? unkept.lines(before, most) : some(before, most)),
  add: async (line, gone) => {
    if (typeof indexedDB === "undefined") return unkept.add(line, gone);
    // (Both in one transaction: a clearing is the line that says so, and the others gone, or neither.)
    await inStore("readwrite", (s) => { if (gone > 0) s.delete(IDBKeyRange.bound(nameOf(0), nameOf(gone))); return s.put(line, nameOf(line.number)); }, true);
  },
};
/** The record in memory alone: Node's, and the tests'. */
export function memoryRecord(): Pick<Store, "lines" | "add"> {
  let all: ModelEntry[] = [];
  return {
    lines: async (before, most) => all.filter((l) => l.number < before).slice(-most).reverse(),
    add: async (line, gone) => { all = [...all.filter((l) => l.number > gone), line]; },
  };
}
const unkept = memoryRecord();
const nameOf = (n: number) => `record:${String(n).padStart(10, "0")}`;
/** The record's lines below a number, from the newest. (The database is not made by being looked in: `find`.) */
async function some(before: number, most: number): Promise<ModelEntry[]> {
  if (!((await indexedDB.databases?.()) ?? [{ name: KEPT_DB }]).some((d) => d.name === KEPT_DB)) return [];
  const found: ModelEntry[] = [];
  await inStore("readonly", (s) => {
    const r = s.openCursor(IDBKeyRange.bound(nameOf(0), nameOf(before), false, true), "prev");
    r.addEventListener("success", () => { if (r.result) { found.push(r.result.value as ModelEntry); if (found.length < most) r.result.continue(); } });
    return r;
  }, true);
  return found;
}
async function find(name: string): Promise<unknown> {
  // (Not made by being looked in: that it is there is what Log out goes by, to say that it forgets a key.)
  if (typeof indexedDB === "undefined" || !((await indexedDB.databases?.()) ?? [{ name: KEPT_DB }]).some((d) => d.name === KEPT_DB)) return undefined;
  return inStore("readonly", (s) => s.get(name) as IDBRequest<unknown>);
}
/** Keeps a record, or (null) deletes it, and the database with its last. */
async function put(name: string, value: unknown): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  if (value) { await inStore("readwrite", (s) => s.put(value, name)); return; }
  await inStore("readwrite", (s) => s.delete(name));
  if (await inStore("readonly", (s) => s.count())) return;
  await new Promise<void>((done, fail) => { const r = indexedDB.deleteDatabase(KEPT_DB); r.onsuccess = r.onblocked = () => done(); r.onerror = () => fail(r.error); });
}
/** `whole`: answered once the transaction is over (and, where it writes, what it wrote is on the disc), not the request. */
function inStore<T>(mode: IDBTransactionMode, act: (s: IDBObjectStore) => IDBRequest<T>, whole = false): Promise<T> {
  return new Promise((done, fail) => {
    const open = indexedDB.open(KEPT_DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore("kept");
    open.onerror = () => fail(open.error);
    open.onsuccess = () => {
      const db = open.result, t = db.transaction("kept", mode, whole ? { durability: "strict" } : undefined), r = act(t.objectStore("kept"));
      if (whole) {
        t.oncomplete = () => { done(r.result); db.close(); };
        t.onabort = () => { fail(t.error); db.close(); };
        return;
      }
      r.onsuccess = () => { done(r.result); db.close(); };
      r.onerror = () => { fail(r.error); db.close(); };
    };
  });
}

const nameable = (model: string) => model.length <= 300 && !/\p{Cc}/u.test(model);
const LOOP = Uint8Array.of(127, 0, 0, 1);
/** The address of a host that plain http: may be used to: this computer, or a private network, written as numbers (or `localhost`). Null for any other. */
function nearby(host: string): Uint8Array | null {
  const name = host.replace(/^\[|\]$/g, "").toLowerCase();
  const ip = name === "localhost" ? LOOP : parseIp(name);
  if (!ip) return null;
  const [a, b] = [ip[0]!, ip[1]!];
  if (ip.length === 4) return a === 127 || a === 10 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) ? ip : null;
  return ip.every((x, i) => x === (i === 15 ? 1 : 0)) || (a & 0xfe) === 0xfc || (a === 0xfe && (b & 0xc0) === 0x80) ? ip : null;
}

/** An address the user gave, as it is kept (no slash at its end); or what is wrong with it. */
export function checkAddress(given: string): Result<string, string> {
  let u: URL;
  try { u = new URL(given.trim()); } catch { return err("That is not a whole address: write it as https://... (or http://127.0.0.1:11434/v1 for a server on this computer)."); }
  if (u.protocol !== "https:" && u.protocol !== "http:") return err("The address must start with https:// (or http:// for a server on this computer or your own network).");
  if (u.username || u.password) return err("The address must not hold a name or a password: the key has a field of its own.");
  if (u.search || u.hash) return err("The address must end before any ? or #: a key does not belong in it.");
  if (u.protocol === "http:" && !nearby(u.hostname)) return err("Plain http:// is only for this computer (127.0.0.1) or an address of your own network, given in numbers (192.168.1.20): anywhere else the key and your words could be read on the way. Use https://.");
  return ok(`${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`);
}

// ---- What a server sends back ------------------------------------------------------------------------

/** A body as it arrives: the browser's reader, the Carrier's, or a stream's. */
interface Pieces { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): unknown }

/** `pieces` with each occurrence of `secret` replaced by "[key]", however the pieces fall. Only what may be its beginning is held back. */
export class Blanked implements Pieces {
  readonly #from: Pieces;
  readonly #secret: Uint8Array;
  #held = new Uint8Array(0);
  constructor(from: Pieces, secret: Uint8Array) { this.#from = from; this.#secret = secret; }
  async read(): Promise<{ done: boolean; value?: Uint8Array }> {
    for (;;) {
      const r = await this.#from.read();
      if (r.done || !r.value) { const rest = this.#held; this.#held = new Uint8Array(0); return rest.length ? { done: false, value: rest } : { done: true }; }
      const value = this.#take(r.value);
      if (value.length) return { done: false, value };
    }
  }
  #take(more: Uint8Array): Uint8Array {
    const s = this.#secret, all = new Uint8Array(this.#held.length + more.length);
    all.set(this.#held);
    all.set(more, this.#held.length);
    const out: Uint8Array[] = [];
    let from = 0, at = 0;
    for (; at < all.length; at++) {
      let n = 0;
      while (n < s.length && at + n < all.length && all[at + n] === s[n]) n++;
      if (n === s.length) { out.push(all.subarray(from, at), utf8.encode("[key]")); from = at + n; at = from - 1; }
      else if (n && at + n === all.length) break;
    }
    out.push(all.subarray(from, at));
    this.#held = all.slice(at);
    const joined = new Uint8Array(out.reduce((n, p) => n + p.length, 0));
    out.reduce((to, p) => { joined.set(p, to); return to + p.length; }, 0);
    return joined;
  }
  cancel() { this.#held = new Uint8Array(0); return this.#from.cancel(); }
}

class Answer implements ModelAnswerImpl {
  readonly #from: Pieces;
  #held: Uint8Array = new Uint8Array(0);
  constructor(from: Pieces) { this.#from = from; }
  async read(len: number, caller: Caller): Promise<Result<Uint8Array, ModelFailure>> {
    if (!this.#held.length) {
      let stop = () => {};
      const interrupted = new Promise<"intr">((done) => { stop = caller.onInterrupt(() => done("intr")); });
      try {
        const r = await Promise.race([this.#from.read(), interrupted]);
        if (r === "intr") return err("intr");
        if (!r.done && r.value) this.#held = r.value;
      } catch { return err("unreachable"); } finally { stop(); }
    }
    const out = this.#held.slice(0, Math.min(len, READ_MOST));
    this.#held = this.#held.subarray(out.length);
    return ok(out);
  }
  drop(): void { void Promise.resolve(this.#from.cancel()).catch(() => {}); }
}

interface Response0 { status: number; header(name: string): string | null; pieces: Pieces }

// ---- Plain HTTP by a stream ---------------------------------------------------------------------------

/** One HTTP/1.1 request on a connection of its own, closed after it. Throws where the connection breaks. */
export async function plainHttp(open: (to: Endpoint, events: StreamEvents) => Promise<Result<{ conn: StreamConn; local: Endpoint }, NetError>>, to: Endpoint, head: string, body: Uint8Array, signal: AbortSignal): Promise<Response0> {
  const came: Uint8Array[] = [];
  let ended = false, broken = false, wake = () => {}, conn: StreamConn | null = null;
  const something = () => new Promise<void>((r) => { wake = r; });
  const events: StreamEvents = {
    data: (b) => { came.push(b.slice()); wake(); }, eof: () => { ended = true; wake(); }, room: () => wake(),
    closed: (e) => { ended = true; broken ||= !!e; wake(); },
  };
  signal.addEventListener("abort", () => { broken = ended = true; came.length = 0; conn?.close(); wake(); });
  const r = await open(to, events);
  if (!r.ok) throw new Error(r.error);
  conn = r.value.conn;
  if (signal.aborted) { conn.close(); throw new Error("aborted"); }
  /** The next bytes to come, or null at the end. */
  const next = async (): Promise<Uint8Array | null> => {
    while (!came.length) { if (broken) throw new Error("the connection broke"); if (ended) return null; await something(); }
    const b = came.shift()!;
    conn!.grant(b.length);
    return b;
  };
  const headBytes = utf8.encode(head);
  for (const part of [headBytes, body]) {
    for (let at = 0; at < part.length;) {
      while (!conn.room()) { if (ended) throw new Error("the connection closed"); await something(); }
      const n = Math.min(conn.room(), part.length - at);
      conn.send(part.subarray(at, at + n));
      at += n;
    }
  }
  headBytes.fill(0);
  // What has come and not been used, as one run of bytes; `more` adds to it (false at the end).
  let held = new Uint8Array(0);
  const more = async () => {
    const b = await next();
    if (!b) return false;
    const all = new Uint8Array(held.length + b.length);
    all.set(held);
    all.set(b, held.length);
    held = all;
    return true;
  };
  const line = async (): Promise<string> => {
    for (;;) {
      const at = held.indexOf(10);
      if (at >= 0) { const l = text.decode(held.subarray(0, at)).replace(/\r$/, ""); held = held.slice(at + 1); return l; }
      if (held.length > 65536 || !(await more())) throw new Error("not an HTTP answer");
    }
  };
  let status: number;
  const headers = new Map<string, string>();
  do {
    status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(await line())?.[1]);
    if (!status) throw new Error("not an HTTP answer");
    headers.clear();
    for (let l = await line(); l; l = await line()) { const at = l.indexOf(":"); if (at > 0) headers.set(l.slice(0, at).trim().toLowerCase(), l.slice(at + 1).trim()); }
  } while (status < 200);
  const chunked = /chunked/i.test(headers.get("transfer-encoding") ?? "");
  let left = chunked ? 0 : headers.has("content-length") ? Number(headers.get("content-length")) : Infinity, first = true, done = false;
  const pieces: Pieces = {
    async read() {
      if (chunked && !left && !done) {
        if (!first) await line();
        first = false;
        left = parseInt(await line(), 16);
        if (!(left >= 0)) throw new Error("not a chunk");
        done = !left;
      }
      if (done || !left || (!held.length && !(await more()))) {
        // (Cut short: fewer bytes than were promised.)
        if (!done && left && left !== Infinity) throw new Error("the answer was cut short");
        conn!.close();
        return { done: true };
      }
      const value = held.slice(0, Math.min(held.length, left));
      held = held.slice(value.length);
      left -= value.length;
      return { done: false, value };
    },
    cancel() { broken = ended = true; came.length = 0; conn!.close(); wake(); },
  };
  return { status, header: (n) => headers.get(n) ?? null, pieces };
}

// ---- The interface's work ------------------------------------------------------------------------------

type HelperModels = ReturnType<typeof models>;

/** What this needs of the Net module. */
export interface ModelNet {
  /** OSSys Helper's models, on this computer (net-helper.ts, loaded only for this). */
  helperModels?(): Promise<HelperModels>;
  readonly config: { mode: string };
  readonly tunnel: Tunnel | null;
  /** A relay on the user's own computer (OSSys Helper, or ossys-netd), never the site's; null with none to be had. */
  nearRelay(): Promise<Pick<Transport, "openStream"> | null>;
  refresh(): void;
  resolve(name: string, family: number): Promise<Result<Uint8Array[], NetError>>;
  readonly changing: AbortSignal | null;
  road(url: string): Promise<{ road: "browser" | "service" | "refused"; change: AbortSignal | null }>;
}

/** `sure`: has the page ask the user whether the record is to be cleared (an error, in words, where it cannot). */
export function control(net: ModelNet, port: NetPort | undefined, log: (m: string) => void, store: Store = browserStore, sure: (caller: Caller) => Promise<Result<boolean, string>> = async () => err("There is no screen to ask on.")) {
  let held: Promise<Kept | "unreadable"> | null = null;
  const kept = () => (held ??= store.load().then((k) => k ?? NOTHING, () => "unreadable" as const));
  const keep = async (k: Kept | null) => { await store.save(k); held = Promise.resolve(k ?? NOTHING); };

  /** The key, opened for the address it was set with; null with none. */
  const open = async (k: Kept): Promise<Uint8Array | null> =>
    k.key && new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: k.key.iv, additionalData: utf8.encode(k.address) }, k.key.by, k.key.sealed));

  /** Makes one request to `path` below the address set, with the key. */
  const request = async (method: "GET" | "POST", path: (k: Kept) => string, bodyFor: (k: Kept) => Uint8Array, caller: Caller): Promise<Result<ModelReply, ModelFailure>> => {
    const k = await kept();
    if (k === "unreadable") return err("unreadable");
    if (k.provider === "none" || k.provider === "inside") return err("off");
    if (!k.key && k.provider !== "compatible" && k.provider !== "helper") return err("no-key");
    net.refresh();
    if (!port || net.config.mode === "Off") return err("network-off");
    const body = bodyFor(k);
    if (body.length > BODY_MOST) return err("too-large");
    if (k.provider === "helper") {
      // (By the app on this computer or not at all: never by any other road.)
      const it = await net.helperModels?.();
      const r = it ? await (method === "GET" ? it.list(caller) : it.ask(body, caller)) : "not-paired";
      return typeof r === "string" ? err(r) : ok({ status: r.status, retryAfter: 0, body: new Answer(r.pieces) as unknown as ModelAnswer });
    }
    let secret: Uint8Array | null;
    try { secret = await open(k); } catch { return err("unreadable"); }
    const url = new URL(k.address + path(k));
    const key = secret ? text.decode(secret) : "";
    const headers: [string, string][] = [["Content-Type", "application/json"],
      ...(k.provider === "anthropic" ? [["anthropic-version", ANTHROPIC_VERSION], ["anthropic-dangerous-direct-browser-access", "true"]] as [string, string][] : []),
      ...(!key ? [] : k.provider === "anthropic" ? [["x-api-key", key]] as [string, string][] : [["Authorization", `Bearer ${key}`]] as [string, string][])];
    const abort = new AbortController();
    let why: ModelFailure = "unreachable";
    const timer = setTimeout(() => { why = "timed-out"; abort.abort(); }, HEAD_MS);
    const stop = caller.onInterrupt(() => { why = "intr"; abort.abort(); });
    try {
      const r = await (url.protocol === "http:" ? near(url, method, headers, body, abort.signal) : far(url, method, headers, body, abort, caller));
      if (typeof r === "string") return err(r);
      if ((r.status >= 300 && r.status < 400) || r.status === 0) {
        void r.pieces.cancel();
        log(`model: ${url.host} answered with a redirect, which is not followed`);
        return err("redirected");
      }
      // (What a server says to a key it refuses may quote the key, or part of it: only one thing it may say is passed on.)
      const pieces = r.status === 401 ? await refusal(r.pieces) : secret?.length ? new Blanked(r.pieces, secret) : r.pieces;
      secret = null;
      const after = r.header("retry-after") ?? "", wait = /^\d+$/.test(after) ? Number(after) : Math.ceil((Date.parse(after) - Date.now()) / 1000);
      return ok({ status: r.status, retryAfter: wait > 0 ? Math.min(wait, 86_400) : 0, body: new Answer(pieces) as unknown as ModelAnswer });
    } catch {
      // (Never the error's own words: a browser's may quote a header.)
      if (!abort.signal.aborted) log(`model: the request to ${url.host} failed`);
      return err(abort.signal.aborted ? why : "unreachable");
    } finally {
      clearTimeout(timer);
      stop();
    }
  };

  /** https:, by the browser, or by the service Carrier where the tunnel carries the address. */
  const far = async (url: URL, method: string, headers: [string, string][], body: Uint8Array, abort: AbortController, caller: Caller): Promise<Response0 | ModelFailure> => {
    const { road, change } = net.tunnel ? await net.road(url.href) : { road: "browser", change: null };
    if (road === "refused") return "unreachable";
    if (road === "service") {
      const c = await net.tunnel!.carry({ method, url: url.href, headers: headers.map(([name, value]): NetHttpHeader => ({ name, value })), body: new Uint8Array(0), timeoutMs: HEAD_MS }, body, caller, false);
      if (!c.ok) return c.error === "intr" || c.error === "timed-out" ? c.error : "unreachable";
      const { status, headers: h, reader } = c.value;
      return { status, header: (n) => h.find((x) => x.name === n)?.value ?? null, pieces: reader as unknown as Pieces };
    }
    const r = await port!.fetch(url.href, {
      method, headers, body: method === "GET" ? undefined : new Uint8Array(body), signal: either(abort.signal, change),
      redirect: "manual", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer",
    });
    const reader = r.body?.getReader();
    return { status: r.type === "opaqueredirect" ? 0 : r.status, header: (n) => r.headers.get(n), pieces: { read: async () => (await reader?.read()) ?? { done: true }, cancel: () => { abort.abort(); return reader?.cancel(); } } };
  };

  /** http: to this computer or a private network: by the relay helper on this computer (or the tunnel, to an address it carries), never the site's relay, whose own machine 127.0.0.1 would be. */
  const near = async (url: URL, method: string, headers: [string, string][], body: Uint8Array, signal: AbortSignal): Promise<Response0 | ModelFailure> => {
    const ip = nearby(url.hostname);
    if (!ip) return "unreachable";
    let by: Pick<Transport, "openStream"> | null = net.tunnel?.on && net.tunnel.routes(ip) ? net.tunnel : null;
    if (!by) {
      const relay = await net.nearRelay();
      if (!relay) return "needs-helper";
      by = net.tunnel?.routes(ip) ? net.tunnel : relay; // (a tunnel may have come to carry it meanwhile)
    }
    const head = `${method} ${url.pathname}${url.search} HTTP/1.1\r\nHost: ${url.host}\r\nConnection: close\r\nAccept: */*\r\n${headers.map(([n, v]) => `${n}: ${v}\r\n`).join("")}${method === "GET" ? "" : `Content-Length: ${body.length}\r\n`}\r\n`;
    return plainHttp((to, events) => by.openStream(to, events), { ip, port: Number(url.port) || 80 }, head, method === "GET" ? new Uint8Array(0) : body, either(signal, net.changing));
  };

  const status = async (): Promise<ModelSettings> => {
    const k = await kept();
    const { provider, address, model, dailyLimit, key } = k === "unreadable" ? NOTHING : k;
    return { provider, address, model, hasKey: !!key, dailyLimit };
  };
  /** What was last set here, as it was kept. */
  let changed: { to: Record<string, boolean | ModelAsking> | null } | null = null;
  /** The user's choices, all of them: each the safe one where what is kept could not be read. */
  const chosen = async (): Promise<{ ticks: ModelChoice[]; rules: ModelRule[] }> => {
    let kept: unknown, readable = true;
    try { kept = changed ? changed.to : await store.loadChoices(); } catch { readable = false; }
    if (kept !== undefined && kept !== null && (typeof kept !== "object" || Array.isArray(kept))) readable = false;
    const own = (readable && kept ? kept : {}) as Record<string, unknown>;
    const at = (name: string, shipped: unknown) => (!readable ? undefined : Object.hasOwn(own, name) ? own[name] : shipped);
    return {
      ticks: Object.entries(TICKS).map(([name, c]) => { const v = at(name, c.shipped); return { name, on: typeof v === "boolean" ? v : c.safe }; }),
      // (Before ADR 0179 a rule was a tick, "ask me before": one taken away stays away, and one that was set is as shipped now.)
      rules: Object.entries(RULES).map(([name, shipped]) => { const v = at(name, shipped); return { name, asking: v === false ? "never" : v === true ? shipped : ASKINGS.includes(v) ? (v as ModelAsking) : "always" }; }),
    };
  };
  /** Keeps one of them, and of all only what is not as shipped. */
  const choose = async (name: string, to: boolean | ModelAsking): Promise<Result<void, string>> => {
    const { ticks, rules } = await chosen();
    const all = [...ticks.map((c): [string, boolean | ModelAsking] => [c.name, c.on]), ...rules.map((r): [string, boolean | ModelAsking] => [r.name, r.asking])]
      .map(([n, v]): [string, boolean | ModelAsking] => [n, n === name ? to : v]).filter(([n, v]) => v !== (TICKS[n]?.shipped ?? RULES[n]));
    const kept = all.length ? Object.fromEntries(all) : null;
    try { await store.saveChoices(kept); changed = { to: kept }; } catch { return err("This browser would not keep it (its storage may be full or turned off)."); }
    return ok(undefined);
  };
  // The record. One line at a time, each with the number after the last's.
  const UNKEPT = "This browser would not keep the record (its storage may be full or turned off).";
  let last: number | null = null, turn: Promise<unknown> = Promise.resolve();
  const add = (answer: string, what: string, sent: string, clear = false): Promise<Result<void, string>> => {
    const done = turn.then(async () => {
      try {
        last ??= (await store.lines(2 ** 32 - 1, 1))[0]?.number ?? 0;
        const number = last + 1;
        await store.add({ number, at: Math.floor(Date.now() / 1000), answer, what: what.slice(0, WHAT_MOST).toWellFormed(), sent: sent.slice(0, SENT_MOST).toWellFormed() }, clear ? last : number - RECORD_MOST);
        last = number;
        return ok(undefined);
      } catch { last = null; return err(UNKEPT); }
    });
    turn = done;
    return done;
  };
  const asking = (k: Kept) => (k.provider === "anthropic" ? "/messages" : "/chat/completions");
  return {
    status,
    async set(provider: ModelProvider, address: string, model: string, dailyLimit: number, key: Uint8Array): Promise<Result<void, string>> {
      const old = await kept(), had = old === "unreadable" ? NOTHING : old;
      const secret = utf8.encode(text.decode(key).trim());
      key.fill(0);
      try {
        const at = provider === "compatible" ? checkAddress(address) : ok(ADDRESSES[provider] ?? "");
        if (!at.ok) return at;
        const name = model.trim();
        if (!nameable(name)) return err("That is not a model's name.");
        if (secret.length > KEY_MOST || secret.some((b) => b < 0x21 || b > 0x7e)) return err("That is not a key: a key has no spaces, line ends or letters outside plain English.");
        if (secret.length && secret.length < 8) return err("That is too short to be a key.");
        let shut = had.address === at.value && at.value ? had.key : null;
        if (secret.length && at.value) {
          const by = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]), iv = crypto.getRandomValues(new Uint8Array(12));
          shut = { by, iv, sealed: await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: utf8.encode(at.value) }, by, secret) };
        }
        await keep(provider === "none" ? null : { provider, address: at.value, model: name, ...(had.code && had.provider === provider && had.address === at.value ? { code: had.code } : {}), dailyLimit, key: shut });
        return ok(undefined);
      } catch {
        return err("This browser would not keep it (its storage may be full or turned off).");
      } finally {
        secret.fill(0);
      }
    },
    codeModel: async (): Promise<string> => { const k = await kept(); return k === "unreadable" ? "" : k.code ?? ""; },
    async setCodeModel(model: string): Promise<Result<void, string>> {
      const k = await kept(), code = model.trim();
      if (k === "unreadable" || k.provider === "none" || k.provider === "inside") return err("Choose the model that answers first.");
      if (!nameable(code)) return err("That is not a model's name.");
      try { await keep({ ...k, code: code === k.model ? "" : code }); return ok(undefined); } catch { return err("This browser would not keep it (its storage may be full or turned off)."); }
    },
    // (The choices stay: turning Angus off and on again does not make it freer than the user left it.)
    forget: () => keep(null),
    choices: async (): Promise<ModelChoice[]> => { const { ticks, rules } = await chosen(); return [...ticks, ...rules.map((r) => ({ name: r.name, on: r.asking !== "never" }))]; },
    async setChoice(name: string, on: boolean): Promise<Result<void, string>> {
      if (Object.hasOwn(TICKS, name)) return choose(name, on);
      return Object.hasOwn(RULES, name) ? choose(name, !on ? "never" : RULES[name] === "never" ? "once" : RULES[name]!) : err("There is no such choice.");
    },
    rules: async (): Promise<ModelRule[]> => (await chosen()).rules,
    setRule: async (name: string, asking: ModelAsking): Promise<Result<void, string>> => (Object.hasOwn(RULES, name) ? choose(name, asking) : err("There is no such choice.")),
    // (The module's own word is not the caller's to use.)
    note: async (answer: string, what: string, sent: string) => (/^[a-z]{1,12}$/.test(answer) && answer !== "cleared" ? add(answer, what, sent) : err("That is not a word of the record's.")),
    async recorded(before: number, most: number): Promise<Result<ModelEntry[], string>> {
      await turn;
      try { return ok(most ? await store.lines(before || 2 ** 32 - 1, Math.min(most, RECORD_GIVEN)) : []); } catch { return err("The record could not be read."); }
    },
    async clearRecord(caller: Caller): Promise<Result<boolean, string>> {
      const said = await sure(caller);
      if (!said.ok || !said.value) return said;
      const done = await add("cleared", "The record was cleared", "", true);
      return done.ok ? ok(true) : done;
    },
    models: (caller: Caller) => request("GET", (k) => (k.provider === "anthropic" ? "/models?limit=1000" : "/models"), () => new Uint8Array(0), caller),
    test: (caller: Caller) => request("POST", asking, (k) => utf8.encode(JSON.stringify({ model: k.model, messages: [{ role: "user", content: "Say OK." }], ...(k.provider === "anthropic" ? { max_tokens: 64 } : {}), ...(k.provider === "openai" ? { store: false } : {}) })), caller),
    ask: (body: Uint8Array, caller: Caller) => request("POST", asking, () => body, caller),
    /** For the command ask: OSSys Helper's model, and no other provider's. */
    local: {
      async model(): Promise<string> { const k = await kept(); return k !== "unreadable" && k.provider === "helper" ? k.model : ""; },
      async ask(body: Uint8Array, caller: Caller) { const k = await kept(); return k !== "unreadable" && k.provider === "helper" ? request("POST", asking, () => body, caller) : err("off" as const); },
    },
    begin: (): ModelRequestImpl => {
      let parts: Uint8Array[] = [], size = 0;
      return {
        async add(part: Uint8Array): Promise<Result<void, ModelFailure>> {
          if ((size += part.length) > BODY_MOST) { parts = []; return err("too-large"); }
          parts.push(part.slice());
          return ok(undefined);
        },
        async ask(caller: Caller) {
          if (size > BODY_MOST) return err("too-large");
          const body = new Uint8Array(size);
          parts.reduce((at, p) => { body.set(p, at); return at + p.length; }, 0);
          parts = [];
          size = 0;
          return body.length ? request("POST", asking, () => body, caller) : err("too-large");
        },
        drop() { parts = []; },
      };
    },
  };
}

/** What is passed on of a server's answer to a key it does not take: whether it is the browser it refuses, and nothing else. */
async function refusal(from: Pieces): Promise<Pieces> {
  let said = "";
  try { while (said.length < 4096) { const r = await from.read(); if (r.done) break; said += text.decode(r.value); } } catch { /* what came is enough */ }
  void from.cancel();
  let left: Uint8Array | null = said.includes("CORS requests are not allowed") ? utf8.encode('{"error":{"code":"browser_not_allowed"}}') : null;
  return { read: async () => { const value = left; left = null; return value ? { done: false, value } : { done: true }; }, cancel: () => { left = null; } };
}
