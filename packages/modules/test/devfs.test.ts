import { describe, expect, it } from "vitest";
import type { Client, FsFileswitch, IoTerminals } from "@ossys/abi";
import { FsOpenFlags, FsReadiness } from "@ossys/abi";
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

  it("gives a pseudo-terminal's master packet mode: a status byte before each read, ^S and ^Q among the states", async () => {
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
    const m = await r.value.openAtAsync("dev/ptmx", FsOpenFlags.read | FsOpenFlags.write, 0);
    if (!m.ok) throw new Error(m.error);
    const master = m.value;
    const TIOCSPTLCK = 0x40045431, TIOCPKT = 0x5420, TIOCGPKT = 0x80045438, TCXONC = 0x540a, TCFLSH = 0x540b;
    const STOP = 4, START = 8, NOSTOP = 16, FLUSHREAD = 1;
    await master.controlAsync(TIOCSPTLCK, 0);
    const s = await r.value.openAtAsync("dev/pts/0", FsOpenFlags.read | FsOpenFlags.write, 0);
    if (!s.ok) throw new Error(s.error);
    const slave = s.value;
    const bytes = (t: string) => new TextEncoder().encode(t);
    const readable = async () => ((await master.pollAsync(FsReadiness.readable, 0)) as { value: { ready: number } }).value.ready & FsReadiness.readable;
    // Off, as it starts: a read is what the slave wrote, and ^S is not looked at.
    expect(await master.controlAsync(TIOCGPKT, 0)).toEqual({ ok: true, value: 0 });
    await slave.writeAsync(bytes("ab"));
    expect(await master.readAsync(16)).toEqual({ ok: true, value: bytes("ab") });
    // On: TIOCPKT_DATA before data; the slave's ^S, ^Q and tcflow each a byte of their own, which makes the master readable.
    expect(await master.controlAsync(TIOCPKT, 1)).toEqual({ ok: true, value: 0 });
    expect(await master.controlAsync(TIOCGPKT, 0)).toEqual({ ok: true, value: 1 });
    await slave.writeAsync(bytes("cd"));
    expect(await master.readAsync(16)).toEqual({ ok: true, value: Uint8Array.of(0, 99, 100) });
    expect(await readable()).toBe(0);
    await master.writeAsync(Uint8Array.of(19));
    expect(await readable()).not.toBe(0);
    expect(await master.readAsync(16)).toEqual({ ok: true, value: Uint8Array.of(STOP) });
    // Stopped, the slave's output waits for ^Q.
    let written = false;
    const write = slave.writeAsync(bytes("e")).then((w) => { written = true; return w; });
    await new Promise((go) => setTimeout(go, 20));
    expect(written).toBe(false);
    await master.writeAsync(Uint8Array.of(17));
    expect(await write).toEqual({ ok: true, value: 1 });
    expect(await master.readAsync(16)).toEqual({ ok: true, value: Uint8Array.of(START) });
    expect(await master.readAsync(16)).toEqual({ ok: true, value: Uint8Array.of(0, 101) });
    await slave.controlAsync(TCXONC, 0);
    await slave.controlAsync(TCXONC, 1);
    expect(await master.readAsync(16)).toEqual({ ok: true, value: Uint8Array.of(START) });
    await slave.controlAsync(TCFLSH, 0);
    expect(await master.readAsync(16)).toEqual({ ok: true, value: Uint8Array.of(FLUSHREAD) });
    // IXON turned off: NOSTOP, and ^S is input like any other byte.
    const t = await slave.getTerminalAsync();
    if (!t.ok) throw new Error(t.error);
    await slave.setTerminalAsync({ ...t.value, iflag: t.value.iflag & ~0o2000 });
    expect(await master.readAsync(16)).toEqual({ ok: true, value: Uint8Array.of(NOSTOP) });
    // Off again: no status, and a read as before.
    await master.controlAsync(TIOCPKT, 0);
    await slave.writeAsync(bytes("f"));
    expect(await master.readAsync(16)).toEqual({ ok: true, value: bytes("f") });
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
