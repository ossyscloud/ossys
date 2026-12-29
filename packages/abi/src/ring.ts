// The call transport between a process worker and the kernel: one SharedArrayBuffer holding
// two single-producer, single-consumer byte rings. The process writes requests and reads
// replies; the kernel does the opposite. Each side wakes the other with Atomics.notify, so
// there is no postMessage on the call path.
//
//   Int32 header: [0] request read index   (kernel advances)
//                 [1] request write index  (process advances)
//                 [2] reply read index     (process advances)
//                 [3] reply write index    (kernel advances)
//                 [4] signals waiting for the process (the kernel sets bits, the process clears them)
//                 [5] the size of the process's memory in 64 KiB pages (the process writes)
//                 [6] processor time the process has used, in microseconds, low 32 bits
//                     (the process writes; the kernel reads it often enough to count the wraps)
//                 [7] 0 while the process is waiting for the kernel; otherwise when it last
//                     began to run (see `runStamp`)
//                 [8] 0, or the process's parent now, once the one it was started by has ended (the kernel writes)
//                 [9] the signal the process asked for when its parent ends, or 0 (the process writes)
//                 [10] to [15] nothing yet
//   then `capacity` bytes of request ring and `capacity` bytes of reply ring.
// Indices count bytes and wrap at 2^32; a ring position is index mod capacity.
// A frame is a u32 length followed by that many bytes.

export const HEADER_WORDS = 16;
/** Header words 6 and 7: see the layout above. */
export const CPU_WORD = 6;
export const RUN_WORD = 7;
/** Header words 8 and 9, likewise. */
export const PARENT_WORD = 8;
export const PARENT_SIGNAL_WORD = 9;
/** Who an orphan's parent is said to be: Linux's init, which programs look for (`getppid() == 1`). No process has the id: they start at 2. */
export const ORPHAN_PARENT = 1;

// ---- A worker whose process has ended --------------------------------------------------------
//
// terminate() does not stop a worker at once everywhere: Chromium lets one that never returns to its event loop (a
// program computing, or asleep in Atomics.wait) run on for two seconds before it is stopped by force, and one asleep
// may be woken in that time. The kernel answers no call of a process that has ended, but what needs no call would
// still be done: a word of a shared region written, a lock there taken by a program that is no more. So the kernel
// sets ENDED in word 4 of the buffer of a worker it has stopped (bit 8, SIGKILL's, which no process is ever sent), and
// a worker that sees it sleeps until it is stopped: after every wait below, and before every access to a shared
// region (the personality's shared.ts). A program that only computes still has its processor until Chromium ends it.

export const ENDED = 1 << 8;
/** The header of this worker's own call buffer (startCpuTime). */
let own: Int32Array | undefined;
/** Whether the kernel has ended the process (or the thread) whose call buffer's header this is. */
const ended = (header: Int32Array | undefined): boolean => header !== undefined && header.length > 4 && (Atomics.load(header, 4) & ENDED) !== 0;
/** Returns only in a worker whose process has not ended (after a wait: `header` is the buffer the wait was metered in). */
export function stopIfEnded(header?: Int32Array): void {
  if (ended(own) || (header !== own && ended(header))) for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}
/**
 * The same before an access to a shared region, which a program may make millions of times a second: a plain read of
 * the word (the mark is set once and never cleared, so a read that is late by an access loses nothing), 4 ns less
 * than the atomic one on an access of 50.
 */
export function stopIfEndedAtAccess(): void {
  if (own !== undefined && (own[4]! & ENDED) !== 0) stopIfEnded();
}

// ---- Processor time -------------------------------------------------------------------------
//
// A browser has no clock that says how long a thread has had the processor. But a process is
// one worker, and that worker is either running the program or stopped in Atomics.wait until
// the kernel answers a call (or until a sleep ends). So a process times itself: its processor
// time is the time since its worker was given it to run, less the time it has spent in those
// waits, and every such wait goes through `meteredWait` below. This is real processor time except when the machine
// is so busy that the host takes the thread off the processor while it is not waiting: that
// time is counted too, because nothing here can see it.
//
// There is one process to a worker, so the tally is kept here, in the worker's copy of this
// file, and published in the header of its call buffer, where the kernel reads it without a
// message being sent.

/** (Read once: this is on the path of every call.) */
const TIME_ORIGIN = performance.timeOrigin;
/** Microseconds used by earlier programs of this process (before an exec). */
let cpuBase = 0;
/** Milliseconds this worker has run, up to `runningSince`. */
let ran = 0;
let runningSince = performance.now();

/**
 * A reading of a clock every worker shares, in microseconds, cut to 32 bits and never 0: what
 * word 7 holds while a process runs. The kernel takes the difference from its own reading to
 * say how long a process that has not made a call for a while has been running.
 */
export function runStamp(now = performance.now()): number {
  return ((((TIME_ORIGIN + now) * 1000) >>> 0) | 1) >>> 0;
}

/**
 * Starts the tally, when a worker is given its process to run. `header` is the header of its
 * call buffer; `micros` is what the process has used already (not 0 after an exec). Making
 * the worker and loading its code came before this and is not counted: part of it is work and
 * part of it is waiting, and they cannot be told apart.
 */
export function startCpuTime(header: Int32Array, micros: number): void {
  own = header;
  cpuBase = Math.floor(micros);
  ran = 0;
  runningSince = performance.now();
  Atomics.store(header, RUN_WORD, runStamp(runningSince));
}

/** The processor time this worker's process has used, in microseconds. */
export function cpuTime(): number {
  return cpuBase + Math.floor((ran + (performance.now() - runningSince)) * 1000);
}

/** Atomics.wait, with the time spent in it left out of the process's processor time. */
export function meteredWait(header: Int32Array, index: number, value: number, timeoutMs?: number): "ok" | "not-equal" | "timed-out" {
  ran += performance.now() - runningSince;
  // In this order, and the kernel reads word 6 first: if it looks between the two it sees too
  // little time, never the same stretch twice.
  Atomics.store(header, RUN_WORD, 0);
  Atomics.store(header, CPU_WORD, (cpuBase + Math.floor(ran * 1000)) >>> 0);
  const r = timeoutMs === undefined ? Atomics.wait(header, index, value) : Atomics.wait(header, index, value, timeoutMs);
  stopIfEnded(header);
  runningSince = performance.now();
  Atomics.store(header, RUN_WORD, runStamp(runningSince));
  return r;
}
/**
 * As meteredWait, waiting on a word of another array (a futex in a program's shared memory, a
 * thread group's lock) while the time is kept in `header`.
 */
export function meteredWaitOn(header: Int32Array, on: Int32Array, index: number, value: number, timeoutMs?: number): "ok" | "not-equal" | "timed-out" {
  ran += performance.now() - runningSince;
  Atomics.store(header, RUN_WORD, 0);
  Atomics.store(header, CPU_WORD, (cpuBase + Math.floor(ran * 1000)) >>> 0);
  const r = timeoutMs === undefined ? Atomics.wait(on, index, value) : Atomics.wait(on, index, value, timeoutMs);
  stopIfEnded(header);
  runningSince = performance.now();
  Atomics.store(header, RUN_WORD, runStamp(runningSince));
  return r;
}
/** As meteredWaitOn, without blocking (Atomics.waitAsync), for a program set aside while it waits (the personality's jspi.ts). */
export function meteredWaitOnAsync(header: Int32Array, on: Int32Array, index: number, value: number, timeoutMs: number): Promise<"ok" | "not-equal" | "timed-out"> {
  ran += performance.now() - runningSince;
  Atomics.store(header, RUN_WORD, 0);
  Atomics.store(header, CPU_WORD, (cpuBase + Math.floor(ran * 1000)) >>> 0);
  const w = Atomics.waitAsync(on, index, value, timeoutMs);
  const back = (r: "ok" | "not-equal" | "timed-out"): "ok" | "not-equal" | "timed-out" | Promise<never> => {
    // (A program set aside is not woken once its process has ended.)
    if (ended(header) || ended(own)) return new Promise<never>(() => {});
    runningSince = performance.now();
    Atomics.store(header, RUN_WORD, runStamp(runningSince));
    return r;
  };
  return w.async ? w.value.then(back) : Promise.resolve(back(w.value));
}
const HEADER_BYTES = HEADER_WORDS * 4;
export const DEFAULT_RING_CAPACITY = 1 << 20;

/**
 * Why a call failed before or instead of reaching its method. "signalled": a wait cut short for a freeze, answered only to
 * a program whose C runtime takes it; its payload is how long the call had waited, in milliseconds (u32),
 * then the method's own answer (which the personality's own calls take: client.ts).
 */
export const STATUS = ["ok", "bad-handle", "revoked", "no-such-method", "wrong-type", "bad-message", "too-large", "fault", "signalled"] as const;
export type Status = (typeof STATUS)[number];

export function createCallBuffer(capacity = DEFAULT_RING_CAPACITY): SharedArrayBuffer {
  if (capacity < 64 || (capacity & (capacity - 1)) !== 0) throw new RangeError("ring capacity must be a power of two");
  return new SharedArrayBuffer(HEADER_BYTES + capacity * 2);
}

/** One direction of the buffer, seen from either end. */
export class Ring {
  readonly i32: Int32Array;
  readonly capacity: number;
  /** Header slots of the read and write indices. */
  readonly head: number;
  readonly tail: number;
  readonly #bytes: Uint8Array;

  constructor(sab: SharedArrayBuffer, which: "request" | "reply") {
    this.i32 = new Int32Array(sab, 0, HEADER_WORDS);
    this.capacity = (sab.byteLength - HEADER_BYTES) / 2;
    this.head = which === "request" ? 0 : 2;
    this.tail = this.head + 1;
    this.#bytes = new Uint8Array(sab, HEADER_BYTES + (which === "request" ? 0 : this.capacity), this.capacity);
  }

  /** The largest frame the ring can ever hold. */
  get maxFrame(): number { return this.capacity - 4; }

  #used(): number { return (Atomics.load(this.i32, this.tail) - Atomics.load(this.i32, this.head)) >>> 0; }

  #copyIn(at: number, src: Uint8Array): void {
    const pos = at & (this.capacity - 1);
    const first = Math.min(src.length, this.capacity - pos);
    this.#bytes.set(src.subarray(0, first), pos);
    if (first < src.length) this.#bytes.set(src.subarray(first), 0);
  }
  #copyOut(at: number, n: number): Uint8Array {
    const out = new Uint8Array(n);
    const pos = at & (this.capacity - 1);
    const first = Math.min(n, this.capacity - pos);
    out.set(this.#bytes.subarray(pos, pos + first));
    if (first < n) out.set(this.#bytes.subarray(0, n - first), first);
    return out;
  }

  /** Writes one frame made of `parts` and wakes the reader. False if there is no room yet. */
  tryWrite(...parts: Uint8Array[]): boolean {
    const len = parts.reduce((n, p) => n + p.length, 0);
    if (len > this.maxFrame) throw new RangeError("frame is larger than the ring");
    if (this.capacity - this.#used() < len + 4) return false;
    let at = Atomics.load(this.i32, this.tail) >>> 0;
    const header = new Uint8Array(4);
    new DataView(header.buffer).setUint32(0, len, true);
    this.#copyIn(at, header);
    at += 4;
    for (const p of parts) { this.#copyIn(at, p); at += p.length; }
    Atomics.store(this.i32, this.tail, at | 0);
    Atomics.notify(this.i32, this.tail);
    return true;
  }

  /** Reads one frame (as a private copy) and wakes a writer waiting for room. */
  tryRead(): Uint8Array | null {
    if (this.#used() === 0) return null;
    const at = Atomics.load(this.i32, this.head) >>> 0;
    const len = new DataView(this.#copyOut(at, 4).buffer).getUint32(0, true);
    const frame = this.#copyOut(at + 4, len);
    Atomics.store(this.i32, this.head, (at + 4 + len) | 0);
    Atomics.notify(this.i32, this.head);
    return frame;
  }

  /** Blocks until a frame arrives. Worker threads only. */
  readBlocking(): Uint8Array {
    for (;;) {
      const tail = Atomics.load(this.i32, this.tail);
      const frame = this.tryRead();
      if (frame) return frame;
      meteredWait(this.i32, this.tail, tail);
    }
  }

  /** Blocks until the frame is written. Worker threads only. */
  writeBlocking(...parts: Uint8Array[]): void {
    for (;;) {
      const head = Atomics.load(this.i32, this.head);
      if (this.tryWrite(...parts)) return;
      meteredWait(this.i32, this.head, head);
    }
  }

  /** Resolves when the writer has added something since `tail` was sampled. */
  async dataAfter(tail: number): Promise<void> {
    const w = Atomics.waitAsync(this.i32, this.tail, tail);
    if (w.async) await w.value;
  }
  /** Resolves when the reader has freed room since `head` was sampled. */
  async roomAfter(head: number): Promise<void> {
    const w = Atomics.waitAsync(this.i32, this.head, head);
    if (w.async) await w.value;
  }
  sampleTail(): number { return Atomics.load(this.i32, this.tail); }
  sampleHead(): number { return Atomics.load(this.i32, this.head); }
}

// Frames. Request: u32 call id, u32 method id, u32 handle, then the encoded arguments.
//         Reply:   u32 call id, u8 status, then the encoded result (or a UTF-8 message).

export function requestHeader(callId: number, methodId: number, handle: number): Uint8Array {
  const b = new Uint8Array(12);
  const v = new DataView(b.buffer);
  v.setUint32(0, callId, true);
  v.setUint32(4, methodId, true);
  v.setUint32(8, handle, true);
  return b;
}
export function parseRequest(frame: Uint8Array): { callId: number; methodId: number; handle: number; args: Uint8Array } | null {
  if (frame.length < 12) return null;
  const v = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  return { callId: v.getUint32(0, true), methodId: v.getUint32(4, true), handle: v.getUint32(8, true), args: frame.subarray(12) };
}
export function replyHeader(callId: number, status: Status): Uint8Array {
  const b = new Uint8Array(5);
  new DataView(b.buffer).setUint32(0, callId, true);
  b[4] = STATUS.indexOf(status);
  return b;
}
export function parseReply(frame: Uint8Array): { callId: number; status: Status; payload: Uint8Array } {
  const v = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  return { callId: v.getUint32(0, true), status: STATUS[frame[4] ?? 7] ?? "fault", payload: frame.subarray(5) };
}
