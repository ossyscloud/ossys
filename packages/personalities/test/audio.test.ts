// Sound through the whole stack in Node: a C program on /dev/dsp (the OSS ioctls and writes),
// Python's ossys.audio, and the beep and play tools, all against a stand-in for the page's audio.
import { existsSync } from "node:fs";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { FsOpenFlags } from "@ossys/abi";
import { FakeAudio } from "../../modules/test/fake-audio.ts";
import { pythonBuilt, pythonFiles } from "./python-port.ts";
import { bootStack, type Stack } from "./stack.ts";

const out = new URL("../../../.cache/ports/out/", import.meta.url);
const programs = new URL("../../../.cache/programs/posix/", import.meta.url);
if (!pythonBuilt) throw new Error("Python is not built. Run: pnpm image");
if (!existsSync(new URL("dsptest.wasm", programs))) throw new Error("dsptest is not built. Run: pnpm programs");

let s: Stack;
let audio: FakeAudio;

beforeAll(async () => {
  const files: Record<string, URL> = { "bin/bash": new URL("bin/bash", out), "bin/dsptest": new URL("dsptest.wasm", programs), "bin/threadtest": new URL("threadtest.wasm", programs), "bin/sleep": new URL("bin/coreutils", out), "bin/kill": new URL("bin/coreutils", out) };
  for (const tool of ["beep", "play"]) files[`bin/${tool}`] = new URL(`../../image/root/bin/${tool}`, import.meta.url);
  pythonFiles(files);
  audio = new FakeAudio("running");
  s = await bootStack(files, {}, { audio: audio });
}, 120_000);

afterEach(() => audio.stop());

async function put(path: string, bytes: Uint8Array | string): Promise<void> {
  const f = await s.root.openAtAsync(path, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
  if (!f.ok) throw new Error(f.error);
  await f.value.writeAsync(typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes);
  await f.value.dropAsync();
}

async function python(script: string, timeout = 60_000): Promise<string> {
  await put("tmp/script.py", `${script}\n`);
  return s.run("/bin/python /tmp/script.py", timeout);
}

/** A WAV file: 16-bit PCM, a sine wave of `hz` for `seconds`. */
function wav(rate: number, channels: number, seconds: number, hz: number): Uint8Array {
  const frames = Math.round(rate * seconds);
  const data = new DataView(new ArrayBuffer(frames * channels * 2));
  for (let i = 0; i < frames; i++) for (let c = 0; c < channels; c++) data.setInt16((i * channels + c) * 2, Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * 12000), true);
  const head = new DataView(new ArrayBuffer(44));
  const text = (at: number, t: string) => [...t].forEach((ch, i) => head.setUint8(at + i, ch.charCodeAt(0)));
  text(0, "RIFF"); head.setUint32(4, 36 + data.byteLength, true); text(8, "WAVE"); text(12, "fmt ");
  head.setUint32(16, 16, true); head.setUint16(20, 1, true); head.setUint16(22, channels, true); head.setUint32(24, rate, true);
  head.setUint32(28, rate * channels * 2, true); head.setUint16(32, channels * 2, true); head.setUint16(34, 16, true);
  text(36, "data"); head.setUint32(40, data.byteLength, true);
  const all = new Uint8Array(44 + data.byteLength);
  all.set(new Uint8Array(head.buffer), 0);
  all.set(new Uint8Array(data.buffer), 44);
  return all;
}

/** The dominant frequency of a mono (or one channel of) a played stream, by counting rising zero crossings. */
function hertz(played: number[], rate: number, channels: number, channel = 0): number {
  const x = played.filter((_, i) => i % channels === channel);
  let crossings = 0;
  for (let i = 1; i < x.length; i++) if (x[i - 1]! < 0 && x[i]! >= 0) crossings++;
  return (crossings * rate) / x.length;
}

describe("/dev/dsp from a C program", () => {
  it("sets the device up with the OSS ioctls and plays what is written, at the right rate and format", async () => {
    audio.run(20);
    const shown = await s.run("/bin/dsptest 22050 220", 30_000);
    expect(shown).toBe([
      "GETFMTS 0 0x9018", "SETFMT 0 0x10", "CHANNELS 0 2", "STEREO 0 1", "SPEED 0 22050", "GETBLKSIZE 0 3328",
      "GETOSPACE 0 fragments=4 fragstotal=4 fragsize=3328 bytes=13312", "write 88200 of 88200", "SYNC 0", "close 0", "",
    ].join("\n"));
    // Each change made a new stream; the last one is the one that played, as asked.
    const last = [...audio.gone].pop()!;
    expect([last.ring.rate, last.ring.channels]).toEqual([22050, 2]);
    expect(last.played).toHaveLength(22050 * 2);
    const left = last.played.filter((_, i) => i % 2 === 0), right = last.played.filter((_, i) => i % 2 === 1);
    expect(Math.max(...left)).toBeCloseTo(16000 / 32768, 2);
    expect(Math.max(...right)).toBeCloseTo(8000 / 32768, 2);
    expect(hertz(last.played, 22050, 2)).toBeGreaterThan(218);
    expect(hertz(last.played, 22050, 2)).toBeLessThan(222);
    // All of the streams are closed: nothing is left playing.
    expect(audio.streams.size).toBe(0);
  }, 60_000);

  it("takes 32-bit samples (AFMT_S32_LE) and plays them as the same wave", async () => {
    audio.run(20);
    const shown = await s.run("/bin/dsptest 22050 220 32", 30_000);
    expect(shown).toContain("SETFMT 0 0x1000\n");
    expect(shown).toContain("write 176400 of 176400");
    const last = [...audio.gone].pop()!;
    expect(last.played).toHaveLength(22050 * 2);
    expect(Math.max(...last.played.filter((_, i) => i % 2 === 0))).toBeCloseTo(16000 / 32768, 2);
    expect(hertz(last.played, 22050, 2)).toBeGreaterThan(218);
    expect(hertz(last.played, 22050, 2)).toBeLessThan(222);
  }, 60_000);

  it("a thread that knew the device before another changed its rate writes to and closes the new stream, not the dropped one", async () => {
    // (Before, it kept the old stream's handle: its write failed, and its close dropped whatever the
    // number had been given to since, such as another thread's handle on the kernel: ffplay ended 134.)
    audio.run(20);
    expect(await s.run("/bin/threadtest dsp", 30_000)).toBe("SPEED 0\nwrite 2205\nclose 0\n");
    expect([...audio.gone].pop()!.ring.rate).toBe(22050);
    expect(audio.streams.size).toBe(0);
  }, 60_000);

  it("is ENODEV where there is no sound", async () => {
    const quiet = new FakeAudio("unavailable");
    const stack = await bootStack({ "bin/dsptest": new URL("dsptest.wasm", programs) }, {}, { audio: quiet });
    expect(await stack.run("/bin/dsptest")).toBe("open: No such device\nReturn code 1\n");
    const none = await bootStack({ "bin/dsptest": new URL("dsptest.wasm", programs) });
    expect(await none.run("/bin/dsptest")).toBe("open: No such device\nReturn code 1\n");
  }, 60_000);
});

describe("/dev/dsp from Python", () => {
  it("starts as OSS says (8000 Hz, mono, unsigned 8-bit), and a non-blocking write says EAGAIN when full, which poll waits out", async () => {
    audio.stop();
    const running = python(`
import os, select
fd = os.open("/dev/dsp", os.O_WRONLY | os.O_NONBLOCK)
total = 0
try:
    while True:
        total += os.write(fd, bytes([128 + (i % 50) for i in range(4000)]))
except BlockingIOError:
    print("full after", total)
p = select.poll()
p.register(fd, select.POLLOUT)
print("poll now", p.poll(0))
print("poll waits", p.poll(30000))
os.close(fd)
`);
    // The player is not playing: the ring is full, nothing can be written, and poll says so.
    await s.host.waitFor("poll now []");
    expect(s.host.output()).toContain("full after 1280\n");
    audio.run(1);
    const shown = await running;
    expect(shown).toMatch(/^full after 1280\npoll now \[\]\npoll waits \[\(\d+, 4\)\]\n$/);
    const first = [...audio.gone].pop()!;
    expect([first.ring.rate, first.ring.channels]).toEqual([8000, 1]);
    // Unsigned 8-bit: 128 is silence, and 128 + 49 is a little over a third of the way up.
    expect(first.played.length).toBeGreaterThanOrEqual(1280);
    expect(first.played[49]).toBeCloseTo(49 / 128, 5);
  }, 60_000);

  it("holds what is buffered to the fragments SETFRAGMENT asks for, and says so in GETOSPACE", async () => {
    audio.stop();
    const running = python(`
import os, fcntl, struct, select
fd = os.open("/dev/dsp", os.O_WRONLY | os.O_NONBLOCK)
for request, value in ((0xc0045005, 16), (0xc0045006, 2), (0xc0045002, 44100)):
    fcntl.ioctl(fd, request, struct.pack("i", value))
# Two fragments of 2048 bytes (0x0002000b); then two of 16 bytes, which the 20 ms floor (3528 bytes here) makes two of 1764.
for ask in (0x0002000b, 0x00020004):
    fcntl.ioctl(fd, 0xc004500a, struct.pack("i", ask))
    print("GETOSPACE", struct.unpack("4i", fcntl.ioctl(fd, 0x8010500c, bytes(16))))
    total = 0
    try:
        while True:
            total += os.write(fd, bytes(1024))
    except BlockingIOError:
        pass
    print("written", total, "delay", struct.unpack("i", fcntl.ioctl(fd, 0x80045017, bytes(4)))[0])
p = select.poll()
p.register(fd, select.POLLOUT)
print("poll waits", p.poll(30000))
os.close(fd)
`);
    // (Nothing plays meanwhile: the second ask finds the first's 4096 bytes buffered, more than its own hold; poll then
    // waits until some has played.)
    await s.host.waitFor("written 0");
    audio.run(1);
    expect(await running).toMatch(/^GETOSPACE \(2, 2, 2048, 4096\)\nwritten 4096 delay 4096\nGETOSPACE \(0, 2, 1764, 0\)\nwritten 0 delay 4096\npoll waits \[\(\d+, 4\)\]\n$/);
  }, 60_000);

  it("a write that is not non-blocking waits for the player, and a close waits for it to finish", async () => {
    audio.run(8);
    const shown = await python(`
import os, time
fd = os.open("/dev/dsp", os.O_WRONLY)
t = time.time()
n = os.write(fd, bytes(range(256)) * 160)   # 40960 bytes: 5 seconds of 8 kHz, in a ring of 0.16
os.close(fd)
print(n, "waited" if time.time() - t > 0.4 else "did not wait")
`);
    expect(shown).toBe("40960 waited\n");
    const g = [...audio.gone].pop()!;
    expect(g.played).toHaveLength(40960);
    expect(g.ring.underruns()).toBe(0);
  }, 60_000);
});

describe("ossys.audio", () => {
  it("plays a buffer it makes, at its own rate, and tells the module its status", async () => {
    audio.run(20);
    const shown = await python(`
import array, math
from ossys import audio
rate = 22050
buf = array.array("h", [int(math.sin(2 * math.pi * 220 * i / rate) * 20000) for i in range(rate)])
print(audio.status()["state"], audio.status()["sample_rate"])
audio.play(buf, rate=rate, channels=1)
print("played")
`);
    expect(shown).toBe("running 48000\nplayed\n");
    const g = [...audio.gone].pop()!;
    expect([g.ring.rate, g.ring.channels]).toEqual([22050, 1]);
    expect(g.played).toHaveLength(22050);
    expect(hertz(g.played, 22050, 1)).toBeGreaterThan(218);
    expect(hertz(g.played, 22050, 1)).toBeLessThan(222);
    expect(Math.max(...g.played)).toBeCloseTo(20000 / 32768, 3);
  }, 60_000);

  it("plays floats, and a Stream is written to, drained and closed", async () => {
    audio.run(20);
    const shown = await python(`
import array
from ossys import audio
with audio.Stream(rate=8000, channels=2, format="f32le") as s:
    s.set_volume(0.5)
    s.write(array.array("f", [0.5, -0.5] * 800))
    print(s.try_write(b"\\0" * 4) in (0, 4), s.info()["format"], s.info()["channels"])
    s.drain()
    print(s.info()["frames_played"], s.latency()["buffered_frames"])
`);
    expect(shown).toMatch(/^True f32le 2\n80[01] 0\n$/);
    const g = [...audio.gone].pop()!;
    expect(g.played.slice(0, 4)).toEqual([0.25, -0.25, 0.25, -0.25]);
  }, 60_000);

  it("plays a WAV file", async () => {
    audio.run(20);
    await put("tmp/chime.wav", wav(16000, 2, 0.5, 300));
    const shown = await python(`
from ossys import audio
audio.play_wav("/tmp/chime.wav")
print("done")
`);
    expect(shown).toBe("done\n");
    const g = [...audio.gone].pop()!;
    expect([g.ring.rate, g.ring.channels]).toEqual([16000, 2]);
    expect(g.played).toHaveLength(8000 * 2);
    expect(hertz(g.played, 16000, 2)).toBeGreaterThan(296);
    expect(hertz(g.played, 16000, 2)).toBeLessThan(304);
    // And /bin/play does the same, with a volume.
    audio.gone.length = 0;
    expect(await s.run("/bin/play -v 0.5 /tmp/chime.wav", 30_000)).toBe("");
    expect(Math.max(...audio.gone.pop()!.played)).toBeCloseTo((12000 / 32768) * 0.5, 2);
    expect(await s.run("/bin/play /tmp/missing.wav", 30_000)).toMatch(/^play: \/tmp\/missing.wav: .*\nReturn code 1\n$/);
  }, 90_000);

  it("beeps", async () => {
    audio.tones.length = 0;
    expect(await s.run("/bin/beep 880 150", 30_000)).toBe("");
    expect(await s.run("/bin/beep", 30_000)).toBe("");
    expect(audio.tones).toEqual([{ frequencyHz: 880, durationMs: 150, volume: 0.5 }, { frequencyHz: 440, durationMs: 200, volume: 0.5 }]);
    expect(await s.run("/bin/beep 5", 30_000)).toMatch(/^beep: invalid/);
  }, 60_000);

  it("is silent as soon as the program playing it is killed", async () => {
    audio.run(1);
    await put("tmp/forever.py", `
import array, math
from ossys import audio
rate = 8000
buf = array.array("h", [int(math.sin(2 * math.pi * 440 * i / rate) * 20000) for i in range(rate)])
with audio.Stream(rate=rate, channels=1) as s:
    while True:
        s.write(buf)
`);
    audio.gone.length = 0;
    await put("tmp/kill.sh", "/bin/python /tmp/forever.py &\npid=$!\nsleep 2\nkill $pid\nwait $pid\necho killed\n");
    const shown = await s.run("/bin/bash /tmp/kill.sh", 60_000);
    expect(shown).toBe("killed\n");
    expect(audio.streams.size).toBe(0);
    const g = audio.gone.pop()!;
    expect(g.ring.closed).toBe(true);
    const heard = g.played.length;
    expect(heard).toBeGreaterThan(8000);
    audio.advance(200);
    expect(g.played).toHaveLength(heard);
  }, 90_000);
});

describe("with no Audio module", () => {
  it("leaves Python and /dev/dsp with clear errors", async () => {
    const none = await bootStack(pythonFiles());
    await put("tmp/x.py", "");
    const f = await none.root.openAtAsync("tmp/x.py", FsOpenFlags.write | FsOpenFlags.create, 0o644);
    if (f.ok) { await f.value.writeAsync(new TextEncoder().encode("from ossys import audio\ntry:\n    audio.tone()\nexcept audio.AudioError as e:\n    print('error', e.code)\n")); await f.value.dropAsync(); }
    expect(await none.run("/bin/python /tmp/x.py", 60_000)).toBe("error unavailable\n");
  }, 90_000);
});
