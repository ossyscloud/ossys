import { Worker } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import { RING, RING_FLAG, RING_HEADER_WORDS, SampleRing, ringFrames } from "../src/index.ts";
import * as reader from "../../desktop/src/audio-worklet.js";

const ramp = (from: number, n: number, channels = 1) => Float32Array.from({ length: n * channels }, (_, i) => from + Math.floor(i / channels));

describe("the ring", () => {
  it("is laid out the same way in the worklet and here", () => {
    expect(reader.RING).toEqual(RING);
    expect(reader.RING_FLAG).toEqual(RING_FLAG);
    expect(reader.RING_HEADER_WORDS).toBe(RING_HEADER_WORDS);
  });

  it("sizes itself from the rate", () => {
    expect([ringFrames(8000), ringFrames(22050), ringFrames(44100), ringFrames(48000), ringFrames(96000)]).toEqual([1280, 3328, 6656, 7168, 14336]);
    const r = SampleRing.create(44100, 2);
    expect([r.capacity, r.channels, r.rate, r.free(), r.buffered()]).toEqual([6656, 2, 44100, 6656, 0]);
  });

  it("is empty, then full, then empty", () => {
    const r = SampleRing.create(8000, 1, 8);
    const out = new Float32Array(16);
    expect(r.read(out, 16)).toBe(0);
    expect(r.write(ramp(1, 20))).toBe(8);
    expect([r.free(), r.buffered()]).toEqual([0, 8]);
    expect(r.write(ramp(1, 4))).toBe(0);
    expect(r.read(out, 16)).toBe(8);
    expect([...out.subarray(0, 8)]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect([r.free(), r.buffered()]).toEqual([8, 0]);
    expect(r.read(out, 16)).toBe(0);
  });

  it("wraps around, keeping every frame in order", () => {
    const r = SampleRing.create(8000, 2, 8);
    const out = new Float32Array(16);
    let next = 1, expected = 1;
    for (let round = 0; round < 50; round++) {
      const wrote = r.write(ramp(next, 3 + (round % 4), 2));
      next += wrote;
      const got = r.read(out, 2 + (round % 5));
      for (let i = 0; i < got; i++) {
        expect([out[i * 2], out[i * 2 + 1]]).toEqual([expected, expected]);
        expected++;
      }
    }
    expect(expected).toBeGreaterThan(50);
  });

  it("flush throws away what is buffered, when the reader next looks", () => {
    const r = SampleRing.create(8000, 1, 8);
    r.write(ramp(1, 6));
    r.flush();
    expect(r.buffered()).toBe(6);
    expect(r.read(new Float32Array(8), 8)).toBe(0);
    expect(r.buffered()).toBe(0);
    r.write(ramp(10, 2));
    const out = new Float32Array(4);
    expect(r.read(out, 4)).toBe(2);
    expect([...out.subarray(0, 2)]).toEqual([10, 11]);
  });

  it("waits for the reader without Atomics.waitAsync too (by looking again), and wakes at once with it", async () => {
    const r = SampleRing.create(8000, 1, 8);
    const real = (Atomics as unknown as { waitAsync?: unknown }).waitAsync;
    try {
      for (const have of [true, false]) {
        if (!have) (Atomics as unknown as { waitAsync?: unknown }).waitAsync = undefined;
        else (Atomics as unknown as { waitAsync?: unknown }).waitAsync = real;
        if (!real) continue;
        r.write(ramp(1, 8));
        const seen = Atomics.load(r.header, RING.RPOS);
        const started = Date.now();
        const waiting = r.wait(seen, 2000);
        setTimeout(() => r.read(new Float32Array(8), 4), 30);
        await waiting;
        const took = Date.now() - started;
        expect(took).toBeGreaterThanOrEqual(25);
        expect(took).toBeLessThan(500);
        expect(SampleRing.hasWaitAsync).toBe(have);
        r.read(new Float32Array(8), 8);
        // And a wait that nobody ends is over at its time.
        const t = Date.now();
        await r.wait(Atomics.load(r.header, RING.RPOS), 60);
        expect(Date.now() - t).toBeGreaterThanOrEqual(50);
      }
    } finally {
      (Atomics as unknown as { waitAsync?: unknown }).waitAsync = real;
    }
  });

  it("wraps its counters at 2^32 without trouble", () => {
    const r = SampleRing.create(8000, 1, 8);
    Atomics.store(r.header, RING.WPOS, 0x7ffffffe | 0);
    Atomics.store(r.header, RING.RPOS, 0x7ffffffe | 0);
    const out = new Float32Array(8);
    for (let round = 0; round < 6; round++) {
      expect(r.write(ramp(round * 5 + 1, 5))).toBe(5);
      expect(r.read(out, 8)).toBe(5);
      expect([...out.subarray(0, 5)]).toEqual([...ramp(round * 5 + 1, 5)]);
    }
    expect(Atomics.load(r.header, RING.WPOS)).toBeLessThan(0);
  });
});

/** Runs a reader in another thread, at the same time as this one writes. */
function consume(buffer: SharedArrayBuffer, frames: number): Promise<Float32Array> {
  const code = `
    const { workerData, parentPort } = require("node:worker_threads");
    import(workerData.url).then(({ RingReader }) => {
      const r = new RingReader(workerData.buffer);
      const got = new Float32Array(workerData.frames + 4096);
      let n = 0, idle = 0;
      const block = new Float32Array(128);
      while (n < workerData.frames && idle < 2e7) {
        const was = Atomics.load(r.h, 1);
        r.render(block, block, 48000);
        let any = false;
        for (let i = 0; i < 128; i++) if (block[i] !== 0) { got[n++] = block[i]; any = true; }
        if (!any) idle++; else idle = 0;
      }
      parentPort.postMessage(got.subarray(0, n));
    });`;
  return new Promise((resolve, reject) => {
    const w = new Worker(code, { eval: true, workerData: { buffer, frames, url: new URL("../../desktop/src/audio-worklet.js", import.meta.url).href } });
    w.on("message", (m: Float32Array) => resolve(m));
    w.on("error", reject);
  });
}

describe("one writer and one reader at once", () => {
  it("loses no frame and repeats none, however they interleave", async () => {
    const N = 300_000;
    // The reader's rate is the device's, so each frame is played once, a frame late.
    const ring = SampleRing.create(48000, 2, 1000);
    const done = consume(ring.buffer, N);
    let next = 1;
    let seed = 12345;
    const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed; };
    while (next <= N) {
      const want = Math.min(N - next + 1, 1 + (rand() % 700));
      const wrote = ring.write(ramp(next, want, 2));
      next += wrote;
      if (wrote < want) await ring.wait(Atomics.load(ring.header, RING.RPOS), 20);
      else if (rand() % 7 === 0) await new Promise((r) => setImmediate(r));
    }
    const heard = await done;
    expect(heard.length).toBe(N);
    for (let i = 0; i < N; i++) if (heard[i] !== i + 1) throw new Error(`frame ${i}: heard ${heard[i]}, wanted ${i + 1}`);
    expect(ring.buffered()).toBe(0);
  }, 60_000);
});

describe("the worklet's reader", () => {
  const render = (r: InstanceType<typeof reader.RingReader>, blocks: number, outRate: number, stereo = true) => {
    const l: number[] = [], rr: number[] = [];
    for (let b = 0; b < blocks; b++) {
      const left = new Float32Array(128), right = stereo ? new Float32Array(128) : left;
      r.render(left, right, outRate);
      l.push(...left);
      rr.push(...right);
    }
    return { l, r: rr };
  };

  it("plays a ring at the device's rate frame for frame, taking each frame once played", () => {
    const ring = SampleRing.create(48000, 1, 1000);
    ring.write(ramp(1, 300));
    const r = new reader.RingReader(ring.buffer);
    const { l, r: right } = render(r, 3, 48000);
    // One frame late, then silence once it has run out.
    expect(l.slice(0, 5)).toEqual([0, 1, 2, 3, 4]);
    expect(l.slice(298, 302)).toEqual([298, 299, 300, 0]);
    // Mono comes out of both speakers.
    expect(right).toEqual(l);
    expect(ring.buffered()).toBe(0);
    expect(Atomics.load(ring.header, RING.RPOS)).toBe(300);
  });

  it("plays the channels of a stereo stream apart", () => {
    const ring = SampleRing.create(48000, 2, 1000);
    ring.write(Float32Array.from([0.5, -0.5, 0.25, -0.25]));
    const { l, r } = render(new reader.RingReader(ring.buffer), 1, 48000);
    expect([l[1], r[1], l[2], r[2]]).toEqual([0.5, -0.5, 0.25, -0.25]);
  });

  it("keeps the pitch when the rates differ", () => {
    // 440 Hz carried at 22050 and at 8000 and at 96000, played at 48000: count its cycles in a second.
    for (const rate of [8000, 22050, 44100, 96000]) {
      const frames = rate;
      const ring = SampleRing.create(rate, 1, frames + 1);
      ring.write(Float32Array.from({ length: frames }, (_, i) => Math.sin((2 * Math.PI * 440 * i) / rate)));
      const { l } = render(new reader.RingReader(ring.buffer), Math.ceil(48000 / 128), 48000, false);
      let crossings = 0;
      for (let i = 1; i < 48000; i++) if (l[i - 1]! < 0 && l[i]! >= 0) crossings++;
      expect(Math.abs(crossings - 440)).toBeLessThanOrEqual(1);
      // And its length: all of it is consumed in about a second.
      expect(ring.buffered()).toBeLessThanOrEqual(2);
      // Interpolating makes it no louder than it was.
      expect(Math.max(...l)).toBeLessThanOrEqual(1.0001);
      expect(Math.max(...l)).toBeGreaterThan(0.95);
    }
  });

  it("counts an underrun once for each time it runs dry, and none at the end of a drain", () => {
    const ring = SampleRing.create(48000, 1, 1000);
    const r = new reader.RingReader(ring.buffer);
    render(r, 2, 48000); // nothing yet: not playing, so not an underrun
    expect(ring.underruns()).toBe(0);
    ring.write(ramp(1, 200));
    render(r, 4, 48000);
    expect(ring.underruns()).toBe(1);
    ring.write(ramp(1, 100));
    render(r, 1, 48000);
    expect(ring.underruns()).toBe(2);
    ring.write(ramp(1, 100));
    ring.setEnding();
    render(r, 4, 48000);
    expect(ring.underruns()).toBe(2);
  });

  it("applies the stream's volume, and keeps the peak", () => {
    const ring = SampleRing.create(48000, 1, 1000);
    ring.setVolume(0.5);
    const r = new reader.RingReader(ring.buffer);
    ring.write(Float32Array.from({ length: 256 }, () => 0.8));
    const { l } = render(r, 2, 48000, false);
    // (The volume it had when the reader began is the ring's: no ramp from silence.)
    expect(l[200]).toBeCloseTo(0.4, 5);
    expect(ring.takePeak()).toBeCloseTo(0.4, 3);
    expect(ring.takePeak()).toBe(0);
  });

  it("is silent when paused or closed, and says so when it is over", () => {
    const ring = SampleRing.create(48000, 1, 1000);
    const r = new reader.RingReader(ring.buffer);
    ring.write(ramp(1, 100));
    ring.setPaused(true);
    expect(render(r, 1, 48000).l.every((v) => v === 0)).toBe(true);
    expect(ring.buffered()).toBe(100);
    ring.setPaused(false);
    expect(render(r, 1, 48000).l[5]).toBe(5);
    ring.close();
    const left = new Float32Array(128);
    expect(r.render(left, left, 48000)).toBe(false);
    expect(left.every((v) => v === 0)).toBe(true);
  });

  it("throws away on flush, and discards frames for the page when nobody plays", () => {
    const ring = SampleRing.create(48000, 1, 1000);
    const r = new reader.RingReader(ring.buffer);
    ring.write(ramp(1, 500));
    expect(r.discard(200)).toBe(200);
    expect(ring.buffered()).toBe(300);
    ring.flush();
    expect(r.discard(100)).toBe(0);
    expect(ring.buffered()).toBe(0);
    expect(r.discard(100)).toBe(0);
  });
});
