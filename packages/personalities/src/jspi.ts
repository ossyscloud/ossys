// Letting a program's worker return to its event loop for a moment, where the engine can (WebAssembly's JavaScript
// Promise Integration, "JSPI": `WebAssembly.Suspending` and `WebAssembly.promising`, in Chromium).
//
// Why: a program runs in its worker from start to end without ever returning to the worker's event loop, and in
// Chromium what the browser frees on a worker's behalf can wait for that return. Every frame an OpenGL ES program shows
// is an ImageBitmap handed to the page (gl.ts); Chromium lets go of the frame's memory only by a task it posts back to
// the worker that made it, so a program that never returns kept every frame it ever showed (about 3 MiB a frame at
// 1024 by 768) until the page ran out of memory. With JSPI the program's stack is set aside while it waits for the page
// to show its frames, the worker runs those tasks, and the program goes on.
//
// The program is entered by `enter` (posix.ts, for a program that draws with OpenGL ES where JSPI exists), which calls
// its entry through `WebAssembly.promising`; a call that may wait then comes through `shim` (below), which asks
// `suspendable` whether the stack can be set aside. It can only where every frame between the entry and here is the
// program's (WebAssembly): a JavaScript frame among them (a signal handler the personality called, a library's stub)
// cannot be suspended, and the engine would stop the program for trying; there the call waits as it always did.

/** Whether the engine has JSPI. */
export const jspi = typeof (WebAssembly as { Suspending?: unknown }).Suspending === "function" && typeof (WebAssembly as { promising?: unknown }).promising === "function";

/** Calls `f` (a program's entry made by `WebAssembly.promising`): the one frame that may stand below the program's when it suspends. */
export function enter<A extends unknown[], T>(f: (...a: A) => T, ...a: A): T { return f(...a); }

/** A frame of a V8 stack trace, as `Error.prepareStackTrace` is given them. */
interface Site { getFileName(): string | null; getLineNumber(): number | null; getColumnNumber(): number | null; isAsync(): boolean }

/** The calling stack's frames (V8's), or null where the engine does not give them so. */
function sites(): Site[] | null {
  const E = Error as unknown as { prepareStackTrace?: unknown; stackTraceLimit?: number };
  const prepare = E.prepareStackTrace, limit = E.stackTraceLimit;
  E.prepareStackTrace = (_: unknown, s: Site[]) => s;
  E.stackTraceLimit = Infinity;
  try {
    const s = new Error().stack as unknown;
    return Array.isArray(s) ? (s as Site[]) : null;
  } finally {
    E.prepareStackTrace = prepare;
    E.stackTraceLimit = limit;
  }
}
const place = (s: Site) => `${s.getFileName()}:${s.getLineNumber()}:${s.getColumnNumber()}`;

/** Where `enter`'s call of the entry is (the same call, so the same place in every trace), found once; null if unknown. */
let entryPlace: string | null | undefined;
function entry(): string | null {
  if (entryPlace === undefined) {
    // (sites's frame, the arrow's, then enter's.)
    const s = enter((n: number) => (n === 0 ? sites() : null), 0);
    entryPlace = s && s[2] ? place(s[2]) : null;
  }
  return entryPlace;
}

/**
 * Whether the calling stack can be suspended: below the shim, only WebAssembly frames down to `enter`'s. Read from
 * the stack's frames (some tens of microseconds; asked once a frame shown). False where the engine does not give its
 * frames as V8 does.
 */
export function suspendable(): boolean {
  const at = entry();
  const s = at ? sites() : null;
  if (!s) return false;
  // (This function's frame and its callers' up to the shim, then the shim's and the program's.)
  // (A program compiled while it is fetched has its address as its file's name, not `wasm://`: only its place, written
  // out, says that it is WebAssembly, "<address>:wasm-function[<n>]:0x<offset>".)
  const wasm = (f: Site) => f.getFileName()?.startsWith("wasm://") === true || String(f).includes(":wasm-function[");
  let i = 0;
  while (i < s.length && !wasm(s[i]!)) i++;
  while (i < s.length && wasm(s[i]!)) i++;
  // (Then `enter`'s frame; or, once the program has been suspended and resumed, nothing real: the trace ends, or goes
  // on with the frames that await it, marked async, which are not on the stack.)
  const next = s[i];
  return next === undefined || next.isAsync() || place(next) === at;
}

// The shim, in WebAssembly (so that no JavaScript frame stands between the program and the suspending import):
//   (func (export "swap") (param i32 i32) (result i32)
//     (if (result i32) (call $can) (then (call $susp (local.get 0) (local.get 1))) (else (call $sync (local.get 0) (local.get 1)))))
// with $can, $sync and $susp imported from "g".
const SHIM = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x0b, 0x02, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f, 0x60, 0x00, 0x01, 0x7f,
  0x02, 0x1b, 0x03, 0x01, 0x67, 0x03, 0x63, 0x61, 0x6e, 0x00, 0x01, 0x01, 0x67, 0x04, 0x73, 0x79, 0x6e, 0x63, 0x00, 0x00, 0x01,
  0x67, 0x04, 0x73, 0x75, 0x73, 0x70, 0x00, 0x00, 0x03, 0x02, 0x01, 0x00, 0x07, 0x08, 0x01, 0x04, 0x73, 0x77, 0x61, 0x70, 0x00,
  0x03, 0x0a, 0x16, 0x01, 0x14, 0x00, 0x10, 0x00, 0x04, 0x7f, 0x20, 0x00, 0x20, 0x01, 0x10, 0x02, 0x05, 0x20, 0x00, 0x20, 0x01,
  0x10, 0x01, 0x0b, 0x0b,
]);

/**
 * An import of two i32s to an i32 that suspends the program while `susp`'s promise is pending, where the stack allows
 * (`can`), and otherwise calls `sync`.
 */
export function shim(sync: (a: number, b: number) => number, susp: (a: number, b: number) => number | Promise<number>, can: () => boolean = suspendable): (a: number, b: number) => number {
  const W = WebAssembly as unknown as { Suspending: new (f: unknown) => unknown };
  const instance = new WebAssembly.Instance(new WebAssembly.Module(SHIM), { g: { can, sync, susp: new W.Suspending(susp) } as never });
  return instance.exports.swap as (a: number, b: number) => number;
}

/** `f` made a function that returns a promise and may suspend at a shim's imports. */
export function promising<A extends unknown[]>(f: (...a: A) => unknown): (...a: A) => Promise<unknown> {
  return (WebAssembly as unknown as { promising: (f: unknown) => (...a: A) => Promise<unknown> }).promising(f);
}
