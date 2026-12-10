// System logging through the whole stack in Node: the Log service (/bin/logd) started
// on demand by the first datagram to /dev/log, syslog() from a C program (/bin/logger) reaching
// /bin/logread, a service's output sent on to the log by the Services module, and /bin/dmesg
// printing the kernel's ring from /proc/kmsg.
import { existsSync, readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { FsOpenFlags } from "@ossys/abi";
import { bootStack, type Stack } from "./stack.ts";

const programs = new URL("../../../.cache/programs/", import.meta.url);
if (!existsSync(new URL("system/logd.wasm", programs))) throw new Error("The programs are not built. Run: pnpm image");

describe("the system log", () => {
  let s: Stack;
  const write = async (path: string, text: string) => {
    const f = await s.root.openAtAsync(path, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(new TextEncoder().encode(text));
    await f.value.dropAsync();
  };

  beforeAll(async () => {
    const files = Object.fromEntries(["logd", "logger", "logread", "dmesg"].map((n) => [`bin/${n}`, new URL(`system/${n}.wasm`, programs)]));
    s = await bootStack({ ...files, "bin/svdaemon": new URL("posix/svdaemon.wasm", programs) }, {}, { mounts: "/=memfs /dev=devfs /proc=procfs" });
    const loaded = await s.kernel.load("services");
    if (!loaded.ok) throw new Error(loaded.error);
    // The image's own manifest.
    await write("tmp/log.json", readFileSync(new URL("../../image/root/sys/services/log.json", import.meta.url), "utf8"));
    await write("tmp/svtest.json", JSON.stringify({ name: "svtest", version: "1.0.0", program: "/bin/svdaemon", provides: ["unix:@svtest"], start: "demand" }));
    expect(await s.run("svload /tmp/log.json")).toBe("");
  }, 30_000);

  it("takes syslog() from a program, and a service's output, and gives them to logread", async () => {
    // The first datagram starts the service; it waited in the receiver's queue meanwhile.
    expect(await s.run("/bin/logger -t tester -p daemon.warning hello there", 20_000)).toBe("");
    await expect.poll(() => s.run("/bin/logread"), { timeout: 15_000 }).toMatch(/^[A-Z][a-z]{2} [ \d]\d \d\d:\d\d:\d\d ossys daemon\.warning tester: hello there$/m);
    expect(await s.run("services Log")).toMatch(/^Log +0\.1\.0 +running +\d+/m);
    // With the pid, and filtered by program and by level.
    expect(await s.run("/bin/logger -i -t second quiet")).toBe("");
    await expect.poll(() => s.run("/bin/logread -e second")).toMatch(/^\S+ +\d+ \S+ ossys user\.notice second\[\d+\]: quiet\n$/);
    expect(await s.run("/bin/logread -p warning")).not.toContain("quiet");

    // A service's standard output goes to the log under its name and pid (and is still kept for *services).
    expect(await s.run("svload /tmp/svtest.json")).toBe("");
    const pid = /^svdaemon (\d+) 1: hi\n$/.exec(await s.run("/bin/svdaemon ask @svtest hi", 20_000))?.[1];
    expect(pid).toBeDefined();
    await expect.poll(() => s.run("/bin/logread -e svtest"), { timeout: 10_000 }).toContain(`daemon.info svtest[${pid}]: svdaemon ${pid}: listening\n`);
    expect(await s.run("services svtest")).toContain(`| svdaemon ${pid}: listening\n`);
  }, 90_000);

  it("prints the kernel's messages with dmesg, and merges them in with logread -k", async () => {
    const dmesg = await s.run("/bin/dmesg");
    expect(dmesg).toMatch(/^\[ {4}0\.\d{6}\] Kernel: OSSys \S+, kernel 0\.7\.10, /);
    expect(dmesg).toMatch(/^\[ *\d+\.\d{6}\] Kernel: loaded Services \S+ \(in a worker of its own\)$/m);
    expect(await s.run("/bin/dmesg -r -l notice")).toMatch(/^<5>\[ {4}0\.\d{6}\] Kernel: OSSys/);
    expect(await s.run("/bin/dmesg -l err")).not.toContain("loaded Services");
    expect(await s.run("/bin/logread -k -e kernel")).toMatch(/ ossys kern\.info kernel: loaded Services /);
  }, 60_000);
});
