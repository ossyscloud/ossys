// The thread runtime, shared between personalities, not inside one. A thread is another worker running the same
// program on the same shared memory, with a call ring of its own; what its personality keeps for
// the whole process lives here, in a block of shared memory every thread's worker maps: the
// thread group.
//
// The block, in 32-bit words:
//   [0]       the group's lock (0 free, 1 held, 2 held with others waiting)
//   [1]       the lock for the signal masks (held only to read them all, briefly)
//   [2..4]    each section's generation: bumped whenever a thread writes it
//   [5]       how many slots are in use
//   [6]       a freeze under way: a number of its own, set by a thread that takes it, cleared when they carry on
//   [7]       spare (a word to sleep on briefly)
//   [8..13]   each section's length in bytes (two words each: length, spare)
//   [14]      the freezes' numbers, counted
//   [15..19]  libraries loaded while threads run (dylink.ts): the generation of the loader's record (bumped at each
//             change), the loader's lock (the id of the thread holding it, 0 free), where the record is in the
//             program's memory and how long, and a word bumped (and woken) as each thread catches up
//   [32..63]  how often a futex word was woken, counted by the word's address (its low bits): `woken`
//   [64..]    the slots, 8 words each: thread id (0: free), blocked signals (two words), pending
//             thread-directed signals (two words), the futex word it waits on (address + 1; 0
//             none), whether it sleeps on the process's signal word (a count: odd while it does), and the
//             loader's generation it has caught up with (times two, plus one while it waits in a call to the kernel)
//   then, per slot, 32 words: how many of each real-time signal (33 to 64) wait for that thread
//             (they are queued, as Linux queues them: pthread_kill and tgkill of one each time)
//   then the sections, each a fixed area: what the personality keeps per process, as it writes it.
//
// The personality decides what goes in a section and when; this file only keeps them consistent.
import { meteredWaitOn } from "@ossys/abi/process";
import type { SavedLinker } from "./dylink.ts";
import type { ThreadTrace } from "./ptrace.ts";

/** The sections: open files and mappings; the memory allocator's free list; the rest. */
export const SECTION = { FILES: 0, MEMORY: 1, PROCESS: 2 } as const;
export const ALL_SECTIONS = 0b111;
const SECTION_BYTES = [3 << 20, 1 << 20, 1 << 20];
/** Threads a process may have at once, its first included. */
export const MAX_THREADS = 256;

const LOCK = 0, MASK_LOCK = 1, GEN = 2, USED = 5, FREEZE = 6, NAP = 7, LENGTH = 8, FREEZES = 14, SLOTS = 64, SLOT_WORDS = 8;
const WAKES = 32, WAKE_WORDS = 32;
const DL_GEN = 15, DL_LOCK = 16, DL_AT = 17, DL_LENGTH = 18, DL_ACK = 19;
const S = { TID: 0, BLOCKED: 1, BLOCKED_HIGH: 2, PENDING: 3, PENDING_HIGH: 4, PARKED: 5, ASLEEP: 6, DL: 7 } as const;
const QUEUED = SLOTS + MAX_THREADS * SLOT_WORDS;
const HEADER_BYTES = (QUEUED + MAX_THREADS * 32) * 4;
const OFFSETS = SECTION_BYTES.map((_, i) => HEADER_BYTES + SECTION_BYTES.slice(0, i).reduce((n, b) => n + b, 0));
const TOTAL = OFFSETS[2]! + SECTION_BYTES[2]!;

const utf8 = new TextEncoder();
const text = new TextDecoder();

export class ThreadGroup {
  readonly sab: SharedArrayBuffer;
  readonly #w: Int32Array;
  readonly #bytes: Uint8Array;
  /** Where this thread's time spent waiting for the lock is metered (its own call buffer's header). */
  readonly #meter: Int32Array;

  constructor(sab: SharedArrayBuffer, meter: Int32Array) {
    this.sab = sab;
    this.#w = new Int32Array(sab);
    this.#bytes = new Uint8Array(sab);
    this.#meter = meter;
  }

  /** A new group's block (the shared memory is zeroed: no slots, every section empty). */
  static create(meter: Int32Array): ThreadGroup {
    return new ThreadGroup(new SharedArrayBuffer(TOTAL), meter);
  }

  /** The block as a freeze keeps it: its header (locks free) and each section's text. */
  save(): SavedGroup {
    const header = new Int32Array(HEADER_BYTES / 4);
    for (let i = 0; i < header.length; i++) header[i] = Atomics.load(this.#w, i);
    header[LOCK] = 0;
    header[MASK_LOCK] = 0;
    header[FREEZE] = 0;
    header[DL_LOCK] = 0;
    for (let i = 0; i < MAX_THREADS; i++) header[this.#slot(i, S.ASLEEP)] = 0;
    return { header: new Uint8Array(header.buffer), sections: [0, 1, 2].map((s) => this.read(s) ?? "") };
  }

  /** A block made again from what `save` kept: slots, masks, signals waiting and sections as they were. */
  static restore(saved: SavedGroup, meter: Int32Array): ThreadGroup {
    const g = new ThreadGroup(new SharedArrayBuffer(TOTAL), meter);
    new Uint8Array(g.sab).set(saved.header);
    saved.sections.forEach((text, s) => {
      const bytes = utf8.encode(text);
      g.#bytes.set(bytes, OFFSETS[s]!);
      g.#w[LENGTH + s * 2] = bytes.length;
    });
    return g;
  }

  // ---- The lock ---------------------------------------------------------------------------------

  /** Takes the group's lock (Drepper's three-state mutex on a futex word). */
  lock(): void {
    let c = Atomics.compareExchange(this.#w, LOCK, 0, 1);
    if (c === 0) return;
    if (c !== 2) c = Atomics.exchange(this.#w, LOCK, 2);
    while (c !== 0) {
      meteredWaitOn(this.#meter, this.#w, LOCK, 2);
      c = Atomics.exchange(this.#w, LOCK, 2);
    }
  }

  unlock(): void {
    if (Atomics.exchange(this.#w, LOCK, 0) === 2) Atomics.notify(this.#w, LOCK, 1);
  }

  // ---- Sections ---------------------------------------------------------------------------------

  generation(section: number): number { return Atomics.load(this.#w, GEN + section); }

  /** Writes a section (the lock held): the text of it. Returns its new generation. */
  write(section: number, value: string): number {
    const at = OFFSETS[section]!, room = SECTION_BYTES[section]!;
    // (Encoded apart and copied in: browsers do not encode into shared memory.)
    const bytes = utf8.encode(value);
    if (bytes.length >= room) throw new Error("the process's state has outgrown its thread group");
    this.#bytes.set(bytes, at);
    Atomics.store(this.#w, LENGTH + section * 2, bytes.length);
    return Atomics.add(this.#w, GEN + section, 1) + 1;
  }

  /** Reads a section's text (the lock held), or null if no thread has written it yet. */
  read(section: number): string | null {
    const len = Atomics.load(this.#w, LENGTH + section * 2);
    if (len === 0) return null;
    const at = OFFSETS[section]!;
    return text.decode(this.#bytes.slice(at, at + len));
  }

  // ---- Slots ------------------------------------------------------------------------------------

  #slot(i: number, word: number): number { return SLOTS + i * SLOT_WORDS + word; }

  /** A free slot, taken (the lock held), for a thread about to start; -1 if there are as many threads as can be. */
  reserve(blocked: number, blockedHigh: number): number {
    for (let i = 0; i < MAX_THREADS; i++) {
      if (Atomics.load(this.#w, this.#slot(i, S.TID)) !== 0) continue;
      for (let k = 0; k < SLOT_WORDS; k++) Atomics.store(this.#w, this.#slot(i, k), 0);
      for (let k = 0; k < 32; k++) Atomics.store(this.#w, QUEUED + i * 32 + k, 0);
      Atomics.store(this.#w, this.#slot(i, S.TID), -1); // (taken, its id not yet known)
      Atomics.store(this.#w, this.#slot(i, S.BLOCKED), blocked);
      Atomics.store(this.#w, this.#slot(i, S.BLOCKED_HIGH), blockedHigh);
      Atomics.add(this.#w, USED, 1);
      return i;
    }
    return -1;
  }

  name(slot: number, tid: number): void { Atomics.store(this.#w, this.#slot(slot, S.TID), tid); }

  /** The slot goes (its thread has ended, or never started). */
  release(slot: number): void {
    Atomics.store(this.#w, this.#slot(slot, S.TID), 0);
    Atomics.sub(this.#w, USED, 1);
  }

  /** How many threads the process has now. */
  count(): number { return Atomics.load(this.#w, USED); }

  /** The slot of thread `tid`, or -1. */
  find(tid: number): number {
    for (let i = 0; i < MAX_THREADS; i++) if (Atomics.load(this.#w, this.#slot(i, S.TID)) === tid) return i;
    return -1;
  }

  /** Every live thread's slot and id. */
  live(): [number, number][] {
    const out: [number, number][] = [];
    for (let i = 0; i < MAX_THREADS; i++) { const t = Atomics.load(this.#w, this.#slot(i, S.TID)); if (t > 0) out.push([i, t]); }
    return out;
  }

  /** Every slot taken, by a live thread or one about to start. */
  taken(): number[] {
    const out: number[] = [];
    for (let i = 0; i < MAX_THREADS; i++) if (Atomics.load(this.#w, this.#slot(i, S.TID)) !== 0) out.push(i);
    return out;
  }

  /** Every live thread's id. */
  tids(): number[] {
    const out: number[] = [];
    for (let i = 0; i < MAX_THREADS; i++) { const t = Atomics.load(this.#w, this.#slot(i, S.TID)); if (t > 0) out.push(t); }
    return out;
  }

  // ---- Signals ----------------------------------------------------------------------------------

  /**
   * Records a thread's mask and returns the signals (1 to 32) that every thread blocks, which is
   * what the kernel is to be told: a signal for the process is blocked only if no thread takes it.
   * `report` is called with that, under the mask lock, so that reports reach the kernel in order.
   */
  setMask(slot: number, blocked: number, blockedHigh: number, report: (all: number, allHigh: number) => void): void {
    while (Atomics.compareExchange(this.#w, MASK_LOCK, 0, 1) !== 0) meteredWaitOn(this.#meter, this.#w, MASK_LOCK, 1, 1);
    try {
      Atomics.store(this.#w, this.#slot(slot, S.BLOCKED), blocked);
      Atomics.store(this.#w, this.#slot(slot, S.BLOCKED_HIGH), blockedHigh);
      let all = -1, allHigh = -1;
      for (let i = 0; i < MAX_THREADS; i++) {
        if (Atomics.load(this.#w, this.#slot(i, S.TID)) === 0) continue;
        all &= Atomics.load(this.#w, this.#slot(i, S.BLOCKED));
        allHigh &= Atomics.load(this.#w, this.#slot(i, S.BLOCKED_HIGH));
      }
      report(all >>> 0, allHigh >>> 0);
    } finally {
      Atomics.store(this.#w, MASK_LOCK, 0);
      Atomics.notify(this.#w, MASK_LOCK);
    }
  }

  /** A thread's blocked signals: [1 to 32, 33 to 64]. */
  mask(slot: number): [number, number] {
    return [Atomics.load(this.#w, this.#slot(slot, S.BLOCKED)) >>> 0, Atomics.load(this.#w, this.#slot(slot, S.BLOCKED_HIGH)) >>> 0];
  }

  /** A signal for one thread (1 to 64): pending in its slot until it takes it; a real-time one is counted, each taken once. */
  post(slot: number, sig: number): void {
    const word = sig <= 32 ? S.PENDING : S.PENDING_HIGH;
    if (sig > 32) Atomics.add(this.#w, QUEUED + slot * 32 + sig - 33, 1);
    Atomics.or(this.#w, this.#slot(slot, word), (1 << ((sig - 1) & 31)) | 0);
  }

  /** The thread's pending signals: [signals 1 to 32, 33 to 64]. */
  pending(slot: number): [number, number] {
    return [Atomics.load(this.#w, this.#slot(slot, S.PENDING)) >>> 0, Atomics.load(this.#w, this.#slot(slot, S.PENDING_HIGH)) >>> 0];
  }

  /** Takes signal `sig` from the thread's pending set: false if it was not there (another look got it first). */
  take(slot: number, sig: number): boolean {
    const word = sig <= 32 ? S.PENDING : S.PENDING_HIGH;
    const bit = (1 << ((sig - 1) & 31)) | 0;
    if (sig <= 32) return (Atomics.and(this.#w, this.#slot(slot, word), ~bit) & bit) !== 0;
    // A real-time signal: one of those counted. The bit stays while any are left (post counts before
    // it sets the bit, so a bit with none counted is one already taken, and is let go).
    const at = QUEUED + slot * 32 + sig - 33;
    for (;;) {
      const n = Atomics.load(this.#w, at);
      if (n <= 0) { Atomics.and(this.#w, this.#slot(slot, word), ~bit); return false; }
      if (Atomics.compareExchange(this.#w, at, n, n - 1) !== n) continue;
      if (n === 1) {
        Atomics.and(this.#w, this.#slot(slot, word), ~bit);
        if (Atomics.load(this.#w, at) > 0) Atomics.or(this.#w, this.#slot(slot, word), bit);
      }
      return true;
    }
  }

  /**
   * The thread says that it is about to sleep on the process's signal word (and goes on to look once more for a
   * signal of its own), or that it has woken. A wait on a word the poster does not change is lost if the post comes
   * between the look and the wait: see `rouse`.
   */
  sleeping(slot: number, on: boolean): void {
    const at = this.#slot(slot, S.ASLEEP);
    Atomics.add(this.#w, at, 1);
    if (!on) Atomics.notify(this.#w, at);
  }

  /**
   * After `post`: while the thread is asleep (it has said so and not yet woken), runs `wake` (a notify on the
   * word it sleeps on) and waits for it to leave, so a post that came between its look and its wait is not lost.
   * Ends when it has left the wait once, or after two seconds.
   */
  rouse(slot: number, wake: () => void): void {
    const at = this.#slot(slot, S.ASLEEP);
    const count = Atomics.load(this.#w, at);
    if ((count & 1) === 0) return;
    for (let i = 0; i < 2000 && Atomics.load(this.#w, at) === count; i++) {
      wake();
      Atomics.wait(this.#w, at, count, 1);
    }
  }

  /** Where the thread waits on a futex (an address in the program's memory), or 0 when it is not. */
  park(slot: number, address: number): void { Atomics.store(this.#w, this.#slot(slot, S.PARKED), address ? address + 1 : 0); }
  parked(slot: number): number { const a = Atomics.load(this.#w, this.#slot(slot, S.PARKED)); return a ? a - 1 : 0; }

  /** How often the futex word at `address` (or another counted with it) has been woken. */
  woken(address: number): number { return Atomics.load(this.#w, WAKES + ((address >>> 2) & (WAKE_WORDS - 1))); }
  /** Counts a wake of the word at `address`: done before the wake itself. */
  waking(address: number): void { Atomics.add(this.#w, WAKES + ((address >>> 2) & (WAKE_WORDS - 1)), 1); }

  // ---- Libraries loaded while threads run (dylink.ts) ---------------------------------------------

  /** The generation of the loader's record: bumped by each change a thread makes while others run. */
  dlGeneration(): number { return Atomics.load(this.#w, DL_GEN); }

  /** Takes the loader's lock for thread `tid` if it is free. */
  dlTryLock(tid: number): boolean { return Atomics.compareExchange(this.#w, DL_LOCK, 0, tid) === 0; }

  /** Waits a little for the loader's lock to be let go (or anything else to happen: the caller looks again). */
  dlWaitLock(ms: number): void {
    const owner = Atomics.load(this.#w, DL_LOCK);
    if (owner !== 0) meteredWaitOn(this.#meter, this.#w, DL_LOCK, owner, ms);
  }

  dlUnlock(): void { Atomics.store(this.#w, DL_LOCK, 0); Atomics.notify(this.#w, DL_LOCK); }

  /** (The group's lock held.) Where the record is in the program's memory, and its length; [0, 0] if there is none. */
  dlRecord(): [number, number] { return [Atomics.load(this.#w, DL_AT) >>> 0, Atomics.load(this.#w, DL_LENGTH)]; }

  /** (The group's lock held, and the loader's.) A new record: its generation. */
  dlPublish(at: number, length: number): number {
    Atomics.store(this.#w, DL_AT, at | 0);
    Atomics.store(this.#w, DL_LENGTH, length);
    return (Atomics.add(this.#w, DL_GEN, 1) + 1) | 0;
  }

  /**
   * The thread in `slot` has caught up with generation `gen`, and is (`waiting`) or is not in a call to the kernel. A
   * thread that says it waits looks at the generation again when it leaves the call, before the program goes on.
   */
  dlMark(slot: number, gen: number, waiting: boolean): void {
    Atomics.store(this.#w, this.#slot(slot, S.DL), ((gen & 0x3fffffff) << 1) | (waiting ? 1 : 0));
    if (!waiting) { Atomics.add(this.#w, DL_ACK, 1); Atomics.notify(this.#w, DL_ACK); }
  }

  /**
   * Whether a thread other than `self` may still run the program without generation `gen`: one that has not caught up
   * with it and is not waiting where it looks before going on (in a call to the kernel, on a futex, asleep for a signal).
   */
  dlBehind(self: number, gen: number): boolean {
    for (let i = 0; i < MAX_THREADS; i++) {
      if (i === self || Atomics.load(this.#w, this.#slot(i, S.TID)) === 0) continue;
      const w = Atomics.load(this.#w, this.#slot(i, S.DL));
      if (w >>> 1 === (gen & 0x3fffffff) || w & 1) continue;
      if (Atomics.load(this.#w, this.#slot(i, S.PARKED)) !== 0 || Atomics.load(this.#w, this.#slot(i, S.ASLEEP)) & 1) continue;
      return true;
    }
    return false;
  }

  /** How many times threads have said they caught up: read before `dlBehind`, for `dlWaitAck`. */
  dlAcks(): number { return Atomics.load(this.#w, DL_ACK); }

  /** Waits up to `ms` for a thread to say it has caught up, if none has since `seen` (the caller looks again either way). */
  dlWaitAck(seen: number, ms: number): void { meteredWaitOn(this.#meter, this.#w, DL_ACK, seen, ms); }

  // ---- A freeze -------------------------------------------------------------

  /** Whether a freeze is under way: a thread parked on a futex looks only when woken, never by polling. */
  freezing(): boolean { return Atomics.load(this.#w, FREEZE) !== 0; }

  /** The mark of the freeze under way, 0 if none: for `thawed`. */
  mark(): number { return Atomics.load(this.#w, FREEZE); }

  /**
   * A freeze has been taken by thread `self`: marks it with a new number, which it returns for `thawed`, and wakes
   * every other thread parked on a futex so that it looks. (A wake can come just before a thread begins to wait, so a
   * thread still parked is woken again, a few times, 2 ms apart; one that stays parked cannot take the freeze, which
   * then gives up in time.)
   */
  wakeForFreeze(memory: Int32Array, self: number): number {
    // (A number of its own: a thread still coming back from the freeze before clears only that one's mark.)
    let mark: number;
    do mark = (Atomics.add(this.#w, FREEZES, 1) + 1) | 0; while (mark === 0);
    Atomics.store(this.#w, FREEZE, mark);
    for (let round = 0; round < 5; round++) {
      let any = false;
      for (let i = 0; i < MAX_THREADS; i++) {
        const a = i === self ? 0 : Atomics.load(this.#w, this.#slot(i, S.PARKED));
        if (a) { any = true; Atomics.notify(memory, (a - 1) >>> 2); }
      }
      if (!any) break;
      Atomics.wait(this.#w, NAP, 0, 2);
    }
    return mark;
  }

  /** The threads carry on (the freeze was given up, or the snapshot kept with the process running): the mark `mark` goes, unless a later freeze has set its own. */
  thawed(mark: number): void { Atomics.compareExchange(this.#w, FREEZE, mark, 0); }
}

/** A thread group's block as a freeze keeps it. */
export interface SavedGroup { header: Uint8Array; sections: string[] }

/** What the worker that creates a thread hands the new one (through the kernel, by message). */
export interface ThreadImage {
  /** A thread thawed: where its saved stack is, its globals, and what its personality kept; `start` is then not used. */
  thaw?: { asyncify: number; globals: Record<string, number>; frozen: unknown };
  /** The program's memory, shared. */
  memory: WebAssembly.Memory;
  /** The thread group's block. */
  group: SharedArrayBuffer;
  /** Its slot in the group, and the signals it starts with blocked (its creator's). */
  slot: number;
  mask: [number, number];
  /** Where it begins: the entry's arguments (function, argument, thread pointer, TLS block), its stack pointer, and *ptid and *ctid (0: none). */
  start: { fn: number; arg: number; tp: number; tls: number; sp: number; ptid: number; ctid: number };
  /** The libraries its creator has loaded, which it loads again. */
  dl?: SavedLinker;
  /** The time the process has spent frozen that the monotonic clock did not count (ms), which CLOCK_BOOTTIME adds. */
  asleep?: number;
  /** In a process that is traced, or may yet be: what makes the thread traced with it (ptrace.ts). */
  trace?: ThreadTrace;
  /** The control block of the helper that owns the process's video decoders (vdec.ts), where it has one. */
  vdec?: SharedArrayBuffer;
  /** The same of the helper that owns its GPU device (webgpu.ts), or why it has none, as -errno. */
  webgpu?: SharedArrayBuffer | number;
}

/**
 * A futex wait on the program's shared memory: waits while the word at `address` holds `value`,
 * up to `timeoutMs` (Infinity: no limit), metered as waiting. `look` is asked every `sliceMs`
 * (when given) and ends the wait early if it says so (a signal has come). `frozen` is asked only
 * before the wait and when it is woken, never by the clock (a freeze wakes the thread to look).
 * The answer is as Linux's: 0 woken, -11 (EAGAIN) the word held something else, -110 (ETIMEDOUT),
 * or "look" when `look` or `frozen` ended it.
 *
 * On Linux the word is compared once, as the wait begins, and only a wake ends it. Here each slice compares it anew, so
 * `woken` (how often the word has been woken) tells a word that merely changed, for which the wait goes on, from one
 * whose wake fell between two slices. Without `woken`, a changed word ends the wait at the next slice (-11). A wake that
 * was not counted is one for a signal or a freeze: it ends the wait only of a thread that has something `due`.
 */
export function futexWait(memory: Int32Array, meter: Int32Array, address: number, value: number, timeoutMs: number, sliceMs: number, look: (() => boolean) | null, frozen: (() => boolean) | null = null, woken: (() => number) | null = null, due: () => boolean = () => false): number | "look" {
  const index = address >>> 2;
  const seen = woken?.();
  let expect = value;
  const end = timeoutMs === Infinity ? Infinity : performance.now() + timeoutMs;
  for (let first = true; ; first = false) {
    if (look?.() || frozen?.()) return "look";
    if (expect !== value && woken!() !== seen) return 0;
    const left = end - performance.now();
    if (left <= 0) return -110;
    const wait = look ? Math.min(left, sliceMs) : left;
    const r = meteredWaitOn(meter, memory, index, expect, wait === Infinity ? undefined : wait);
    if (r === "not-equal") {
      if (first || !woken) return -11;
      expect = Atomics.load(memory, index); // (then the wakes are looked at: a waker changes the word, counts, and wakes)
    } else if (r === "ok") {
      if (frozen?.()) return "look";
      if (!woken || woken() !== seen) return 0;
      if (due()) return look ? "look" : 0;
    }
  }
}
