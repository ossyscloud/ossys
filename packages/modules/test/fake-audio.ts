// A stand-in for the page's audio half, for tests in Node: it implements AudioPort, plays each
// stream's ring by draining it at a simulated rate, and keeps what it "played" so that a test
// can look at it. Time is the test's: `advance(ms)` plays that much, or `run(speed)` plays in
// the background at `speed` times real time.
import { AUDIO_CONTEXT, AUDIO_STATUS, RING, RING_FLAG, SampleRing } from "@ossys/abi";
import type { AudioPort } from "@ossys/kernel";

export interface FakeStream {
  id: number;
  ring: SampleRing;
  /** Everything played so far, interleaved, at the stream's own rate. */
  played: number[];
  /** Frames discarded unheard (the browser's audio was suspended). */
  lost: number;
  /** Whether it has played something since it last ran dry. */
  playing: boolean;
  closed: boolean;
  /** Fractional frames carried between advances. */
  carry: number;
}

export class FakeAudio implements AudioPort {
  /** (Shared, as the page's are: the Audio module may be in a worker of its own, src/node/workers.ts.) */
  readonly status = new Int32Array(new SharedArrayBuffer(AUDIO_STATUS.WORDS * 4));
  readonly streams = new Map<number, FakeStream>();
  /** Streams that have closed, as they were. */
  readonly gone: FakeStream[] = [];
  readonly tones: { frequencyHz: number; durationMs: number; volume: number }[] = [];
  readonly masters: number[] = [];
  readonly calls: string[] = [];
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor(state: "running" | "suspended" | "stalled" | "none" | "unavailable" | "failed" = "running", gesture = state === "running") {
    this.status[AUDIO_STATUS.AVAILABLE] = state === "unavailable" ? 0 : 1;
    this.status[AUDIO_STATUS.GESTURE] = gesture ? 1 : 0;
    this.status[AUDIO_STATUS.STATE] = { running: AUDIO_CONTEXT.RUNNING, suspended: AUDIO_CONTEXT.SUSPENDED, stalled: AUDIO_CONTEXT.STALLED, none: AUDIO_CONTEXT.NONE, unavailable: AUDIO_CONTEXT.NONE, failed: AUDIO_CONTEXT.FAILED }[state];
    this.status[AUDIO_STATUS.RATE] = state === "running" ? 48000 : 0;
  }

  /** The user clicked: the browser lets the audio run. */
  resume(): void {
    this.status[AUDIO_STATUS.GESTURE] = 1;
    this.status[AUDIO_STATUS.STATE] = AUDIO_CONTEXT.RUNNING;
    this.status[AUDIO_STATUS.RATE] = 48000;
  }

  get running(): boolean { return this.status[AUDIO_STATUS.STATE] === AUDIO_CONTEXT.RUNNING; }

  open(id: number, buffer: SharedArrayBuffer): void {
    this.calls.push(`open ${id}`);
    this.streams.set(id, { id, ring: new SampleRing(buffer), played: [], lost: 0, playing: false, closed: false, carry: 0 });
  }

  close(id: number): void {
    this.calls.push(`close ${id}`);
    const s = this.streams.get(id);
    if (s) { s.closed = true; this.gone.push(s); this.streams.delete(id); }
  }

  tone(frequencyHz: number, durationMs: number, volume: number): void {
    this.tones.push({ frequencyHz, durationMs, volume });
  }

  master(gain: number): void { this.masters.push(gain); }

  /** Plays `ms` milliseconds of every stream. While suspended, what is taken is lost (as the page half does it). */
  advance(ms: number): void {
    for (const s of this.streams.values()) {
      s.carry += (s.ring.rate * ms) / 1000;
      const want = Math.floor(s.carry);
      s.carry -= want;
      const out = new Float32Array(want * s.ring.channels);
      const flags = Atomics.load(s.ring.header, RING.FLAGS);
      const got = flags & RING_FLAG.PAUSED ? 0 : s.ring.read(out, want);
      const vol = Atomics.load(s.ring.header, RING.VOLUME) / 65536;
      if (this.running) {
        let peak = 0;
        for (let i = 0; i < got * s.ring.channels; i++) { const v = out[i]! * vol; s.played.push(v); peak = Math.max(peak, Math.abs(v)); }
        if (peak > 0) s.ring.raisePeak(peak);
      } else s.lost += got;
      if (got > 0) s.playing = true;
      else s.ring.read(out, 0); // (a flush is noticed even when nothing is taken)
      if (got < want && s.playing && !(flags & RING_FLAG.PAUSED)) {
        if (!(Atomics.load(s.ring.header, RING.FLAGS) & RING_FLAG.ENDING)) s.ring.noteUnderrun();
        s.playing = false;
      }
    }
  }

  /** Plays in the background at `speed` times real time, in steps of 5 ms of real time. */
  run(speed = 1): void {
    this.stop();
    this.#timer = setInterval(() => this.advance(5 * speed), 5);
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /** The stream with this id, open or not. */
  stream(id: number): FakeStream {
    const s = this.streams.get(id) ?? this.gone.find((g) => g.id === id);
    if (!s) throw new Error(`no stream ${id}`);
    return s;
  }
}
