// A program instantiated, waiting a little if the browser has no addresses for its memory. Chromium sets aside some
// 10 GiB of addresses for each WebAssembly memory out of one terabyte, and has those of a program that has ended back
// only a moment after its worker is stopped: some hundred programs started and ended within a few seconds left none, and
// the next ones failed ("Cannot allocate Wasm memory for new instance") though few were running.

/** The waits between tries, in milliseconds: some 4 seconds in all. */
const WAITS = [10, 20, 50, 100, 200, 400, 800, 1200, 1200];
const wait = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/** What `make` gives, tried again a while if it fails for want of memory; anything else it throws, and the last such failure, comes out. */
export function patiently<T>(make: () => T, pause = wait): T {
  for (const ms of WAITS) {
    try { return make(); }
    catch (e) { if (!(e instanceof RangeError) || !/memory/i.test(e.message)) throw e; }
    pause(ms);
  }
  return make();
}

/** (Nothing of the program has run when its memory is refused, so it may be tried again.) */
export const instantiate = (module: WebAssembly.Module, imports: WebAssembly.Imports): WebAssembly.Instance => patiently(() => new WebAssembly.Instance(module, imports));
