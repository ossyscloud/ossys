import { describe, expect, it } from "vitest";
import type { Client, FsFileswitch, IoTerminals } from "@ossys/abi";
import { FsOpenFlags } from "@ossys/abi";
import { Kernel } from "@ossys/kernel";
import { createTestHost } from "@ossys/kernel/testing";
import consoleModule from "../src/console.ts";
import devfs from "../src/devfs.ts";
import fileswitch from "../src/fileswitch.ts";
import memfs from "../src/memfs.ts";

describe("DevFS", () => {
  it("lets a pseudo-terminal's mode be changed, and nothing else's", async () => {
    const host = createTestHost({ fileswitch, memfs, console: consoleModule, devfs });
    const kernel = new Kernel(host);
    await kernel.boot([["fileswitch", "/=memfs /dev=devfs"], "memfs", "console", "devfs"]);
    let client!: Client;
    await kernel.install({
      manifest: { title: "User", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:fs/fileswitch@0.3"] },
      init: (ctx) => { client = ctx.client; return {}; },
    });
    const r = await (await client.lookupAsync<FsFileswitch>("ossys:fs/fileswitch@0.3")).rootAsync();
    if (!r.ok) throw new Error("no root");
    const root = r.value;
    const master = await root.openAtAsync("dev/ptmx", FsOpenFlags.read | FsOpenFlags.write, 0);
    expect(master.ok).toBe(true);
    expect(await root.statAtAsync("dev/pts/0")).toMatchObject({ ok: true, value: { mode: 0o620 } });
    // (xterm makes its terminal 0666, then 0620 again when it ends.)
    expect(await root.setModeAtAsync("dev/pts/0", 0o100666)).toEqual({ ok: true, value: undefined });
    expect(await root.statAtAsync("dev/pts/0")).toMatchObject({ ok: true, value: { mode: 0o666 } });
    const pts = await root.openAtAsync("dev/pts", FsOpenFlags.directory, 0);
    if (!pts.ok) throw new Error(pts.error);
    expect(await pts.value.setModeAtAsync("0", 0o600)).toEqual({ ok: true, value: undefined });
    expect(await root.statAtAsync("dev/pts/0")).toMatchObject({ ok: true, value: { mode: 0o600 } });
    expect(await root.setModeAtAsync("dev/pts/1", 0o666)).toEqual({ ok: false, error: "noent" });
    expect(await root.setModeAtAsync("dev/null", 0o600)).toEqual({ ok: false, error: "perm" });
    expect(await root.setModeAtAsync("dev/nothing", 0o600)).toEqual({ ok: false, error: "noent" });
    // A terminal made afresh with the same number starts from 0620 again.
    if (master.ok) await master.value.dropAsync();
    const again = await root.openAtAsync("dev/ptmx", FsOpenFlags.read | FsOpenFlags.write, 0);
    expect(again.ok).toBe(true);
    expect(await root.statAtAsync("dev/pts/0")).toMatchObject({ ok: true, value: { mode: 0o620 } });
  });

  it("gives every device Linux's number, and the terminals' are listed with them", async () => {
    const host = createTestHost({ fileswitch, memfs, console: consoleModule, devfs });
    const kernel = new Kernel(host);
    await kernel.boot([["fileswitch", "/=memfs /dev=devfs"], "memfs", "console", "devfs"]);
    let client!: Client;
    await kernel.install({
      manifest: { title: "User", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:fs/fileswitch@0.3", "ossys:io/terminals@0.2"] },
      init: (ctx) => { client = ctx.client; return {}; },
    });
    const r = await (await client.lookupAsync<FsFileswitch>("ossys:fs/fileswitch@0.3")).rootAsync();
    if (!r.ok) throw new Error("no root");
    const root = r.value;
    const dev = (major: number, minor: number) => (BigInt(major) << 32n) | BigInt(minor);
    for (const [name, major, minor] of [["null", 1, 3], ["zero", 1, 5], ["full", 1, 7], ["random", 1, 8], ["urandom", 1, 9], ["tty", 5, 0], ["console", 5, 1], ["ptmx", 5, 2], ["dsp", 14, 3]] as const) {
      expect([name, await root.deviceNumberAtAsync(`dev/${name}`)]).toEqual([name, { ok: true, value: dev(major, minor) }]);
    }
    const master = await root.openAtAsync("dev/ptmx", FsOpenFlags.read | FsOpenFlags.write, 0);
    if (!master.ok) throw new Error(master.error);
    expect(await root.deviceNumberAtAsync("dev/pts/0")).toEqual({ ok: true, value: dev(136, 0) });
    expect(await master.value.deviceNumberAsync()).toEqual({ ok: true, value: dev(5, 2) });
    // Asked of what is not a character device: not supported, so a stat need never ask.
    expect(await root.deviceNumberAtAsync("dev/pts")).toEqual({ ok: false, error: "notsup" });
    // The console's own descriptor stats as /dev/console, so ttyname finds it there.
    const con = await root.openAtAsync("dev/console", FsOpenFlags.read, 0);
    if (!con.ok) throw new Error(con.error);
    expect(await con.value.deviceNumberAsync()).toEqual({ ok: true, value: dev(5, 1) });
    expect(await con.value.statAsync()).toMatchObject({ ok: true, value: { ino: (await root.statAtAsync("dev/console") as { value: { ino: bigint } }).value.ino } });
    const terminals = await client.lookupAsync<IoTerminals>("ossys:io/terminals@0.2");
    expect((await terminals.listAsync()).map((t) => [t.path, t.dev])).toEqual([["/dev/console", dev(5, 1)], ["/dev/pts/0", dev(136, 0)]]);
    await master.value.dropAsync();
    expect((await terminals.listAsync()).map((t) => t.path)).toEqual(["/dev/console"]);
  });
});
