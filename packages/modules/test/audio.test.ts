import { afterEach, describe, expect, it } from "vitest";
import { AUDIO_STATUS, RING, SampleRing, type AudioOutput, type AudioOutputImpl, type AudioStreamImpl, type Caller, type Client } from "@ossys/abi";
import { Kernel } from "@ossys/kernel";
import type { HostServices, ModuleContext, ModuleDefinition } from "@ossys/kernel";
import { createTestHost } from "@ossys/kernel/testing";
import audioModule, { parseVolume, toFloats } from "../src/audio.ts";
import { FakeAudio } from "./fake-audio.ts";
import { here } from "./fixtures/here.ts";
import { moduleWorkers } from "../src/node/workers.ts";

const NAME = "ossys:audio/output@0.1.0" as const;

/** A caller whose signals the test sends. */
function makeCaller(name = "test") {
  const stops = new Set<() => void>();
  const caller: Caller = { id: 7, kind: "process", name, onInterrupt: (stop) => { stops.add(stop); return () => { stops.delete(stop); }; } };
  return { caller, signal: () => { for (const s of [...stops]) { stops.delete(s); s(); } }, waiting: () => stops.size };
}

const fakes: FakeAudio[] = [];
afterEach(() => { for (const f of fakes.splice(0)) f.stop(); });

/** The module run directly, with the host given: no kernel between the test and the implementation. */
async function start(audio: FakeAudio | undefined, options: [string, string][] = []) {
  if (audio) fakes.push(audio);
  const host = createTestHost();
  host.audio = audio;
  host.display.options = options;
  const ctx: ModuleContext = {
    host: host as HostServices,
    log: () => {},
    lookup: () => Promise.reject(new Error("no")),
    client: { lookupAsync: () => Promise.reject(new Error("no desktop")) } as unknown as Client,
  };
  const instance = await (audioModule as ModuleDefinition).init(ctx, "");
  const api = instance.exports![NAME] as AudioOutputImpl;
  return { host, api, instance };
}

const s16 = (...values: number[]) => new Uint8Array(new Int16Array(values).buffer);
const sine = (frames: number, rate = 8000, hz = 440) => s16(...Array.from({ length: frames }, (_, i) => Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * 20000)));
const open = async (api: AudioOutputImpl, rate = 8000, channels = 1, format: "u8" | "s16le" | "f32le" = "s16le", who = makeCaller()) => {
  const r = await api.openOutput(rate, channels, format, who.caller);
  if (!r.ok) throw new Error(`open failed: ${r.error}`);
  return r.value as AudioStreamImpl;
};
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("conversion", () => {
  it("turns each format into floats", () => {
    expect([...toFloats(Uint8Array.of(0, 128, 255), "u8")]).toEqual([-1, 0, 127 / 128]);
    expect([...toFloats(s16(-32768, 0, 16384), "s16le")]).toEqual([-1, 0, 0.5]);
    expect([...toFloats(new Uint8Array(new Float32Array([0.25, -2, 7, NaN]).buffer), "f32le")]).toEqual([0.25, -1, 1, 0]);
  });
  it("reads the stored volume, and the three words it used to be", () => {
    expect(parseVolume(undefined)).toBe(1);
    expect(parseVolume("")).toBe(1);
    expect(parseVolume("40")).toBe(0.4);
    expect(parseVolume("250")).toBe(1);
    expect(parseVolume("-5")).toBe(0);
    expect(parseVolume("Quiet")).toBe(0.3);
    expect(parseVolume("Normal")).toBe(0.7);
    expect(parseVolume("Loud")).toBe(1);
    expect(parseVolume("rubbish")).toBe(1);
  });
});

describe("opening streams", () => {
  it("accepts the rates, channels and formats it does, and says why not otherwise", async () => {
    const { api } = await start(new FakeAudio());
    const who = makeCaller().caller;
    for (const [rate, ch, fmt] of [[8000, 1, "u8"], [44100, 2, "s16le"], [96000, 2, "f32le"], [22050, 1, "f32le"]] as const) {
      expect((await api.openOutput(rate, ch, fmt, who)).ok).toBe(true);
    }
    for (const [rate, ch] of [[7999, 1], [96001, 1], [44100, 0], [44100, 3], [44100.5, 1]] as const) {
      expect(await api.openOutput(rate, ch, "s16le", who)).toEqual({ ok: false, error: "invalid" });
    }
    expect(await api.openOutput(44100, 1, "mp3" as never, who)).toEqual({ ok: false, error: "invalid" });
  });

  it("limits how many streams are open", async () => {
    const { api } = await start(new FakeAudio());
    for (let i = 0; i < 16; i++) await open(api);
    expect(await api.openOutput(8000, 1, "s16le", makeCaller().caller)).toEqual({ ok: false, error: "too-many" });
  });

  it("reports what a stream is", async () => {
    const { api } = await start(new FakeAudio());
    const s = await open(api, 22050, 2, "f32le");
    const who = makeCaller().caller;
    const info = await s.info(who);
    expect(info).toMatchObject({ sampleRate: 22050, channels: 2, format: "f32le", framesPlayed: 0n, underruns: 0 });
    // 150 ms, rounded to 256 frames: 3328 frames of 8 bytes.
    expect(info.bufferBytes).toBe(3328 * 8);
  });
});

describe("writing", () => {
  it("passes the samples to the player, in the right order and as floats", async () => {
    const audio = new FakeAudio();
    const { api } = await start(audio);
    const who = makeCaller().caller;
    const s = await open(api, 8000, 1, "s16le");
    expect(await s.write(s16(0, 16384, -16384, 32767), false, who)).toEqual({ ok: true, value: 8 });
    audio.advance(10); // 80 frames: more than there is
    expect(audio.stream(1).played.slice(0, 4)).toEqual([0, 0.5, -0.5, 32767 / 32768]);
    expect(audio.stream(1).played).toHaveLength(4);
  });

  it("keeps the part of a frame it is given, and joins it to the next write", async () => {
    const audio = new FakeAudio();
    const { api } = await start(audio);
    const who = makeCaller().caller;
    const s = await open(api, 8000, 2, "s16le");
    const bytes = s16(100, -100, 200, -200);
    // Four bytes: one frame and nothing; then the rest, a byte at a time and in the middle of frames.
    expect(await s.write(bytes.subarray(0, 3), false, who)).toEqual({ ok: true, value: 3 });
    expect(await s.write(bytes.subarray(3, 6), false, who)).toEqual({ ok: true, value: 3 });
    expect(await s.write(bytes.subarray(6), false, who)).toEqual({ ok: true, value: 2 });
    audio.advance(10);
    expect(audio.stream(1).played).toEqual([100 / 32768, -100 / 32768, 200 / 32768, -200 / 32768]);
  });

  it("an empty write takes nothing", async () => {
    const { api } = await start(new FakeAudio());
    const s = await open(api);
    expect(await s.write(new Uint8Array(0), false, makeCaller().caller)).toEqual({ ok: true, value: 0 });
  });

  it("does not wait when it is told not to, and says again", async () => {
    const audio = new FakeAudio();
    const { api } = await start(audio);
    const who = makeCaller().caller;
    const s = await open(api, 8000, 1, "s16le");
    const space = await s.space(who);
    expect(space).toBe(1280 * 2);
    const first = await s.write(sine(5000), true, who);
    // Takes what fits, and no more.
    expect(first).toEqual({ ok: true, value: 1280 * 2 });
    expect(await s.space(who)).toBe(0);
    expect(await s.write(sine(100), true, who)).toEqual({ ok: false, error: "again" });
    audio.advance(50); // 400 frames
    expect(await s.space(who)).toBe(400 * 2);
    expect(await s.write(sine(1000), true, who)).toEqual({ ok: true, value: 800 });
  });

  it("makes a writer that is faster than the player wait, and wakes it without a loop", async () => {
    const audio = new FakeAudio();
    const { api } = await start(audio);
    const who = makeCaller().caller;
    const s = await open(api, 8000, 1, "s16le");
    // 8000 frames (one second) written at once into a ring of 1280, played at 8 times real time.
    audio.run(8);
    const data = sine(8000);
    let done = 0;
    const started = Date.now();
    let calls = 0;
    while (done < data.length) {
      const r = await s.write(data.subarray(done), false, who);
      if (!r.ok) throw new Error(r.error);
      done += r.value;
      calls++;
    }
    const took = Date.now() - started;
    // It had to wait for the player: one second at 8 times is 125 ms (less the first ring's worth),
    // and it took more than nothing, but nowhere near a second.
    expect(took).toBeGreaterThanOrEqual(70);
    expect(took).toBeLessThan(900);
    // Written in pieces of a quarter ring or so, not frame by frame.
    expect(calls).toBeLessThan(60);
    await s.drain(who);
    // Everything accepted was played, and nothing twice.
    const info = await s.info(who);
    expect(info.framesPlayed).toBe(8000n);
    expect(audio.stream(1).played).toHaveLength(8000);
    expect(audio.stream(1).played[7999]).toBeCloseTo(data.length > 0 ? new Int16Array(data.buffer)[7999]! / 32768 : 0, 5);
    expect(info.underruns).toBe(0);
  });

  it("accepts as much as was played plus what is buffered", async () => {
    const audio = new FakeAudio();
    const { api } = await start(audio);
    const who = makeCaller().caller;
    const s = await open(api, 8000, 1, "s16le");
    let accepted = 0;
    for (let round = 0; round < 6; round++) {
      const r = await s.write(sine(900), true, who);
      accepted += r.ok ? r.value / 2 : 0;
      audio.advance(37);
    }
    const buffered = (await s.latency(who)).bufferedFrames;
    expect(audio.stream(1).played.length + buffered).toBe(accepted);
  });

  it("wait-writable waits for room, and for no longer than it is given", async () => {
    const audio = new FakeAudio();
    const { api } = await start(audio);
    const who = makeCaller().caller;
    const s = await open(api, 8000, 1, "s16le");
    expect(await s.waitWritable(0, who)).toEqual({ ok: true, value: true });
    await s.write(sine(2000), true, who);
    expect(await s.waitWritable(0, who)).toEqual({ ok: true, value: false });
    const t = Date.now();
    expect(await s.waitWritable(60, who)).toEqual({ ok: true, value: false });
    expect(Date.now() - t).toBeGreaterThanOrEqual(50);
    audio.run(40);
    expect(await s.waitWritable(-1, who)).toEqual({ ok: true, value: true });
  });

  it("a signal ends a write that is waiting, and a wait for room", async () => {
    const audio = new FakeAudio();
    const { api } = await start(audio);
    const writer = makeCaller();
    const s = await open(api, 8000, 1, "s16le");
    await s.write(sine(2000), true, writer.caller);
    const blocked = s.write(sine(500), false, writer.caller);
    await pause(20);
    expect(writer.waiting()).toBe(1);
    writer.signal();
    expect(await blocked).toEqual({ ok: false, error: "intr" });
    expect(writer.waiting()).toBe(0);
    const waiting = s.waitWritable(-1, writer.caller);
    await pause(10);
    writer.signal();
    expect(await waiting).toEqual({ ok: false, error: "intr" });
    const draining = s.drain(writer.caller);
    await pause(10);
    writer.signal();
    expect(await draining).toEqual({ ok: false, error: "intr" });
  });

  it("a paused stream takes nothing more once full, and goes on when let", async () => {
    const audio = new FakeAudio();
    const { api } = await start(audio);
    const who = makeCaller().caller;
    const s = await open(api, 8000, 1, "s16le");
    await s.write(sine(600), true, who);
    await s.pause(true, who);
    audio.advance(100);
    expect(audio.stream(1).played).toHaveLength(0);
    await s.pause(false, who);
    audio.advance(100);
    expect(audio.stream(1).played).toHaveLength(600);
  });
});

describe("drain, flush and the stream's own settings", () => {
  it("drain waits until it has been played, and is no underrun", async () => {
    const audio = new FakeAudio();
    const { api } = await start(audio);
    const who = makeCaller().caller;
    const s = await open(api, 8000, 1, "s16le");
    await s.write(sine(1000), true, who);
    audio.run(20);
    await s.drain(who);
    expect((await s.latency(who)).bufferedFrames).toBe(0);
    audio.advance(100);
    expect((await s.info(who)).underruns).toBe(0);
  });

  it("running dry in the middle of playing is an underrun, counted once", async () => {
    const audio = new FakeAudio();
    const { api } = await start(audio);
    const who = makeCaller().caller;
    const s = await open(api, 8000, 1, "s16le");
    await s.write(sine(400), true, who);
    audio.advance(100); // plays 400, then 400 of nothing
    audio.advance(100);
    audio.advance(100);
    expect((await s.info(who)).underruns).toBe(1);
    expect((await api.status(who)).underruns).toBe(1);
    await s.write(sine(400), true, who);
    audio.advance(100);
    audio.advance(100);
    expect((await s.info(who)).underruns).toBe(2);
  });

  it("flush throws away what has not been played", async () => {
    const audio = new FakeAudio();
    const { api } = await start(audio);
    const who = makeCaller().caller;
    const s = await open(api, 8000, 1, "s16le");
    await s.write(sine(1000), true, who);
    audio.advance(25); // 200 played
    await s.flush(who);
    audio.advance(25);
    expect(audio.stream(1).played).toHaveLength(200);
    expect(await s.space(who)).toBe(1280 * 2);
  });

  it("sets its own volume and checks it", async () => {
    const audio = new FakeAudio();
    const { api } = await start(audio);
    const who = makeCaller().caller;
    const s = await open(api, 8000, 1, "s16le");
    expect(await s.setVolume(0.5, who)).toEqual({ ok: true, value: undefined });
    expect(await s.setVolume(1.5, who)).toEqual({ ok: false, error: "invalid" });
    expect(await s.setVolume(NaN, who)).toEqual({ ok: false, error: "invalid" });
    expect(audio.stream(1).ring.header[RING.VOLUME]).toBe(32768);
    await s.write(s16(32767), true, who);
    audio.advance(10);
    expect(audio.stream(1).played[0]).toBeCloseTo(0.5, 3);
    expect(Math.round((await s.info(who)).peak * 32768)).toBe(Math.round(audio.stream(1).played[0]! * 32768));
  });

  it("reports latency as the buffered frames plus the device's own", async () => {
    const audio = new FakeAudio();
    audio.status[AUDIO_STATUS.LATENCY_US] = 20_000;
    const { api } = await start(audio);
    const who = makeCaller().caller;
    const s = await open(api, 8000, 1, "s16le");
    expect(await s.latency(who)).toEqual({ bufferedFrames: 0, latencyUs: 20_000 });
    await s.write(sine(800), true, who);
    expect(await s.latency(who)).toEqual({ bufferedFrames: 800, latencyUs: 100_000 + 20_000 });
  });
});

describe("ownership", () => {
  it("stops a stream at once when it is dropped, and counts its underruns", async () => {
    const audio = new FakeAudio();
    const { api } = await start(audio);
    const who = makeCaller().caller;
    const s = await open(api, 8000, 1, "s16le");
    await s.write(sine(400), true, who);
    audio.advance(100);
    audio.advance(100);
    s.drop?.();
    expect(audio.calls).toContain("close 1");
    expect(audio.stream(1).ring.closed).toBe(true);
    expect((await api.status(who)).streams).toBe(0);
    expect((await api.status(who)).underruns).toBe(1);
  });

  it("is silent as soon as a program that owned a stream is killed, and the other one goes on", async () => {
    const audio = new FakeAudio();
    fakes.push(audio);
    const host = createTestHost();
    host.audio = audio;
    const kernel = new Kernel(host);
    await kernel.install(here(audioModule));
    const apis: AudioOutput[] = [];
    for (const title of ["Alpha", "Beta"]) {
      await kernel.install({
        manifest: { title, version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: [NAME] },
        init: async (ctx) => { apis.push(await (ctx.client as Client).lookupAsync<AudioOutput>(NAME)); return {}; },
      });
    }
    const [a, b] = apis as [AudioOutput, AudioOutput];
    const sa = await a.openOutputAsync(8000, 1, "s16le");
    const sb = await b.openOutputAsync(8000, 1, "s16le");
    if (!sa.ok || !sb.ok) throw new Error("open");
    await sa.value.writeAsync(sine(600), true);
    await sb.value.writeAsync(sine(600), true);
    expect(audio.streams.size).toBe(2);
    // Two owners, two streams, each its own ring and volume.
    await sa.value.setVolumeAsync(0.25);
    expect(audio.stream(1).ring.header[RING.VOLUME]).toBe(16384);
    expect(audio.stream(2).ring.header[RING.VOLUME]).toBe(65536);
    audio.advance(25); // 200 frames of each
    expect(audio.stream(1).played).toHaveLength(200);
    expect(audio.stream(2).played).toHaveLength(200);
    // Alpha is killed: its stream goes silent at once, as its ring says before anyone has run.
    await kernel.kill("Alpha");
    expect(audio.stream(1).ring.closed).toBe(true);
    expect(audio.calls).toContain("close 1");
    audio.advance(25);
    expect(audio.stream(1).played).toHaveLength(200);
    expect(audio.stream(2).played).toHaveLength(400);
    expect((await b.statusAsync()).streams).toBe(1);
    // Beta's stream still takes writes.
    expect((await sb.value.writeAsync(sine(100), true)).ok).toBe(true);
  });

  it("lists the streams as memory areas, with their owners", async () => {
    const { api, instance } = await start(new FakeAudio());
    await open(api, 8000, 1, "s16le", makeCaller("player"));
    const areas = await instance.areas!();
    expect(areas).toHaveLength(1);
    expect(areas[0]!.name).toBe("audio stream 1, player (7)");
    expect(areas[0]!.bytes).toBe(SampleRing.create(8000, 1).buffer.byteLength);
  });
});

describe("tones", () => {
  it("hands a beep to the page half, and checks it", async () => {
    const audio = new FakeAudio();
    const { api } = await start(audio);
    const who = makeCaller().caller;
    expect(await api.tone(660, 120, 0.25, who)).toEqual({ ok: true, value: undefined });
    expect(audio.tones).toEqual([{ frequencyHz: 660, durationMs: 120, volume: 0.25 }]);
    for (const [f, d, v] of [[5, 100, 0.5], [30000, 100, 0.5], [440, 0, 0.5], [440, 20000, 0.5], [440, 100, 2], [440, 100, -1]] as const) {
      expect(await api.tone(f, d, v, who)).toEqual({ ok: false, error: "invalid" });
    }
    expect(audio.tones).toHaveLength(1);
  });
});

describe("master volume and mute", () => {
  it("starts from the stored options and tells the page half the gain", async () => {
    const audio = new FakeAudio();
    const { api } = await start(audio, [["sound.volume", "40"], ["sound.mute", "off"]]);
    const who = makeCaller().caller;
    expect(audio.masters).toEqual([0.4]);
    expect(await api.masterVolume(who)).toBe(0.4);
    expect(await api.masterMuted(who)).toBe(false);
    const s = await api.status(who);
    expect(s.volume).toBe(0.4);
    expect(s.muted).toBe(false);
  });

  it("starts muted if it was stored muted, and reads an old three-word volume", async () => {
    const audio = new FakeAudio();
    await start(audio, [["sound.volume", "Quiet"], ["sound.mute", "on"]]);
    expect(audio.masters).toEqual([0]);
    const audio2 = new FakeAudio();
    await start(audio2, [["sound.volume", "Quiet"]]);
    expect(audio2.masters).toEqual([0.3]);
  });

  it("sets and stores them (here, with no desktop to keep them), and sends the gain", async () => {
    const audio = new FakeAudio();
    const { api, host } = await start(audio);
    const who = makeCaller().caller;
    expect(await api.setMasterVolume(0.5, who)).toEqual({ ok: true, value: undefined });
    expect(await api.masterVolume(who)).toBe(0.5);
    expect(host.display.options).toContainEqual(["sound.volume", "50"]);
    expect(host.displayed).toContainEqual({ type: "option", name: "sound.volume", value: "50" });
    await api.setMasterMuted(true, who);
    expect(await api.masterMuted(who)).toBe(true);
    expect(host.display.options).toContainEqual(["sound.mute", "on"]);
    await api.setMasterMuted(false, who);
    expect(audio.masters).toEqual([1, 0.5, 0, 0.5]);
    expect(await api.setMasterVolume(1.5, who)).toEqual({ ok: false, error: "invalid" });
    expect(await api.setMasterVolume(-0.1, who)).toEqual({ ok: false, error: "invalid" });
  });

  it("follows the stored options when the desktop changes them", async () => {
    const audio = new FakeAudio();
    const { host, api } = await start(audio);
    host.display.options = [["sound.volume", "20"]];
    for (const heard of host.display.optionListeners ?? []) heard("sound.volume", "20");
    expect(audio.masters.at(-1)).toBe(0.2);
    expect(await api.masterVolume(makeCaller().caller)).toBe(0.2);
    host.display.options = [["sound.volume", "20"], ["sound.mute", "on"]];
    for (const heard of host.display.optionListeners ?? []) heard("sound.mute", "on");
    expect(audio.masters.at(-1)).toBe(0);
    // Other options are not its business.
    const n = audio.masters.length;
    for (const heard of host.display.optionListeners ?? []) heard("sound.beep", "on");
    expect(audio.masters).toHaveLength(n);
  });
});

describe("status", () => {
  it("says running when the browser's audio is", async () => {
    const audio = new FakeAudio();
    audio.status[AUDIO_STATUS.LATENCY_US] = 12_000;
    const { api } = await start(audio);
    expect(await api.status(makeCaller().caller)).toMatchObject({ state: "running", sampleRate: 48000, outputLatencyUs: 12_000, streams: 0, underruns: 0, volume: 1, muted: false });
  });

  it("says it is waiting for a click while the browser holds audio suspended, and still takes writes at the pace of playing", async () => {
    const audio = new FakeAudio("suspended", false);
    const { api } = await start(audio);
    const who = makeCaller().caller;
    expect((await api.status(who)).state).toBe("waiting-for-click");
    expect((await api.status(who)).message).toMatch(/click/);
    const s = await open(api, 8000, 1, "s16le");
    // Nothing is heard, but nothing waits for ever: the (stand-in) page half takes the samples as time goes.
    audio.run(40);
    const data = sine(4000);
    let done = 0;
    while (done < data.length) {
      const r = await s.write(data.subarray(done), false, who);
      if (!r.ok) throw new Error(r.error);
      done += r.value;
    }
    await s.drain(who);
    expect(audio.stream(1).played).toHaveLength(0);
    expect(audio.stream(1).lost).toBe(4000);
    // The click: the next samples are heard.
    audio.resume();
    expect((await api.status(who)).state).toBe("running");
    await s.write(sine(200), false, who);
    await s.drain(who);
    expect(audio.stream(1).played).toHaveLength(200);
  });

  it("says silent when the user has clicked and the browser's audio still will not start", async () => {
    const audio = new FakeAudio("stalled", true);
    const { api } = await start(audio);
    const who = makeCaller().caller;
    const status = await api.status(who);
    expect(status.state).toBe("silent");
    expect(status.message).toMatch(/will not start/);
    const s = await open(api, 8000, 1, "s16le");
    audio.run(40);
    const data = sine(2000);
    for (let done = 0; done < data.length;) { const r = await s.write(data.subarray(done), false, who); done += r.ok ? r.value : data.length; }
    await s.drain(who);
    expect(audio.stream(1).lost).toBe(2000);
  });

  it("says ready when the user has clicked but the browser has not started its audio", async () => {
    const audio = new FakeAudio("none", true);
    const { api } = await start(audio);
    expect((await api.status(makeCaller().caller)).state).toBe("ready");
    const none = new FakeAudio("none", false);
    const second = await start(none);
    expect((await second.api.status(makeCaller().caller)).state).toBe("waiting-for-click");
  });

  it("says unavailable, and fails to open, when the browser has no audio or none started", async () => {
    for (const how of ["unavailable", "failed"] as const) {
      const { api } = await start(new FakeAudio(how));
      const who = makeCaller().caller;
      expect((await api.status(who)).state).toBe("unavailable");
      expect(await api.openOutput(44100, 2, "s16le", who)).toEqual({ ok: false, error: "unavailable" });
      expect(await api.tone(440, 100, 0.5, who)).toEqual({ ok: false, error: "unavailable" });
    }
  });
});

describe("with no audio host at all", () => {
  it("loads, says unavailable, and refuses cleanly; nothing throws", async () => {
    const { api, instance, host } = await start(undefined, [["sound.volume", "30"]]);
    const who = makeCaller().caller;
    expect(await api.status(who)).toMatchObject({ state: "unavailable", sampleRate: 0, streams: 0, underruns: 0, volume: 0.3 });
    expect((await api.status(who)).message).toMatch(/no way to make sound/);
    expect(await api.openOutput(44100, 2, "s16le", who)).toEqual({ ok: false, error: "unavailable" });
    expect(await api.tone(440, 100, 0.5, who)).toEqual({ ok: false, error: "unavailable" });
    // The master volume is still a setting that can be read and kept.
    expect(await api.setMasterVolume(0.9, who)).toEqual({ ok: true, value: undefined });
    expect(await api.masterVolume(who)).toBe(0.9);
    expect(host.display.options).toContainEqual(["sound.volume", "90"]);
    let said = "";
    await instance.command!("audio", "", { write: async (t) => { said += t; } });
    expect(said).toMatch(/State +: unavailable/);
    await instance.final!();
  });

  it("loads in a kernel as a module and answers", async () => {
    const host = createTestHost();
    const kernel = new Kernel(host);
    const r = await kernel.install(here(audioModule));
    expect(r.ok).toBe(true);
    let client!: Client;
    await kernel.install({
      manifest: { title: "Setup", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: [NAME] },
      init: (ctx) => { client = ctx.client; return {}; },
    });
    const api = await client.lookupAsync<AudioOutput>(NAME);
    expect((await api.statusAsync()).state).toBe("unavailable");
    expect(await api.openOutputAsync(44100, 2, "s16le")).toEqual({ ok: false, error: "unavailable" });
  });
});

describe("in a worker of its own", () => {
  it("plays through the page's rings from there, beeps, and follows the stored options as the desktop changes them", async () => {
    const audio = new FakeAudio();
    fakes.push(audio);
    const host = createTestHost({ audio: audioModule });
    host.audio = audio;
    host.display.options = [["sound.volume", "80"]];
    // The audio's status words are shared with the worker; what it does to the audio comes back here by message, as to the page.
    host.startModule = moduleWorkers(host.logs, undefined, () => host.audio);
    const kernel = new Kernel(host);
    expect(await kernel.load("audio")).toMatchObject({ ok: true, value: { isolation: "worker" } });
    let client!: Client;
    await kernel.install({
      manifest: { title: "Setup", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: [NAME] },
      init: (ctx) => { client = ctx.client; return {}; },
    });
    try {
      const api = await client.lookupAsync<AudioOutput>(NAME);
      expect((await api.statusAsync()).state).toBe("running");
      expect(await api.masterVolumeAsync()).toBeCloseTo(0.8, 6);
      await expect.poll(() => audio.masters).toEqual([0.8]);
      const s = await api.openOutputAsync(8000, 1, "s16le");
      if (!s.ok) throw new Error(s.error);
      expect(await s.value.writeAsync(sine(400), false)).toEqual({ ok: true, value: 800 });
      await expect.poll(() => audio.streams.size).toBe(1);
      audio.advance(25);
      expect(audio.stream(1).played).toHaveLength(200);
      await api.toneAsync(440, 50, 0.5);
      await expect.poll(() => audio.tones).toEqual([{ frequencyHz: 440, durationMs: 50, volume: 0.5 }]);
      // The Wimp tells the listeners in the kernel's worker of a change; the module hears of it in its own.
      host.display.options = [["sound.volume", "80"], ["sound.mute", "on"]];
      for (const heard of host.display.optionListeners ?? []) heard("sound.mute", "on");
      await expect.poll(() => audio.masters).toEqual([0.8, 0]);
      expect(await api.masterMutedAsync()).toBe(true);
      // Its owner lets it go: silent at once by its ring, and closed on the page.
      await s.value.dropAsync();
      await expect.poll(() => audio.gone.length).toBe(1);
      expect(audio.streams.size).toBe(0);
    } finally {
      await kernel.kill("Audio");
    }
    // Gone with its worker: nobody listens for the options in the kernel's worker any more.
    expect(host.display.optionListeners?.size ?? 0).toBe(0);
  });
});

describe("the page half's view of a stream", () => {
  it("a ring made by the module is one the player can open", () => {
    const ring = SampleRing.create(44100, 2);
    const again = new SampleRing(ring.buffer);
    expect([again.capacity, again.channels, again.rate]).toEqual([6656, 2, 44100]);
  });
});


