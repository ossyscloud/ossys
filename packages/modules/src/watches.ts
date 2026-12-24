// Change events: the queue a watch keeps,
// shared by MemFS's watches and FileSwitch's watchers, and the watcher itself, which is what an
// inotify instance is: one queue for every watch added to it, wherever each is mounted.
//
// A filing system whose files change (MemFS) gives a watch on one object (`watch-at`) and puts
// changes in its queue as they happen. FileSwitch's watcher resolves a path across mounts and
// links, asks that filing system for a watch, and moves what it reports into its own queue,
// numbered; a filing system without `watch-at` never changes (the image), and its paths get a
// watch that reports nothing.
import { err, FsChangeKinds, FsReadiness, FsWatchOptions, ok, CallError, type Caller, type FsChange, type FsDescriptor, type FsErrno, type FsPollState, type FsStat, type Result } from "@ossys/abi";

const utf8 = new TextEncoder();
/** The size of a change as Linux's struct inotify_event: 16 bytes, and the name with a NUL, padded to 16. */
export const recordSize = (c: FsChange): number => 16 + (c.name ? (utf8.encode(c.name).length + 16) & ~15 : 0);
/** Linux's default max_queued_events. */
export const QUEUE_LIMIT = 16384;

/** Waits to be woken through `list` for at most `timeoutMs` (negative: no limit); "intr" if a signal for the caller came first. */
function waitOn(list: Set<() => void>, caller: Caller, timeoutMs: number): Promise<"woken" | "timeout" | "intr"> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (how: "woken" | "timeout" | "intr") => { forget(); if (timer !== undefined) clearTimeout(timer); list.delete(woken); resolve(how); };
    const woken = () => done("woken");
    const forget = caller.onInterrupt(() => done("intr"));
    if (timeoutMs >= 0) timer = setTimeout(() => done("timeout"), timeoutMs);
    list.add(woken);
  });
}

/** Changes waiting to be taken, at most QUEUE_LIMIT of them; then one `overflow` and nothing more until some are taken. */
export class ChangeQueue {
  readonly #items: FsChange[] = [];
  #bytes = 0;
  #full = false;
  /** Set once the watch has ended: what is left can still be taken, then `badf`. */
  ended = false;
  readonly #waiters = new Set<() => void>();

  get bytes(): number { return this.#bytes; }

  /** What is waiting, as a suspended session keeps it. */
  saved(): FsChange[] { return this.#items.map((c) => ({ ...c })); }

  push(c: FsChange): void {
    if (this.ended) return;
    const last = this.#items[this.#items.length - 1];
    // (As Linux: a change just like the last one still waiting is not queued twice.)
    if (last && last.watch === c.watch && last.kinds === c.kinds && last.cookie === c.cookie && last.name === c.name && !(c.kinds & FsChangeKinds.ignored)) return;
    if (this.#items.length >= QUEUE_LIMIT) {
      if (this.#full) return;
      this.#full = true;
      c = { watch: -1, kinds: FsChangeKinds.overflow, cookie: 0, name: "", isDir: false };
    }
    this.#items.push(c);
    this.#bytes += recordSize(c);
    for (const wake of [...this.#waiters]) wake();
  }

  /** Ends the queue: waiters are woken (and find it ended once it is empty). */
  end(): void {
    this.ended = true;
    for (const wake of [...this.#waiters]) wake();
  }

  async take(room: number, wait: boolean, caller: Caller): Promise<Result<FsChange[], FsErrno>> {
    while (this.#items.length === 0) {
      if (this.ended) return err("badf");
      if (!wait) return err("again");
      if ((await waitOn(this.#waiters, caller, -1)) === "intr") return err("intr");
    }
    const out: FsChange[] = [];
    let used = 0;
    while (this.#items.length > 0 && used + recordSize(this.#items[0]!) <= room) {
      const c = this.#items.shift()!;
      used += recordSize(c);
      out.push(c);
    }
    if (out.length === 0) return err("inval");
    this.#bytes -= used;
    if (this.#items.length < QUEUE_LIMIT) this.#full = false;
    return ok(out);
  }

  #state(): FsPollState {
    return { ready: (this.#items.length > 0 ? FsReadiness.readable : 0) | (this.ended && this.#items.length === 0 ? FsReadiness.hangUp : 0), bytes: this.#bytes };
  }

  async poll(want: number, timeoutMs: number, caller: Caller): Promise<Result<FsPollState, FsErrno>> {
    const deadline = timeoutMs < 0 ? Infinity : performance.now() + timeoutMs;
    for (;;) {
      const state = this.#state();
      if (state.ready & (want | FsReadiness.hangUp) || timeoutMs === 0) return ok(state);
      const left = deadline - performance.now();
      if (left <= 0) return ok(state);
      if ((await waitOn(this.#waiters, caller, left === Infinity ? -1 : left)) === "intr") return err("intr");
    }
  }
}

const WATCH_STAT: FsStat = { kind: "unknown", size: 0n, mtimeNs: 0n, mode: 0o600, ino: 0n, dev: 0n, nlink: 1 };
/** What a watch or a watcher answers to everything that is not about changes. */
export abstract class NotAFile {
  read() { return err("inval" as const); }
  write() { return err("inval" as const); }
  seek() { return err("spipe" as const); }
  stat() { return ok(WATCH_STAT); }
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
}

/**
 * What a watcher needs of FileSwitch: what a path names (its stat, and a key that is the same for
 * one object however it is reached), and how to ask its filing system for a watch on it (null: it
 * never changes).
 */
export type Resolve = (path: string, follow: boolean, caller?: Caller) => Promise<Result<{ st: FsStat; key: string; watch: (kinds: number) => Promise<Result<FsDescriptor | null, FsErrno>> }, FsErrno>>;

interface Entry { wd: number; key: string; kinds: number; oneshot: boolean; watch: FsDescriptor | null; path: string; follow: boolean }

/** A watcher as a suspended session keeps it: its watches by the paths they were added with, and what was waiting in it. */
export interface WatcherSaved { next: number; watches: { wd: number; path: string; follow: boolean; kinds: number; oneshot: boolean }[]; waiting: FsChange[] }

/** The kinds every watch reports whatever it asked for (as Linux). */
const ALWAYS = FsChangeKinds.ignored | FsChangeKinds.unmount | FsChangeKinds.overflow;

/** FileSwitch's watcher: an inotify instance. */
export class Watcher extends NotAFile {
  readonly #queue = new ChangeQueue();
  readonly #resolve: Resolve;
  readonly #entries = new Map<number, Entry>();
  #next = 1;

  constructor(resolve: Resolve) { super(); this.#resolve = resolve; }

  saved(): WatcherSaved {
    return {
      next: this.#next, waiting: this.#queue.saved(),
      watches: [...this.#entries.values()].map((e) => ({ wd: e.wd, path: e.path, follow: e.follow, kinds: e.kinds, oneshot: e.oneshot })),
    };
  }

  /**
   * A watcher made again at a resume: each watch added again under its own number, by its path, as the system the
   * watcher's owner was given (it had been allowed to add it); one whose path names nothing now reports `ignored`, as a
   * watch does whose object has gone. What changed while the session was suspended is not reported.
   */
  static async remake(saved: WatcherSaved, resolve: Resolve): Promise<Watcher> {
    const w = new Watcher(resolve);
    w.#next = saved.next;
    for (const c of saved.waiting) w.#queue.push(c);
    for (const s of saved.watches) {
      const found = await resolve(s.path, s.follow);
      const made = found.ok ? await found.value.watch(s.kinds) : found;
      if (!found.ok || !made.ok) { w.#queue.push({ watch: s.wd, kinds: FsChangeKinds.ignored, cookie: 0, name: "", isDir: false }); continue; }
      const entry: Entry = { wd: s.wd, key: found.value.key, kinds: s.kinds, oneshot: s.oneshot, watch: made.value, path: s.path, follow: s.follow };
      w.#entries.set(s.wd, entry);
      if (entry.watch) void w.#pump(entry, entry.watch);
    }
    return w;
  }

  async addWatch(path: string, kinds: number, options: number, caller: Caller): Promise<Result<number, FsErrno>> {
    kinds &= ~ALWAYS & ~FsChangeKinds.reserved;
    if (kinds === 0) return err("inval");
    const follow = !(options & FsWatchOptions.noFollow);
    const found = await this.#resolve(path, follow, caller);
    if (!found.ok) return found;
    const { st, key } = found.value;
    if (options & FsWatchOptions.onlyDir && st.kind !== "directory") return err("notdir");
    const old = [...this.#entries.values()].find((e) => e.key === key);
    const entry: Entry = old ?? { wd: this.#next++, key, kinds: 0, oneshot: false, watch: null, path, follow };
    entry.kinds = options & FsWatchOptions.add ? entry.kinds | kinds : kinds;
    entry.oneshot = (options & FsWatchOptions.oneshot) !== 0;
    // The filing system's watch, for these kinds; one there already is taken over (what it holds is kept).
    const made = await found.value.watch(entry.kinds);
    if (!made.ok) return made;
    const before = entry.watch;
    entry.watch = made.value;
    this.#entries.set(entry.wd, entry);
    if (before) {
      const left = await guarded(before.takeChangesAsync(1 << 20, false));
      if (left.ok) for (const c of left.value) this.#deliver(entry, c);
      await before.dropAsync().catch(() => {});
    }
    if (entry.watch) void this.#pump(entry, entry.watch);
    return ok(entry.wd);
  }

  async removeWatch(wd: number): Promise<Result<void, FsErrno>> {
    const entry = this.#entries.get(wd);
    if (!entry) return err("inval");
    await this.#end(entry);
    return ok(undefined);
  }

  /** Moves what the filing system's watch reports into this queue, until the watch ends or is replaced. */
  async #pump(entry: Entry, watch: FsDescriptor): Promise<void> {
    for (;;) {
      const r = await guarded(watch.takeChangesAsync(1 << 20, true));
      if (!r.ok || entry.watch !== watch) return;
      for (const c of r.value) this.#deliver(entry, c);
    }
  }

  #deliver(entry: Entry, c: FsChange): void {
    if (this.#entries.get(entry.wd) !== entry) return;
    if (c.kinds & FsChangeKinds.overflow) { this.#queue.push({ ...c, watch: -1 }); return; }
    if (!(c.kinds & (entry.kinds | ALWAYS))) return;
    this.#queue.push({ ...c, watch: entry.wd });
    // What it watched has gone (it said `ignored`), or one change was all that was wanted.
    if (c.kinds & FsChangeKinds.ignored) void this.#forget(entry);
    else if (entry.oneshot) void this.#end(entry);
  }

  /** A watch ends: `ignored` is reported, and the filing system's watch let go. */
  async #end(entry: Entry): Promise<void> {
    if (this.#entries.get(entry.wd) !== entry) return;
    this.#queue.push({ watch: entry.wd, kinds: FsChangeKinds.ignored, cookie: 0, name: "", isDir: false });
    await this.#forget(entry);
  }
  async #forget(entry: Entry): Promise<void> {
    this.#entries.delete(entry.wd);
    const w = entry.watch;
    entry.watch = null;
    if (w) await w.dropAsync().catch(() => {});
  }

  takeChanges(room: number, wait: boolean, caller: Caller) { return this.#queue.take(room, wait, caller); }
  poll(want: number, timeoutMs: number, caller: Caller) { return this.#queue.poll(want, timeoutMs, caller); }
  async waitReadable(timeoutMs: number, caller: Caller): Promise<Result<boolean, FsErrno>> {
    const r = await this.#queue.poll(FsReadiness.readable, timeoutMs, caller);
    return r.ok ? ok((r.value.ready & FsReadiness.readable) !== 0) : r;
  }
  async drop(): Promise<void> {
    this.#queue.end();
    for (const e of [...this.#entries.values()]) await this.#forget(e);
  }
}

/** A call on a filing system's watch: a filing system that has gone away (CallError) reads as the watch's end. */
async function guarded<T>(call: Promise<Result<T, FsErrno>>): Promise<Result<T, FsErrno>> {
  try { return await call; } catch (e) { if (e instanceof CallError) return err("badf"); throw e; }
}
