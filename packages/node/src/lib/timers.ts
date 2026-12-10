// node:timers and node:timers/promises, on the event loop's own timers (loop.ts).
import { loop, Immediate, Timeout } from "../loop.ts";
import { argType } from "../errors.ts";

type Fn = (...a: unknown[]) => void;
const check = (fn: unknown): Fn => { if (typeof fn !== "function") throw argType("callback", "of type function", fn); return fn as Fn; };

export const timers = {
  setTimeout: (fn: Fn, ms?: number, ...args: unknown[]) => loop.timer(check(fn), ms, args, false),
  setInterval: (fn: Fn, ms?: number, ...args: unknown[]) => loop.timer(check(fn), ms, args, true),
  setImmediate: (fn: Fn, ...args: unknown[]) => loop.immediate(check(fn), args),
  clearTimeout: (t: unknown) => loop.clearTimer(t),
  clearInterval: (t: unknown) => loop.clearTimer(t),
  clearImmediate: (t: unknown) => loop.clearImmediate(t),
};

function abortError(signal?: AbortSignal): Error {
  return Object.assign(new Error("The operation was aborted", { cause: signal?.reason }), { name: "AbortError", code: "ABORT_ERR" });
}
interface Opts { signal?: AbortSignal; ref?: boolean }
function later<T>(arm: (done: () => void) => Timeout | Immediate, value: T, o: Opts = {}): Promise<T> {
  if (o.signal?.aborted) return Promise.reject(abortError(o.signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => { if (h instanceof Timeout) loop.clearTimer(h); else loop.clearImmediate(h); reject(abortError(o.signal)); };
    const h = arm(() => { o.signal?.removeEventListener("abort", onAbort); resolve(value); });
    if (o.ref === false) h.unref();
    o.signal?.addEventListener("abort", onAbort, { once: true });
  });
}
export const promises = {
  setTimeout: <T>(ms?: number, value?: T, o?: Opts) => later((done) => loop.timer(done, ms, [], false), value as T, o),
  setImmediate: <T>(value?: T, o?: Opts) => later((done) => loop.immediate(done, []), value as T, o),
  async *setInterval<T>(ms?: number, value?: T, o: Opts = {}): AsyncGenerator<T> {
    let pending = 0, wake: (() => void) | null = null;
    const t = loop.timer(() => { pending++; wake?.(); }, ms, [], true);
    if (o.ref === false) t.unref();
    try {
      for (;;) {
        if (o.signal?.aborted) throw abortError(o.signal);
        if (pending === 0) await new Promise<void>((r) => { wake = r; o.signal?.addEventListener("abort", () => r(), { once: true }); });
        wake = null;
        if (o.signal?.aborted) throw abortError(o.signal);
        while (pending > 0) { pending--; yield value as T; }
      }
    } finally { loop.clearTimer(t); }
  },
  scheduler: {
    wait: (ms: number, o?: Opts) => later((done) => loop.timer(done, ms, [], false), undefined, o),
    yield: () => later((done) => loop.immediate(done, []), undefined),
  },
};

export function makeTimers(): Record<string, unknown> {
  return { ...timers, promises, active: (t: Timeout) => t.refresh(), unenroll: (t: Timeout) => loop.clearTimer(t), enroll: () => {} };
}
