// Regions of the buffer processes share, the process's side.
// The buffer came in the start message; the Sync module hands out regions of it as handles (ossys:sync/regions),
// and this keeps the place of each region this process holds, by handle. The table is filled only from what the
// Sync module said (posix.ts: create, open; fork and the thread group pass it on), so a program reaches nothing of
// the buffer but its own regions. Every access is checked against the region's size and against the id in the
// header before it: a handle another thread has closed meanwhile is looked up afresh, never followed into a
// region since given to someone else.
//
// The imports (ossys.shared_*; packages/c/include/ossys/shared.h), one call per access and no call to the kernel:
//   shared_read(handle, offset, to, length) -> 0, or -errno: copies from the region into the program's memory
//   shared_write(handle, offset, from, length) -> 0, or -errno: the other way
//   shared_load32(handle, offset) -> the word; shared_store32(handle, offset, value) -> value
//   shared_add32(handle, offset, value) -> the word before; shared_cas32(handle, offset, expected, value) -> the word before
//   shared_lock(handle, offset, owner, ms) -> 0 once the word was 0 and is now `owner` (above 0, below 2^30), else after
//     `ms` milliseconds of waiting the word's holder; shared_unlock(handle, offset) -> 0: the word back to 0, a waiter woken
//     (Blink's lock of a confinement tree's shared memory, held for a run of instructions: ADR 0109, 0137; a holder
//     keeping it for a run sets bit 31, and is sent SIGRTMAX by a waiter of a millisecond)
// The atomic ones take an offset that is a multiple of 4, inside the region: anything else is a fault (a trap,
// as a bad pointer would be). Making, opening, closing, waiting and waking are OSSys's system call 1103 (posix.ts).
import { REGION_HEADER, stopIfEnded, stopIfEndedAtAccess } from "@ossys/abi/process";

const EBADF = 9, EFAULT = 14, EINVAL = 22;
/** shared_lock's word: its holder, and a bit set while someone sleeps waiting for it (so that an unlock wakes only then). A woken waiter takes it without the bit: others still asleep then wait out their 5 ms. */
const LOCK_WAITED = 0x40000000, LOCK_HOLDER = 0x3fffffff;

export interface HeldRegion { id: number; at: number; size: number }

export class SharedRegions {
  readonly #buffer: () => SharedArrayBuffer | undefined;
  readonly #memory: () => ArrayBufferLike;
  readonly #refresh: () => void;
  #u8: Uint8Array | null = null;
  #i32: Int32Array | null = null;
  /** The regions this process holds, by handle. */
  table = new Map<number, HeldRegion>();

  constructor(buffer: () => SharedArrayBuffer | undefined, memory: () => ArrayBufferLike, refresh: () => void) {
    this.#buffer = buffer;
    this.#memory = memory;
    this.#refresh = refresh;
  }

  /** The buffer's words (length-tracking: they follow its growth). Null where there is none. */
  words(): Int32Array | null {
    if (!this.#i32) {
      const b = this.#buffer();
      if (!b) return null;
      this.#u8 = new Uint8Array(b);
      this.#i32 = new Int32Array(b);
    }
    return this.#i32;
  }

  #held(h: number): HeldRegion | null {
    // (A process the kernel has ended touches no region again, though its worker may run on a while: ring.ts.)
    stopIfEndedAtAccess();
    const r = this.table.get(h);
    return r && this.#i32![(r.at - REGION_HEADER) >> 2] === r.id ? r : null;
  }

  /** Where in the buffer `length` bytes at `offset` of the region handle `h` names begin; -errno if they are not all its. */
  where(h: number, offset: number, length: number): number {
    if (!this.words()) return -EBADF;
    let r = this.#held(h);
    if (!r) {
      this.#refresh();
      r = this.#held(h);
      if (!r) return -EBADF;
    }
    offset >>>= 0; length >>>= 0;
    if (offset > r.size || length > r.size - offset) return -EINVAL;
    return r.at + offset;
  }

  #word(h: number, offset: number): number {
    const at = (offset & 3) === 0 ? this.where(h, offset, 4) : -EINVAL;
    if (at < 0) throw new WebAssembly.RuntimeError(`shared region: ${at === -EBADF ? "not a region this process holds" : "offset outside the region or not a multiple of 4"}`);
    return at >> 2;
  }

  #copy(h: number, offset: number, ptr: number, length: number, out: boolean): number {
    const at = this.where(h, offset, length);
    if (at < 0) return at;
    const memory = this.#memory();
    ptr >>>= 0; length >>>= 0;
    if (ptr + length > memory.byteLength) return -EFAULT;
    if (out) new Uint8Array(memory, ptr, length).set(this.#u8!.subarray(at, at + length));
    else this.#u8!.set(new Uint8Array(memory, ptr, length), at);
    return 0;
  }

  imports(): Record<string, (...args: number[]) => number> {
    return {
      shared_read: (h, offset, to, length) => this.#copy(h, offset, to, length, true),
      shared_write: (h, offset, from, length) => this.#copy(h, offset, from, length, false),
      // (The word's index first: finding it makes the views.)
      shared_load32: (h, offset) => { const i = this.#word(h, offset); return Atomics.load(this.#i32!, i); },
      shared_store32: (h, offset, value) => { const i = this.#word(h, offset); return Atomics.store(this.#i32!, i, value); },
      shared_add32: (h, offset, value) => { const i = this.#word(h, offset); return Atomics.add(this.#i32!, i, value); },
      shared_cas32: (h, offset, expected, value) => { const i = this.#word(h, offset); return Atomics.compareExchange(this.#i32!, i, expected, value); },
      shared_lock: (h, offset, owner, ms) => {
        const i = this.#word(h, offset), words = this.#i32!;
        if (Atomics.compareExchange(words, i, 0, owner) === 0) return 0;
        const until = performance.now() + ms;
        for (let spins = 0; ; spins++) {
          const was = Atomics.compareExchange(words, i, 0, owner);
          if (was === 0) return 0;
          // (Some tries first, then a sleep on the word, marked as waited on, until it changes.)
          if (spins < 200) continue;
          const left = until - performance.now();
          if (left <= 0) return was & LOCK_HOLDER;
          if (was & LOCK_WAITED || Atomics.compareExchange(words, i, was, was | LOCK_WAITED) === was) Atomics.wait(words, i, was | LOCK_WAITED, Math.min(left, 5));
          stopIfEnded();
        }
      },
      shared_unlock: (h, offset) => {
        const i = this.#word(h, offset);
        if (Atomics.exchange(this.#i32!, i, 0) & LOCK_WAITED) Atomics.notify(this.#i32!, i, 1);
        return 0;
      },
    };
  }
}
