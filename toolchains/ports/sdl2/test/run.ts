// Runs the SDL tests beside this file inside OSSys on the whole stack in Node. They are built by
// the recipe (toolchains/ports/sdl2/build.sh) into .cache/programs/sdl2. In the build environment:
//
//   node toolchains/ports/sdl2/test/run.ts [name...]
//
// Each program checks itself and ends "PASS"; for audio.c this also checks what the stand-in for
// the page's audio (FakeAudio) was given to play, and for wimp.c it loads the Wimp module, acts as
// the user on the test host's stand-in screen (raw input), and checks the pixels its surface holds.
import { statSync } from "node:fs";
import { SURFACE, SURFACE_STATE, surfaceOf } from "../../../../packages/abi/src/pixel-surface.ts";
import type { DisplayEvent, RawInputKind } from "@ossys/kernel";
import { FakeAudio } from "../../../../packages/modules/test/fake-audio.ts";
import { bootStack } from "../../../../packages/personalities/test/stack.ts";
import { runProgram } from "../../../../packages/personalities/conformance/harness.ts";

const built = new URL("../../../../.cache/programs/sdl2/", import.meta.url);
const all = ["ver", "threads", "video", "audio", "wimp"];
const chosen = process.argv.slice(2).length ? process.argv.slice(2) : all;

const audio = new FakeAudio("running");
const s = await bootStack({}, {}, { mounts: "/=memfs /dev=devfs /proc=procfs", audio });
for (const dir of ["bin", "etc"]) await s.root.createDirAtAsync(dir, 0o755);

/** The dominant frequency of one channel of an interleaved stream, by counting rising zero crossings. */
function hertz(played: number[], rate: number, channels: number, channel = 0): number {
  const x = played.filter((_, i) => i % channels === channel);
  let crossings = 0;
  for (let i = 1; i < x.length; i++) if (x[i - 1]! < 0 && x[i]! >= 0) crossings++;
  return (crossings * rate) / x.length;
}

/** A canvas as the pixel surface last attached to it shows it: 0xRRGGBB, or -1 outside it. */
function picture(id: number): { at: (x: number, y: number) => number; width: number; height: number } {
  const attached = s.host.displayed.filter((c) => c.type === "surface-attach" && c.id === id).pop();
  const surface = attached?.type === "surface-attach" ? surfaceOf(attached.buffer) : null;
  if (!surface) return { at: () => -1, width: 0, height: 0 };
  const { pixels, width, height } = surface;
  return { width, height, at: (x, y) => (x < width && y < height ? (pixels[(y * width + x) * 4]! << 16) | (pixels[(y * width + x) * 4 + 1]! << 8) | pixels[(y * width + x) * 4 + 2]! : -1) };
}

/** wimp.c: acts as the user on its window, with raw input, then checks what it heard and what it showed. */
async function asUser(): Promise<string[]> {
  const problems: string[] = [];
  // No desktop window before the first frame.
  await s.host.waitFor("made", 60_000);
  await new Promise((r) => setTimeout(r, 150));
  if (s.host.displayed.some((c) => c.type === "window-open" && c.kind === "canvas")) problems.push("a window was opened before the first frame");
  await s.host.waitFor("ready", 60_000);
  const open = s.host.displayed.find((c) => c.type === "window-open" && c.kind === "canvas" && c.title === "SDL on the Wimp");
  if (!open || open.type !== "window-open" || open.kind !== "canvas") return ["no canvas window was opened"];
  const id = open.id;
  if (open.width !== 40 || open.height !== 30) problems.push(`the canvas is ${open.width}x${open.height}`);
  if (!s.host.displayed.some((c) => c.type === "window-input" && c.id === id && c.raw && c.text)) problems.push("raw input was not asked for");
  if (!s.host.displayed.some((c) => (c as { type: string }).type === "window-keys" && (c as { id: number }).id === id && (c as { capture?: boolean }).capture)) problems.push("the desktop's keys were not asked for (SDL_OSSYS_CAPTURE_KEYS)");
  const p = picture(id);
  const hex = (v: number) => v.toString(16).padStart(6, "0");
  if (p.width !== 40 || p.height !== 30) problems.push(`the surface is ${p.width}x${p.height}`);
  for (const [x, y, want] of [[0, 0, 0x000080], [5, 5, 0xff8000], [14, 14, 0xff8000], [15, 15, 0x000080], [39, 29, 0x000080]] as const) {
    if (p.at(x, y) !== want) problems.push(`pixel ${x},${y} is ${hex(p.at(x, y))}, not ${hex(want)}`);
  }
  const act = async (kind: RawInputKind, more: Partial<Extract<DisplayEvent, { type: "input" }>> = {}) => {
    s.host.user({ type: "input", id, kind, x: 0, y: 0, button: 0, buttons: 0, clicks: 0, code: "", key: "", location: 0, mods: 0, repeat: false, dx: 0, dy: 0, time: 0, text: "", ...more });
    await new Promise((r) => setTimeout(r, 50));
  };
  await act("focus-in");
  await act("key-down", { code: "KeyA", key: "a" });
  await act("text", { text: "a" });
  await act("key-up", { code: "KeyA", key: "a" });
  await act("key-down", { code: "ControlLeft", key: "Control", location: 1, mods: 2 });
  await act("key-down", { code: "KeyS", key: "s", mods: 2 });
  await act("key-up", { code: "KeyS", key: "s", mods: 2 });
  await act("key-up", { code: "ControlLeft", key: "Control", location: 1 });
  await act("key-down", { code: "ArrowLeft", key: "ArrowLeft" });
  await act("key-up", { code: "ArrowLeft", key: "ArrowLeft" });
  await act("pointer-move", { x: 3, y: 4 });
  await act("pointer-down", { x: 3, y: 4, button: 1, buttons: 1, clicks: 1 });
  await act("pointer-move", { x: 6, y: 8, buttons: 1 });
  await act("pointer-up", { x: 6, y: 8, button: 1 });
  await act("pointer-down", { x: 6, y: 8, button: 2, buttons: 2, clicks: 1 });
  await act("pointer-up", { x: 6, y: 8, button: 2 });
  await act("pointer-down", { x: 6, y: 8, button: 3, buttons: 4, clicks: 1 });
  await act("pointer-up", { x: 6, y: 8, button: 3 });
  await act("wheel", { x: 6, y: 8, dy: 1 });
  // Out of sight and back, as the page marks a surface: minimized (heard at the program's next look for events, which the
  // keyboard leaving brings), then restored (heard with no event, a wait looking again while it is hidden).
  const attached = s.host.displayed.filter((c) => c.type === "surface-attach" && c.id === id).pop();
  const header = attached?.type === "surface-attach" ? surfaceOf(attached.buffer)?.header : undefined;
  if (!header) problems.push("no surface to mark out of sight");
  else {
    Atomics.store(header, SURFACE.STATE, SURFACE_STATE.ATTACHED);
    await act("focus-out");
    await new Promise((r) => setTimeout(r, 400));
    Atomics.store(header, SURFACE.STATE, SURFACE_STATE.ATTACHED | SURFACE_STATE.SHOWN);
    await new Promise((r) => setTimeout(r, 600));
  }
  s.host.user({ type: "window-resized", id, width: 60, height: 50 });
  await s.host.waitFor("drawn 60x50", 20_000);
  await new Promise((r) => setTimeout(r, 200));
  const q = picture(id);
  if (q.width !== 60 || q.at(59, 49) !== 0x000080 || q.at(7, 7) !== 0xff8000) problems.push(`after resizing: ${q.width}x${q.height} ${hex(q.at(59, 49))} ${hex(q.at(7, 7))}`);
  s.host.user({ type: "window-close-request", id });
  return problems;
}

const wimpHeard = [
  "video ossys", "made", "drawn 40x30", "ready",
  "down A", "text a", "up A",
  "down Left Ctrl +ctrl", "down S +ctrl", "up S +ctrl", "up Left Ctrl",
  "down Left", "up Left",
  "motion 3,4", "press 1 x1", "motion 6,8", "release 1 x1", "press 2 x1", "release 2 x1", "press 3 x1", "release 3 x1", "wheel 0,1",
  "minimized", "restored",
  "resized 60x50", "drawn 60x50", "close", "quit", "PASS",
].join("\n");

let failed = 0;
for (const name of chosen) {
  const wasm = new URL(`${name}.wasm`, built);
  if (name === "audio") { audio.gone.length = 0; audio.run(1); }
  let user: Promise<string[]> = Promise.resolve([]);
  if (name === "wimp") {
    const loaded = await s.kernel.load("wimp");
    if (!loaded.ok) throw new Error(`could not load the Wimp: ${loaded.error}`);
    user = asUser();
  }
  const { result } = await runProgram(s, wasm, name, 120_000, "");
  const out = result.output.replaceAll("\r\n", "\n").trimEnd();
  const problems: string[] = [];
  if (result.exit !== 0 || !out.endsWith("PASS")) problems.push(`${result.status}, exit ${result.exit}`);
  if (name === "wimp") {
    problems.push(...(await user.catch((e: Error) => [e.message])));
    if (out !== wimpHeard) problems.push("it heard other events than were sent");
  }
  if (name === "audio") {
    audio.stop();
    // The stream SDL played on: the last one opened (the device's own probes and settings made others first).
    const g = [...audio.gone, ...audio.streams.values()].filter((x) => x.ring.rate === 48000 && x.ring.channels === 2).pop();
    if (!g) problems.push("no 48 kHz stereo stream was opened");
    else {
      // (SDL's audio thread writes silence while the device is paused, before the program starts it.)
      const start = g.played.findIndex((v) => v !== 0) & ~1;
      const second = g.played.slice(start, start + 48000 * 2);
      const left = second.filter((_, i) => i % 2 === 0), right = second.filter((_, i) => i % 2 === 1);
      const peak = (x: number[]) => x.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
      const hz = hertz(second, 48000, 2);
      const line = `played ${g.played.length / 2} frames (${start / 2} of silence first) at ${g.ring.rate} Hz, ${g.ring.channels} channels; tone ${hz.toFixed(1)} Hz, peaks ${peak(left).toFixed(3)} and ${peak(right).toFixed(3)}; underruns ${g.ring.underruns()}`;
      console.log(`  ${line}`);
      if (second.length < 48000 * 2) problems.push("less than a second was played");
      if (hz < 437 || hz > 443) problems.push(`the tone is ${hz} Hz`);
      if (Math.abs(peak(left) - 0.5) > 0.01 || Math.abs(peak(right) - 0.25) > 0.01) problems.push("the levels are wrong");
    }
  }
  if (problems.length) failed++;
  console.log(`${problems.length ? "FAIL" : "pass"} ${name}: ${statSync(wasm).size} bytes, ${result.ms} ms${problems.length ? ` (${problems.join("; ")})` : ""}`);
  console.log(out.split("\n").map((l) => `  | ${l}`).join("\n"));
}
process.exit(failed ? 1 : 0);
