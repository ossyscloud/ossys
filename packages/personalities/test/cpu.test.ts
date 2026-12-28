// Processor time, uptime and the load average, with real programs: the kernel on this thread
// and each process in a worker thread that times itself (packages/abi/src/ring.ts).
import { existsSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import type { Client, KernelProcess } from "@ossys/abi";
import { bootStack, type Stack } from "./stack.ts";

const programs = new URL("../../../.cache/programs/", import.meta.url);
if (!existsSync(new URL("posix/cputest.wasm", programs))) {
  throw new Error("The test programs are not built. Run: pnpm image");
}

let host: Stack["host"];
let kernel: Stack["kernel"];
let run: Stack["run"];
let workers: Stack["workers"];
let procs: KernelProcess;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(async () => {
  ({ host, kernel, run, workers } = await bootStack({
    "bin/cputest": new URL("posix/cputest.wasm", programs),
    "bin/hello": new URL("hello.wasm", programs),
    "bin/threadtest": new URL("posix/threadtest.wasm", programs),
  }));
  let client!: Client;
  await kernel.install({
    manifest: { title: "Watcher", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:kernel/process@0.2"] },
    init: (ctx) => { client = ctx.client; return {}; },
  });
  procs = await client.lookupAsync<KernelProcess>("ossys:kernel/process@0.2");
});

/** The one process called `name`, once it is there. */
async function task(name: string) {
  for (let i = 0; i < 400; i++) {
    const found = (await procs.listAsync()).find((p) => p.name === name);
    if (found) return found;
    await sleep(5);
  }
  throw new Error(`${name} did not start`);
}

describe("processor time", () => {
  it("is reported consistently by clock_gettime, times, getrusage, clock and sysinfo", async () => {
    const out = await run("/bin/cputest", 28_000);
    expect(out.split("\n").filter((l) => !l.startsWith("ok ") && !l.startsWith("up "))).toEqual(["cputest: all passed", ""]);
    expect(out.split("\n").filter((l) => l.startsWith("ok ")).length).toBeGreaterThan(20);
    expect(kernel.processes()).toEqual([]);
  }, 30_000);

  it("a computing process is seen to use time at the rate of the clock, though it calls nothing", async () => {
    host.type("cputest spin 1500\r");
    // (Its time starts when its worker has loaded and takes the program on.)
    await expect.poll(async () => (await task("cputest")).userTime, { timeout: 10_000 }).toBeGreaterThan(50_000n);
    const first = await task("cputest");
    expect(first.started).toBeGreaterThan(BigInt(Date.now() - 5000));
    expect(first.started).toBeLessThanOrEqual(BigInt(Date.now()));
    const at = performance.now();
    await sleep(600);
    const second = await task("cputest");
    const wall = (performance.now() - at) * 1000;
    const used = Number(second.userTime - first.userTime);
    expect(used).toBeGreaterThan(wall * 0.8);
    expect(used).toBeLessThan(wall * 1.1);
    // The kernel did next to nothing for it.
    expect(Number(second.systemTime)).toBeLessThan(100_000);
    await host.waitFor("cputest spin 1500\n*");
  }, 30_000);

  it("a sleeping process uses almost none", async () => {
    host.type("cputest sleep 1200\r");
    const first = await task("cputest");
    await sleep(700);
    const second = await task("cputest");
    expect(Number(second.userTime - first.userTime)).toBeLessThan(50_000);
    // (Starting up took some: compiling and instantiating the program.)
    expect(Number(second.userTime)).toBeLessThan(600_000);
    await host.waitFor("cputest sleep 1200\n*");
  }, 30_000);

  it("a WASI program is timed too", async () => {
    const before = kernel.stats().userTime;
    expect(await run("hello")).toBe("Hello from OSSys!\n");
    const used = Number(kernel.stats().userTime - before);
    expect(used).toBeGreaterThan(0);
    expect(used).toBeLessThan(2_000_000);
  });
});

describe("threads", () => {
  it("passes the thread test, and leaves no worker behind", async () => {
    const out = await run("/bin/threadtest /tmp", 60_000);
    if (out.includes("FAIL")) console.log(out);
    expect(out.split("\n").filter((l) => !l.startsWith("ok ") && !l.startsWith("info "))).toEqual(["threadtest: all passed", ""]);
    expect(out.split("\n").filter((l) => l.startsWith("ok ")).length).toBeGreaterThan(28);
    expect(kernel.processes()).toEqual([]);
    // Every thread's worker has gone, those of the children killed while their threads waited too.
    await expect.poll(() => workers(), { timeout: 5000 }).toBe(0);
  }, 60_000);

  it("a process with threads is one task, with its thread count and their processor time together", async () => {
    host.type("threadtest spin 1500\r");
    await expect.poll(async () => (await task("threadtest")).threads, { timeout: 10_000 }).toBe(3);
    const first = await task("threadtest");
    const at = performance.now();
    await sleep(600);
    const second = await task("threadtest");
    const wall = (performance.now() - at) * 1000;
    // Two threads computing: about twice the wall clock's time.
    expect(Number(second.userTime - first.userTime)).toBeGreaterThan(wall * 1.1);
    expect(second.running).toBe(true);
    await host.waitFor("spun\n*");
    await expect.poll(() => workers(), { timeout: 5000 }).toBe(0);
  }, 30_000);

  it("a thread that traps says so on the standard error the program has then, not the one it started with", async () => {
    // (That one is let go, and its handle's number is a child's by then: the report once failed on it, "wrong-type: handle 3
    // is ossys:kernel/process", and what had gone wrong was never said.)
    const out = await run("/bin/threadtest trap /tmp/trapped", 20_000);
    expect(out).not.toContain("wrong-type");
    expect(await run("type /tmp/trapped")).toMatch(/threadtest: unreachable/);
    await expect.poll(() => kernel.processes().length, { timeout: 10_000 }).toBe(0);
    await expect.poll(() => workers(), { timeout: 5000 }).toBe(0);
  }, 40_000);
});

describe("the system's own figures", () => {
  it("uptime grows with the clock and the kernel's own time with the calls it serves", async () => {
    const a = kernel.stats();
    await sleep(300);
    expect(await run("cputest bench 2000", 20_000)).toMatch(/^\d+ ns a call\n$/);
    const b = kernel.stats();
    const up = Number(b.uptime - a.uptime) / 1000;
    expect(up).toBeGreaterThan(300);
    expect(up).toBeLessThan(20_000);
    expect(Number(a.bootTime)).toBeGreaterThan(Date.now() - 60_000);
    // (Boot time is the clock's time now less the uptime, as on Linux: steady unless the machine's clock is put right meanwhile.)
    expect(Math.abs(Number(b.bootTime - a.bootTime))).toBeLessThan(2000);
    expect(Number(b.kernelTime)).toBeGreaterThan(Number(a.kernelTime));
    // Busy time is part of the time that passed.
    expect(Number(b.kernelTime - a.kernelTime)).toBeLessThan(Number(b.uptime - a.uptime));
    expect(b.processes).toBe(0);
  }, 30_000);

  it("the load average rises while a process computes and falls back afterwards", async () => {
    kernel.sampleLoad();
    const idle = kernel.stats().load[0];
    host.type("cputest spin 1200\r");
    await task("cputest");
    await sleep(1000);
    kernel.sampleLoad();
    const busy = kernel.stats().load;
    // About one busy thread for a second: the one-minute average moves by about 1/60.
    expect(busy[0] - idle).toBeGreaterThan(0.008 * 65536);
    expect(busy[0]).toBeLessThan(2 * 65536);
    expect(busy[0]).toBeGreaterThan(busy[1]);
    expect(busy[1]).toBeGreaterThan(busy[2]);
    await host.waitFor("cputest spin 1200\n*");
    await sleep(1000);
    kernel.sampleLoad();
    kernel.sampleLoad();
    await sleep(500);
    kernel.sampleLoad();
    expect(kernel.stats().load[0]).toBeLessThan(busy[0] + 0.01 * 65536);
  }, 30_000);
});
