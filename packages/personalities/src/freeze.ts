// The function a freeze puts in table entry 0. The C library's __ossys_signalled calls a handler
// through the program's function table, so Asyncify has instrumented every frame from _start down to
// that call: a function called there may unwind the whole program, and a rewind comes back to it. It must have the
// type of that call, (i32) -> () for a handler of one argument, or, in a program built with fpcast-emu (bash, GTK),
// the one wide type every indirect call has there, (i64 x N) -> i64. It is made only at a freeze or a thaw.

/**
 * N if the program was built with fpcast-emu, whose every table entry takes the same N (at least 2) parameters; 0 if
 * not (a program's table has entries of one parameter: the C library's own stdio close, any signal handler); null if
 * the table is too small to tell, and the program is not frozen.
 */
export function wideParams(table: WebAssembly.Table): number | null {
  let n = -1, seen = 0;
  for (let i = 1; i < table.length; i++) {
    const fn = table.get(i) as ((...a: unknown[]) => unknown) | null;
    if (typeof fn !== "function") continue;
    if (fn.length < 2 || (n >= 0 && fn.length !== n)) return 0;
    n = fn.length;
    seen++;
  }
  return seen >= 8 ? n : null;
}

/** A function of that type (`wide` parameters of i64, or one i32 when 0) that calls `f` and returns nothing (or 0). */
export function freezeFunction(wide: number, f: () => void): unknown {
  const params = wide ? Array<number>(wide).fill(0x7e) : [0x7f];
  const results = wide ? [0x7e] : [];
  const section = (id: number, bytes: number[]) => [id, ...leb(bytes.length), ...bytes];
  const types = [2, 0x60, params.length, ...params, results.length, ...results, 0x60, 0, 0];
  const body = [0, 0x10, 0, ...(wide ? [0x42, 0] : []), 0x0b];
  const bytes = [
    0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...section(1, types),
    ...section(2, [1, 1, 0x68, 1, 0x66, 0, 1]), // import "h" "f" of type 1
    ...section(3, [1, 0]), ...section(7, [1, 1, 0x67, 0, 1]), // function 1 of type 0, exported as "g"
    ...section(10, [1, body.length, ...body]),
  ];
  const instance = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(bytes)), { h: { f } });
  return instance.exports.g;
}

function leb(n: number): number[] {
  const out: number[] = [];
  do { const b = n & 0x7f; n >>>= 7; out.push(n ? b | 0x80 : b); } while (n);
  return out;
}

/**
 * A wait-path program's list: the functions its `ossys.freeze` section names, by index (LEB128 numbers),
 * the only ones Asyncify instrumented. Null for a program without the section (one built with Asyncify throughout).
 */
export function freezeList(module: WebAssembly.Module | undefined): Set<number> | null {
  const section = module && WebAssembly.Module.customSections(module, "ossys.freeze")[0];
  if (!section) return null;
  const bytes = new Uint8Array(section), list = new Set<number>();
  for (let at = 0; at < bytes.length;) {
    let value = 0, shift = 0, b: number;
    do { b = bytes[at++]!; value += (b & 0x7f) * 2 ** shift; shift += 7; } while (b & 0x80);
    list.add(value);
  }
  return list;
}

/**
 * Where a wait-path program with C++ exceptions calls from inside a catch body (byte offsets of the calls, from its
 * section `ossys.caught`, written by packages/cli/src/freeze-build.ts), or null without the section. Read at a freeze only.
 */
export function caughtCalls(module: WebAssembly.Module | undefined): Set<number> | null {
  const section = module && WebAssembly.Module.customSections(module, "ossys.caught")[0];
  if (!section) return null;
  const bytes = new Uint8Array(section), calls = new Set<number>();
  let at = 0;
  for (let p = 0; p < bytes.length;) {
    let value = 0, shift = 0, b: number;
    do { b = bytes[p++]!; value += (b & 0x7f) * 2 ** shift; shift += 7; } while (b & 0x80);
    calls.add((at += value));
  }
  return calls;
}

/**
 * Whether a frame on the stack `stack` is at a call made inside a catch body (`calls`, from caughtCalls): the stack gives
 * each WebAssembly frame's place as the byte offset of the call it is in (`wasm-function[N]:0x...`). Unwound there, a
 * freeze would come back into code Asyncify does not instrument, so it is refused.
 */
export function inCatch(stack: string, calls: Set<number>): boolean {
  for (const m of stack.matchAll(/wasm-function\[\d+\]:0x([0-9a-f]+)/g)) if (calls.has(parseInt(m[1]!, 16))) return true;
  return false;
}

/** The functions of the program on the stack `stack` (an Error's), innermost first, or why it cannot be read whole. */
export function wasmFrames(stack: string): number[] | string {
  const frames: number[] = [];
  let js = false;
  for (const line of stack.split("\n")) {
    const m = /wasm-function\[(\d+)\]/.exec(line);
    if (m) {
      if (js && frames.length) return "a frame of the system's own is between its frames";
      frames.push(Number(m[1]));
      js = false;
    } else if (/\S/.test(line) && !/^\s*Error\s*$/.test(line)) js = true;
  }
  return frames;
}

/**
 * Why a wait-path program cannot be frozen at this point, or "" if it can: every one of its frames on the stack is
 * listed, with none of the system's between them, down to `bottom` (its entry: Firefox shows at most 128 frames, so a
 * deeper stack is refused), and `through` (the C library's __ossys_signalled, which the freeze passes) is listed too.
 */
export function stackWhy(stack: string, list: Set<number>, bottom: number[], through: number): string {
  const frames = wasmFrames(stack);
  if (typeof frames === "string") return frames;
  if (!list.has(through)) return "its wait-path list does not name __ossys_signalled";
  const out = frames.find((f) => !list.has(f));
  if (out !== undefined) return `it was at a wait its wait-path list does not name (function ${out})`;
  if (!bottom.includes(frames.at(-1) ?? -1)) return "its stack is deeper than can be seen";
  return "";
}
