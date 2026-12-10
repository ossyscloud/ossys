// node:async_hooks and node:diagnostics_channel, small. AsyncLocalStorage keeps its store for the synchronous part of
// run() and what that part calls; it is not carried across awaits and callbacks (that needs the engine's async
// context, which a browser does not give).
export class AsyncLocalStorage<T> {
  #store: T | undefined;
  #enabled = true;
  static bind<F extends (...a: unknown[]) => unknown>(fn: F): F { return fn; }
  static snapshot(): <R>(fn: (...a: unknown[]) => R, ...args: unknown[]) => R { return (fn, ...args) => fn(...args); }
  getStore(): T | undefined { return this.#enabled ? this.#store : undefined; }
  run<R>(store: T, fn: (...a: unknown[]) => R, ...args: unknown[]): R {
    const was = this.#store;
    this.#store = store;
    this.#enabled = true;
    try { return fn(...args); } finally { this.#store = was; }
  }
  exit<R>(fn: (...a: unknown[]) => R, ...args: unknown[]): R {
    const was = this.#store;
    this.#store = undefined;
    try { return fn(...args); } finally { this.#store = was; }
  }
  enterWith(store: T): void { this.#store = store; this.#enabled = true; }
  disable(): void { this.#enabled = false; this.#store = undefined; }
}
export class AsyncResource {
  readonly type: string;
  constructor(type: string) { this.type = type; }
  runInAsyncScope<R>(fn: (...a: unknown[]) => R, thisArg?: unknown, ...args: unknown[]): R { return fn.apply(thisArg, args); }
  bind<F extends (...a: unknown[]) => unknown>(fn: F): F { return fn.bind(this) as F; }
  static bind<F extends (...a: unknown[]) => unknown>(fn: F): F { return fn; }
  emitDestroy(): this { return this; }
  asyncId(): number { return 1; }
  triggerAsyncId(): number { return 0; }
}
export function makeAsyncHooks(): Record<string, unknown> {
  return {
    AsyncLocalStorage, AsyncResource,
    createHook: () => ({ enable() { return this; }, disable() { return this; } }),
    executionAsyncId: () => 1, triggerAsyncId: () => 0, executionAsyncResource: () => ({}),
  };
}

class Channel {
  readonly name: string | symbol;
  #subscribers: ((message: unknown, name: string | symbol) => void)[] = [];
  constructor(name: string | symbol) { this.name = name; }
  get hasSubscribers(): boolean { return this.#subscribers.length > 0; }
  subscribe(fn: (message: unknown, name: string | symbol) => void): void { this.#subscribers.push(fn); }
  unsubscribe(fn: (message: unknown, name: string | symbol) => void): boolean {
    const i = this.#subscribers.indexOf(fn);
    if (i < 0) return false;
    this.#subscribers.splice(i, 1);
    return true;
  }
  publish(message: unknown): void { for (const fn of this.#subscribers.slice()) { try { fn(message, this.name); } catch (e) { queueMicrotask(() => { throw e; }); } } }
  bindStore(): void {}
  unbindStore(): boolean { return false; }
  runStores<R>(data: unknown, fn: (...a: unknown[]) => R, thisArg?: unknown, ...args: unknown[]): R { this.publish(data); return fn.apply(thisArg, args); }
}
export function makeDiagnosticsChannel(): Record<string, unknown> {
  const channels = new Map<string | symbol, Channel>();
  const channel = (name: string | symbol) => { let c = channels.get(name); if (!c) channels.set(name, (c = new Channel(name))); return c; };
  const tracingChannel = (name: string) => {
    const t = { start: channel(`tracing:${name}:start`), end: channel(`tracing:${name}:end`), asyncStart: channel(`tracing:${name}:asyncStart`), asyncEnd: channel(`tracing:${name}:asyncEnd`), error: channel(`tracing:${name}:error`) };
    return {
      ...t,
      get hasSubscribers() { return Object.values(t).some((c) => c.hasSubscribers); },
      subscribe(h: Record<string, (m: unknown) => void>) { for (const [k, fn] of Object.entries(h)) t[k as keyof typeof t]?.subscribe(fn); },
      unsubscribe(h: Record<string, (m: unknown) => void>) { for (const [k, fn] of Object.entries(h)) t[k as keyof typeof t]?.unsubscribe(fn); },
      traceSync<R>(fn: (...a: unknown[]) => R, ctx: Record<string, unknown> = {}, thisArg?: unknown, ...args: unknown[]): R {
        t.start.publish(ctx);
        try { const r = fn.apply(thisArg, args); ctx.result = r; return r; } catch (e) { ctx.error = e; t.error.publish(ctx); throw e; } finally { t.end.publish(ctx); }
      },
      tracePromise<R>(fn: (...a: unknown[]) => Promise<R>, ctx: Record<string, unknown> = {}, thisArg?: unknown, ...args: unknown[]): Promise<R> {
        t.start.publish(ctx);
        try {
          return fn.apply(thisArg, args).then((r) => { ctx.result = r; t.asyncEnd.publish(ctx); return r; }, (e) => { ctx.error = e; t.error.publish(ctx); t.asyncEnd.publish(ctx); throw e; });
        } finally { t.end.publish(ctx); }
      },
      traceCallback: (fn: (...a: unknown[]) => unknown, _pos: number, _ctx: unknown, thisArg?: unknown, ...args: unknown[]) => fn.apply(thisArg, args),
    };
  };
  return {
    channel, tracingChannel, Channel,
    hasSubscribers: (name: string | symbol) => channels.get(name)?.hasSubscribers ?? false,
    subscribe: (name: string | symbol, fn: (m: unknown, n: string | symbol) => void) => channel(name).subscribe(fn),
    unsubscribe: (name: string | symbol, fn: (m: unknown, n: string | symbol) => void) => channel(name).unsubscribe(fn),
  };
}
