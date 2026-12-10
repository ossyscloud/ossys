// FFmpeg (toolchains/ports/ffmpeg: ffmpeg, ffprobe and ffplay, one program), run once on the whole stack in Node. Skipped
// if it is not built (pnpm ports). FluidSynth's test is ossys-lgpl's, and OpenTTD's music through it ossys-games's
// (components/<name>/tests/media.test.ts).
import { existsSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { FsOpenFlags } from "@ossys/abi";
import { FakeAudio } from "../../modules/test/fake-audio.ts";
import { bootStack, type Stack } from "./stack.ts";

const out = new URL("../../../.cache/ports/out/", import.meta.url);
const ready = ["usr/bin/ffmpeg"].every((p) => existsSync(new URL(p, out)));

function files(): Record<string, URL> {
  const f: Record<string, URL> = {};
  for (const name of ["bash", "sh", "grep", "sed"]) f[`bin/${name}`] = new URL(`bin/${name}`, out);
  for (const name of ["cat", "rm", "mkdir", "od", "head", "tr", "wc", "sleep", "sort", "tail"]) f[`bin/${name}`] = new URL("bin/coreutils", out);
  // (ffprobe and ffplay are links to ffmpeg in the image: the program goes by the name it is run as.)
  for (const name of ["ffmpeg", "ffprobe", "ffplay"]) f[`usr/bin/${name}`] = new URL("usr/bin/ffmpeg", out);
  return f;
}

let s: Stack;
const audio = new FakeAudio("running");

beforeAll(async () => {
  if (!ready) return;
  s = await bootStack(files(), {}, { mounts: "/=memfs /dev=devfs /proc=procfs", audio });
}, 180_000);

/** Runs a script with bash from the Supervisor and returns what it printed. */
async function bash(script: string, timeout = 120_000): Promise<string> {
  const f = await s.root.openAtAsync("tmp/script.sh", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
  if (!f.ok) throw new Error(f.error);
  await f.value.writeAsync(new TextEncoder().encode(`export PATH=/usr/bin:/bin HOME=/tmp; cd /tmp\n${script}\n`));
  await f.value.dropAsync();
  return (await s.run("/bin/bash /tmp/script.sh", timeout)).replaceAll("\r\n", "\n");
}

/** The loudest sample a stream the stand-in for the page played, at the given rate (0: any), came to. */
function loudest(rate: number): number {
  let peak = 0;
  for (const g of [...audio.gone, ...audio.streams.values()]) if (!rate || g.ring.rate === rate) for (const v of g.played) peak = Math.max(peak, Math.abs(v));
  return peak;
}

describe.skipIf(!ready)("FFmpeg and FluidSynth", () => {
  it("ffmpeg makes a tone and a picture, encodes them (Ogg Vorbis, WAV, MPEG-4 in MP4), ffprobe reads them back, and ffplay plays the tone through SDL", async () => {
    audio.run(1);
    const shown = await bash([
      "ffmpeg -hide_banner -loglevel error -f lavfi -i sine=frequency=440:duration=1 -c:a libvorbis tone.ogg && echo ogg",
      "ffmpeg -hide_banner -loglevel error -i tone.ogg tone.wav && echo wav",
      "ffmpeg -hide_banner -loglevel error -f lavfi -i testsrc=size=64x48:rate=10:duration=1 -c:v mpeg4 clip.mp4 && echo mp4",
      "for f in tone.ogg tone.wav clip.mp4; do ffprobe -v error -show_entries stream=codec_name,sample_rate,channels,width,height -of csv=p=0 $f; done",
      "ffmpeg -hide_banner -i tone.wav -af volumedetect -f null - 2>&1 | grep -o 'max_volume: -[0-9.]* dB'",
      // (ffplay without a window: SDL's audio on /dev/dsp, at the file's rate.)
      "ffplay -hide_banner -loglevel error -nostats -nodisp -autoexit tone.wav && echo ffplay",
    ].join("\n"));
    audio.stop();
    const lines = shown.trim().split("\n");
    expect(lines[lines.length - 1]).toBe("ffplay");
    expect(loudest(44100)).toBeGreaterThan(0.1);
    expect(lines.slice(0, 6)).toEqual(["ogg", "wav", "mp4", "vorbis,44100,1", "pcm_s16le,44100,1", "mpeg4,64,48"]);
    // (lavfi's sine is at an eighth of full scale: -18 dB.)
    const db = Number(/max_volume: (-[\d.]+) dB/.exec(lines[6] ?? "")?.[1]);
    expect(db).toBeGreaterThan(-20);
    expect(db).toBeLessThan(-16);
  }, 180_000);
});
