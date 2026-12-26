// node:worker_threads. A Worker is a thread of the process, as the POSIX personality's threads are:
// the runtime hands the kernel's host a description of it ({ type: "thread", image }, as a POSIX
// thread hands its memory), calls `start-thread`, and the kernel starts another worker running `runNode` with
// `thread` in its start message. A thread calls as the process, so the two speak over a kernel socket pair whose
// handles both hold: messages are structured clones in bytes (lib/clone.ts), a frame each, read when the event loop
// finds the socket readable, so a waiting thread waits in the kernel and an idle one is idle. MessageChannel is
// another socket pair, and a MessagePort moves to another thread as the number of its handle, with whatever of it was
// read and not yet delivered. A SharedArrayBuffer cannot be put into bytes: it goes by a BroadcastChannel the process's
// threads share, under an id the message carries (the receiver asks for one it has not seen).
import { FsReadiness } from "../../../abi/src/process.ts";
import { argType, nodeError } from "../errors.ts";
import { loop } from "../loop.ts";
import { sys, type StartMessage } from "../sys.ts";
import { dataCloneError, deserialize, serialize } from "./clone.ts";
import { EventEmitter } from "./events.ts";
import { Inbox, Outbox } from "./pipe.ts";
import { processObject, type NodeProcess } from "./process.ts";
import { Readable } from "./stream.ts";

/** How the runtime asks the kernel's host for a thread (set by runNode from the worker's own postMessage, before it is taken away). */
export const host: { post: ((m: unknown) => void) | null } = { post: null };
const nativeTimeout = globalThis.setTimeout.bind(globalThis);

/** Frames on a socket: a length (4 bytes, little-endian, of what follows), a type, the body. */
const F = { MESSAGE: 1, START: 2, ONLINE: 3, EXIT: 4, ERROR: 5, WANT: 6 } as const;

/** What a Worker sends the kernel's host for its thread (plain data: in a browser it crosses origins to the kernel and back). */
interface Image {
  ossysNode: 1; file?: string; eval?: string; argv: string[]; execArgv: string[]; env: [string, string][]; cwd: string;
  port: number; peer: number; shared: string; name: string; resourceLimits: Record<string, number>;
}

// ---- SharedArrayBuffers between threads ----

const shared = {
  bc: null as BroadcastChannel | null,
  name: "",
  next: 0,
  /** Sent, kept until a receiver says it has it. */
  out: new Map<string, SharedArrayBuffer>(),
  /** Arrived. */
  known: new Map<string, SharedArrayBuffer>(),
  waiters: new Set<() => void>(),
};
function openShared(name: string): void {
  if (shared.bc || typeof BroadcastChannel !== "function") return;
  shared.name = name;
  const bc = new BroadcastChannel(name);
  shared.bc = bc;
  bc.onmessage = (e: MessageEvent) => {
    const m = e.data as { id?: string; sab?: SharedArrayBuffer; want?: string; got?: string };
    if (m.id && m.sab) { shared.known.set(m.id, m.sab); for (const w of [...shared.waiters]) w(); }
    else if (m.want) { const sab = shared.out.get(m.want); if (sab) bc.postMessage({ id: m.want, sab }); }
    else if (m.got) { shared.out.delete(m.got); shared.known.delete(m.got); }
  };
}
function ensureShared(): void {
  if (!shared.bc) openShared(`ossys-node-${sys().pid}-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`);
}
function sendShared(sab: SharedArrayBuffer): string {
  if (!shared.bc) throw dataCloneError("A SharedArrayBuffer (there is no BroadcastChannel to send it by)");
  const id = `${sys().thread}.${shared.next++}`;
  shared.out.set(id, sab);
  shared.known.set(id, sab);
  shared.bc.postMessage({ id, sab });
  return id;
}
/** Sends again the SharedArrayBuffers a receiver asked for (by a WANT frame: it may have begun listening after they were sent, and this thread may have been waiting in the kernel when it asked by the BroadcastChannel). */
function resend(body: Uint8Array): void {
  let ids: string[];
  try { ids = JSON.parse(new TextDecoder().decode(body)) as string[]; } catch { return; }
  for (const id of ids) { const sab = shared.out.get(id); if (sab) shared.bc?.postMessage({ id, sab }); }
}
const want = (ids: string[]) => new TextEncoder().encode(JSON.stringify(ids));
/** Waits (letting the worker's own loop turn) until every id has arrived, or five seconds. */
function whenShared(ids: string[]): Promise<boolean> {
  for (const id of ids) if (!shared.known.has(id)) shared.bc?.postMessage({ want: id });
  return new Promise((resolve) => {
    const check = () => { if (ids.every((id) => shared.known.has(id))) { shared.waiters.delete(check); resolve(true); } };
    shared.waiters.add(check);
    nativeTimeout(() => { if (shared.waiters.delete(check)) resolve(false); }, 5000);
    check();
  });
}

// ---- messages as bytes ----

interface Header { s: string[]; p: [number, number, number[]][] }

function frame(type: number, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + body.length);
  new DataView(out.buffer).setUint32(0, 1 + body.length, true);
  out[4] = type;
  out.set(body, 5);
  return out;
}

function encode(value: unknown, transfer: readonly unknown[] = [], from: MessagePort | null = null): Uint8Array {
  if (!Array.isArray(transfer)) {
    const list = (transfer as { transfer?: unknown[] } | null)?.transfer;
    transfer = Array.isArray(list) ? list : [];
  }
  const ports = transfer.filter((t): t is MessagePort => t instanceof MessagePort);
  for (const t of transfer) {
    if (t === from) throw dataCloneError("Transfer list contains source port");
    if (t instanceof MessagePort && t._detached) throw dataCloneError("MessagePort in transfer list is already detached");
    if (t instanceof ArrayBuffer && untransferable.has(t)) throw dataCloneError("An ArrayBuffer is marked as untransferable");
  }
  const header: Header = { s: [], p: [] };
  const body = serialize(value, {
    shared: (sab) => { header.s.push(sendShared(sab)); return header.s.length - 1; },
    port: (o) => {
      if (!(o instanceof MessagePort)) return -1;
      const at = ports.indexOf(o);
      if (at < 0) throw dataCloneError("Object that needs transfer was found in message but not listed in transferList");
      return at;
    },
  });
  for (const port of ports) header.p.push(port._detach());
  for (const t of transfer) if (t instanceof ArrayBuffer && !(t as ArrayBuffer & { detached?: boolean }).detached) { try { structuredClone(t, { transfer: [t] }); } catch { /* not detachable */ } }
  const head = new TextEncoder().encode(JSON.stringify(header));
  const out = new Uint8Array(4 + head.length + body.length);
  new DataView(out.buffer).setUint32(0, head.length, true);
  out.set(head, 4);
  out.set(body, 4 + head.length);
  return out;
}

/** The ids of the SharedArrayBuffers an encoded message carries. */
function sharedIds(body: Uint8Array): string[] {
  const len = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0, true);
  return (JSON.parse(new TextDecoder().decode(body.subarray(4, 4 + len))) as Header).s;
}

/** What `body` holds, or the ids of the SharedArrayBuffers it needs that have not come yet. */
function decode(body: Uint8Array): { value: unknown } | { missing: string[] } {
  const len = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0, true);
  const header = JSON.parse(new TextDecoder().decode(body.subarray(4, 4 + len))) as Header;
  const missing = header.s.filter((id) => !shared.known.has(id));
  if (missing.length > 0) return { missing };
  const ports = header.p.map(([handle, peer, pending]) => new MessagePort(handle, peer, Uint8Array.from(pending)));
  const value = deserialize(body.subarray(4 + len), { shared: (i) => shared.known.get(header.s[i]!)!, port: (i) => ports[i] });
  for (const id of header.s) { shared.known.delete(id); shared.bc?.postMessage({ got: id }); }
  return { value };
}

// ---- MessagePort ----

/** The ports of this thread, whose waiting writes go out before the thread ends. */
const live = new Set<MessagePort>();
const untransferable = new WeakSet<object>();

/** One end of a socket pair carrying messages: node:worker_threads' MessagePort (an EventEmitter, with onmessage and addEventListener too). */
export class MessagePort extends EventEmitter {
  /** (The runtime's.) The kernel handle of this end and of the other. */
  _handle: number;
  _peer: number;
  _detached = false;
  /** (A Worker's own port: its frames are the Worker's, and it reads whatever listens.) */
  _control: ((type: number, body: Uint8Array) => boolean) | null = null;
  _target: EventEmitter = this;
  #in: Inbox;
  #out: Outbox;
  #buf: Uint8Array;
  /** Frames waiting for SharedArrayBuffers, in order: later ones wait behind them. */
  #deferred: Uint8Array[] = [];
  #waiting = false;
  #started = false;
  #refed = true;
  #closed = false;
  #onmessage: ((e: unknown) => void) | null = null;
  #wrapped = new Map<unknown, (v: unknown) => void>();
  /** While a frame is read synchronously: what is read is only kept, not delivered. */
  #holding = false;

  constructor(handle: number, peer: number, pending: Uint8Array = new Uint8Array(0)) {
    super();
    if (typeof handle !== "number") throw nodeError("ERR_CONSTRUCT_CALL_INVALID", "Constructor cannot be called", TypeError);
    this._handle = handle;
    this._peer = peer;
    this.#buf = pending;
    const desc = sys().descriptor(handle);
    this.#in = new Inbox(desc, (b) => this.#data(b), () => this.#ended());
    this.#out = new Outbox(desc, () => this.#ended());
    live.add(this);
    this.on("newListener", (ev: string | symbol) => { if (ev === "message") { this.#refed = true; this.#in.setRef(true); this.start(); } });
    this.on("removeListener", (ev: string | symbol) => { if (ev === "message" && this.listenerCount("message") === 0 && !this._control) this.#in.stop(); });
  }

  postMessage(value: unknown, transfer?: readonly unknown[]): void {
    if (this.#closed || this._detached) return;
    this._send(F.MESSAGE, encode(value, transfer ?? [], this));
  }
  /** (The runtime's.) Writes a frame. */
  _send(type: number, body: Uint8Array): void { this.#out.write(frame(type, body)); }
  /** (The runtime's.) Writes a frame now, waiting for room (a thread that is ending). */
  _sendNow(type: number, body: Uint8Array): void { this.#out.write(frame(type, body)); this.#out.flushSync(); }
  _flush(): void { this.#out.flushSync(); }

  start(): void {
    if (this.#started || this.#closed || this._detached) return;
    this.#started = true;
    this.#in.setRef(this.#refed);
    this.#in.start();
    if (this.#buf.length > 0) loop.defer(() => this.#drain());
  }
  close(): void {
    if (this.#closed || this._detached) return;
    this.#closed = true;
    this.#in.stop();
    this.#out.flushSync();
    live.delete(this);
    try { this.#in.desc.drop(); } catch { /* gone */ }
    loop.nextTick(() => this.emit("close"), []);
  }
  ref(): this { this.#refed = true; this.#in.setRef(true); this.#out.setRef(true); return this; }
  unref(): this { this.#refed = false; this.#in.setRef(false); this.#out.setRef(false); return this; }
  hasRef(): boolean { return this.#refed && this.#in.reading; }

  get onmessage(): ((e: unknown) => void) | null { return this.#onmessage; }
  set onmessage(fn: ((e: unknown) => void) | null) {
    if (this.#onmessage) this.removeListener("message", this.#wrapped.get(this.#onmessage)!);
    this.#onmessage = typeof fn === "function" ? fn : null;
    if (this.#onmessage) this.addEventListener("message", this.#onmessage);
  }
  addEventListener(type: string, fn: (e: unknown) => void, options?: { once?: boolean }): void {
    if (typeof fn !== "function") return;
    const wrapped = (v: unknown) => fn.call(this, { type, data: v, target: this, ports: [] });
    this.#wrapped.set(fn, wrapped);
    if (options?.once) this.once(type, wrapped); else this.on(type, wrapped);
  }
  removeEventListener(type: string, fn: (e: unknown) => void): void {
    const wrapped = this.#wrapped.get(fn);
    if (wrapped) { this.removeListener(type, wrapped); this.#wrapped.delete(fn); }
  }
  dispatchEvent(e: { type: string; data?: unknown }): boolean { return this.emit(e.type, e.data); }

  /** (The runtime's.) Moves this port to another thread: what was read of it and not delivered goes with it. */
  _detach(): [number, number, number[]] {
    this._detached = true;
    this.#in.stop();
    this.#out.flushSync();
    live.delete(this);
    const pending = [...this.#deferred.flatMap((f) => [...f]), ...this.#buf];
    this.#deferred = [];
    this.#buf = new Uint8Array(0);
    return [this._handle, this._peer, pending];
  }

  /** (receiveMessageOnPort.) The next message now, waiting only for the rest of one that has begun to arrive. */
  _receiveSync(): { message: unknown } | undefined {
    for (;;) {
      if (this.#deferred.length === 0) {
        const f = this.#take();
        if (f) {
          const [type, body] = f;
          if (type !== F.MESSAGE) continue;
          const d = decode(body);
          if ("missing" in d) { this.#deferred.push(frame(type, body)); this.#retry(d.missing); return undefined; }
          if (this.#started && this.#buf.length > 0) loop.defer(() => this.#drain());
          return { message: d.value };
        }
      }
      if (this.#closed || this._detached || !(this.#buf.length > 0 || this.#in.ready())) return undefined;
      const before = this.#buf.length;
      this.#readHeld();
      if (this.#buf.length === before) return undefined;
    }
  }
  /**
   * (A Worker's, before its thread is online.) Reads synchronously until a frame of `type` has come, answering the
   * thread's WANT frames meanwhile and keeping every other frame, that one included, to be delivered as usual later.
   * Whether it came.
   */
  _awaitFrameSync(type: number): boolean {
    const kept: Uint8Array[] = [];
    let seen = false;
    try {
      while (!seen) {
        const f = this.#take();
        if (f) {
          if (f[0] === F.WANT) resend(f[1]);
          else { kept.push(frame(f[0], f[1])); seen = f[0] === type; }
          continue;
        }
        if (this.#closed) break;
        const before = this.#buf.length;
        this.#readHeld();
        if (this.#buf.length === before) break;
      }
    } finally {
      if (kept.length > 0) {
        const all = new Uint8Array(kept.reduce((n, k) => n + k.length, 0) + this.#buf.length);
        let at = 0;
        for (const k of kept) { all.set(k, at); at += k.length; }
        all.set(this.#buf, at);
        this.#buf = all;
        if (this.#started) loop.defer(() => this.#drain());
      }
    }
    return seen;
  }
  /** Reads synchronously until a frame of `type` is whole (a thread's START). */
  _readFrameSync(type: number): Uint8Array | null {
    for (;;) {
      const f = this.#take();
      if (f) { if (f[0] === type) return f[1]; continue; }
      if (this.#closed) return null;
      const before = this.#buf.length;
      this.#readHeld();
      if (this.#buf.length === before) return null;
    }
  }

  #data(b: Uint8Array): void {
    if (this.#buf.length === 0) this.#buf = b;
    else { const all = new Uint8Array(this.#buf.length + b.length); all.set(this.#buf); all.set(b, this.#buf.length); this.#buf = all; }
    if (!this.#holding) this.#drain();
  }
  /** Reads what there is now into the buffer, delivering nothing. */
  #readHeld(): void {
    this.#holding = true;
    try { this.#in.readNow(); } finally { this.#holding = false; }
  }
  /** The next whole frame off the buffer, if there is one. */
  #take(): [number, Uint8Array] | null {
    if (this.#buf.length < 4) return null;
    const len = new DataView(this.#buf.buffer, this.#buf.byteOffset, 4).getUint32(0, true);
    if (this.#buf.length < 4 + len) return null;
    const f = this.#buf.subarray(4, 4 + len);
    this.#buf = this.#buf.subarray(4 + len);
    return [f[0]!, f.subarray(1)];
  }
  #drain(): void {
    if (this.#waiting || this._detached) return;
    while (this.#deferred.length > 0) {
      const raw = this.#deferred[0]!;
      const d = decode(raw.subarray(5));
      if ("missing" in d) { this.#retry(d.missing); return; }
      this.#deferred.shift();
      this.#deliver(d.value);
    }
    for (let f = this.#take(); f; f = this.#take()) {
      const [type, body] = f;
      if (type === F.WANT) { resend(body); continue; }
      if (this._control && this._control(type, body)) continue;
      if (type !== F.MESSAGE) continue;
      let d: { value: unknown } | { missing: string[] };
      try { d = decode(body); } catch (e) { this._target.emit("messageerror", e); continue; }
      if ("missing" in d) { this.#deferred.push(frame(type, body)); this.#retry(d.missing); return; }
      this.#deliver(d.value);
    }
  }
  #retry(missing: string[]): void {
    this.#waiting = true;
    // (Whoever wrote the message holds the other end: asked there too, it hears even while waiting in the kernel.)
    this._send(F.WANT, want(missing));
    void loop.hold(whenShared(missing)).then((ok) => {
      this.#waiting = false;
      if (!ok) { this.#deferred.shift(); this._target.emit("messageerror", dataCloneError("A SharedArrayBuffer that never arrived")); }
      this.#drain();
      loop.runTicks();
    });
  }
  #deliver(value: unknown): void {
    try { this._target.emit("message", value); } catch (e) { loop.onError(e); }
    loop.runTicks();
  }
  #ended(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#in.stop();
    live.delete(this);
    try { this.#in.desc.drop(); } catch { /* gone */ }
    if (this._control) this._control(0, new Uint8Array(0));
    else loop.nextTick(() => this.emit("close"), []);
  }
}

export class MessageChannel {
  readonly port1: MessagePort;
  readonly port2: MessagePort;
  constructor() {
    ensureShared();
    const [a, b] = sys().kernel.socketPair(false);
    const ha = (a as unknown as { handle: number }).handle, hb = (b as unknown as { handle: number }).handle;
    this.port1 = new MessagePort(ha, hb);
    this.port2 = new MessagePort(hb, ha);
  }
}

export function receiveMessageOnPort(port: unknown): { message: unknown } | undefined {
  if (!(port instanceof MessagePort)) throw argType("port", "an instance of MessagePort", port);
  return port._receiveSync();
}

// ---- Worker ----

const environmentData = new Map<unknown, unknown>();
export const SHARE_ENV = Symbol.for("nodejs.worker_threads.SHARE_ENV");

interface WorkerOptions {
  eval?: boolean; workerData?: unknown; argv?: unknown[]; execArgv?: string[]; env?: Record<string, string> | symbol; name?: string;
  transferList?: unknown[]; resourceLimits?: Record<string, number>; stdin?: boolean; stdout?: boolean; stderr?: boolean; trackUnmanagedFds?: boolean; type?: string;
}

export class Worker extends EventEmitter {
  threadId = -1;
  readonly resourceLimits: Record<string, number>;
  readonly stdin: null = null;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly performance = { eventLoopUtilization: () => ({ idle: 0, active: 0, utilization: 0 }) };
  #port: MessagePort | null = null;
  #tid = 0;
  #exitCode: number | null = null;
  #online = false;
  #ending: ((code: number) => void)[] = [];

  constructor(filename: unknown, options: WorkerOptions = {}) {
    super();
    const s = sys();
    const p = processObject();
    let file: string | undefined, code: string | undefined;
    if (options.eval) {
      if (typeof filename !== "string") throw argType("filename", "of type string", filename);
      code = filename;
    } else if (filename instanceof URL) {
      if (filename.protocol === "data:") {
        const comma = filename.href.indexOf(",");
        const head = filename.href.slice(5, comma);
        const data = filename.href.slice(comma + 1);
        code = head.endsWith(";base64") ? atob(data) : decodeURIComponent(data);
      } else if (filename.protocol === "file:") file = decodeURIComponent(filename.pathname);
      else throw nodeError("ERR_INVALID_URL_SCHEME", "The URL must be of scheme file or data", TypeError);
    } else if (typeof filename === "string") {
      if (filename.startsWith("file:")) file = decodeURIComponent(new URL(filename).pathname);
      else if (filename.startsWith("/") || filename.startsWith("./") || filename.startsWith("../")) file = s.abs(filename);
      else throw nodeError("ERR_WORKER_PATH", `The worker script or module filename must be an absolute path or a relative path starting with './' or '../'. Received "${filename}"`, TypeError);
    } else throw argType("filename", "of type string or an instance of URL", filename);
    if (options.env !== undefined && options.env !== SHARE_ENV && (typeof options.env !== "object" || options.env === null)) throw argType("options.env", "of type object or one of undefined, null, or worker_threads.SHARE_ENV", options.env);
    this.resourceLimits = { maxYoungGenerationSizeMb: 48, maxOldGenerationSizeMb: 2048, codeRangeSizeMb: 0, stackSizeMb: 4, ...(options.resourceLimits ?? {}) };
    this.stdout = new Readable({ read() {} });
    this.stderr = new Readable({ read() {} });
    ensureShared();

    const envFrom = options.env === undefined || options.env === SHARE_ENV ? (p.env as Record<string, string>) : (options.env as Record<string, string>);
    const [a, b] = s.kernel.socketPair(false);
    const ha = (a as unknown as { handle: number }).handle, hb = (b as unknown as { handle: number }).handle;
    const image: Image = {
      ossysNode: 1, ...(file !== undefined ? { file } : { eval: code! }), argv: (options.argv ?? []).map(String),
      execArgv: options.execArgv ?? (p.execArgv as string[]), env: Object.entries(envFrom).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]),
      cwd: s.cwd, port: hb, peer: ha, shared: shared.name, name: options.name ?? "", resourceLimits: this.resourceLimits,
    };
    const port = new MessagePort(ha, hb);
    this.#port = port;
    port._target = this;
    port._control = (type, body) => this.#control(type, body);
    // The thread reads this first: its workerData and environment data (transferList applies).
    port._send(F.START, encode({ workerData: options.workerData, environmentData: [...environmentData] }, options.transferList ?? []));
    if (!host.post) { this.#fail("there is no way to start a thread here"); return; }
    host.post({ type: "thread", image });
    const r = s.kernel.startThread();
    if (!r.ok) { this.#fail(`the kernel could not start a thread (${r.error})`); return; }
    this.#tid = r.value;
    this.threadId = r.value;
    if (options.name) { try { s.kernel.nameThread(r.value, options.name.slice(0, 15)); } catch { /* not told */ } }
    port.start();
  }

  #fail(why: string): void {
    const e = nodeError("ERR_WORKER_INIT_FAILED", `Worker initialization failure: ${why}`);
    loop.nextTick(() => { this.emit("error", e); this.#exit(1); }, []);
  }
  #control(type: number, body: Uint8Array): boolean {
    switch (type) {
      case 0: this.#exit(1); return true; // (the socket ended without a word)
      case F.ONLINE: this.#online = true; this.emit("online"); loop.runTicks(); return true;
      case F.ERROR: {
        let e: unknown;
        try { const d = decode(body); e = "value" in d ? d.value : new Error("an error in the worker"); } catch (x) { e = x; }
        this.emit("error", e);
        loop.runTicks();
        return true;
      }
      case F.EXIT: {
        let c = 1;
        try { const d = decode(body); if ("value" in d && typeof d.value === "number") c = d.value; } catch { /* 1 */ }
        this.#exit(c);
        return true;
      }
    }
    return false;
  }
  #exit(code: number): void {
    if (this.#exitCode !== null) return;
    this.#exitCode = code;
    const port = this.#port;
    this.#port = null;
    if (port) {
      port._control = null;
      port.close();
      // (The thread's end is dropped too: the thread has ended, and it was this Worker's to hold.)
      try { sys().descriptor(port._peer).drop(); } catch { /* gone */ }
      port.removeAllListeners("close");
    }
    this.stdout.push(null);
    this.stderr.push(null);
    loop.nextTick(() => {
      this.emit("exit", code);
      for (const f of this.#ending.splice(0)) f(code);
    }, []);
  }

  postMessage(value: unknown, transfer?: readonly unknown[]): void {
    const port = this.#port;
    if (!port) return;
    if (this.#online) { port.postMessage(value, transfer); return; }
    const body = encode(value, transfer ?? [], port);
    const ids = sharedIds(body);
    // A SharedArrayBuffer sent before the thread is online went by a BroadcastChannel the thread had not yet opened,
    // and the thread would ask for it again by a frame this thread reads only in its event loop: but a sender often
    // blocks in Atomics.wait at once (esbuild's synchronous API, Emscripten's and napi-rs's thread pools). So the
    // thread's ONLINE is waited for here (it opens its channel before saying so), and the buffers are sent again.
    if (ids.length > 0 && port._awaitFrameSync(F.ONLINE)) {
      this.#online = true;
      for (const id of ids) { const sab = shared.out.get(id); if (sab) shared.bc?.postMessage({ id, sab }); }
    }
    port._send(F.MESSAGE, body);
  }
  terminate(cb?: (err: Error | null, code?: number) => void): Promise<number | undefined> {
    if (this.#exitCode !== null) { if (cb) cb(null, this.#exitCode); return Promise.resolve(undefined); }
    const done = new Promise<number>((resolve) => this.#ending.push(resolve));
    if (this.#tid) sys().kernel.endThread(this.#tid);
    this.#exit(1);
    if (cb) void done.then((c) => cb(null, c));
    return done;
  }
  ref(): this { this.#port?.ref(); return this; }
  unref(): this { this.#port?.unref(); return this; }
  getHeapSnapshot(): Promise<never> { return Promise.reject(nodeError("ERR_OSSYS_NOT_SUPPORTED", "Heap snapshots are not available in OSSys's Node")); }
  [Symbol.asyncDispose](): Promise<number | undefined> { return this.terminate(); }
}

// ---- in the thread ----

let started: Image | null = null;
const state: { isMainThread: boolean; threadId: number; parentPort: MessagePort | null; workerData: unknown; resourceLimits: Record<string, number> } = {
  isMainThread: true, threadId: 0, parentPort: null, workerData: undefined, resourceLimits: {},
};

/** For runNode: what a thread's program is (its options, file or code, environment), from what its Worker sent; null for a process's first thread. */
export function threadStart(init: StartMessage): { args: string[]; env: [string, string][]; eval?: string; argv: string[] } | null {
  const image = init.thread?.image as Image | undefined;
  if (!init.thread || image?.ossysNode !== 1) return null;
  started = image;
  sys().cwd = image.cwd;
  return {
    args: image.file !== undefined ? [...image.execArgv, image.file, ...image.argv] : [...image.execArgv],
    env: image.env, argv: image.argv, ...(image.eval !== undefined ? { eval: image.eval } : {}),
  };
}

/** For runNode, in a thread: its parentPort, workerData and threadId, and its end told to its Worker. */
export async function setupThread(p: NodeProcess): Promise<void> {
  const image = started;
  const s = sys();
  if (!image || !s.thread) return;
  openShared(image.shared);
  state.isMainThread = false;
  state.threadId = s.thread;
  state.resourceLimits = image.resourceLimits;
  const port = new MessagePort(image.port, image.peer);
  state.parentPort = port;
  const body = port._readFrameSync(F.START);
  if (body) {
    let d = decode(body);
    if ("missing" in d) { port._send(F.WANT, want(d.missing)); await whenShared(d.missing); d = decode(body); }
    if ("value" in d) {
      const v = d.value as { workerData: unknown; environmentData: [unknown, unknown][] };
      state.workerData = v.workerData;
      for (const [k, x] of v.environmentData) environmentData.set(k, x);
    }
  }
  // Ended: what waits to be written goes, then its Worker is told, and the thread alone ends.
  s.exitHook = (code: number): never => {
    for (const x of live) { try { x._flush(); } catch { /* gone */ } }
    try { port._sendNow(F.EXIT, encode(code)); } catch { /* the Worker has gone */ }
    s.kernel.endThread(s.thread);
    for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  };
  // An error nothing in the thread caught is its Worker's 'error'.
  p._threadFatal = (e: unknown) => {
    let body: Uint8Array;
    try { body = encode(e); } catch { body = encode(new Error(String(e))); }
    try { port._sendNow(F.ERROR, body); } catch { /* the Worker has gone */ }
    p.exitCode = 1;
    (p.exit as (c?: number) => never)(1);
  };
  port._send(F.ONLINE, new Uint8Array(0));
}

export function makeWorkerThreads(): Record<string, unknown> {
  return {
    get isMainThread() { return state.isMainThread; },
    get threadId() { return state.threadId; },
    get parentPort() { return state.parentPort; },
    get workerData() { return state.workerData; },
    get resourceLimits() { return state.resourceLimits; },
    isInternalThread: false,
    Worker, MessageChannel, MessagePort, BroadcastChannel: (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel,
    receiveMessageOnPort, SHARE_ENV,
    markAsUntransferable: (o: object) => { if (o && typeof o === "object") untransferable.add(o); },
    isMarkedAsUntransferable: (o: object) => !!o && untransferable.has(o),
    markAsUncloneable: () => {},
    moveMessagePortToContext: () => { throw nodeError("ERR_OSSYS_NOT_SUPPORTED", "vm contexts are not available in OSSys's Node"); },
    getEnvironmentData: (k: unknown) => environmentData.get(k),
    setEnvironmentData: (k: unknown, v: unknown) => { if (v === undefined) environmentData.delete(k); else environmentData.set(k, v); },
    postMessageToThread: () => Promise.reject(nodeError("ERR_OSSYS_NOT_SUPPORTED", "postMessageToThread is not available in OSSys's Node")),
  };
}

// (A thread is idle while it waits in the kernel: nothing here polls.)
void FsReadiness;
