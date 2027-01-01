// The memory of a program with threads. It is built to share 4 GiB at the most (ossys-cc), which the browser sets aside
// as addresses without using them; a browser that has not so many (a 32-bit one, as on some phones) refuses.
// WebAssembly lets a program be given a memory whose maximum is less than it was built with, so a smaller one is tried:
// the program is not rebuilt, and one that asks for more than there is hears so, as of any memory that has run out
// (ADR 0168).

import { patiently } from "./instance.ts";

/** The maxima tried after the program's own, in 64 KiB pages: 2 GiB, 1 GiB, 512 MiB. */
const SMALLER = [32768, 16384, 8192];

/** `limits` in 64 KiB pages. The first try is the program's own, and the only one wherever that is given. */
export function sharedMemory(limits: { initial: number; maximum: number }, make = (l: WebAssembly.MemoryDescriptor): WebAssembly.Memory => new WebAssembly.Memory(l), pause?: (ms: number) => void): WebAssembly.Memory {
  const any = (): WebAssembly.Memory => {
    let refused: unknown;
    for (const maximum of [limits.maximum, ...SMALLER.filter((pages) => pages < limits.maximum && pages >= limits.initial)]) {
      try { return make({ initial: limits.initial, maximum, shared: true }); }
      catch (e) { if (!(e instanceof RangeError)) throw e; refused = e; }
    }
    throw refused;
  };
  // (None at all: programs that have just ended may not have given theirs back yet, instance.ts.)
  try { return patiently(any, pause); }
  catch (e) { if (!(e instanceof RangeError)) throw e; }
  throw new Error("this program has threads, and the browser cannot give it the memory they share: close other programs or tabs and try again, or use a 64-bit browser");
}
