// The Sync module's part of a suspended session (ADR 0105): what its processes held or used, put back exactly at a
// resume. Each object a process holds is described and made again as itself: an eventfd with its count, a timerfd with
// its clock, what it had left and its count (sync-events.ts, Timer.remake), a descriptor on a POSIX queue, a named
// semaphore, a process's semaphore user with what it would undo. What lives apart from any handle is kept module-wide
// (`save`) and put back before any object is made (`before`, which the Checkpoint module calls once the pipes are made):
// the System V queues and sets a frozen process used, under their own ids and keys, with every message, value and time;
// the POSIX queues and named semaphores a frozen process holds, with their messages, counts and names; and what each
// process that is not coming back (one ended meanwhile, one a freeze left out) would undo, which is undone then, as
// Linux undoes at a process's exit. An id, key or name taken in the new system refuses the whole part: the trees that
// hold any of these objects, or have a process that used a System V object, are started again, never half restored.
// Waiters need nothing: a freeze cuts every wait short, and the program makes its call again after the thaw.
import type { SyncIpcPerm } from "@ossys/abi";
import type { ModulePart } from "./checkpoint-api.ts";
import { Semaphore, type SemStore } from "./sync.ts";
import { Counter, Timer, type CounterSaved, type Events, type TimerSaved } from "./sync-events.ts";
import { MqDesc, MQueue, undoFor, type IpcStore, type Queue, type SemSet } from "./sync-ipc.ts";

type Undo = [set: number, [num: number, adj: number][]][];
/** An object a process held, as the snapshot describes it. */
type Described = CounterSaved | TimerSaved | { what: "mq"; q: string } | { what: "sem"; s: string } | { what: "user"; pid: number; undo: Undo };

interface SavedQueue { id: number; key: number; perm: SyncIpcPerm; ctime: string; stime: string; rtime: string; lspid: number; lrpid: number; qbytes: number; messages: [mtype: string, text: Uint8Array][]; pids: number[] }
interface SavedSet { id: number; key: number; perm: SyncIpcPerm; ctime: string; otime: string; sems: [value: number, pid: number][]; pids: number[] }
interface SavedMq { ino: string; name: string | null; unlinked: boolean; mode: number; maxmsg: number; msgsize: number; msgs: [text: Uint8Array, prio: number][]; notify: { pid: number; signal: number; value: number } | null }
interface SavedSem { id: string; name: string | null; count: number; mode: number }
/**
 * What the part keeps. `token`: this snapshot's, so that a second thaw of it (another tag's trees) puts nothing back
 * twice. `frozen`: the processes frozen. `sysv`: those of them that used a System V object kept. `outsiders`: what each
 * process not frozen would undo in the sets kept. `held`: what each frozen process would undo, undone at `restore` for
 * one of the thaw that did not come back and whose semaphore user was never made again (whose drop would have).
 */
interface Data { token: string; frozen: number[]; queues: SavedQueue[]; sets: SavedSet[]; sysv: number[]; outsiders: [pid: number, Undo][]; mq: SavedMq[]; sems: SavedSem[]; held?: [pid: number, Undo][] }

/** What a thaw of one snapshot made: its queues and semaphores by what the snapshot called them, or why it could not. */
interface Applied { refused?: { why: string; pids: number[] }; mq: Map<string, MQueue>; sems: Map<string, Semaphore>; thawing: ReadonlySet<number>; users: Set<number> }

const undoOf = (u: Map<number, Map<number, number>>, keep?: (set: number) => boolean): Undo =>
  [...u].filter(([id, adj]) => adj.size && (!keep || keep(id))).map(([id, adj]) => [id, [...adj]]);
const undoFrom = (u: Undo, sets: IpcStore["sets"]) => new Map(u.filter(([id]) => sets.byId.has(id)).map(([id, adj]) => [id, new Map(adj)]));

export function syncPart(s: { sems: SemStore; events: Events; ipc: IpcStore }): ModulePart {
  const { sems, events, ipc } = s;
  /** The queues and named semaphores described since the last save: a snapshot keeps those. */
  const mqs = new Set<MQueue>(), named = new Set<Semaphore>();
  const applied = new Map<string, Applied>();
  /** The thaw under way, whose objects `remake` makes. */
  let current: Applied | undefined;

  const kind = (rep: object): "counter" | "timer" | "mq" | "sem" | "user" | null =>
    rep instanceof Counter ? "counter" : rep instanceof Timer ? "timer" : rep instanceof MqDesc ? "mq" : sems.semOf.has(rep) ? "sem" : ipc.userOf.has(rep) ? "user" : null;

  return {
    descriptors: true,
    keeps: (rep) => (kind(rep) ? "" : "it holds a region of shared memory, which a suspended session does not keep"),
    describe(rep): Described | undefined {
      switch (kind(rep)) {
        case "counter": return (rep as Counter).saved();
        case "timer": return (rep as Timer).saved();
        case "mq": { const q = (rep as MqDesc).queue; mqs.add(q); return { what: "mq", q: String(q.ino) }; }
        case "sem": { const x = sems.semOf.get(rep)!; named.add(x); return { what: "sem", s: String(x.id) }; }
        case "user": { const u = ipc.userOf.get(rep)!; return { what: "user", pid: u.pid, undo: undoOf(u.undo) }; }
        default: return undefined;
      }
    },

    save(pids): Data | null {
      const used = (o: { pids: Set<number> }) => [...o.pids].some((p) => pids.has(p));
      const queues = [...ipc.queues.byId].filter(([, q]) => used(q)) as [number, Queue][];
      const sets = [...ipc.sets.byId].filter(([, x]) => used(x)) as [number, SemSet][];
      const kept = new Set(sets.map(([id]) => id));
      const sysv = new Set([...queues, ...sets].flatMap(([, o]) => [...o.pids].filter((p) => pids.has(p))));
      const outsiders = [...ipc.users].filter((u) => !pids.has(u.pid)).map((u): [number, Undo] => [u.pid, undoOf(u.undo, (id) => kept.has(id))]).filter(([, u]) => u.length);
      const held = [...ipc.users].filter((u) => pids.has(u.pid)).map((u): [number, Undo] => [u.pid, undoOf(u.undo, (id) => kept.has(id))]).filter(([, u]) => u.length);
      const nameOf = <T>(table: Map<string, T>, x: T) => [...table].find(([, y]) => y === x)?.[0] ?? null;
      const mq = [...mqs].map((q): SavedMq => ({
        ino: String(q.ino), name: q.unlinked ? null : nameOf(ipc.mqNamed, q), unlinked: q.unlinked, mode: q.mode, maxmsg: q.maxmsg, msgsize: q.msgsize,
        msgs: q.msgs.map((m): [Uint8Array, number] => [m.text.slice(), m.prio]), notify: q.notify ? { ...q.notify } : null,
      }));
      const semaphores = [...named].map((x): SavedSem => ({ id: String(x.id), name: nameOf(sems.named, x), count: x.count, mode: x.mode }));
      mqs.clear();
      named.clear();
      if (!queues.length && !sets.length && !mq.length && !semaphores.length) return null;
      return {
        token: Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join(""), frozen: [...pids],
        queues: queues.map(([id, q]) => ({
          id, key: q.key, perm: { ...q.perm }, ctime: String(q.ctime), stime: String(q.stime), rtime: String(q.rtime), lspid: q.lspid, lrpid: q.lrpid, qbytes: q.qbytes,
          messages: q.messages.map((m): [string, Uint8Array] => [String(m.mtype), m.text.slice()]), pids: [...q.pids].filter((p) => pids.has(p)),
        })),
        sets: sets.map(([id, x]) => ({ id, key: x.key, perm: { ...x.perm }, ctime: String(x.ctime), otime: String(x.otime), sems: x.sems.map((m): [number, number] => [m.value, m.pid]), pids: [...x.pids].filter((p) => pids.has(p)) })),
        sysv: [...sysv], outsiders, mq, sems: semaphores, ...(held.length ? { held } : {}),
      };
    },

    before(data, pids) {
      const d = data as Data;
      const was = applied.get(d.token);
      if (was) { current = was; was.thawing = pids; return was.refused; }
      const rec: Applied = { mq: new Map(), sems: new Map(), thawing: pids, users: new Set() };
      applied.set(d.token, rec);
      current = rec;
      const clash = d.queues.map((q) => (ipc.queues.byId.has(q.id) ? `System V message queue ${q.id} is in use` : ipc.queues.keyed(q.key) ? `a System V message queue has the key ${q.key} already` : ""))
        .concat(d.sets.map((x) => (ipc.sets.byId.has(x.id) ? `System V semaphore set ${x.id} is in use` : ipc.sets.keyed(x.key) ? `a System V semaphore set has the key ${x.key} already` : "")))
        .concat(d.mq.map((m) => (m.name !== null && ipc.mqNamed.has(m.name) ? `there is a POSIX message queue /${m.name} already` : "")))
        .concat(d.sems.map((x) => (x.name !== null && sems.named.has(x.name) ? `there is a named semaphore /${x.name} already` : "")))
        .find(Boolean);
      if (clash) return (rec.refused = { why: clash, pids: d.sysv });
      for (const q of d.queues) {
        const messages = q.messages.map(([mtype, text]) => ({ mtype: BigInt(mtype), text }));
        ipc.queues.put(q.id, {
          key: q.key, perm: q.perm, ctime: BigInt(q.ctime), removed: false, waiters: [], pids: new Set(q.pids), messages, cbytes: messages.reduce((n, m) => n + m.text.length, 0),
          qbytes: q.qbytes, lspid: q.lspid, lrpid: q.lrpid, stime: BigInt(q.stime), rtime: BigInt(q.rtime),
        });
      }
      for (const x of d.sets) ipc.sets.put(x.id, { key: x.key, perm: x.perm, ctime: BigInt(x.ctime), removed: false, waiters: [], pids: new Set(x.pids), sems: x.sems.map(([value, pid]) => ({ value, pid })), otime: BigInt(x.otime), waiting: [] });
      // (Those not coming back have ended, as far as the sets know: what they would undo is undone.)
      for (const [pid, u] of d.outsiders) undoFor(ipc.sets, { pid, undo: undoFrom(u, ipc.sets) });
      const frozen = new Set(d.frozen);
      for (const m of d.mq) {
        const q = new MQueue(m.mode, m.maxmsg, m.msgsize);
        for (const [text, prio] of m.msgs) q.msgs.push({ text, prio });
        // (A SIGEV_THREAD registration, signal 254, is not kept: its waiting thread's call does not come back; a wait with none is told so.)
        q.notify = m.notify && m.notify.signal !== 254 && frozen.has(m.notify.pid) ? m.notify : null;
        q.unlinked = m.unlinked;
        if (m.name !== null) ipc.mqNamed.set(m.name, q);
        ipc.mqByIno.set(q.ino, q);
        rec.mq.set(m.ino, q);
      }
      for (const x of d.sems) {
        const sem = new Semaphore(x.count, x.mode, BigInt(x.id));
        if (x.name !== null) sems.named.set(x.name, sem);
        rec.sems.set(x.id, sem);
      }
    },

    remake(data) {
      const d = data as Described;
      switch (d.what) {
        case "counter": { const c = new Counter(BigInt(d.count), d.semaphore, events.counters); c.nonblocking = d.nonblocking === true; return c; }
        case "timer": return Timer.remake(d, events.timers, events.clock);
        case "mq": {
          const q = current?.mq.get(d.q);
          if (!q) throw new Error("its POSIX message queue was not kept");
          return ipc.open(q);
        }
        case "sem": {
          const x = current?.sems.get(d.s);
          if (!x) throw new Error("its named semaphore was not kept");
          return sems.handle(x) as object;
        }
        case "user": current?.users.add(d.pid); return ipc.makeUser(d.pid, undoFrom(d.undo, ipc.sets));
      }
    },

    restore(data, _hooks, back) {
      const d = data as Data;
      const rec = applied.get(d.token);
      if (!rec) return;
      // (A process of this thaw that did not come back, whose semaphore user was never made: what it would undo is
      // undone, as at its exit; one whose user was made has it undone as that user goes.)
      if (!rec.refused) for (const [pid, u] of d.held ?? []) if (rec.thawing.has(pid) && !back.has(pid) && !rec.users.has(pid)) { rec.users.add(pid); undoFor(ipc.sets, { pid, undo: undoFrom(u, ipc.sets) }); }
      for (const q of rec.mq.values()) {
        // (A notification for a process of this thaw that did not come back goes; one of a later thaw's waits for it.)
        if (q.notify && rec.thawing.has(q.notify.pid) && !back.has(q.notify.pid)) q.notify = null;
        // (An unlinked queue nobody came back to hold goes.)
        if (q.unlinked && q.refs === 0) ipc.mqByIno.delete(q.ino);
      }
    },
  };
}
