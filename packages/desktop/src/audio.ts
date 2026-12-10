// The page's half of Audio: the browser's audio graph. The Audio
// module in the kernel worker makes a ring in shared memory for each stream and tells us to
// play it; we make an AudioWorkletNode that reads the ring on the audio thread
// (audio-worklet.js), and connect it to a master gain and the speakers. The browser mixes the
// nodes; the worklet resamples each stream from its own rate to the device's. Control (open,
// close, a beep, the master gain) comes by message; samples never do.
//
// The browser keeps audio suspended until the user has clicked or pressed a key on the page.
// Until then nothing plays, and so nothing would take the samples out of the rings, and a
// writer would wait for ever. So while the audio is not running, this half takes them out
// itself at the pace they would be played, and they are lost (the status words say "waiting
// for a click"). The first click or key press resumes the audio, and then the worklets take over.
import { AUDIO_CONTEXT, AUDIO_STATUS, PEAK_ONE, RING, RING_FLAG } from "@ossys/abi";
import type { AudioCommand } from "./protocol.ts";
import { RingReader } from "./audio-worklet.js";
import workletUrl from "./audio-worklet.js?url";

/** How often the page looks at its streams: to stand in for a player that is not running, and to note peaks. */
const TICK_MS = 20;
/** How long after a click the audio may take to start before it is called stalled. */
const STALL_MS = 1500;

interface Stream {
  id: number;
  buffer: SharedArrayBuffer;
  reader: RingReader;
  node: AudioWorkletNode | null;
  /** The worklet is being made (so the ring is left for it). */
  loading: boolean;
  /** Frames this half took out of the ring itself, because no player was running. */
  discarded: number;
  /** Fractional frames carried between ticks. */
  carry: number;
  /** The highest level the stream has reached, as the page has seen it. */
  peak: number;
}

/** What is left to know of a stream after it has closed (for tests and for finding faults). */
export interface StreamRecord { id: number; rate: number; channels: number; framesTaken: number; discarded: number; underruns: number; peak: number }

export class AudioHalf {
  #status: Int32Array | null = null;
  #ctx: AudioContext | null = null;
  #master: GainNode | null = null;
  #gain = 1;
  #workletReady: Promise<boolean> | null = null;
  readonly #streams = new Map<number, Stream>();
  readonly #history: StreamRecord[] = [];
  #timer: ReturnType<typeof setInterval> | undefined;
  #last = 0;
  #gesture = false;
  /** The user has clicked and the context still has not started, after a while. */
  #stalled = false;
  #stallTimer: ReturnType<typeof setTimeout> | undefined;
  #analyser: AnalyserNode | null = null;
  tones = 0;
  /** Beeps asked for while the audio was not running (and so dropped). */
  droppedTones = 0;

  constructor() {
    // (Only the user's own clicks and key presses count with the browser, and so with us: a script's do not.)
    const heard = (event: Event) => { if (event.isTrusted) this.#userGesture(); };
    // (Capture: before the page's own handlers can stop the event. Kept for good: a gesture is a gesture each time.)
    for (const type of ["pointerdown", "mousedown", "keydown", "touchend"]) window.addEventListener(type, heard, { capture: true });
    this.#gesture = !!navigator.userActivation?.hasBeenActive;
    (window as unknown as { __ossysAudio: unknown }).__ossysAudio = this.#debug();
  }

  get available(): boolean {
    return typeof AudioContext !== "undefined" && typeof AudioWorkletNode !== "undefined" && self.crossOriginIsolated;
  }

  /** The kernel worker has made its status block: say what this page can do. */
  attach(status: SharedArrayBuffer): void {
    this.#status = new Int32Array(status);
    this.#status[AUDIO_STATUS.AVAILABLE] = this.available ? 1 : 0;
    this.#status[AUDIO_STATUS.GESTURE] = this.#gesture ? 1 : 0;
    this.#publish();
  }

  /** What the module asked for. */
  handle(command: AudioCommand): void {
    switch (command.op) {
      case "open": return this.#open(command.id, command.ring);
      case "close": return this.#close(command.id);
      case "tone": return this.tone(command.frequencyHz, command.durationMs, command.volume);
      case "master": return this.#setMaster(command.gain);
    }
  }

  /** A beep: also how the desktop's own error beep is made. Dropped while the audio is not running. */
  tone(frequencyHz: number, durationMs: number, volume: number): void {
    const ctx = this.#context();
    if (!ctx || ctx.state !== "running" || !this.#master) { this.droppedTones++; return; }
    this.tones++;
    const now = ctx.currentTime;
    const end = now + durationMs / 1000;
    const osc = ctx.createOscillator();
    const level = ctx.createGain();
    osc.frequency.value = frequencyHz;
    // A short ramp each end, so that it does not click.
    const edge = Math.min(0.01, durationMs / 4000);
    level.gain.setValueAtTime(0, now);
    level.gain.linearRampToValueAtTime(volume, now + edge);
    level.gain.setValueAtTime(volume, end - edge);
    level.gain.linearRampToValueAtTime(0, end);
    osc.connect(level).connect(this.#master);
    osc.start(now);
    osc.stop(end);
    osc.onended = () => { osc.disconnect(); level.disconnect(); };
  }

  // ---- The browser's audio ------------------------------------------------------------------

  /** The user has clicked or pressed a key: the browser will now let sound start. */
  #userGesture(): void {
    this.#gesture = true;
    if (this.#status) this.#status[AUDIO_STATUS.GESTURE] = 1;
    if (this.#ctx && this.#ctx.state !== "running") { void this.#ctx.resume().catch(() => {}); this.#watchStart(); }
  }

  /** After a click and a resume: if the audio is still not running in a moment, say so (there may be no sound device). */
  #watchStart(): void {
    // (Once, not at every key press: the moment is counted from the first click.)
    if (this.#stallTimer !== undefined || this.#stalled) return;
    this.#stallTimer = setTimeout(() => { this.#stallTimer = undefined; this.#stalled = this.#ctx?.state !== "running"; this.#publish(); }, STALL_MS);
  }

  /** The AudioContext, made when first wanted. Null if this browser cannot. */
  #context(): AudioContext | null {
    if (this.#ctx) return this.#ctx;
    if (!this.available) return null;
    try {
      const ctx = new AudioContext({ latencyHint: "interactive" });
      this.#ctx = ctx;
      this.#master = ctx.createGain();
      this.#master.gain.value = this.#gain;
      this.#master.connect(ctx.destination);
      ctx.addEventListener("statechange", () => this.#publish());
      if (ctx.state !== "running") { void ctx.resume().catch(() => {}); if (this.#gesture) this.#watchStart(); }
      this.#publish();
      return ctx;
    } catch (e) {
      console.warn("OSSys: no audio:", e);
      if (this.#status) this.#status[AUDIO_STATUS.STATE] = AUDIO_CONTEXT.FAILED;
      return null;
    }
  }

  /** Writes what the module reads: the context's state, the device's rate and delay. */
  #publish(): void {
    const s = this.#status;
    const ctx = this.#ctx;
    if (!s) return;
    if (this.#gesture) s[AUDIO_STATUS.GESTURE] = 1;
    if (!ctx) return;
    // (A closed or interrupted context counts as suspended: it will not play.)
    if (ctx.state === "running") { this.#stalled = false; clearTimeout(this.#stallTimer); this.#stallTimer = undefined; }
    s[AUDIO_STATUS.STATE] = ctx.state === "running" ? AUDIO_CONTEXT.RUNNING : this.#stalled && this.#gesture ? AUDIO_CONTEXT.STALLED : AUDIO_CONTEXT.SUSPENDED;
    s[AUDIO_STATUS.RATE] = ctx.sampleRate;
    const delay = (ctx.baseLatency || 0) + ((ctx as AudioContext & { outputLatency?: number }).outputLatency || 0);
    s[AUDIO_STATUS.LATENCY_US] = Math.round(delay * 1e6);
  }

  /** The audio worklet's code, loaded once. */
  #worklet(ctx: AudioContext): Promise<boolean> {
    return (this.#workletReady ??= ctx.audioWorklet.addModule(workletUrl).then(() => true, (e: unknown) => {
      console.warn("OSSys: the audio worklet did not load:", e);
      return false;
    }));
  }

  #setMaster(gain: number): void {
    this.#gain = gain;
    // (Straight away: a mute is meant to be heard at once.)
    if (this.#master && this.#ctx) this.#master.gain.setValueAtTime(gain, this.#ctx.currentTime);
  }

  // ---- Streams -------------------------------------------------------------------------------

  #open(id: number, buffer: SharedArrayBuffer): void {
    const reader = new RingReader(buffer);
    const stream: Stream = { id, buffer, reader, node: null, loading: true, discarded: 0, carry: 0, peak: 0 };
    this.#streams.set(id, stream);
    this.#last = performance.now();
    this.#timer ??= setInterval(() => this.#tick(), TICK_MS);
    const ctx = this.#context();
    if (!ctx) { stream.loading = false; return; }
    void this.#worklet(ctx).then((ok) => {
      stream.loading = false;
      if (!ok || this.#streams.get(id) !== stream || reader.flags & RING_FLAG.CLOSED) return;
      try {
        const node = new AudioWorkletNode(ctx, "ossys-stream", { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2], processorOptions: { ring: buffer } });
        // If the processor fails, the page takes over the ring's draining again.
        node.onprocessorerror = () => { stream.node = null; };
        node.connect(this.#master!);
        stream.node = node;
      } catch (e) {
        console.warn("OSSys: could not start a stream:", e);
      }
    });
  }

  #close(id: number): void {
    const s = this.#streams.get(id);
    if (!s) return;
    this.#streams.delete(id);
    s.node?.disconnect();
    s.node = null;
    this.#history.push(this.#record(s));
    if (this.#history.length > 50) this.#history.shift();
    if (this.#streams.size === 0 && this.#timer) { clearInterval(this.#timer); this.#timer = undefined; }
  }

  #record(s: Stream): StreamRecord {
    const h = new Int32Array(s.buffer, 0, 16);
    s.peak = Math.max(s.peak, Atomics.load(h, RING.PEAK) / PEAK_ONE);
    return { id: s.id, rate: s.reader.rate, channels: s.reader.channels, framesTaken: Atomics.load(h, RING.RPOS) >>> 0, discarded: s.discarded, underruns: Atomics.load(h, RING.UNDERRUNS) >>> 0, peak: s.peak };
  }

  /** Whether a player is looking after this stream's ring. */
  #played(s: Stream): boolean {
    return this.#ctx?.state === "running" && (s.node !== null || s.loading);
  }

  #tick(): void {
    const now = performance.now();
    const dt = now - this.#last;
    this.#last = now;
    for (const s of this.#streams.values()) {
      const h = s.reader.h;
      s.peak = Math.max(s.peak, Atomics.load(h, RING.PEAK) / PEAK_ONE);
      if (this.#played(s) || s.reader.flags & (RING_FLAG.PAUSED | RING_FLAG.CLOSED)) { s.carry = 0; continue; }
      // No player: it is as if it played, but nothing is heard.
      s.carry += (s.reader.rate * dt) / 1000;
      const whole = Math.floor(s.carry);
      s.carry -= whole;
      s.discarded += s.reader.discard(whole);
    }
    this.#publish();
  }

  /** The kernel has gone (shut down, or a restart): every stream is over. */
  closeAll(): void {
    for (const s of [...this.#streams.values()]) {
      Atomics.or(s.reader.h, RING.FLAGS, RING_FLAG.CLOSED);
      this.#close(s.id);
    }
  }

  // ---- For tests and for finding faults ------------------------------------------------------

  /** `window.__ossysAudio`: read-only counters, and a tap on the output that tests analyse. */
  #debug() {
    return {
      state: (): string => this.#ctx?.state ?? "none",
      sampleRate: (): number => this.#ctx?.sampleRate ?? 0,
      gesture: (): boolean => this.#gesture,
      /** The words the module reads (AUDIO_STATUS). */
      words: (): number[] => [...(this.#status ?? [])],
      gain: (): number => this.#gain,
      tones: (): number => this.tones,
      droppedTones: (): number => this.droppedTones,
      hasWaitAsync: (): boolean => typeof (Atomics as unknown as { waitAsync?: unknown }).waitAsync === "function",
      /** Streams open now, and those closed (the last 50), with what each consumed and the peak it reached. */
      streams: (): StreamRecord[] => [...this.#streams.values()].map((s) => this.#record(s)),
      finished: (): StreamRecord[] => this.#history.slice(),
      /**
       * What is coming out, after the master gain: the highest sample in the last moments and
       * the frequency with the most energy (from a Fourier transform, to a bin's width).
       */
      measure: (): { peak: number; hz: number; binHz: number; level: number } => {
        const ctx = this.#ctx;
        if (!ctx || !this.#master) return { peak: 0, hz: 0, binHz: 0, level: -Infinity };
        if (!this.#analyser) {
          this.#analyser = ctx.createAnalyser();
          this.#analyser.fftSize = 8192;
          this.#analyser.smoothingTimeConstant = 0;
          this.#master.connect(this.#analyser);
        }
        const a = this.#analyser;
        const wave = new Float32Array(a.fftSize);
        a.getFloatTimeDomainData(wave);
        const spectrum = new Float32Array(a.frequencyBinCount);
        a.getFloatFrequencyData(spectrum);
        let best = 1;
        for (let i = 2; i < spectrum.length; i++) if (spectrum[i]! > spectrum[best]!) best = i;
        const binHz = ctx.sampleRate / a.fftSize;
        return { peak: wave.reduce((m, v) => Math.max(m, Math.abs(v)), 0), hz: best * binHz, binHz, level: spectrum[best]! };
      },
    };
  }
}
