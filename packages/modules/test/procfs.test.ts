// ProcFS: each file's format against the kernel's real state (the kernel runs here with a
// stand-in for the worker, so processes exist in its table but run nothing), and what a
// caller sees: `self` by caller, processes coming and going, read-only, sizes.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client, FsOpenFlags, interfaces, RingConn, RUN_WORD, runStamp, type FsDescriptor, type FsFileswitch, type FsStat, type KernelCore, type KernelProcess, type Stub, type SystemEnv } from "@ossys/abi";
import { Kernel } from "@ossys/kernel";
import { createTestHost, type TestHost } from "@ossys/kernel/testing";
import fileswitch from "../src/fileswitch.ts";
import memfs from "../src/memfs.ts";
import procfs, { controllingTerminals, formatStat } from "../src/procfs.ts";
import faulty from "./fixtures/faulty.ts";
import { moduleWorkers } from "../src/node/workers.ts";

// (module (import "wasi_snapshot_preview1" "proc_exit" (func (param i32))))
const WASI_BINARY = new Uint8Array([
  0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
  1, 5, 1, 0x60, 1, 0x7f, 0,
  2, 36, 1, 22, ...new TextEncoder().encode("wasi_snapshot_preview1"), 9, ...new TextEncoder().encode("proc_exit"), 0, 0,
]);

/** The fifty-two fields of /proc/<pid>/stat, in proc(5)'s order. */
const STAT_FIELDS = [
  "pid", "comm", "state", "ppid", "pgrp", "session", "tty_nr", "tpgid", "flags", "minflt", "cminflt", "majflt", "cmajflt", "utime", "stime", "cutime", "cstime",
  "priority", "nice", "num_threads", "itrealvalue", "starttime", "vsize", "rss", "rsslim", "startcode", "endcode", "startstack", "kstkesp", "kstkeip",
  "signal", "blocked", "sigignore", "sigcatch", "wchan", "nswap", "cnswap", "exit_signal", "processor", "rt_priority", "policy", "delayacct_blkio_ticks",
  "guest_time", "cguest_time", "start_data", "end_data", "start_brk", "arg_start", "arg_end", "env_start", "env_end", "exit_code",
] as const;

/** Parses a stat line the way proc(5) says to: the name is in parentheses, and may hold spaces and parentheses itself. */
function parseStat(line: string): Record<(typeof STAT_FIELDS)[number], string> {
  const open = line.indexOf("(");
  const close = line.lastIndexOf(")");
  const fields = [line.slice(0, open).trim(), line.slice(open, close + 1), ...line.slice(close + 1).trim().split(" ")];
  expect(fields).toHaveLength(STAT_FIELDS.length);
  return Object.fromEntries(STAT_FIELDS.map((name, i) => [name, fields[i]!])) as Record<(typeof STAT_FIELDS)[number], string>;
}

/** Lines of "Key:<tab>value" as /proc/<pid>/status and meminfo have them. */
const keyed = (text: string) => new Map(text.trim().split("\n").map((l) => [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 1).trim()] as const));

describe("ProcFS", () => {
  let host: TestHost;
  let kernel: Kernel;
  let module: Client;
  let procs: KernelProcess;
  let root: FsDescriptor;
  const children: { pid: number; client: Client; header: Int32Array }[] = [];

  async function spawn(args: string[], name = "/") {
    const pipe = await procs.pipeAsync();
    const stdio = [pipe[0], pipe[1], (await procs.pipeAsync())[1]];
    const dir = await (await module.lookupAsync<FsFileswitch>("ossys:fs/fileswitch@0.3")).rootAsync();
    if (!dir.ok) throw new Error("no root");
    const child = await procs.spawnAsync(WASI_BINARY, args, [], stdio, [{ name, dir: dir.value }]);
    if (!child.ok) throw new Error(`spawn failed: ${child.error}`);
    const { init } = host.started.at(-1)!;
    children.push({ pid: init.pid, client: new Client(new RingConn(init.sab), interfaces), header: new Int32Array(init.sab, 0, 8) });
    return children.at(-1)!;
  }

  /** Opens a path (from the root of the tree) as `who`, and reads the file to its end. */
  async function read(path: string, who: Client = module, dir?: FsDescriptor): Promise<string> {
    const opened = await (dir ?? (await rootOf(who))).openAtAsync(path, FsOpenFlags.read, 0);
    if (!opened.ok) return `!${opened.error}`;
    const chunks: Uint8Array[] = [];
    for (;;) {
      const r = await opened.value.readAsync(65536);
      if (!r.ok) return `!${r.error}`;
      if (r.value.length === 0) break;
      chunks.push(r.value);
    }
    await opened.value.dropAsync();
    return new TextDecoder().decode(new Uint8Array(chunks.flatMap((c) => [...c])));
  }
  async function rootOf(who: Client): Promise<FsDescriptor> {
    const r = await (await who.lookupAsync<FsFileswitch>("ossys:fs/fileswitch@0.3")).rootAsync();
    if (!r.ok) throw new Error("no root");
    return r.value;
  }
  const stat = async (path: string, who: Client = module): Promise<FsStat | string> => {
    const r = await (await rootOf(who)).statAtAsync(path);
    return r.ok ? r.value : r.error;
  };

  beforeEach(async () => {
    children.length = 0;
    host = createTestHost({ procfs, faulty });
    host.cpus = 3;
    // ProcFS has a worker of its own: a thread here.
    host.startModule = moduleWorkers(host.logs, undefined, undefined, { faulty: new URL("./fixtures/faulty.ts", import.meta.url) });
    kernel = new Kernel(host);
    await kernel.install(fileswitch, null, "/=ramfs /proc=procfs");
    await kernel.install(memfs, null, "ramfs=16m");
    expect(await kernel.load("procfs")).toMatchObject({ ok: true, value: { isolation: "worker" } });
    await kernel.install({
      manifest: { title: "Setup", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:fs/fileswitch@0.3", "ossys:kernel/process@0.2"] },
      init: (ctx) => { module = ctx.client; return {}; },
    });
    procs = await module.lookupAsync<KernelProcess>("ossys:kernel/process@0.2");
    root = await rootOf(module);
  });
  afterEach(async () => { kernel.moduleLimits.settledMs = 1e9; for (const title of ["ProcFS", "Faulty"]) await kernel.kill(title); });

  it("lists the fixed names and the processes that are alive, and a process that ends disappears", async () => {
    const a = await spawn(["/bin/bash", "-l"]);
    const b = await spawn(["/bin/ls", "/proc"]);
    const names = async () => {
      const dir = await root.openAtAsync("proc", FsOpenFlags.read | FsOpenFlags.directory, 0);
      if (!dir.ok) throw new Error(dir.error);
      const listed = await dir.value.readDirAsync();
      if (!listed.ok) throw new Error(listed.error);
      return listed.value;
    };
    expect((await names()).map((e) => e.name)).toEqual(["cpuinfo", "filesystems", "loadavg", "meminfo", "mounts", "stat", "uptime", "version", "kmsg", "tty", "net", "self", "thread-self", String(a.pid), String(b.pid)]);
    // /proc/net: the interfaces a program sees, loopback alone.
    expect(await read("proc/net/dev")).toMatch(/^ {4}lo: 0 /m);
    expect(await read("proc/net/if_inet6")).toBe("00000000000000000000000000000001 01 80 10 80       lo\n");
    expect((await names()).find((e) => e.name === String(a.pid))).toMatchObject({ kind: "directory" });
    expect(await read(`proc/${a.pid}/comm`)).toBe("bash\n");
    // A file open on a process that then ends reads as empty; a new open finds nothing.
    const open = await root.openAtAsync(`proc/${a.pid}/stat`, FsOpenFlags.read, 0);
    const dirOpen = await root.openAtAsync(`proc/${a.pid}`, FsOpenFlags.read | FsOpenFlags.directory, 0);
    if (!open.ok || !dirOpen.ok) throw new Error("open failed");
    expect(await procs.killAsync(a.pid, 9)).toMatchObject({ ok: true });
    expect((await names()).map((e) => e.name)).not.toContain(String(a.pid));
    expect(await read(`proc/${a.pid}/stat`)).toBe("!noent");
    expect(await stat(`proc/${a.pid}`)).toBe("noent");
    expect(await open.value.readAsync(4096)).toEqual({ ok: true, value: new Uint8Array(0) });
    expect(await dirOpen.value.readDirAsync()).toEqual({ ok: false, error: "noent" });
  });

  it("gives /proc/<pid>/stat with the fifty-two fields of proc(5) in place", async () => {
    const a = await spawn(["/bin/bash", "-l"]);
    const f = parseStat(await read(`proc/${a.pid}/stat`));
    expect(f).toMatchObject({
      pid: String(a.pid), comm: "(bash)", state: "S", ppid: "0", pgrp: String(a.pid), session: String(a.pid), tty_nr: "0", tpgid: "-1",
      num_threads: "1", itrealvalue: "0", vsize: "0", rss: "0", exit_signal: "17", exit_code: "0",
    });
    expect(Number(f.starttime)).toBeGreaterThanOrEqual(0);
    expect(Number(f.starttime)).toBeLessThan(500);
    // Running, stopped, memory and times show in their places.
    Atomics.store(a.header, RUN_WORD, runStamp());
    Atomics.store(a.header, 5, 3);
    expect(parseStat(await read(`proc/${a.pid}/stat`))).toMatchObject({ state: "R", vsize: String(3 * 65536), rss: "3" });
    Atomics.store(a.header, RUN_WORD, 0);
    await procs.killAsync(a.pid, 19); // SIGSTOP
    expect(parseStat(await read(`proc/${a.pid}/stat`)).state).toBe("T");
    // A name with spaces and parentheses cannot confuse a parser that looks for the last ")".
    const odd = formatStat({ pid: 7, ppid: 1, name: "a (b) c", memory: 0n, stopped: false, userTime: 250_000n, systemTime: 30_000n, started: 1000n, group: 7, session: 7, running: false, args: [], threads: 1 }, 0n);
    const g = parseStat(odd);
    expect(g).toMatchObject({ comm: "(a (b) c)", utime: "25", stime: "3", starttime: "100" });
    // The name is cut to fifteen bytes, as comm is on Linux.
    expect(parseStat(formatStat({ pid: 7, ppid: 1, name: "averyveryverylongname", memory: 0n, stopped: false, userTime: 0n, systemTime: 0n, started: 0n, group: 7, session: 7, running: false, args: [], threads: 1 }, 0n)).comm).toBe("(averyveryverylo)");
  });

  it("gives each process the terminal of its session as tty_nr, in the kernel's encoding, and its foreground group", () => {
    const p = (pid: number, group: number, session: number) => ({ pid, ppid: 1, name: "x", memory: 0n, stopped: false, userTime: 0n, systemTime: 0n, started: 0n, group, session, running: false, args: [], threads: 1 });
    const dev = (major: number, minor: number) => (BigInt(major) << 32n) | BigInt(minor);
    // bash 10 with a job 12 in front on /dev/pts/3; 20 took /dev/tty1 by TIOCSCTTY; 30 has none; /dev/pts/300 has no group in front.
    const procs = [p(10, 10, 10), p(12, 12, 10), p(20, 20, 20), p(30, 30, 30)];
    const ctty = controllingTerminals([
      { dev: dev(136, 3), path: "/dev/pts/3", foreground: 12, session: 0 },
      { dev: dev(4, 1), path: "/dev/tty1", foreground: 0, session: 20 },
      { dev: dev(136, 300), path: "/dev/pts/300", foreground: 0, session: 0 },
    ], procs);
    expect(Object.fromEntries(ctty)).toEqual({ 10: { ttyNr: 34819, tpgid: 12 }, 12: { ttyNr: 34819, tpgid: 12 }, 20: { ttyNr: 1025, tpgid: -1 } });
    expect(parseStat(formatStat(procs[0]!, 0n, ctty.get(10)))).toMatchObject({ tty_nr: "34819", tpgid: "12" });
    // A minor above 255 keeps its high bits from bit 20, as new_encode_dev does.
    expect(controllingTerminals([{ dev: dev(136, 300), path: "", foreground: 30, session: 0 }], procs).get(30)!.ttyNr).toBe((300 & 0xff) | (136 << 8) | (256 << 12));
  });

  it("gives status, statm, comm and cmdline", async () => {
    const a = await spawn(["/bin/bash", "-c", "echo hi"]);
    Atomics.store(a.header, 5, 2);
    const status = keyed(await read(`proc/${a.pid}/status`));
    expect(status.get("Name")).toBe("bash");
    expect(status.get("State")).toBe("S (sleeping)");
    expect(status.get("Pid")).toBe(String(a.pid));
    expect(status.get("PPid")).toBe("0");
    expect(status.get("Uid")).toBe("1000\t1000\t1000\t1000");
    expect(status.get("Threads")).toBe("1");
    expect(status.get("VmSize")).toBe("128 kB");
    expect(status.get("VmRSS")).toBe("128 kB");
    expect(await read(`proc/${a.pid}/statm`)).toBe("2 2 0 0 0 0 0\n");
    expect(await read(`proc/${a.pid}/cmdline`)).toBe("/bin/bash\0-c\0echo hi\0");
    // The kernel keeps no more than 4096 bytes of the command line.
    const long = await spawn(["/bin/echo", "x".repeat(3000), "y".repeat(3000)]);
    const cmdline = await read(`proc/${long.pid}/cmdline`);
    expect(cmdline.length).toBe(4096);
    expect(cmdline.startsWith(`/bin/echo\0${"x".repeat(3000)}\0y`)).toBe(true);
    // A script is named as the task list names it.
    const script = await spawn(["/bin/python", "/apps/!Edit/!Run.py"]);
    expect(await read(`proc/${script.pid}/comm`)).toBe("Edit\n");
  });

  it("resolves self by who asks, and not at all for a module", async () => {
    const a = await spawn(["/bin/bash"]);
    const b = await spawn(["/bin/cat"]);
    expect(parseStat(await read("proc/self/stat", a.client)).pid).toBe(String(a.pid));
    expect(parseStat(await read("proc/self/stat", b.client)).pid).toBe(String(b.pid));
    expect(await read("proc/thread-self/comm", b.client)).toBe("cat\n");
    expect(await read("proc/self/stat", module)).toBe("!noent");
    expect(await stat("proc/self", module)).toBe("noent");
    // As a directory standing in for the link; for a process it is that process's directory.
    expect(await stat("proc/self", a.client)).toMatchObject({ kind: "directory", ino: (await stat(`proc/${a.pid}`)) && (await stat(`proc/${a.pid}`) as FsStat).ino });
    const dir = await (await rootOf(a.client)).openAtAsync("proc/self", FsOpenFlags.read | FsOpenFlags.directory, 0);
    if (!dir.ok) throw new Error(dir.error);
    const listed = await dir.value.readDirAsync();
    expect(listed.ok && listed.value.map((e) => e.name)).toEqual(["cmdline", "comm", "mountinfo", "mounts", "stat", "statm", "status", "task"]);
    // Relative to a directory opened beforehand, too.
    const proc = await (await rootOf(a.client)).openAtAsync("proc", FsOpenFlags.read | FsOpenFlags.directory, 0);
    if (!proc.ok) throw new Error(proc.error);
    expect(parseStat(await read("self/stat", a.client, proc.value)).pid).toBe(String(a.pid));
  });

  it("is read-only, and its files and directories stat as Linux's do", async () => {
    const a = await spawn(["/bin/bash"]);
    const p = await root.openAtAsync("proc", FsOpenFlags.read | FsOpenFlags.directory, 0);
    if (!p.ok) throw new Error(p.error);
    expect(await root.openAtAsync("proc/uptime", FsOpenFlags.write, 0)).toEqual({ ok: false, error: "access" });
    expect(await root.openAtAsync(`proc/${a.pid}/stat`, FsOpenFlags.write | FsOpenFlags.truncate, 0)).toEqual({ ok: false, error: "access" });
    expect(await root.openAtAsync("proc/new", FsOpenFlags.write | FsOpenFlags.create, 0o644)).toEqual({ ok: false, error: "rofs" });
    expect(await root.openAtAsync("proc", FsOpenFlags.write, 0)).toEqual({ ok: false, error: "isdir" });
    expect(await root.unlinkAtAsync("proc/uptime")).toEqual({ ok: false, error: "rofs" });
    expect(await root.createDirAtAsync("proc/dir", 0o755)).toEqual({ ok: false, error: "rofs" });
    expect(await root.renameAtAsync("proc/uptime", "proc/up")).toEqual({ ok: false, error: "rofs" });
    // Size 0 with content, a distinct device, no write bit.
    for (const path of ["proc/uptime", "proc/meminfo", `proc/${a.pid}/stat`, `proc/${a.pid}/cmdline`]) {
      expect(await stat(path)).toMatchObject({ kind: "regular", size: 0n, mode: 0o444, dev: 5n });
    }
    expect(await stat("proc")).toMatchObject({ kind: "directory", mode: 0o555, dev: 5n });
    expect(await stat(`proc/${a.pid}`)).toMatchObject({ kind: "directory", mode: 0o555, dev: 5n });
    expect(await stat("proc/nothing")).toBe("noent");
    expect(await stat(`proc/${a.pid}/nothing`)).toBe("noent");
    expect(await stat(`proc/${a.pid}/stat/x`)).toBe("noent");
    // Inodes differ between files, and the file's own stat agrees with stat-at.
    const inos = new Set<bigint>();
    for (const path of ["proc", "proc/uptime", "proc/stat", `proc/${a.pid}`, `proc/${a.pid}/stat`, `proc/${a.pid}/status`]) inos.add((await stat(path) as FsStat).ino);
    expect(inos.size).toBe(6);
    const f = await root.openAtAsync("proc/uptime", FsOpenFlags.read, 0);
    if (!f.ok) throw new Error(f.error);
    expect(await f.value.statAsync()).toMatchObject({ ok: true, value: { size: 0n, mode: 0o444, dev: 5n } });
    expect(await f.value.writeAsync(new Uint8Array(1))).toEqual({ ok: false, error: "access" });
    // stat-fs answers for a filing system of type proc, with nothing counted.
    expect(await p.value.statFsAsync()).toEqual({
      ok: true, value: { fsType: "proc", label: "proc", dev: 5n, blockSize: 4096, blocks: 0n, free: 0n, available: 0n, files: 0n, filesFree: 0n, nameMax: 255, readOnly: false },
    });
  });

  it("gives uptime, loadavg, stat, meminfo, cpuinfo and version from the kernel's own figures", async () => {
    const a = await spawn(["/bin/bash"]);
    Atomics.store(a.header, 5, 4); // four pages held by the process
    Atomics.store(a.header, RUN_WORD, runStamp());
    await new Promise((r) => setTimeout(r, 40));
    const up = (await read("proc/uptime")).trim().split(" ").map(Number);
    expect(up).toHaveLength(2);
    expect(up[0]).toBeGreaterThanOrEqual(0);
    expect(up[0]).toBeLessThan(60);
    // Idle is the processors' time (three of them) less what was used.
    expect(up[1]).toBeGreaterThanOrEqual(up[0]! * 2 - 0.02);
    expect(up[1]).toBeLessThanOrEqual(up[0]! * 3 + 0.01);
    expect(await read("proc/uptime")).toMatch(/^\d+\.\d\d \d+\.\d\d\n$/);

    const load = (await read("proc/loadavg")).trim().split(" ");
    expect(load).toHaveLength(5);
    expect(load.slice(0, 3).every((n) => /^\d+\.\d\d$/.test(n))).toBe(true);
    expect(load[3]).toBe("1/1");
    expect(load[4]).toBe(String(a.pid));

    const lines = (await read("proc/stat")).trim().split("\n");
    expect(lines[0]).toMatch(/^cpu {2}\d+ 0 \d+ \d+ 0 0 0 0 0 0$/);
    const rest = new Map(lines.slice(1).map((l) => l.split(" ") as [string, string]));
    expect(Number(rest.get("btime"))).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
    expect(Number(rest.get("btime"))).toBeGreaterThan(Date.now() / 1000 - 60);
    expect(rest.get("processes")).toBe(String(a.pid - 1));
    expect(rest.get("procs_running")).toBe("1");

    // The total is sysinfo's 1 GiB; what is free is that less what processes hold.
    const mem = keyed(await read("proc/meminfo"));
    expect(mem.get("MemTotal")).toBe("1048576 kB");
    expect(mem.get("MemFree")).toBe(`${(1073741824 - 4 * 65536) / 1024} kB`);
    expect(mem.get("MemAvailable")).toBe(mem.get("MemFree"));
    expect(mem.get("SwapTotal")).toBe("0 kB");
    expect([...mem.keys()]).toEqual(["MemTotal", "MemFree", "MemAvailable", "Buffers", "Cached", "Shmem", "SwapTotal", "SwapFree"]);

    expect(await read("proc/cpuinfo")).toBe("processor\t: 0\nmodel name\t: WebAssembly (browser)\n\nprocessor\t: 1\nmodel name\t: WebAssembly (browser)\n\nprocessor\t: 2\nmodel name\t: WebAssembly (browser)\n");
    expect(await read("proc/version")).toMatch(/^OSSys version 0\.7\.21 \(ossys@browser\) \(wasm32\) #1 [A-Z][a-z]{2}, \d\d [A-Z][a-z]{2} \d{4} [\d:]{8} GMT\n$/);
  });

  it("gives the kernel's log as kmsg, as dmesg prints it with the level first", async () => {
    kernel.note("Tester", "a line\nand its second", 4);
    const text = await read("proc/kmsg");
    // (From the kernel's first line, and every module loaded.)
    expect(text).toMatch(/^<5>\[ {4}0\.\d{6}\] Kernel: OSSys \S+, kernel 0\.7\.21, /);
    expect(text).toMatch(/^<6>\[ *\d+\.\d{6}\] Kernel: loaded ProcFS \S+ \(in a worker of its own\)$/m);
    expect(text).toMatch(/^<4>\[ *\d+\.\d{6}\] Tester: a line\n<4>\[ *\d+\.\d{6}\] Tester: and its second\n$/m);
  });

  it("gives the mount table as mounts and as mountinfo, with the device numbers stat gives", async () => {
    const mounts = await read("proc/mounts");
    expect(mounts).toBe("ramfs / memfs rw,nosuid 0 0\nproc /proc proc rw,nosuid 0 0\n");
    // The same text as /etc/mtab would have, and for any process.
    const a = await spawn(["/bin/bash"]);
    expect(await read("proc/self/mounts", a.client)).toBe(mounts);
    const info = await read("proc/self/mountinfo", a.client);
    // id parent major:minor root mount-point options - type source super-options
    const dev = ((await root.statFsAsync()) as { ok: true; value: { dev: bigint } }).value.dev;
    const lines = info.trim().split("\n").map((l) => l.split(" "));
    expect(lines).toEqual([
      ["1", "1", `${dev >> 32n}:${dev & 0xffffffffn}`, "/", "/", "rw,nosuid", "-", "memfs", "ramfs", "rw"],
      ["2", "1", "0:5", "/", "/proc", "rw,nosuid", "-", "proc", "proc", "rw"],
    ]);
    expect(await read("proc/filesystems")).toBe("nodev\tmemfs\nnodev\tproc\n");
  });

  // ---- The mechanism, with a test module that answers, hangs or crashes on request ----

  /** Someone who uses the test module's interface. */
  async function user(): Promise<SystemEnv> {
    let client!: Client;
    await kernel.kill("User");
    await kernel.install({
      manifest: { title: "User", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:system/env@1"] },
      init: (ctx) => { client = ctx.client; return {}; },
    });
    return client.lookupAsync<SystemEnv>("ossys:system/env@1");
  }
  const until = async (what: () => boolean | Promise<boolean>) => { for (let i = 0; !(await what()); i++) { if (i > 400) throw new Error("it never happened"); await new Promise((r) => setTimeout(r, 5)); } };

  it("runs a module in a worker of its own as any other: exports, calls out, commands, events, areas, kill", async () => {
    expect(await kernel.load("faulty", "refuse")).toEqual({ ok: false, error: "failed" });
    expect(await kernel.load("faulty", "some args")).toMatchObject({ ok: true, value: { title: "Faulty", isolation: "worker" } });
    const env = await user();
    expect(await env.getAsync("abc")).toBe("ABC");
    expect(await env.getAsync("who")).toBe("module User");
    expect(await env.getAsync("modules")).toBe("true");
    expect(await env.allAsync()).toEqual([["args", "some args"]]);
    await expect(env.getAsync("throw")).rejects.toThrow("fault: thrown on purpose");
    let shown = "";
    expect(await kernel.runCommand("faulty said back", { write: async (t) => { shown += t; } })).toEqual({ ok: true, value: 3 });
    expect(shown).toBe("said back\n");
    expect(await kernel.areas()).toContainEqual({ module: "Faulty", name: "nothing", bytes: 7n });
    await kernel.publish("test:event", new Uint8Array(2));
    expect(await env.getAsync("heard")).toBe("test:event 2");
    // A wait in the module ends when the kernel says its caller has given the call up (here, core.first timing out).
    const client = (env as unknown as Stub).client;
    expect(await client.core<KernelCore>().firstAsync([client.prepare(env as unknown as Stub, "get", ["until told"]).call], 20)).toEqual({ ok: true, value: undefined });
    await until(async () => (await env.getAsync("told")) === "true");
    expect(await kernel.kill("Faulty")).toEqual({ ok: true, value: undefined });
    await expect(env.getAsync("abc")).rejects.toThrow("revoked");
  });

  it("ends one that hangs or crashes, answers its callers at once, and goes on serving everything else", async () => {
    kernel.moduleLimits.hungMs = 150;
    for (const fault of ["hang", "crash"]) {
      expect((await kernel.load("faulty")).ok).toBe(true);
      const env = await user();
      const waiting = env.getAsync("wait").catch((e: Error) => e.message);
      const began = performance.now();
      await expect(env.getAsync(fault)).rejects.toThrow("revoked");
      expect(await waiting).toBe("revoked");
      // (A crash is known at once; a hang when three questions in a row have each lain untaken for the limit.)
      expect(performance.now() - began).toBeLessThan(fault === "hang" ? 3000 : 500);
      const again = performance.now();
      await expect(env.getAsync("abc")).rejects.toThrow("revoked");
      expect(performance.now() - again).toBeLessThan(20);
      await until(() => !kernel.enumerate().some((m) => m.title === "Faulty"));
      expect(host.logs.join("\n")).toMatch(fault === "hang" ? /module Faulty: took no call for 450 ms/ : /module Faulty: crashed on purpose/);
      // The kernel, an in-kernel module and the other module in a worker all still answer.
      expect(await read("proc/uptime")).toMatch(/^\d+\.\d\d /);
    }
  });

  it("loads again one that dies after it had settled, and it takes its filing system back", async () => {
    kernel.moduleLimits.settledMs = 0;
    const start = host.startModule!;
    let crash!: (why: string) => void;
    host.startModule = (init, onCrash) => { crash = onCrash; return start(init, onCrash); };
    await kernel.reinit("ProcFS");
    const held = await root.openAtAsync("proc/uptime", FsOpenFlags.read, 0);
    if (!held.ok) throw new Error(held.error);
    crash("the test says it died");
    await expect(held.value.readAsync(100)).rejects.toThrow("revoked");
    await until(async () => /^\d+\.\d\d /.test(await read("proc/uptime").catch(() => "")));
    expect(kernel.enumerate().filter((m) => m.title === "ProcFS")).toHaveLength(1);
  });
});
