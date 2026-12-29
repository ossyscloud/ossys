// node:test's mocks: functions, methods, properties and timers. Node's own (lib/internal/test_runner/mock/mock.js and
// mock_timers.js) is followed in structure and logic, rewritten in TypeScript (packages/node/NOTICE). Read when `mock` is first
// used (see runner.ts). Mocks of modules (mock.module()) are not here, and it says so.
import type { Lib } from "../test.ts";

type Fn = (...a: unknown[]) => unknown;
type Obj = Record<PropertyKey, unknown>;
export interface MockTracker { reset(): void }

export function make(lib: Lib) {
  const { number, func, object, refuse } = lib.part("runner");
  const { argType, argValue, nodeError } = lib;
  const bool = (v: unknown, name: string): boolean => { if (typeof v !== "boolean") throw argType(name, "of type boolean", v); return v; };
  const key = (v: unknown, name: string): string | symbol => { if (typeof v !== "string" && typeof v !== "symbol") throw argType(name, "one of type string or symbol", v); return v; };
  const whole = (v: unknown, name: string, min: number) => number(v, name, min, Number.MAX_SAFE_INTEGER, true);
  const times = (v: unknown) => (v === Infinity ? Infinity : whole(v, "options.times", 1));

  // ---- functions and methods ----

  interface Call { arguments: unknown[]; error: unknown; result: unknown; stack: Error; target: unknown; this: unknown }
  interface Restore { original?: Fn; descriptor?: PropertyDescriptor; object?: object; name?: string | symbol }
  /** (Given by MockFunctionContext to this file alone: the calls recorded, and what the next one runs.) */
  let track: (c: MockFunctionContext, call: Call) => void, next: (c: MockFunctionContext) => Fn;
  class MockFunctionContext {
    #calls: Call[] = [];
    readonly #once = new Map<number, Fn>();
    #run: Fn;
    readonly #back: Restore;
    readonly #times: number;
    static {
      track = (c, call) => { c.#calls.push(call); };
      next = (c) => {
        const n = c.#calls.length, run = c.#once.get(n) ?? c.#run;
        if (n + 1 === c.#times) c.restore();
        c.#once.delete(n);
        return run;
      };
    }
    constructor(run: Fn, back: Restore, most: number) { this.#run = run; this.#back = back; this.#times = most; }
    get calls(): Call[] { return this.#calls.slice(); }
    callCount(): number { return this.#calls.length; }
    mockImplementation(fn: Fn): void { this.#run = func(fn, "implementation"); }
    mockImplementationOnce(fn: Fn, onCall?: number): void {
      func(fn, "implementation");
      this.#once.set(whole(onCall ?? this.#calls.length, "onCall", this.#calls.length), fn);
    }
    restore(): void {
      const b = this.#back;
      if (b.object) Object.defineProperty(b.object, b.name!, b.descriptor!); else this.#run = b.original!;
    }
    resetCalls(): void { this.#calls = []; }
  }

  // ---- properties ----

  interface Access { type: "get" | "set"; value: unknown; stack: Error }
  class MockPropertyContext {
    readonly #object: Obj;
    readonly #name: string | symbol;
    readonly #descriptor: PropertyDescriptor;
    readonly #original: unknown;
    #value: unknown;
    #accesses: Access[] = [];
    readonly #once = new Map<number, unknown>();
    constructor(object: Obj, name: string | symbol, value: unknown[]) {
      const d = Object.getOwnPropertyDescriptor(object, name);
      if (!d) throw argValue("propertyName", name, "is not a property of the object");
      this.#object = object;
      this.#name = name;
      this.#descriptor = d;
      this.#original = object[name];
      this.#value = value.length ? value[0] : this.#original;
      Object.defineProperty(object, name, {
        configurable: d.configurable, enumerable: d.enumerable,
        get: () => this.#access("get", this.#value), set: (v: unknown) => this.mockImplementation(v),
      });
    }
    #access(type: "get" | "set", value: unknown): unknown {
      const n = this.#accesses.length;
      if (this.#once.has(n)) { value = this.#once.get(n); this.#once.delete(n); }
      this.#accesses.push({ type, value, stack: new Error() });
      return value;
    }
    get accesses(): Access[] { return this.#accesses.slice(); }
    accessCount(): number { return this.#accesses.length; }
    mockImplementation(value: unknown): void {
      if (!this.#descriptor.writable) throw argValue("propertyName", this.#name, "cannot be set");
      this.#value = this.#access("set", value);
    }
    mockImplementationOnce(value: unknown, onAccess?: number): void { this.#once.set(whole(onAccess ?? this.#accesses.length, "onAccess", this.#accesses.length), value); }
    resetAccesses(): void { this.#accesses = []; }
    restore(): void { Object.defineProperty(this.#object, this.#name, { ...this.#descriptor, value: this.#original }); }
  }

  // ---- timers ----

  const timers = lib.builtin("timers") as Obj, promised = lib.builtin("timers/promises") as Obj & { scheduler: Obj };
  const APIS = ["setTimeout", "setInterval", "setImmediate", "Date", "scheduler.wait"];
  const aborted = (s: AbortSignal) => Object.assign(new Error("The operation was aborted", { cause: s.reason }), { name: "AbortError", code: "ABORT_ERR" });

  class MockTimeout {
    readonly id: number;
    at: number;
    interval: number | undefined;
    readonly run: () => void;
    readonly #clear: (t: unknown) => void;
    constructor(id: number, at: number, interval: number | undefined, run: () => void, clear: (t: unknown) => void) {
      this.id = id; this.at = at; this.interval = interval; this.run = run; this.#clear = clear;
    }
    hasRef(): boolean { return true; }
    ref(): this { return this; }
    unref(): this { return this; }
    refresh(): this { return this; }
    close(): this { this.#clear(this); return this; }
    [Symbol.toPrimitive](): number { return this.id; }
    [Symbol.dispose](): void { this.#clear(this); }
  }

  class MockTimers {
    #enabled = false;
    #now = 0;
    #ids = 1;
    #queue: MockTimeout[] = [];
    #undo: (() => void)[] = [];

    #add(repeat: boolean, fn: Fn, delay: unknown, args: unknown[]): MockTimeout {
      func(fn, "callback");
      let ms = Number(delay ?? 0);
      if (!(ms <= 2 ** 31 - 1)) ms = 1;
      // (An interval of nothing would never let tick() end.)
      const t = new MockTimeout(this.#ids++, this.#now + ms, repeat ? Math.max(ms, 1) : undefined, () => { fn(...args); }, this.#clear);
      this.#queue.push(t);
      return t;
    }
    #clear = (t: unknown): void => {
      const i = this.#queue.findIndex((x) => x === t || (typeof t !== "object" && t !== undefined && x.id === Number(t)));
      if (i >= 0) this.#queue.splice(i, 1)[0]!.interval = undefined;
    };
    #first(): MockTimeout | undefined {
      let best: MockTimeout | undefined;
      for (const t of this.#queue) if (!best || t.at < best.at || (t.at === best.at && t.id < best.id)) best = t;
      return best;
    }
    async #wait(ms: number, value: unknown, o?: { signal?: AbortSignal }): Promise<unknown> {
      const signal = o?.signal;
      if (signal?.aborted) throw aborted(signal);
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      const stop = () => reject(aborted(signal!));
      signal?.addEventListener("abort", stop, { once: true });
      const t = this.#add(false, () => resolve(), ms, []);
      try { await promise; return value; } finally { signal?.removeEventListener("abort", stop); this.#clear(t); }
    }
    async *#every(ms: number, value: unknown, o?: { signal?: AbortSignal }): AsyncGenerator<unknown> {
      const signal = o?.signal;
      if (signal?.aborted) throw aborted(signal);
      let due = 0, wake: () => void = () => {};
      const stop = () => wake();
      signal?.addEventListener("abort", stop, { once: true });
      const t = this.#add(true, () => { due++; wake(); }, ms, []);
      try {
        for (;;) {
          if (signal?.aborted) throw aborted(signal);
          if (due > 0) { due--; yield value; } else await new Promise<void>((r) => { wake = r; });
        }
      } finally { signal?.removeEventListener("abort", stop); this.#clear(t); }
    }
    #date(): DateConstructor {
      const Real = Date;
      if ((Real as unknown as { isMock?: boolean }).isMock) throw nodeError("ERR_INVALID_STATE", "Invalid state: Date is already being mocked!");
      const now = () => this.#now;
      function MockDate(...a: unknown[]): unknown {
        if (!new.target) return new Real(now()).toString();
        return a.length === 0 ? new Real(now()) : Reflect.construct(Real, a);
      }
      const { prototype, ...own } = Object.getOwnPropertyDescriptors(Real);
      void prototype;
      Object.defineProperties(MockDate, own as PropertyDescriptorMap);
      Object.defineProperty(MockDate, "isMock", { value: true, enumerable: true });
      MockDate.prototype = Real.prototype;
      return Object.assign(MockDate, { now, toString: () => Function.prototype.toString.call(Real) }) as unknown as DateConstructor;
    }
    /** Puts `value` at `name` of `on`, and keeps how to put back what was there. */
    #put(on: object, name: string, value: unknown): void {
      const was = Object.getOwnPropertyDescriptor(on, name);
      Object.defineProperty(on, name, { configurable: true, writable: true, enumerable: was?.enumerable ?? true, value });
      this.#undo.push(() => { if (was) Object.defineProperty(on, name, was); else delete (on as Obj)[name]; });
    }
    #need(): void { if (!this.#enabled) throw nodeError("ERR_INVALID_STATE", "Invalid state: You should enable MockTimers first by calling the .enable function"); }

    enable(o: { apis?: string[]; now?: number | Date } = {}): void {
      if (this.#enabled) throw nodeError("ERR_INVALID_STATE", "Invalid state: MockTimers is already enabled!");
      const apis = o.apis ?? APIS, start = o.now instanceof Date ? o.now.getTime() : (o.now ?? 0);
      if (Number.isNaN(start)) throw argValue("now", start, "epoch must be a positive integer");
      if (!Array.isArray(apis)) throw argType("options.apis", "an instance of Array", apis);
      for (const a of apis) if (!APIS.includes(a)) throw argValue("options.apis", a, `option ${a} is not supported`);
      this.#now = this.#time(number(start, "now", -Infinity, Infinity));
      this.#enabled = true;
      const both = (name: string, fn: unknown) => { this.#put(globalThis, name, fn); this.#put(timers, name, fn); };
      for (const api of new Set(apis)) {
        if (api === "Date") this.#put(globalThis, "Date", this.#date());
        else if (api === "scheduler.wait") this.#put(promised.scheduler, "wait", (ms: number, x?: { signal?: AbortSignal }) => this.#wait(ms, undefined, x));
        else {
          both(api, api === "setImmediate" ? (fn: Fn, ...args: unknown[]) => this.#add(false, fn, -1, args) : (fn: Fn, ms?: number, ...args: unknown[]) => this.#add(api === "setInterval", fn, ms, args));
          both(api.replace("set", "clear"), this.#clear);
          this.#put(promised, api, api === "setImmediate" ? (v?: unknown, x?: { signal?: AbortSignal }) => this.#wait(-1, v, x)
            : api === "setTimeout" ? (ms: number, v?: unknown, x?: { signal?: AbortSignal }) => this.#wait(ms, v, x) : (ms: number, v?: unknown, x?: { signal?: AbortSignal }) => this.#every(ms, v, x));
        }
      }
    }
    #time(t: number): number { if (t < 0) throw argValue("time", t, "must be a positive integer"); return t; }
    tick(time = 1): void {
      this.#need();
      this.#now += this.#time(time);
      for (let t = this.#first(); t && t.at <= this.#now; t = this.#first()) {
        t.run();
        // (Its own function may have cleared it.)
        const i = this.#queue.indexOf(t);
        if (i < 0) continue;
        if (t.interval === undefined) this.#queue.splice(i, 1); else t.at += t.interval;
      }
    }
    setTime(time = 0): void {
      this.#time(number(time, "time", -Infinity, Infinity));
      this.#need();
      this.#now = time;
    }
    runAll(): void {
      this.#need();
      if (this.#queue.length) this.tick(Math.max(0, Math.max(...this.#queue.map((t) => t.at)) - this.#now));
    }
    reset(): void {
      if (!this.#enabled) return;
      for (const undo of this.#undo.reverse()) undo();
      this.#undo = [];
      this.#queue = [];
      this.#now = 0;
      this.#enabled = false;
    }
    [Symbol.dispose](): void { this.reset(); }
  }

  // ---- the tracker: `mock`, and each test's `t.mock` ----

  interface Options { times?: number; getter?: boolean; setter?: boolean }
  const isOptions = (v: unknown): v is Options => v !== null && typeof v === "object";
  class Tracker implements MockTracker {
    #mocks: { restore(): void }[] = [];
    #timers: MockTimers | undefined;
    get timers(): MockTimers { return (this.#timers ??= new MockTimers()); }
    fn(original?: Fn | Options, run?: Fn | Options, o?: Options): Fn {
      if (isOptions(original)) { o = original; original = undefined; run = undefined; } else if (isOptions(run)) { o = run; run = undefined; }
      const f = func(original === undefined ? function () {} : original, "original");
      const impl = func(run === undefined ? f : run, "implementation");
      object(o ?? {}, "options");
      return this.#proxy(new MockFunctionContext(impl, { original: f }, times(o?.times ?? Infinity)), f);
    }
    method(on: object, name: string | symbol, run?: Fn | Options, o?: Options): Fn {
      key(name, "methodName");
      if (typeof on !== "function") object(on, "object");
      if (isOptions(run)) { o = run; run = undefined; }
      if (run !== undefined) func(run, "implementation");
      object(o ?? {}, "options");
      const getter = bool(o?.getter ?? false, "options.getter"), setter = bool(o?.setter ?? false, "options.setter"), most = times(o?.times ?? Infinity);
      if (setter && getter) throw argValue("options.setter", setter, "cannot be used with 'options.getter'");
      let d: PropertyDescriptor | undefined;
      for (let x: object | null = on; x && !d; x = Object.getPrototypeOf(x) as object | null) d = Object.getOwnPropertyDescriptor(x, name);
      const original = (getter ? d?.get : setter ? d?.set : d?.value) as Fn | undefined;
      if (!d || typeof original !== "function") throw argValue("methodName", original, "must be a method");
      const mock = this.#proxy(new MockFunctionContext((run as Fn | undefined) ?? original, { descriptor: d, object: on, name }, most), original);
      const { configurable, enumerable } = d;
      Object.defineProperty(on, name, getter ? { configurable, enumerable, get: mock, set: d.set } : setter ? { configurable, enumerable, get: d.get as () => unknown, set: mock as (v: unknown) => void }
        : { configurable, enumerable, writable: d.writable, value: mock });
      return mock;
    }
    #accessor(kind: "getter" | "setter", on: object, name: string | symbol, run?: Fn | Options, o?: Options): Fn {
      if (isOptions(run)) { o = run; run = undefined; }
      if (o?.[kind] === false) throw argValue(`options.${kind}`, false, "cannot be false");
      return this.method(on, name, run, { ...o, [kind]: true });
    }
    getter(on: object, name: string | symbol, run?: Fn | Options, o?: Options): Fn { return this.#accessor("getter", on, name, run, o); }
    setter(on: object, name: string | symbol, run?: Fn | Options, o?: Options): Fn { return this.#accessor("setter", on, name, run, o); }
    property(on: object, name: string | symbol, ...value: unknown[]): object {
      object(on, "object");
      const ctx = new MockPropertyContext(on as Obj, key(name, "propertyName"), value);
      this.#mocks.push(ctx);
      return new Proxy(on, { get: (t, k, r) => (k === "mock" ? ctx : (Reflect.get(t, k, r) as unknown)) });
    }
    module(): never { throw refuse("Mocks of modules (mock.module()) are"); }
    restoreAll(): void { for (const m of this.#mocks) m.restore(); }
    reset(): void {
      this.restoreAll();
      this.#timers?.reset();
      this.#mocks = [];
    }
    #proxy(ctx: MockFunctionContext, original: Fn): Fn {
      this.#mocks.push(ctx);
      const call = (args: unknown[], target: unknown, self: unknown, run: (fn: Fn) => unknown): unknown => {
        const fn = next(ctx);
        let result: unknown, error: unknown;
        try { return (result = run(fn)); } catch (e) { error = e; throw e; } finally {
          track(ctx, { arguments: args, error, result, stack: new Error(), target, this: target ? result : self });
        }
      };
      return new Proxy(original, {
        apply: (_f, self, args: unknown[]) => call(args, undefined, self, (fn) => Reflect.apply(fn, self, args) as unknown),
        construct: (target, args: unknown[], newTarget) => call(args, target, undefined, (fn) => Reflect.construct(fn, args, newTarget)) as object,
        get: (t, k, r) => (k === "mock" ? ctx : (Reflect.get(t, k, r) as unknown)),
      });
    }
  }
  return { tracker: (): MockTracker => new Tracker() };
}
