// FileSwitch's advisory locks (locks.ts): the table, its waits, and the interface on descriptors;
// and the Sync module's named semaphores (sync.ts), which wait in the same way, and its shared regions.
import { describe, expect, it } from "vitest";
import { ok, type Caller, type FsDescriptor, type FsLockOwnerImpl, type SyncSemaphoreImpl } from "@ossys/abi";
import { createLocks, LAST, LockOwner, LockTable, type Range } from "../src/locks.ts";
import { REGION_HEADER, type SyncRegionImpl, type SyncRegionPlace } from "@ossys/abi";
import { createSemaphores, MOST, Regions } from "../src/sync.ts";

/** A caller whose waits a signal (`signal()`) can interrupt. */
function caller(pid = 1) {
  const stops = new Set<() => void>();
  const c: Caller = { id: pid, kind: "process", name: "test", onInterrupt: (stop) => { stops.add(stop); return () => { stops.delete(stop); }; } };
  return { c, signal: () => { for (const s of [...stops]) s(); } };
}
const tick = () => new Promise((r) => setTimeout(r, 5));

describe("file locks", () => {
  it("keeps flock and record locks by owner: kinds, ranges split and merged, release, drop", () => {
    const t = new LockTable();
    const A = new LockOwner(true, 10), B = new LockOwner(true, 11), F = new LockOwner(false, 10), G = new LockOwner(false, 10);
    const names = new Map<LockOwner, string>([[A, "A"], [B, "B"], [F, "F"], [G, "G"]]);
    /** A result as text: null, an owner's name, or a range "owner kind start-end". */
    const say = (x: LockOwner | Range | null): string | null => (x === null ? null : x instanceof LockOwner ? names.get(x)! : `${names.get(x.owner)} ${x.kind} ${x.start}-${x.end === LAST ? "end" : x.end}`);
    const steps: [string, () => LockOwner | Range | null, string | null][] = [
      ["flock: shared beside shared", () => t.tryFlock("k", F, "shared") ?? t.tryFlock("k", G, "shared"), null],
      ["flock: exclusive kept out by another's shared", () => t.tryFlock("k", G, "exclusive"), "F"],
      ["flock: given up, the other may have it", () => t.tryFlock("k", F, "unlocked") ?? t.tryFlock("k", G, "exclusive"), null],
      ["flock: ...and keeps the first out", () => t.tryFlock("k", F, "shared"), "G"],
      ["flock and record locks are apart", () => t.tryLock("k", A, "exclusive", 0n, LAST), null],
      ["record: another process is kept out", () => t.tryLock("k", B, "shared", 5n, 5n), "A exclusive 0-end"],
      ["record: an owner changes its own range in place", () => t.tryLock("k", A, "shared", 10n, 19n) ?? t.test("k", B, "exclusive", 12n, 12n), "A shared 10-19"],
      ["record: shared beside shared", () => t.tryLock("k", B, "shared", 15n, 15n), null],
      ["record: unlock splits", () => t.tryLock("k", A, "unlocked", 0n, LAST) ?? t.tryLock("k", A, "exclusive", 100n, 199n) ?? t.tryLock("k", A, "unlocked", 140n, 149n) ?? t.test("k", B, "shared", 0n, LAST), "A exclusive 100-139"],
      ["record: the other piece", () => t.test("k", B, "shared", 140n, LAST), "A exclusive 150-199"],
      ["record: locked again, merged", () => t.tryLock("k", A, "exclusive", 140n, 149n) ?? t.test("k", B, "shared", 0n, LAST), "A exclusive 100-199"],
      ["record: neighbours of one kind merge", () => t.tryLock("k", A, "exclusive", 200n, 209n) ?? t.test("k", B, "shared", 0n, LAST), "A exclusive 100-209"],
      ["record: an owner's own locks never stand in its way", () => t.test("k", A, "shared", 0n, LAST), null],
      ["release: every record lock of one owner on one file goes", () => (t.release("k", A), t.test("k", A, "exclusive", 0n, LAST)), "B shared 15-15"],
      ["drop: an owner gone takes everything with it", () => (t.drop(B), t.drop(G), t.tryFlock("k", F, "exclusive") ?? t.test("k", A, "exclusive", 0n, LAST)), null],
    ];
    for (const [what, step, want] of steps) expect(say(step()), what).toBe(want);
    expect(t.recordFiles(A)).toBe(0);
    t.drop(F);
    expect(t.size).toBe(0);
  });

  it("waits without polling: woken by a change, ended by a signal, a timeout, or a cycle", async () => {
    const t = new LockTable();
    const A = new LockOwner(true, 10), B = new LockOwner(true, 11), F = new LockOwner(false, 10), G = new LockOwner(false, 11);
    const a = caller(10), b = caller(11);
    t.tryLock("k", A, "exclusive", 0n, 0n);
    const waiting = t.acquire("k", B, () => t.tryLock("k", B, "exclusive", 0n, 0n)?.owner ?? null, -1, b.c);
    let settled: string | null = null;
    void waiting.then((r) => { settled = r; });
    await tick();
    expect(settled).toBeNull();
    // A cycle: A waits for what B holds while B waits for A.
    t.tryLock("k", B, "exclusive", 1n, 1n);
    expect(await t.acquire("k", A, () => t.tryLock("k", A, "exclusive", 1n, 1n)?.owner ?? null, -1, a.c)).toBe("deadlock");
    // Giving up the lock wakes the waiter, which then has it.
    t.tryLock("k", A, "unlocked", 0n, 0n);
    expect(await waiting).toBe("ok");
    expect(t.test("k", A, "shared", 0n, 0n)?.owner).toBe(B);
    // A signal ends a wait; so does the time given; and no waiter is left behind.
    const interrupted = t.acquire("k", A, () => t.tryLock("k", A, "shared", 0n, 0n)?.owner ?? null, -1, a.c);
    await tick();
    a.signal();
    expect(await interrupted).toBe("intr");
    expect(await t.acquire("k", A, () => t.tryLock("k", A, "shared", 0n, 0n)?.owner ?? null, 20, a.c)).toBe("again");
    expect(await t.acquire("k", A, () => t.tryLock("k", A, "shared", 0n, 0n)?.owner ?? null, 0, a.c)).toBe("again");
    // An owner dropped (its process killed) wakes the waiters too. Open-file owners never deadlock.
    t.tryFlock("f", F, "exclusive");
    const flocked = t.acquire("f", G, () => t.tryFlock("f", G, "exclusive"), -1, b.c);
    t.drop(F);
    expect(await flocked).toBe("ok");
    t.drop(B);
    t.drop(G);
    expect(t.size).toBe(0);
  });

  it("knows a file by its device and inode, and reports ranges and holders as fcntl does", async () => {
    const locks = createLocks();
    const file = (dev: bigint, ino: bigint) => ({ statAsync: async () => ok({ kind: "regular", size: 0n, mtimeNs: 0n, mode: 0o644, ino, dev, nlink: 1 }) }) as unknown as FsDescriptor;
    const a = caller(10), b = caller(11);
    const pa = (await locks.newOwner(true, a.c)) as FsLockOwnerImpl, pb = (await locks.newOwner(true, b.c)) as FsLockOwnerImpl;
    const ofd = (await locks.newOwner(false, a.c)) as FsLockOwnerImpl;
    expect(await pa.lock(file(16n, 5n), "exclusive", 10n, 0n, 0, a.c)).toEqual(ok(1));
    // (Another open of the same file is the same file; another inode is another.)
    expect(await pb.test(file(16n, 5n), "shared", 0n, 0n, b.c)).toEqual(ok({ type: "exclusive", start: 10n, len: 0n, pid: 10 }));
    expect(await pb.lock(file(16n, 6n), "exclusive", 0n, 0n, 0, b.c)).toEqual(ok(1));
    expect(await pb.lock(file(16n, 5n), "shared", 0n, 11n, 0, b.c)).toEqual({ ok: false, error: "again" });
    expect(await ofd.lock(file(16n, 6n), "shared", 0n, 1n, 0, a.c)).toEqual({ ok: false, error: "again" });
    expect(await pa.test(file(16n, 6n), "shared", 0n, 1n, a.c)).toEqual(ok({ type: "exclusive", start: 0n, len: 0n, pid: 11 }));
    expect(await pa.release(file(16n, 5n), a.c)).toEqual(ok(0));
    expect(await pb.lock(file(16n, 5n), "shared", 0n, 11n, 0, b.c)).toEqual(ok(2));
    // A pipe has no inode: nothing is kept for it.
    expect(await pa.flock(file(0n, 0n), "exclusive", 0, a.c)).toEqual({ ok: false, error: "invalid" });
    expect(await pa.lock(file(16n, 5n), "shared", LAST, 2n, 0, a.c)).toEqual({ ok: false, error: "invalid" });
    pb.drop?.();
    expect(await pa.test(file(16n, 5n), "exclusive", 0n, 0n, a.c)).toEqual(ok(undefined));
  });
});

describe("named semaphores", () => {
  it("open by name, hand a post to the longest waiter, time out, give way to a signal, and outlive unlink", async () => {
    const sems = createSemaphores();
    const a = caller(1), b = caller(2), c = caller(3);
    expect(sems.open("s", false, false, 0o600, 0, a.c)).toEqual({ ok: false, error: "not-found" });
    expect(sems.open("a/b", true, false, 0o600, 0, a.c)).toEqual({ ok: false, error: "invalid" });
    expect(sems.open("s", true, false, 0o600, MOST + 1, a.c)).toEqual({ ok: false, error: "invalid" });
    const one = await sems.open("s", true, true, 0o600, 1, a.c);
    if (!one.ok) throw new Error(one.error);
    expect(sems.open("s", true, true, 0o600, 0, a.c)).toEqual({ ok: false, error: "exists" });
    const two = await sems.open("s", false, false, 0, 0, b.c);
    if (!two.ok) throw new Error(two.error);
    const [s1, s2] = [one.value as SyncSemaphoreImpl, two.value as SyncSemaphoreImpl];
    expect(await s1.id(a.c)).toBe(await s2.id(b.c));
    expect(await s1.wait(0, a.c)).toEqual(ok(undefined));
    expect(await s2.wait(0, b.c)).toEqual({ ok: false, error: "again" });
    // Two waiters: posts go to them in order, and a third coming later does not take one first.
    const order: string[] = [];
    void Promise.resolve(s1.wait(-1, a.c)).then(() => order.push("a"));
    await tick();
    void Promise.resolve(s2.wait(-1, b.c)).then(() => order.push("b"));
    await tick();
    await s1.post(a.c); await s2.post(b.c);
    expect(await s2.wait(0, c.c)).toEqual({ ok: false, error: "again" });
    await tick();
    expect(order).toEqual(["a", "b"]);
    // A time that runs out, and a signal.
    const t0 = performance.now();
    expect(await s1.wait(30, a.c)).toEqual({ ok: false, error: "again" });
    expect(performance.now() - t0).toBeGreaterThanOrEqual(25);
    const waiting = s1.wait(-1, a.c);
    a.signal();
    expect(await waiting).toEqual({ ok: false, error: "intr" });
    await s1.post(a.c);
    expect(await s2.value(b.c)).toBe(1);
    // Unlinked: the name is free, the semaphore still works for those who have it.
    expect(sems.unlink("s", a.c)).toEqual(ok(undefined));
    expect(sems.unlink("s", a.c)).toEqual({ ok: false, error: "not-found" });
    expect(await s2.wait(0, b.c)).toEqual(ok(undefined));
    const fresh = await sems.open("s", true, false, 0o600, 0, a.c);
    expect(fresh.ok && (await (fresh.value as SyncSemaphoreImpl).id(a.c)) !== (await s1.id(a.c))).toBe(true);
  });
});

describe("shared regions", () => {
  it("hand out zeroed regions of the shared buffer, open by token, free with the last handle, join free space and grow", () => {
    const buffer = new SharedArrayBuffer(64 * 1024, { maxByteLength: 1 << 20 });
    const regions = new Regions(buffer);
    const bytes = new Uint8Array(buffer), words = new Int32Array(buffer);
    const make = (size: number) => { const r = regions.create(size); if (!r.ok) throw new Error(r.error); return r.value as SyncRegionImpl & { drop(): void }; };
    const a = make(10), b = make(100);
    const pa = a.place(caller().c) as SyncRegionPlace, pb = b.place(caller().c) as SyncRegionPlace;
    expect([pa.offset, pa.size, pb.offset, pb.size]).toEqual([REGION_HEADER, 10, REGION_HEADER + 16 + REGION_HEADER, 100]);
    expect(words[(pa.offset - REGION_HEADER) / 4]).toBe(pa.id);
    bytes.fill(9, pa.offset, pa.offset + 10);
    // Another handle by the token: the region lives until both are dropped.
    const token = a.token(caller().c) as string;
    const again = regions.open(token);
    if (!again.ok) throw new Error(again.error);
    a.drop();
    expect((again.value.place(caller().c) as SyncRegionPlace).id).toBe(pa.id);
    (again.value as SyncRegionImpl & { drop(): void }).drop();
    expect(regions.open(token)).toEqual({ ok: false, error: "not-found" });
    expect(words[(pa.offset - REGION_HEADER) / 4]).toBe(0);
    // Its block is used again, zeroed; one too large for the gap goes after the last.
    const c = make(16), pc = c.place(caller().c) as SyncRegionPlace;
    expect(pc.offset).toBe(pa.offset);
    expect(bytes.subarray(pc.offset, pc.offset + 16).every((x) => x === 0)).toBe(true);
    // Freed neighbours join; the buffer grows (seen through the same views) when nothing fits.
    b.drop(); c.drop();
    expect(regions.inUse).toBe(0);
    const big = make(200_000), pbig = big.place(caller().c) as SyncRegionPlace;
    expect(pbig.offset).toBe(REGION_HEADER);
    expect(buffer.byteLength).toBeGreaterThanOrEqual(200_000 + REGION_HEADER);
    expect(bytes.length).toBe(buffer.byteLength);
    expect(regions.create(1 << 20)).toEqual({ ok: false, error: "no-space" });
    expect(regions.create(-1)).toEqual({ ok: false, error: "invalid" });
    expect(new Regions(undefined).create(8)).toEqual({ ok: false, error: "unsupported" });
  });

  it("keep regions, names, keys and System V's segments within the caller's scope, and free them at the last detach or with the scope", () => {
    const regions = new Regions(new SharedArrayBuffer(64 * 1024, { maxByteLength: 1 << 20 }));
    const tree = { name: "linux-x86_64" }, other = { name: "linux-x86_64" };
    const inTree = { ...caller(5).c, confined: tree } as Caller, inOther = { ...caller(6).c, confined: other } as Caller, native = caller(7).c;
    const value = <T,>(r: { ok: boolean; value?: unknown; error?: string }) => { if (!r.ok) throw new Error(r.error); return r.value as T; };
    // A token opens a region only within its own scope.
    const mine = value<SyncRegionImpl & { drop(): void }>(regions.create(64, inTree));
    const token = mine.token(inTree) as string;
    expect(regions.open(token, inTree).ok).toBe(true);
    expect(regions.open(token, inOther)).toEqual({ ok: false, error: "not-found" });
    expect(regions.open(token, native)).toEqual({ ok: false, error: "not-found" });
    expect(regions.scopeOf(inTree).name).not.toBe(regions.scopeOf(inOther).name);
    // Keyed regions: the same within a scope, another in another; one kept stays without a handle until unkeep.
    const k1 = value<SyncRegionImpl>(regions.keyed("f:1:2", 100, false, inTree)), k2 = value<SyncRegionImpl>(regions.keyed("f:1:2", 50, false, inTree));
    expect((k2.place(inTree) as SyncRegionPlace).id).toBe((k1.place(inTree) as SyncRegionPlace).id);
    expect((value<SyncRegionImpl>(regions.keyed("f:1:2", 100, false, inOther)).place(inOther) as SyncRegionPlace).id).not.toBe((k1.place(inTree) as SyncRegionPlace).id);
    const kept = value<SyncRegionImpl & { drop(): void }>(regions.keyed("shm", 16, true, inTree)), id = (kept.place(inTree) as SyncRegionPlace).id;
    kept.drop();
    expect((value<SyncRegionImpl>(regions.keyed("shm", 16, false, inTree)).place(inTree) as SyncRegionPlace).id).toBe(id);
    // System V: by key within the scope; another scope's id is EINVAL.
    const seg = value<number>(regions.shmGet(0x5ee, 10000, 0o1600, inTree));
    expect(regions.shmGet(0x5ee, 0, 0, inTree)).toEqual({ ok: true, value: seg });
    expect(regions.shmGet(0x5ee, 0, 0o3600, inTree)).toEqual({ ok: false, error: "exists" });
    expect(regions.shmGet(0x5ee, 0, 0, inOther)).toEqual({ ok: false, error: "not-found" });
    expect(regions.shmAttach(seg, true, inOther)).toEqual({ ok: false, error: "invalid" });
    expect(regions.shmAttach(seg, true, native)).toEqual({ ok: false, error: "invalid" });
    expect(regions.shmList(inOther)).toEqual([]);
    expect(regions.shmList(inTree)).toEqual([seg]);
    const at = value<SyncRegionImpl & { drop(): void }>(regions.shmAttach(seg, true, inTree));
    expect((at.place(inTree) as SyncRegionPlace).size).toBe(12288);
    expect(value<{ size: number; attached: number }>(regions.shmStat(seg, inTree))).toMatchObject({ size: 10000, attached: 1, cpid: 5, removed: false });
    regions.shmSet(seg, 0o400, inTree);
    expect(regions.shmAttach(seg, true, inTree)).toEqual({ ok: false, error: "access" });
    // Removed while attached: the key is free at once, the segment goes with its last attachment, and its memory with it.
    const before = regions.inUse;
    expect(regions.shmRemove(seg, inTree).ok).toBe(true);
    expect(regions.shmGet(0x5ee, 0, 0, inTree)).toEqual({ ok: false, error: "not-found" });
    expect(regions.inUse).toBe(before);
    at.drop();
    expect(regions.shmList(inTree)).toEqual([]);
    expect(regions.inUse).toBe(before - (REGION_HEADER + 12288));
  });

  it("let the X server alone attach a client's segment by the client's pid, with its scope's lock (shm-attach-peer, MIT-SHM)", () => {
    const regions = new Regions(new SharedArrayBuffer(64 * 1024, { maxByteLength: 1 << 20 }));
    const value = <T,>(r: { ok: boolean; value?: unknown; error?: string }) => { if (!r.ok) throw new Error(r.error); return r.value as T; };
    const tree = { name: "linux-x86_64" };
    const client = { ...caller(5).c, confined: tree } as Caller, open = caller(6).c, never = 9;
    const x = { ...caller(20).c, program: "/usr/bin/Xossys" } as Caller, notX = { ...caller(21).c, program: "/usr/bin/Xother" } as Caller;
    const seg = value<number>(regions.shmGet(0, 8192, 0o600, client)), mine = value<number>(regions.shmGet(0, 4096, 0o400, open));
    // Blink's lock of the client's tree, as Blink keys it.
    const lockId = (value<SyncRegionImpl>(regions.keyed(".blink-lock", 64, true, client)).place(client) as SyncRegionPlace).id;
    // Only the X server's program (as the kernel loaded it), unconfined.
    expect(regions.shmAttachPeer(5, seg, true, notX)).toEqual({ ok: false, error: "access" });
    expect(regions.shmAttachPeer(5, seg, true, { ...x, confined: tree } as Caller)).toEqual({ ok: false, error: "access" });
    // A pid never seen, or an id of another scope than the pid's, is not there.
    expect(regions.shmAttachPeer(never, seg, true, x)).toEqual({ ok: false, error: "invalid" });
    expect(regions.shmAttachPeer(5, mine, false, x)).toEqual({ ok: false, error: "invalid" });
    expect(regions.shmAttachPeer(6, seg, false, x)).toEqual({ ok: false, error: "invalid" });
    // The segment and the lock of the client's own scope; counted as an attachment, by the server.
    const [at, lock] = value<[SyncRegionImpl & { drop(): void }, SyncRegionImpl & { drop(): void }]>(regions.shmAttachPeer(5, seg, true, x));
    expect((at.place(x) as SyncRegionPlace).size).toBe(8192);
    expect((lock.place(x) as SyncRegionPlace).id).toBe(lockId);
    expect(value<{ attached: number; lpid: number }>(regions.shmStat(seg, client))).toMatchObject({ attached: 1, lpid: 20 });
    // The unconfined scope's, by its maker; its mode is the owner's: read-only refuses writing.
    expect(regions.shmAttachPeer(6, mine, true, x)).toEqual({ ok: false, error: "access" });
    expect(regions.shmAttachPeer(6, mine, false, x).ok).toBe(true);
    // Removed while the server holds it: it lives until the server's handle goes, as on Linux.
    regions.shmRemove(seg, client);
    expect(regions.shmList(client)).toEqual([seg]);
    at.drop(); lock.drop();
    expect(regions.shmList(client)).toEqual([]);
  });
});
