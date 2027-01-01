// The browser's video decoder (WebCodecs), the process's side (ADR 0158). A program's worker never returns to
// its event loop, and a VideoDecoder gives its pictures by callbacks, so the decoder is a helper's: a worker of this
// process's own (vdec-worker.ts), made before the program starts, while this worker can still start one, and only
// for a program that imports `ossys.vdec` and was started with OSSYS_WEBCODECS=1. The helper has the program's
// memory, which is shared (a program without threads has no decoder), and a small block of shared memory, the
// control block: every thread of the process maps it, and a call is the caller's words written there, a wake, and a
// wait for the answer. Nothing goes through the kernel, and no message is posted after the first.
//
// What is encoded and what is decoded stay where they are: the helper reads a packet from the program's memory and
// copies a picture's planes straight into it (VideoFrame.copyTo with a layout), where the program said.
//
// The control block, in 32-bit words:
//   [0]       the callers' lock (0 free, 1 held, 2 held with others waiting)
//   [1] [2]   the request's number and the number of the last one answered
//   [3]       the operation
//   [4..9]    its arguments (a decoder's number first, but for an open)
//   [13]      the answer
//   [14]      1 once the helper serves, -1 if it will not (no VideoDecoder there)
//   [15]      1 once the page's side has been told of the block (VIDEO_ACK: the kernel worker's host has it)
//   [16..]    the decoders, 32 words each (SLOT below): what the helper keeps current as pictures come, so that
//             asking whether one waits is a read and waiting for one is a wait on a word, neither a call
//   [528..]   the layers, 16 words each (packages/abi/src/video-layer.ts), which the page maps too
//
// Pictures left where they are (ADR 0159): HOLD takes the first waiting picture without copying it, and answers a
// ticket for it; SHOW draws a ticket's picture in a layer, READ copies it to the program as TAKE does, DROP lets it go.
// A layer is a canvas under one of the process's own windows, which the page makes and hands to the helper over a port
// the two of them have; where it stands is words, which PLACE writes with no call.
//
// The one import, ossys.vdec(op, a, b, c, d, e, f) (packages/c/include/ossys/vdec.h says what each is).
import { LAYER, LAYER_STATE, LAYERS, SURFACE, VIDEO_ACK, VIDEO_BYTES } from "@ossys/abi/process";

export const CTL = { LOCK: 0, REQ: 1, ACK: 2, OP: 3, ARG: 4, RESULT: 13, ALIVE: 14, SLOTS: 16, SLOT_WORDS: 32, MOST: 16 } as const;
/** A decoder's words: a count bumped at each change; pictures waiting; chunks not yet decoded; its state; the first waiting picture. */
export const SLOT = { EVENT: 0, FRAMES: 1, QUEUE: 2, STATE: 3, FORMAT: 4, WIDTH: 5, HEIGHT: 6, TS_LOW: 7, TS_HIGH: 8, MATRIX: 9, RANGE: 10, PRIMARIES: 11, TRANSFER: 12, OUT: 13 } as const;
export const STATE = { FREE: 0, OPEN: 1, DRAINING: 2, ENDED: 3, FAILED: -1 } as const;
export const OP = { OPEN: 1, CONFIGURE: 2, SEND: 3, TAKE: 4, DRAIN: 5, RESET: 6, CLOSE: 7, ERROR: 8, POLL: 9, WAIT: 10, HOLD: 11, READ: 12, DROP: 13, SHOW: 14, LAYER_OPEN: 15, LAYER_STATE: 16, LAYER_PLACE: 17, LAYER_CLOSE: 18 } as const;
/** How many chunks may wait to be decoded before the program is told to wait for a picture, not to send another. */
const BUSY = 3;
const EIO = 5, EBADF = 9, EAGAIN = 11, EINVAL = 22, EMFILE = 24, ENOSYS = 38;
/** How long the helper has to answer (it answers in well under a millisecond; a configuration it asks the browser about, a few). */
const ANSWER_MS = 10_000;

export interface VdecHost {
  /** The control block the helper serves. */
  ctl: SharedArrayBuffer;
  /** The program's memory, as it is now. */
  memory(): ArrayBuffer | SharedArrayBuffer;
  /** Waits on a word of shared memory, counted as waiting, not running. */
  wait(on: Int32Array, index: number, value: number, ms: number): "ok" | "not-equal" | "timed-out";
  /** The surface a layer is to go behind: the window this thread draws in by OpenGL ES, or else presents pixels to. */
  surface(): { token: number; header: Int32Array } | null;
}

export class Vdec {
  readonly #w: Int32Array;
  readonly #host: VdecHost;
  constructor(host: VdecHost) { this.#host = host; this.#w = new Int32Array(host.ctl); }

  /** ossys.vdec. */
  readonly call = (op: number, a: number, b: number, c: number, d: number, e: number, f: number): number => {
    const w = this.#w;
    if (Atomics.load(w, CTL.ALIVE) !== 1) return -ENOSYS;
    if (op === OP.POLL) return this.#poll(a, b >>> 0);
    if (op === OP.WAIT) {
      const base = this.#slot(a);
      if (base < 0) return -EBADF;
      this.#host.wait(w, base + SLOT.EVENT, b, Math.max(0, Math.min(c, 1000)));
      return 0;
    }
    if (op >= OP.LAYER_OPEN && op <= OP.LAYER_CLOSE) return this.#layer(op, a, b >>> 0, c);
    if (op < OP.OPEN || op > OP.SHOW) return -EINVAL;
    // One caller at a time: the helper answers each before it looks at the next.
    while (Atomics.compareExchange(w, CTL.LOCK, 0, 1) !== 0) {
      if (Atomics.compareExchange(w, CTL.LOCK, 1, 2) !== 0) this.#host.wait(w, CTL.LOCK, 2, 50);
    }
    try {
      w[CTL.OP] = op;
      [a, b, c, d, e, f].forEach((v, i) => { w[CTL.ARG + i] = v; });
      const seq = Atomics.add(w, CTL.REQ, 1) + 1;
      Atomics.notify(w, CTL.REQ);
      const until = performance.now() + ANSWER_MS;
      while (Atomics.load(w, CTL.ACK) !== seq) {
        if (performance.now() > until) { Atomics.store(w, CTL.ALIVE, -1); return -EIO; }
        this.#host.wait(w, CTL.ACK, seq - 1, 100);
      }
      return Atomics.load(w, CTL.RESULT);
    } finally {
      if (Atomics.exchange(w, CTL.LOCK, 0) === 2) Atomics.notify(w, CTL.LOCK, 1);
    }
  };

  /** A layer opened, asked after, placed (at the four words at `at`, shown or not) or closed: words alone. */
  #layer(op: number, a: number, at: number, shown: number): number {
    const w = this.#w;
    if (op === OP.LAYER_OPEN) {
      const s = this.#host.surface();
      if (!s) return -EBADF;
      // (The page's side was told of the block before the program started; without it there is nobody to make a canvas.)
      if (Atomics.load(w, VIDEO_ACK) !== 1) return -ENOSYS;
      for (let i = 0; i < LAYERS.MOST; i++) {
        const base = LAYERS.AT + i * LAYERS.WORDS;
        // (A number of its own: what is left of the layer that was here before is told from this one by it.)
        if (Atomics.compareExchange(w, base + LAYER.USED, 0, -1) !== 0) continue;
        for (let j = 1; j < LAYERS.WORDS; j++) Atomics.store(w, base + j, 0);
        Atomics.store(w, base + LAYER.SURFACE, s.token);
        Atomics.store(w, base + LAYER.USED, 1 + ((Math.random() * 0x7ffffffe) | 0));
        if (Atomics.load(s.header, SURFACE.VIDEO) === 0) Atomics.store(s.header, SURFACE.VIDEO, 1);
        return i + 1;
      }
      return -EMFILE;
    }
    const base = LAYERS.AT + (a - 1) * LAYERS.WORDS;
    if (a < 1 || a > LAYERS.MOST || Atomics.load(w, base + LAYER.USED) <= 0) return -EBADF;
    const state = Atomics.load(w, base + LAYER.STATE);
    if (op === OP.LAYER_CLOSE) { Atomics.store(w, base + LAYER.USED, 0); this.#seen(this.#host.surface()); return 0; }
    if (op === OP.LAYER_STATE) return state === LAYER_STATE.FAILED ? -EIO : state;
    const memory = this.#host.memory();
    if (at + 16 > memory.byteLength) return -EINVAL;
    // (A window's surface may be made again, as SDL makes it at each size: the layer goes with the one shown now.)
    const s = this.#host.surface();
    if (s && s.token !== Atomics.load(w, base + LAYER.SURFACE)) Atomics.store(w, base + LAYER.SURFACE, s.token);
    const from = new Int32Array(memory, at, 4);
    for (let i = 0; i < 4; i++) Atomics.store(w, base + LAYER.X + i, from[i]!);
    Atomics.store(w, base + LAYER.SHOWN, shown ? 1 : 0);
    this.#seen(s);
    return state === LAYER_STATE.READY ? 0 : state === LAYER_STATE.FAILED ? -EIO : -EAGAIN;
  }

  /** Says on the surface whether a layer is shown behind it: its pixels' alpha is meant then (surfaces.ts), and otherwise not. */
  #seen(s: { token: number; header: Int32Array } | null): void {
    if (!s) return;
    let video = 1;
    for (let at = LAYERS.AT; at < LAYERS.AT + LAYERS.MOST * LAYERS.WORDS; at += LAYERS.WORDS) {
      if (Atomics.load(this.#w, at + LAYER.USED) > 0 && Atomics.load(this.#w, at + LAYER.SHOWN) === 1 && Atomics.load(this.#w, at + LAYER.SURFACE) === s.token) video = 2;
    }
    Atomics.store(s.header, SURFACE.VIDEO, video);
  }

  #slot(id: number): number {
    return id >= 1 && id <= CTL.MOST ? CTL.SLOTS + (id - 1) * CTL.SLOT_WORDS : -1;
  }

  /** Whether a picture waits, from the decoder's words: 1 (and what it is, 12 words at `info`), 0 send more, 2 wait, 3 the end, or -errno. */
  #poll(id: number, info: number): number {
    const w = this.#w, base = this.#slot(id);
    if (base < 0) return -EBADF;
    const memory = this.#host.memory();
    if (info === 0 || info + 48 > memory.byteLength) return -EINVAL;
    const out = new Int32Array(memory, info, 12);
    // (The event's count first: a change after it is read makes the wait that follows return at once.)
    out[9] = Atomics.load(w, base + SLOT.EVENT);
    const state = Atomics.load(w, base + SLOT.STATE);
    if (state === STATE.FREE) return -EBADF;
    if (state === STATE.FAILED) return -EIO;
    const frames = Atomics.load(w, base + SLOT.FRAMES), queue = Atomics.load(w, base + SLOT.QUEUE);
    out[10] = frames; out[11] = queue;
    if (frames > 0) {
      for (let i = 0; i < 9; i++) out[i] = Atomics.load(w, base + SLOT.FORMAT + i);
      return 1;
    }
    if (state === STATE.ENDED) return 3;
    return state === STATE.DRAINING || queue >= BUSY ? 2 : 0;
  }
}

/**
 * The helper, started: its control block once it serves, or null if it would not start or has no VideoDecoder.
 * `make` gives the worker (the page's own script, at an address its build wrote); it is this worker's own, and ends
 * with it. `offer` posts the block out with the port the page is to reach the helper by (video-layer.ts): it is waited
 * for, a moment at most, since a port on its way from a worker that never returns to its event loop does not arrive in
 * Firefox. Without it there are decoders and no layers.
 */
export async function startHelper(make: () => Worker, memory: WebAssembly.Memory, offer: (ctl: SharedArrayBuffer, port: MessagePort) => void): Promise<SharedArrayBuffer | null> {
  const ctl = new SharedArrayBuffer(VIDEO_BYTES), words = new Int32Array(ctl), channel = new MessageChannel();
  offer(ctl, channel.port2);
  const told = Atomics.waitAsync(words, VIDEO_ACK, 0, 1000);
  const serving = await new Promise<boolean>((resolve) => {
    let worker: Worker;
    const timer = setTimeout(() => resolve(false), 5000);
    const done = (ok: boolean) => { clearTimeout(timer); if (!ok) worker.terminate(); resolve(ok); };
    try { worker = make(); } catch { clearTimeout(timer); resolve(false); return; }
    worker.onmessage = (e: MessageEvent) => done(e.data === "serving");
    worker.onerror = () => done(false);
    worker.postMessage({ ctl, memory, port: channel.port1 }, [channel.port1]);
    kept.push(worker);
  });
  if (told.async) await told.value;
  return serving ? ctl : null;
}
const kept: Worker[] = [];
