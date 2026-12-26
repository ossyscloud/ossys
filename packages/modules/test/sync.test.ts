// The Sync module's eventfd and timerfd (sync-events.ts), its message queues and semaphore sets (sync-ipc.ts), and its
// part of a suspended session (sync-checkpoint.ts).
import { describe, expect, it } from "vitest";
import { FsReadiness, type Caller, type FsDescriptor, type FsDescriptorImpl, type KernelProcess, type SyncSemaphoreUserImpl } from "@ossys/abi";
import { createSemaphores, SemStore } from "../src/sync.ts";
import { syncPart } from "../src/sync-checkpoint.ts";
import { createEvents, Counter, Events, Timer } from "../src/sync-events.ts";
import { createIpc, IpcStore } from "../src/sync-ipc.ts";

/** A caller whose waits a signal (`signal()`) can interrupt. */
function caller(pid = 1) {
  const stops = new Set<() => void>();
  const c: Caller = { id: pid, kind: "process", name: "test", onInterrupt: (stop) => { stops.add(stop); return () => { stops.delete(stop); }; } };
  return { c, signal: () => { for (const s of [...stops]) s(); } };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const u64 = (n: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, n, true); return b; };
const num = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, 8).getBigUint64(0, true);
/** One of the module's descriptors as a borrowed one comes to it: only its stat is asked. */
const borrowed = (d: unknown) => ({ statAsync: async () => (d as FsDescriptorImpl).stat!(caller().c) }) as unknown as FsDescriptor;

describe("eventfd and timerfd", () => {
  it("counts: a read takes the count (or 1), waits at 0, and a signal ends the wait", async () => {
    const { c, signal } = caller();
    const e = new Counter(3n, false);
    expect(num((await e.read(8, c) as { value: Uint8Array }).value)).toBe(3n);
    expect(await e.read(4, c)).toEqual({ ok: false, error: "inval" });
    const waiting = e.read(8, c);
    await sleep(5);
    expect((await e.write(u64(5n), c)).ok).toBe(true);
    expect(num((await waiting as { value: Uint8Array }).value)).toBe(5n);
    const s = new Counter(2n, true);
    expect(num((await s.read(8, c) as { value: Uint8Array }).value)).toBe(1n);
    expect((await s.poll(FsReadiness.readable, 0, c) as { value: { ready: number } }).value.ready & FsReadiness.readable).toBeTruthy();
    const stuck = new Counter(0n, false).read(8, c);
    signal();
    expect(await stuck).toEqual({ ok: false, error: "intr" });
    expect(await e.write(u64(0xffff_ffff_ffff_ffffn), c)).toEqual({ ok: false, error: "inval" });
  });

  it("times: expiries counted (with those missed), set and read through the interface, disarmed", async () => {
    const { c } = caller();
    const events = createEvents();
    const t = events.timer(c) as Timer;
    expect((await events.setTimer(borrowed(t), { valueNs: 5_000_000n, intervalNs: 5_000_000n }, c)).ok).toBe(true);
    const left = await events.getTimer(borrowed(t), c);
    expect(left.ok && left.value.intervalNs).toBe(5_000_000n);
    await sleep(40);
    const n = num((await t.read(8, c) as { value: Uint8Array }).value);
    expect(n).toBeGreaterThanOrEqual(3n);
    const was = await events.setTimer(borrowed(t), { valueNs: 0n, intervalNs: 0n }, c);
    expect(was.ok && was.value.intervalNs).toBe(5_000_000n);
    expect(t.ready()).toBe(0);
    expect(await events.setTimer(borrowed(new Counter(0n, false)), { valueNs: 1n, intervalNs: 0n }, c)).toEqual({ ok: false, error: "inval" });
    t.drop();
  });
});

describe("System V queues and semaphores, POSIX queues", () => {
  const noProcess = async () => null;

  it("message queues: by key, by type, IPC_NOWAIT, a wait woken by a send, and removal", async () => {
    const { c } = caller();
    const ipc = createIpc(noProcess);
    const q = ipc.queueGet(42, 0o1600, c) as { ok: true; value: number };
    expect(ipc.queueGet(42, 0o3600, c)).toEqual({ ok: false, error: "exists" });
    expect(ipc.queueGet(42, 0, c)).toEqual(q);
    expect(ipc.queueGet(43, 0, c)).toEqual({ ok: false, error: "not-found" });
    const text = (s: string) => new TextEncoder().encode(s);
    for (const [t, s] of [[2n, "two"], [1n, "one"], [3n, "three"]] as const) expect((await ipc.queueSend(q.value, { mtype: t, text: text(s) }, -1, c)).ok).toBe(true);
    const got = async (mtype: bigint, flags = 0) => { const r = await ipc.queueReceive(q.value, 64, mtype, flags, -1, c); return r.ok ? new TextDecoder().decode(r.value.text) : r.error; };
    expect(await got(-2n)).toBe("one");
    expect(await got(3n)).toBe("three");
    expect(await ipc.queueReceive(q.value, 1, 0n, 0, -1, c)).toEqual({ ok: false, error: "too-big" });
    expect(await got(0n)).toBe("two");
    expect(await got(0n, 0o4000)).toBe("no-message");
    const st = ipc.queueStat(q.value, c) as { ok: true; value: { qnum: number; lrpid: number } };
    expect(st.value).toMatchObject({ qnum: 0, lrpid: 1 });
    const waiting = got(0n);
    await sleep(5);
    await ipc.queueSend(q.value, { mtype: 9n, text: text("late") }, -1, c);
    expect(await waiting).toBe("late");
    const gone = got(0n);
    await sleep(5);
    expect((await ipc.queueRemove(q.value, c)).ok).toBe(true);
    expect(await gone).toBe("removed");
  });

  it("semaphores: all operations or none, a wait, a timeout, and SEM_UNDO undone when the user goes", async () => {
    const a = caller(10), b = caller(11);
    const ipc = createIpc(noProcess);
    const id = (ipc.setGet(0, 2, 0o1600, a.c) as { value: number }).value;
    const ua = ipc.semaphoreUser(a.c) as SyncSemaphoreUserImpl, ub = ipc.semaphoreUser(b.c) as SyncSemaphoreUserImpl;
    expect(await ua.op(id, [{ num: 0, op: 1, flags: 0x1000 }, { num: 1, op: -1, flags: 0x800 }], -1, a.c)).toEqual({ ok: false, error: "again" });
    expect((ipc.setValues(id, a.c) as { value: { value: number }[] }).value.map((s) => s.value)).toEqual([0, 0]);
    expect(await ub.op(id, [{ num: 0, op: -1, flags: 0 }], 10, b.c)).toEqual({ ok: false, error: "timed-out" });
    const waiting = ub.op(id, [{ num: 0, op: -1, flags: 0 }], -1, b.c);
    await sleep(5);
    expect((ipc.setValues(id, a.c) as { value: { ncount: number }[] }).value[0]!.ncount).toBe(1);
    expect((await ua.op(id, [{ num: 0, op: 2, flags: 0x1000 }], -1, a.c)).ok).toBe(true);
    expect((await waiting).ok).toBe(true);
    // a's +2 is undone when its user goes: 1 - 2 is held at 0.
    await ua.drop!();
    expect((ipc.setValues(id, a.c) as { value: { value: number; pid: number }[] }).value[0]).toMatchObject({ value: 0, pid: 10 });
    expect(await ub.op(id, [{ num: 5, op: 1, flags: 0 }], -1, b.c)).toEqual({ ok: false, error: "too-many" });
    expect((await ipc.setValue(id, -1, [7, 8], b.c)).ok).toBe(true);
    expect((ipc.setValues(id, b.c) as { value: { value: number }[] }).value.map((s) => s.value)).toEqual([7, 8]);
    expect((await ipc.setRemove(id, a.c)).ok).toBe(true);
    expect(await ub.op(id, [{ num: 0, op: 1, flags: 0 }], -1, b.c)).toEqual({ ok: false, error: "invalid" });
  });

  it("POSIX queues: by name, by priority, limits, a notification, unlink", async () => {
    const { c } = caller(7);
    const sent: [number, number, number][] = [];
    const process = { queueSignalAsync: async (pid: number, sig: number, value: number) => { sent.push([pid, sig, value]); return { ok: true, value: undefined }; } } as unknown as KernelProcess;
    const ipc = createIpc(async () => process);
    const d = await ipc.queueOpen("q", true, true, 0o600, 2, 16, true, true, c) as { ok: true; value: FsDescriptorImpl };
    expect(await ipc.queueOpen("q", true, true, 0o600, 2, 16, true, true, c)).toEqual({ ok: false, error: "exists" });
    expect(await ipc.queueOpen("a/b", true, false, 0o600, 0, 0, true, true, c)).toEqual({ ok: false, error: "invalid" });
    const q = borrowed(d.value);
    expect((await ipc.queueNotify(q, 10, 99, c)).ok).toBe(true);
    const text = (s: string) => new TextEncoder().encode(s);
    expect((await ipc.queuePut(q, text("low"), 1, -1, c)).ok).toBe(true);
    await sleep(1);
    expect(sent).toEqual([[7, 10, 99]]);
    expect((await ipc.queuePut(q, text("high"), 5, -1, c)).ok).toBe(true);
    expect(await ipc.queuePut(q, text("full"), 1, 0, c)).toEqual({ ok: false, error: "again" });
    expect(await ipc.queuePut(q, text("x".repeat(17)), 1, 0, c)).toEqual({ ok: false, error: "too-long" });
    expect(await ipc.queueAttributes(q, c)).toEqual({ ok: true, value: { maxmsg: 2, msgsize: 16, curmsgs: 2 } });
    const take = async () => { const r = await ipc.queueTake(q, 16, 0, c); return r.ok ? `${new TextDecoder().decode(r.value[0])}:${r.value[1]}` : r.error; };
    expect(await take()).toBe("high:5");
    expect(await take()).toBe("low:1");
    expect(await take()).toBe("again");
    expect(await ipc.queueTake(q, 16, 10, c)).toEqual({ ok: false, error: "timed-out" });
    expect((await ipc.queueUnlink("q", c)).ok).toBe(true);
    expect(await ipc.queueOpen("q", false, false, 0, 0, 0, true, false, c)).toEqual({ ok: false, error: "not-found" });
    // (Still usable through the descriptor open on it.)
    expect((await ipc.queuePut(q, text("after"), 0, 0, c)).ok).toBe(true);
    d.value.drop!();
  });
});

describe("what the review of 23 Dec 2026 found", () => {
  it("a non-blocking counter or timer says `again` rather than wait: a write past the most, a read with nothing there", async () => {
    const { c } = caller();
    const events = createEvents();
    const e = events.counter(0xffff_ffff_ffff_fffen, false, c) as Counter;
    expect((await events.setNonblocking(borrowed(e), true, c)).ok).toBe(true);
    expect(await e.write(u64(1n), c)).toEqual({ ok: false, error: "again" });
    expect(num((await e.read(8, c) as { value: Uint8Array }).value)).toBe(0xffff_ffff_ffff_fffen);
    expect(await e.read(8, c)).toEqual({ ok: false, error: "again" });
    const t = events.timerOn("monotonic", c) as Timer;
    await events.setNonblocking(borrowed(t), true, c);
    expect(await t.read(8, c)).toEqual({ ok: false, error: "again" });
    expect(await events.setNonblocking({ statAsync: async () => ({ ok: false, error: "badf" }) } as unknown as FsDescriptor, true, c)).toEqual({ ok: false, error: "inval" });
    e.drop(); t.drop();
  });

  it("a timer 40 days ahead never asks JavaScript for a delay past 2^31 - 1 ms", () => {
    const delays: number[] = [];
    const was = globalThis.setTimeout;
    globalThis.setTimeout = ((_f: () => void, ms?: number) => { delays.push(ms ?? 0); return 0; }) as unknown as typeof setTimeout;
    let t: Timer | undefined;
    try {
      t = createEvents().timerOn("monotonic", caller().c) as Timer;
      t.set({ valueNs: 40n * 86_400_000_000_000n, intervalNs: 0n });
    } finally { globalThis.setTimeout = was; }
    t!.drop();
    expect(delays.length).toBe(1);
    expect(delays[0]).toBe(0x7fffffff);
  });

  it("msgget and semget by the owner with more mode bits than the object has are granted (ipcperms); only the owner's bits refuse", () => {
    const { c } = caller();
    const ipc = createIpc(async () => null);
    const q = ipc.queueGet(77, 0o1600, c) as { ok: true; value: number };
    expect(ipc.queueGet(77, 0o666, c)).toEqual(q);
    const s = ipc.setGet(78, 1, 0o1600, c) as { ok: true; value: number };
    expect(ipc.setGet(78, 1, 0o666, c)).toEqual(s);
    // (A queue of mode 0400: a write asked for, in any class, is refused.)
    ipc.queueGet(79, 0o1400, c);
    expect(ipc.queueGet(79, 0o002, c)).toEqual({ ok: false, error: "access" });
  });

  it("mq_notify's registration goes with its owner: cleared by its close, and one whose process has ended is taken over", async () => {
    const p7 = caller(7), p8 = caller(8);
    let living = [7, 8];
    const process = { queueSignalAsync: async () => ({ ok: true, value: undefined }), listAsync: async () => living.map((pid) => ({ pid })) } as unknown as KernelProcess;
    const ipc = createIpc(async () => process);
    const d = (await ipc.queueOpen("n", true, true, 0o600, 2, 16, true, true, p7.c) as { ok: true; value: FsDescriptorImpl }).value;
    const q = borrowed(d);
    expect((await ipc.queueNotify(q, 10, 0, p7.c)).ok).toBe(true);
    expect(await ipc.queueNotify(q, 10, 0, p8.c)).toEqual({ ok: false, error: "exists" });
    // (The personality's close of the owner's descriptor: signal 0.)
    await ipc.queueNotify(q, 0, 0, p7.c);
    expect((await ipc.queueNotify(q, 10, 0, p8.c)).ok).toBe(true);
    living = [7];
    expect((await ipc.queueNotify(q, 12, 0, p7.c)).ok).toBe(true);
    d.drop!();
  });

  it("mq_notify's SIGEV_THREAD (signal 254): a second registration is busy, a wait ends when a message comes to the empty queue, once; a taker wins; NULL ends the wait", async () => {
    const p7 = caller(7);
    const sent: number[][] = [];
    const process = { queueSignalAsync: async (...a: number[]) => { sent.push(a); return { ok: true, value: undefined }; }, listAsync: async () => [{ pid: 7 }] } as unknown as KernelProcess;
    const ipc = createIpc(async () => process);
    const text = (s: string) => new TextEncoder().encode(s);
    const d = (await ipc.queueOpen("t", true, true, 0o600, 4, 16, true, true, p7.c) as { ok: true; value: FsDescriptorImpl }).value;
    const q = borrowed(d);
    expect(await ipc.queueNotified(q, 0, p7.c)).toEqual({ ok: false, error: "not-found" });
    expect((await ipc.queueNotify(q, 254, 0, p7.c)).ok).toBe(true);
    // (Busy for the owner too, as on Linux.)
    expect(await ipc.queueNotify(q, 254, 0, p7.c)).toEqual({ ok: false, error: "exists" });
    expect(await ipc.queueNotify(q, 10, 0, p7.c)).toEqual({ ok: false, error: "exists" });
    expect(await ipc.queueNotified(q, 20, p7.c)).toEqual({ ok: false, error: "timed-out" });
    const waiting = ipc.queueNotified(q, -1, p7.c);
    await ipc.queuePut(q, text("a"), 0, -1, p7.c);
    expect(await waiting).toEqual({ ok: true, value: true });
    expect(sent).toEqual([]);
    // fired once: the registration is gone, a wait has nothing, and another can be made
    expect(await ipc.queueNotified(q, 0, p7.c)).toEqual({ ok: false, error: "not-found" });
    expect((await ipc.queueNotify(q, 254, 0, p7.c)).ok).toBe(true);
    await ipc.queuePut(q, text("b"), 0, -1, p7.c); // (not empty: no notification)
    expect(await ipc.queueNotified(q, 20, p7.c)).toEqual({ ok: false, error: "timed-out" });
    // a thread waiting in queue-take takes the message and no notification is made
    await ipc.queueTake(q, 16, 0, p7.c); await ipc.queueTake(q, 16, 0, p7.c);
    const taker = ipc.queueTake(q, 16, -1, p7.c);
    await sleep(1);
    await ipc.queuePut(q, text("c"), 0, -1, p7.c);
    expect((await taker).ok).toBe(true);
    expect(await ipc.queueNotified(q, 20, p7.c)).toEqual({ ok: false, error: "timed-out" });
    // unregistering ends a wait with false
    const gone = ipc.queueNotified(q, -1, p7.c);
    await ipc.queueNotify(q, 0, 0, p7.c);
    expect(await gone).toEqual({ ok: true, value: false });
    d.drop!();
  });
});

describe("kept in a suspended session (sync-checkpoint.ts): described, saved, and made again in another system", () => {
  /** One system's Sync, with a clock of the test's (`now` as performance.now(), `wall` the time of day). */
  function system(now = 1000, wall = 1_800_000_000_000) {
    const clock = { now, wall };
    const sent: [number, number, number][] = [];
    const process = { queueSignalAsync: async (pid: number, sig: number, value: number) => { sent.push([pid, sig, value]); return { ok: true, value: undefined }; } } as unknown as KernelProcess;
    const stores = { sems: new SemStore(), events: new Events({ now: () => clock.now, wall: () => clock.wall }), ipc: new IpcStore() };
    const ipc = createIpc(async () => process, stores.ipc);
    return { clock, sent, ipc, events: createEvents(stores.events), semaphores: createSemaphores(stores.sems), part: syncPart(stores), stores };
  }
  const text = (s: string) => new TextEncoder().encode(s);
  const left = (t: Timer) => Number(t.setting().valueNs) / 1e6;

  it("a monotonic timer keeps the time it had left; realtime and boottime ones their deadlines; one overdue by 3.5 intervals has expired 4 times more", async () => {
    const { c } = caller();
    const a = system();
    const mono = a.events.timerOn("monotonic", c) as Timer, real = a.events.timerOn("realtime", c) as Timer, boot = a.events.timerOn("boottime", c) as Timer;
    mono.set({ valueNs: 10_000_000_000n, intervalNs: 1_000_000_000n });
    real.set({ valueNs: 1_000_000_000n, intervalNs: 1_000_000_000n });
    boot.set({ valueNs: 5_000_000_000n, intervalNs: 1_000_000_000n });
    real.expired = 2n;
    a.clock.now += 3000;
    const saved = [mono, real, boot].map((t) => a.part.describe!(t));
    for (const t of [mono, real, boot]) t.drop();
    // Five hours later, in a system booted a second ago: the monotonic clock went on from the snapshot; the boot-time
    // clock counted the five hours, as the time of day did.
    const b = system(50, a.clock.wall + 5 * 3600_000);
    const [m, r, o] = saved.map((d) => b.part.remake!(d) as Timer);
    expect(left(m!)).toBeCloseTo(7000, 0);
    expect(m!.setting().intervalNs).toBe(1_000_000_000n);
    expect(o!.clock).toBe("boottime");
    // (2 s were left: then every second of the five hours less those 2 s counted, the next a whole second away.)
    expect(o!.expired).toBe(1n + BigInt(Math.floor((5 * 3600_000 - 2000) / 1000)));
    expect(left(o!)).toBeCloseTo(1000, 0);
    expect(r!.clock).toBe("realtime");
    // (Due 2 s before the freeze and not yet seen to, then five hours: each second counted.)
    expect(r!.expired).toBe(2n + 1n + BigInt(Math.floor((5 * 3600_000 + 2000) / 1000)));
    // Overdue by exactly 3.5 intervals: 4 expiries, the next half an interval away.
    const c2 = system(0, 1_000_000);
    const t = c2.events.timerOn("realtime", c) as Timer;
    t.set({ valueNs: 1_000_000_000n, intervalNs: 1_000_000_000n });
    const d = c2.part.describe!(t);
    t.drop();
    const c3 = system(0, 1_000_000 + 1000 + 3500);
    const again = c3.part.remake!(d) as Timer;
    expect(again.expired).toBe(4n);
    expect(left(again)).toBeCloseTo(500, 0);
    expect(again.ready() & FsReadiness.readable).toBeTruthy();
    // A counter keeps its count and its kind.
    const n = c3.part.remake!(c2.part.describe!(new Counter(9n, true))) as Counter;
    expect([n.count, n.semaphore]).toEqual([9n, true]);
    for (const x of [m, r, o, again]) x!.drop();
  });

  it("System V queues and sets come back under their own ids and keys, with their messages, values, modes and times", async () => {
    const { c } = caller(5);
    const a = system();
    const q = (a.ipc.queueGet(42, 0o1640, c) as { value: number }).value;
    await a.ipc.queueSend(q, { mtype: 2n, text: text("two") }, -1, c);
    await a.ipc.queueSend(q, { mtype: 1n, text: text("one") }, -1, c);
    a.ipc.queueSet(q, 1000, 1000, 0o600, 8192, c);
    const s = (a.ipc.setGet(43, 3, 0o1600, c) as { value: number }).value;
    await a.ipc.setValue(s, -1, [4, 5, 6], c);
    // (A queue no frozen process used is not kept.)
    const other = (a.ipc.queueGet(44, 0o1600, caller(77).c) as { value: number }).value;
    const before = [a.ipc.queueStat(q, c), a.ipc.setStat(s, c), a.ipc.setValues(s, c)];
    const data = a.part.save(new Set([5]));
    const b = system();
    expect(b.part.before!(data, new Set([5]))).toBeUndefined();
    expect([b.ipc.queueStat(q, c), b.ipc.setStat(s, c), b.ipc.setValues(s, c)]).toEqual(before);
    expect(b.ipc.queueGet(42, 0, c)).toEqual({ ok: true, value: q });
    expect(b.ipc.setGet(43, 0, 0, c)).toEqual({ ok: true, value: s });
    expect(b.ipc.queueStat(other, c)).toEqual({ ok: false, error: "invalid" });
    const got = await b.ipc.queueReceive(q, 64, 0n, 0, -1, c);
    expect(got.ok && new TextDecoder().decode(got.value.text)).toBe("two");
    // A second thaw of the same snapshot (another tag's trees) puts nothing back twice.
    expect(b.part.before!(data, new Set([5]))).toBeUndefined();
    expect((b.ipc.queueStat(q, c) as { value: { qnum: number } }).value.qnum).toBe(1);
  });

  it("an id or key taken in the new system refuses the whole part, naming the processes that used System V", async () => {
    const { c } = caller(5);
    const a = system();
    a.ipc.queueGet(42, 0o1600, c);
    const data = a.part.save(new Set([5, 6]));
    const b = system();
    b.ipc.queueGet(42, 0o1600, caller(9).c);
    const no = b.part.before!(data, new Set([5, 6]));
    expect(no).toMatchObject({ pids: [5] });
    expect((no as { why: string }).why).toMatch(/key 42/);
    // (Again the same answer for a second thaw of it.)
    expect(b.part.before!(data, new Set([5, 6]))).toEqual(no);
  });

  it("SEM_UNDO: a frozen process's user comes back with what it would undo, undone when it goes unheld; an outsider's is undone at once", async () => {
    const p5 = caller(5), p8 = caller(8);
    const a = system();
    const s = (a.ipc.setGet(0, 2, 0o1600, p5.c) as { value: number }).value;
    const u5 = a.ipc.semaphoreUser(p5.c) as SyncSemaphoreUserImpl, u8 = a.ipc.semaphoreUser(p8.c) as SyncSemaphoreUserImpl;
    expect((await u5.op(s, [{ num: 0, op: 3, flags: 0x1000 }], -1, p5.c)).ok).toBe(true);
    expect((await u8.op(s, [{ num: 1, op: 2, flags: 0x1000 }], -1, p8.c)).ok).toBe(true);
    const described = a.part.describe!(u5);
    const data = a.part.save(new Set([5]));
    const b = system();
    expect(b.part.before!(data, new Set([5]))).toBeUndefined();
    const values = () => (b.ipc.setValues(s, p5.c) as { value: { value: number; pid: number }[] }).value.map((x) => [x.value, x.pid]);
    // Pid 8 was not frozen: it has ended, as far as the set knows, and its +2 is undone.
    expect(values()).toEqual([[3, 5], [0, 8]]);
    const user = b.part.remake!(described) as SyncSemaphoreUserImpl & { drop(): void };
    expect((await user.op(s, [{ num: 0, op: 1, flags: 0x1000 }], -1, p5.c)).ok).toBe(true);
    // Its tree did not come back, so nobody holds it: what it would undo (its +3 and the +1 since) is undone.
    user.drop();
    expect(values()).toEqual([[0, 5], [0, 8]]);
  });

  it("SEM_UNDO of a frozen process whose tree does not come back, its user never made again, is undone at restore", async () => {
    const p5 = caller(5);
    const a = system();
    const s = (a.ipc.setGet(0, 1, 0o1600, p5.c) as { value: number }).value;
    const u5 = a.ipc.semaphoreUser(p5.c) as SyncSemaphoreUserImpl;
    expect((await u5.op(s, [{ num: 0, op: 4, flags: 0x1000 }], -1, p5.c)).ok).toBe(true);
    const data = a.part.save(new Set([5]));
    const b = system();
    expect(b.part.before!(data, new Set([5]))).toBeUndefined();
    const values = () => (b.ipc.setValues(s, p5.c) as { value: { value: number }[] }).value.map((x) => x.value);
    expect(values()).toEqual([4]);
    // (Its tree failed before its objects were made: nobody came back, and restore is still called.)
    b.part.restore(data, {} as never, new Set());
    expect(values()).toEqual([0]);
  });

  it("POSIX queues keep their order, limits, name and notification (dropped for a process that did not come back); named semaphores their id, name and count", async () => {
    const { c } = caller(7);
    const a = system();
    const d = (await a.ipc.queueOpen("q", true, true, 0o600, 4, 16, true, true, c) as { ok: true; value: FsDescriptorImpl }).value;
    const q = borrowed(d);
    for (const [s, prio] of [["a", 1], ["b", 5], ["c", 1]] as const) await a.ipc.queuePut(q, text(s), prio, -1, c);
    await a.ipc.queueNotify(q, 10, 99, c);
    const sem = (a.semaphores.open("s", true, false, 0o600, 2, c) as { ok: true; value: object }).value;
    const described = [a.part.describe!(d), a.part.describe!(sem)];
    const data = a.part.save(new Set([7]));
    const b = system();
    expect(b.part.before!(data, new Set([7]))).toBeUndefined();
    const d2 = b.part.remake!(described[0]) as FsDescriptorImpl, q2 = borrowed(d2);
    expect(await b.ipc.queueAttributes(q2, c)).toEqual({ ok: true, value: { maxmsg: 4, msgsize: 16, curmsgs: 3 } });
    const take = async () => { const r = await b.ipc.queueTake(q2, 16, 0, c); return r.ok ? `${new TextDecoder().decode(r.value[0])}:${r.value[1]}` : r.error; };
    expect([await take(), await take(), await take()]).toEqual(["b:5", "a:1", "c:1"]);
    expect(b.ipc.queueOpen("q", true, true, 0o600, 0, 0, true, true, c)).toEqual({ ok: false, error: "exists" });
    b.part.restore(data, undefined as never, new Set([7]));
    await b.ipc.queuePut(q2, text("d"), 0, -1, c);
    await sleep(1);
    expect(b.sent).toEqual([[7, 10, 99]]);
    const s2 = b.part.remake!(described[1]) as { id(): bigint; value(): number };
    expect([s2.id(), s2.value()]).toEqual([(sem as { id(): bigint }).id(), 2]);
    expect((b.semaphores.open("s", false, false, 0, 0, c) as { ok: true; value: { id(): bigint } }).value.id()).toBe(s2.id());
    // Thawed again elsewhere, its process not coming back: the notification goes.
    const e = system();
    e.part.before!(data, new Set([7]));
    const d3 = e.part.remake!(described[0]) as FsDescriptorImpl;
    e.part.restore(data, undefined as never, new Set());
    for (let i = 0; i < 3; i++) await e.ipc.queueTake(borrowed(d3), 16, 0, c);
    await e.ipc.queuePut(borrowed(d3), text("x"), 0, -1, c);
    await sleep(1);
    expect(e.sent).toEqual([]);
  });

  it("a region of shared memory is said to be what cannot be kept; nothing used means nothing saved", () => {
    const a = system();
    expect(a.part.keeps!({})).toMatch(/shared memory/);
    expect(a.part.describe!({})).toBeUndefined();
    expect(a.part.keeps!(new Counter(0n, false))).toBe("");
    expect(a.part.save(new Set([1]))).toBeNull();
  });
});
