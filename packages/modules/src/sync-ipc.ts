// Sync's message queues and semaphore sets (ossys:sync/ipc): System V's (msgget, semget) and POSIX's message queues
// (mq_open), kept here as the Linux kernel keeps them, since processes share no memory. A System V queue or set is
// known by a number and lives until it is removed (IPC_RMID); a POSIX queue is a descriptor of ossys:fs/types that
// its name opens until it is unlinked, and lives while a descriptor is open on it. Every process is the one user's,
// so permissions are the owner's bits. Waits are held calls, ended by the caller's signals.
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
const now = () => BigInt(Math.floor(Date.now() / 1000));
const pidOf = (c: Caller) => (c.kind === "process" ? c.id : 0);

/** What a wait ended with, as an ipc-error, or null for "look again". */
async function waited(list: (() => void)[], caller: Caller, timeoutMs: number, removed: () => boolean): Promise<SyncIpcError | null> {
  const how = await waitOn(list, caller, timeoutMs);
  if (removed()) return "removed";
  return how === "intr" ? "intr" : how === "timeout" ? "timed-out" : null;
}

interface Owned { key: number; perm: SyncIpcPerm; ctime: bigint; removed: boolean; waiters: (() => void)[] }
const wake = (o: { waiters: (() => void)[] }) => { for (const w of o.waiters.splice(0)) w(); };

interface Queue extends Owned { messages: SyncMessage[]; cbytes: number; qbytes: number; lspid: number; lrpid: number; stime: bigint; rtime: bigint }
interface SetSem { value: number; pid: number }
interface SemSet extends Owned { sems: SetSem[]; otime: bigint; waiting: SyncSemaphoreOp[][] }

/** System V's tables: ids from a counter, as Linux gives (the slot and a sequence number make the id), keys to ids. */
class Table<T extends Owned> {
  readonly byId = new Map<number, T>();
  readonly #byKey = new Map<number, number>();
  #seq = 0;
  readonly #most: number;
  constructor(most: number) { this.#most = most; }

  get(key: number, flags: number, make: () => Result<Omit<T, keyof Owned>, SyncIpcError>, check: (o: T) => SyncIpcError | null): Result<number, SyncIpcError> {
    if (key !== 0) {
      const id = this.#byKey.get(key);
      if (id !== undefined) {
        if (flags & IPC_CREAT && flags & IPC_EXCL) return err("exists");
        const o = this.byId.get(id)!;
        return check(o) ? err(check(o)!) : ok(id);
      }
      if (!(flags & IPC_CREAT)) return err("not-found");
    }
    if (this.byId.size >= this.#most) return err("no-space");
    const made = make();
    if (!made.ok) return made;
    let id: number;
    do { id = this.#seq++ & 0x7fffffff; } while (this.byId.has(id));
    const o = { ...made.value, key, ctime: now(), removed: false, waiters: [], perm: { key, uid: 1000, gid: 1000, cuid: 1000, cgid: 1000, mode: flags & 0o777, seq: id >>> 15 } } as unknown as T;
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
class MQueue {
  readonly ino = nextInode();
  readonly msgs: { text: Uint8Array; prio: number }[] = [];
  readonly waiters: (() => void)[] = [];
  /** Those waiting in queue-take: a notification is sent only when nobody does. */
  takers = 0;
  notify: { pid: number; signal: number; value: number } | null = null;
  refs = 0;
  unlinked = false;
  readonly mode: number;
  readonly maxmsg: number;
  readonly msgsize: number;
  constructor(mode: number, maxmsg: number, msgsize: number) { this.mode = mode; this.maxmsg = maxmsg; this.msgsize = msgsize; }
}

/** A descriptor open on a POSIX queue: pollable; its reads and writes are queue-take and queue-put (the personality's). */
class MqDesc extends NotAFile implements FsDescriptorImpl {
  readonly #q: MQueue;
  readonly #gone: () => void;
  constructor(q: MQueue, gone: () => void) { super(); this.#q = q; this.#gone = gone; q.refs++; }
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

export function createIpc(process: () => Promise<KernelProcess | null>): SyncIpcImpl {
  const queues = new Table<Queue>(LIMITS.msgmni);
  const sets = new Table<SemSet>(LIMITS.semmni);
  /** Every process's semaphore user: SETVAL and SETALL forget what each would undo of what they set. */
  const users = new Set<Map<number, Map<number, number>>>();
  const mqNamed = new Map<string, MQueue>();
  const mqByIno = new Map<bigint, MQueue>();

  const queue = (id: number, bits: number): Result<Queue, SyncIpcError> => {
    const q = queues.byId.get(id);
    if (!q) return err(id < 0 ? "invalid" : "invalid");
    return (q.perm.mode & bits) === bits ? ok(q) : err("access");
  };
  const semSet = (id: number, bits: number): Result<SemSet, SyncIpcError> => {
    const s = sets.byId.get(id);
    if (!s) return err("invalid");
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
    for (const o of ops) {
      const v = values[o.num]!;
      if (o.op > 0) { if (v + o.op > LIMITS.semvmx) return "range"; values[o.num] = v + o.op; }
      else if (o.op < 0) { if (v + o.op < 0) return o.flags & SEM_NOWAIT ? "again" : "wait"; values[o.num] = v + o.op; }
      else if (v !== 0) return o.flags & SEM_NOWAIT ? "again" : "wait";
    }
    for (const o of ops) {
      s.sems[o.num]!.value = values[o.num]!;
      s.sems[o.num]!.pid = pid;
      if (o.flags & SEM_UNDO && undo && o.op !== 0) undo.set(o.num, (undo.get(o.num) ?? 0) - o.op);
    }
    s.otime = now();
    wake(s);
    return null;
  };

  const mqOf = async (d: FsDescriptor) => ownedBy(mqByIno, d);

  return {
    // ---- System V message queues ----
    queueGet: (key, flags) => queues.get(key, flags, () => ok({ messages: [], cbytes: 0, qbytes: LIMITS.msgmnb, lspid: 0, lrpid: 0, stime: 0n, rtime: 0n }), (q) => ((q.perm.mode & flags & 0o777) !== (flags & 0o777) ? "access" : null)),
    async queueSend(id, msg, timeoutMs, caller) {
      if (msg.mtype < 1n || msg.text.length > LIMITS.msgmax) return err("invalid");
      const deadline = timeoutMs < 0 ? Infinity : performance.now() + timeoutMs;
      for (;;) {
        const q = queue(id, 0o200);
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
        const q = queue(id, 0o400);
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
    queueStat(id) {
      const q = queue(id, 0o400);
      if (!q.ok) return q;
      const v = q.value;
      return ok({ perm: { ...v.perm }, stime: v.stime, rtime: v.rtime, ctime: v.ctime, cbytes: v.cbytes, qnum: v.messages.length, qbytes: v.qbytes, lspid: v.lspid, lrpid: v.lrpid });
    },
    queueSet(id, uid, gid, mode, qbytes) {
      const q = queues.byId.get(id);
      if (!q) return err("invalid");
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
    setGet: (key, nsems, flags) => sets.get(key, flags, () => (nsems <= 0 || nsems > LIMITS.semmsl ? err("invalid") : ok({ sems: Array.from({ length: nsems }, () => ({ value: 0, pid: 0 })), otime: 0n, waiting: [] })),
      (s) => (nsems > s.sems.length ? "invalid" : (s.perm.mode & flags & 0o777) !== (flags & 0o777) ? "access" : null)),
    semaphoreUser(caller): SyncSemaphoreUserImpl {
      const pid = pidOf(caller);
      /** What this process would undo: by set, by semaphore. */
      const undo = new Map<number, Map<number, number>>();
      users.add(undo);
      return {
        async op(id, ops, timeoutMs, c) {
          if (ops.length === 0 || ops.length > LIMITS.semopm) return err(ops.length ? "too-big" : "invalid");
          const deadline = timeoutMs < 0 ? Infinity : performance.now() + timeoutMs;
          for (;;) {
            const s = semSet(id, ops.some((o) => o.op !== 0) ? 0o200 : 0o400);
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
        // The process has ended (its last handle gone): what it did with SEM_UNDO is undone, each value kept between 0 and SEMVMX.
        drop() {
          users.delete(undo);
          for (const [id, adj] of undo) {
            const s = sets.byId.get(id);
            if (!s) continue;
            for (const [num, d] of adj) {
              const x = s.sems[num];
              if (!x) continue;
              x.value = Math.max(0, Math.min(LIMITS.semvmx, x.value + d));
              x.pid = pid;
            }
            wake(s);
          }
        },
      };
    },
    setStat(id) {
      const s = semSet(id, 0o400);
      return s.ok ? ok({ perm: { ...s.value.perm }, otime: s.value.otime, ctime: s.value.ctime, nsems: s.value.sems.length }) : s;
    },
    setSet(id, uid, gid, mode) {
      const s = sets.byId.get(id);
      if (!s) return err("invalid");
      s.perm = { ...s.perm, uid, gid, mode: mode & 0o777 };
      s.ctime = now();
      return ok(undefined);
    },
    setRemove: (id) => {
      for (const u of users) u.delete(id);
      return sets.remove(id);
    },
    setValues(id) {
      const s = semSet(id, 0o400);
      if (!s.ok) return s;
      return ok(s.value.sems.map((x, num) => ({
        value: x.value, pid: x.pid,
        ncount: s.value.waiting.filter((ops) => ops.some((o) => o.num === num && o.op < 0)).length,
        zcount: s.value.waiting.filter((ops) => ops.some((o) => o.num === num && o.op === 0)).length,
      })));
    },
    setValue(id, num, values, caller) {
      const s = semSet(id, 0o200);
      if (!s.ok) return s;
      const nums = num < 0 ? s.value.sems.map((_, i) => i) : [num];
      if (num >= s.value.sems.length || (num < 0 && values.length < s.value.sems.length) || values.some((v) => v > LIMITS.semvmx)) return err(values.some((v) => v > LIMITS.semvmx) ? "range" : "invalid");
      nums.forEach((n, i) => { s.value.sems[n]!.value = values[num < 0 ? n : i]!; s.value.sems[n]!.pid = pidOf(caller); });
      for (const u of users) for (const n of nums) u.get(id)?.delete(n);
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
      const opened = q;
      return ok(new MqDesc(opened, () => { if (opened.unlinked) mqByIno.delete(opened.ino); }));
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
        if (n.signal !== NO_SIGNAL) void process().then((p) => p?.queueSignalAsync(n.pid, n.signal, n.value)).catch(() => {});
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
      if (signal === 0) { if (q.notify?.pid === pid) q.notify = null; return ok(undefined); }
      if (q.notify && q.notify.pid !== pid) return err("exists");
      if (signal > 64 && signal !== NO_SIGNAL) return err("invalid");
      q.notify = { pid, signal, value };
      return ok(undefined);
    },
  };
}
