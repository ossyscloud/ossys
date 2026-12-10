// ossys: the system API for programs on QuickJS (/bin/qjs), which is how TypeScript
// applications run.
//
//     import * as ossys from "ossys";
//     const env = ossys.lookup("ossys:system/env@1");
//     console.log(env.get("HOME"));
//
// `lookup` gives a handle on an interface a loaded module exports. Calling a method on a handle
// makes an interface call into the kernel and waits for the answer. A method declared in WIT
// as returning result<T, E> returns T, or throws an OssysError carrying E. Handles are closed
// with drop(). Names are the interface's, in camelCase: descriptor.read-dir is readDir().
//
// The wire format mirrors packages/abi/src/codec.ts byte for byte (little-endian, packed), and
// is driven by the descriptions in abi.ts, which are generated from the WIT files.
import * as native from "ossys:native";
import { FsOpenFlags, INTERFACES, KernelStartOptions, type FsDescriptor, type Handle, type InterfaceMap, type KernelChild, type NetWebsocket, type NetWebsocketInfo } from "ossys/abi";

export * from "ossys/abi";

const STATUS = ["ok", "bad-handle", "revoked", "no-such-method", "wrong-type", "bad-message", "too-large", "fault"];

/** An interface method reported a failure: `code` is the error it returned (e.g. "noent"). */
export class OssysError extends Error {
  code: string;
  constructor(code: unknown, method = "") {
    super(method ? `${method}: ${String(code)}` : String(code));
    this.name = "OssysError";
    this.code = String(code);
  }
}

/** A call did not reach its method, or the module failed: `status` says which ("revoked", "bad-handle", "fault", ...). */
export class CallError extends Error {
  status: string;
  constructor(status: string, detail = "") {
    super(detail ? `${status}: ${detail}` : status);
    this.name = "CallError";
    this.status = status;
  }
}

// ---- Descriptions ------------------------------------------------------------------------------

type T = string | number;
type Entry = [kind: string, a?: unknown, b?: unknown];
type FuncDesc = [wit: string, params: T[], result: T | null];
interface Desc { types: Entry[]; funcs: Record<string, FuncDesc>; resources: Record<string, Record<string, FuncDesc>> }

const parsed = new Map<string, Desc>();
function describe(id: string): Desc | undefined {
  let d = parsed.get(id);
  if (!d && INTERFACES[id]) parsed.set(id, (d = JSON.parse(INTERFACES[id]) as Desc));
  return d;
}

// ---- The wire ----------------------------------------------------------------------------------

const utf8 = { encode: (s: string) => native.encode(s), decode: (b: Uint8Array) => native.decode(b) };
let out = new Uint8Array(4096);
let view = new DataView(out.buffer);
let used = 0;
function room(n: number): number {
  if (used + n > out.length) {
    const bigger = new Uint8Array(Math.max(out.length * 2, used + n));
    bigger.set(out.subarray(0, used));
    out = bigger;
    view = new DataView(out.buffer);
  }
  const at = used;
  used += n;
  return at;
}
function bytes(data: Uint8Array): void {
  view.setUint32(room(4), data.length, true);
  out.set(data, room(data.length));
}

function encode(d: Desc, t: T, value: unknown): void {
  if (typeof t === "string") {
    switch (t) {
      case "bool": out[room(1)] = value ? 1 : 0; return;
      case "string": bytes(utf8.encode(String(value))); return;
      case "char": view.setUint32(room(4), String(value).codePointAt(0) ?? 0, true); return;
      case "u8": case "s8": view.setUint8(room(1), Number(value) & 0xff); return;
      case "u16": case "s16": view.setUint16(room(2), Number(value) & 0xffff, true); return;
      case "u32": view.setUint32(room(4), Number(value), true); return;
      case "s32": view.setInt32(room(4), Number(value), true); return;
      case "u64": view.setBigUint64(room(8), BigInt(value as number), true); return;
      case "s64": view.setBigInt64(room(8), BigInt(value as number), true); return;
      case "f32": view.setFloat32(room(4), Number(value), true); return;
      case "f64": view.setFloat64(room(8), Number(value), true); return;
    }
    throw new TypeError(`unknown type ${t}`);
  }
  const [kind, a, b] = d.types[t]!;
  switch (kind) {
    case "list":
      if (a === "u8") { bytes(value as Uint8Array); return; }
      view.setUint32(room(4), (value as unknown[]).length, true);
      for (const item of value as unknown[]) encode(d, a as T, item);
      return;
    case "option":
      if (value === undefined || value === null) { out[room(1)] = 0; return; }
      out[room(1)] = 1;
      encode(d, a as T, value);
      return;
    case "result": {
      const r = value as { ok: boolean; value?: unknown; error?: unknown };
      out[room(1)] = r.ok ? 0 : 1;
      const inner = (r.ok ? a : b) as T | null;
      if (inner !== null) encode(d, inner, r.ok ? r.value : r.error);
      return;
    }
    case "tuple": (a as T[]).forEach((inner, i) => encode(d, inner, (value as unknown[])[i])); return;
    case "record": for (const [name, inner] of a as [string, T][]) encode(d, inner, (value as Record<string, unknown>)[name]); return;
    case "enum": {
      const index = (a as string[]).indexOf(value as string);
      if (index < 0) throw new TypeError(`${String(value)} is not one of ${(a as string[]).join(", ")}`);
      if ((a as string[]).length > 256) view.setUint32(room(4), index, true); else out[room(1)] = index;
      return;
    }
    case "flags": view.setUint32(room(4), Number(value), true); return;
    case "own": case "borrow": {
      const h = value as Stub;
      if (!(h instanceof Stub) || h.handle === null) throw new TypeError("expected an open OSSys handle");
      view.setUint32(room(4), h.handle, true);
      if (kind === "own") h.handle = null; // it moves to the receiver
      return;
    }
  }
  throw new TypeError(`unknown type ${kind}`);
}

let reply: Uint8Array = new Uint8Array(0);
let rview: DataView = new DataView(reply.buffer);
let pos = 0;
function take(n: number): number {
  if (pos + n > reply.length) throw new CallError("bad-message", "the reply is truncated");
  const at = pos;
  pos += n;
  return at;
}

function decode(d: Desc, t: T): unknown {
  if (typeof t === "string") {
    switch (t) {
      case "bool": return reply[take(1)] !== 0;
      case "string": { const n = rview.getUint32(take(4), true); const at = take(n); return utf8.decode(reply.subarray(at, at + n)); }
      case "char": return String.fromCodePoint(rview.getUint32(take(4), true));
      case "u8": return rview.getUint8(take(1));
      case "s8": return rview.getInt8(take(1));
      case "u16": return rview.getUint16(take(2), true);
      case "s16": return rview.getInt16(take(2), true);
      case "u32": return rview.getUint32(take(4), true);
      case "s32": return rview.getInt32(take(4), true);
      case "u64": return Number(rview.getBigUint64(take(8), true));
      case "s64": return Number(rview.getBigInt64(take(8), true));
      case "f32": return rview.getFloat32(take(4), true);
      case "f64": return rview.getFloat64(take(8), true);
    }
    throw new TypeError(`unknown type ${t}`);
  }
  const [kind, a, b] = d.types[t]!;
  switch (kind) {
    case "list": {
      const n = rview.getUint32(take(4), true);
      if (a === "u8") { const at = take(n); return reply.slice(at, at + n); }
      const items: unknown[] = [];
      for (let i = 0; i < n; i++) items.push(decode(d, a as T));
      return items;
    }
    case "option": return reply[take(1)] ? decode(d, a as T) : undefined;
    case "result": {
      const ok = reply[take(1)] === 0;
      const inner = (ok ? a : b) as T | null;
      const value = inner === null ? undefined : decode(d, inner);
      return ok ? { ok, value } : { ok, error: value };
    }
    case "tuple": return (a as T[]).map((inner) => decode(d, inner));
    case "record": {
      const record: Record<string, unknown> = {};
      for (const [name, inner] of a as [string, T][]) record[name] = decode(d, inner);
      return record;
    }
    case "enum": {
      const index = (a as string[]).length > 256 ? rview.getUint32(take(4), true) : reply[take(1)]!;
      return (a as string[])[index];
    }
    case "flags": return rview.getUint32(take(4), true);
    case "own": case "borrow": return wrap(a as string, rview.getUint32(take(4), true));
  }
  throw new TypeError(`unknown type ${kind}`);
}

// ---- Calls and handles -------------------------------------------------------------------------

const CORE = Object.keys(INTERFACES).find((id) => id.startsWith("ossys:kernel/core@"))!;
/** The kernel core is handle 0, and its methods have fixed numbers, in the order they are declared. */
const CORE_IDS = { lookup: 1, bind: 2, close: 3 };
const bound = new Map<string, number>();

function invoke(d: Desc, method: number, handle: number, name: string, f: FuncDesc, args: unknown[]): unknown {
  const [, params, result] = f;
  if (args.length > params.length) throw new TypeError(`${name}() takes ${params.length} arguments, ${args.length} given`);
  used = 0;
  for (let i = 0; i < params.length; i++) encode(d, params[i]!, args[i]);
  const [status, data] = native.call(method, handle, out.subarray(0, used));
  if (status !== 0) throw new CallError(STATUS[status] ?? "fault", utf8.decode(data));
  if (result === null) return undefined;
  reply = data;
  rview = new DataView(data.buffer, data.byteOffset, data.byteLength);
  pos = 0;
  const value = decode(d, result);
  // A result<T, E> at the top becomes "return T or throw".
  if (typeof result === "number" && d.types[result]![0] === "result") {
    const r = value as { ok: boolean; value?: unknown; error?: unknown };
    if (!r.ok) throw new OssysError(r.error, name);
    return r.value;
  }
  return value;
}

/** What every handle is: the handle's number (null once closed or given away) and what it is a handle on. */
class Stub implements Handle {
  handle: number | null;
  declare readonly kind: string;
  constructor(handle: number) { this.handle = handle; }
  /** Lets go of the handle: what it stands for is closed if this was the last. Safe to call twice. */
  drop(): void {
    if (this.handle === null || this.handle === 0) return;
    const number = this.handle;
    this.handle = null;
    const core = describe(CORE)!;
    invoke(core, CORE_IDS.close, 0, "close", core.funcs.close!, [number]);
  }
}

const classes = new Map<string, new (handle: number) => Stub>();
/** The class of handles of one kind ("ns:pkg/iface@x.y.z" or "...#resource"), its methods made from the description. */
function classOf(kind: string): new (handle: number) => Stub {
  let made = classes.get(kind);
  if (made) return made;
  const [iface, resource] = kind.split("#") as [string, string | undefined];
  const d = describe(iface);
  const methods = (resource ? d?.resources[resource] : d?.funcs) ?? {};
  made = class extends Stub {};
  Object.defineProperty(made.prototype, "kind", { value: kind });
  for (const [name, f] of Object.entries(methods)) {
    const witName = resource ? `${resource}.${f[0]}` : f[0];
    const key = `${iface} ${witName}`;
    Object.defineProperty(made.prototype, name, {
      value(this: Stub, ...args: unknown[]) {
        if (this.handle === null) throw new TypeError("this handle has been closed or given away");
        let id = bound.get(key);
        if (id === undefined) {
          const core = describe(CORE)!;
          try { id = invoke(core, CORE_IDS.bind, 0, "bind", core.funcs.bind!, [iface, witName]) as number; } catch (e) {
            if (e instanceof OssysError) throw new CallError("no-such-method", key);
            throw e;
          }
          bound.set(key, id);
        }
        return invoke(d!, id, this.handle, name, f, args);
      },
    });
  }
  classes.set(kind, made);
  return made;
}
const wrap = (kind: string, handle: number): Stub => new (classOf(kind))(handle);

const version = (id: string) => (id.split("@")[1] ?? "").split(".").map(Number);
/** Whether interface id `have` meets a request for `want`: the same major, and at least the minor and patch asked for. */
function satisfies(have: string, want: string): boolean {
  if (have.split("@")[0] !== want.split("@")[0]) return false;
  if (!want.includes("@")) return true;
  const [hM = 0, hm = 0, hp = 0] = version(have), [wM = 0, wm = 0, wp = 0] = version(want);
  return hM === wM && (hm > wm || (hm === wm && hp >= wp));
}

/**
 * Finds the newest loaded implementation of an interface, e.g. "ossys:fs/fileswitch@0.3", and
 * gives a handle on it. Throws an OssysError if nothing provides it or it is not allowed.
 */
export function lookup<K extends keyof InterfaceMap>(name: K): InterfaceMap[K] {
  const known = Object.keys(INTERFACES).filter((id) => satisfies(id, name)).sort((a, b) => {
    const va = version(a), vb = version(b);
    return (vb[0]! - va[0]!) || (vb[1]! - va[1]!) || (vb[2]! - va[2]!);
  })[0];
  if (!known) throw new OssysError("not-found", `no bindings for ${name}`);
  const core = describe(CORE)!;
  const service = invoke(core, CORE_IDS.lookup, 0, `lookup of ${name}`, core.funcs.lookup!, [name]) as Stub;
  return wrap(known, service.handle!) as unknown as InterfaceMap[K];
}

/**
 * The handle behind an open file descriptor, for passing to an interface method that takes a
 * descriptor. The file keeps ownership: pass it where the interface borrows, and do not drop() it.
 */
export function handleOf(fd: number): FsDescriptor {
  const handle = native.fdHandle(fd);
  if (handle < 0) throw new OssysError("badf", "handleOf");
  return wrap(`${Object.keys(INTERFACES).find((id) => id.startsWith("ossys:fs/types@"))!}#descriptor`, handle) as unknown as FsDescriptor;
}

/**
 * Starts a program by its path, without a fork (the kernel reads it and follows a "#!" line):
 * `argv[0]` is a path, or a name in /bin. Its input and output are /dev/null unless `stdio`
 * gives three descriptors (which move to it); its environment is the system variables. With
 * `newSession` it leads a session and process group of its own. Gives the child: pid(), wait(),
 * kill(signal), and drop() when it is no longer of interest. Throws an OssysError ("not-found").
 */
export function start(argv: string[], options: { cwd?: string; newSession?: boolean; stdio?: FsDescriptor[]; env?: [string, string][] } = {}): KernelChild {
  const name = argv[0] ?? "";
  let stdio = options.stdio;
  if (!stdio) {
    const root = lookup("ossys:fs/fileswitch@0.3").root();
    try { stdio = [FsOpenFlags.read, FsOpenFlags.write, FsOpenFlags.write].map((how) => root.openAt("dev/null", how, 0)); } finally { root.drop(); }
  }
  return lookup("ossys:kernel/process@0.3").start(name.includes("/") ? name : `/bin/${name}`, argv, options.env, options.cwd ?? "/home", stdio, [], options.newSession ? KernelStartOptions.newSession : 0);
}

/** What a WebSocket's waits do when a signal comes (OssysError "intr"): the wait goes on. */
function again<T>(call: () => T): T {
  for (;;) {
    try { return call(); } catch (e) { if (!(e instanceof OssysError && e.code === "intr")) throw e; }
  }
}

/**
 * A WebSocket (net 0.5.0), named as the browser's are, but with waits that block, as every call here
 * does: the constructor returns once it is open (or throws an OssysError: "connection-refused", "timed-out",
 * "not-supported" for headers without the ossys-netd helper), send() waits for room, receive() for a message.
 *
 *     const ws = new ossys.WebSocket("wss://echo.example/", ["chat"]);
 *     ws.send("hello");
 *     for (const message of ws) console.log(message);   // until it closes
 */
export class WebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly url: string;
  /** The handle on the Net module's WebSocket (its methods are the interface's). */
  readonly handle: NetWebsocket;

  constructor(url: string, protocols: string | string[] = [], options: { headers?: Record<string, string> | [string, string][]; timeoutMs?: number } = {}) {
    const pairs = Array.isArray(options.headers) ? options.headers : Object.entries(options.headers ?? {});
    const offered = typeof protocols === "string" ? [protocols] : protocols;
    const net = lookup("ossys:net/network@0.5");
    try {
      this.handle = again(() => net.websocketOpen(url, offered, pairs.map(([name, value]) => ({ name, value })), options.timeoutMs ?? 0));
    } finally {
      net.drop();
    }
    this.url = url;
  }

  info(): NetWebsocketInfo { return this.handle.info(); }
  get readyState(): number { return ["connecting", "open", "closing", "closed"].indexOf(this.info().state); }
  get protocol(): string { return this.info().protocol; }
  get extensions(): string { return this.info().extensions; }
  get bufferedAmount(): number { return this.info().buffered; }
  get closeCode(): number { return this.info().closeCode; }
  get closeReason(): string { return this.info().closeReason; }

  /** Sends a string as a text message, bytes as a binary one, waiting for room (up to `timeoutMs`: an OssysError "again" then). */
  send(data: string | Uint8Array | ArrayBuffer, timeoutMs = -1): void {
    const binary = typeof data !== "string";
    const bytes = typeof data === "string" ? utf8.encode(data) : data instanceof Uint8Array ? data : new Uint8Array(data);
    const piece = 768 * 1024;
    for (let at = 0; at === 0 || at < bytes.length; at += piece) {
      const more = at + piece < bytes.length;
      again(() => this.handle.send(bytes.subarray(at, at + piece), binary, more, timeoutMs));
    }
  }

  /** The next message (a string, or a Uint8Array for a binary one), null once closed; waits up to `timeoutMs` (negative: as long as it takes; an OssysError "again" when the time runs out). */
  receive(timeoutMs = -1): string | Uint8Array | null {
    const parts: Uint8Array[] = [];
    for (;;) {
      // (Once a message has begun, the rest of it is waited for whatever the time.)
      const got = again(() => this.handle.receive(1 << 18, parts.length ? -1 : timeoutMs));
      if (!got) return null;
      parts.push(got.data);
      if (got.more) continue;
      let whole = parts[0]!;
      if (parts.length > 1) {
        whole = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
        let at = 0;
        for (const p of parts) { whole.set(p, at); at += p.length; }
      }
      return got.binary ? whole : utf8.decode(whole);
    }
  }

  /** Starts the closing handshake (1000, or 3000 to 4999); receive() then gives what still comes, then null. */
  close(code = 1000, reason = ""): void { this.handle.startClose(code, reason); }

  /** Lets go of it at once (closing it, code 1000, if it is open). */
  drop(): void { this.handle.drop(); }

  *[Symbol.iterator](): Generator<string | Uint8Array> {
    for (let m = this.receive(); m !== null; m = this.receive()) yield m;
  }
}
