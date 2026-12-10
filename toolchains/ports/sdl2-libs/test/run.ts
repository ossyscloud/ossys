// Runs libs.c, the test of SDL's helper libraries, inside OSSys on the whole stack in Node. It is
// built by the recipe (toolchains/ports/sdl2-libs/build.sh) into .cache/programs/sdl2-libs, with
// the files it reads, which this puts in /data. In the build environment:
//
//   node toolchains/ports/sdl2-libs/test/run.ts [part]
//
// The program checks itself and ends "PASS"; for its mixer part this also checks what the
// stand-in for the page's audio (FakeAudio) was given to play: the Ogg Vorbis tone, decoded by
// libvorbis inside SDL2_mixer, reached the audio device at the pitch and levels it was made with.
import { readFileSync, statSync } from "node:fs";
import { FakeAudio } from "../../../../packages/modules/test/fake-audio.ts";
import { bootStack } from "../../../../packages/personalities/test/stack.ts";
import { install, runProgram } from "../../../../packages/personalities/conformance/harness.ts";

const built = new URL("../../../../.cache/programs/sdl2-libs/", import.meta.url);
const part = process.argv[2] ?? "";

const audio = new FakeAudio("running");
const s = await bootStack({}, {}, { mounts: "/=memfs /dev=devfs /proc=procfs", audio });
for (const dir of ["bin", "etc", "data", "tmp"]) await s.root.createDirAtAsync(dir, 0o755);
for (const name of ["DejaVuSans.ttf", "test.png", "test.zip"]) await install(s, `data/${name}`, readFileSync(new URL(`data/${name}`, built)), 0o644);

/** The dominant frequency of one channel of an interleaved stream, by counting rising zero crossings. */
function hertz(played: number[], rate: number, channels: number, channel = 0): number {
  const x = played.filter((_, i) => i % channels === channel);
  let crossings = 0;
  for (let i = 1; i < x.length; i++) if (x[i - 1]! < 0 && x[i]! >= 0) crossings++;
  return (crossings * rate) / x.length;
}

audio.run(1);
const wasm = new URL("libs.wasm", built);
const { result } = await runProgram(s, wasm, "libs", 180_000, part);
const out = result.output.replaceAll("\r\n", "\n").trimEnd();
const problems: string[] = [];
if (result.exit !== 0 || !out.endsWith("PASS")) problems.push(`${result.status}, exit ${result.exit}`);
if (!part || part === "mixer") {
  audio.stop();
  // The stream SDL played on: the last 48 kHz stereo one opened (the device's probes made others first).
  const g = [...audio.gone, ...audio.streams.values()].filter((x) => x.ring.rate === 48000 && x.ring.channels === 2).pop();
  if (!g) problems.push("no 48 kHz stereo stream was opened");
  else {
    // (SDL's audio thread writes silence before the music starts; the middle of the second is measured, away from the codec's edges.)
    const start = g.played.findIndex((v) => Math.abs(v) > 0.01) & ~1;
    const middle = g.played.slice(start + 9600 * 2, start + 9600 * 2 + 28800 * 2);
    const left = middle.filter((_, i) => i % 2 === 0), right = middle.filter((_, i) => i % 2 === 1);
    const peak = (x: number[]) => x.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    const hz = hertz(middle, 48000, 2);
    console.log(`  played ${g.played.length / 2} frames (${start / 2} of silence first); tone ${hz.toFixed(1)} Hz, peaks ${peak(left).toFixed(3)} and ${peak(right).toFixed(3)}; underruns ${g.ring.underruns()}`);
    if (middle.length < 28800 * 2) problems.push("less than a second of the tone was played");
    if (hz < 435 || hz > 445) problems.push(`the tone is ${hz} Hz`);
    if (Math.abs(peak(left) - 0.5) > 0.05 || Math.abs(peak(right) - 0.25) > 0.04) problems.push("the levels are wrong");
  }
}
console.log(`${problems.length ? "FAIL" : "pass"} libs: ${statSync(wasm).size} bytes, ${result.ms} ms${problems.length ? ` (${problems.join("; ")})` : ""}`);
console.log(out.split("\n").map((l) => `  | ${l}`).join("\n"));
process.exit(problems.length ? 1 : 0);
