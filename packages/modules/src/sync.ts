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
// Since 0.4.0 its part of a suspended session (sync-checkpoint.ts) keeps the named semaphores, eventfds, timerfds,
// queues and sets its processes held or used, and puts them back exactly at a resume. Regions are not kept.
import type { ModuleDefinition } from "@ossys/kernel";
import { syncPart } from "./sync-checkpoint.ts";
import { createEvents, Events } from "./sync-events.ts";
import { createIpc, IpcStore } from "./sync-ipc.ts";
import { err, ok, REGION_HEADER, SHARED_MOST, type Caller, type Result, type SyncRegionImpl, type SyncRegionsImpl, type SyncSemaphoreError, type SyncSemaphoreImpl, type SyncSemaphoresImpl, type KernelProcess } from "@ossys/abi";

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

interface Region { id: number; block: number; total: number; size: number; token: string; refs: number }

/**
 * The regions of the shared buffer (absent: `create` and `open` answer `unsupported`). First fit over a list of
 * free blocks, each block a header of REGION_HEADER bytes and the region rounded up to 16; the buffer grows (where
 * it can) when no block fits. A region is zeroed when made; its header holds its id and size while it lives.
 */
export class Regions {
  readonly #buffer: SharedArrayBuffer | undefined;
  /** Free blocks below `#end`, in order of place; everything from `#end` on is free too. */
  #free: { at: number; len: number }[] = [];
  #end = 0;
  /** (Counted across instances: one loaded again after RMKill starts on the same buffer, where processes may still know old ids.) */
  static #ids = 0;
  readonly #byToken = new Map<string, Region>();
  /** Bytes held by live regions, headers included (the task list's area). */
  inUse = 0;
  constructor(buffer: SharedArrayBuffer | undefined) { this.#buffer = buffer; }

  #grow(to: number): boolean {
    const b = this.#buffer as SharedArrayBuffer & { growable?: boolean; maxByteLength?: number; grow?(n: number): void };
    if (to <= b.byteLength) return true;
    if (!b.growable || to > (b.maxByteLength ?? 0)) return false;
    b.grow(Math.min(b.maxByteLength!, Math.max(to, b.byteLength * 2)));
    return true;
  }

  create(size: number): Result<SyncRegionImpl, "invalid" | "no-space" | "unsupported"> {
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
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const r: Region = { id: Regions.#ids, block, total, size, token: Array.from(bytes, (x) => x.toString(16).padStart(2, "0")).join(""), refs: 0 };
    const header = new Int32Array(this.#buffer, block, 2);
    header[1] = size;
    Atomics.store(header, 0, r.id);
    this.#byToken.set(r.token, r);
    this.inUse += total;
    return ok(this.#handle(r));
  }

  open(token: string): Result<SyncRegionImpl, "invalid" | "not-found" | "unsupported"> {
    if (!this.#buffer) return err("unsupported");
    if (!/^[0-9a-f]{32}$/.test(token)) return err("invalid");
    const r = this.#byToken.get(token);
    return r ? ok(this.#handle(r)) : err("not-found");
  }

  /** An object for a handle on `r`: the kernel drops it when its last handle goes, and the last of them frees `r`. */
  #handle(r: Region): SyncRegionImpl & { drop(): void } {
    r.refs++;
    let dropped = false;
    return {
      place: () => ({ offset: r.block + REGION_HEADER, size: r.size, id: r.id }),
      token: () => r.token,
      drop: () => {
        if (dropped) return;
        dropped = true;
        if (--r.refs === 0) this.#release(r);
      },
    };
  }

  #release(r: Region): void {
    Atomics.store(new Int32Array(this.#buffer!, r.block, 1), 0, 0);
    this.#byToken.delete(r.token);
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
  return { create: (size) => regions.create(size), open: (token) => regions.open(token) };
}

export default {
  manifest: {
    title: "Sync", version: "0.4.0", kind: "js", entry: "modules/sync", isolation: "kernel",
    exports: ["ossys:sync/semaphores@0.4.0", "ossys:sync/regions@0.4.0", "ossys:sync/events@0.4.0", "ossys:sync/ipc@0.4.0"], imports: [],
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
        "ossys:sync/semaphores@0.4.0": createSemaphores(sems), "ossys:sync/regions@0.4.0": createRegions(regions),
        "ossys:sync/events@0.4.0": createEvents(events), "ossys:sync/ipc@0.4.0": createIpc(kernelProcess, ipc),
      },
      areas: () => (regions.inUse ? [{ name: "Shared regions", bytes: regions.inUse }] : []),
      // (Made only when a session is suspended or resumed.)
      checkpoint: () => (part ??= syncPart({ sems, events, ipc })),
    };
  },
} satisfies ModuleDefinition;
