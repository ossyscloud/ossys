// Sync's descriptors that count and that time (ossys:sync/events): Linux's eventfd and timerfd, as descriptors of
// ossys:fs/types, so that read, write, poll, select, epoll, dup, fork, exec and SCM_RIGHTS treat them as any other
// descriptor and a forked child shares the parent's object, as on Linux. The POSIX personality makes them
// (eventfd2, timerfd_create) and sets and reads a timer through `set-timer` and `get-timer`; every read and write
// is the descriptor's own. A timer runs here, on the kernel's thread, as a JavaScript timer: an expiry wakes
// whoever waits (a read, a poll), and expiries missed while nobody looked are counted, never lost.
import { err, FsReadiness, ok, type Caller, type FsDescriptor, type FsDescriptorImpl, type FsErrno, type FsPollState, type FsStat, type Result, type SyncEventsImpl, type SyncTimerSetting } from "@ossys/abi";
import { waitOn } from "./net-local.ts";

/** The device number of Sync's descriptors (Linux's anonymous inodes are 0:14 too): how set-timer and the queues know their own. */
export const SYNC_DEV = 14n;
/** An eventfd's count never passes this (2^64 - 2). */
const MOST = 0xffff_ffff_ffff_fffen;

/** Inode numbers for Sync's descriptors, each its own. */
let inodes = 0n;
export const nextInode = () => ++inodes;

/** Eight bytes of `n`, little-endian, as a read of an eventfd or timerfd gives it. */
const u64 = (n: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, n, true); return b; };

/** What every one of these is beside its reads and writes: waiters on any change, a poll and a stat. */
abstract class Waitable {
  seek() { return err("spipe" as const); }
  statFs() { return err("notsup" as const); }
  setSize() { return err("inval" as const); }
  readDir() { return err("notdir" as const); }
  openAt() { return err("notdir" as const); }
  statAt() { return err("notdir" as const); }
  createDirAt() { return err("notdir" as const); }
  unlinkAt() { return err("notdir" as const); }
  removeDirAt() { return err("notdir" as const); }
  renameAt() { return err("notdir" as const); }
  setTimeAt() { return err("notdir" as const); }
  setModeAt() { return err("notdir" as const); }
  getTerminal() { return err("notty" as const); }
  setTerminal() { return err("notty" as const); }
  readonly ino = nextInode();
  /** Those waiting for any change (a read, a write, a poll). */
  readonly waiters: (() => void)[] = [];
  closed = false;
  wake(): void { for (const w of this.waiters.splice(0)) w(); }
  abstract ready(): number;
  /** (A timer's writes; a counter has its own.) */
  write(data: Uint8Array, caller: Caller): Result<number, FsErrno> | Promise<Result<number, FsErrno>> { void data; void caller; return err("inval"); }

  async poll(want: number, timeoutMs: number, caller: Caller): Promise<Result<FsPollState, FsErrno>> {
    const deadline = timeoutMs < 0 ? Infinity : performance.now() + timeoutMs;
    for (;;) {
      const state = { ready: this.ready(), bytes: this.ready() & FsReadiness.readable ? 8 : 0 };
      if (state.ready & want || timeoutMs === 0 || this.closed) return ok(state);
      const left = deadline - performance.now();
      if (left <= 0) return ok(state);
      if ((await waitOn(this.waiters, caller, deadline === Infinity ? -1 : left)) === "intr") return err("intr");
    }
  }
  async waitReadable(timeoutMs: number, caller: Caller): Promise<Result<boolean, FsErrno>> {
    const r = await this.poll(FsReadiness.readable, timeoutMs, caller);
    return r.ok ? ok((r.value.ready & FsReadiness.readable) !== 0) : r;
  }
  /** Room for a write without waiting: 8 bytes (one number) or none. */
  async waitWritable(timeoutMs: number, caller: Caller): Promise<Result<number, FsErrno>> {
    const r = await this.poll(FsReadiness.writable, timeoutMs, caller);
    return r.ok ? ok(r.value.ready & FsReadiness.writable ? 8 : 0) : r;
  }
  /** (An anonymous inode, as Linux's: no kind, mode 0600.) */
  stat(): Result<FsStat, FsErrno> { return ok({ kind: "unknown", size: 0n, mtimeNs: 0n, mode: 0o600, ino: this.ino, dev: SYNC_DEV, nlink: 1 }); }
  drop(): void { this.closed = true; this.wake(); }
}

/** An eventfd: a 64-bit count. */
export class Counter extends Waitable implements FsDescriptorImpl {
  count: bigint;
  readonly semaphore: boolean;
  constructor(value: bigint, semaphore: boolean) { super(); this.count = value; this.semaphore = semaphore; }
  ready(): number { return (this.count > 0n ? FsReadiness.readable : 0) | (this.count < MOST ? FsReadiness.writable : 0); }

  async read(len: number, caller: Caller): Promise<Result<Uint8Array, FsErrno>> {
    if (len < 8) return err("inval");
    while (this.count === 0n) if ((await waitOn(this.waiters, caller)) === "intr") return err("intr");
    const taken = this.semaphore ? 1n : this.count;
    this.count -= taken;
    this.wake();
    return ok(u64(taken));
  }

  async write(data: Uint8Array, caller: Caller): Promise<Result<number, FsErrno>> {
    if (data.length < 8) return err("inval");
    const add = new DataView(data.buffer, data.byteOffset, 8).getBigUint64(0, true);
    if (add > MOST) return err("inval");
    while (this.count + add > MOST) if ((await waitOn(this.waiters, caller)) === "intr") return err("intr");
    this.count += add;
    if (add > 0n) this.wake();
    return ok(8);
  }
}

/** A timerfd: armed or not, and how many times it has expired since it was last read or set. */
export class Timer extends Waitable implements FsDescriptorImpl {
  expired = 0n;
  /** When it expires next (performance.now()), 0 if not armed; and the interval after, in milliseconds (0: once). */
  #next = 0;
  #interval = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  readonly #table: Map<bigint, Timer>;
  constructor(table: Map<bigint, Timer>) { super(); this.#table = table; table.set(this.ino, this); }
  ready(): number { return this.expired > 0n ? FsReadiness.readable : 0; }

  async read(len: number, caller: Caller): Promise<Result<Uint8Array, FsErrno>> {
    if (len < 8) return err("inval");
    while (this.expired === 0n) if ((await waitOn(this.waiters, caller)) === "intr") return err("intr");
    const n = this.expired;
    this.expired = 0n;
    return ok(u64(n));
  }

  /** What it is set to now: the time left and the interval, in nanoseconds. */
  setting(): SyncTimerSetting {
    const left = this.#next ? Math.max(1, Math.round((this.#next - performance.now()) * 1e6)) : 0;
    return { valueNs: BigInt(left), intervalNs: BigInt(Math.round(this.#interval * 1e6)) };
  }

  set(s: SyncTimerSetting): SyncTimerSetting {
    const was = this.setting();
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
    this.expired = 0n;
    this.#interval = Number(s.intervalNs) / 1e6;
    this.#next = s.valueNs > 0n ? performance.now() + Number(s.valueNs) / 1e6 : 0;
    if (!this.#next) this.#interval = 0;
    this.#schedule();
    return was;
  }

  #schedule(): void {
    if (!this.#next || this.closed) return;
    this.#timer = setTimeout(() => this.#fire(), Math.max(0, this.#next - performance.now()));
  }

  #fire(): void {
    this.#timer = undefined;
    const now = performance.now();
    if (!this.#next) return;
    // (A JavaScript timer may come a little early: wait the rest.)
    if (now < this.#next - 0.05) { this.#schedule(); return; }
    let n = 1;
    if (this.#interval > 0) {
      const missed = Math.floor((now - this.#next) / this.#interval);
      n += missed;
      this.#next += (missed + 1) * this.#interval;
    } else this.#next = 0;
    this.expired += BigInt(n);
    this.wake();
    this.#schedule();
  }

  drop(): void {
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#next = 0;
    this.#table.delete(this.ino);
    super.drop();
  }
}

/** The object behind one of Sync's descriptors handed back to it (`borrow<descriptor>`): found by its device and inode. */
export async function ownedBy<T>(table: Map<bigint, T>, d: FsDescriptor): Promise<T | null> {
  try {
    const st = await d.statAsync();
    return st.ok && st.value.dev === SYNC_DEV ? table.get(st.value.ino) ?? null : null;
  } catch { return null; }
}

export function createEvents(): SyncEventsImpl {
  const timers = new Map<bigint, Timer>();
  return {
    counter: (value, semaphore) => new Counter(value > MOST ? MOST : value, semaphore),
    timer: () => new Timer(timers),
    async setTimer(d, setting) {
      const t = await ownedBy(timers, d);
      return t ? ok(t.set(setting)) : err("inval");
    },
    async getTimer(d) {
      const t = await ownedBy(timers, d);
      return t ? ok(t.setting()) : err("inval");
    },
  };
}
