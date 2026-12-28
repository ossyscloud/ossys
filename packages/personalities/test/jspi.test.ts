import { expect, test } from "vitest";
import { enter, jspi, promising, shim } from "../src/jspi.ts";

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
