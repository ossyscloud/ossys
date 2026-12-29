/**
 * Clearing a block of a program's memory. V8's typed arrays fill a SharedArrayBuffer a byte at a time
 * (256 KiB: 27 to 70 microseconds, against 1 for the same block of an unshared memory); WebAssembly's own
 * memory.fill does not care whether the memory is shared. So a shared memory's blocks are cleared by a
 * module of one function that imports the memory. It takes some 0.3 to 0.7 ms to make, once a thread, which
 * is what filling a megabyte the slow way costs: it is made only when a thread has cleared that much, so a
 * program's start, and a thread that asks for little, pay nothing.
 */
const WORTH = 1 << 20;

/** (func (export "z") (param $at i32) (param $len i32) (memory.fill (local.get $at) (i32.const 0) (local.get $len))), over a shared memory of any size. */
const CODE = new Uint8Array([
  0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
  1, 6, 1, 0x60, 2, 0x7f, 0x7f, 0,
  2, 11, 1, 1, 0x6d, 1, 0x6d, 2, 3, 0, 0x80, 0x80, 4,
  3, 2, 1, 0,
  7, 5, 1, 1, 0x7a, 0, 0,
  10, 13, 1, 11, 0, 0x20, 0, 0x41, 0, 0x20, 1, 0xfc, 11, 0, 11,
]);

export class Clearer {
  #memory: WebAssembly.Memory | null = null;
  #fill: ((at: number, len: number) => void) | null = null;
  #slowly = 0;

  /** Makes `len` bytes of `memory` at `at` zero. The caller has checked that they are inside it. */
  clear(memory: WebAssembly.Memory, at: number, len: number): void {
    if (len <= 0) return;
    if (this.#memory !== memory) { this.#memory = memory; this.#fill = null; this.#slowly = 0; }
    if (!this.#fill) {
      const buffer = memory.buffer as ArrayBuffer | SharedArrayBuffer;
      const shared = typeof SharedArrayBuffer !== "undefined" && buffer instanceof SharedArrayBuffer;
      if (!shared || (this.#slowly += len) <= WORTH) { new Uint8Array(buffer, at, len).fill(0); return; }
      this.#fill = new WebAssembly.Instance(new WebAssembly.Module(CODE), { m: { m: memory } }).exports.z as (at: number, len: number) => void;
    }
    this.#fill(at, len); // (an address over 2 GiB is taken modulo 2^32, which memory.fill reads as unsigned)
  }
}
