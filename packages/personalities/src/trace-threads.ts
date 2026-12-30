// The threads of a traced program (ptrace.ts; ADR 0150, "Threads"). A thread is a worker of its own, and nothing outside
// it can stop it or read its stack, so they stop one another: the thread that comes to a stop takes the stop, says that
// all are to stop, waits until they have, and answers the tracer for the whole process; as it goes on, they do.
//
// A thread stops where it looks: at a stop point, at a loop's check, and as a system call ends. One inside a system call
// has nothing to stop: it stays there, and stops if it comes back meanwhile. So that its stack can be shown though it
// sleeps, each thread writes down where it is as it enters a system call, and as it stops.
//
// A tracer may come while the program runs (ptrace.ts, `attached`). Nothing can be handed to a worker that is inside a
// program, so the block is there from the start in a program with threads that may be attached to, made with its second
// thread and given to each: the thread that takes the tracer's request writes there what the others need, and changes
// [1]; they are called to look (posix.ts, `summon`), and look too wherever they would stop.
//
// The block, shared by the process's threads, in 32-bit words:
//   [0] the thread whose stop is on (its id; 0: none)     [1] odd while the program is traced: changed as a tracer comes and goes
//   [2] the thread that steps (0: none)                   [3] the thread that has yet to begin its step
//   [4] which step (stops.ts: into, over, out)            [5] bumped as each thread comes to rest
//   [6] the slot the tracer is met in, [7] the process's handle on its region, [8] the tracer
//   [64..] for each slot of the thread group, 1 while its thread is at rest (stopped, or in a system call)
//   then, for each slot, where its thread was when it last came to rest: the stop point (-1: none), the stack pointer,
//   whether the engine cut the stack, how many frames, and for each its place, its base and the local that holds it.
import { meteredWaitOn } from "@ossys/abi/process";
import { MAX_THREADS } from "./threads.ts";

const W = { STOP: 0, EPOCH: 1, STEPPER: 2, ORDER: 3, KIND: 4, RESTED: 5, SLOT: 6, HANDLE: 7, TRACER: 8 } as const;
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
  /** The [1] this thread last knew: what it is told by the block is of that time, until it asks again (`told`). */
  #epoch = 0;

  constructor(meter: Int32Array, tid: number, slot: () => number, sab = new SharedArrayBuffer(WORDS * 4)) {
    this.sab = sab;
    this.#w = new Int32Array(sab);
    this.#meter = meter;
    this.#tid = tid;
    this.#slot = slot;
  }

  // ---- The tracer -----------------------------------------------------------------------------------

  /** A tracer has come, and is met at `slot` (this thread holds the stop, or is alone): whatever is said of the threads is of one before it. */
  begin(slot: number, handle: number, tracer: number): void {
    const w = this.#w;
    for (let i = 0; i < MAX_THREADS; i++) Atomics.store(w, REST + i, 0);
    for (const [at, value] of [[W.STEPPER, 0], [W.ORDER, 0], [W.SLOT, slot], [W.HANDLE, handle], [W.TRACER, tracer]] as const) Atomics.store(w, at, value);
    this.#epoch = (Atomics.add(w, W.EPOCH, 1) + 1) | 0;
  }
  /** The program is traced no longer: each thread finds out as it next looks. */
  end(): void { if (!this.gone()) this.#epoch = (Atomics.add(this.#w, W.EPOCH, 1) + 1) | 0; }
  /** Whether that has changed since this thread last asked. */
  gone(): boolean { return Atomics.load(this.#w, W.EPOCH) !== this.#epoch; }
  /** The tracer there is now: its slot, the handle and who it is; undefined if there is none. */
  told(): { slot: number; handle: number; tracer: number } | undefined {
    const w = this.#w;
    for (;;) {
      this.#epoch = Atomics.load(w, W.EPOCH);
      const now = { slot: Atomics.load(w, W.SLOT), handle: Atomics.load(w, W.HANDLE), tracer: Atomics.load(w, W.TRACER) };
      if (!this.gone()) return this.#epoch & 1 ? now : undefined;
    }
  }
  /** Takes the stop, if it is nobody's, whether or not the program is traced. */
  hold(): boolean { return Atomics.compareExchange(this.#w, W.STOP, 0, this.#tid) === 0; }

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
  /** Having told the others to stop, waits until they are at rest; `again` calls once more to those that have not heard. */
  settle(others: () => [number, number][], again: () => void): void {
    for (const until = performance.now() + PATIENCE; performance.now() < until;) {
      const seen = Atomics.load(this.#w, W.RESTED);
      if (others().every(([slot, tid]) => tid === this.#tid || this.rests(slot))) return;
      if (meteredWaitOn(this.#meter, this.#w, W.RESTED, seen, 50) === "timed-out") again();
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
}
