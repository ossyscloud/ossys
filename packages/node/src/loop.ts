// The event loop, in Node's phases: timers, then callbacks of finished work, then the wait for I/O (poll),
// then immediates. The process.nextTick queue runs after each callback, then the microtasks. When nothing is due the
// loop waits in the kernel, on the descriptors it watches and the process's signals, until the next timer: an idle
// Node program costs no processor time and counts as idle. It ends when nothing referenced is left.
import { FsReadiness, type FsDescriptor, type FsPollState, type KernelCall, type Result, type FsErrno, type Stub } from "../../abi/src/process.ts";
import { sys } from "./sys.ts";

/** One descriptor the loop waits on: what it wants (FsReadiness bits) and what to call when it is ready. */
export interface Watch {
  readonly desc: FsDescriptor;
  want: number;
  /** Called with the readiness bits (readable, writable, hang-up, failed) when any wanted one, or a hang-up or failure, holds. */
  ready(bits: number): void;
  /** Whether it keeps the process alive. */
  refed: boolean;
}

interface Tick { fn: (...args: unknown[]) => void; args: unknown[] }

/** A timer as Node gives it (setTimeout, setInterval): an object with ref, unref, refresh, close and a number. */
export class Timeout {
  _idleTimeout: number;
  _onTimeout: ((...a: unknown[]) => void) | null;
  _timerArgs: unknown[];
  _repeat: number | null;
  /** (The loop's.) When it is due, in performance.now() terms, its place among timers due at once, and whether it is armed. */
  at = 0;
  seq = 0;
  armed = false;
  refed = true;
  readonly id: number;
  constructor(fn: (...a: unknown[]) => void, ms: number, args: unknown[], repeat: boolean, id: number) {
    this._onTimeout = fn;
    this._idleTimeout = ms;
    this._timerArgs = args;
    this._repeat = repeat ? ms : null;
    this.id = id;
  }
  ref(): this { if (!this.refed) { this.refed = true; if (this.armed) loop.refs++; } return this; }
  unref(): this { if (this.refed) { this.refed = false; if (this.armed) loop.refs--; } return this; }
  hasRef(): boolean { return this.refed; }
  refresh(): this { if (this.armed) loop.disarm(this); loop.arm(this); return this; }
  close(): this { loop.clearTimer(this); return this; }
  [Symbol.toPrimitive](): number { return this.id; }
  [Symbol.dispose](): void { this.close(); }
}

/** An immediate (setImmediate). */
export class Immediate {
  _onImmediate: ((...a: unknown[]) => void) | null;
  _argv: unknown[];
  refed = true;
  queued = true;
  constructor(fn: (...a: unknown[]) => void, args: unknown[]) { this._onImmediate = fn; this._argv = args; }
  ref(): this { if (!this.refed) { this.refed = true; if (this.queued) loop.refs++; } return this; }
  unref(): this { if (this.refed) { this.refed = false; if (this.queued) loop.refs--; } return this; }
  hasRef(): boolean { return this.refed; }
  [Symbol.dispose](): void { loop.clearImmediate(this); }
}

/** A min-heap of armed timers, by time due and then by the order they were armed in. */
class TimerHeap {
  readonly items: Timeout[] = [];
  #less(a: Timeout, b: Timeout): boolean { return a.at < b.at || (a.at === b.at && a.seq < b.seq); }
  push(t: Timeout): void {
    const h = this.items;
    h.push(t);
    for (let i = h.length - 1; i > 0;) {
      const p = (i - 1) >> 1;
      if (!this.#less(h[i]!, h[p]!)) break;
      [h[i], h[p]] = [h[p]!, h[i]!];
      i = p;
    }
  }
  peek(): Timeout | undefined { return this.items[0]; }
  pop(): Timeout | undefined {
    const h = this.items;
    const top = h[0];
    const last = h.pop();
    if (h.length > 0 && last) {
      h[0] = last;
      for (let i = 0; ;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < h.length && this.#less(h[l]!, h[m]!)) m = l;
        if (r < h.length && this.#less(h[r]!, h[m]!)) m = r;
        if (m === i) break;
        [h[i], h[m]] = [h[m]!, h[i]!];
        i = m;
      }
    }
    return top;
  }
  remove(t: Timeout): void {
    const i = this.items.indexOf(t);
    if (i < 0) return;
    const rest = this.items.splice(i);
    rest.shift();
    for (const x of rest) this.push(x);
  }
}

/** The worker's own setTimeout (the program's is the loop's). */
const nativeTimeout = globalThis.setTimeout.bind(globalThis);
/** A task of the worker's own (not a microtask): what lets every microtask queued so far run first. */
const channel = new MessageChannel();
const turns: (() => void)[] = [];
channel.port1.onmessage = () => turns.shift()?.();
function turn(): Promise<void> {
  return new Promise((resolve) => { turns.push(resolve); channel.port2.postMessage(null); });
}

class Loop {
  /** How many referenced things keep the process alive (timers armed, immediates queued, watches, work held). */
  refs = 0;
  readonly #timers = new TimerHeap();
  #seq = 0;
  #nextId = 1;
  #immediates: Immediate[] = [];
  #pending: (() => void)[] = [];
  readonly #watches = new Set<Watch>();
  #ticks: Tick[] = [];
  #tickScheduled = false;
  /** Native work under way (a WebAssembly compile, a Blob read): the worker's own loop must be let run until it settles. */
  #held = 0;
  /** Set by the process module: dispatches signals, reports what a callback threw. */
  onSignals: (signals: number[]) => void = () => {};
  onError: (e: unknown) => void = (e) => { throw e; };

  // ---- timers ----
  timer(fn: (...a: unknown[]) => void, ms: unknown, args: unknown[], repeat: boolean): Timeout {
    let after = Number(ms);
    if (!(after >= 1 && after <= 2 ** 31 - 1)) after = 1;
    const t = new Timeout(fn, Math.trunc(after), args, repeat, this.#nextId++);
    this.arm(t);
    return t;
  }
  arm(t: Timeout): void {
    t.at = performance.now() + t._idleTimeout;
    t.seq = this.#seq++;
    t.armed = true;
    if (t.refed) this.refs++;
    this.#timers.push(t);
  }
  disarm(t: Timeout): void {
    if (!t.armed) return;
    t.armed = false;
    if (t.refed) this.refs--;
    this.#timers.remove(t);
  }
  clearTimer(t: unknown): void {
    if (t instanceof Timeout) { this.disarm(t); t._onTimeout = null; return; }
    if (typeof t === "number" || typeof t === "string") {
      const found = this.#timers.items.find((x) => x.id === Number(t));
      if (found) this.clearTimer(found);
    }
  }
  immediate(fn: (...a: unknown[]) => void, args: unknown[]): Immediate {
    const im = new Immediate(fn, args);
    this.#immediates.push(im);
    this.refs++;
    return im;
  }
  clearImmediate(im: unknown): void {
    if (!(im instanceof Immediate) || !im.queued) return;
    im.queued = false;
    im._onImmediate = null;
    if (im.refed) this.refs--;
  }

  // ---- ticks ----
  nextTick(fn: (...args: unknown[]) => void, args: unknown[]): void {
    this.#ticks.push({ fn, args });
    if (!this.#tickScheduled) {
      this.#tickScheduled = true;
      queueMicrotask(() => this.runTicks());
    }
  }
  /** Runs the nextTick queue, the ticks they queue included. */
  runTicks(): void {
    this.#tickScheduled = false;
    while (this.#ticks.length > 0) {
      const t = this.#ticks.shift()!;
      try { t.fn(...t.args); } catch (e) { this.onError(e); }
    }
  }

  // ---- work and watches ----
  /** `fn` called back at the loop's next turn (what Node does when work given to its thread pool finishes). */
  defer(fn: () => void): void { this.#pending.push(fn); this.refs++; }
  /** Keeps the process alive, and the worker's own loop turning, until `p` settles. */
  hold<T>(p: Promise<T>): Promise<T> {
    this.#held++;
    this.refs++;
    const done = () => { this.#held--; this.refs--; };
    p.then(done, done);
    return p;
  }
  watch(w: Watch): void { if (!this.#watches.has(w)) { this.#watches.add(w); if (w.refed) this.refs++; } }
  unwatch(w: Watch): void { if (this.#watches.delete(w) && w.refed) this.refs--; }
  setRef(w: Watch, refed: boolean): void {
    if (w.refed === refed) return;
    if (this.#watches.has(w)) this.refs += refed ? 1 : -1;
    w.refed = refed;
  }

  alive(): boolean { return this.refs > 0; }
  /** Whether nothing is to come but one timer: node:test's own, which keeps the process while the last tests end. */
  idle(): boolean { return this.refs <= 1 && this.#timers.items.length <= 1; }

  /** Calls `fn`, then the ticks it queued, then lets the microtasks run: what Node does around every callback. */
  async #call(fn: () => void): Promise<void> {
    try { fn(); } catch (e) { this.onError(e); }
    this.runTicks();
    await turn();
  }

  /** Runs until nothing referenced is left. */
  async run(): Promise<void> {
    await turn();
    for (;;) {
      this.#signals();
      // Timers due now.
      const now = performance.now();
      for (let t = this.#timers.peek(); t && t.at <= now; t = this.#timers.peek()) {
        this.#timers.pop();
        t.armed = false;
        if (t.refed) this.refs--;
        const fn = t._onTimeout;
        if (!fn) continue;
        if (t._repeat !== null) {
          await this.#call(() => fn(...t._timerArgs));
          if (t._onTimeout && !t.armed) this.arm(t);
        } else {
          t._onTimeout = null;
          await this.#call(() => fn(...t._timerArgs));
        }
      }
      // Work finished since the last turn.
      for (const fn of this.#pending.splice(0)) { this.refs--; await this.#call(fn); }
      this.#signals();
      if (!this.alive()) return;
      // The wait: none if there are immediates or finished work, else until the next timer (or for ever).
      const next = this.#timers.peek();
      let wait = this.#immediates.length > 0 || this.#pending.length > 0 ? 0 : next ? Math.max(0, next.at - performance.now()) : Infinity;
      if (this.#held > 0) wait = Math.min(wait, 4);
      await this.#poll(wait);
      // Immediates queued before this point; those they queue wait for the next turn.
      const ims = this.#immediates;
      this.#immediates = [];
      for (const im of ims) {
        if (!im.queued) continue;
        im.queued = false;
        if (im.refed) this.refs--;
        const fn = im._onImmediate;
        if (fn) await this.#call(() => fn(...im._argv));
      }
      // Native work let its callbacks run: a whole turn of the host's own loop (a timer of the worker's own), since a
      // message on our channel may be taken again before the host looks at what else it has (in Node a
      // worker's Atomics.waitAsync, by which an asynchronous kernel call is answered, was seen never to be).
      if (this.#held > 0) await new Promise((r) => nativeTimeout(r, 0));
    }
  }

  #signals(): void {
    const s = sys();
    if (!s.signalled()) return;
    const signals = s.drainSignals();
    if (signals.length > 0) {
      try { this.onSignals(signals); } catch (e) { this.onError(e); }
      this.runTicks();
    }
  }

  /** Waits up to `ms` for a watched descriptor or a signal, then calls the watches that are ready. */
  async #poll(ms: number): Promise<void> {
    const s = sys();
    const watches = [...this.#watches];
    if (watches.length === 0) {
      if (ms > 0) s.sleep(ms);
      return;
    }
    let ready = this.#check(watches, 0);
    if (ready.size === 0 && ms > 0) {
      ready = this.#wait(watches, ms);
      if (ready.size === 0) ready = this.#check(watches, 0);
    }
    for (const [w, bits] of ready) {
      if (!this.#watches.has(w)) continue;
      await this.#call(() => w.ready(bits));
    }
  }

  /** What of the watches is ready now (one call to the kernel for all of them). */
  #check(watches: Watch[], ms: number): Map<Watch, number> {
    const ready = new Map<Watch, number>();
    if (sys().signalled()) return ready;
    if (watches.length === 1) {
      const w = watches[0]!;
      const r = pollOne(w, ms);
      if (r) ready.set(w, r);
      return ready;
    }
    const prepared = watches.map((w) => prepare(w, ms));
    const answers = sys().core.all(prepared.map((p) => p.call));
    answers.forEach((a, i) => {
      const bits = prepared[i]!.bits(a.status, a.payload);
      if (bits) ready.set(watches[i]!, bits);
    });
    return ready;
  }
  /** Waits in the kernel for the first watch to be ready, a signal, or `ms` to pass. */
  #wait(watches: Watch[], ms: number): Map<Watch, number> {
    const s = sys();
    const ready = new Map<Watch, number>();
    if (s.signalled()) return ready;
    if (watches.length === 1) {
      const r = pollOne(watches[0]!, ms === Infinity ? -1 : Math.ceil(ms));
      if (r) ready.set(watches[0]!, r);
      return ready;
    }
    const prepared = watches.map((w) => prepare(w, -1));
    const r = s.core.first(prepared.map((p) => p.call), ms === Infinity ? -1 : Math.ceil(ms));
    if (!r.ok) { s.takeSignals(); return ready; }
    if (r.value) {
      const bits = prepared[r.value.index]!.bits(r.value.status, r.value.payload);
      if (bits) ready.set(watches[r.value.index]!, bits);
    }
    return ready;
  }
}

/** The bits that count for `w` of what an object said it is ready for. */
// (A socket's or WebSocket's poll, ossys:net/network, answers the bits alone; a descriptor's, a poll-state.)
const relevant = (w: Watch, state: FsPollState | number) => (typeof state === "number" ? state : state.ready) & (w.want | FsReadiness.hangUp | FsReadiness.failed);

function pollOne(w: Watch, ms: number): number {
  let r: Result<FsPollState, FsErrno>;
  try { r = w.desc.poll(w.want, ms); } catch { return FsReadiness.failed; }
  if (!r.ok) {
    if (r.error === "intr") { sys().takeSignals(); return 0; }
    return FsReadiness.failed;
  }
  return relevant(w, r.value);
}
function prepare(w: Watch, ms: number): { call: KernelCall; bits(status: number, payload: Uint8Array): number } {
  const stub = w.desc as unknown as Stub;
  const p = stub.client.prepare(stub, "poll", [w.want, ms]);
  return {
    call: p.call as KernelCall,
    bits(status, payload) {
      try {
        const r = p.answer(status, payload) as Result<FsPollState, FsErrno>;
        return r.ok ? relevant(w, r.value) : r.error === "intr" ? 0 : FsReadiness.failed;
      } catch { return FsReadiness.failed; }
    },
  };
}

export const loop = new Loop();
