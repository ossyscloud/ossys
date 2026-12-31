import { beforeEach, describe, expect, it } from "vitest";
import { err, FsChangeKinds, FsOpenFlags, FsWatchOptions, ok, type Caller, type Client, type FsChange, type FsDescriptor, type FsDescriptorImpl, type FsFileswitch, type IoConsole, type KernelModules } from "@ossys/abi";
import { Kernel, type ModuleDefinition } from "@ossys/kernel";
import { createTestHost, type TestHost } from "@ossys/kernel/testing";
import consoleModule from "../src/console.ts";
import fileswitch, { leadsToOwn, lend, reachOf, splitAbsolute } from "../src/fileswitch.ts";
import memfs from "../src/memfs.ts";
import { ChangeQueue, QUEUE_LIMIT } from "../src/watches.ts";

const { read, write, create, exclusive, directory } = FsOpenFlags;
const enc = (s: string) => new TextEncoder().encode(s);

/** A second filing system: one fixed file, to tell it apart from MemFS. */
function fixedFs(name: string, content: string): ModuleDefinition {
  const file = (): Partial<FsDescriptorImpl> => {
    let done = false;
    return { read: () => { const out = done ? new Uint8Array(0) : enc(content); done = true; return ok(out); } };
  };
  const root: Partial<FsDescriptorImpl> = {
    openAt: (path, flags) => (path !== "motd" ? err("noent") : flags & directory ? err("notdir") : ok(file() as FsDescriptorImpl)),
    statAt: (path) => (path === "." ? ok({ kind: "directory", size: 0n, mtimeNs: 0n, mode: 0o555, ino: 1n, dev: 9n, nlink: 1 })
      : path === "motd" ? ok({ kind: "regular", size: BigInt(content.length), mtimeNs: 0n, mode: 0o444, ino: 2n, dev: 9n, nlink: 1 }) : err("noent")),
    createDirAt: () => { throw new Error("a read-only mount must not reach the filing system"); },
    statFs: () => ok({ fsType: "fixedfs", label: "fixed", dev: 9n, blockSize: 512, blocks: 4n, free: 0n, available: 0n, files: 0n, filesFree: 0n, nameMax: 255, readOnly: true }),
  };
  return {
    manifest: { title: name, version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:fs/fileswitch@0.3"] },
    async init(ctx) {
      const fsw = await ctx.lookup("ossys:fs/fileswitch@0.3");
      await fsw.registerAsync(name.toLowerCase(), root as never);
      return {};
    },
  };
}

let host: TestHost;
let kernel: Kernel;
let client: Client;
let fsw: FsFileswitch;
let root: FsDescriptor;

beforeEach(async () => {
  host = createTestHost();
  kernel = new Kernel(host);
  expect((await kernel.install(fileswitch, null, "/=memfs /sys=fixed,ro")).ok).toBe(true);
  await kernel.install({
    manifest: { title: "User", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:fs/fileswitch@0.3"] },
    init: (ctx) => { client = ctx.client; return {}; },
  });
  fsw = await client.lookupAsync<FsFileswitch>("ossys:fs/fileswitch@0.3");
  const r = await fsw.rootAsync();
  if (!r.ok) throw new Error("no root");
  root = r.value;
});

async function readAll(path: string): Promise<string> {
  const f = await root.openAtAsync(path, read, 0);
  if (!f.ok) return `error: ${f.error}`;
  const r = await f.value.readAsync(1000);
  return r.ok ? new TextDecoder().decode(r.value) : `error: ${r.error}`;
}

describe("FileSwitch", () => {
  it("splits absolute paths", () => {
    expect(splitAbsolute("/a//b/./c/../d/")).toEqual(["a", "b", "d"]);
    expect(splitAbsolute("/")).toEqual([]);
    expect(splitAbsolute("/..")).toEqual([]);
    expect(splitAbsolute("relative")).toBeNull();
  });

  it("has nothing in the tree until a filing system registers, then mounts it", async () => {
    expect(await root.statAtAsync("x")).toEqual({ ok: false, error: "noent" });
    expect(await root.readDirAsync()).toEqual({ ok: false, error: "noent" });
    expect((await kernel.install(memfs)).ok).toBe(true);
    expect(await root.statAsync()).toMatchObject({ value: { kind: "directory" } });
    expect(await root.readDirAsync()).toEqual({ ok: true, value: [] });
    expect(await fsw.registerAsync("memfs", root)).toEqual({ ok: false, error: "exist" });
  });

  it("gives files straight from the filing system and resolves paths across mounts", async () => {
    await kernel.install(memfs);
    await kernel.install(fixedFs("Fixed", "welcome\n"));
    const f = await root.openAtAsync("notes.txt", write | create, 0o644);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(enc("in memory"));
    expect(await readAll("notes.txt")).toBe("in memory");
    expect(await readAll("sys/motd")).toBe("welcome\n");
    expect(await readAll("sys/../notes.txt")).toBe("in memory");
    expect(await readAll("sys/nothing")).toBe("error: noent");

    // /sys exists only as a mount point, and shows up in the listing of /.
    expect(await root.statAtAsync("sys")).toMatchObject({ value: { kind: "directory" } });
    expect(((await root.readDirAsync()) as { value: { name: string }[] }).value.map((e) => e.name).sort()).toEqual(["notes.txt", "sys"]);

    const sys = await root.openAtAsync("sys", read | directory, 0);
    if (!sys.ok) throw new Error(sys.error);
    expect(await sys.value.statAtAsync("motd")).toMatchObject({ value: { size: 8n } });
    // A directory handle is a capability for its subtree only.
    expect(await sys.value.statAtAsync("../notes.txt")).toEqual({ ok: false, error: "perm" });
    expect(await sys.value.statAtAsync("/notes.txt")).toEqual({ ok: false, error: "perm" });
    expect(await sys.value.readAsync(1)).toEqual({ ok: false, error: "isdir" });

    // A directory that exists only for a mount beneath it is no link (EINVAL, as realpath's readlink of each part needs), while a name with nothing there is ENOENT.
    expect(await fsw.mountAsync("/a/b/c", "fixed", false)).toEqual({ ok: true, value: undefined });
    for (const dir of ["a", "a/b"]) expect(await root.readLinkAtAsync(dir), dir).toEqual({ ok: false, error: "inval" });
    expect(await root.readLinkAtAsync("a/b/c/motd")).toEqual({ ok: false, error: "inval" });
    expect(await root.readLinkAtAsync("a/x")).toEqual({ ok: false, error: "noent" });
  });

  it("enforces read-only mounts without asking the filing system", async () => {
    await kernel.install(memfs);
    await kernel.install(fixedFs("Fixed", "x"));
    expect(await root.openAtAsync("sys/motd", write, 0)).toEqual({ ok: false, error: "rofs" });
    expect(await root.openAtAsync("sys/new", write | create, 0)).toEqual({ ok: false, error: "rofs" });
    expect(await root.createDirAtAsync("sys/dir", 0o755)).toEqual({ ok: false, error: "rofs" });
    expect(await root.unlinkAtAsync("sys/motd")).toEqual({ ok: false, error: "rofs" });
    expect(await root.removeDirAtAsync("sys")).toEqual({ ok: false, error: "busy" });
    expect(await root.createDirAtAsync("sys", 0o755)).toEqual({ ok: false, error: "exist" });
    // Its stat says so (fs 0.10.0), for access(W_OK) to agree with an open for writing; elsewhere it says nothing.
    expect(await root.statAtAsync("sys/motd")).toMatchObject({ ok: true, value: { readOnly: true } });
    expect((await root.statAtAsync("sys")) as { value: { readOnly?: boolean } }).toMatchObject({ value: { readOnly: true } });
    expect(((await root.statAtAsync("")) as { value: { readOnly?: boolean } }).value.readOnly).toBeFalsy();
  });

  it("opens and makes directories through to the filing system", async () => {
    await kernel.install(memfs);
    expect(await root.createDirAtAsync("d", 0o755)).toEqual({ ok: true, value: undefined });
    expect(await root.openAtAsync("d", write, 0)).toEqual({ ok: false, error: "isdir" });
    expect(await root.openAtAsync("d", write | create | exclusive, 0)).toEqual({ ok: false, error: "exist" });
    const d = await root.openAtAsync("d", read | directory, 0);
    if (!d.ok) throw new Error(d.error);
    await d.value.openAtAsync("f", write | create, 0o644);
    expect(((await d.value.readDirAsync()) as { value: { name: string }[] }).value.map((e) => e.name)).toEqual(["f"]);
    expect(await root.removeDirAtAsync("d")).toEqual({ ok: false, error: "notempty" });
    expect(await d.value.unlinkAtAsync("f")).toEqual({ ok: true, value: undefined });
    expect(await root.removeDirAtAsync("d")).toEqual({ ok: true, value: undefined });
    expect(await d.value.statAsync()).toEqual({ ok: false, error: "noent" });
  });

  it("serves the mount table as /etc/mtab, made up each time it is opened", async () => {
    await kernel.install(memfs);
    expect(await root.createDirAtAsync("etc", 0o755)).toEqual({ ok: true, value: undefined });
    // /sys is mounted but its filing system has not registered: it is not in the table.
    expect(await readAll("etc/mtab")).toBe("memfs / memfs rw,nosuid 0 0\n");
    await kernel.install(fixedFs("Fixed", "x"));
    expect(await readAll("etc/mtab")).toBe("memfs / memfs rw,nosuid 0 0\nfixed /sys fixedfs ro,nosuid 0 0\n");
    // Run-time mounts and unmounts show at once; a name with a space is written the way mtab does.
    expect(await fsw.mountAsync("/mnt/a b", "fixed", false)).toEqual({ ok: true, value: undefined });
    // (mounted read-write here, but the filing system says it cannot be)
    expect(await readAll("etc/mtab")).toBe("memfs / memfs rw,nosuid 0 0\nfixed /sys fixedfs ro,nosuid 0 0\nfixed /mnt/a\\040b fixedfs ro,nosuid 0 0\n");
    expect(await fsw.unmountAsync("/mnt/a b")).toEqual({ ok: true, value: undefined });
    expect(await fsw.unmountAsync("/sys")).toEqual({ ok: true, value: undefined });
    expect(await readAll("etc/mtab")).toBe("memfs / memfs rw,nosuid 0 0\n");
    // It is a read-only regular file with the size of what it holds, listed with the rest of /etc.
    const text = await readAll("etc/mtab");
    expect(await root.statAtAsync("etc/mtab")).toMatchObject({ ok: true, value: { kind: "regular", size: BigInt(text.length), mode: 0o444 } });
    expect(((await root.statAtAsync("etc/mtab")) as { value: { dev: bigint } }).value.dev).not.toBe(0n);
    await expect(readAll("etc")).resolves.toMatch(/error: isdir/);
    const dir = await root.openAtAsync("etc", read | directory, 0);
    if (!dir.ok) throw new Error(dir.error);
    expect(((await dir.value.readDirAsync()) as { value: { name: string; kind: string }[] }).value).toMatchObject([
      { name: "mtab", kind: "regular" }, { name: "fstab", kind: "regular" }, { name: "timezone", kind: "regular" }, { name: "localtime", kind: "symlink" },
    ]);
    // /etc/fstab is the boot mounts (/sys's too, unmounted since); /etc/timezone the zone's name, and /etc/localtime a link to its file (the browser's zone until one is chosen).
    expect(await readAll("etc/fstab")).toBe("memfs / memfs rw,nosuid 0 0\nfixed /sys fixedfs ro,nosuid 0 0\n");
    const zone = (await readAll("etc/timezone")).trim();
    expect(zone).toMatch(/^[A-Za-z_+-]+(\/[A-Za-z0-9_+-]+)*$/);
    expect(await root.readLinkAtAsync("etc/localtime")).toMatchObject({ ok: true, value: { target: `/usr/share/zoneinfo/${zone}` } });
    expect(await root.openAtAsync("etc/mtab", write, 0)).toEqual({ ok: false, error: "rofs" });
    expect(await root.openAtAsync("etc/mtab", write | create, 0)).toEqual({ ok: false, error: "rofs" });
    expect(await root.unlinkAtAsync("etc/mtab")).toEqual({ ok: false, error: "rofs" });
    expect(await root.renameAtAsync("etc/mtab", "etc/x")).toEqual({ ok: false, error: "rofs" });
    // Files of the same name in the filing system underneath are covered, not harmed.
    const real = await root.openAtAsync("etc/other", write | create, 0o644);
    expect(real.ok).toBe(true);
  });

  it("asks the filing system for its size and use, and gives mount points the mounted system's device", async () => {
    await kernel.install(memfs);
    await kernel.install(fixedFs("Fixed", "x"));
    expect(await root.statFsAsync()).toMatchObject({ ok: true, value: { fsType: "memfs", label: "memfs", readOnly: false } });
    const sys = await root.openAtAsync("sys", read | directory, 0);
    if (!sys.ok) throw new Error(sys.error);
    expect(await sys.value.statFsAsync()).toMatchObject({ ok: true, value: { fsType: "fixedfs", blocks: 4n, readOnly: true } });
    // A file's own object answers for its filing system (here, MemFS's).
    const f = await root.openAtAsync("a", write | create, 0o644);
    if (!f.ok) throw new Error(f.error);
    expect(await f.value.statFsAsync()).toMatchObject({ ok: true, value: { fsType: "memfs" } });
    // A read-only mount makes the answer read-only.
    expect(await fsw.mountAsync("/ro", "memfs", true)).toEqual({ ok: true, value: undefined });
    const ro = await root.openAtAsync("ro", read | directory, 0);
    if (!ro.ok) throw new Error(ro.error);
    expect(await ro.value.statFsAsync()).toMatchObject({ ok: true, value: { readOnly: true } });
    // The mount point's own stat is the mounted root's: same device as inside it, not the parent's.
    const dev = async (path: string) => ((await root.statAtAsync(path)) as { value: { dev: bigint } }).value.dev;
    expect(await dev("sys")).toBe(9n);
    expect(await dev("sys/motd")).toBe(9n);
    expect(await dev("a")).not.toBe(9n);
    expect(await dev("a")).not.toBe(0n);
  });

  it("mounts and unmounts at run time, and lists mounts", async () => {
    await kernel.install(memfs);
    await kernel.install(fixedFs("Fixed", "x"));
    expect(await fsw.mountsAsync()).toEqual([
      { path: "/", filesystem: "memfs", readOnly: false },
      { path: "/sys", filesystem: "fixed", readOnly: true },
    ]);
    expect(await fsw.mountAsync("/mnt/deep", "fixed", true)).toEqual({ ok: true, value: undefined });
    expect(await readAll("mnt/deep/motd")).toBe("x");
    expect(await root.statAtAsync("mnt")).toMatchObject({ value: { kind: "directory" } });
    expect(await fsw.mountAsync("/sys", "memfs", false)).toEqual({ ok: false, error: "busy" });
    expect(await fsw.mountAsync("relative", "memfs", false)).toEqual({ ok: false, error: "inval" });
    expect(await fsw.unmountAsync("/mnt/deep")).toEqual({ ok: true, value: undefined });
    expect(await fsw.unmountAsync("/mnt/deep")).toEqual({ ok: false, error: "noent" });
    expect(await readAll("mnt/deep/motd")).toBe("error: noent");
  });

  it("turns a killed filing system into I/O errors, and recovers when it is loaded again", async () => {
    host.loadModule = async (name) => (name === "memfs" ? memfs : null);
    await kernel.load("memfs");
    const f = await root.openAtAsync("kept", write | create, 0o644);
    if (!f.ok) throw new Error(f.error);
    expect(await kernel.kill("MemFS")).toEqual({ ok: true, value: undefined });
    // MemFS withdrew itself, so its mount is dormant rather than broken.
    expect(await root.statAtAsync("kept")).toEqual({ ok: false, error: "noent" });
    await expect(f.value.writeAsync(enc("x"))).rejects.toMatchObject({ status: "revoked" });
    await kernel.load("memfs");
    expect(await root.openAtAsync("fresh", write | create, 0o644)).toMatchObject({ ok: true });
  });

  it("loads a filing system mounted on demand when something first looks in it, once, and not for the mount table", async () => {
    const loaded: string[] = [];
    host = createTestHost();
    host.loadModule = async (name) => { loaded.push(name); return name === "kept" && loaded.length > 1 ? fixedFs("Kept", "hello") : null; };
    kernel = new Kernel(host);
    await kernel.install(fileswitch, null, "/=memfs /var/cache/kept=kept,demand");
    await kernel.install(memfs, null, "");
    await kernel.install({
      manifest: { title: "User", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:fs/fileswitch@0.3"] },
      init: (ctx) => { client = ctx.client; return {}; },
    });
    const r = await (await client.lookupAsync<FsFileswitch>("ossys:fs/fileswitch@0.3")).rootAsync();
    if (!r.ok) throw new Error("no root");
    root = r.value;
    expect(await root.statAtAsync("var/cache")).toMatchObject({ ok: true, value: { kind: "directory" } });
    expect(await readAll("etc/mtab")).toContain("/var/cache/kept");
    expect(loaded).toEqual([]);
    // (A module that will not load is an I/O error, and is tried again the next time.)
    expect(await readAll("var/cache/kept/motd")).toBe("error: io");
    expect(await Promise.all([readAll("var/cache/kept/motd"), readAll("var/cache/kept/motd")])).toEqual(["hello", "hello"]);
    expect(loaded).toEqual(["kept", "kept"]);
  });

  it("provides *mounts, *mount and *unmount", async () => {
    await kernel.install(memfs);
    await kernel.install(consoleModule);
    let shell!: Client;
    await kernel.install({
      manifest: { title: "Shell", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:kernel/modules@0.2", "ossys:io/console@0.1"] },
      init: (ctx) => { shell = ctx.client; return {}; },
    });
    const tty = await (await shell.lookupAsync<IoConsole>("ossys:io/console@0.1")).openAsync();
    const modules = await shell.lookupAsync<KernelModules>("ossys:kernel/modules@0.2");
    expect(await modules.runCommandAsync("mounts", tty)).toEqual({ ok: true, value: 0 });
    expect(host.output()).toBe("Path  Filing system  Module\n/     memfs          MemFS\n/sys  fixed          (not loaded)  read-only\n");
    expect(await modules.runCommandAsync("mount /tmp memfs", tty)).toEqual({ ok: true, value: 0 });
    expect(await modules.runCommandAsync("mount tmp memfs", tty)).toEqual({ ok: true, value: 1 });
    expect(await modules.runCommandAsync("unmount /nowhere", tty)).toEqual({ ok: true, value: 1 });
    expect(host.output()).toContain("The path must be absolute");
    expect(host.output()).toContain("Nothing is mounted at /nowhere");
    expect(await modules.runCommandAsync("unmount /tmp", tty)).toEqual({ ok: true, value: 0 });
    expect((await fsw.mountsAsync()).map((m) => m.path)).toEqual(["/", "/sys"]);
  });
});

describe("a confined caller's reach", () => {
  it("holds /home/!Boot read-only and its sessions and Recovery away from every confined caller, by any spelling a store that ignores case would find", () => {
    const linux = { confined: { name: "l", files: [["/home", true], ["/tmp", true]] as [string, boolean][] } } as never;
    const riscos = { confined: { name: "r", files: [["/home", true], ["/home/!Boot/Choices/emulators/RISCOS", true]] as [string, boolean][] } } as never;
    const at = (caller: never, path: string) => reachOf(caller, splitAbsolute(path)!);
    expect([at(linux, "/home/x"), at(linux, "/home/!Boot"), at(linux, "/home/!Boot/Profiles/phone/!Run"), at(linux, "/home/!BOOT/!Run"), at(linux, "/home/!boot./!Run"), at(linux, "/home/!Bo\u200bot/!Run"), at(linux, "/home/\uff01Boot/x")])
      .toEqual(["rw", "ro", "ro", "ro", "ro", "ro", "ro"]);
    expect([at(linux, "/home/!Boot/snapshots"), at(linux, "/home/!boot/SNAPSHOTS/s/session.json"), at(linux, "/home/!Boot/Recovery/doc"), at(linux, "/etc/passwd")]).toEqual([null, null, null, null]);
    // (Angus's conversations too, which its unconfined owner reads; and what leads to them cannot be renamed away: ADR 0170.)
    expect([at(linux, "/home/.local/share/angus"), at(linux, "/home/.Local/share/ANGUS/x.jsonl"), at(undefined as never, "/home/.local/share/angus/x"), at(linux, "/home/.local/share")]).toEqual([null, null, "rw", "ro"]);
    // (A personality's own choices, as its manifest spells them, stay its own; another's, and another spelling, do not.)
    expect([at(riscos, "/home/!Boot/Choices/emulators/RISCOS/x"), at(riscos, "/home/!Boot/Choices/emulators/riscos/x"), at(linux, "/home/!Boot/Choices/emulators/RISCOS/x"), at(riscos, "/home/!Boot/Choices/Boot.json")])
      .toEqual(["rw", "ro", "ro", "ro"]);
    expect(at(undefined as never, "/home/!Boot/!Run")).toBe("rw");
    // (ADR 0178: the system's scratch in /tmp and npm's cache, and /run, which no personality's manifest names. The rest of /tmp is everyone's.)
    expect([at(linux, "/tmp/.npm"), at(linux, "/tmp/.NPM/_npx/x"), at(linux, "/tmp/.ossys/x"), at(linux, "/run/cron-session")]).toEqual([null, null, null, null]);
    expect([at(linux, "/tmp"), at(linux, "/tmp/.npmx"), at(linux, "/tmp/.ossys-shm/a"), at(linux, "/tmp/.X11-unix/X0"), at(linux, "/tmp/a/.npm"), at(undefined as never, "/tmp/.npm/x")]).toEqual(["rw", "rw", "rw", "rw", "rw", "rw"]);
    // But for what the system lends one tree from there (ADR 0185): it alone, as lent, as spelt, with nothing beside it; and no loan of what is above it opens any.
    const tree = (files: [string, boolean][], ...loans: [string, boolean][]) => {
      const caller = { confined: { name: "t", files } };
      for (const [path, writable] of loans) lend(caller.confined as never, splitAbsolute(path)!, writable, 99);
      return caller as never;
    };
    const place = "/tmp/.ossys/lent/angus-1", inTmp: [string, boolean][] = [["/tmp", true]], reader = tree([], [place, false]), command = tree(inTmp, [place, true]);
    const above = tree(inTmp, ["/tmp/.ossys", true], ["/tmp/.ossys/lent", true], ["/tmp/.ossys/other", true], ["/tmp/.ossys/lentil/x", true], ["/tmp/.npm/x", true], ["/tmp/.ossys/LENT/angus-1", true]);
    const paths = [place, `${place}/file`, "/tmp/.ossys/lent", "/tmp/.ossys", `${place}2`, "/tmp/.ossys/lent/ANGUS-1", "/tmp/.OSSYS/lent/angus-1/file", "/tmp/.ossys/x", "/tmp/.ossys/lent/angus-2/file", "/tmp/.npm/x"];
    expect(paths.map((p) => at(reader, p))).toEqual(["ro", "ro", "pass", "pass", null, null, null, null, null, null]);
    expect(paths.map((p) => at(command, p))).toEqual(["rw", "rw", "pass", "pass", null, null, null, null, null, null]);
    for (const other of [linux, above, tree(inTmp, ["/tmp/.ossys/lent/angus-3", true])]) expect(paths.filter((p) => ![null, "pass"].includes(at(other, p)))).toEqual([]);
    expect([paths.map((p) => at(linux, p)), paths.map((p) => at(above, p))].flat().filter(Boolean)).toEqual([]);
    expect([at(reader, "/tmp"), at(reader, "/tmp/x"), at(command, "/tmp"), at(command, `${place}/!App/!Boot`)]).toEqual(["pass", null, "rw", "ro"]);
    // (The directories on the way to its own may be made by it, nothing beside them.)
    expect([leadsToOwn(riscos, ["home", "!Boot", "Choices", "emulators"]), leadsToOwn(riscos, ["home", "!Boot", "Choices", "other"]), leadsToOwn(linux, ["home", "!Boot", "Choices", "emulators"])]).toEqual([true, false, false]);
    // What unconfined programs act on unasked (ADR 0169): every dot-name at the top of /home, by any spelling, but a
    // personality's own as its manifest spells it; and an application's !Boot wherever it is. The rest is as the manifest says.
    const dos = { confined: { name: "d", files: [["/home", true], ["/home/.config/dosbox", true], ["/tmp", true]] as [string, boolean][] } } as never;
    for (const p of ["/home/.config/cron/crontab", "/home/.BashRC", "/home/.sqliterc", "/home/.anything", "/home/.config/app/rc", "/home/\u2024bashrc", "/home/\u200b.bashrc", "/home/...", "/home/.git/config",
      "/home/!App/!Boot", "/home/a/b/!App/!BOOT", "/home/a/!boot./x", "/tmp/show/!App/!Boot", "/home/.config/dosbox/!App/!Boot"]) expect([p, at(linux, p), at(dos, p)]).toEqual([p, "ro", "ro"]);
    for (const p of ["/home/linux/home/.config/app/rc", "/home/x/.git/config", "/home/!App/!Run", "/home/!App/!Boot,feb", "/home/a.b"]) expect([p, at(linux, p)]).toEqual([p, "rw"]);
    expect([at(dos, "/home/.config/dosbox/x.conf"), at(dos, "/home/.config/DOSBOX/x.conf"), at(dos, "/home/.config"), at(undefined as never, "/home/.bashrc"), at(undefined as never, "/home/!App/!Boot")]).toEqual(["rw", "ro", "ro", "rw", "rw"]);
    // What every project beneath /home and /tmp finds there, for want of its own (ADR 0181), but not in a project.
    for (const p of ["/home/node_modules", "/home/Node_Modules/x/index.js", "/tmp/node_modules/x", "/home/package.json", "/home/eslint.config.mjs", "/tmp/vite.config.ts"]) expect([p, at(linux, p), at(undefined as never, p)]).toEqual([p, "ro", "rw"]);
    for (const p of ["/home/p/node_modules/x", "/home/p/package.json", "/tmp/p/eslint.config.js", "/home/package.json.bak", "/home/config.js", "/tmp/x.config.json"]) expect([p, at(linux, p)]).toEqual([p, "rw"]);
    expect([leadsToOwn(dos, ["home", ".config"]), leadsToOwn(dos, ["home", ".local"]), leadsToOwn(linux, ["home", ".config"])]).toEqual([true, false, false]);
  });
});

describe("links", () => {
  /** Three MemFS volumes, as the system has them: / and, mounted on it, /home and /tmp. */
  beforeEach(async () => {
    host = createTestHost();
    kernel = new Kernel(host);
    expect((await kernel.install(fileswitch, null, "/=rootfs /home=ramfs /tmp=tmpfs")).ok).toBe(true);
    expect((await kernel.install(memfs, null, "rootfs ramfs tmpfs")).ok).toBe(true);
    await kernel.install({
      manifest: { title: "User", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:fs/fileswitch@0.3"] },
      init: (ctx) => { client = ctx.client; return {}; },
    });
    fsw = await client.lookupAsync<FsFileswitch>("ossys:fs/fileswitch@0.3");
    const r = await fsw.rootAsync();
    if (!r.ok) throw new Error("no root");
    root = r.value;
    const file = async (path: string, text: string) => {
      const f = await root.openAtAsync(path, write | create, 0o644);
      if (!f.ok) throw new Error(`${path}: ${f.error}`);
      await f.value.writeAsync(enc(text));
    };
    for (const d of ["etc", "bin", "usr", "usr/bin", "home/d", "tmp/x", "tmp/x/y"]) await root.createDirAtAsync(d, 0o755);
    await file("etc/motd", "motd");
    await file("bin/env", "env");
    await file("home/d/f", "f");
    for (const [path, target] of [
      ["usr/bin/env", "../../bin/env"], // relative, on one volume
      ["home/abs", "/etc/motd"], // absolute, from one volume into another
      ["home/up", "../etc/motd"], // relative, its ".." climbing out of /home's volume
      ["home/etc", "/etc"], // a directory, to be gone through
      ["home/dl", "d"],
      ["home/chain", "abs"],
      ["home/tx", "/tmp/x/y"],
      ["home/dangling", "/tmp/new.txt"],
      ["home/loop1", "loop2"], ["home/loop2", "loop1"],
    ]) expect(await root.symlinkAtAsync(target!, path!), path).toEqual({ ok: true, value: undefined });
  });

  const kind = async (path: string, lstat = false) => {
    const r = await (lstat ? root.lstatAtAsync(path) : root.statAtAsync(path));
    return r.ok ? r.value.kind : r.error;
  };

  it("follows them wherever they lead, across mounts, as the path's calls say", async () => {
    const table: [string, string][] = [
      ["home/abs", "motd"], ["home/up", "motd"], ["home/etc/motd", "motd"], ["usr/bin/env", "env"], ["home/chain", "motd"],
      ["home/dl/f", "f"], ["home/dl/../d/f", "f"], ["home/etc/../bin/env", "env"], ["home/tx/../y/../../x/y/../../etc/motd", "error: noent"],
      ["home/loop1", "error: loop"], ["home/dangling", "error: noent"], ["home/abs/x", "error: notdir"],
    ];
    for (const [path, want] of table) expect(await readAll(path), path).toBe(want);
    // stat follows a link at the end, lstat does not, and a trailing slash always does.
    expect(await kind("home/etc")).toBe("directory");
    expect(await kind("home/etc", true)).toBe("symlink");
    expect(await kind("home/etc/", true)).toBe("directory");
    expect(await kind("home/dangling", true)).toBe("symlink");
    expect(await kind("home/dangling")).toBe("noent");
    expect(await kind("home/loop1")).toBe("loop");
    expect(await root.lstatAtAsync("home/up")).toMatchObject({ value: { size: 11n, mode: 0o777, nlink: 1 } });
    // readlink: the link at the end; anything else is not one.
    expect(await root.readLinkAtAsync("home/up")).toMatchObject({ value: { target: "../etc/motd" } });
    expect(await root.readLinkAtAsync("home/dl")).toMatchObject({ value: { target: "d" } });
    expect(await root.readLinkAtAsync("home/etc/motd")).toEqual({ ok: false, error: "inval" });
    expect(await root.readLinkAtAsync("home/nothing")).toEqual({ ok: false, error: "noent" });
    // Where a path really leads: ".." after a link is the parent of what it points to.
    for (const [path, want] of [["home/tx/..", "/tmp/x"], ["home/dl/f", "/home/d/f"], ["home/etc/", "/etc"], ["home/abs/", "notdir"], ["home/dangling", "noent"], ["", "/"]]) {
      const r = await root.realPathAtAsync(path!);
      expect(r.ok ? r.value : r.error, path).toBe(want);
    }
    // A directory opened through a link is where the link leads; paths relative to it start there.
    const dir = await root.openAtAsync("home/etc", read | directory, 0);
    if (!dir.ok) throw new Error(dir.error);
    expect(await dir.value.realPathAtAsync("")).toEqual({ ok: true, value: "/etc" });
    expect(await dir.value.statAtAsync("motd")).toMatchObject({ value: { kind: "regular" } });
  });

  it("opens, creates, changes and removes as POSIX says for a link at the end", async () => {
    // O_NOFOLLOW on a link is ELOOP; O_CREAT through a dangling link makes its target; O_EXCL on any link is EEXIST.
    expect(await root.openAtAsync("home/abs", read | FsOpenFlags.nofollow, 0)).toEqual({ ok: false, error: "loop" });
    expect(await root.openAtAsync("etc/motd", read | FsOpenFlags.nofollow, 0)).toMatchObject({ ok: true });
    expect(await root.openAtAsync("home/dangling", write | create | exclusive, 0o644)).toEqual({ ok: false, error: "exist" });
    expect(await root.openAtAsync("home/dangling", write | create, 0o644)).toMatchObject({ ok: true });
    expect(await kind("tmp/new.txt")).toBe("regular");
    // chmod follows; a link's own time can be set apart from its target's.
    expect(await root.setModeAtAsync("home/abs", 0o600)).toEqual({ ok: true, value: undefined });
    expect(await root.statAtAsync("etc/motd")).toMatchObject({ value: { mode: 0o600 } });
    expect(await root.lstatAtAsync("home/abs")).toMatchObject({ value: { mode: 0o777 } });
    expect(await root.setLinkTimeAtAsync("home/abs", 5n)).toEqual({ ok: true, value: undefined });
    expect(await root.lstatAtAsync("home/abs")).toMatchObject({ value: { mtimeNs: 5n } });
    expect(await root.statAtAsync("etc/motd")).not.toMatchObject({ value: { mtimeNs: 5n } });
    // mkdir through a link to a directory; symlink, unlink and rename act on the link itself.
    expect(await root.createDirAtAsync("home/etc/new", 0o755)).toEqual({ ok: true, value: undefined });
    expect(await kind("etc/new")).toBe("directory");
    expect(await root.symlinkAtAsync("x", "home/abs")).toEqual({ ok: false, error: "exist" });
    expect(await root.renameAtAsync("home/dl", "home/dl2")).toEqual({ ok: true, value: undefined });
    expect(await kind("home/dl2", true)).toBe("symlink");
    expect(await kind("home/d")).toBe("directory");
    expect(await root.renameAtAsync("home/etc/new", "home/etc/newer")).toEqual({ ok: true, value: undefined });
    expect(await kind("etc/newer")).toBe("directory");
    expect(await root.unlinkAtAsync("home/abs")).toEqual({ ok: true, value: undefined });
    expect(await kind("home/abs", true)).toBe("noent");
    expect(await readAll("etc/motd")).toBe("motd");
    expect(await root.removeDirAtAsync("home/etc")).toEqual({ ok: false, error: "notdir" });
  });

  it("made by a confined program, take one that is not confined no further than their maker could write (ADR 0180)", async () => {
    // The tree's own object, called as a confined program and as the user's.
    let tree!: FsDescriptorImpl;
    const seen: ModuleDefinition = { ...fileswitch, init: async (ctx, args) => {
      const m = await fileswitch.init(ctx, args);
      tree = (m.exports["ossys:fs/fileswitch@0.11.0"].root() as unknown as { value: FsDescriptorImpl }).value;
      return m;
    } };
    kernel = new Kernel(createTestHost());
    expect((await kernel.install(seen, null, "/=ramfs /ro=rofs,ro /run=run")).ok).toBe(true);
    expect((await kernel.install(memfs, null, "ramfs rofs run")).ok).toBe(true);
    const who = (files?: [string, boolean][]) => ({ id: 0, kind: "module", name: "t", ...(files ? { confined: { name: "g", files } } : {}), onInterrupt: () => () => {} }) as unknown as Caller;
    const me = who(), guest = who([["/home", true], ["/tmp", true]]);
    const say = (r: unknown) => { const x = r as { ok: boolean; error?: string }; return x.ok ? "ok" : x.error; };
    const open = async (path: string, flags: number, by = me) => say(await tree.openAt(path, flags, 0o644, by));
    const link = async (target: string, path: string, by = guest) => expect(say(await tree.symlinkAt!(target, path, by)), path).toBe("ok");
    const move = async (from: string, to: string, by = guest) => say(await tree.renameAt(from, to, by));
    for (const d of ["home", "home/w", "home/w/d", "home/.ssh", "home/!Boot", "home/!Boot/snapshots"]) await tree.createDirAt(d, 0o755, me);
    for (const f of ["home/.rc", "home/w/ok", "run/x", "home/!Boot/snapshots/s"]) expect(await open(f, write | create), f).toBe("ok");
    // Its target and size are as any link's, its mode has the sticky bit; the user's programs read what it leads to and do not
    // write it, nor are they told its target or the real place, which they would then write by name (git's lock files, npm).
    await link("ok", "home/w/l");
    await link("../.rc", "home/w/rc");
    expect([await tree.readLinkAt!("home/w/l", me), await tree.readLinkAt!("home/w/rc", guest)]).toEqual([{ ok: true, value: { at: 3, target: "ok" } }, { ok: true, value: { at: 3, target: "../.rc" } }]);
    expect([say(await tree.readLinkAt!("home/w/rc", me)), say(await tree.realPathAt!("home/w/rc", me)), await tree.realPathAt!("home/w/l", me)]).toEqual(["access", "access", { ok: true, value: "/home/w/ok" }]);
    expect(await tree.lstatAt!("home/w/rc", me)).toMatchObject({ value: { size: 6n, mode: 0o1777 } });
    expect([await open("home/w/rc", read), await open("home/w/rc", write), await open("home/w/rc", write, guest), say(await tree.setModeAt("home/w/rc", 0o600, me))]).toEqual(["ok", "access", "rofs", "access"]);
    // To what its maker may write, as any link. To a file not there yet; through a directory; by a link of the user's own.
    for (const [target, name] of [["../.new", "new"], ["/home", "top"], ["/home/.ssh", "ssh"], ["/home/none", "none"]]) await link(target!, `home/w/${name}`);
    await link("w/rc", "home/mine", me);
    const wrote: Record<string, unknown> = {};
    for (const n of ["w/l", "w/new", "w/top/.rc", "w/top/w/ok", "w/ssh/id", "w/ssh/../.rc", "w/none", "mine"]) wrote[n] = await open(`home/${n}`, write | create);
    expect(wrote).toEqual({ "w/l": "ok", "w/new": "access", "w/top/.rc": "access", "w/top/w/ok": "ok", "w/ssh/id": "access", "w/ssh/../.rc": "access", "w/none": "ok", mine: "access" });
    // Moved, itself or its directory, to where it means something else: the mark goes with it.
    await link("../.rc", "home/w/d/x");
    expect([await open("home/w/d/x", write), await move("home/w/d", "home/d"), await open("home/d/x", write)]).toEqual(["noent", "ok", "access"]);
    // Names made and moved through one, and from a directory opened or entered through one.
    expect([say(await tree.createDirAt("home/w/ssh/d", 0o755, me)), await move("home/w/ok", "home/w/top/.profile", me), say(await tree.realPathAt!("home/w/top/", me)), say(await tree.realPathAt!("home/w/ssh/", me))]).toEqual(["access", "access", "access", "access"]);
    const top = (await tree.openAt("home/w/top", read | directory, 0, me)) as unknown as { value: FsDescriptorImpl };
    expect([say(await top.value.openAt(".rc", write, 0, me)), say(await top.value.openAt("w/ok", write, 0, me)), say(await top.value.openAt(".rc", read, 0, me))]).toEqual(["access", "ok", "ok"]);
    // What no confined program is shown is not read through one either.
    await link("/run/x", "home/w/run"); await link("/home/!Boot/snapshots/s", "home/w/snap");
    expect([await open("home/w/run", read), await open("home/w/snap", read)]).toEqual(["access", "access"]);
    // The user's own link is followed as ever, and a guest can neither move it nor name it again, to be followed elsewhere.
    await link("/home/.rc", "home/own", me);
    expect([await open("home/own", write), await move("home/own", "home/w/own"), say(await tree.linkAt!("home/own", "home/w/own", guest))]).toEqual(["ok", "xdev", "xdev"]);
    expect(await tree.lstatAt!("home/own", me)).toMatchObject({ value: { size: 9n, mode: 0o777 } });
  });

  it("has a filing system make a copy itself only within one mount; one that makes none, nosys", async () => {
    const asked: string[] = [];
    const copier = (name: string): ModuleDefinition => ({
      manifest: { title: name, version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:fs/fileswitch@0.3"] },
      async init(ctx) {
        const dir = { kind: "directory" as const, size: 0n, mtimeNs: 0n, mode: 0o755, ino: 1n, dev: 11n, nlink: 1 };
        const top: Partial<FsDescriptorImpl> = { statAt: () => ok(dir), copyAt: (from, to) => { asked.push(`${name} ${from} ${to}`); return ok(undefined); } };
        await (await ctx.lookup("ossys:fs/fileswitch@0.3")).registerAsync(name, top as never);
        return {};
      },
    });
    for (const name of ["cpa", "cpb"]) {
      expect((await kernel.install(copier(name))).ok).toBe(true);
      await root.createDirAtAsync(`home/${name}`, 0o755);
      expect(await fsw.mountAsync(`/home/${name}`, name, false)).toEqual({ ok: true, value: undefined });
    }
    expect(await root.copyAtAsync("home/cpa/x", "home/cpa/y")).toEqual({ ok: true, value: undefined });
    expect(await root.copyAtAsync("home/cpa/x", "home/cpb/y")).toEqual({ ok: false, error: "xdev" });
    expect(await root.copyAtAsync("home/d/f", "home/g")).toEqual({ ok: false, error: "nosys" });
    expect(asked).toEqual(["cpa x y"]);
  });

  it("keeps hard links on one volume, with a true link count", async () => {
    expect(await root.linkAtAsync("home/d/f", "home/hard")).toEqual({ ok: true, value: undefined });
    expect(await root.statAtAsync("home/d/f")).toMatchObject({ value: { nlink: 2 } });
    expect(await root.linkAtAsync("home/d/f", "tmp/h")).toEqual({ ok: false, error: "xdev" });
    expect(await root.linkAtAsync("home/d", "home/dd")).toEqual({ ok: false, error: "perm" });
    expect(await root.linkAtAsync("home/d/f", "home/hard")).toEqual({ ok: false, error: "exist" });
    // Through a link to the directory: the same volume, so it is allowed.
    expect(await root.linkAtAsync("home/dl/f", "home/hard2")).toEqual({ ok: true, value: undefined });
    // A link to a symbolic link is to the link itself.
    expect(await root.linkAtAsync("home/up", "home/up2")).toEqual({ ok: true, value: undefined });
    expect(await root.lstatAtAsync("home/up2")).toMatchObject({ value: { kind: "symlink", nlink: 2 } });
    // rename between two names of one file does nothing.
    expect(await root.renameAtAsync("home/hard", "home/hard2")).toEqual({ ok: true, value: undefined });
    expect(await kind("home/hard")).toBe("regular");
    const f = await root.openAtAsync("home/hard", read, 0);
    if (!f.ok) throw new Error(f.error);
    for (const name of ["home/d/f", "home/hard2"]) await root.unlinkAtAsync(name);
    expect(await f.value.statAsync()).toMatchObject({ value: { nlink: 1 } });
    await root.unlinkAtAsync("home/hard");
    // The last name gone, a file still open is still there to read, with no name.
    expect(await f.value.statAsync()).toMatchObject({ value: { nlink: 0 } });
    expect(new TextDecoder().decode(((await f.value.readAsync(10)) as { value: Uint8Array }).value)).toBe("f");
  });
});

describe("change events", () => {
  beforeEach(async () => {
    host = createTestHost();
    kernel = new Kernel(host);
    expect((await kernel.install(fileswitch, null, "/=rootfs /home=ramfs /tmp=tmpfs /sys=fixed,ro")).ok).toBe(true);
    expect((await kernel.install(memfs, null, "rootfs ramfs tmpfs")).ok).toBe(true);
    await kernel.install(fixedFs("Fixed", "x"));
    await kernel.install({
      manifest: { title: "User", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:fs/fileswitch@0.3"] },
      init: (ctx) => { client = ctx.client; return {}; },
    });
    fsw = await client.lookupAsync<FsFileswitch>("ossys:fs/fileswitch@0.3");
    const r = await fsw.rootAsync();
    if (!r.ok) throw new Error("no root");
    root = r.value;
    for (const d of ["home/d", "tmp/x", "tmp/x/y"]) await root.createDirAtAsync(d, 0o755);
    await root.symlinkAtAsync("d", "home/dl");
    await root.symlinkAtAsync("/tmp/x/y", "home/tx");
    const f = await root.openAtAsync("home/d/f", write | create, 0o644);
    if (f.ok) await f.value.dropAsync();
  });

  it("reports what changed to every watch on it and on its directory, across mounts and links", async () => {
    const watcher = await fsw.watcherAsync();
    const all = 0xfff & ~FsChangeKinds.access; // (every kind but reading)
    const add = async (path: string, kinds = all, options = 0) => { const r = await watcher.addWatchAsync(path, kinds, options); return r.ok ? r.value : r.error; };
    const names = Object.entries(FsChangeKinds);
    const fmt = (c: FsChange) => `${c.watch}:${names.filter(([, b]) => c.kinds & b).map(([n]) => n).join("|")}:${c.name}${c.isDir && c.name ? "/" : ""}`;
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    const take = async () => { await settle(); const r = await watcher.takeChangesAsync(1 << 16, false); return r.ok ? r.value : []; };
    const writeTo = async (path: string, flags: number = write) => { const f = await root.openAtAsync(path, flags, 0o644); if (!f.ok) throw new Error(f.error); await f.value.writeAsync(enc("x")); await f.value.dropAsync(); };
    const home = await add("home"), d = await add("home/d"), f = await add("home/d/f"), x = await add("home/tx/.."), sys = await add("sys");
    // The same object, however it is reached, is one watch; a link not followed is a watch of its own.
    expect(await add("home/dl")).toBe(d);
    expect(await add("home/dl", all, FsWatchOptions.noFollow)).not.toBe(d);
    expect(await add("home/d/f", all, FsWatchOptions.onlyDir)).toBe("notdir");
    expect(await add("home/nothing")).toBe("noent");
    await take();
    const table: [string, () => Promise<unknown>, string[]][] = [
      ["create", () => writeTo("home/n", write | create), [`${home}:create:n`, `${home}:open:n`, `${home}:modify:n`, `${home}:closeWrite:n`]],
      ["mkdir", () => root.createDirAtAsync("home/d/sub", 0o755), [`${d}:create:sub/`]],
      ["write", () => writeTo("home/d/f"), [`${f}:open:`, `${d}:open:f`, `${f}:modify:`, `${d}:modify:f`, `${f}:closeWrite:`, `${d}:closeWrite:f`]],
      ["rename", () => root.renameAtAsync("home/d/f", "home/g"), [`${d}:movedFrom:f`, `${home}:movedTo:g`, `${f}:moveSelf:`]],
      ["chmod", () => root.setModeAtAsync("home/g", 0o600), [`${f}:attrib:`, `${home}:attrib:g`]],
      ["unlink", () => root.unlinkAtAsync("home/g"), [`${home}:delete:g`, `${f}:attrib:`, `${f}:deleteSelf:`, `${f}:ignored:`]],
      ["rmdir", () => root.removeDirAtAsync("home/d/sub"), [`${d}:delete:sub/`]],
      ["another volume, through a link", () => root.createDirAtAsync("tmp/x/z", 0o755), [`${x}:create:z/`]],
      ["remove-watch", () => watcher.removeWatchAsync(d as number), [`${d}:ignored:`]],
      ["after it", () => root.createDirAtAsync("home/d/later", 0o755), []],
    ];
    for (const [what, act, want] of table) {
      await act();
      const got = await take();
      expect(got.map(fmt).sort(), what).toEqual([...want].sort());
      if (what === "rename") expect(new Set(got.filter((c) => c.kinds & (FsChangeKinds.movedFrom | FsChangeKinds.movedTo)).map((c) => c.cookie)).size).toBe(1);
    }
    // The image never changes: its watch succeeds and reports nothing. A oneshot watch reports once, then ends.
    expect(typeof sys).toBe("number");
    const one = await add("home/n", FsChangeKinds.modify, FsWatchOptions.oneshot);
    await writeTo("home/n");
    await writeTo("home/n");
    expect((await take()).map(fmt).filter((c) => c.startsWith(`${one}:`))).toEqual([`${one}:modify:`, `${one}:ignored:`]);
    // A file deleted while open goes when it is closed; a buffer too small for one change is EINVAL; a full queue says so once.
    const kept = await root.openAtAsync("home/n", read, 0);
    const w = await add("home/n", FsChangeKinds.deleteSelf);
    await root.unlinkAtAsync("home/n");
    expect((await take()).map(fmt).filter((c) => c.startsWith(`${w}:`))).toEqual([]);
    if (kept.ok) await kept.value.dropAsync();
    expect((await take()).map(fmt).filter((c) => c.startsWith(`${w}:`))).toEqual([`${w}:deleteSelf:`, `${w}:ignored:`]);
    await root.createDirAtAsync("home/longer-name", 0o755);
    await settle();
    expect(await watcher.takeChangesAsync(16, false)).toEqual({ ok: false, error: "inval" });
    const q = new ChangeQueue();
    for (let i = 0; i <= QUEUE_LIMIT + 5; i++) q.push({ watch: 1, kinds: FsChangeKinds.create, cookie: 0, name: `n${i}`, isDir: false });
    const drained = await q.take(1 << 30, false, {} as never);
    expect(drained.ok && drained.value.length).toBe(QUEUE_LIMIT + 1);
    expect(drained.ok && drained.value[QUEUE_LIMIT]).toMatchObject({ watch: -1, kinds: FsChangeKinds.overflow });
    await watcher.dropAsync();
  });
});
