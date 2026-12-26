// Sync's message queues and semaphore sets (ossys:sync/ipc): System V's (msgget, semget) and POSIX's message queues
// (mq_open), kept here as the Linux kernel keeps them, since processes share no memory. A System V queue or set is
// known by a number and lives until it is removed (IPC_RMID); a POSIX queue is a descriptor of ossys:fs/types that
// its name opens until it is unlinked, and lives while a descriptor is open on it. Every process is the one user's,
// so permissions are the owner's bits. Waits are held calls, ended by the caller's signals.
//
// Since 0.4.0 all of it is kept in a suspended session (sync-checkpoint.ts): the tables live in an `IpcStore` the
// module's part reads, a System V object remembers which processes used it (so that a snapshot keeps those its
// processes used), and ids start from a random number in each system, so that one made before a resume seldom takes
// a kept one's.
import { err, FsReadiness, ok, type Caller, type FsDescriptor, type FsDescriptorImpl, type FsErrno, type FsPollState, type FsStat, type KernelProcess, type Result, type SyncIpcError, type SyncIpcImpl, type SyncIpcPerm, type SyncMessage, type SyncSemaphoreOp, type SyncSemaphoreUserImpl } from "@ossys/abi";
import { NotAFile, waitOn } from "./net-local.ts";
import { nextInode, ownedBy, SYNC_DEV } from "./sync-events.ts";

const IPC_CREAT = 0o1000, IPC_EXCL = 0o2000, IPC_NOWAIT = 0o4000, MSG_NOERROR = 0o10000, MSG_EXCEPT = 0o20000;
const SEM_NOWAIT = 0x800, SEM_UNDO = 0x1000;
/** Linux's limits: a message's largest text (MSGMAX), a queue's bytes (MSGMNB), queues (MSGMNI), sets (SEMMNI), a set's size (SEMMSL), one semop's operations (SEMOPM), a value (SEMVMX). */
export const LIMITS = { msgmax: 8192, msgmnb: 16384, msgmni: 32000, semmni: 32000, semmsl: 32000, semopm: 500, semvmx: 32767 } as const;
/** POSIX queues: the most of them, a queue's most messages and largest message, and what a queue made without limits has. */
const MQ = { queues: 256, maxmsg: 65536, msgsize: 1 << 20, defMaxmsg: 10, defMsgsize: 8192, prio: 32768 } as const;
/** mq_notify's SIGEV_NONE: registered, and nothing sent. */
const NO_SIGNAL = 255;
/** mq_notify's SIGEV_THREAD: nothing is sent; the registration's owner waits for it with queue-notified. */
const THREAD = 254;
const now = () => BigInt(Math.floor(Date.now() / 1000));
const pidOf = (c: Caller) => (c.kind === "process" ? c.id : 0);

/** What a wait ended with, as an ipc-error, or null for "look again". */
async function waited(list: (() => void)[], caller: Caller, timeoutMs: number, removed: () => boolean): Promise<SyncIpcError | null> {
  const how = await waitOn(list, caller, timeoutMs);
  if (removed()) return "removed";
  return how === "intr" ? "intr" : how === "timeout" ? "timed-out" : null;
}

/** `pids`: the processes that have used it (by a call naming it), for a snapshot to keep those its processes used. */
export interface Owned { key: number; perm: SyncIpcPerm; ctime: bigint; removed: boolean; waiters: (() => void)[]; pids: Set<number> }
const wake = (o: { waiters: (() => void)[] }) => { for (const w of o.waiters.splice(0)) w(); };

export interface Queue extends Owned { messages: SyncMessage[]; cbytes: number; qbytes: number; lspid: number; lrpid: number; stime: bigint; rtime: bigint }
interface SetSem { value: number; pid: number }
export interface SemSet extends Owned { sems: SetSem[]; otime: bigint; waiting: SyncSemaphoreOp[][] }

/**
 * System V's tables: ids from a counter, as Linux gives (the slot and a sequence number make the id), keys to ids. The
 * counter starts at a random number in each system, so that ids made before a suspended session came back seldom meet
 * its own.
 */
export class Table<T extends Owned> {
  readonly byId = new Map<number, T>();
  readonly #byKey = new Map<number, number>();
  #seq = crypto.getRandomValues(new Uint32Array(1))[0]! & 0x3fffffff;
  readonly #most: number;
  constructor(most: number) { this.#most = most; }

  /** Whether `key` (not IPC_PRIVATE) names one now. */
  keyed(key: number): boolean { return key !== 0 && this.#byKey.has(key); }
  /** One made again under its own id and key (a suspended session's): the caller has made sure neither is taken. */
  put(id: number, o: T): void {
    this.byId.set(id, o);
    if (o.key !== 0) this.#byKey.set(o.key, id);
  }

  get(key: number, flags: number, make: () => Result<Omit<T, keyof Owned>, SyncIpcError>, check: (o: T) => SyncIpcError | null, pid: number): Result<number, SyncIpcError> {
    if (key !== 0) {
      const id = this.#byKey.get(key);
      if (id !== undefined) {
        if (flags & IPC_CREAT && flags & IPC_EXCL) return err("exists");
        const o = this.byId.get(id)!;
        if (check(o)) return err(check(o)!);
        o.pids.add(pid);
        return ok(id);
      }
      if (!(flags & IPC_CREAT)) return err("not-found");
    }
    if (this.byId.size >= this.#most) return err("no-space");
    const made = make();
    if (!made.ok) return made;
    let id: number;
    do { id = this.#seq++ & 0x7fffffff; } while (this.byId.has(id));
    const o = { ...made.value, key, ctime: now(), removed: false, waiters: [], pids: new Set([pid]), perm: { key, uid: 1000, gid: 1000, cuid: 1000, cgid: 1000, mode: flags & 0o777, seq: id >>> 15 } } as unknown as T;
    this.byId.set(id, o);
    if (key !== 0) this.#byKey.set(key, id);
    return ok(id);
  }

  remove(id: number): Result<void, SyncIpcError> {
    const o = this.byId.get(id);
    if (!o) return err("invalid");
    this.byId.delete(id);
    if (o.key !== 0 && this.#byKey.get(o.key) === id) this.#byKey.delete(o.key);
    o.removed = true;
    wake(o);
    return ok(undefined);
  }
}

/** A POSIX queue: its messages by priority, its limits, who is to be told of a message (mq_notify). */
export class MQueue {
  readonly ino = nextInode();
  readonly msgs: { text: Uint8Array; prio: number }[] = [];
  readonly waiters: (() => void)[] = [];
  /** Those waiting in queue-take: a notification is sent only when nobody does. */
  takers = 0;
  notify: { pid: number; signal: number; value: number } | null = null;
  /** The SIGEV_THREAD registration (`notify` with signal THREAD, which a firing clears) and whether it is still waiting, has fired or has gone. */
  thread: { pid: number; state: "pending" | "fired" | "gone"; waiters: (() => void)[] } | null = null;
  refs = 0;
  unlinked = false;
  readonly mode: number;
  readonly maxmsg: number;
  readonly msgsize: number;
  constructor(mode: number, maxmsg: number, msgsize: number) { this.mode = mode; this.maxmsg = maxmsg; this.msgsize = msgsize; }
}

/** A descriptor open on a POSIX queue: pollable; its reads and writes are queue-take and queue-put (the personality's). */
export class MqDesc extends NotAFile implements FsDescriptorImpl {
  readonly #q: MQueue;
  readonly #gone: () => void;
  constructor(q: MQueue, gone: () => void) { super(); this.#q = q; this.#gone = gone; q.refs++; }
  /** The queue it is open on. */
  get queue(): MQueue { return this.#q; }
  read() { return err("badf" as const); }
  async poll(want: number, timeoutMs: number, caller: Caller): Promise<Result<FsPollState, FsErrno>> {
    const deadline = timeoutMs < 0 ? Infinity : performance.now() + timeoutMs;
    for (;;) {
      const q = this.#q;
      const state = { ready: (q.msgs.length > 0 ? FsReadiness.readable : 0) | (q.msgs.length < q.maxmsg ? FsReadiness.writable : 0), bytes: q.msgs[0]?.text.length ?? 0 };
      if (state.ready & want || timeoutMs === 0) return ok(state);
      const left = deadline - performance.now();
      if (left <= 0) return ok(state);
      if ((await waitOn(q.waiters, caller, deadline === Infinity ? -1 : left)) === "intr") return err("intr");
    }
  }
  async waitReadable(timeoutMs: number, caller: Caller): Promise<Result<boolean, FsErrno>> {
    const r = await this.poll(FsReadiness.readable, timeoutMs, caller);
    return r.ok ? ok((r.value.ready & FsReadiness.readable) !== 0) : r;
  }
  stat(): Result<FsStat, FsErrno> { return ok({ kind: "regular", size: 0n, mtimeNs: 0n, mode: this.#q.mode, ino: this.#q.ino, dev: SYNC_DEV, nlink: this.#q.unlinked ? 0 : 1 }); }
  drop(): void { if (--this.#q.refs === 0) this.#gone(); }
}

/** A POSIX queue's name without its leading "/": not empty, at most 255 bytes, no "/". */
const validName = (name: string) => name !== "" && !name.includes("/") && new TextEncoder().encode(name).length <= 255;

/** One process's semaphore user: its pid, and what it would undo, by set and semaphore. */
export interface User { pid: number; undo: Map<number, Map<number, number>> }

/** What the module holds of System V's and POSIX's queues and sets, which its part of a snapshot reads and puts back. */
export class IpcStore {
  readonly queues = new Table<Queue>(LIMITS.msgmni);
  readonly sets = new Table<SemSet>(LIMITS.semmni);
  /** Every process's semaphore user: SETVAL and SETALL forget what each would undo of what they set. */
  readonly users = new Set<User>();
  /** Each semaphore user's handle's object, to its user. */
  readonly userOf = new WeakMap<object, User>();
  readonly mqNamed = new Map<string, MQueue>();
  readonly mqByIno = new Map<bigint, MQueue>();
  /** A semaphore user for `pid`, with what it would undo (one made again carries what it had). */
  makeUser: (pid: number, undo?: Map<number, Map<number, number>>) => SyncSemaphoreUserImpl & { drop(): void } = () => { throw new Error("no ipc"); };
  /** A descriptor open on `q` (one made again for a suspended session's process). */
  open(q: MQueue): MqDesc { return new MqDesc(q, () => { if (q.unlinked) this.mqByIno.delete(q.ino); }); }
}

/** What a process ended does to the sets with SEM_UNDO: undone, each value kept between 0 and SEMVMX, the set's pid the process's. */
export function undoFor(sets: Table<SemSet>, user: User): void {
  for (const [id, adj] of user.undo) {
    const s = sets.byId.get(id);
    if (!s) continue;
    for (const [num, d] of adj) {
      const x = s.sems[num];
      if (!x) continue;
      x.value = Math.max(0, Math.min(LIMITS.semvmx, x.value + d));
      x.pid = user.pid;
    }
    wake(s);
  }
}

/**
 * Whether msgget or semget's mode bits ask for more than the object grants, by Linux's ipcperms(): the bits asked for,
 * in any class, folded into read, write and run, against the owner's bits (every process is the one user, the owner).
 */
const denied = (mode: number, flags: number): boolean => (((flags >> 6) | (flags >> 3) | flags) & 7 & ~(mode >> 6)) !== 0;

export function createIpc(process: () => Promise<KernelProcess | null>, store = new IpcStore()): SyncIpcImpl {
  const { queues, sets, users, mqNamed, mqByIno } = store;

  const queue = (id: number, bits: number, caller?: Caller): Result<Queue, SyncIpcError> => {
    const q = queues.byId.get(id);
    if (!q) return err("invalid");
    if (caller) q.pids.add(pidOf(caller));
    return (q.perm.mode & bits) === bits ? ok(q) : err("access");
  };
  const semSet = (id: number, bits: number, caller?: Caller | number): Result<SemSet, SyncIpcError> => {
    const s = sets.byId.get(id);
    if (!s) return err("invalid");
    if (caller !== undefined) s.pids.add(typeof caller === "number" ? caller : pidOf(caller));
    return (s.perm.mode & bits) === bits ? ok(s) : err("access");
  };
  /** The first message `mtype` asks for (msgrcv's rule), or -1. */
  const pick = (q: Queue, mtype: bigint, flags: number) => {
    if (mtype === 0n) return q.messages.length ? 0 : -1;
    if (mtype > 0n) return q.messages.findIndex((m) => (flags & MSG_EXCEPT ? m.mtype !== mtype : m.mtype === mtype));
    let best = -1;
    for (let i = 0; i < q.messages.length; i++) if (q.messages[i]!.mtype <= -mtype && (best < 0 || q.messages[i]!.mtype < q.messages[best]!.mtype)) best = i;
    return best;
  };

  /** Tries semop's operations all at once: null if done, "wait" if one would wait, or an error. */
  const attempt = (s: SemSet, ops: SyncSemaphoreOp[], pid: number, undo: Map<number, number> | null): SyncIpcError | "wait" | null => {
    const values = s.sems.map((x) => x.value);
    /** What each semaphore's undo would become: Linux's limit, -32768 to 32767 (SEMAEM), is `range` past it. */
    const adjs = new Map<number, number>();
    for (const o of ops) {
      const v = values[o.num]!;
      if (o.op > 0) { if (v + o.op > LIMITS.semvmx) return "range"; values[o.num] = v + o.op; }
      else if (o.op < 0) { if (v + o.op < 0) return o.flags & SEM_NOWAIT ? "again" : "wait"; values[o.num] = v + o.op; }
      else if (v !== 0) return o.flags & SEM_NOWAIT ? "again" : "wait";
      if (o.flags & SEM_UNDO && undo && o.op !== 0) {
        const a = (adjs.get(o.num) ?? undo.get(o.num) ?? 0) - o.op;
        if (a < -LIMITS.semvmx - 1 || a > LIMITS.semvmx) return "range";
        adjs.set(o.num, a);
      }
    }
    for (const o of ops) {
      s.sems[o.num]!.value = values[o.num]!;
      s.sems[o.num]!.pid = pid;
    }
    for (const [num, a] of adjs) undo!.set(num, a);
    s.otime = now();
    wake(s);
    return null;
  };

  const mqOf = async (d: FsDescriptor) => ownedBy(mqByIno, d);
  store.makeUser = (pid, undo = new Map()) => {
    const user: User = { pid, undo };
    users.add(user);
    const impl: SyncSemaphoreUserImpl & { drop(): void } = {
      async op(id, ops, timeoutMs, c) {
        if (ops.length === 0 || ops.length > LIMITS.semopm) return err(ops.length ? "too-big" : "invalid");
        const deadline = timeoutMs < 0 ? Infinity : performance.now() + timeoutMs;
        for (;;) {
          const s = semSet(id, ops.some((o) => o.op !== 0) ? 0o200 : 0o400, pidOf(c) || pid);
          if (!s.ok) return s;
          if (ops.some((o) => o.num >= s.value.sems.length)) return err("too-many");
          let adj = undo.get(id) ?? null;
          if (!adj && ops.some((o) => o.flags & SEM_UNDO)) undo.set(id, (adj = new Map()));
          const r = attempt(s.value, ops, pidOf(c) || pid, adj);
          if (r === null) return ok(undefined);
          if (r !== "wait") return err(r);
          if (timeoutMs === 0) return err("again");
          const left = deadline - performance.now();
          if (left <= 0) return err("timed-out");
          s.value.waiting.push(ops);
          const why = await waited(s.value.waiters, c, deadline === Infinity ? -1 : Math.ceil(left), () => s.value.removed);
          s.value.waiting.splice(s.value.waiting.indexOf(ops), 1);
          if (why) return err(why);
        }
      },
      // The process has ended (its last handle gone): what it did with SEM_UNDO is undone.
      drop() {
        if (users.delete(user)) undoFor(sets, user);
      },
    };
    store.userOf.set(impl, user);
    return impl;
  };

  return {
    // ---- System V message queues ----
    queueGet: (key, flags, caller) => queues.get(key, flags, () => ok({ messages: [], cbytes: 0, qbytes: LIMITS.msgmnb, lspid: 0, lrpid: 0, stime: 0n, rtime: 0n }), (q) => (denied(q.perm.mode, flags) ? "access" : null), pidOf(caller)),
    async queueSend(id, msg, timeoutMs, caller) {
      if (msg.mtype < 1n || msg.text.length > LIMITS.msgmax) return err("invalid");
      const deadline = timeoutMs < 0 ? Infinity : performance.now() + timeoutMs;
      for (;;) {
        const q = queue(id, 0o200, caller);
        if (!q.ok) return q;
        if (q.value.cbytes + msg.text.length <= q.value.qbytes && q.value.messages.length < q.value.qbytes) {
          q.value.messages.push({ mtype: msg.mtype, text: msg.text.slice() });
          q.value.cbytes += msg.text.length;
          q.value.lspid = pidOf(caller);
          q.value.stime = now();
          wake(q.value);
          return ok(undefined);
        }
        if (timeoutMs === 0) return err("again");
        const left = deadline - performance.now();
        if (left <= 0) return err("timed-out");
        const why = await waited(q.value.waiters, caller, deadline === Infinity ? -1 : Math.ceil(left), () => q.value.removed);
        if (why) return err(why);
      }
    },
    async queueReceive(id, size, mtype, flags, timeoutMs, caller) {
      const deadline = timeoutMs < 0 ? Infinity : performance.now() + timeoutMs;
      for (;;) {
        const q = queue(id, 0o400, caller);
        if (!q.ok) return q;
        const i = pick(q.value, mtype, flags);
        if (i >= 0) {
          const m = q.value.messages[i]!;
          if (m.text.length > size && !(flags & MSG_NOERROR)) return err("too-big");
          q.value.messages.splice(i, 1);
          q.value.cbytes -= m.text.length;
          q.value.lrpid = pidOf(caller);
          q.value.rtime = now();
          wake(q.value);
          return ok({ mtype: m.mtype, text: m.text.subarray(0, size) });
        }
        if (flags & IPC_NOWAIT) return err("no-message");
        const left = deadline - performance.now();
        if (left <= 0) return err("timed-out");
        const why = await waited(q.value.waiters, caller, deadline === Infinity ? -1 : Math.ceil(left), () => q.value.removed);
        if (why) return err(why);
      }
    },
    queueStat(id, caller) {
      const q = queue(id, 0o400, caller);
      if (!q.ok) return q;
      const v = q.value;
      return ok({ perm: { ...v.perm }, stime: v.stime, rtime: v.rtime, ctime: v.ctime, cbytes: v.cbytes, qnum: v.messages.length, qbytes: v.qbytes, lspid: v.lspid, lrpid: v.lrpid });
    },
    queueSet(id, uid, gid, mode, qbytes, caller) {
      const q = queues.byId.get(id);
      if (!q) return err("invalid");
      q.pids.add(pidOf(caller));
      if (qbytes > LIMITS.msgmnb) return err("access"); // (EPERM on Linux for an unprivileged rise)
      q.perm = { ...q.perm, uid, gid, mode: mode & 0o777 };
      q.qbytes = qbytes;
      q.ctime = now();
      wake(q);
      return ok(undefined);
    },
    queueRemove: (id) => queues.remove(id),
    queues: () => [...queues.byId.keys()],

    // ---- System V semaphore sets ----
    setGet: (key, nsems, flags, caller) => sets.get(key, flags, () => (nsems <= 0 || nsems > LIMITS.semmsl ? err("invalid") : ok({ sems: Array.from({ length: nsems }, () => ({ value: 0, pid: 0 })), otime: 0n, waiting: [] })),
      (s) => (nsems > s.sems.length ? "invalid" : denied(s.perm.mode, flags) ? "access" : null), pidOf(caller)),
    semaphoreUser: (caller) => store.makeUser(pidOf(caller)),
    setStat(id, caller) {
      const s = semSet(id, 0o400, caller);
      return s.ok ? ok({ perm: { ...s.value.perm }, otime: s.value.otime, ctime: s.value.ctime, nsems: s.value.sems.length }) : s;
    },
    setSet(id, uid, gid, mode, caller) {
      const s = sets.byId.get(id);
      if (!s) return err("invalid");
      s.pids.add(pidOf(caller));
      s.perm = { ...s.perm, uid, gid, mode: mode & 0o777 };
      s.ctime = now();
      return ok(undefined);
    },
    setRemove: (id) => {
      for (const u of users) u.undo.delete(id);
      return sets.remove(id);
    },
    setValues(id, caller) {
      const s = semSet(id, 0o400, caller);
      if (!s.ok) return s;
      return ok(s.value.sems.map((x, num) => ({
        value: x.value, pid: x.pid,
        ncount: s.value.waiting.filter((ops) => ops.some((o) => o.num === num && o.op < 0)).length,
        zcount: s.value.waiting.filter((ops) => ops.some((o) => o.num === num && o.op === 0)).length,
      })));
    },
    setValue(id, num, values, caller) {
      const s = semSet(id, 0o200, caller);
      if (!s.ok) return s;
      const nums = num < 0 ? s.value.sems.map((_, i) => i) : [num];
      if (num >= s.value.sems.length || (num < 0 && values.length < s.value.sems.length) || values.some((v) => v > LIMITS.semvmx)) return err(values.some((v) => v > LIMITS.semvmx) ? "range" : "invalid");
      nums.forEach((n, i) => { s.value.sems[n]!.value = values[num < 0 ? n : i]!; s.value.sems[n]!.pid = pidOf(caller); });
      for (const u of users) for (const n of nums) u.undo.get(id)?.delete(n);
      s.value.ctime = now();
      wake(s.value);
      return ok(undefined);
    },
    sets: () => [...sets.byId.keys()],

    // ---- POSIX message queues ----
    queueOpen(name, create, exclusive, mode, maxmsg, msgsize, read, write) {
      if (!validName(name)) return err(name.length > 255 ? "too-long" : "invalid");
      let q = mqNamed.get(name);
      if (q && create && exclusive) return err("exists");
      if (!q) {
        if (!create) return err("not-found");
        if (maxmsg === 0 && msgsize === 0) { maxmsg = MQ.defMaxmsg; msgsize = MQ.defMsgsize; }
        if (maxmsg < 1 || msgsize < 1 || maxmsg > MQ.maxmsg || msgsize > MQ.msgsize) return err("invalid");
        if (mqNamed.size >= MQ.queues) return err("no-space");
        q = new MQueue(mode & 0o777, maxmsg, msgsize);
        mqNamed.set(name, q);
        mqByIno.set(q.ino, q);
      } else if ((read && !(q.mode & 0o400)) || (write && !(q.mode & 0o200))) return err("access");
      return ok(store.open(q));
    },
    queueUnlink(name) {
      const q = validName(name) ? mqNamed.get(name) : undefined;
      if (!q) return err(validName(name) ? "not-found" : "invalid");
      mqNamed.delete(name);
      q.unlinked = true;
      if (q.refs === 0) mqByIno.delete(q.ino);
      return ok(undefined);
    },
    async queuePut(d, text, priority, timeoutMs, caller) {
      const q = await mqOf(d);
      if (!q) return err("bad");
      if (text.length > q.msgsize) return err("too-long");
      if (priority >= MQ.prio) return err("invalid");
      const deadline = timeoutMs < 0 ? Infinity : performance.now() + timeoutMs;
      while (q.msgs.length >= q.maxmsg) {
        const left = deadline - performance.now();
        if (left <= 0) return err(timeoutMs === 0 ? "again" : "timed-out");
        const how = await waitOn(q.waiters, caller, deadline === Infinity ? -1 : Math.ceil(left));
        if (how === "intr") return err("intr");
      }
      const wasEmpty = q.msgs.length === 0;
      // After every message of its priority and above, before those below.
      let at = q.msgs.findIndex((m) => m.prio < priority);
      if (at < 0) at = q.msgs.length;
      q.msgs.splice(at, 0, { text: text.slice(), prio: priority });
      for (const w of q.waiters.splice(0)) w();
      if (wasEmpty && q.takers === 0 && q.notify) {
        const n = q.notify;
        q.notify = null;
        if (n.signal === THREAD) { if (q.thread) { q.thread.state = "fired"; wake(q.thread); } }
        else if (n.signal !== NO_SIGNAL) void process().then((p) => p?.queueSignalAsync(n.pid, n.signal, n.value)).catch(() => {});
      }
      return ok(undefined);
    },
    async queueTake(d, size, timeoutMs, caller) {
      const q = await mqOf(d);
      if (!q) return err("bad");
      if (size < q.msgsize) return err("too-long");
      const deadline = timeoutMs < 0 ? Infinity : performance.now() + timeoutMs;
      while (q.msgs.length === 0) {
        const left = deadline - performance.now();
        if (left <= 0) return err(timeoutMs === 0 ? "again" : "timed-out");
        q.takers++;
        const how = await waitOn(q.waiters, caller, deadline === Infinity ? -1 : Math.ceil(left));
        q.takers--;
        if (how === "intr") return err("intr");
      }
      const m = q.msgs.shift()!;
      for (const w of q.waiters.splice(0)) w();
      return ok([m.text, m.prio]);
    },
    async queueAttributes(d) {
      const q = await mqOf(d);
      return q ? ok({ maxmsg: q.maxmsg, msgsize: q.msgsize, curmsgs: q.msgs.length }) : err("bad");
    },
    async queueNotify(d, signal, value, caller) {
      const q = await mqOf(d);
      if (!q) return err("bad");
      const pid = pidOf(caller);
      if (signal === 0) {
        if (q.notify?.pid === pid) q.notify = null;
        if (q.thread?.pid === pid && q.thread.state === "pending") { q.thread.state = "gone"; wake(q.thread); }
        return ok(undefined);
      }
      if (signal > 64 && signal !== NO_SIGNAL && signal !== THREAD) return err("invalid");
      if (q.notify) {
        // (A registration whose process has ended is gone, as Linux drops it when the owner's descriptor closes at its
        // exit; one closed by its owner is cleared by the personality's close. Looked at only on a clash. The caller's own
        // is a clash too, EBUSY as on Linux, since 0.7.0.)
        const by = q.notify.pid;
        const alive = by === pid || await process().then((p) => p!.listAsync()).then((l) => l.some((x) => x.pid === by), () => true);
        if (alive) return err("exists");
        if (q.thread?.state === "pending") { q.thread.state = "gone"; wake(q.thread); }
      }
      q.notify = { pid, signal, value };
      q.thread = signal === THREAD ? { pid, state: "pending", waiters: [] } : null;
      return ok(undefined);
    },
    async queueNotified(d, timeoutMs, caller) {
      const q = await mqOf(d);
      if (!q) return err("bad");
      const t = q.thread;
      if (!t || t.pid !== pidOf(caller)) return err("not-found");
      const deadline = timeoutMs < 0 ? Infinity : performance.now() + timeoutMs;
      while (t.state === "pending") {
        const left = deadline - performance.now();
        if (left <= 0) return err("timed-out");
        if ((await waitOn(t.waiters, caller, deadline === Infinity ? -1 : Math.ceil(left))) === "intr") return err("intr");
      }
      if (q.thread === t) q.thread = null;
      return ok(t.state === "fired");
    },
  };
}
