// A program whose memory the browser cannot place at once (src/instance.ts) is tried again; any other failure is not.
import { expect, it } from "vitest";
import { patiently } from "../src/instance.ts";

const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));

it("waits and tries again while there is no room for the memory, and gives up in the end", () => {
  let tries = 0, waited = 0;
  const after = (n: number) => () => { if (++tries <= n) throw new RangeError("WebAssembly.Instance(): Out of memory: Cannot allocate Wasm memory for new instance"); return new WebAssembly.Instance(module); };
  expect(patiently(after(3), (ms) => { waited += ms; })).toBeInstanceOf(WebAssembly.Instance);
  expect([tries, waited]).toEqual([4, 80]);
  expect(() => patiently(after(1000), () => {})).toThrow(/Out of memory/);
});

it("throws anything else at once", () => {
  let tries = 0;
  expect(() => patiently(() => { tries++; throw new WebAssembly.LinkError("no such import"); }, () => {})).toThrow(/no such import/);
  expect(tries).toBe(1);
});
