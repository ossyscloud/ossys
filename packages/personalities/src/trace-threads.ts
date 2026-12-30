// The threads of a traced program (ptrace.ts; ADR 0150, "Threads"). A thread is a worker of its own, and nothing outside
// it can stop it or read its stack, so they stop one another: the thread that comes to a stop takes the stop, says that
// all are to stop, waits until they have, and answers the tracer for the whole process; as it goes on, they do.
//
// A thread stops where it looks: at a stop point, at a loop's check, and as a system call ends. One inside a system call
// has nothing to stop: it stays there, and stops if it comes back meanwhile. So that its stack can be shown though it
// sleeps, each thread writes down where it is as it enters a system call, and as it stops.
//
// The block, shared by the process's threads and made only for a traced program that has them, in 32-bit words:
//   [0] the thread whose stop is on (its id; 0: none)     [1] 1 when the program is traced no longer
//   [2] the thread that steps (0: none)                   [3] the thread that has yet to begin its step
//   [4] which step (stops.ts: into, over, out)            [5] bumped as each thread comes to rest
//   [64..] for each slot of the thread group, 1 while its thread is at rest (stopped, or in a system call)
//   then, for each slot, where its thread was when it last came to rest: the stop point (-1: none), the stack pointer,
//   whether the engine cut the stack, how many frames, and for each its place, its base and the local that holds it.
import { meteredWaitOn } from "@ossys/abi/process";
import { MAX_THREADS } from "./threads.ts";

const W = { STOP: 0, GONE: 1, STEPPER: 2, ORDER: 3, KIND: 4, RESTED: 5 } as const;
const REST = 64, PLACES = REST + MAX_THREADS, PLACE = 2048, WORDS = PLACES + MAX_THREADS * PLACE;
/** How long the stopping thread waits for the others: one that calls nothing and has no checks in its loops is shown as running. */
const PATIENCE = 2000;

/** Where a thread is. */
export interface Place { id: number; sp: number; cut: boolean; frames: [number, number][]; locals: number[] }

export class ThreadStops {
  readonly sab: SharedArrayBuffer;
  readonly #w: Int32Array;
  readonly #meter: Int32Array;
  readonly #tid: number;
  readonly #slot: () => number;

  constructor(meter: Int32Array, tid: number, slot: () => number, sab = new SharedArrayBuffer(WORDS * 4)) {
    this.sab = sab;
    this.#w = new Int32Array(sab);
    this.#meter = meter;
    this.#tid = tid;
    this.#slot = slot;
  }

  // ---- A thread at rest -----------------------------------------------------------------------------

  /** This thread is at rest, at `place` (null: where it was said to be last). */
  rest(place: Place | null): void {
    const slot = this.#slot(), w = this.#w;
    if (place) {
      const at = PLACES + slot * PLACE, n = Math.min(place.frames.length, Math.floor((PLACE - 4) / 3));
      w[at] = place.id; w[at + 1] = place.sp; w[at + 2] = place.cut || n < place.frames.length ? 1 : 0; w[at + 3] = n;
      for (let i = 0; i < n; i++) { w[at + 4 + i * 3] = place.frames[i]![0]; w[at + 5 + i * 3] = place.frames[i]![1]; w[at + 6 + i * 3] = place.locals[i] ?? -1; }
    }
    Atomics.store(w, REST + slot, 1);
    Atomics.add(w, W.RESTED, 1);
    Atomics.notify(w, W.RESTED);
  }
  /** A thread about to be made in `slot`: at rest, and nowhere yet, until it runs. */
  made(slot: number): void { this.#w[PLACES + slot * PLACE + 3] = 0; Atomics.store(this.#w, REST + slot, 1); }

  /** Whether another thread's stop is on. */
  stopping(): boolean { const by = Atomics.load(this.#w, W.STOP); return by !== 0 && by !== this.#tid; }
  /** At rest, waits until no other thread's stop is on. */
  wait(): void { for (let by; (by = Atomics.load(this.#w, W.STOP)) !== 0 && by !== this.#tid;) meteredWaitOn(this.#meter, this.#w, W.STOP, by); }
  /** At rest, goes on with the program, once no other thread's stop is on. */
  run(): void {
    const w = this.#w, at = REST + this.#slot();
    // (Said to run before it looks, as the thread that stops the others says so before it looks at them.)
    for (;;) {
      Atomics.store(w, at, 0);
      if (!this.stopping()) return;
      this.rest(null);
      this.wait();
    }
  }

  // ---- The stop -------------------------------------------------------------------------------------

  /** This thread, at rest, takes the stop, after any other's: false if the program is traced no longer. */
  take(): boolean {
    for (;;) {
      if (this.gone()) return false;
      const by = Atomics.compareExchange(this.#w, W.STOP, 0, this.#tid);
      if (by === 0 || by === this.#tid) return true;
      this.wait();
    }
  }
  /** Having told the others to stop, waits until they are at rest. */
  settle(others: () => [number, number][]): void {
    for (const until = performance.now() + PATIENCE; performance.now() < until;) {
      const seen = Atomics.load(this.#w, W.RESTED);
      if (others().every(([slot, tid]) => tid === this.#tid || this.rests(slot))) return;
      meteredWaitOn(this.#meter, this.#w, W.RESTED, seen, 50);
    }
  }
  rests(slot: number): boolean { return Atomics.load(this.#w, REST + slot) !== 0; }
  /** Where the thread of `slot` is: nowhere, if it runs. */
  place(slot: number): Place {
    const at = PLACES + slot * PLACE, w = this.#w, n = this.rests(slot) ? w[at + 3]! : 0;
    const frames: [number, number][] = [], locals: number[] = [];
    for (let i = 0; i < n; i++) { frames.push([w[at + 4 + i * 3]! >>> 0, w[at + 5 + i * 3]! >>> 0]); locals.push(w[at + 6 + i * 3]!); }
    return n ? { id: w[at]!, sp: w[at + 1]! >>> 0, cut: w[at + 2] === 1, frames, locals } : { id: -1, sp: 0, cut: false, frames, locals };
  }
  /** The stop is over: all go on, and thread `stepper` (0: none) by a step of `kind`, which another than this one begins for itself (`ordered`). */
  release(stepper: number, kind: number): void {
    const w = this.#w;
    Atomics.store(w, W.STEPPER, stepper);
    Atomics.store(w, W.KIND, kind);
    Atomics.store(w, W.ORDER, stepper === this.#tid ? 0 : stepper);
    Atomics.store(w, W.STOP, 0);
    Atomics.notify(w, W.STOP);
  }
  /** Whether the step under way is this thread's. */
  steps(): boolean { return Atomics.load(this.#w, W.STEPPER) === this.#tid; }
  /** The kind of step this thread has been told to make and has not begun (which it then has): -1 if none. */
  ordered(): number { return Atomics.compareExchange(this.#w, W.ORDER, this.#tid, 0) === this.#tid ? Atomics.load(this.#w, W.KIND) : -1; }

  /** The program is traced no longer: each thread finds out as it next looks. */
  end(): void { Atomics.store(this.#w, W.GONE, 1); }
  gone(): boolean { return Atomics.load(this.#w, W.GONE) !== 0; }
}
