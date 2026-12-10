/* global registerProcessor, AudioWorkletProcessor, sampleRate */
// The audio thread's half of a stream. It runs in an AudioWorklet,
// where nothing of ours can be imported, so the ring's layout is written out again here (the
// constants must equal packages/abi/src/sample-ring.ts: a test checks them).
//
// Each stream is one node. It reads its ring (a SharedArrayBuffer given in processorOptions)
// at the stream's own sample rate and writes the device's, 128 frames at a time, resampling
// by linear interpolation: simple, correct in pitch, and not high fidelity (it does not
// filter, so a low rate shows some imaging, and a rate above the device's some aliasing). The
// browser mixes the nodes. Mono is played from both speakers. An empty ring gives silence
// and counts one underrun; no message is posted for any of it.

export const RING = { WPOS: 0, RPOS: 1, FLAGS: 2, VOLUME: 3, UNDERRUNS: 4, PEAK: 5, CAPACITY: 6, CHANNELS: 7, RATE: 8, FLUSH: 9 };
export const RING_FLAG = { CLOSED: 1, PAUSED: 2, ENDING: 4 };
export const RING_HEADER_WORDS = 16;
const VOLUME_ONE = 65536;
const PEAK_ONE = 32768;

/** Raises the ring's peak to `value` if it is higher (Atomics has no max). */
export function raisePeak(h, value) {
  for (;;) {
    const now = Atomics.load(h, RING.PEAK);
    if (value <= now || Atomics.compareExchange(h, RING.PEAK, now, value) === now) return;
  }
}

/** Reads one ring, as the audio thread does (also used by the page, to drain a ring that no worklet is playing). */
export class RingReader {
  constructor(buffer) {
    this.h = new Int32Array(buffer, 0, RING_HEADER_WORDS);
    this.capacity = this.h[RING.CAPACITY];
    this.channels = this.h[RING.CHANNELS];
    this.rate = this.h[RING.RATE];
    this.data = new Float32Array(buffer, RING_HEADER_WORDS * 4, this.capacity * this.channels);
    this.flushSeen = Atomics.load(this.h, RING.FLUSH);
    // Interpolation state: the frame before the one at RPOS, and how far between them we are.
    this.prevL = 0; this.prevR = 0; this.frac = 0;
    this.playing = false;
    this.volume = Atomics.load(this.h, RING.VOLUME) / VOLUME_ONE;
  }

  get flags() { return Atomics.load(this.h, RING.FLAGS); }

  /** Applies a flush the writer asked for: everything buffered is thrown away. */
  #catchUp() {
    const f = Atomics.load(this.h, RING.FLUSH);
    if (f === this.flushSeen) return;
    this.flushSeen = f;
    Atomics.store(this.h, RING.RPOS, Atomics.load(this.h, RING.WPOS));
    Atomics.notify(this.h, RING.RPOS);
    this.prevL = this.prevR = 0; this.frac = 0;
  }

  /** Throws away `frames` frames at the stream's rate, as if played (the page's stand-in for a player). */
  discard(frames) {
    this.#catchUp();
    const avail = (Atomics.load(this.h, RING.WPOS) - Atomics.load(this.h, RING.RPOS)) | 0;
    const n = Math.min(frames, Math.max(0, avail));
    if (n > 0) { Atomics.add(this.h, RING.RPOS, n); Atomics.notify(this.h, RING.RPOS); }
    return n;
  }

  /**
   * Fills `left` and `right` (the same length; the same array for mono output) with the next
   * stretch of sound at `outRate`. Returns false once the stream is closed and silent.
   *
   * Between two output samples the reader is at `frac` of the way from the frame before the
   * one at RPOS (`prev`) to that one (`cur`). A source frame is consumed (RPOS moves past it)
   * once the position has gone beyond it, and only then can the writer have its room back.
   */
  render(left, right, outRate) {
    const h = this.h;
    const n = left.length;
    const stereo = right !== left;
    const flags = Atomics.load(h, RING.FLAGS);
    if (flags & RING_FLAG.CLOSED) { left.fill(0); if (stereo) right.fill(0); return false; }
    this.#catchUp();
    if (flags & RING_FLAG.PAUSED) { left.fill(0); if (stereo) right.fill(0); this.playing = false; return true; }
    const target = Atomics.load(h, RING.VOLUME) / VOLUME_ONE;
    let vol = this.volume;
    const step = (target - vol) / n;
    const ratio = this.rate / outRate;
    const cap = this.capacity, ch = this.channels, data = this.data;
    let rp = Atomics.load(h, RING.RPOS);
    let avail = (Atomics.load(h, RING.WPOS) - rp) | 0;
    if (avail < 0) avail = 0;
    const start = rp, avail0 = avail;
    let prevL = this.prevL, prevR = this.prevR, frac = this.frac;
    let peak = 0;
    let i = 0;
    for (; i < n; i++) {
      // Pass over the source frames the position has gone beyond.
      while (frac >= 1 && avail > 0) {
        const at = (rp >>> 0) % cap * ch;
        prevL = data[at]; prevR = ch > 1 ? data[at + 1] : prevL;
        rp = (rp + 1) | 0; avail--; frac -= 1;
      }
      if (frac >= 1) break; // it needs a frame that has not been written
      let l = prevL, r = prevR;
      if (frac > 0) {
        if (avail === 0) break; // between two frames, and the second is not here
        const at = (rp >>> 0) % cap * ch;
        const cl = data[at], cr = ch > 1 ? data[at + 1] : cl;
        l += (cl - l) * frac; r += (cr - r) * frac;
      }
      vol += step;
      l *= vol; r *= vol;
      left[i] = l;
      if (stereo) right[i] = r;
      const m = Math.max(Math.abs(l), Math.abs(r));
      if (m > peak) peak = m;
      frac += ratio;
    }
    // Take the frames that the position is now beyond, so that a stream that has been played to its end is empty.
    while (frac >= 1 && avail > 0) {
      const at = (rp >>> 0) % cap * ch;
      prevL = data[at]; prevR = ch > 1 ? data[at + 1] : prevL;
      rp = (rp + 1) | 0; avail--; frac -= 1;
    }
    if (i < n) {
      left.fill(0, i);
      if (stereo) right.fill(0, i);
      // Ran dry: one underrun for each time it happens, not for each block of silence, and none
      // when the writer has said that what it wrote is all there is (drain).
      if ((this.playing || avail0 > 0) && !(Atomics.load(h, RING.FLAGS) & RING_FLAG.ENDING)) Atomics.add(h, RING.UNDERRUNS, 1);
      this.playing = false;
    } else this.playing = true;
    this.volume = target;
    this.prevL = prevL; this.prevR = prevR; this.frac = frac;
    if (peak > 0) raisePeak(h, Math.round(peak * PEAK_ONE));
    const taken = (rp - start) | 0;
    if (taken > 0) {
      Atomics.add(h, RING.RPOS, taken);
      Atomics.notify(h, RING.RPOS);
    }
    return true;
  }
}

if (typeof registerProcessor === "function") {
  registerProcessor("ossys-stream", class extends AudioWorkletProcessor {
    constructor(options) {
      super();
      this.reader = new RingReader(options.processorOptions.ring);
    }

    process(_inputs, outputs) {
      const out = outputs[0];
      const left = out[0];
      return this.reader.render(left, out.length > 1 ? out[1] : left, sampleRate);
    }
  });
}
