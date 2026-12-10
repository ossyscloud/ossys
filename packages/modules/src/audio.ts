// Audio: sound output for programs (ossys:audio/output).
//
// This module keeps who owns which stream and routes; it does no mixing and no resampling.
// The page's audio graph does both (packages/desktop/src/audio.ts), each stream being a node
// in it. A stream's samples go to it through a ring in shared memory (SampleRing, in
// @ossys/abi): this module is the ring's only writer, and the page's audio worklet its only
// reader. Back-pressure is the ring being full: a blocked write waits on the ring's read
// index (Atomics.waitAsync where there is one), so nothing is posted per block. Running dry is
// silence, and counted.
//
// Samples are converted to 32-bit floats here, before the ring (the audio thread has a
// deadline of a few milliseconds, and this thread has none), and the channels are left as
// written: the worklet plays one channel from both speakers.
//
// There may be no audio host (a Node test, a page without AudioWorklet): `status` then says
// "unavailable" and `open-output` and `tone` answer `unavailable`. Nothing throws.
//
// It runs in a worker of its own, so the conversion of samples is not done on the
// kernel's thread. The page's status words are shared with that worker as they were with the
// kernel's; opening, closing, beeping and the master gain go from it to the page by message, as
// they did from the kernel's worker; the samples never do. The stored options are asked of the
// kernel as they are read, and their changes are passed on to it (`optionListeners`).
import { AUDIO_CONTEXT, AUDIO_STATUS, err, ok, PEAK_ONE, RING, SampleRing, type AudioError, type AudioLatency, type AudioSampleFormat, type AudioStatus, type AudioStreamImpl, type AudioStreamInfo, type Caller, type Result } from "@ossys/abi";
import type { AudioPort, ModuleDefinition } from "@ossys/kernel";

const MIN_RATE = 8000;
const MAX_RATE = 96000;
const MAX_STREAMS = 16;
const MAX_TONE_MS = 10_000;
/** The most a drain waits for the device's own latency to pass, however large it is reported to be. */
const MAX_DEVICE_WAIT_MS = 500;

const BYTES: Record<AudioSampleFormat, number> = { u8: 1, s16le: 2, f32le: 4 };

/** The legacy values of sound.volume, a three-word choice before the master volume. */
const LEGACY_VOLUME: Record<string, number> = { quiet: 30, normal: 70, loud: 100 };

/** The master volume (0 to 1) a stored option's text means. Absent or unreadable is full. */
export function parseVolume(text: string | undefined): number {
  if (text === undefined || text.trim() === "") return 1;
  const legacy = LEGACY_VOLUME[text.trim().toLowerCase()];
  const n = legacy ?? Number(text);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n / 100)) : 1;
}

/** Interleaved samples as floats (-1 to 1). `bytes` holds whole frames. */
export function toFloats(bytes: Uint8Array, format: AudioSampleFormat): Float32Array {
  if (format === "u8") {
    const out = new Float32Array(bytes.length);
    for (let i = 0; i < bytes.length; i++) out[i] = (bytes[i]! - 128) / 128;
    return out;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (format === "s16le") {
    const out = new Float32Array(bytes.length >> 1);
    for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true) / 32768;
    return out;
  }
  const out = new Float32Array(bytes.length >> 2);
  for (let i = 0; i < out.length; i++) {
    const v = view.getFloat32(i * 4, true);
    out[i] = Number.isNaN(v) ? 0 : Math.min(1, Math.max(-1, v));
  }
  return out;
}

/** Lets a waiting call be cut short by a signal for its caller. */
function interruptible(caller: Caller) {
  let interrupted = false;
  let wake: (() => void) | null = null;
  const forget = caller.onInterrupt(() => { interrupted = true; wake?.(); });
  return {
    get interrupted() { return interrupted; },
    /** Waits for `what`, or for a signal. */
    async wait(what: Promise<unknown>): Promise<void> {
      if (interrupted) return;
      await new Promise<void>((resolve) => { wake = resolve; void what.then(() => resolve(), () => resolve()); });
      wake = null;
    },
    done: forget,
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** What the stream and the module share. */
class Audio {
  readonly port: AudioPort | undefined;
  readonly streams = new Map<number, Stream>();
  /** Underruns of streams that have closed. */
  closedUnderruns = 0;
  #next = 1;
  #lastGain = -1;
  /** The stored options, where there is no desktop to keep them. */
  readonly local = new Map<string, string>();
  readonly #options: () => [string, string][];
  readonly #store: (name: string, value: string) => Promise<void>;

  constructor(port: AudioPort | undefined, options: () => [string, string][], store: (name: string, value: string) => Promise<void>) {
    this.port = port;
    this.#options = options;
    this.#store = store;
  }

  option(name: string): string | undefined {
    for (const [n, v] of this.#options()) if (n === name) return v;
    return this.local.get(name);
  }

  get volume(): number { return parseVolume(this.option("sound.volume")); }
  get muted(): boolean { return this.option("sound.mute") === "on"; }

  /** Tells the page half the master gain, if it has changed. */
  apply(): void {
    const gain = this.muted ? 0 : this.volume;
    if (gain === this.#lastGain) return;
    this.#lastGain = gain;
    this.port?.master(gain);
  }

  async set(name: string, value: string): Promise<void> {
    await this.#store(name, value);
    this.apply();
  }

  /** Whether sound can be made at all. */
  get available(): boolean { return !!this.port && this.port.status[AUDIO_STATUS.AVAILABLE] === 1 && this.port.status[AUDIO_STATUS.STATE] !== AUDIO_CONTEXT.FAILED; }

  nextId(): number { return this.#next++; }

  status(): AudioStatus {
    const base = { sampleRate: 0, streams: this.streams.size, underruns: this.underruns(), outputLatencyUs: 0, volume: this.volume, muted: this.muted };
    if (!this.port) return { ...base, state: "unavailable", message: "There is no audio here: this system has no way to make sound." };
    if (!this.available) return { ...base, state: "unavailable", message: this.port.status[AUDIO_STATUS.AVAILABLE] === 1 ? "The browser could not start its audio." : "This browser has no AudioWorklet, so there is no sound." };
    const s = this.port.status;
    const common = { ...base, sampleRate: s[AUDIO_STATUS.RATE]! >>> 0, outputLatencyUs: s[AUDIO_STATUS.LATENCY_US]! >>> 0 };
    if (s[AUDIO_STATUS.STATE] === AUDIO_CONTEXT.RUNNING) return { ...common, state: "running", message: `Sound is running at ${common.sampleRate} Hz.` };
    const gesture = s[AUDIO_STATUS.GESTURE] === 1;
    if (s[AUDIO_STATUS.STATE] === AUDIO_CONTEXT.STALLED) {
      return { ...common, state: "silent", message: "The browser's audio will not start, although the page has been clicked (is there a sound device?). Streams are accepted, but what they play is lost." };
    }
    if (s[AUDIO_STATUS.STATE] === AUDIO_CONTEXT.SUSPENDED || !gesture) {
      return { ...common, state: "waiting-for-click", message: "Waiting for a click or a key press on the page: the browser keeps sound off until then. Streams are accepted, but what they play is lost." };
    }
    return { ...common, state: "ready", message: "Sound will start when something is played." };
  }

  underruns(): number {
    let n = this.closedUnderruns;
    for (const s of this.streams.values()) n += s.ring.underruns();
    return n >>> 0;
  }
}

/** One open stream: the ring's writer. */
class Stream implements AudioStreamImpl {
  readonly ring: SampleRing;
  readonly #audio: Audio;
  readonly id: number;
  readonly owner: string;
  readonly format: AudioSampleFormat;
  readonly #frameBytes: number;
  /** The start of a frame whose end has not been written yet. */
  #partial: Uint8Array = new Uint8Array(0);
  #played = 0n;
  #lastTaken = 0;
  #closed = false;
  /** Whether anything has been written since the last drain (so that a drain of nothing is at once). */
  #dirty = false;

  constructor(audio: Audio, ring: SampleRing, id: number, owner: string, format: AudioSampleFormat) {
    this.#audio = audio;
    this.ring = ring;
    this.id = id;
    this.owner = owner;
    this.format = format;
    this.#frameBytes = ring.channels * BYTES[format];
  }

  get bufferBytes(): number { return this.ring.capacity * this.#frameBytes; }

  async write(data: Uint8Array, nonblocking: boolean, caller: Caller): Promise<Result<number, AudioError>> {
    if (data.length === 0) return ok(0);
    const fb = this.#frameBytes;
    const total = this.#partial.length + data.length;
    // Not even a whole frame yet: keep it for the next write.
    if (total < fb) { this.#partial = concat(this.#partial, data); return ok(data.length); }
    const frames = Math.floor(total / fb);
    const waiter = interruptible(caller);
    try {
      for (;;) {
        // (Taken before looking, so that a wake that comes between looking and waiting is not lost.)
        const seen = Atomics.load(this.ring.header, RING.RPOS);
        const free = this.ring.free();
        // Wait for room for a good part of the write, not for one frame, so that a fast writer is woken
        // a few times a second rather than at every block the player takes.
        if (free >= Math.min(frames, Math.max(1, this.ring.capacity >> 2)) || (free > 0 && nonblocking)) {
          const n = Math.min(free, frames);
          const need = n * fb - this.#partial.length;
          const whole = n === frames;
          const joined = concat(this.#partial, data.subarray(0, need));
          this.ring.write(toFloats(joined, this.format));
          this.#dirty = true;
          // What follows the last whole frame is kept, and counts as taken.
          if (whole) { this.#partial = data.slice(need); return ok(data.length); }
          this.#partial = new Uint8Array(0);
          return ok(need);
        }
        if (nonblocking) return err("again");
        await waiter.wait(this.ring.wait(seen, 100));
        if (waiter.interrupted) return err("intr");
      }
    } finally {
      waiter.done();
    }
  }

  space(): number {
    return Math.max(0, this.ring.free() * this.#frameBytes - this.#partial.length);
  }

  async waitWritable(timeoutMs: number, caller: Caller): Promise<Result<boolean, AudioError>> {
    const deadline = timeoutMs < 0 ? Infinity : Date.now() + timeoutMs;
    const waiter = interruptible(caller);
    try {
      for (;;) {
        const seen = Atomics.load(this.ring.header, RING.RPOS);
        if (this.ring.free() > 0) return ok(true);
        const left = deadline - Date.now();
        if (left <= 0) return ok(false);
        await waiter.wait(this.ring.wait(seen, Math.min(100, left)));
        if (waiter.interrupted) return err("intr");
      }
    } finally {
      waiter.done();
    }
  }

  async drain(caller: Caller): Promise<Result<void, AudioError>> {
    // What is written is all there is: the player running dry at the end is no underrun.
    this.ring.setEnding();
    const waiter = interruptible(caller);
    try {
      const wrote = this.#dirty;
      this.#dirty = false;
      while (this.ring.buffered() > 0) {
        const seen = Atomics.load(this.ring.header, RING.RPOS);
        await waiter.wait(this.ring.wait(seen, 100));
        if (waiter.interrupted) return err("intr");
      }
      // The last block has been taken, but it has still to get out of the device.
      const device = Math.min(MAX_DEVICE_WAIT_MS, ((this.#audio.port?.status[AUDIO_STATUS.LATENCY_US] ?? 0) >>> 0) / 1000);
      if (wrote && device > 0) await waiter.wait(sleep(device));
      return waiter.interrupted ? err("intr") : ok(undefined);
    } finally {
      waiter.done();
    }
  }

  flush(): void {
    this.ring.flush();
    this.#partial = new Uint8Array(0);
  }

  setVolume(volume: number): Result<void, AudioError> {
    if (!Number.isFinite(volume) || volume < 0 || volume > 1) return err("invalid");
    this.ring.setVolume(volume);
    return ok(undefined);
  }

  pause(paused: boolean): void { this.ring.setPaused(paused); }

  latency(): AudioLatency {
    const buffered = this.ring.buffered();
    const device = (this.#audio.port?.status[AUDIO_STATUS.LATENCY_US] ?? 0) >>> 0;
    return { bufferedFrames: buffered, latencyUs: Math.round((buffered / this.ring.rate) * 1e6) + device };
  }

  info(): AudioStreamInfo {
    const taken = this.ring.taken();
    this.#played += BigInt((taken - this.#lastTaken) >>> 0);
    this.#lastTaken = taken;
    return {
      sampleRate: this.ring.rate, channels: this.ring.channels, format: this.format, bufferBytes: this.bufferBytes,
      framesPlayed: this.#played, underruns: this.ring.underruns(), peak: Atomics.load(this.ring.header, RING.PEAK) / PEAK_ONE,
    };
  }

  takePeak(): number { return this.ring.takePeak(); }

  drop(): void {
    if (this.#closed) return;
    this.#closed = true;
    // Silence at once: the reader sees the flag at its next block, whatever the page half is doing.
    this.ring.close();
    this.#audio.closedUnderruns += this.ring.underruns();
    this.#audio.streams.delete(this.id);
    this.#audio.port?.close(this.id);
  }
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b.slice();
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

export default {
  manifest: {
    title: "Audio", version: "0.1.1", kind: "js", entry: "modules/audio", isolation: "worker",
    exports: ["ossys:audio/output@0.1.0"], imports: [],
    commands: [{ name: "audio", syntax: "*audio", help: "Says whether sound can be made, and what streams are open." }],
  },
  async init(ctx) {
    const host = ctx.host;
    const display = host.display;
    // A stored option is kept by the Wimp (and handed to the screen to keep) if there is one; else here.
    const store = async (name: string, value: string) => {
      try {
        const wimp = await ctx.client.lookupAsync<{ setOptionAsync(name: string, value: string): Promise<unknown> }>("ossys:desktop/wimp@0.10");
        await wimp.setOptionAsync(name, value);
        return;
      } catch { /* no desktop (yet): kept here */ }
      audio.local.set(name, value);
      // (Handed to the screen to keep only from the kernel's worker: in a worker of its own the module has no screen, and keeps it here.)
      if (display && "send" in display) {
        display.options = [...(display.options ?? []).filter(([n]) => n !== name), [name, value]];
        display.send({ type: "option", name, value });
      }
    };
    const audio: Audio = new Audio(host.audio, () => display?.options ?? [], store);
    const heard = (name: string) => { if (name === "sound.volume" || name === "sound.mute") audio.apply(); };
    // (The Wimp may not exist yet: the set belongs to the screen port, and the Wimp calls what is in it.)
    if (display) (display.optionListeners ??= new Set()).add(heard);
    audio.apply();

    return {
      exports: {
        "ossys:audio/output@0.1.0": {
          openOutput(sampleRate, channels, format, caller) {
            if (!audio.port || !audio.available) return err("unavailable");
            if (!Number.isInteger(sampleRate) || sampleRate < MIN_RATE || sampleRate > MAX_RATE) return err("invalid");
            if (channels !== 1 && channels !== 2) return err("invalid");
            if (!(format in BYTES)) return err("invalid");
            if (audio.streams.size >= MAX_STREAMS) return err("too-many");
            const ring = SampleRing.create(sampleRate, channels);
            const id = audio.nextId();
            const stream = new Stream(audio, ring, id, `${caller.name} (${caller.id})`, format);
            audio.streams.set(id, stream);
            audio.port.open(id, ring.buffer);
            return ok(stream);
          },
          tone(frequencyHz, durationMs, volume) {
            if (!audio.port || !audio.available) return err("unavailable");
            if (!(frequencyHz >= 20 && frequencyHz <= 20000) || durationMs < 1 || durationMs > MAX_TONE_MS || !(volume >= 0 && volume <= 1)) return err("invalid");
            audio.port.tone(frequencyHz, durationMs, volume);
            return ok(undefined);
          },
          masterVolume: () => audio.volume,
          async setMasterVolume(volume) {
            if (!Number.isFinite(volume) || volume < 0 || volume > 1) return err("invalid");
            await audio.set("sound.volume", String(Math.round(volume * 100)));
            return ok(undefined);
          },
          masterMuted: () => audio.muted,
          async setMasterMuted(muted) {
            await audio.set("sound.mute", muted ? "on" : "off");
            return ok(undefined);
          },
          status: () => audio.status(),
        },
      },
      areas: () => [...audio.streams.values()].map((s) => ({ name: `audio stream ${s.id}, ${s.owner}`, bytes: s.ring.buffer.byteLength })),
      async command(_name, _tail, out) {
        const s = audio.status();
        await out.write(`State   : ${s.state}\nRate    : ${s.sampleRate} Hz\nVolume  : ${Math.round(s.volume * 100)}%${s.muted ? " (muted)" : ""}\nStreams : ${s.streams}\nUnderruns: ${s.underruns}\n${s.message}\n`);
        for (const st of audio.streams.values()) {
          const i = st.info();
          await out.write(`  ${st.id}: ${i.sampleRate} Hz, ${i.channels} ch, ${i.format}, ${st.owner}, ${i.framesPlayed} frames played\n`);
        }
        return 0;
      },
      final() {
        display?.optionListeners?.delete(heard);
        for (const s of [...audio.streams.values()]) s.drop();
      },
    };
  },
} satisfies ModuleDefinition;
