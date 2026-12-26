// ProcFS: the kernel's state as files, in the layout Linux's /proc has and programs parse.
// Every file is made up when it is read, from what the kernel says
// then: nothing is kept, so nothing is stale, and nothing is filled in that is not known.
// A figure the kernel does not have is 0 (or absent, where a file allows that).
//
// The tree is read-only. Files have size 0, as on Linux: read until end of file.
//
//   file                       where it comes from
//   /proc/uptime               process.stats: uptime; idle is uptime times the processors, less the time used
//   /proc/loadavg              process.stats: load; running/total from process.list; last pid from process.stats
//   /proc/stat                 process.stats: one `cpu` line (user = every process's time, system = the kernel's
//                              own, idle = the rest) in 1/100 s; btime; processes (pids given out); procs_running
//   /proc/meminfo              process.stats: memory held by processes; the total is the nominal 1 GiB that
//                              sysinfo() also reports (a tab is not told the machine's memory)
//   /proc/cpuinfo              the host: one block per processor the browser reports (hardwareConcurrency)
//   /proc/version              modules.enumerate (the Kernel's version) and process.stats (boot time)
//   /proc/filesystems          the kinds of filing system that are mounted
//   /proc/mounts               FileSwitch's mount table (the same text as /etc/mtab: mounttable.ts)
//   /proc/kmsg                 modules.messages: the kernel's log, all of it, as dmesg shows it with
//                              Linux's level prefix ("<6>[    1.234567] Net: ..."). Not a consuming read as on Linux:
//                              every reader is given the whole ring
//   /proc/tty/drivers          the terminals' device numbers by name, as Linux lists them: how ps names a tty_nr
//   /proc/net/dev, if_inet6,   the network interfaces as a program sees them (the POSIX personality's netlink and
//   /proc/net/route            SIOCGIF* answer the same): loopback alone, its counters 0 (nothing counts them), and no
//                              routes (what leaves OSSys goes through the Net module, not a routing table)
//   /proc/<pid>/stat           process.list: pid, name, state, ppid, group, session, times, start time, memory;
//                              tty_nr and tpgid from the io interface `terminals`: a terminal belongs to the session
//                              that took it (TIOCSCTTY), or else to its foreground group's session
//   /proc/<pid>/statm          process.list: memory, in pages
//   /proc/<pid>/status         process.list
//   /proc/<pid>/cmdline        process.list: the arguments the kernel keeps, NUL-separated (cut at 4096 bytes)
//   /proc/<pid>/comm           process.list: the task's name (a script by its own name, as in the task list)
//   /proc/<pid>/mounts         as /proc/mounts
//   /proc/<pid>/mountinfo      FileSwitch's mount table with real device numbers, in proc(5)'s layout
//   /proc/<pid>/task/<tid>/    process.list-threads (kernel 0.7.0): a directory per thread, named by its id (the first
//                              thread's is the pid), with stat, status, comm, statm and cmdline as the process's but for
//                              the thread's own id, name (prctl PR_SET_NAME, pthread_setname_np; else the process's),
//                              state and processor time (each thread's worker counts its own). System time is the
//                              process's, all given to its first thread: the kernel counts it by process. A named first
//                              thread names the process (comm, stat, status), as on Linux
//   /proc/self, thread-self    the caller's own pid, which FileSwitch puts in place of the name (there are no
//                              symbolic links); to any other caller the names do not exist
//
// Not here, because the kernel does not know them (they live in a process's own worker): cwd, exe and fd,
// which the POSIX personality answers itself for the process that asks about itself; nor /proc/net/tcp, udp and unix,
// whose sockets are kept in processes' workers too. Not here because
// nothing reads them or they cannot be filled truthfully: environ, maps, io, /proc/sys, interrupts; nor
// /proc/<tid> for a thread other than the first (only under task/).
import { err, FsOpenFlags, ok, type FsDescriptor, type FsDescriptorImpl, type FsDirEntry, type FsErrno, type FsFsStat, type FsStat, type IoTerminalInfo, type IoTerminals, type KernelProcessInfo, type KernelThreadInfo, type Result } from "@ossys/abi";
import type { ModuleDefinition } from "@ossys/kernel";
import { formatMountinfo, formatMtab, type MountRow } from "./mounttable.ts";

/** ProcFS's device number (the image is 2, DevFS 3, OPFS 4, MemFS volumes 16 and up). */
const DEV = 5n;
/** sysinfo() reports the same total (posix.ts): a nominal 1 GiB. */
const TOTAL_MEMORY = 1 << 30;
/** The size of a page for sysconf(_SC_PAGESIZE): one WebAssembly page. */
const PAGE = 65536;
/** The clock ticks a second (sysconf(_SC_CLK_TCK)). */
const TICK_US = 10_000;
/** Linux's limit on a process's name. */
const COMM_MAX = 15;

const WRITING = FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate | FsOpenFlags.append;
const utf8 = new TextEncoder();

/** The files at the top, in the order a listing shows them, and each one's inode. */
// (New names go at the end: a file's inode number is its place in this list.)
const SYSTEM = ["cpuinfo", "filesystems", "loadavg", "meminfo", "mounts", "stat", "uptime", "version", "kmsg"] as const;
/** What is in each process's directory. */
const PER_PROCESS = ["cmdline", "comm", "mountinfo", "mounts", "stat", "statm", "status"] as const;
/** What is in each thread's directory, /proc/<pid>/task/<tid>. */
const PER_TASK = ["cmdline", "comm", "stat", "statm", "status"] as const;
/** Names that stand for the caller's own process (see FileSwitch). */
const SELF = ["self", "thread-self"];

const ROOT_INO = 1n;
/** /proc/tty and /proc/tty/drivers. */
const TTY_DIR_INO = 0x30n, DRIVERS_INO = 0x31n;
/** The ProcDir that stands for /proc/tty. */
const TTY_DIR = -1;
/** /proc/net and its files (see the top). */
const NET_DIR_INO = 0x40n;
const NET = ["dev", "if_inet6", "route"] as const;
const NET_DIR = -2;
const NET_FILES: Record<(typeof NET)[number], string> = {
  dev: "Inter-|   Receive                                                |  Transmit\n" +
    " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n" +
    "    lo: " + Array(16).fill("0").join(" ") + "\n",
  if_inet6: "00000000000000000000000000000001 01 80 10 80       lo\n",
  route: "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n",
};
/** /proc/tty/drivers: the console, the desktop's terminal windows (/dev/ttyN) and the pseudo-terminals. */
const DRIVERS = [
  ["/dev/tty", "/dev/tty", 5, "0", "system:/dev/tty"], ["/dev/console", "/dev/console", 5, "1", "system:console"],
  ["/dev/ptmx", "/dev/ptmx", 5, "2", "system"], ["unknown", "/dev/tty", 4, "1-1048575", "console"], ["pty_slave", "/dev/pts", 136, "0-1048575", "pty:slave"],
].map(([a, b, major, minors, kind]) => `${String(a).padEnd(20)} ${String(b).padEnd(8)} ${String(major).padStart(3)} ${String(minors).padStart(7)} ${kind}\n`).join("");
const systemIno = (name: string) => (name === "tty/drivers" ? DRIVERS_INO : name.startsWith("net/") ? NET_DIR_INO + 1n + BigInt(NET.indexOf(name.slice(4) as never)) : BigInt(2 + SYSTEM.indexOf(name as never)));
const selfIno = (name: string) => BigInt(0x20 + SELF.indexOf(name));
const pidIno = (pid: number, name?: string) => 0x1000n + (BigInt(pid) << 4n) + (name === undefined ? 0n : name === "task" ? 0xfn : BigInt(1 + PER_PROCESS.indexOf(name as never)));
const taskIno = (tid: number, name?: string) => 0x1_0000_0000n + (BigInt(tid) << 4n) + (name === undefined ? 0n : BigInt(1 + PER_TASK.indexOf(name as never)));

const statFs = (): Result<FsFsStat, FsErrno> => ok({ fsType: "proc", label: "proc", dev: DEV, blockSize: 4096, blocks: 0n, free: 0n, available: 0n, files: 0n, filesFree: 0n, nameMax: 255, readOnly: false });
const dirStat = (ino: bigint, mtimeNs = 0n): FsStat => ({ kind: "directory", size: 0n, mtimeNs, mode: 0o555, ino, dev: DEV, nlink: 1 });
const fileStat = (ino: bigint): FsStat => ({ kind: "regular", size: 0n, mtimeNs: BigInt(Date.now()) * 1_000_000n, mode: 0o444, ino, dev: DEV, nlink: 1 });

/** What the kernel says about a process, in ticks and pages. */
const comm = (p: KernelProcessInfo) => utf8.encode(p.name).length <= COMM_MAX ? p.name : new TextDecoder().decode(utf8.encode(p.name).subarray(0, COMM_MAX)).replace(/�$/, "");
const kb = (bytes: number | bigint) => Number(bytes) / 1024;

/** The pieces ProcFS formats, as the kernel gave them. */
interface Snapshot {
  procs: KernelProcessInfo[];
  stats: { bootTime: bigint; uptime: bigint; kernelTime: bigint; userTime: bigint; load: [number, number, number]; processes: number; memory: bigint; lastPid: number };
  cpus: number;
}

/** A process's controlling terminal, as stat's tty_nr and tpgid have it. */
export interface Ctty { ttyNr: number; tpgid: number }

/**
 * Each process's controlling terminal: the terminal its session took (TIOCSCTTY), or else whose
 * foreground group is in its session. tty_nr is the device number in the kernel's encoding (the
 * minor's low byte, the major above it, the minor's other bits from bit 20), as ps decodes it.
 */
export function controllingTerminals(terminals: IoTerminalInfo[], procs: KernelProcessInfo[]): Map<number, Ctty> {
  const sessionOfGroup = new Map(procs.map((p) => [p.group, p.session]));
  const bySession = new Map<number, Ctty>();
  for (const t of terminals) {
    const session = t.session || sessionOfGroup.get(t.foreground) || 0;
    if (!session || bySession.has(session)) continue;
    const major = Number(t.dev >> 32n), minor = Number(t.dev & 0xffffffffn);
    bySession.set(session, { ttyNr: ((minor & 0xff) | ((major & 0xfff) << 8) | ((minor & ~0xff) << 12)) >>> 0, tpgid: t.foreground || -1 });
  }
  return new Map(procs.flatMap((p) => { const c = bySession.get(p.session); return c ? [[p.pid, c] as const] : []; }));
}

/** /proc/<pid>/stat: the fifty-two fields of proc(5), in order. */
export function formatStat(p: KernelProcessInfo, bootTime: bigint, ctty?: Ctty): string {
  const ticks = (us: bigint) => Math.floor(Number(us) / TICK_US);
  const state = p.stopped ? "T" : p.running ? "R" : "S";
  const start = Math.max(0, Math.floor(Number(BigInt(p.started) - bootTime) / 10));
  const fields: (string | number)[] = [
    p.pid, `(${comm(p)})`, state, p.ppid, p.group, p.session,
    ctty?.ttyNr ?? 0, ctty?.tpgid ?? -1, 0, // tty_nr, tpgid, flags
    0, 0, 0, 0, // minflt, cminflt, majflt, cmajflt
    ticks(p.userTime), ticks(p.systemTime), 0, 0, // utime, stime, cutime, cstime
    20, 0, p.threads || 1, 0, start, // priority, nice, num_threads, itrealvalue, starttime
    String(p.memory), Math.floor(Number(p.memory) / PAGE), "18446744073709551615", // vsize, rss (pages), rsslim (none)
    0, 0, 0, 0, 0, // startcode, endcode, startstack, kstkesp, kstkeip
    0, 0, 0, 0, // signal, blocked, sigignore, sigcatch
    0, 0, 0, // wchan, nswap, cnswap
    17, 0, 0, 0, 0, 0, 0, // exit_signal (SIGCHLD), processor, rt_priority, policy, delayacct_blkio_ticks, guest_time, cguest_time
    0, 0, 0, 0, 0, 0, 0, 0, // start_data, end_data, start_brk, arg_start, arg_end, env_start, env_end, exit_code
  ];
  return `${fields.join(" ")}\n`;
}

function formatStatus(p: KernelProcessInfo, uid: number, gid: number, tgid = p.pid): string {
  const state = p.stopped ? "T (stopped)" : p.running ? "R (running)" : "S (sleeping)";
  const lines = [
    `Name:\t${comm(p)}`, `State:\t${state}`, `Tgid:\t${tgid}`, `Pid:\t${p.pid}`, `PPid:\t${p.ppid}`, "TracerPid:\t0",
    `Uid:\t${uid}\t${uid}\t${uid}\t${uid}`, `Gid:\t${gid}\t${gid}\t${gid}\t${gid}`,
  ];
  if (p.memory > 0n) lines.push(`VmSize:\t${Math.ceil(kb(p.memory))} kB`, `VmRSS:\t${Math.ceil(kb(p.memory))} kB`);
  lines.push(`Threads:\t${p.threads || 1}`);
  return `${lines.join("\n")}\n`;
}

/**
 * A process as one of its threads shows it in /proc/<pid>/task/<tid> (or, `t` its first thread, the
 * process itself with that thread's name): the thread's id, name, state and time.
 */
export function asThread(p: KernelProcessInfo, t: KernelThreadInfo, whole = false): KernelProcessInfo {
  const name = t.name || p.name;
  if (whole) return { ...p, name };
  return { ...p, pid: t.tid, name, userTime: t.userTime, systemTime: t.tid === p.pid ? p.systemTime : 0n, running: t.running, started: t.started };
}

const centi = (seconds: number) => seconds.toFixed(2);

function formatSystem(name: string, { procs, stats, cpus }: Snapshot, extra: { version: string; mounts: MountRow[]; shared: number }): string | null {
  const busy = Number(stats.userTime + stats.kernelTime) / 1e6;
  const seconds = Number(stats.uptime) / 1e6;
  switch (name) {
    case "uptime": return `${centi(seconds)} ${centi(Math.max(0, seconds * cpus - busy))}\n`;
    case "loadavg": {
      const [a, b, c] = stats.load.map((l) => centi(l / 65536));
      return `${a} ${b} ${c} ${procs.filter((p) => p.running).length}/${procs.length} ${stats.lastPid}\n`;
    }
    case "stat": {
      const ticks = (us: bigint) => Math.floor(Number(us) / TICK_US);
      const idle = Math.max(0, Math.floor((Number(stats.uptime) * cpus - Number(stats.userTime + stats.kernelTime)) / TICK_US));
      return [
        `cpu  ${ticks(stats.userTime)} 0 ${ticks(stats.kernelTime)} ${idle} 0 0 0 0 0 0`,
        `btime ${Number(stats.bootTime / 1000n)}`,
        // Pids start at 2, so this many have been given out.
        `processes ${Math.max(0, stats.lastPid - 1)}`,
        `procs_running ${procs.filter((p) => p.running).length}`,
        "procs_blocked 0",
      ].join("\n") + "\n";
    }
    case "meminfo": {
      // (Shmem: what modules hold in memory for everyone, the RAM discs above all, as tmpfs counts on Linux.)
      // (Shmem no more than the total, as sysinfo() says it: the RAM discs may hold more than the nominal 1 GiB.)
      const shared = Math.min(TOTAL_MEMORY, extra.shared);
      const free = Math.max(0, TOTAL_MEMORY - Number(stats.memory) - shared);
      const line = (key: string, value: number) => `${`${key}:`.padEnd(15)}${String(Math.floor(value / 1024)).padStart(8)} kB`;
      return [
        line("MemTotal", TOTAL_MEMORY), line("MemFree", free), line("MemAvailable", free), line("Buffers", 0), line("Cached", shared), line("Shmem", shared),
        line("SwapTotal", 0), line("SwapFree", 0),
      ].join("\n") + "\n";
    }
    case "cpuinfo": return Array.from({ length: cpus }, (_, i) => `processor\t: ${i}\nmodel name\t: WebAssembly (browser)\n`).join("\n");
    case "version": return `${extra.version}\n`;
    case "filesystems": return [...new Set(["proc", ...extra.mounts.map((m) => m.fsType)])].sort().map((t) => `nodev\t${t}\n`).join("");
    case "mounts": return formatMtab(extra.mounts);
    case "tty/drivers": return DRIVERS;
    default: return null;
  }
}

/** A file whose contents are made up when it is read from the start, and then held while it is read through. */
class ProcFile implements FsDescriptorImpl {
  readonly #make: () => Promise<string | null>;
  readonly #ino: bigint;
  #data: Uint8Array | null = null;
  #pos = 0;

  constructor(ino: bigint, make: () => Promise<string | null>) {
    this.#ino = ino;
    this.#make = make;
  }

  /** What the file says now, if what it describes is still there. A process that has gone reads as an empty file. */
  async #fill(): Promise<void> {
    const text = await this.#make();
    this.#data = text === null ? new Uint8Array(0) : utf8.encode(text);
  }

  async read(len: number): Promise<Result<Uint8Array, FsErrno>> {
    if (this.#pos === 0 || !this.#data) await this.#fill();
    const out = this.#data!.slice(this.#pos, this.#pos + len);
    this.#pos += out.length;
    return ok(out);
  }
  async seek(offset: bigint, whence: "set" | "cur" | "end"): Promise<Result<bigint, FsErrno>> {
    if (whence === "end" && !this.#data) await this.#fill();
    const to = (whence === "set" ? 0n : whence === "cur" ? BigInt(this.#pos) : BigInt(this.#data!.length)) + offset;
    if (to < 0n) return err("inval");
    this.#pos = Number(to);
    return ok(to);
  }
  stat() { return ok(fileStat(this.#ino)); }
  statFs() { return statFs(); }
  write() { return err("access" as const); }
  setSize() { return err("access" as const); }
  readDir() { return err("notdir" as const); }
  openAt() { return err("notdir" as const); }
  statAt() { return err("notdir" as const); }
  createDirAt() { return err("notdir" as const); }
  unlinkAt() { return err("notdir" as const); }
  removeDirAt() { return err("notdir" as const); }
  renameAt() { return err("notdir" as const); }
  setTimeAt() { return err("notdir" as const); }
  setModeAt() { return err("notdir" as const); }
  waitReadable() { return ok(true); }
  getTerminal() { return err("notty" as const); }
  setTerminal() { return err("notty" as const); }
}

/** The kernel's log as dmesg prints it, with each line's level first: "<6>[    1.234567] Net: relay connected". */
export function formatMessages(entries: { timeUs: bigint; level: number; source: string; text: string }[]): string {
  return entries.map((e) => {
    const s = `${e.timeUs / 1_000_000n}`.padStart(5) + "." + `${e.timeUs % 1_000_000n}`.padStart(6, "0");
    return e.text.split("\n").map((line) => `<${e.level}>[${s}] ${e.source}: ${line}\n`).join("");
  }).join("");
}

export default {
  manifest: {
    // In a worker of its own: it is read-only, small and on no hot path, and nothing in it need be able to stop the kernel.
    title: "ProcFS", version: "0.6.0", kind: "js", entry: "modules/procfs", isolation: "worker",
    exports: [], imports: ["ossys:fs/fileswitch@0.3", "ossys:kernel/process@0.7", "ossys:kernel/modules@0.6"], optional: ["ossys:io/terminals@0.2"],
  },
  async init(ctx, args = "") {
    // Every process runs as the user of OSSys: `user=<name>:<uid>:<gid>` in the boot arguments; 1000 without.
    const ids = /(?:^|\s)user=[^:\s]+:(\d+):(\d+)/.exec(args);
    const uid = ids ? Number(ids[1]) : 1000, gid = ids ? Number(ids[2]) : 1000;
    const fileswitch = await ctx.lookup("ossys:fs/fileswitch@0.3");
    const procs = await ctx.lookup("ossys:kernel/process@0.7");
    const modules = await ctx.lookup("ossys:kernel/modules@0.6");
    /** The terminals (the Console module's list), looked up when first wanted: none without it. */
    let terminals: Promise<IoTerminals | null> | null = null;
    const terminalList = async (): Promise<IoTerminalInfo[]> => {
      terminals ??= (ctx.lookup("ossys:io/terminals@0.2") as Promise<IoTerminals>).catch(() => null);
      const t = await terminals;
      if (!t) return [];
      try { return await t.listAsync(); } catch { terminals = null; return []; }
    };
    const cpus = () => Math.max(1, Math.floor(ctx.host.cpus ?? (globalThis.navigator as { hardwareConcurrency?: number } | undefined)?.hardwareConcurrency ?? 1));

    const snapshot = async (): Promise<Snapshot> => {
      const [list, stats] = await Promise.all([procs.listAsync(), procs.statsAsync()]);
      return { procs: list, stats, cpus: cpus() };
    };

    /** The mounts that are in place, as FileSwitch has them (those whose filing system is loaded), with their device numbers. */
    const mountRows = async (): Promise<MountRow[]> => {
      const mounts = await fileswitch.mountsAsync();
      const root = await fileswitch.rootAsync();
      if (!root.ok) return [];
      const rows: (MountRow & { filesystem: string })[] = [];
      for (const m of mounts) {
        const dir = await root.value.openAtAsync(m.path.slice(1) || ".", FsOpenFlags.read | FsOpenFlags.directory, 0);
        if (!dir.ok) continue;
        const info = await dir.value.statFsAsync();
        await dir.value.dropAsync().catch(() => {});
        if (!info.ok || info.value.fsType === "fileswitch") continue;
        // A mount whose filing system is not loaded answers with whatever lies beneath it: skip it.
        const under = rows.filter((r) => m.path.startsWith(r.path === "/" ? "/" : `${r.path}/`)).pop();
        if (under && under.dev === info.value.dev && under.filesystem !== m.filesystem) continue;
        rows.push({ path: m.path, filesystem: m.filesystem, label: info.value.label, fsType: info.value.fsType, readOnly: m.readOnly || info.value.readOnly, dev: info.value.dev });
      }
      return rows;
    };

    const version = async (stats: Snapshot["stats"]): Promise<string> => {
      const kernel = (await modules.enumerateAsync()).find((m) => m.title === "Kernel");
      const v = kernel?.version ?? "0";
      return `OSSys version ${v} (ossys@browser) (wasm32) #1 ${new Date(Number(stats.bootTime)).toUTCString()}`;
    };

    /** The pid a name stands for, if it is a pid that is alive. */
    const pidOf = (name: string, list: KernelProcessInfo[]): KernelProcessInfo | null =>
      /^[1-9][0-9]*$/.test(name) ? list.find((p) => p.pid === Number(name)) ?? null : null;

    /** The threads of a process (none if it has gone). */
    const threadsOf = async (pid: number): Promise<KernelThreadInfo[]> => {
      try { return await procs.listThreadsAsync(pid); } catch { return []; }
    };

    /** The file that holds `name` of one process (pid 0: of the system), or of one of its threads (`tid`). */
    const makeFile = (name: string, pid: number, tid = 0): ProcFile => {
      const ino = tid ? taskIno(tid, name) : pid ? pidIno(pid, name) : systemIno(name);
      return new ProcFile(ino, async () => {
        if (name === "kmsg") return formatMessages(await modules.messagesAsync(0n));
        if (name.startsWith("net/")) return NET_FILES[name.slice(4) as (typeof NET)[number]] ?? null;
        const named = pid && (name === "stat" || name === "status" || name === "comm");
        const [snap, threads] = await Promise.all([snapshot(), named || tid ? threadsOf(pid) : Promise.resolve([])]);
        if (pid) {
          const found = snap.procs.find((q) => q.pid === pid);
          if (!found) return null;
          let p = found;
          if (tid) {
            const t = threads.find((x) => x.tid === tid);
            if (!t) return null;
            p = asThread(found, t);
          } else {
            // (A first thread given a name names the process, as on Linux.)
            const first = threads.find((x) => x.tid === pid);
            if (first?.name) p = asThread(found, first, true);
          }
          switch (name) {
            case "stat": return formatStat(p, snap.stats.bootTime, controllingTerminals(await terminalList(), snap.procs).get(pid));
            case "statm": { const pages = Math.floor(Number(p.memory) / PAGE); return `${pages} ${pages} 0 0 0 0 0\n`; }
            case "status": return formatStatus(p, uid, gid, pid);
            case "cmdline": return p.args.map((a) => `${a}\0`).join("");
            case "comm": return `${comm(p)}\n`;
            case "mounts": return formatMtab(await mountRows());
            case "mountinfo": return formatMountinfo(await mountRows());
            default: return null;
          }
        }
        const mounts = name === "mounts" || name === "filesystems" ? await mountRows() : [];
        const shared = name === "meminfo" ? (await modules.areasAsync()).reduce((n, a) => n + Number(a.bytes), 0) : 0;
        return formatSystem(name, snap, { version: name === "version" ? await version(snap.stats) : "", mounts, shared });
      });
    };

    /**
     * What a path leads to: a directory (the top, pid 0; a process's; its task/, `task` 0; one of
     * its threads', `task` the thread's id) or a file (of the system, pid 0; of a process; of a thread).
     */
    type Found = { dir: number; task?: number } | { file: string; pid: number; tid?: number };

    /** A directory: the top, /proc/tty, one process's, its task/ (`task` 0), or one thread's (`task` its id). */
    class ProcDir implements FsDescriptorImpl {
      readonly #pid: number;
      readonly #task: number | undefined;
      constructor(pid: number, task?: number) { this.#pid = pid; this.#task = task; }

      /** What is at `path` below this directory: a directory (with its pid), a file, or nothing. */
      async #find(path: string): Promise<Found | null> {
        // (There are no links here, so ".." is taken off as written; not above this directory.)
        const parts: string[] = [];
        for (const p of path.split("/")) {
          if (p === "..") { if (parts.pop() === undefined) return null; } else if (p !== "" && p !== ".") parts.push(p);
        }
        // From the top: where this directory is, then the path.
        const pid0 = this.#pid;
        if (pid0 === TTY_DIR) parts.unshift("tty");
        else if (pid0 === NET_DIR) parts.unshift("net");
        else if (pid0 > 0) parts.unshift(String(pid0), ...(this.#task === undefined ? [] : this.#task === 0 ? ["task"] : ["task", String(this.#task)]));
        if (parts.length === 0) return { dir: 0 };
        const first = parts[0]!;
        if (parts.length === 1 && (SYSTEM as readonly string[]).includes(first)) return { file: first, pid: 0 };
        if (first === "tty") return parts.length === 1 ? { dir: TTY_DIR } : parts.length === 2 && parts[1] === "drivers" ? { file: "tty/drivers", pid: 0 } : null;
        if (first === "net") return parts.length === 1 ? { dir: NET_DIR } : parts.length === 2 && (NET as readonly string[]).includes(parts[1]!) ? { file: `net/${parts[1]}`, pid: 0 } : null;
        const p = pidOf(first, await procs.listAsync());
        if (!p) return null;
        const pid = p.pid;
        if (parts.length === 1) return { dir: pid };
        if (parts[1] !== "task") return parts.length === 2 && (PER_PROCESS as readonly string[]).includes(parts[1]!) ? { file: parts[1]!, pid } : null;
        if (parts.length === 2) return { dir: pid, task: 0 };
        const tid = /^[1-9][0-9]*$/.test(parts[2]!) ? Number(parts[2]) : 0;
        if (!tid || !(await threadsOf(pid)).some((t) => t.tid === tid)) return null;
        if (parts.length === 3) return { dir: pid, task: tid };
        return parts.length === 4 && (PER_TASK as readonly string[]).includes(parts[3]!) ? { file: parts[3]!, pid, tid } : null;
      }

      async #stat(found: Found): Promise<FsStat> {
        if ("file" in found) return fileStat(found.tid ? taskIno(found.tid, found.file) : found.pid ? pidIno(found.pid, found.file) : systemIno(found.file));
        if (found.dir === 0) return dirStat(ROOT_INO);
        if (found.dir === TTY_DIR) return dirStat(TTY_DIR_INO);
        if (found.dir === NET_DIR) return dirStat(NET_DIR_INO);
        if (found.task) {
          const t = (await threadsOf(found.dir)).find((x) => x.tid === found.task);
          return dirStat(taskIno(found.task), t ? t.started * 1_000_000n : 0n);
        }
        const p = (await procs.listAsync()).find((q) => q.pid === found.dir);
        return dirStat(found.task === 0 ? pidIno(found.dir, "task") : pidIno(found.dir), p ? p.started * 1_000_000n : 0n);
      }

      async openAt(path: string, flags: number): Promise<Result<FsDescriptorImpl | FsDescriptor, FsErrno>> {
        const found = await this.#find(path);
        if (!found) return err(flags & FsOpenFlags.create ? "rofs" : "noent");
        if ("file" in found) {
          if (flags & FsOpenFlags.directory) return err("notdir");
          return flags & WRITING ? err("access") : ok(makeFile(found.file, found.pid, found.tid));
        }
        if (flags & (WRITING)) return err("isdir");
        return ok(new ProcDir(found.dir, found.task));
      }
      async statAt(path: string): Promise<Result<FsStat, FsErrno>> {
        const found = await this.#find(path);
        return found ? ok(await this.#stat(found)) : err("noent");
      }
      async stat(): Promise<Result<FsStat, FsErrno>> {
        const found = await this.#find(".");
        // (A directory that was opened and then outlived its process still has its inode.)
        return ok(found ? await this.#stat(found) : dirStat(this.#task ? taskIno(this.#task) : pidIno(this.#pid)));
      }
      statFs() { return statFs(); }
      async readDir(): Promise<Result<FsDirEntry[], FsErrno>> {
        if (this.#pid === TTY_DIR) return ok([{ name: "drivers", kind: "regular" as const, ino: DRIVERS_INO }]);
        if (this.#pid === NET_DIR) return ok(NET.map((name) => ({ name, kind: "regular" as const, ino: systemIno(`net/${name}`) })));
        const list = await procs.listAsync();
        if (this.#pid !== 0) {
          if (!pidOf(String(this.#pid), list)) return err("noent");
          if (this.#task === 0) return ok((await threadsOf(this.#pid)).map((t) => ({ name: String(t.tid), kind: "directory" as const, ino: taskIno(t.tid) })));
          if (this.#task) {
            const task = this.#task;
            if (!(await threadsOf(this.#pid)).some((t) => t.tid === task)) return err("noent");
            return ok(PER_TASK.map((name) => ({ name, kind: "regular" as const, ino: taskIno(task, name) })));
          }
          return ok([
            ...PER_PROCESS.map((name) => ({ name, kind: "regular" as const, ino: pidIno(this.#pid, name) })),
            { name: "task", kind: "directory" as const, ino: pidIno(this.#pid, "task") },
          ]);
        }
        return ok([
          ...SYSTEM.map((name) => ({ name, kind: "regular" as const, ino: systemIno(name) })),
          { name: "tty", kind: "directory" as const, ino: TTY_DIR_INO },
          { name: "net", kind: "directory" as const, ino: NET_DIR_INO },
          // Names that stand for the caller's own process, as directories standing in for the links.
          ...SELF.map((name) => ({ name, kind: "directory" as const, ino: selfIno(name) })),
          ...[...list].sort((a, b) => a.pid - b.pid).map((p) => ({ name: String(p.pid), kind: "directory" as const, ino: pidIno(p.pid) })),
        ]);
      }
      read() { return err("isdir" as const); }
      write() { return err("isdir" as const); }
      seek() { return err("isdir" as const); }
      setSize() { return err("isdir" as const); }
      createDirAt() { return err("rofs" as const); }
      unlinkAt() { return err("rofs" as const); }
      removeDirAt() { return err("rofs" as const); }
      renameAt() { return err("rofs" as const); }
      setTimeAt() { return err("rofs" as const); }
      setModeAt() { return err("rofs" as const); }
      waitReadable() { return ok(true); }
      getTerminal() { return err("notty" as const); }
      setTerminal() { return err("notty" as const); }
    }

    const offered = await fileswitch.registerAsync("procfs", new ProcDir(0) as never);
    if (!offered.ok) throw new Error(`FileSwitch refused the registration (${offered.error})`);
    return { async final() { await fileswitch.unregisterAsync("procfs"); } };
  },
} satisfies ModuleDefinition;
