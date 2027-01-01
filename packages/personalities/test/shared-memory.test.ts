import { describe, expect, it } from "vitest";
import { sharedMemory } from "../src/shared-memory.ts";
import { Worker } from "node:worker_threads";
import { futexWait } from "../src/threads.ts";

// The memory a program with threads is given where the browser has not the 4 GiB it was built with (ADR 0168).

describe("the memory of a program with threads", () => {
  const giving = (most: number, tried: number[]) => (l: WebAssembly.MemoryDescriptor) => {
    tried.push(l.maximum!);
    if (l.maximum! > most) throw new RangeError("could not allocate memory");
    return l as unknown as WebAssembly.Memory;
  };
  it("is what it was built with wherever the browser gives that, and less where it does not", () => {
    const tried: number[] = [];
    expect(sharedMemory({ initial: 100, maximum: 65536 }, giving(65536, tried))).toMatchObject({ maximum: 65536, shared: true });
    expect(tried).toEqual([65536]);
    expect(sharedMemory({ initial: 100, maximum: 65536 }, giving(16384, []))).toMatchObject({ initial: 100, maximum: 16384 });
    expect(() => sharedMemory({ initial: 9000, maximum: 65536 }, giving(8192, []), () => {})).toThrow(/has threads, and the browser cannot give it/);
  });
});

// (As on Linux: the word is compared once, as the wait begins, whatever slices the wait is made in to look for signals.)
describe("a futex wait that looks for signals now and then", () => {
  const wait = async (then: string) => {
    const words = new Int32Array(new SharedArrayBuffer(16)); // [0] the word, [1] its wakes counted, [2] anything due
    words[0] = 1;
    const helper = new Worker(`const { workerData: w } = require("node:worker_threads"); const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); ${then}`, { eval: true, workerData: words });
    const start = performance.now();
    const look = () => Atomics.load(words, 2) !== 0;
    const r = futexWait(words, new Int32Array(new SharedArrayBuffer(256)), 0, 1, 5000, 10, look, null, () => Atomics.load(words, 1), look);
    await helper.terminate();
    return { r, ms: performance.now() - start, word: words[0] };
  };
  it("goes on though the word has changed or something else woke it, until it is woken or something is due", async () => {
    const changed = "Atomics.store(w, 0, 2); nap(60); Atomics.notify(w, 0); nap(60); Atomics.store(w, 0, 3);";
    expect(await wait(`${changed} Atomics.add(w, 1, 1); Atomics.notify(w, 0);`)).toMatchObject({ r: 0, word: 3 });
    // (A wake that fell between two slices is found at the next.)
    expect(await wait(`${changed} Atomics.add(w, 1, 1);`)).toMatchObject({ r: 0, word: 3 });
    expect(await wait(`${changed} Atomics.store(w, 2, 1);`)).toMatchObject({ r: "look", word: 3 });
  });
});
