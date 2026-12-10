// The ring that carries one audio stream's samples from the kernel worker (the Audio module,
// the only writer) to the audio thread (the page's worklet, the only reader), in one
// SharedArrayBuffer. Single producer, single consumer: each side owns one index and only
// reads the other's, with Atomics, so neither ever waits for the other and nothing is posted
// as a message per block.
//
//   Int32 header (HEADER_WORDS words), then `capacity * channels` Float32 samples, interleaved.
//   WPOS       frames written, ever (wraps at 2^32); the writer advances it, after storing the samples
//   RPOS       frames taken, ever; the reader advances it, and `Atomics.notify`s it, which is how a
//              blocked writer wakes without a busy loop
//   FLAGS      CLOSED (the stream is over: the reader goes silent and lets go), PAUSED, and ENDING (the
//              writer is draining: what is buffered is all there is, so running dry is no underrun; a write clears it)
//   VOLUME     the stream's own volume, 0 to 65536 (fixed point)
//   UNDERRUNS  how many times the reader found the ring empty while playing
//   PEAK       the highest |sample| the reader has played (after volume), in 1/32768ths; the reader
//              raises it, anyone may take it back to 0 (for tests and meters)
//   CAPACITY, CHANNELS, RATE   fixed when the ring is made (RATE is the stream's, not the device's)
//   FLUSH      a counter the writer bumps to throw away what is buffered; the reader sees the change
//              and moves RPOS up to WPOS itself, so RPOS has one writer only
//
// The reader (the worklet, packages/desktop/src/audio-worklet.js) is written out again there,
// since it runs where no module of ours can be imported; a test checks the two agree.

export const RING_HEADER_WORDS = 16;
export const RING = { WPOS: 0, RPOS: 1, FLAGS: 2, VOLUME: 3, UNDERRUNS: 4, PEAK: 5, CAPACITY: 6, CHANNELS: 7, RATE: 8, FLUSH: 9 } as const;
export const RING_FLAG = { CLOSED: 1, PAUSED: 2, ENDING: 4 } as const;
export const VOLUME_ONE = 65536;
export const PEAK_ONE = 32768;

/** The words of the control block the page half writes and the kernel worker reads (`AudioPort.status`). */
export const AUDIO_STATUS = { AVAILABLE: 0, STATE: 1, RATE: 2, LATENCY_US: 3, GESTURE: 4, WORDS: 8 } as const;
/** What AUDIO_STATUS.STATE holds. */
/** (STALLED: the user has clicked, and the context has still not started after a while.) */
export const AUDIO_CONTEXT = { NONE: 0, RUNNING: 1, SUSPENDED: 2, FAILED: 3, STALLED: 4 } as const;

/** Seconds of sound a ring holds, and so the most latency a stream adds. */
export const RING_SECONDS = 0.15;

/** How many frames a ring for this rate holds. */
export function ringFrames(rate: number): number {
  return Math.max(1024, Math.round((rate * RING_SECONDS) / 256) * 256);
}

export class SampleRing {
  readonly buffer: SharedArrayBuffer;
  readonly header: Int32Array;
  readonly samples: Float32Array;
  readonly capacity: number;
  readonly channels: number;
  readonly rate: number;
  /** The reader's last seen FLUSH value (for `read`). */
  #flushSeen = 0;

  constructor(buffer: SharedArrayBuffer) {
    this.buffer = buffer;
    this.header = new Int32Array(buffer, 0, RING_HEADER_WORDS);
    this.capacity = this.header[RING.CAPACITY]!;
    this.channels = this.header[RING.CHANNELS]!;
    this.rate = this.header[RING.RATE]!;
    this.samples = new Float32Array(buffer, RING_HEADER_WORDS * 4, this.capacity * this.channels);
  }

  static create(rate: number, channels: number, capacity = ringFrames(rate)): SampleRing {
    const buffer = new SharedArrayBuffer(RING_HEADER_WORDS * 4 + capacity * channels * 4);
    const h = new Int32Array(buffer, 0, RING_HEADER_WORDS);
    h[RING.CAPACITY] = capacity;
    h[RING.CHANNELS] = channels;
    h[RING.RATE] = rate;
    h[RING.VOLUME] = VOLUME_ONE;
    return new SampleRing(buffer);
  }

  // ---- The writer's side -----------------------------------------------------------------

  /** Frames waiting to be taken. */
  buffered(): number {
    return Math.min(this.capacity, Math.max(0, (Atomics.load(this.header, RING.WPOS) - Atomics.load(this.header, RING.RPOS)) | 0));
  }

  /** Frames that can be written now. */
  free(): number {
    return this.capacity - this.buffered();
  }

  /** Writes as many whole frames of `samples` (interleaved) as fit; returns how many. */
  write(samples: Float32Array): number {
    const frames = Math.min(this.free(), Math.floor(samples.length / this.channels));
    if (frames <= 0) return 0;
    const w = Atomics.load(this.header, RING.WPOS) >>> 0;
    const start = w % this.capacity;
    const first = Math.min(frames, this.capacity - start);
    const ch = this.channels;
    this.samples.set(samples.subarray(0, first * ch), start * ch);
    if (first < frames) this.samples.set(samples.subarray(first * ch, frames * ch), 0);
    Atomics.and(this.header, RING.FLAGS, ~RING_FLAG.ENDING);
    Atomics.store(this.header, RING.WPOS, (w + frames) | 0);
    return frames;
  }

  /** Throws away what is buffered (the reader catches up at its next block). */
  flush(): void {
    Atomics.add(this.header, RING.FLUSH, 1);
  }

  setVolume(volume: number): void {
    Atomics.store(this.header, RING.VOLUME, Math.round(Math.min(1, Math.max(0, volume)) * VOLUME_ONE));
  }

  setPaused(paused: boolean): void {
    if (paused) Atomics.or(this.header, RING.FLAGS, RING_FLAG.PAUSED);
    else Atomics.and(this.header, RING.FLAGS, ~RING_FLAG.PAUSED);
  }

  /** Says that what is buffered is all there is (a drain): running dry is then no underrun. */
  setEnding(): void { Atomics.or(this.header, RING.FLAGS, RING_FLAG.ENDING); }

  get paused(): boolean { return (Atomics.load(this.header, RING.FLAGS) & RING_FLAG.PAUSED) !== 0; }

  close(): void {
    Atomics.or(this.header, RING.FLAGS, RING_FLAG.CLOSED);
    // A reader that has nothing to play need not wake for this, but a blocked writer elsewhere might be waiting on the ring.
    Atomics.notify(this.header, RING.RPOS);
  }

  get closed(): boolean { return (Atomics.load(this.header, RING.FLAGS) & RING_FLAG.CLOSED) !== 0; }

  /** Frames taken so far (wraps at 2^32). */
  taken(): number { return Atomics.load(this.header, RING.RPOS) >>> 0; }
  underruns(): number { return Atomics.load(this.header, RING.UNDERRUNS) >>> 0; }

  /** The highest level (0 to 1) played since the last call. */
  takePeak(): number { return Atomics.exchange(this.header, RING.PEAK, 0) / PEAK_ONE; }

  /**
   * Waits until the reader has taken something (RPOS is no longer `seen`), or `ms` has passed.
   * Where `Atomics.waitAsync` exists (Chromium, and Firefox from 145) the wait
   * costs nothing; elsewhere it looks again every few milliseconds.
   */
  wait(seen: number, ms: number): Promise<void> {
    const h = this.header;
    const waitAsync = (Atomics as unknown as { waitAsync?: (a: Int32Array, i: number, v: number, t: number) => { async: boolean; value: Promise<string> | string } }).waitAsync;
    if (typeof waitAsync === "function") {
      const r = waitAsync(h, RING.RPOS, seen | 0, ms);
      return r.async ? (r.value as Promise<string>).then(() => undefined) : Promise.resolve();
    }
    return new Promise((resolve) => {
      const started = Date.now();
      const look = () => (Atomics.load(h, RING.RPOS) !== (seen | 0) || Date.now() - started >= ms ? resolve() : void setTimeout(look, Math.min(4, ms)));
      setTimeout(look, 1);
    });
  }

  /** Whether `wait` is a real wait (not polling) here. */
  static get hasWaitAsync(): boolean {
    return typeof (Atomics as unknown as { waitAsync?: unknown }).waitAsync === "function";
  }

  // ---- The reader's side, without resampling (a reference for tests and fakes; the worklet's own is richer) ----

  /** Takes up to `frames` frames into `out` (interleaved); returns how many. Honours flush and pause. */
  read(out: Float32Array, frames: number): number {
    const h = this.header;
    const flush = Atomics.load(h, RING.FLUSH);
    if (flush !== this.#flushSeen) {
      this.#flushSeen = flush;
      Atomics.store(h, RING.RPOS, Atomics.load(h, RING.WPOS));
      Atomics.notify(h, RING.RPOS);
    }
    if (this.paused || this.closed) return 0;
    const n = Math.min(frames, this.buffered());
    if (n <= 0) return 0;
    const r = Atomics.load(h, RING.RPOS) >>> 0;
    const start = r % this.capacity;
    const first = Math.min(n, this.capacity - start);
    const ch = this.channels;
    out.set(this.samples.subarray(start * ch, (start + first) * ch), 0);
    if (first < n) out.set(this.samples.subarray(0, (n - first) * ch), first * ch);
    Atomics.store(h, RING.RPOS, (r + n) | 0);
    Atomics.notify(h, RING.RPOS);
    return n;
  }

  /** Raises the peak to `level` (0 to 1) if it is higher: what a player does (Atomics has no max). */
  raisePeak(level: number): void {
    const value = Math.round(level * PEAK_ONE);
    for (;;) {
      const now = Atomics.load(this.header, RING.PEAK);
      if (value <= now || Atomics.compareExchange(this.header, RING.PEAK, now, value) === now) return;
    }
  }

  /** Counts an underrun (what the worklet does when it runs dry while playing). */
  noteUnderrun(): void { Atomics.add(this.header, RING.UNDERRUNS, 1); }
}
