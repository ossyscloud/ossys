// node:events: EventEmitter, as Node has it (listeners in order, once, prepend, the 'error' rule, newListener and
// removeListener, the leak warning), and the helpers `once`, `on`, `getEventListeners`, `setMaxListeners`.
// Parts follow Node.js's lib/events.js, Copyright Node.js contributors, MIT: see ../../NOTICE.
import { callable } from "../callable.ts";
import { nodeError } from "../errors.ts";

type Listener = (...args: any[]) => unknown; // eslint-disable-line @typescript-eslint/no-explicit-any
/** A listener added by `once`: the wrapper, with the listener it stands for. */
type Wrapped = Listener & { listener?: Listener };

const kCapture = Symbol("kCapture");
export const errorMonitor = Symbol("events.errorMonitor");
export const captureRejectionSymbol = Symbol.for("nodejs.rejection");
let defaultMaxListeners = 10;
/** Set by the process module, so that a leak is reported as a warning, not thrown away. */
export const hooks: { warn: (w: Error) => void } = { warn: () => {} };

// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging -- aliases put on the prototype after the class
interface Emitter {
  addListener: Emitter["on"];
  off: Emitter["removeListener"];
}
/**
 * The emitter. A class, made callable after it (see the end of this file), since older packages make their own
 * emitters with `EventEmitter.call(this)` and `util.inherits`: so no private members here.
 */
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging -- see the interface above
class Emitter {
  _events!: Record<string | symbol, Wrapped | Wrapped[] | undefined>;
  _eventsCount!: number;
  _maxListeners: number | undefined;
  [kCapture]?: boolean;

  static get defaultMaxListeners(): number { return defaultMaxListeners; }
  static set defaultMaxListeners(n: number) {
    if (typeof n !== "number" || n < 0 || Number.isNaN(n)) throw nodeError("ERR_OUT_OF_RANGE", `The value of "defaultMaxListeners" is out of range. It must be a non-negative number. Received ${String(n)}`, RangeError);
    defaultMaxListeners = n;
  }
  static errorMonitor = errorMonitor;
  static captureRejectionSymbol = captureRejectionSymbol;
  static captureRejections = false;
  static EventEmitter: typeof Emitter;
  static once: typeof once;
  static on: typeof on;
  static getEventListeners: typeof getEventListeners;
  static getMaxListeners: typeof getMaxListeners;
  static setMaxListeners: typeof setMaxListeners;
  static listenerCount(emitter: Emitter, name: string | symbol): number { return emitter.listenerCount(name); }
  static usingDomains = false;
  static init(this: Emitter, opts?: { captureRejections?: boolean }): void { Emitter.prototype.init.call(this, opts); }
  static addAbortListener: typeof addAbortListener;

  constructor(opts?: { captureRejections?: boolean }) { this.init(opts); }

  /** (Called by subclasses that never call the constructor, through EventEmitter.call(this).) */
  init(opts?: { captureRejections?: boolean }): void {
    if (this._events === undefined || this._events === Object.getPrototypeOf(this)._events) {
      this._events = Object.create(null);
      this._eventsCount = 0;
    }
    this._maxListeners = this._maxListeners || undefined;
    if (opts?.captureRejections) this[kCapture] = true;
  }

  setMaxListeners(n: number): this {
    if (typeof n !== "number" || n < 0 || Number.isNaN(n)) throw nodeError("ERR_OUT_OF_RANGE", `The value of "n" is out of range. It must be a non-negative number. Received ${String(n)}`, RangeError);
    this._maxListeners = n;
    return this;
  }
  getMaxListeners(): number { return this._maxListeners ?? defaultMaxListeners; }

  emit(type: string | symbol, ...args: unknown[]): boolean {
    const events = this._events;
    if (type === "error" && events?.[errorMonitor] !== undefined) this.emit(errorMonitor, ...args);
    const handler = events?.[type];
    if (handler === undefined) {
      if (type === "error") {
        const er = args[0];
        if (er instanceof Error) throw er;
        const err = nodeError("ERR_UNHANDLED_ERROR", `Unhandled error. (${describe(er)})`);
        (err as Error & { context?: unknown }).context = er;
        throw err;
      }
      return false;
    }
    if (typeof handler === "function") callListener(this, handler, type, args);
    else for (const l of handler.slice()) callListener(this, l, type, args);
    return true;
  }

  on(type: string | symbol, listener: Listener): this { return addListener(this, type, listener, false); }
  prependListener(type: string | symbol, listener: Listener): this { return addListener(this, type, listener, true); }
  once(type: string | symbol, listener: Listener): this { checkListener(listener); return this.on(type, onceWrapper(this, type, listener)); }
  prependOnceListener(type: string | symbol, listener: Listener): this { checkListener(listener); return this.prependListener(type, onceWrapper(this, type, listener)); }

  removeListener(type: string | symbol, listener: Listener): this {
    checkListener(listener);
    const events = this._events;
    const list = events?.[type];
    if (list === undefined) return this;
    if (list === listener || (list as Wrapped).listener === listener) {
      if (--this._eventsCount === 0) this._events = Object.create(null);
      else delete events[type];
      if (events.removeListener) this.emit("removeListener", type, (list as Wrapped).listener ?? listener);
      return this;
    }
    if (typeof list === "function") return this;
    let at = -1;
    for (let i = list.length - 1; i >= 0; i--) if (list[i] === listener || list[i]!.listener === listener) { at = i; break; }
    if (at < 0) return this;
    const [gone] = list.splice(at, 1);
    if (list.length === 1) events[type] = list[0];
    if (events.removeListener !== undefined) this.emit("removeListener", type, gone!.listener ?? listener);
    return this;
  }

  removeAllListeners(type?: string | symbol): this {
    const events = this._events;
    if (events === undefined) return this;
    if (events.removeListener === undefined) {
      if (type === undefined) { this._events = Object.create(null); this._eventsCount = 0; }
      else if (events[type] !== undefined) { if (--this._eventsCount === 0) this._events = Object.create(null); else delete events[type]; }
      return this;
    }
    if (type === undefined) {
      for (const key of Reflect.ownKeys(events)) if (key !== "removeListener") this.removeAllListeners(key);
      this.removeAllListeners("removeListener");
      this._events = Object.create(null);
      this._eventsCount = 0;
      return this;
    }
    const listeners = events[type];
    if (typeof listeners === "function") this.removeListener(type, listeners);
    else if (listeners) for (let i = listeners.length - 1; i >= 0; i--) this.removeListener(type, listeners[i]!);
    return this;
  }

  listeners(type: string | symbol): Listener[] { return this.rawListeners(type).map((l) => (l as Wrapped).listener ?? l); }
  rawListeners(type: string | symbol): Listener[] {
    const l = this._events?.[type];
    return l === undefined ? [] : typeof l === "function" ? [l] : l.slice();
  }
  listenerCount(type: string | symbol, listener?: Listener): number {
    const l = this._events?.[type];
    if (l === undefined) return 0;
    const all = typeof l === "function" ? [l] : l;
    return listener ? all.filter((x) => x === listener || (x as Wrapped).listener === listener).length : all.length;
  }
  eventNames(): (string | symbol)[] { return this._eventsCount > 0 ? Reflect.ownKeys(this._events) : []; }
}
Emitter.prototype.addListener = Emitter.prototype.on;
Emitter.prototype.off = Emitter.prototype.removeListener;
Emitter.prototype._events = undefined as unknown as Emitter["_events"];
Emitter.prototype._eventsCount = 0;
Emitter.prototype._maxListeners = undefined;

export const EventEmitter = callable(Emitter, function (this: object, opts?: unknown) { Emitter.prototype.init.call(this as Emitter, opts as { captureRejections?: boolean }); });
export type EventEmitter = Emitter;

function callListener(self: Emitter, l: Listener, type: string | symbol, args: unknown[]): void {
  const r = l.apply(self, args);
  if (self[kCapture] && r && typeof (r as Promise<unknown>).then === "function") {
    (r as Promise<unknown>).then(undefined, (err) => queueMicrotask(() => {
      const own = (self as unknown as Record<symbol, ((e: unknown, t: string | symbol, ...a: unknown[]) => void) | undefined>)[captureRejectionSymbol];
      if (typeof own === "function") own.call(self, err, type, ...args);
      else { self[kCapture] = false; self.emit("error", err); }
    }));
  }
}

function addListener<T extends Emitter>(self: T, type: string | symbol, listener: Listener, prepend: boolean): T {
  checkListener(listener);
  if (self._events === undefined) self.init();
  if (self._events.newListener !== undefined) self.emit("newListener", type, (listener as Wrapped).listener ?? listener);
  const existing = self._events[type];
  if (existing === undefined) { self._events[type] = listener; self._eventsCount++; return self; }
  const list = typeof existing === "function" ? [existing] : existing;
  if (prepend) list.unshift(listener); else list.push(listener);
  self._events[type] = list;
  const max = self.getMaxListeners();
  if (max > 0 && list.length > max && !(list as Wrapped[] & { warned?: boolean }).warned) {
    (list as Wrapped[] & { warned?: boolean }).warned = true;
    const owner = self.constructor?.name ?? "EventEmitter";
    const w = new Error(`Possible EventEmitter memory leak detected. ${list.length} ${String(type)} listeners added to [${owner}]. MaxListeners is ${max}. Use emitter.setMaxListeners() to increase limit`);
    w.name = "MaxListenersExceededWarning";
    Object.assign(w, { emitter: self, type, count: list.length });
    hooks.warn(w);
  }
  return self;
}

function checkListener(l: unknown): void {
  if (typeof l !== "function") throw nodeError("ERR_INVALID_ARG_TYPE", `The "listener" argument must be of type function. Received ${l === null ? "null" : typeof l === "object" ? "an instance of Object" : `type ${typeof l} (${String(l)})`}`, TypeError);
}
function describe(v: unknown): string {
  try { return typeof v === "string" ? `'${v}'` : String(v); } catch { return "[object]"; }
}
function onceWrapper(target: Emitter, type: string | symbol, listener: Listener): Wrapped {
  let fired = false;
  const wrapped: Wrapped = function (this: unknown, ...args: unknown[]) {
    if (fired) return undefined;
    fired = true;
    target.removeListener(type, wrapped);
    return listener.apply(target, args);
  };
  wrapped.listener = listener;
  return wrapped;
}

type Target = EventEmitter | EventTarget;
interface Options { signal?: AbortSignal }

/** Resolves with the arguments of the next `name` event (rejects on 'error', or when `signal` aborts). */
export function once(emitter: Target, name: string | symbol, options: Options = {}): Promise<unknown[]> {
  const signal = options.signal;
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    if (emitter instanceof EventEmitter) {
      const error = (err: unknown) => { emitter.removeListener(name, done); signal?.removeEventListener("abort", aborted); reject(err); };
      const done = (...args: unknown[]) => { if (name !== "error") emitter.removeListener("error", error); signal?.removeEventListener("abort", aborted); resolve(args); };
      const aborted = () => { emitter.removeListener(name, done); emitter.removeListener("error", error); reject(abortError(signal!)); };
      emitter.once(name, done);
      if (name !== "error") emitter.once("error", error);
      signal?.addEventListener("abort", aborted, { once: true });
    } else {
      const done = (e: Event) => { signal?.removeEventListener("abort", aborted); resolve([e]); };
      const aborted = () => { emitter.removeEventListener(name as string, done); reject(abortError(signal!)); };
      emitter.addEventListener(name as string, done, { once: true });
      signal?.addEventListener("abort", aborted, { once: true });
    }
  });
}

/** An async iterator of the arguments of every `name` event, until 'error' or `signal`. */
export function on(emitter: EventEmitter, name: string | symbol, options: Options & { close?: string[] } = {}): AsyncIterableIterator<unknown[]> {
  const queue: unknown[][] = [];
  const waiting: { resolve(r: IteratorResult<unknown[]>): void; reject(e: unknown): void }[] = [];
  let error: unknown = null, finished = false;
  const push = (...args: unknown[]) => { const w = waiting.shift(); if (w) w.resolve({ value: args, done: false }); else queue.push(args); };
  const fail = (err: unknown) => { finished = true; const w = waiting.shift(); if (w) w.reject(err); else error = err; it.return!(); };
  const close = () => { void it.return!(); };
  emitter.on(name, push);
  if (name !== "error") emitter.on("error", fail);
  for (const c of options.close ?? []) emitter.on(c, close);
  options.signal?.addEventListener("abort", () => fail(abortError(options.signal!)), { once: true });
  const it: AsyncIterableIterator<unknown[]> = {
    next() {
      const v = queue.shift();
      if (v) return Promise.resolve({ value: v, done: false });
      if (error) { const e = error; error = null; return Promise.reject(e); }
      if (finished) return Promise.resolve({ value: undefined, done: true });
      return new Promise((resolve, reject) => waiting.push({ resolve, reject }));
    },
    return() {
      emitter.removeListener(name, push);
      emitter.removeListener("error", fail);
      for (const c of options.close ?? []) emitter.removeListener(c, close);
      finished = true;
      for (const w of waiting.splice(0)) w.resolve({ value: undefined, done: true });
      return Promise.resolve({ value: undefined, done: true });
    },
    throw(err: unknown) { error = err; return this.return!(); },
    [Symbol.asyncIterator]() { return this; },
  };
  return it;
}

function abortError(signal: AbortSignal): Error {
  const e = new Error("The operation was aborted", { cause: signal.reason });
  e.name = "AbortError";
  (e as Error & { code: string }).code = "ABORT_ERR";
  return e;
}

export function getEventListeners(target: Target, name: string | symbol): Listener[] {
  return target instanceof EventEmitter ? target.listeners(name) : [];
}
export function getMaxListeners(target: Target): number {
  return target instanceof EventEmitter ? target.getMaxListeners() : defaultMaxListeners;
}
export function setMaxListeners(n = defaultMaxListeners, ...targets: Target[]): void {
  if (targets.length === 0) defaultMaxListeners = n;
  for (const t of targets) if (t instanceof EventEmitter) t.setMaxListeners(n);
}
export function listenerCount(emitter: EventEmitter, name: string | symbol): number { return emitter.listenerCount(name); }
export function addAbortListener(signal: AbortSignal, listener: (e: Event) => void): Disposable {
  if (signal.aborted) queueMicrotask(() => listener(new Event("abort")));
  else signal.addEventListener("abort", listener, { once: true });
  return { [Symbol.dispose]: () => signal.removeEventListener("abort", listener) };
}

EventEmitter.EventEmitter = EventEmitter;
EventEmitter.once = once;
EventEmitter.on = on;
EventEmitter.getEventListeners = getEventListeners;
EventEmitter.getMaxListeners = getMaxListeners;
EventEmitter.setMaxListeners = setMaxListeners;
EventEmitter.addAbortListener = addAbortListener;

/** The module: EventEmitter itself, with the helpers on it, as `require("events")` gives. */
export function makeEvents(): typeof EventEmitter & Record<string, unknown> {
  return Object.assign(EventEmitter, { errorMonitor, captureRejectionSymbol, listenerCount, EventTarget: globalThis.EventTarget, Event: globalThis.Event }) as unknown as typeof EventEmitter & Record<string, unknown>;
}
