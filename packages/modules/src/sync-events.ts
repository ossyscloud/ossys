// Sync's descriptors that count and that time (ossys:sync/events): Linux's eventfd and timerfd, as descriptors of
// ossys:fs/types, so that read, write, poll, select, epoll, dup, fork, exec and SCM_RIGHTS treat them as any other
// descriptor and a forked child shares the parent's object, as on Linux. The POSIX personality makes them
// (eventfd2, timerfd_create) and sets and reads a timer through `set-timer` and `get-timer`; every read and write
// is the descriptor's own. A timer runs here, on the kernel's thread, as a JavaScript timer: an expiry wakes
// whoever waits (a read, a poll), and expiries missed while nobody looked are counted, never lost.
//
// Since 0.4.0 a timer knows its clock, and both kinds are kept in a suspended session (sync-checkpoint.ts): a counter
// its count, a timer what it had left (a `realtime` or `boottime` one its deadline, since 0.4.1 for `boottime`).
import { err, FsReadiness, ok, type Caller, type FsDescriptor, type FsDescriptorImpl, type FsErrno, type FsPollState, type FsStat, type Result, type SyncEventsImpl, type SyncTimerClock, type SyncTimerSetting } from "@ossys/abi";
import { waitOn } from "./net-local.ts";

/** The device number of Sync's descriptors (Linux's anonymous inodes are 0:14 too): how set-timer and the queues know their own. */
export const SYNC_DEV = 14n;
/** An eventfd's count never passes this (2^64 - 2). */
const MOST = 0xffff_ffff_ffff_fffen;

/** What a timer reads its times from: `now` as performance.now() (what JavaScript's timers keep to), `wall` the time of day; a test gives its own. */
export interface Clock { now(): number; wall(): number }
export const realClock: Clock = { now: () => performance.now(), wall: () => Date.now() };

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
  /** O_NONBLOCK (set-nonblocking): a read or write that would wait is `again` at once. */
  nonblocking = false;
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
  readonly #table: Map<bigint, Counter> | undefined;
  constructor(value: bigint, semaphore: boolean, table?: Map<bigint, Counter>) { super(); this.count = value; this.semaphore = semaphore; this.#table = table; table?.set(this.ino, this); }
  drop(): void { this.#table?.delete(this.ino); super.drop(); }
  /** What a suspended session keeps of it. */
  saved(): CounterSaved { return { what: "counter", count: String(this.count), semaphore: this.semaphore, ...(this.nonblocking ? { nonblocking: true } : {}) }; }
  ready(): number { return (this.count > 0n ? FsReadiness.readable : 0) | (this.count < MOST ? FsReadiness.writable : 0); }

  async read(len: number, caller: Caller): Promise<Result<Uint8Array, FsErrno>> {
    if (len < 8) return err("inval");
    while (this.count === 0n) if (this.nonblocking || (await waitOn(this.waiters, caller)) === "intr") return err(this.nonblocking ? "again" : "intr");
    const taken = this.semaphore ? 1n : this.count;
    this.count -= taken;
    this.wake();
    return ok(u64(taken));
  }

  async write(data: Uint8Array, caller: Caller): Promise<Result<number, FsErrno>> {
    if (data.length < 8) return err("inval");
    const add = new DataView(data.buffer, data.byteOffset, 8).getBigUint64(0, true);
    if (add > MOST) return err("inval");
    while (this.count + add > MOST) if (this.nonblocking || (await waitOn(this.waiters, caller)) === "intr") return err(this.nonblocking ? "again" : "intr");
    this.count += add;
    if (add > 0n) this.wake();
    return ok(8);
  }
}

export interface CounterSaved { what: "counter"; count: string; semaphore: boolean; nonblocking?: boolean }
/** A timer as a suspended session keeps it: its clock, whether it was armed and what was left (ms; below 0 if it was due and not yet seen to) and its interval at `wall` (the time of day then), its count. */
export interface TimerSaved { what: "timer"; clock: SyncTimerClock; armed: boolean; left: number; interval: number; expired: string; wall: number; nonblocking?: boolean }

/** A timerfd: armed or not, and how many times it has expired since it was last read or set. */
export class Timer extends Waitable implements FsDescriptorImpl {
  expired = 0n;
  /** When it expires next (the clock's `now`), 0 if not armed; and the interval after, in milliseconds (0: once). */
  #next = 0;
  #interval = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  readonly #table: Map<bigint, Timer>;
  readonly clock: SyncTimerClock;
  readonly #c: Clock;
  constructor(table: Map<bigint, Timer>, clock: SyncTimerClock = "monotonic", c: Clock = realClock) { super(); this.#table = table; this.clock = clock; this.#c = c; table.set(this.ino, this); }

  /** What a suspended session keeps of it. */
  saved(): TimerSaved {
    return { what: "timer", clock: this.clock, armed: this.#next !== 0, left: this.#next ? this.#next - this.#c.now() : 0, interval: this.#interval, expired: String(this.expired), wall: this.#c.wall(), ...(this.nonblocking ? { nonblocking: true } : {}) };
  }

  /**
   * Made again from what was kept, and armed. A `realtime` timer's deadline was the time of day `wall` + `left`, and a
   * `boottime` one's too, since the boot-time clock counts the time away as the time of day does (the personality adds it
   * to CLOCK_BOOTTIME): one passed meanwhile has expired, each interval missed counted as Linux counts overruns, and the
   * next expiry is a whole number of intervals after the first (the time of day gone back counts as no time gone). A
   * `monotonic` one keeps what it had left, as the monotonic clock goes on from the snapshot; one that was due and not
   * yet seen to expires at once, so.
   */
  static remake(d: TimerSaved, table: Map<bigint, Timer>, c: Clock = realClock): Timer {
    const t = new Timer(table, d.clock, c);
    t.nonblocking = d.nonblocking === true;
    t.expired = BigInt(d.expired);
    t.#interval = d.interval;
    if (d.armed) {
      let left = d.left;
      if (d.clock !== "monotonic") left -= Math.max(0, c.wall() - d.wall);
      if (left <= 0) {
        const overdue = -left;
        if (d.interval > 0) {
          const n = 1 + Math.floor(overdue / d.interval);
          t.expired += BigInt(n);
          left = d.interval - (overdue % d.interval);
        } else {
          t.expired += 1n;
          left = 0;
          t.#interval = 0;
        }
      }
      if (left > 0) t.#next = c.now() + left;
    } else t.#interval = 0;
    t.#schedule();
    return t;
  }
  ready(): number { return this.expired > 0n ? FsReadiness.readable : 0; }

  async read(len: number, caller: Caller): Promise<Result<Uint8Array, FsErrno>> {
    if (len < 8) return err("inval");
    while (this.expired === 0n) if (this.nonblocking || (await waitOn(this.waiters, caller)) === "intr") return err(this.nonblocking ? "again" : "intr");
    const n = this.expired;
    this.expired = 0n;
    return ok(u64(n));
  }

  /** What it is set to now: the time left and the interval, in nanoseconds. */
  setting(): SyncTimerSetting {
    const left = this.#next ? Math.max(1, Math.round((this.#next - this.#c.now()) * 1e6)) : 0;
    return { valueNs: BigInt(left), intervalNs: BigInt(Math.round(this.#interval * 1e6)) };
  }

  set(s: SyncTimerSetting): SyncTimerSetting {
    const was = this.setting();
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
    this.expired = 0n;
    this.#interval = Number(s.intervalNs) / 1e6;
    this.#next = s.valueNs > 0n ? this.#c.now() + Number(s.valueNs) / 1e6 : 0;
    if (!this.#next) this.#interval = 0;
    this.#schedule();
    return was;
  }

  #schedule(): void {
    if (!this.#next || this.closed) return;
    // (A JavaScript timer's delay is at most 2^31 - 1 ms, past which it fires at once: a farther expiry is waited for in pieces, #fire arming again.)
    this.#timer = setTimeout(() => this.#fire(), Math.min(0x7fffffff, Math.max(0, this.#next - this.#c.now())));
  }

  #fire(): void {
    this.#timer = undefined;
    const now = this.#c.now();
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

/** Sync's timers, by inode (how set-timer finds its own), and the clock they read. */
export class Events {
  readonly timers = new Map<bigint, Timer>();
  /** Its counters, by inode (how set-nonblocking finds them): each leaves at its drop. */
  readonly counters = new Map<bigint, Counter>();
  readonly clock: Clock;
  constructor(clock: Clock = realClock) { this.clock = clock; }
}

export function createEvents(events = new Events()): SyncEventsImpl {
  const timers = events.timers, counters = events.counters;
  return {
    counter: (value, semaphore) => new Counter(value > MOST ? MOST : value, semaphore, counters),
    timer: () => new Timer(timers, "monotonic", events.clock),
    timerOn: (clock) => new Timer(timers, clock, events.clock),
    async setTimer(d, setting) {
      const t = await ownedBy(timers, d);
      return t ? ok(t.set(setting)) : err("inval");
    },
    async getTimer(d) {
      const t = await ownedBy(timers, d);
      return t ? ok(t.setting()) : err("inval");
    },
    async setNonblocking(d, on) {
      const st = await d.statAsync().catch(() => null);
      const o = st?.ok && st.value.dev === SYNC_DEV ? timers.get(st.value.ino) ?? counters.get(st.value.ino) : undefined;
      if (!o) return err("inval");
      o.nonblocking = on;
      return ok(undefined);
    },
  };
}
