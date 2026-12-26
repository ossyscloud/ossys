// Sync: what processes use to wait for one another. Named
// semaphores (POSIX sem_open): the table of
// names and the semaphores themselves, kept in a module because processes share no memory
// (Linux keeps them in /dev/shm). The module needs nothing of any other: a semaphore is an
// object handed to processes as handles, which is the kernel's doing; fork gives the child the
// parent's handles, so the same semaphore, and the kernel finalises it when its last handle
// goes. Its name goes only with `unlink`. A wait is a held call, ended by the caller's signals.
//
// Since 0.3.0 also eventfd and timerfd (ossys:sync/events, sync-events.ts) and System V's message queues and
// semaphore sets and POSIX's message queues (ossys:sync/ipc, sync-ipc.ts).
//
// And regions of the buffer the system shares between processes (ossys:sync/regions): the host
// gives it as `HostServices.shared` and puts it in every process's start message; this keeps which parts of it are
// whose. A region is an object handed out as handles like a semaphore, freed when its last handle goes.
//
// Since 0.6.0 regions belong to a scope (a confined program's tree, or everything unconfined): regions known by a name
// within it (Blink's MAP_SHARED files and /dev/shm) and System V's shared memory (shmget), which Blink maps into a
// Linux program's memory (ADR 0109). Since 0.8.0 the X server attaches a client's segment by the client's pid
// (`shm-attach-peer`, MIT-SHM, ADR 0137).
//
// Since 0.4.0 its part of a suspended session (sync-checkpoint.ts) keeps the named semaphores, eventfds, timerfds,
// queues and sets its processes held or used, and puts them back exactly at a resume. Regions are not kept.
import type { ModuleDefinition } from "@ossys/kernel";
import { syncPart } from "./sync-checkpoint.ts";
import { createEvents, Events } from "./sync-events.ts";
import { createIpc, IpcStore } from "./sync-ipc.ts";
import { err, ok, REGION_HEADER, SHARED_MOST, type Caller, type Result, type SyncRegionError, type SyncRegionImpl, type SyncShmState, type SyncRegionsImpl, type SyncSemaphoreError, type SyncSemaphoreImpl, type SyncSemaphoresImpl, type KernelProcess } from "@ossys/abi";

/** SEM_VALUE_MAX. */
export const MOST = 0x7fffffff;

interface Waiter { take: () => void }

export class Semaphore {
  /** (From a random number in each system: a suspended session's semaphores keep their ids, which its processes know.) */
  static #ids = BigInt(crypto.getRandomValues(new Uint32Array(1))[0]!) << 20n;
  readonly id: bigint;
  count: number;
  readonly mode: number;
  /** Those waiting, longest first. */
  readonly waiters: Waiter[] = [];
  constructor(value: number, mode: number, id?: bigint) {
    this.id = id ?? ++Semaphore.#ids;
    this.count = value;
    this.mode = mode;
  }

  wait(timeoutMs: number, caller: Caller): Result<void, SyncSemaphoreError> | Promise<Result<void, SyncSemaphoreError>> {
    if (this.count > 0) {
      this.count--;
      return ok(undefined);
    }
    if (timeoutMs === 0) return err("again");
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (r: Result<void, SyncSemaphoreError>) => {
        forget();
        if (timer !== undefined) clearTimeout(timer);
        const i = this.waiters.indexOf(waiter);
        if (i >= 0) this.waiters.splice(i, 1);
        resolve(r);
      };
      // A post hands its count straight to the waiter, so that nobody coming later takes it first.
      const waiter: Waiter = { take: () => done(ok(undefined)) };
      const forget = caller.onInterrupt(() => done(err("intr")));
      if (timeoutMs > 0) timer = setTimeout(() => done(err("again")), timeoutMs);
      this.waiters.push(waiter);
    });
  }

  post(): Result<void, SyncSemaphoreError> {
    const next = this.waiters.shift();
    if (next) { next.take(); return ok(undefined); }
    if (this.count >= MOST) return err("overflow");
    this.count++;
    return ok(undefined);
  }
}

/** A POSIX semaphore name without its leading "/": not empty, at most 251 bytes, no "/" (and not "." or ".."). */
const valid = (name: string) => name !== "" && name !== "." && name !== ".." && !name.includes("/") && new TextEncoder().encode(name).length <= 251;

/** The named semaphores, by name, and each handle's object to its semaphore (for a snapshot). */
export class SemStore {
  readonly named = new Map<string, Semaphore>();
  readonly semOf = new WeakMap<object, Semaphore>();
  /** An object for a handle on `s`. */
  handle(s: Semaphore): SyncSemaphoreImpl {
    const h: SyncSemaphoreImpl = {
      wait: (timeoutMs, caller) => s.wait(timeoutMs, caller),
      post: () => s.post(),
      value: () => s.count,
      id: () => s.id,
    };
    this.semOf.set(h, s);
    return h;
  }
}

export function createSemaphores(store = new SemStore()): SyncSemaphoresImpl {
  const named = store.named;
  const handle = (s: Semaphore) => store.handle(s);
  return {
    open(name, create, exclusive, mode, value) {
      if (!valid(name)) return err("invalid");
      const there = named.get(name);
      if (there) return exclusive && create ? err("exists") : ok(handle(there));
      if (!create) return err("not-found");
      if (value > MOST) return err("invalid");
      const s = new Semaphore(value, mode & 0o7777);
      named.set(name, s);
      return ok(handle(s));
    },
    unlink(name) {
      if (!valid(name)) return err("invalid");
      return named.delete(name) ? ok(undefined) : err("not-found");
    },
  };
}

interface Region { id: number; block: number; total: number; size: number; token: string; refs: number; scope: Scope; key?: string; kept?: SyncRegionImpl & { drop(): void } }

/** A System V segment (shmget): its region, held by the segment itself until it is removed and has no attachment. */
interface Segment {
  id: number; key: number; size: number; mode: number; cpid: number; lpid: number;
  attached: number; atime: number; dtime: number; ctime: number; removed: boolean; region: Region; hold: SyncRegionImpl & { drop(): void };
}

/**
 * What one scope sees (sync 0.6.0): a confined program's tree, or everything unconfined. Its name (32 hexadecimal
 * digits), its keyed regions by name and its System V segments by key and by id.
 */
interface Scope { name: string; keyed: Map<string, Region>; byKey: Map<number, Segment>; byId: Map<number, Segment> }

/** System V's limits, as Linux's defaults have them where the shared buffer does not set a lower one. */
export const SHM_LIMITS = { shmmni: 4096, shmmin: 1, page: 4096 } as const;
const IPC_CREAT = 0o1000, IPC_EXCL = 0o2000;
/** The X server's program, which alone may attach another process's segment (MIT-SHM, ADR 0137). */
export const X_SERVER = "/usr/bin/Xossys";
/** The keyed region holding a scope's lock of its shared memory: Blink's (toolchains/ports/blink/src/shm.c). */
const BLINK_LOCK = ".blink-lock";
const hex = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (x) => x.toString(16).padStart(2, "0")).join("");
const now = () => Math.floor(Date.now() / 1000);

/**
 * The regions of the shared buffer (absent: `create` and `open` answer `unsupported`). First fit over a list of
 * free blocks, each block a header of REGION_HEADER bytes and the region rounded up to 16; the buffer grows (where
 * it can) when no block fits. A region is zeroed when made; its header holds its id and size while it lives.
 *
 * Every region belongs to the scope of the caller that made it (sync 0.6.0): a token opens it only within that scope,
 * so a confined tree reaches no region of another tree's or of an unconfined program's, nor they its. A confined
 * tree's scope goes when nothing refers to its confinement any more (its last process has ended): what it still held
 * then (segments never removed) is freed with it, so nothing of a tree that is gone stays in the buffer.
 */
export class Regions {
  readonly #buffer: SharedArrayBuffer | undefined;
  /** Free blocks below `#end`, in order of place; everything from `#end` on is free too. */
  #free: { at: number; len: number }[] = [];
  #end = 0;
  /** (Counted across instances: one loaded again after RMKill starts on the same buffer, where processes may still know old ids.) */
  static #ids = 0;
  readonly #byToken = new Map<string, Region>();
  /** The unconfined programs' scope, and each confined tree's by its confinement (gone with it). */
  readonly #open: Scope = Regions.#scope();
  readonly #scopes = new WeakMap<object, Scope>();
  readonly #gone = new FinalizationRegistry<Scope>((s) => this.#drop(s));
  /** System V ids, from a random start in each system. */
  #shmId = crypto.getRandomValues(new Uint32Array(1))[0]! & 0x3fff_0000;
  /**
   * The scope of each process that has made a System V call (`shm-attach-peer` finds a client's segments by it; a pid is
   * never reused while the system runs). A tree's scope that is gone is not held by it.
   */
  readonly #seen = new Map<number, WeakRef<Scope>>();
  /** Bytes held by live regions, headers included (the task list's area). */
  inUse = 0;
  constructor(buffer: SharedArrayBuffer | undefined) { this.#buffer = buffer; }

  static #scope(): Scope { return { name: hex(16), keyed: new Map(), byKey: new Map(), byId: new Map() }; }

  /** The caller's scope: its confinement's, or the unconfined one. */
  scopeOf(caller?: Caller): Scope {
    const c = (caller as { confined?: object } | undefined)?.confined;
    if (!c) return this.#open;
    let s = this.#scopes.get(c);
    if (!s) { s = Regions.#scope(); this.#scopes.set(c, s); this.#gone.register(c, s); }
    return s;
  }

  /** A tree's scope that is gone: its segments' holds go (their attachments went with its processes). */
  #drop(s: Scope): void {
    for (const seg of s.byId.values()) seg.hold.drop();
    for (const r of [...s.keyed.values()]) if (r.kept) { const k = r.kept; r.kept = undefined; k.drop(); }
    s.byId.clear(); s.byKey.clear(); s.keyed.clear();
  }

  #grow(to: number): boolean {
    const b = this.#buffer as SharedArrayBuffer & { growable?: boolean; maxByteLength?: number; grow?(n: number): void };
    if (to <= b.byteLength) return true;
    if (!b.growable || to > (b.maxByteLength ?? 0)) return false;
    b.grow(Math.min(b.maxByteLength!, Math.max(to, b.byteLength * 2)));
    return true;
  }

  #make(size: number, scope: Scope): Result<Region, "invalid" | "no-space" | "unsupported"> {
    if (!this.#buffer) return err("unsupported");
    if (size < 0 || size > SHARED_MOST - REGION_HEADER) return err("invalid");
    const total = REGION_HEADER + Math.max(16, (size + 15) & ~15);
    let block: number;
    const i = this.#free.findIndex((f) => f.len >= total);
    if (i >= 0) {
      const f = this.#free[i]!;
      block = f.at;
      if (f.len === total) this.#free.splice(i, 1); else { f.at += total; f.len -= total; }
    } else {
      if (!this.#grow(this.#end + total)) return err("no-space");
      block = this.#end;
      this.#end += total;
    }
    new Uint8Array(this.#buffer, block, total).fill(0);
    if (++Regions.#ids > 0x7fffffff) Regions.#ids = 1;
    const r: Region = { id: Regions.#ids, block, total, size, token: hex(16), refs: 0, scope };
    const header = new Int32Array(this.#buffer, block, 2);
    header[1] = size;
    Atomics.store(header, 0, r.id);
    this.#byToken.set(r.token, r);
    this.inUse += total;
    return ok(r);
  }

  create(size: number, caller?: Caller): Result<SyncRegionImpl, "invalid" | "no-space" | "unsupported"> {
    const r = this.#make(size, this.scopeOf(caller));
    return r.ok ? ok(this.#handle(r.value)) : r;
  }

  open(token: string, caller?: Caller): Result<SyncRegionImpl, "invalid" | "not-found" | "unsupported"> {
    if (!this.#buffer) return err("unsupported");
    if (!/^[0-9a-f]{32}$/.test(token)) return err("invalid");
    const r = this.#byToken.get(token);
    // (Another scope's region is as if there were none.)
    return r && r.scope === this.scopeOf(caller) ? ok(this.#handle(r)) : err("not-found");
  }

  keyed(key: string, size: number, keep: boolean, caller?: Caller): Result<SyncRegionImpl, "invalid" | "no-space" | "unsupported"> {
    if (key === "" || key.length > 4096) return err("invalid");
    return this.#keyedIn(this.scopeOf(caller), key, size, keep);
  }

  #keyedIn(scope: Scope, key: string, size: number, keep: boolean): Result<SyncRegionImpl & { drop(): void }, "invalid" | "no-space" | "unsupported"> {
    const there = scope.keyed.get(key);
    if (there && there.size >= size) {
      if (keep && !there.kept) there.kept = this.#handle(there);
      return ok(this.#handle(there));
    }
    // (One too small is left to those that hold it, and the name goes to the new one.)
    if (there?.kept) { const k = there.kept; there.kept = undefined; k.drop(); }
    const r = this.#make(size, scope);
    if (!r.ok) return r;
    r.value.key = key;
    scope.keyed.set(key, r.value);
    if (keep) r.value.kept = this.#handle(r.value);
    return ok(this.#handle(r.value));
  }

  unkeep(key: string, caller?: Caller): void {
    const r = this.scopeOf(caller).keyed.get(key);
    if (r?.kept) { const k = r.kept; r.kept = undefined; k.drop(); }
  }

  /** The caller's scope, noted as the scope of the process that made a System V call. */
  #sysv(caller?: Caller): Scope {
    const scope = this.scopeOf(caller);
    if (caller?.kind === "process" && this.#seen.get(caller.id)?.deref() !== scope) this.#seen.set(caller.id, new WeakRef(scope));
    return scope;
  }

  shmGet(key: number, size: number, flags: number, caller?: Caller): Result<number, SyncRegionError> {
    const scope = this.#sysv(caller);
    const there = key !== 0 ? scope.byKey.get(key) : undefined;
    if (there) {
      if ((flags & IPC_CREAT) && (flags & IPC_EXCL)) return err("exists");
      if (size > there.size) return err("invalid");
      return ok(there.id);
    }
    if (key !== 0 && !(flags & IPC_CREAT)) return err("not-found");
    if (size < SHM_LIMITS.shmmin || size > SHARED_MOST - REGION_HEADER - SHM_LIMITS.page) return err("invalid");
    if (scope.byId.size >= SHM_LIMITS.shmmni) return err("no-space");
    const made = this.#make((size + SHM_LIMITS.page - 1) & ~(SHM_LIMITS.page - 1), scope);
    if (!made.ok) return made;
    do { this.#shmId = (this.#shmId + 1) & 0x7fffffff; } while (this.#shmId === 0 || scope.byId.has(this.#shmId));
    const pid = caller?.kind === "process" ? caller.id : 0;
    const seg: Segment = {
      id: this.#shmId, key, size, mode: flags & 0o777, cpid: pid, lpid: 0, attached: 0, atime: 0, dtime: 0, ctime: now(), removed: false,
      region: made.value, hold: this.#handle(made.value),
    };
    scope.byId.set(seg.id, seg);
    if (key !== 0) scope.byKey.set(key, seg);
    return ok(seg.id);
  }

  #segment(id: number, caller?: Caller): Segment | undefined { return this.#sysv(caller).byId.get(id); }

  shmAttach(id: number, write: boolean, caller?: Caller): Result<SyncRegionImpl, SyncRegionError> {
    const seg = this.#segment(id, caller);
    return seg ? this.#attach(seg, write, caller) : err("invalid");
  }

  /**
   * MIT-SHM (sync 0.8.0, ADR 0137): the X server attaches segment `id` of the scope of its client `pid` (the connection's
   * SO_PEERCRED), with that scope's lock. Only the X server's program as the kernel loaded it (ADR 0115), unconfined.
   */
  shmAttachPeer(pid: number, id: number, write: boolean, caller?: Caller): Result<[SyncRegionImpl, SyncRegionImpl], SyncRegionError> {
    if (caller?.kind !== "process" || caller.confined || caller.program !== X_SERVER) return err("access");
    const scope = this.#seen.get(pid)?.deref(), seg = scope?.byId.get(id);
    if (!scope || !seg) return err("invalid");
    const lock = this.#keyedIn(scope, BLINK_LOCK, 64, true);
    if (!lock.ok) return lock;
    const r = this.#attach(seg, write, caller);
    if (!r.ok) { lock.value.drop(); return r; }
    return ok([r.value, lock.value]);
  }

  #attach(seg: Segment, write: boolean, caller?: Caller): Result<SyncRegionImpl, SyncRegionError> {
    // (Every process is the one user: the owner's bits.)
    if (!(seg.mode & 0o400) || (write && !(seg.mode & 0o200))) return err("access");
    seg.attached++;
    seg.atime = now();
    seg.lpid = caller?.kind === "process" ? caller.id : 0;
    return ok(this.#handle(seg.region, () => {
      seg.attached--;
      seg.dtime = now();
      this.#settle(seg);
    }));
  }

  shmStat(id: number, caller?: Caller): Result<SyncShmState, SyncRegionError> {
    const s = this.#segment(id, caller);
    if (!s) return err("invalid");
    return ok({ key: s.key, size: s.size, mode: s.mode, cpid: s.cpid, lpid: s.lpid, attached: s.attached, atime: BigInt(s.atime), dtime: BigInt(s.dtime), ctime: BigInt(s.ctime), removed: s.removed });
  }

  shmSet(id: number, mode: number, caller?: Caller): Result<void, SyncRegionError> {
    const s = this.#segment(id, caller);
    if (!s) return err("invalid");
    s.mode = mode & 0o777;
    s.ctime = now();
    return ok(undefined);
  }

  shmRemove(id: number, caller?: Caller): Result<void, SyncRegionError> {
    const scope = this.#sysv(caller);
    const s = scope.byId.get(id);
    if (!s) return err("invalid");
    if (!s.removed) {
      s.removed = true;
      s.ctime = now();
      if (s.key !== 0 && scope.byKey.get(s.key) === s) scope.byKey.delete(s.key);
      // (Linux gives a removed segment the key IPC_PRIVATE.)
      s.key = 0;
    }
    this.#settle(s);
    return ok(undefined);
  }

  shmList(caller?: Caller): number[] { return [...this.#sysv(caller).byId.keys()]; }

  /** A removed segment with no attachment left goes, and its region with the last handle on it. */
  #settle(s: Segment): void {
    if (!s.removed || s.attached > 0) return;
    const scope = s.region.scope;
    if (scope.byId.get(s.id) !== s) return;
    scope.byId.delete(s.id);
    s.hold.drop();
  }

  /** An object for a handle on `r`: the kernel drops it when its last handle goes, and the last of them frees `r`. */
  #handle(r: Region, gone?: () => void): SyncRegionImpl & { drop(): void } {
    r.refs++;
    let dropped = false;
    return {
      place: () => ({ offset: r.block + REGION_HEADER, size: r.size, id: r.id }),
      token: () => r.token,
      drop: () => {
        if (dropped) return;
        dropped = true;
        gone?.();
        if (--r.refs === 0) this.#release(r);
      },
    };
  }

  #release(r: Region): void {
    Atomics.store(new Int32Array(this.#buffer!, r.block, 1), 0, 0);
    this.#byToken.delete(r.token);
    if (r.key !== undefined && r.scope.keyed.get(r.key) === r) r.scope.keyed.delete(r.key);
    this.inUse -= r.total;
    // Back into the free list, joined to its neighbours; a block that reaches the end gives it back.
    let at = r.block, len = r.total;
    let i = 0;
    while (i < this.#free.length && this.#free[i]!.at < at) i++;
    const before = this.#free[i - 1], after = this.#free[i];
    if (after && at + len === after.at) { len += after.len; this.#free.splice(i, 1); }
    if (before && before.at + before.len === at) { at = before.at; len += before.len; this.#free.splice(--i, 1); }
    if (at + len === this.#end) this.#end = at;
    else this.#free.splice(i, 0, { at, len });
  }
}

export function createRegions(regions: Regions): SyncRegionsImpl {
  return {
    create: (size, caller) => regions.create(size, caller),
    open: (token, caller) => regions.open(token, caller),
    keyed: (key, size, keep, caller) => regions.keyed(key, size, keep, caller),
    unkeep: (key, caller) => regions.unkeep(key, caller),
    scope: (caller) => regions.scopeOf(caller).name,
    shmGet: (key, size, flags, caller) => regions.shmGet(key, size, flags, caller),
    shmAttach: (id, write, caller) => regions.shmAttach(id, write, caller),
    shmStat: (id, caller) => regions.shmStat(id, caller),
    shmSet: (id, mode, caller) => regions.shmSet(id, mode, caller),
    shmRemove: (id, caller) => regions.shmRemove(id, caller),
    shmList: (caller) => regions.shmList(caller),
    shmAttachPeer: (pid, id, write, caller) => regions.shmAttachPeer(pid, id, write, caller),
  };
}

export default {
  manifest: {
    title: "Sync", version: "0.8.0", kind: "js", entry: "modules/sync", isolation: "kernel",
    exports: ["ossys:sync/semaphores@0.8.0", "ossys:sync/regions@0.8.0", "ossys:sync/events@0.8.0", "ossys:sync/ipc@0.8.0"], imports: [],
    // (mq_notify's signal: looked up when a queue first has someone to tell.)
    optional: ["ossys:kernel/process@0.2"],
  },
  init: (ctx) => {
    const regions = new Regions(ctx.host.shared);
    let process: Promise<KernelProcess | null> | null = null;
    const kernelProcess = () => (process ??= ctx.lookup("ossys:kernel/process@0.2").catch(() => null));
    const sems = new SemStore(), events = new Events(), ipc = new IpcStore();
    let part: ReturnType<typeof syncPart> | undefined;
    return {
      exports: {
        "ossys:sync/semaphores@0.8.0": createSemaphores(sems), "ossys:sync/regions@0.8.0": createRegions(regions),
        "ossys:sync/events@0.8.0": createEvents(events), "ossys:sync/ipc@0.8.0": createIpc(kernelProcess, ipc),
      },
      areas: () => (regions.inUse ? [{ name: "Shared regions", bytes: regions.inUse }] : []),
      // (Made only when a session is suspended or resumed.)
      checkpoint: () => (part ??= syncPart({ sems, events, ipc })),
    };
  },
} satisfies ModuleDefinition;
