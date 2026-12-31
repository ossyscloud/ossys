import { expect, test } from "vitest";
import { enter, jspi, promising, shim } from "../src/jspi.ts";
import { ANSWER, CTL, EVENT, G, OP, TIMES } from "../src/webgpu.ts";
import { serve } from "../src/webgpu-serve.ts";

// (module (import "g" "swap" (func (param i32 i32) (result i32))) (func (export "run") (result i32) i32.const 1 i32.const 2 call 0))
const PROGRAM = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x0b, 0x02, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f, 0x60, 0x00, 0x01, 0x7f,
  0x02, 0x0a, 0x01, 0x01, 0x67, 0x04, 0x73, 0x77, 0x61, 0x70, 0x00, 0x00, 0x03, 0x02, 0x01, 0x01, 0x07, 0x07, 0x01, 0x03, 0x72,
  0x75, 0x6e, 0x00, 0x01, 0x0a, 0x0a, 0x01, 0x08, 0x00, 0x41, 0x01, 0x41, 0x02, 0x10, 0x00, 0x0b,
]);

// A program that could not be suspended where it could be kept every frame it showed in Chromium.
test.runIf(jspi)("a program is suspended at a swap however it was compiled, and not under a JavaScript frame", async () => {
  // (A byte more, a custom section, or the engine gives back the module it made of the same bytes, by its first name.)
  const fetched = new Response(new Uint8Array([...PROGRAM, 0x00, 0x02, 0x01, 0x61]), { headers: { "Content-Type": "application/wasm" } });
  Object.defineProperty(fetched, "url", { value: "http://localhost/img/wasm/program" });
  for (const module of [new WebAssembly.Module(PROGRAM), await WebAssembly.compileStreaming(fetched)]) {
    const how: string[] = [];
    const swap = shim(() => { how.push("waited"); return 1; }, async () => { how.push("suspended"); return 2; });
    const run = new WebAssembly.Instance(module, { g: { swap } }).exports.run as () => number;
    expect(await enter(promising(run))).toBe(2);
    expect(((f: () => number) => f())(run)).toBe(1);
    expect(how).toEqual(["suspended", "waited"]);
  }
});

/** A GPU that keeps what it is given, and the ring of a program's (webgpu.ts), written to by hand. */
function gpuHelper(mostBytes: number, poke?: "at rest between") {
  const memory = new WebAssembly.Memory({ initial: 4, maximum: 4, shared: true }), ctl = new SharedArrayBuffer(CTL.SIZE * 4), c = new Int32Array(ctl);
  const asks = { left: 3, done: () => {} };
  const made: { size: number; data: Uint8Array; destroyed: boolean }[] = [];
  const device = Object.assign(new EventTarget(), {
    lost: new Promise<never>(() => {}), limits: { maxBindGroups: 4 }, features: new Set(["shader-f16"]), destroy: () => {},
    createBuffer: ({ size }: { size: number }) => {
      const b = { size, data: new Uint8Array(size), destroyed: false, destroy: () => { b.destroyed = true; }, mapAsync: () => (b.destroyed ? Promise.reject(new Error("destroyed")) : Promise.resolve()), getMappedRange: (at: number, n: number) => b.data.slice(at, at + n).buffer, unmap: () => {} };
      made.push(b);
      return b;
    },
    queue: { writeBuffer: (b: { data: Uint8Array }, at: number, data: Uint8Array) => b.data.set(data, at), submit: (l: unknown[]) => { if (l.length === 0 && --asks.left === 0) asks.done(); }, onSubmittedWorkDone: () => (poke ? new Promise<void>((r) => { asks.done = r; }) : Promise.resolve()) },
  });
  const adapter = { limits: device.limits, features: device.features, info: { vendor: "test", isFallbackAdapter: false }, requestDevice: () => Promise.resolve(device) };
  const gpu = { wgslLanguageFeatures: new Set(["fragment_depth"]), requestAdapter: () => Promise.resolve(adapter) };
  c[CTL.ALIVE] = 1;
  void serve({ ctl, memory, gpu: gpu as unknown as GPU, mostBytes, poke });
  const w = new Int32Array(memory.buffer, 1024), bytes = new Uint8Array(memory.buffer);
  const introduce = async (ring: number, words: number) => {
    c[CTL.RING] = ring; c[CTL.WORDS] = words;
    const taken = Atomics.waitAsync(c, CTL.TAKEN, Atomics.load(c, CTL.TAKEN));
    Atomics.add(c, CTL.ASKED, 1); Atomics.notify(c, CTL.ASKED);
    await taken.value;
    return c[CTL.RESULT];
  };
  /** One command, and the wait until the helper has taken it, or has ended. */
  const put = async (op: number, ...args: number[]) => {
    const tail = w[G.TAIL]!;
    w[G.RING + tail] = op | (args.length + 1) << 8;
    w.set(args, G.RING + tail + 1);
    Atomics.store(w, G.TAIL, tail + args.length + 1);
    Atomics.add(w, G.BELL, 1); Atomics.notify(w, G.BELL);
    for (let i = 0; i < 50 && c[CTL.ALIVE] === 1 && w[G.HEAD] !== w[G.TAIL]; i++) await new Promise((r) => setTimeout(r, 1));
    await new Promise((r) => setTimeout(r, 2));
  };
  const said = (at: number) => {
    if (Atomics.exchange(w, at + EVENT.STATE, 0) === 0) return null;
    return { device: w[at + EVENT.DEVICE], kind: w[at + EVENT.KIND], text: new TextDecoder().decode(new Uint8Array(w.buffer as unknown as ArrayBuffer, w.byteOffset + (at + EVENT.TEXT) * 4, w[at + EVENT.LENGTH]).slice()) };
  };
  /** A device, numbered 2, and where answers come. */
  const ready = async () => {
    const at = 128 * 1024, answer = new Int32Array(bytes.buffer, at, ANSWER.WORDS);
    await introduce(1024, 4096);
    await put(OP.ADAPTER, 1, at, at + 1024, 2);
    const adapterGiven = answer[ANSWER.STATUS];
    await put(OP.DEVICE, 1, 2, at, at + 1024, 0, 0, 0);
    return { answer, at, given: [adapterGiven, answer[ANSWER.STATUS]] };
  };
  return { c, w, bytes, made, introduce, put, said, ready };
}

test("the GPU's helper takes only what lies in the program's memory, and counts what it has on the card", async () => {
  const h = gpuHelper(1000), DATA = 130 * 1024;
  // A ring outside the memory, or of a size that is none, is not taken; a good one is.
  expect(await h.introduce(1 << 20, 1024)).toBe(-22);
  expect(await h.introduce(1024, 1000)).toBe(-22);
  const { answer, at: ANSWERED, given } = await h.ready();
  expect(h.c[CTL.RESULT]).toBe(0);
  expect(h.w[G.LANGUAGE]).toBe(1 << 13);
  expect(given).toEqual([1, 1]);
  // Two buffers would be more than the program may have: the second is refused in words, and may be made once the first has gone.
  await h.put(OP.BUFFER, 2, 3, 0, 600, 0, 0);
  await h.put(OP.BUFFER, 2, 4, 0, 600, 0, 0);
  expect(h.said(G.ERROR)).toMatchObject({ device: 2, kind: 3, text: expect.stringContaining("OSSys lets a program have") as string });
  expect(h.made.length).toBe(1);
  // Data from the program's memory, there and back.
  h.bytes.set([1, 2, 3, 4], DATA);
  await h.put(OP.WRITE_FROM, 2, 3, 8, 0, DATA, 4);
  await h.put(OP.READ, 3, 8, 0, 4, DATA + 64, ANSWERED);
  expect([...h.bytes.slice(DATA + 64, DATA + 68)]).toEqual([1, 2, 3, 4]);
  await h.put(OP.RELEASE, 3);
  expect(h.made[0]!.destroyed).toBe(true);
  await h.put(OP.BUFFER, 2, 5, 0, 600, 0, 0);
  expect(h.said(G.ERROR)).toBeNull();
  // An object that is not there, or is of another kind, is an error of the device's; the helper goes on.
  await h.put(OP.WRITE, 2, 1, 0, 0, 4, 0);
  expect(h.said(G.ERROR)).toMatchObject({ kind: 2, text: "there is no such buffer (it was not made, or it has gone)" });
  await h.put(OP.READ, 77, 0, 0, 4, DATA, ANSWERED);
  expect(answer[ANSWER.STATUS]).toBe(3);
  expect(h.c[CTL.ALIVE]).toBe(1);
});

test("the GPU's helper has a browser that must be asked say that the card has finished, and tells what it did if it is to", async () => {
  const h = gpuHelper(1000, "at rest between"), { answer, at } = await h.ready(), TIMED = 130 * 1024;
  await h.put(OP.TIMES, TIMED);
  await new Promise((r) => setTimeout(r, 50));    // (its part is fetched)
  answer.fill(0);
  await h.put(OP.WORK_DONE, 2, at);
  await expect.poll(() => answer[ANSWER.STATUS]).toBe(1);
  const f = new Float64Array(h.bytes.buffer, TIMED, TIMES.HELPER_END);
  expect([f[TIMES.ASKED], f[TIMES.WAITS], f[TIMES.COMMANDS]]).toEqual([3, 1, 1]);
});

test.each<[string, number[]]>([
  ["data past the end of the memory", [OP.READ, 3, 0, 0, 4096, 4 * 65536 - 16, 128 * 1024]],
  ["an answer past the end of the memory", [OP.WORK_DONE, 2, 4 * 65536 - 4]],
  ["an answer at an odd address", [OP.WORK_DONE, 2, 128 * 1024 + 1]],
  ["a command shorter than it should be", [OP.BUFFER, 2]],
  ["a text longer than its command", [OP.BUFFER, 2, 3, 0, 4, 0, 400]],
  ["a command within a command within a command", [OP.INDIRECT, 1024 + (G.RING) * 4, 3]],
  ["no such command", [99]],
])("the GPU's helper ends its service at %s", async (_, [op, ...args]) => {
  const h = gpuHelper(1000);
  await h.ready();
  await h.put(op!, ...args);
  expect(h.c[CTL.ALIVE]).toBe(-1);
  expect(h.said(G.LOST)!.text).toContain("the request made no sense");
});
