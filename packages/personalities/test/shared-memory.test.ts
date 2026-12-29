import { describe, expect, it } from "vitest";
import { sharedMemory } from "../src/shared-memory.ts";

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
    expect(() => sharedMemory({ initial: 9000, maximum: 65536 }, giving(8192, []))).toThrow(/has threads, and the browser cannot give it/);
  });
});
