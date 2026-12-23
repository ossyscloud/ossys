// The Sync module's eventfd and timerfd (sync-events.ts) and its message queues and semaphore sets (sync-ipc.ts).
import { describe, expect, it } from "vitest";
import { FsReadiness, type Caller, type FsDescriptor, type FsDescriptorImpl, type KernelProcess, type SyncSemaphoreUserImpl } from "@ossys/abi";
import { createEvents, Counter, Timer } from "../src/sync-events.ts";
import { createIpc } from "../src/sync-ipc.ts";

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
