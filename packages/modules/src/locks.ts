// Advisory file locks: FileSwitch's table, by file
// identity ("<device>:<inode>"), of `flock` locks and of byte-range record locks (POSIX's, which
// belong to a process, and Linux's open-file-description locks, which belong to an open file).
// The table itself is plain data and synchronous; `LockTable.acquire` is the wait, which ends
// when the lock is granted, when the time given runs out, or when a signal interrupts the caller.
// Owners are objects handed to processes as handles (`ossys:fs/locks`): the kernel drops an owner
// when its last handle goes, whether by close, exit or kill, and its locks go with it.
import { err, ok, type Caller, type FsDescriptor, type FsLockError, type FsLockOwnerImpl, type FsLocksImpl, type Result } from "@ossys/abi";

export type LockKind = "shared" | "exclusive";

/** The last byte a range can reach: a range "to the end of the file" ends here, however long the file grows. */
export const LAST = (1n << 64n) - 1n;

/** Who holds locks: a process (`pid`, record locks) or an open file (pid -1: flock and OFD locks). */
export class LockOwner {
  readonly pid: number;
  readonly process: boolean;
  /** The files it holds anything on. */
  readonly keys = new Set<string>();
  /** While it waits: who holds what it waits for (for finding a cycle of waits). */
  waitingFor: LockOwner | null = null;
  constructor(process: boolean, pid: number) {
    this.process = process;
    this.pid = process ? pid : -1;
  }
}

/** A record lock: `end` is the last byte it covers (inclusive). */
export interface Range { owner: LockOwner; kind: LockKind; start: bigint; end: bigint }

interface FileLocks {
  flocks: Map<LockOwner, LockKind>;
  ranges: Range[];
  /** Those waiting for something here to change. */
  waiters: (() => void)[];
}

const conflicts = (a: LockKind, b: LockKind) => a === "exclusive" || b === "exclusive";

export type Acquired = "ok" | "again" | "deadlock" | "intr";

export class LockTable {
  readonly #files = new Map<string, FileLocks>();

  #file(key: string): FileLocks {
    let f = this.#files.get(key);
    if (!f) this.#files.set(key, (f = { flocks: new Map(), ranges: [], waiters: [] }));
    return f;
  }

  /** Something changed on the file: everyone waiting there looks again; an empty entry goes. */
  #changed(key: string): void {
    const f = this.#files.get(key);
    if (!f) return;
    for (const wake of f.waiters.splice(0)) wake();
    if (f.flocks.size === 0 && f.ranges.length === 0) this.#files.delete(key);
  }

  /** Keeps `owner.keys` true to what it holds on `key`. */
  #note(key: string, owner: LockOwner): void {
    const f = this.#files.get(key);
    if (f && (f.flocks.has(owner) || f.ranges.some((r) => r.owner === owner))) owner.keys.add(key);
    else owner.keys.delete(key);
  }

  /** flock: null if granted (or given up), else the owner in the way. */
  tryFlock(key: string, owner: LockOwner, kind: LockKind | "unlocked"): LockOwner | null {
    if (kind === "unlocked") {
      const f = this.#files.get(key);
      if (f?.flocks.delete(owner)) { this.#note(key, owner); this.#changed(key); }
      return null;
    }
    for (const [other, held] of this.#files.get(key)?.flocks ?? []) if (other !== owner && conflicts(kind, held)) return other;
    const f = this.#file(key);
    const was = f.flocks.get(owner);
    f.flocks.set(owner, kind);
    owner.keys.add(key);
    // (A lock made shared may let others in.)
    if (was === "exclusive" && kind === "shared") this.#changed(key);
    return null;
  }

  /** The first record lock of another owner's that stands in the way of this one, or null. */
  test(key: string, owner: LockOwner, kind: LockKind, start: bigint, end: bigint): Range | null {
    const f = this.#files.get(key);
    if (!f) return null;
    return f.ranges.find((r) => r.owner !== owner && r.start <= end && start <= r.end && conflicts(kind, r.kind)) ?? null;
  }

  /** A record lock (or `unlocked`, giving up the range): null if done, else the lock in the way. */
  tryLock(key: string, owner: LockOwner, kind: LockKind | "unlocked", start: bigint, end: bigint): Range | null {
    if (kind !== "unlocked") {
      const blocker = this.test(key, owner, kind, start, end);
      if (blocker) return blocker;
    }
    const f = kind === "unlocked" ? this.#files.get(key) : this.#file(key);
    if (!f) return null;
    // The owner's own locks over the range give way to the new one: what lies outside it stays.
    const kept: Range[] = [];
    let touched = false;
    for (const r of f.ranges) {
      if (r.owner !== owner || r.end < start || r.start > end) { kept.push(r); continue; }
      touched = true;
      if (r.start < start) kept.push({ ...r, end: start - 1n });
      if (r.end > end) kept.push({ ...r, start: end + 1n });
    }
    if (kind !== "unlocked") kept.push({ owner, kind, start, end });
    f.ranges = kind === "unlocked" ? kept : merge(kept, owner);
    this.#note(key, owner);
    if (touched || kind === "unlocked") this.#changed(key);
    return null;
  }

  /** Every record lock `owner` holds on `key` goes (a process closed a descriptor on the file). */
  release(key: string, owner: LockOwner): void {
    const f = this.#files.get(key);
    if (!f || !f.ranges.some((r) => r.owner === owner)) return;
    f.ranges = f.ranges.filter((r) => r.owner !== owner);
    this.#note(key, owner);
    this.#changed(key);
  }

  /** The owner has gone (its last handle was dropped): everything it held goes. */
  drop(owner: LockOwner): void {
    for (const key of [...owner.keys]) {
      const f = this.#files.get(key);
      if (!f) continue;
      f.flocks.delete(owner);
      f.ranges = f.ranges.filter((r) => r.owner !== owner);
      this.#changed(key);
    }
    owner.keys.clear();
    owner.waitingFor = null;
  }

  /** On how many files `owner` holds record locks. */
  recordFiles(owner: LockOwner): number {
    let n = 0;
    for (const key of owner.keys) if (this.#files.get(key)?.ranges.some((r) => r.owner === owner)) n++;
    return n;
  }

  /** Whether `owner` waiting for `holder` would close a cycle of waits (POSIX's EDEADLK; process owners only, as Linux). */
  #deadlock(owner: LockOwner, holder: LockOwner): boolean {
    if (!owner.process) return false;
    const seen = new Set<LockOwner>();
    for (let w: LockOwner | null = holder; w && w.process && !seen.has(w); w = w.waitingFor) {
      if (w === owner) return true;
      seen.add(w);
    }
    return false;
  }

  /**
   * Makes `attempt` (a tryFlock or tryLock) until it succeeds, waiting between tries for a change
   * on the file: at most `timeoutMs` in all (0: one try; negative: no limit). A signal for the
   * caller ends the wait (`intr`); so does a wait that would close a cycle (`deadlock`).
   */
  async acquire(key: string, owner: LockOwner, attempt: () => LockOwner | null, timeoutMs: number, caller: Caller): Promise<Acquired> {
    const deadline = timeoutMs < 0 ? Infinity : performance.now() + timeoutMs;
    try {
      for (;;) {
        const holder = attempt();
        if (!holder) return "ok";
        if (timeoutMs === 0) return "again";
        if (this.#deadlock(owner, holder)) return "deadlock";
        const left = deadline - performance.now();
        if (left <= 0) return "again";
        owner.waitingFor = holder;
        const how = await waitOn(this.#file(key).waiters, caller, deadline === Infinity ? -1 : left);
        owner.waitingFor = null;
        if (how === "intr") return "intr";
      }
    } finally {
      // (A file with nothing on it and nobody waiting is forgotten.)
      const f = this.#files.get(key);
      if (f && f.flocks.size === 0 && f.ranges.length === 0 && f.waiters.length === 0) this.#files.delete(key);
    }
  }

  /** How many files have locks on them, or someone waiting (for the tests). */
  get size(): number { return this.#files.size; }
}

/** The `ossys:fs/locks` interface, on a table of its own. A file is known by its stat's device and inode. */
export function createLocks(table = new LockTable()): FsLocksImpl {
  const keyOf = async (file: FsDescriptor): Promise<string | null> => {
    try {
      const st = await file.statAsync();
      // (A pipe or a socket pair has no inode to be known by.)
      return st.ok && (st.value.ino !== 0n || st.value.dev !== 0n) ? `${st.value.dev}:${st.value.ino}` : null;
    } catch {
      return null;
    }
  };
  /** A start and length as the first and last bytes; null if it ends past the largest offset. */
  const span = (start: bigint, len: bigint): [bigint, bigint] | null => (len === 0n ? [start, LAST] : start + len - 1n > LAST ? null : [start, start + len - 1n]);
  const answer = (how: Acquired): Result<void, FsLockError> => (how === "ok" ? ok(undefined) : err(how));
  return {
    newOwner(process, caller): FsLockOwnerImpl {
      const owner = new LockOwner(process, caller.kind === "process" ? caller.id : 0);
      return {
        async flock(file, type, timeoutMs, c) {
          const key = await keyOf(file);
          if (!key) return err("invalid");
          if (type === "unlocked") return answer(table.tryFlock(key, owner, "unlocked") ? "again" : "ok");
          return answer(await table.acquire(key, owner, () => table.tryFlock(key, owner, type), timeoutMs, c));
        },
        async lock(file, type, start, len, timeoutMs, c) {
          const key = await keyOf(file);
          const at = span(start, len);
          if (!key || !at) return err("invalid");
          const how = await table.acquire(key, owner, () => table.tryLock(key, owner, type, at[0], at[1])?.owner ?? null, type === "unlocked" ? 0 : timeoutMs, c);
          return how === "ok" ? ok(table.recordFiles(owner)) : err(how);
        },
        async test(file, type, start, len) {
          const key = await keyOf(file);
          const at = span(start, len);
          if (!key || !at) return err("invalid");
          if (type === "unlocked") return ok(undefined);
          const r = table.test(key, owner, type, at[0], at[1]);
          return ok(r ? { type: r.kind, start: r.start, len: r.end === LAST ? 0n : r.end - r.start + 1n, pid: r.owner.pid } : undefined);
        },
        async release(file) {
          const key = await keyOf(file);
          if (key) table.release(key, owner);
          return ok(table.recordFiles(owner));
        },
        drop() { table.drop(owner); },
      } as FsLockOwnerImpl;
    },
  };
}

/** An owner's ranges of one kind that touch or overlap are one range. */
function merge(ranges: Range[], owner: LockOwner): Range[] {
  const mine = ranges.filter((r) => r.owner === owner).sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  const out = ranges.filter((r) => r.owner !== owner);
  let run: Range | null = null;
  for (const r of mine) {
    if (run && run.kind === r.kind && run.end !== LAST && run.end + 1n >= r.start) run.end = r.end > run.end ? r.end : run.end;
    else { if (run) out.push(run); run = { ...r }; }
  }
  if (run) out.push(run);
  return out;
}

/** Waits to be woken through `list` for at most `timeoutMs` (negative: no limit). "intr" if a signal for the caller came first. */
function waitOn(list: (() => void)[], caller: Caller, timeoutMs: number): Promise<"woken" | "timeout" | "intr"> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (how: "woken" | "timeout" | "intr") => {
      forget();
      if (timer !== undefined) clearTimeout(timer);
      const i = list.indexOf(woken);
      if (i >= 0) list.splice(i, 1);
      resolve(how);
    };
    const woken = () => done("woken");
    const forget = caller.onInterrupt(() => done("intr"));
    if (timeoutMs >= 0) timer = setTimeout(() => done("timeout"), timeoutMs);
    list.push(woken);
  });
}
