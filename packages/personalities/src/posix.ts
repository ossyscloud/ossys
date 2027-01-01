// The POSIX personality: Linux system calls, as made by programs linked against our musl
// port (toolchains/musl), translated into calls on OSSys handles. It runs inside the process
// worker, reads and writes the program's memory directly, and uses the blocking form of
// every call.
//
// Syscall numbers are Linux's generic set (the one riscv32 and arm64 use). A 64-bit argument
// arrives as two 32-bit ones, low half first.
import { applicationDirectory, CallError, PARENT_SIGNAL_WORD, PARENT_WORD, groupOfDev, imageDev, rootOwns, userBits, FsOpenFlags, FsReadiness, FsWatchOptions, KernelStartOptions, KernelWaitOptions, err, ok, NetReadiness, NetReceiveFlags, cpuTime, meteredWait, meteredWaitOn, meteredWaitOnAsync, type FsDescriptor, type FsErrno, type FsFileType, type FsFsStat, type FsLockError, type FsLockOwner, type FsLocks, type FsPollState, type FsStat, type AudioError, type AudioOutput, type AudioSampleFormat, type AudioStream, type KernelCall, type KernelCore, type KernelProcess, type NetError, type NetLocal, type NetHttpHeader, type NetNetwork, type NetSocket, type NetWebsocket, type NetSocketKind, type NetSocketOption, type Result, type SyncRegion, type SyncRegionError, type SyncRegions, type SyncSemaphore, type SyncSemaphoreError, type SyncSemaphores, type SyncEvents, type SyncIpc, type SyncIpcError, type SyncIpcPerm, type SyncSemaphoreState, type SyncSemaphoreUser, type SystemPersonalities } from "@ossys/abi/process";
import type { ForkImage } from "@ossys/kernel";
import { KERNEL_RELEASE, type Stub } from "@ossys/abi/process";
import { Clearer } from "./clear.ts";
import { ALL_SECTIONS, futexWait, SECTION, ThreadGroup, type SavedGroup, type ThreadImage } from "./threads.ts";
import type { Linker, SavedLinker } from "./dylink.ts";
import type { SavedSurface, Surfaces, SurfaceHost } from "./surfaces.ts";
import type { Vdec } from "./vdec.ts";
import type { webgpuImport } from "./webgpu.ts";
import { SharedRegions } from "./shared.ts";
import type { LoadedCode, SavedCode } from "./code.ts";
import { caughtCalls, freezeFunction, freezeList, inCatch, stackWhy, wasmFrames, wideParams } from "./freeze.ts";
import type { Gl } from "./gl.ts";
import type { Ptrace, SavedTrace, StopPoints, TraceHost, Waited } from "./ptrace.ts";

/** Runs #steps of a program entered so that it can be suspended: what each entry returned (a promise) is awaited, and a failure given back to the loop where it was made. */
async function runAsync(g: Generator<unknown, number, unknown>): Promise<number> {
  let r = g.next();
  while (!r.done) {
    let value: unknown, failed = false, error: unknown;
    try { value = await r.value; } catch (e) { failed = true; error = e; }
    r = failed ? g.throw(error) : g.next(value);
  }
  return r.value;
}

/** Thrown to unwind out of the program when it exits. */
export class PosixExit extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`exit ${code}`);
    this.code = code;
  }
}

export interface PosixOptions {
  pid: number;
  ppid: number;
  args: string[];
  env: [string, string][];
  /** stdin, stdout, stderr. */
  stdio: FsDescriptor[];
  /** Listening Unix sockets handed over at the start, to be descriptors 3 and on: the Net module's listeners, with their type and bound name. */
  listening?: { desc: FsDescriptor; type: number; name: Uint8Array }[];
  /** The root of the file tree. */
  root: FsDescriptor;
  /** The starting directory, as an absolute path. */
  cwd: string;
  /** The kernel's process interface: fork, exec, wait, pipe. */
  process: KernelProcess;
  /** The kernel's core interface (handle 0): `first`, the wait on several things. */
  core: KernelCore;
  /** Makes a descriptor for a handle number this process holds. */
  wrap(handle: number): FsDescriptor;
  /** Makes a socket for a handle number this process holds (one inherited across fork or exec). */
  wrapSocket?(handle: number): NetSocket;
  /** Makes a WebSocket for a handle number this process holds (one made a descriptor). */
  wrapWebsocket?(handle: number): NetWebsocket;
  /** The Net module's interface, or null if it is not loaded (asked once, when a socket is first wanted). */
  net?(again?: boolean): NetNetwork | null;
  /** The Net module's named Unix-domain sockets, or null if it is not loaded (asked when one is first bound or connected). */
  local?(again?: boolean): NetLocal | null;
  /** FileSwitch's advisory locks (ossys:fs/locks), or null if they are not there (asked when a program first locks a file). */
  locks?(): FsLocks | null;
  /** The Personalities module, or null: asked only of a program that is neither WebAssembly nor a script. */
  personalities?(): SystemPersonalities | null;
  /** Makes a lock owner for a handle number this process holds (inherited across fork or exec). */
  wrapLock?(handle: number): FsLockOwner;
  /** The bytes modules hold in memory for everyone (the RAM discs above all): /proc/meminfo's Shmem. Asked at sysinfo. */
  shared?(): number;
  /** A new watcher of FileSwitch's (an inotify instance), or null if there is none (asked at inotify_init). */
  watcher?(): FsDescriptor | null;
  /** Makes a stream for a handle number this process holds (/dev/dsp, inherited across fork or exec). */
  wrapStream?(handle: number): AudioStream;
  /** The Audio module's interface, or null if it is not loaded (asked when /dev/dsp is first opened). */
  audio?(): AudioOutput | null;
  /** The Sync module's named semaphores (ossys:sync/semaphores), or null if they are not there (asked at the first sem_open). */
  semaphores?(): SyncSemaphores | null;
  /** Makes a semaphore for a handle number this process holds (inherited across fork). */
  wrapSemaphore?(handle: number): SyncSemaphore;
  /** The buffer processes share, from the start message; absent where the host has none. */
  sharedBuffer?: SharedArrayBuffer;
  /** The Sync module's regions of it (ossys:sync/regions), or null if they are not there (asked when a region is first made or opened). */
  regions?(): SyncRegions | null;
  /** Makes a region for a handle number this process holds (inherited across fork). */
  wrapRegion?(handle: number): SyncRegion;
  /** The Sync module's eventfd and timerfd (ossys:sync/events), or null: asked when a program first makes one. */
  events?(): SyncEvents | null;
  /** The Sync module's message queues and semaphore sets (ossys:sync/ipc), or null: asked at a program's first System V or POSIX queue call. */
  ipc?(): SyncIpc | null;
  /** Makes a semaphore user for a handle number this process holds (kept across exec). */
  wrapSemaphoreUser?(handle: number): SyncSemaphoreUser;
  /** The word of the call buffer where the kernel notes signals waiting for this process. */
  signals: Int32Array;
  /** When the system started, as `performance.timeOrigin + performance.now()` read then (milliseconds). */
  boot: number;
  /** Who is using OSSys, whom every process runs as: none, OSSys's own `user`, 1000. */
  user?: { uid: number; gid: number; groups?: number[] };
  /** A raw interface call on one of this process's handles, for programs that use OSSys interfaces directly. */
  call(methodId: number, handle: number, args: Uint8Array): { status: string; payload: Uint8Array };
  /** Hands the kernel this process's memory image, ahead of a fork call. */
  sendImage(image: ForkImage): void;
  /** After exec: the state the previous program passed on. */
  state?: Uint8Array;
  /** After fork: what to resume from. */
  fork?: ForkImage;
  /** Called for a syscall this personality does not implement yet. */
  onUnimplemented?(nr: number): void;
  /** The program's module: a wait-path program's list is read from it at a freeze. */
  module?: WebAssembly.Module;
  /** A program with threads: its memory, shared, which its first worker makes and the others are given. */
  memory?: WebAssembly.Memory;
  /** A thread that is not the process's first: its id and what the thread that created it handed over. `signals` is then the first thread's header (the process's pending signals) and `meter` this worker's own, where its processor time is kept. */
  thread?: { tid: number; image: ThreadImage };
  meter?: Int32Array;
  /** Hands the kernel what a new thread needs, ahead of a start-thread call. */
  sendThread?(image: ThreadImage): void;
  /** Posts a pixel surface's buffer out to the kernel worker's host, or says one is freed. */
  sendSurface?: SurfaceHost["send"];
  /** OpenGL ES on WebGL 2, loaded by the worker only for a program that imports "ossys_gl". */
  gl?: typeof Gl;
  /** The dynamic loader, loaded by the worker only for a program that imports dl_*. */
  linker?: typeof Linker;
  /** Pixel surfaces, loaded by the worker only for a program that imports them, uses OpenGL ES or can dlopen. */
  surfaces?: typeof Surfaces;
  /** Code the program generates and loads (code.ts), loaded by the worker only for a program that imports code_*. */
  code?: typeof LoadedCode;
  /** The entry by which a program can be suspended (jspi.ts), loaded by the worker with OpenGL ES. */
  jspi?: typeof import("./jspi.ts");
  /** The browser's video decoder (vdec.ts) and its helper's control block: only for a program that imports `vdec` and was started with OSSYS_WEBCODECS=1, where the browser has one. */
  vdec?: { part: typeof Vdec; ctl: SharedArrayBuffer };
  /** WebGPU (webgpu.ts) and its helper's control block, for a program that imports `webgpu`; or why it has none, as -errno. */
  webgpu?: { part: typeof webgpuImport; ctl: SharedArrayBuffer } | number;
  /** ptrace (ptrace.ts): its object is made at the start for a program that imports it (`tracer`) or is started traced, and otherwise when a tracer attaches; and the stop points of one loaded with them (stops.ts). */
  trace?: typeof Ptrace;
  tracer?: boolean;
  stops?: StopPoints;
}

export const SYS = {
  getcwd: 17, dup: 23, dup3: 24, fcntl64: 25, ioctl: 29, flock: 32, mkdirat: 34, unlinkat: 35, ftruncate64: 46, faccessat: 48,
  chdir: 49, fchdir: 50, fchmod: 52, fchmodat: 53, fchownat: 54, fchown: 55, openat: 56, close: 57, getdents64: 61,
  llseek: 62, sync: 81, fdatasync: 83, read: 63, write: 64, readv: 65, writev: 66, pread64: 67, pwrite64: 68, readlinkat: 78, fsync: 82,
  pipe2: 59, exit: 93, exit_group: 94, waitid: 95, set_tid_address: 96, nanosleep: 101, getitimer: 102, setitimer: 103,
  sched_getaffinity: 123, sched_yield: 124, kill: 129, tkill: 130, tgkill: 131, sigaltstack: 132, rt_sigsuspend: 133,
  rt_sigaction: 134, rt_sigprocmask: 135, rt_sigpending: 136, setgid: 144, setuid: 146, times: 153, setpgid: 154,
  getpgid: 155, getsid: 156, setsid: 157, getgroups: 158, setpriority: 140, getpriority: 141, getrusage: 165, prctl: 167, sysinfo: 179, getpeername: 205,
  fadvise64: 223, uname: 160, umask: 166, getpid: 172, getppid: 173, getuid: 174, geteuid: 175, getgid: 176,
  getegid: 177, gettid: 178, socket: 198, socketpair: 199, bind: 200, listen: 201, accept: 202, connect: 203, getsockname: 204,
  sendto: 206, recvfrom: 207, setsockopt: 208, getsockopt: 209, shutdown: 210, sendmsg: 211, recvmsg: 212, accept4: 242, brk: 214, execve: 221, munmap: 215, mremap: 216, mmap2: 222, mprotect: 226, madvise: 233,
  prlimit64: 261, renameat2: 276, getrandom: 278, statfs: 43, fstatfs: 44, statx: 291, clock_gettime64: 403, clock_settime64: 404, clock_getres_time64: 406, clock_nanosleep_time64: 407, utimensat_time64: 412,
  pselect6_time64: 413, ppoll_time64: 414, faccessat2: 439,
} as const;
/**
 * The calls answered by #rareCall. (Kept apart from SYS: the cases of #call read SYS's
 * properties one after another on every system call, and an object with many more properties
 * than SYS has is slower to read from.)
 */
const SYS_RARE = {
  mknodat: 33, truncate64: 45, fallocate: 47, preadv: 69, pwritev: 70, sendfile64: 71, vmsplice: 75, splice: 76, tee: 77,
  timer_create: 107, timer_gettime: 108, timer_getoverrun: 109, timer_settime: 110, timer_delete: 111, rt_sigqueueinfo: 138, rt_tgsigqueueinfo: 240,
  setregid: 143, setreuid: 145, setresuid: 147, getresuid: 148, setresgid: 149, getresgid: 150, setfsuid: 151, setfsgid: 152, setgroups: 159,
  inotify_init1: 26, inotify_add_watch: 27, inotify_rm_watch: 28, memfd_create: 279, copy_file_range: 285, preadv2: 286, pwritev2: 287, timer_gettime64: 408, timer_settime64: 409, rt_sigtimedwait_time64: 421,
  fchmodat2: 452, pidfd_send_signal: 424, pidfd_open: 434, epoll_create1: 20, epoll_ctl: 21, epoll_pwait: 22, epoll_pwait2: 441,
  /** OSSys's own (no Linux call has the number): named semaphores, which the C library's sem_open and its kin make. */
  ossys_sem: 1100,
  /** OSSys's own: a program started as a child with no copy of the caller, which the C library's posix_spawn asks for first. */
  ossys_spawn: 1101,
  /**
   * OSSys's own: asked after every call made from inside a catch body, in a program with exceptions
   * (toolchains/musl/poll-loops.ts puts it there). Answered where the call arrives, before anything else.
   */
  ossys_caught: 1102,
  /** OSSys's own: regions of the buffer processes share (REGION below, packages/c/include/ossys/shared.h). */
  ossys_shared: 1103,
  /**
   * OSSys's own: the check for signals poll-loops puts in every loop (sched_yield until 4 Dec 2026). Handlers due are run
   * at once, inside the call, as its result is dropped: the program's own way of running them needs it.
   */
  ossys_poll: 1104,
  /** OSSys's own: WebSockets as descriptors (WS below; packages/c/include/ossys/websocket.h). */
  ossys_websocket: 1105,
} as const;

/** What a system call answers when a handler is due and the program is to run it itself (the C library's __OSSYS_SIGNALLED). */
const SIGNALLED = -4096;

/**
 * The frame the C library's __ossys_signalled keeps on its stack while a handler runs:
 * where each field is. `call` is the call the handler interrupted (number, six arguments, its result).
 */
const FRAME = { handler: 0, sig: 4, kind: 8, restore: 12, call: 20, result: 48, ran: 52, sp: 56, info: 72, end: 456 } as const;
const RAN = ["none", "restart", "interrupt"] as const;

/** A handler #deliver has set aside for the program to run, and the call it interrupted. */
interface Queued { sig: number; action: Action; origin: Origin | undefined; mask: number; call: number[]; result: number; ran: "none" | "restart" | "interrupt" }

/** Whether a call a signal cut short (`r`) is made again, after handlers that asked `ran` (none if none ran: the process was only stopped and continued). */
const again = (r: number, ran: "none" | "restart" | "interrupt", n: number) =>
  r === -E.INTR && ran !== "interrupt" && !(ran === "restart" && neverAfterHandler(n)) && n !== SYS.rt_sigsuspend && n !== SYS.nanosleep && n !== SYS.clock_nanosleep_time64;

export const E = {
  PERM: 1, NOENT: 2, SRCH: 3, INTR: 4, IO: 5, NOEXEC: 8, BADF: 9, CHILD: 10, AGAIN: 11, NOMEM: 12, ACCES: 13, FAULT: 14, BUSY: 16, EXIST: 17, XDEV: 18,
  NODEV: 19, NOTDIR: 20, ISDIR: 21, INVAL: 22, MFILE: 24, NOTTY: 25, NOSPC: 28, SPIPE: 29, ROFS: 30, PIPE: 32, RANGE: 34,
  NAMETOOLONG: 36, NOSYS: 38, NOTEMPTY: 39, LOOP: 40, NXIO: 6, NOTSOCK: 88, DESTADDRREQ: 89, MSGSIZE: 90, NOPROTOOPT: 92, PROTONOSUPPORT: 93, SOCKTNOSUPPORT: 94, OPNOTSUPP: 95,
  AFNOSUPPORT: 97, ADDRINUSE: 98, ADDRNOTAVAIL: 99, NETDOWN: 100, NETUNREACH: 101, CONNABORTED: 103, CONNRESET: 104, ISCONN: 106,
  NOTCONN: 107, PROTOTYPE: 91, TIMEDOUT: 110, TOOBIG: 7, FBIG: 27, NOMSG: 42, IDRM: 43, CONNREFUSED: 111, HOSTUNREACH: 113, ALREADY: 114, INPROGRESS: 115, OVERFLOW: 75, CANCELED: 125,
} as const;

/** The operations of OSSys's own system call for named semaphores (SYS_RARE.ossys_sem; toolchains/musl/overlay-threads/src/internal/ossys_sem.h). */
const SEM = { OPEN: 0, CLOSE: 1, UNLINK: 2, WAIT: 3, POST: 4, VALUE: 5 } as const;
/** The Semaphores' errors as Linux's. */
const SEM_ERRNO: Record<SyncSemaphoreError, number> = { exists: E.EXIST, "not-found": E.NOENT, invalid: E.INVAL, again: E.AGAIN, intr: E.INTR, overflow: E.OVERFLOW };
/** The operations of OSSys's own system call for shared regions (SYS_RARE.ossys_shared; packages/c/include/ossys/shared.h). */
const REGION = { CREATE: 0, OPEN: 1, CLOSE: 2, TOKEN: 3, SIZE: 4, WAIT: 5, WAKE: 6, KEYED: 7, UNKEEP: 8, SCOPE: 9, SHMGET: 10, SHMAT: 11, SHMCTL: 12, SHMLIST: 13, SHMPEER: 14 } as const;
/** SHMCTL's commands (as Linux's IPC_RMID, IPC_SET and IPC_STAT). */
const SHMCTL = { RMID: 0, SET: 1, STAT: 2 } as const;
const REGION_ERRNO: Record<SyncRegionError, number> = { invalid: E.INVAL, "no-space": E.NOMEM, "not-found": E.NOENT, unsupported: E.NOSYS, exists: E.EXIST, access: E.ACCES };
/** The Sync module's ipc errors as errno values (ossys:sync/ipc). */
const IPC_ERRNO: Record<SyncIpcError, number> = {
  access: E.ACCES, again: E.AGAIN, exists: E.EXIST, "not-found": E.NOENT, invalid: E.INVAL, intr: E.INTR, "no-space": E.NOSPC, removed: E.IDRM,
  "no-message": E.NOMSG, "too-big": E.TOOBIG, range: E.RANGE, "timed-out": E.TIMEDOUT, "too-long": E.MSGSIZE, "too-many": E.FBIG, bad: E.BADF,
};
/** System V IPC's commands and flags (musl's sys/ipc.h, sys/msg.h, sys/sem.h; IPC_64 is or'd into every command). */
const IPC_RMID = 0, IPC_SET = 1, IPC_STAT = 2, IPC_INFO = 3, IPC_64 = 0x100, IPC_NOWAIT = 0o4000;
const MSG_STAT = 11, MSG_INFO = 12, MSG_STAT_ANY = 13;
const GETPID = 11, GETVAL = 12, GETALL = 13, GETNCNT = 14, GETZCNT = 15, SETVAL = 16, SETALL = 17, SEM_STAT = 18, SEM_INFO = 19, SEM_STAT_ANY = 20;
/** What msgctl(IPC_INFO) reports: Linux's defaults, which the Sync module keeps to. */
const MSG_LIMITS = { msgmax: 8192, msgmnb: 16384, msgmni: 32000 } as const;
/** The operations of OSSys's own system call for WebSockets (SYS_RARE.ossys_websocket; packages/c/include/ossys/websocket.h), and its flags. */
const WS = { OPEN: 0, ADOPT: 1, RECV: 2, SEND: 3, CLOSE: 4 } as const;
/** At OPEN and ADOPT: write sends binary messages (text otherwise). At SEND: this message is binary; more of it follows. At RECV: as received; and closed (nothing more will come). */
const WS_FLAG = { BINARY: 1, MORE: 2, CLOSED: 4 } as const;
/** The most of a message sent in one call to the Net module (a call carries at most 1 MiB, its arguments with it). */
const WS_PIECE = 768 * 1024;

/** The Net module's errors as Linux's. */
const NET_ERRNO: Record<NetError, number> = {
  access: E.ACCES, again: E.AGAIN, "address-in-use": E.ADDRINUSE, "address-not-available": E.ADDRNOTAVAIL, already: E.ALREADY,
  "connection-refused": E.CONNREFUSED, "connection-reset": E.CONNRESET, "connection-aborted": E.CONNABORTED, "host-unreachable": E.HOSTUNREACH,
  "in-progress": E.INPROGRESS, intr: E.INTR, invalid: E.INVAL, io: E.IO, "is-connected": E.ISCONN, "message-size": E.MSGSIZE,
  "network-down": E.NETDOWN, "network-unreachable": E.NETUNREACH, "no-name": E.HOSTUNREACH, "name-unavailable": E.AGAIN,
  "not-connected": E.NOTCONN, "not-supported": E.OPNOTSUPP, pipe: E.PIPE, "timed-out": E.TIMEDOUT, "too-many": E.MFILE,
  "destination-required": E.DESTADDRREQ, "family-not-supported": E.AFNOSUPPORT,
};
const netFail = (e: NetError) => -NET_ERRNO[e];
/** The system calls that wait, where a recording run (OSSYS_FREEZE_RECORD) rehearses a freeze. */
/** The longest wait an interface call's `timeout-ms` (an s32) can say: a farther deadline is waited for in pieces. */
const MOST_MS = 0x7fffffff;
const WAITS = new Set([422 /* futex_time64: a thread's wait */, SYS.read, SYS.readv, SYS.write, SYS.writev /* (sound's device, a full pipe) */, SYS.recvfrom, SYS.recvmsg, SYS.accept, SYS.accept4, SYS.nanosleep, SYS.clock_nanosleep_time64, SYS.rt_sigsuspend,
  SYS.pselect6_time64, SYS.ppoll_time64, SYS_RARE.epoll_pwait, SYS_RARE.epoll_pwait2, SYS.waitid] as number[]);

/**
 * The system calls a recording run with OSSYS_FREEZE_RECORD=busy also samples when they did not wait: those a
 * main loop makes for its timing and pacing. Not every call: a lock let go or a file read deep in a program's work
 * would put hot functions on the list, which Asyncify then instruments; a freeze due there is taken at a later call.
 * (And a futex's waits, FUTEX_WAIT and FUTEX_WAIT_BITSET, but not its wakes: a lock let go.)
 */
const SAMPLED = new Set([SYS.clock_gettime64, SYS.nanosleep, SYS.clock_nanosleep_time64, SYS.sched_yield, SYS.ppoll_time64, SYS.pselect6_time64, SYS_RARE.epoll_pwait, SYS_RARE.epoll_pwait2] as number[]);

/** #stackWhy's answer when a freeze is to be taken at a later call. */
const LATER = "later";
const AF_UNIX = 1, AF_INET = 2, AF_INET6 = 10;
const SOCK_STREAM = 1, SOCK_DGRAM = 2, SOCK_RAW = 3, SOCK_SEQPACKET = 5;

// Loopback TCP. A TCP socket that listens, or connects to a loopback address, becomes a Unix-domain
// stream socket underneath (`Unix.inet`): its listener is the Net module's (ossys:net/local) under a key of its address
// and port, each connection a pair of kernel pipes crossed, and its names sockaddr_in or sockaddr_in6 bytes. Keys are
// "tcp:<address>:<port>": 127.x.y.z or ::1, "*4" for 0.0.0.0 and "*6" for :: (which takes IPv4's connections too, as
// with IPV6_V6ONLY off); a bind to any other address listens as its family's wildcard. Nothing outside OSSys reaches
// any of them. (packages/node/src/lib/netcore.ts makes the same keys.)

/** An IPv4-mapped IPv6 address as IPv4; any other as it is. */
function unmapIp(ip: Uint8Array): Uint8Array {
  return ip.length === 16 && ip.subarray(0, 10).every((b) => b === 0) && ip[10] === 0xff && ip[11] === 0xff ? ip.slice(12) : ip;
}
/** Whether a connection to `ip`:`port` stays inside OSSys: a loopback address, or the any-address (this machine, as on Linux); not the Net module's DNS at 127.0.0.53:53. */
function staysHere(ip: Uint8Array, port: number): boolean {
  const a = unmapIp(ip);
  if (a.length === 4) return (a[0] === 127 && !(port === 53 && a[1] === 0 && a[2] === 0 && a[3] === 53)) || a.every((b) => b === 0);
  return a.subarray(0, 15).every((b) => b === 0) && a[15]! <= 1;
}
/** The key a socket bound to `ip`:`port` listens under. `v6only`: IPV6_V6ONLY on an IPv6 one, whose any-address then takes no IPv4 connection ("*6only"). */
function tcpListenKey(ip: Uint8Array, port: number, v6only = false): string {
  const a = unmapIp(ip);
  const where = a.length === 4 ? (a[0] === 127 ? a.join(".") : "*4") : a.subarray(0, 15).every((b) => b === 0) && a[15] === 1 ? "::1" : v6only ? "*6only" : "*6";
  return `tcp:${where}:${port}`;
}
/** The keys a connection to `ip`:`port` looks for a listener under, in turn (the any-address is 127.0.0.1 or ::1). */
function tcpConnectKeys(ip: Uint8Array, port: number): string[] {
  const a = unmapIp(ip);
  if (a.length === 16) return [`tcp:::1:${port}`, `tcp:*6:${port}`, `tcp:*6only:${port}`];
  return [`tcp:${a.every((b) => b === 0) ? "127.0.0.1" : a.join(".")}:${port}`, `tcp:*4:${port}`, `tcp:*6:${port}`];
}
/** The keys whose listener would make a bind under `key` (port `port`) EADDRINUSE. (An IPv6 any-address with IPV6_V6ONLY stands beside IPv4's.) */
function tcpClashes(key: string, port: number): string[] {
  const k = (w: string) => `tcp:${w}:${port}`;
  if (key === k("*4")) return [key, k("*6"), k("127.0.0.1")];
  if (key === k("*6")) return [key, k("*6only"), k("*4"), k("::1"), k("127.0.0.1")];
  if (key === k("*6only")) return [key, k("*6"), k("::1")];
  if (key === k("::1")) return [key, k("*6"), k("*6only")];
  return [key, k("*4"), k("*6")];
}
/** A port from the ephemeral range (Linux's, 32768 to 60999). */
function ephemeralPort(): number { return 32768 + Math.floor(Math.random() * 28232); }
/** sockaddr_in (16 bytes) or sockaddr_in6 (28) of `family` for an address of either: IPv4 mapped into IPv6, ::1 as 127.0.0.1. */
function inetBytes(family: number, a: { ip: Uint8Array; port: number }): Uint8Array {
  const ip = unmapIp(a.ip);
  const out = new Uint8Array(family === AF_INET6 ? 28 : 16);
  const v = new DataView(out.buffer);
  v.setUint16(0, family, true);
  v.setUint16(2, a.port, false);
  if (family === AF_INET6) out.set(ip.length === 16 ? ip : [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, ...ip], 8);
  else out.set(ip.length === 4 ? ip : ip[15] === 1 ? [127, 0, 0, 1] : [0, 0, 0, 0], 4);
  return out;
}
/** The address in sockaddr bytes (at `at`), and where it ends. */
function inetParse(b: Uint8Array, at = 0): { ip: Uint8Array; port: number; end: number } {
  const v = new DataView(b.buffer, b.byteOffset);
  const v6 = v.getUint16(at, true) === AF_INET6;
  return { ip: b.slice(at + (v6 ? 8 : 4), at + (v6 ? 24 : 8)), port: v.getUint16(at + 2, false), end: at + (v6 ? 28 : 16) };
}
const MSG = { PEEK: 2, CTRUNC: 8, TRUNC: 0x20, DONTWAIT: 0x40, EOR: 0x80, WAITALL: 0x100, NOSIGNAL: 0x4000, MORE: 0x8000, CMSG_CLOEXEC: 0x40000000 };
/** Control messages on a Unix socket (SOL_SOCKET): descriptors, credentials; and the most descriptors one may carry (Linux's). */
const SCM_RIGHTS = 1, SCM_CREDENTIALS = 2, SCM_MAX_FD = 253;
const POLL = { IN: 1, OUT: 4, ERR: 8, HUP: 16, NVAL: 0x20 };
/** A socket's readiness (the Net module's) as poll's bits. */
const netBits = (r: number, wantIn: boolean, wantOut: boolean) => (wantIn && r & NetReadiness.readable ? POLL.IN : 0) | (wantOut && r & NetReadiness.writable ? POLL.OUT : 0)
  | (r & NetReadiness.hangUp ? POLL.HUP : 0) | (r & NetReadiness.failed ? POLL.ERR : 0);
/** A descriptor's readiness (`poll` in ossys:fs) as poll's bits. */
const fsBits = (r: number, wantIn: boolean, wantOut: boolean) => (wantIn && r & FsReadiness.readable ? POLL.IN : 0) | (wantOut && r & FsReadiness.writable ? POLL.OUT : 0)
  | (r & FsReadiness.hangUp ? POLL.HUP : 0) | (r & FsReadiness.failed ? POLL.ERR : 0);
const SOL_SOCKET = 1, IPPROTO_IP = 0, IPPROTO_TCP = 6;
/** IPV6_V6ONLY's place in a socket's kept options (level IPPROTO_IPV6, 41; name 26). */
const V6ONLY = "41:26";
/** setsockopt names kept by the Net module (SOL_SOCKET, then TCP and IP), and those that carry a timeval. */
const SOCKET_OPTIONS: Record<number, NetSocketOption> = { 2: "reuse-address", 15: "reuse-port", 9: "keep-alive", 6: "broadcast", 7: "send-buffer", 8: "receive-buffer", 13: "linger", 20: "receive-timeout", 21: "send-timeout", 66: "receive-timeout", 67: "send-timeout" };
/** The most one socket call carries: well inside the 1 MiB call ring. */
const SOCKET_CHUNK = 256 * 1024;

const ERRNO: Record<FsErrno, number> = {
  access: E.ACCES, again: E.AGAIN, badf: E.BADF, busy: E.BUSY, exist: E.EXIST, intr: E.INTR, inval: E.INVAL, io: E.IO, isdir: E.ISDIR,
  noent: E.NOENT, nospc: E.NOSPC, nosys: E.NOSYS, notdir: E.NOTDIR, notempty: E.NOTEMPTY, notsup: E.OPNOTSUPP, notty: E.NOTTY,
  perm: E.PERM, pipe: E.PIPE, rofs: E.ROFS, spipe: E.SPIPE, xdev: E.XDEV, nxio: E.NXIO,
  // (`link` is between a filing system and FileSwitch, which follows the link: it should never come here.)
  loop: E.LOOP, link: E.LOOP,
};
const fail = (e: FsErrno) => -ERRNO[e];

const O = { WRONLY: 1, RDWR: 2, CREAT: 0o100, EXCL: 0o200, NOCTTY: 0o400, TRUNC: 0o1000, APPEND: 0o2000, NONBLOCK: 0o4000, DSYNC: 0o10000, DIRECTORY: 0o200000, NOFOLLOW: 0o400000, CLOEXEC: 0o2000000, PATH: 0o10000000, SYNC: 0o4010000, TMPFILE: 0o20000000 };
const AT_SYMLINK_NOFOLLOW = 0x100, AT_SYMLINK_FOLLOW = 0x400;
/** A uid or gid of -1: chown's "leave it as it is". */
const NO_ID = 0xffffffff;
/** The open flags an open file keeps: its access mode, and the ones F_GETFL reports. */
const KEPT_FLAGS = 3 | O.APPEND | O.NONBLOCK | O.SYNC;
const AT_FDCWD = -100;
const AT_REMOVEDIR = 0x200;
const AT_EMPTY_PATH = 0x1000;

/** A path argument, found (see `#place`). */
interface Where { dir: FsDescriptor; rel: string; abs: string | null; full: string | null }

/** A call of a method that only some objects have (`Optional:` in the interface): `absent` where it is missing. */
function optionalCall<T>(call: () => Result<T, FsErrno>, absent: () => Result<T, FsErrno>): Result<T, FsErrno> {
  try {
    return call();
  } catch (e) {
    if (e instanceof CallError && e.status === "no-such-method") return absent();
    throw e;
  }
}
/**
 * f_type of a statfs, by the kind of filing system. MemFS volumes are RAM-backed like Linux's
 * tmpfs, so they carry TMPFS_MAGIC; DevFS has Linux's old devfs number. The image, OPFS, CloudFS
 * (a Dropbox) and HostFS (a folder of the computer) have no Linux counterpart: their values are
 * ASCII for "HTFS", "OPFS", "CLFS" and "HSFS". (OpenSSH's port knows the last two by them as keeping
 * no modes from one session to the next.)
 */
const STATFS_MAGIC: Record<string, number> = { proc: 0x9fa0, memfs: 0x01021994, devfs: 0x1373, httpfs: 0x48544653, opfsfs: 0x4f504653, cloudfs: 0x434c4653, hostfs: 0x48534653 };
/** The filing systems that keep no modes from one session to the next, whose scripts and programs run unmarked (`#runsUnmarked`). */
const MODELESS = new Set(["cloudfs", "hostfs"]);
const ST_RDONLY = 1;
/** Every filing system is as if mounted nosuid: exec takes up no set-ID bit. */
const ST_NOSUID = 2;
const S_IF: Record<FsFileType, number> = { unknown: 0, fifo: 0o010000, "character-device": 0o020000, directory: 0o040000, regular: 0o100000, symlink: 0o120000, socket: 0o140000 };
const DT: Record<FsFileType, number> = { unknown: 0, fifo: 1, "character-device": 2, directory: 4, regular: 8, symlink: 10, socket: 12 };
const F = {
  DUPFD: 0, GETFD: 1, SETFD: 2, GETFL: 3, SETFL: 4, SETOWN: 8, GETOWN: 9, SETSIG: 10, GETSIG: 11, GETLK: 12, SETLK: 13, SETLKW: 14,
  OFD_GETLK: 36, OFD_SETLK: 37, OFD_SETLKW: 38, DUPFD_CLOEXEC: 1030, SETPIPE_SZ: 1031, GETPIPE_SZ: 1032,
};
/** Errors only the locks and the mappings give (kept out of E, which every call reads from). */
const EDEADLK = 35, EOVERFLOW = 75;
/** The largest file offset (off_t's), where a lock's range must end. */
const OFF_MAX = (1n << 63n) - 1n;
const FIONREAD = 0x541b, FIONBIO = 0x5421, FIONCLEX = 0x5450, FIOCLEX = 0x5451;
/** ioctl(dest, FICLONE, src): the destination made a copy of the source by its filing system (cp tries it first). */
const FICLONE = 0x40049409;
/** The least size of a file FICLONE asks the filing system to copy: smaller ones are as quick through the program (fs 0.6.0's copy-at). */
const CLONE_LEAST = 1024 * 1024;
/** What a pipe holds before a writer has to wait (the kernel's pipes: packages/kernel/src/pipe.ts), and what is written in one piece. */
const PIPE_SIZE = 65536, PIPE_BUF = 4096;
/**
 * The ioctl requests of the Open Sound System's /dev/dsp, as <linux/soundcard.h> defines them
 * (_IO, _IOR, _IOW and _IOWR of type 'P'; checked by compiling the header), and the sample
 * formats this device does. That header has no 32-bit format: S32_LE and S24_LE (24 bits in the low part of 32) are
 * OSS 4's values, which sox and ALSA's oss plugin use; there is no AFMT_FLOAT here.
 */
const DSP = {
  RESET: 0x5000, SYNC: 0x5001, SPEED: 0xc0045002, STEREO: 0xc0045003, GETBLKSIZE: 0xc0045004, SETFMT: 0xc0045005, CHANNELS: 0xc0045006,
  POST: 0x5008, SUBDIVIDE: 0xc0045009, SETFRAGMENT: 0xc004500a, GETFMTS: 0x8004500b, GETOSPACE: 0x8010500c, NONBLOCK: 0x500e, GETCAPS: 0x8004500f,
  GETOPTR: 0x800c5012, SETTRIGGER: 0x40045010, GETODELAY: 0x80045017, READ_RATE: 0x80045002, READ_CHANNELS: 0x80045006, READ_BITS: 0x80045005,
} as const;
const AFMT = { QUERY: 0, U8: 8, S16_LE: 16, S32_LE: 0x1000, S24_LE: 0x8000 };
/** What /dev/dsp is set to: the stream's formats, and the 32-bit integers it turns into f32le as they are written. */
type DspFormat = AudioSampleFormat | "s32le" | "s24le";
/** DSP_CAP_REVISION 1, DSP_CAP_BATCH (the device has buffers of its own) and DSP_CAP_TRIGGER (SETTRIGGER is taken, though playing starts with the first write). */
const DSP_CAPS = 1 | 0x400 | 0x1000;
/** The Audio module's errors as Linux's. */
const AUDIO_ERRNO: Record<AudioError, number> = { unavailable: E.NODEV, invalid: E.INVAL, "too-many": E.BUSY, intr: E.INTR, again: E.AGAIN };
const TCGETS = 0x5401, TCSETS = 0x5402, TCSETSF = 0x5404, TIOCGPGRP = 0x540f, TIOCSPGRP = 0x5410, TIOCGWINSZ = 0x5413, TIOCSWINSZ = 0x5414;
const TCSBRK = 0x5409, TCXONC = 0x540a, TCFLSH = 0x540b, TIOCSCTTY = 0x540e, TIOCOUTQ = 0x5411, TIOCNOTTY = 0x5422, TCSBRKP = 0x5425, TIOCGSID = 0x5429;
/** The pseudo-terminal ioctls, answered by a master (`control`). TIOCGPTPEER opens the slave. */
const TIOCGPTN = 0x80045430, TIOCSPTLCK = 0x40045431, TIOCGPTLCK = 0x80045439, TIOCSIG = 0x40045436, TIOCGPTPEER = 0x5441, TIOCPKT = 0x5420, TIOCGPKT = 0x80045438;

const SIG_DFL = 0, SIG_IGN = 1;
const SIGKILL = 9, SIGALRM = 14, SIGCHLD = 17, SIGCONT = 18, SIGSTOP = 19, SIGVTALRM = 26, SIGPROF = 27;
const SA_NOCLDSTOP = 1, SA_NOCLDWAIT = 2, SA_SIGINFO = 4, SA_ONSTACK = 0x08000000, SA_RESTART = 0x10000000, SA_NODEFER = 0x40000000, SA_RESETHAND = 0x80000000;
/** si_code values: who or what sent a signal. */
const SI = { USER: 0, KERNEL: 0x80, QUEUE: -1, TIMER: -2, TKILL: -6 };
/** sigaltstack's flags. */
const SS_ONSTACK = 1, SS_DISABLE = 2, MINSIGSTKSZ = 2048;
/** Where a signal came from, as far as this process knows (it sent it itself, or a timer of its own did). */
/** (`overrun`: a timer's expiries missed as its signal was taken; the timer counts on for its next one.) */
interface Origin { code: number; pid: number; value?: number; timer?: number; overrun?: number }
/**
 * A timer kept here: the ITIMER_VIRTUAL and ITIMER_PROF interval timers (ids -1 and -2) and
 * the timers of timer_create (ids from 0). A "real" one counts in performance.now()
 * milliseconds, a "cpu" one in this process's processor time (milliseconds of cpuTime()).
 * `at` is 0 while it is not set.
 */
interface Timer {
  clock: "real" | "cpu"; clockId: number; at: number; every: number; sig: number; value: number; overrun: number; quiet: boolean;
  /** SIGEV_THREAD_ID (musl's SIGEV_THREAD, whose helper thread waits for SIGTIMER, 32): the thread it signals. */
  tid?: number;
  /** A real-time signal of its, or one for its thread, sent and not yet taken: it is not sent again meanwhile, its expiries
   * counted as overruns instead (as Linux does); `queued` is when it was sent (a count), so that the first is taken first. */
  queued?: number;
  /** What timer_getoverrun answers: `overrun` as it was when such a signal was last taken. */
  told?: number;
}
/** Resource limits, by RLIMIT_ number: soft, then hard. Those not listed are unlimited. */
const RLIM_INFINITY = 0xffffffffffffffffn;
const RLIMIT = { STACK: 3, CORE: 4, NPROC: 6, NOFILE: 7 };
/** The descriptor limit starts as Linux's usual one. The stack is what ossys-cc links with (1 MiB), and cannot grow. */
const DEFAULT_LIMITS: [number, [bigint, bigint]][] = [[RLIMIT.NOFILE, [1024n, 4096n]], [RLIMIT.STACK, [1048576n, 1048576n]], [RLIMIT.CORE, [0n, RLIM_INFINITY]]];
/** The most RLIMIT_NOFILE may be raised to (Linux's nr_open). */
const NR_OPEN = 1n << 20n;
/** A real-time signal's bit in the high sets (33 to 64), and bit 31 of the signal word, the kernel's: real-time signals are queued there. */
const highBit = (sig: number) => (1 << (sig - 33)) | 0;
const RT_WAITING = 1 << 31;
/** What #claim and #deliver call bit 31 once taken: not a signal, but "take one from the kernel's queue". */
const QUEUED = 65;
/** As QUEUED, with bit 31 left set for a thread that handles what waits there (#claim). */
const LOOK = 66;
/**
 * A program's memory once it is over 2 GiB: an address in its upper half comes from WebAssembly as a negative number, which a DataView refuses.
 * (Below that, a plain DataView: no call pays for this.)
 */
class HighView extends (DataView as new (memory: ArrayBufferLike) => DataView) {
  override getInt16(at: number, little?: boolean): number { return super.getInt16(at >>> 0, little); }
  override getUint16(at: number, little?: boolean): number { return super.getUint16(at >>> 0, little); }
  override getInt32(at: number, little?: boolean): number { return super.getInt32(at >>> 0, little); }
  override getUint32(at: number, little?: boolean): number { return super.getUint32(at >>> 0, little); }
  override getBigInt64(at: number, little?: boolean): bigint { return super.getBigInt64(at >>> 0, little); }
  override getBigUint64(at: number, little?: boolean): bigint { return super.getBigUint64(at >>> 0, little); }
  override getFloat64(at: number, little?: boolean): number { return super.getFloat64(at >>> 0, little); }
  override getFloat32(at: number, little?: boolean): number { return super.getFloat32(at >>> 0, little); }
  override getInt8(at: number): number { return super.getInt8(at >>> 0); }
  override getUint8(at: number): number { return super.getUint8(at >>> 0); }
  override setUint8(at: number, n: number): void { super.setUint8(at >>> 0, n); }
  override setInt16(at: number, n: number, little?: boolean): void { super.setInt16(at >>> 0, n, little); }
  override setUint16(at: number, n: number, little?: boolean): void { super.setUint16(at >>> 0, n, little); }
  override setInt32(at: number, n: number, little?: boolean): void { super.setInt32(at >>> 0, n, little); }
  override setUint32(at: number, n: number, little?: boolean): void { super.setUint32(at >>> 0, n, little); }
  override setBigInt64(at: number, n: bigint, little?: boolean): void { super.setBigInt64(at >>> 0, n, little); }
  override setBigUint64(at: number, n: bigint, little?: boolean): void { super.setBigUint64(at >>> 0, n, little); }
  override setFloat64(at: number, n: number, little?: boolean): void { super.setFloat64(at >>> 0, n, little); }
  override setFloat32(at: number, n: number, little?: boolean): void { super.setFloat32(at >>> 0, n, little); }
  override setInt8(at: number, n: number): void { super.setInt8(at >>> 0, n); }
}

const bit = (sig: number) => (sig >= 1 && sig <= 32 ? (1 << (sig - 1)) >>> 0 : 0);
/** The signal number where the kernel's pending-signal word lives in the call buffer. */
const SIGNAL_WORD = 4;
/** Word 5: this process's memory size in 64 KiB pages, for the kernel to read. */
const MEMORY_WORD = 5;

/** Call statuses, in the order of the transport's own list (packages/abi/src/ring.ts). */
const CALL_STATUS = ["ok", "bad-handle", "revoked", "no-such-method", "wrong-type", "bad-message", "too-large", "fault", "signalled"];

const PAGE = 65536;
/** ProcFS's device number (packages/modules/src/procfs.ts). */
const PROC_DEV = 5n;
/** Stays well inside the call ring. */
const CHUNK = 1 << 16;
/** A read of a regular file that asks for more is made in pieces of this, half of the ring: fewer calls, 1.4 times as fast. */
const FILE_CHUNK = 1 << 19;
/** Room for the call stack that Asyncify saves at a fork. */
const ASYNCIFY_SIZE = 1 << 20;

interface OpenFile {
  desc: FsDescriptor;
  /** An open of /dev/tty: it uses the controlling terminal's handle and must not close it. */
  borrowed?: boolean;
  /** Shared by every fd that was dup'ed from the same open: closing the last one closes the handle. */
  refs: number;
  /** O_ flags that matter after opening (access mode, append). */
  flags: number;
  kind: FsFileType | null;
  /** For directories: where it is, for fchdir and for getdents64's position. */
  path: string | null;
  listing: { name: string; kind: FsFileType; ino: bigint }[] | null;
  cursor: number;
  /** For a socket: the Net module's socket (`desc` is the same handle, used only to close it). */
  sock: Sock | null;
  /** For /dev/dsp: the stream of the Audio module (`desc` is the same handle, used to close it) and how it was set up. */
  dsp: Dsp | null;
  /** For an AF_UNIX socket: its type, the options set on it, and where it is in its life (see "Unix-domain sockets"). */
  unix?: Unix;
  /** Set once the object has answered that it has no `poll` (files, devices). */
  noPoll?: boolean;
  /** Set once the object has answered that it has no `sync`: its filing system writes at once (all but CloudFS). */
  noSync?: boolean;
  /** Set once the object has answered that it has no `read-at`: pread then seeks, reads and seeks back. */
  noReadAt?: boolean;
  /** Set once the object has answered that it has no `write-at`: pwrite then seeks, writes and seeks back. */
  noWriteAt?: boolean;
  /** Set once the object has answered that it has no `data-at`: its filing system keeps no holes, and it is all data. */
  noDataAt?: boolean;
  /** What its last fstat said of it (device, inode, size): FICLONE's checks read it rather than ask again. */
  seen?: { dev: bigint; ino: bigint; size: bigint };
  /** Made up by this personality (the directory /proc/self/fd): no handle, and nothing to pass on to a child. */
  virtual?: boolean;
  /** F_SETOWN and F_SETSIG: kept and reported (no SIGIO is ever sent). */
  owner?: number;
  ioSignal?: number;
  /** Its lock owner for flock and open-file-description locks, made when it is first locked. */
  lock?: FsLockOwner;
  /** An inotify descriptor: `desc` is FileSwitch's watcher. */
  events?: boolean;
  /** A pidfd (pidfd_open): the process it watches; `desc` is the kernel's watch, readable once it has ended. */
  pidfd?: number;
  /** An epoll descriptor: its interest list, kept here (`desc` is EPOLL_DESC: no handle). */
  epoll?: Epoll;
  /** An eventfd, timerfd or POSIX queue (`desc` is the Sync module's), or a signalfd (`desc` is SIGNALFD_DESC: no handle). */
  anon?: "eventfd" | "timerfd" | "signalfd" | "mqueue";
  /** A timerfd's clock (timerfd_create's clockid). */
  clock?: number;
  /**
   * A timerfd set with TFD_TIMER_ABSTIME and TFD_TIMER_CANCEL_ON_SET on the time of day (`cancelOnSet`), and one such
   * thawed from a suspended session (`cancelled`): the time of day has jumped, so, as Linux's timerfd_resume() has it, its
   * next read is ECANCELED, once, its count let go, and it is readable until then.
   */
  cancelOnSet?: boolean;
  cancelled?: boolean;
  /** A signalfd's signals: 1 to 32, and 33 to 64. */
  sigmask?: [number, number];
  /** In a process with threads: what the thread group knows it by. */
  uid?: number;
  /** A netlink socket (`desc` is netlinkDesc's: no handle; `virtual`, so not passed on to a child or kept by a suspend). */
  netlink?: Netlink;
}
/**
 * An epoll instance: what it watches, by descriptor. `file` is the open file the descriptor was
 * on when it was added (null until looked up again, after a fork, an exec or another thread's
 * change), so an entry whose descriptor was closed, or now names something else, is let go.
 * `off`: an EPOLLONESHOT entry that has been reported, until EPOLL_CTL_MOD. `seen`: an EPOLLET
 * entry's bits as last reported, 0 when it may be reported again (see #epollWait). `next`: where
 * the next report starts, so that with `maxevents` short of what is ready none is starved.
 */
interface EpollItem { fd: number; file: OpenFile | null; events: number; data: bigint; off: boolean; seen: number }
interface Epoll { items: Map<number, EpollItem>; next: number }
const EPOLL = { IN: 0x1, OUT: 0x4, ERR: 0x8, HUP: 0x10, RDNORM: 0x40, WRNORM: 0x100, RDHUP: 0x2000, EXCLUSIVE: 1 << 28, ONESHOT: 1 << 30, ET: 1 << 31 } as const;
/** A read-only file of the personality's own making, holding `data` (/proc/self/environ, /proc/self/maps): no handle. */
function madeFile(data: Uint8Array, st: FsStat): FsDescriptor {
  let pos = 0;
  const base: Record<string, unknown> = {
    handle: -1, drop: () => {}, dropAsync: async () => {}, getTerminal: () => err("notty"), waitReadable: () => ok(true), stat: () => ok(st),
    read: (len: number) => { const out = data.slice(pos, pos + len); pos += out.length; return ok(out); },
    readAt: (offset: bigint, len: number) => ok(data.slice(Number(offset), Number(offset) + len)),
    seek: (offset: bigint, whence: string) => {
      const to = (whence === "set" ? 0n : whence === "cur" ? BigInt(pos) : BigInt(data.length)) + offset;
      if (to < 0n) return err("inval");
      pos = Number(to);
      return ok(to);
    },
    write: () => err("badf"),
  };
  return new Proxy(base, { get: (t, k) => (k in t ? t[k as string] : () => err("inval")) }) as unknown as FsDescriptor;
}
/** What an epoll descriptor's `desc` is: no handle; reads and writes EINVAL, as on Linux; fstat an anonymous inode. */
const EPOLL_DESC = new Proxy({
  handle: -1, drop: () => {}, dropAsync: async () => {}, getTerminal: () => err("notty"), waitReadable: () => ok(true),
  stat: () => ok({ kind: "unknown", size: 0n, mtimeNs: 0n, mode: 0o600, ino: 0n, dev: 0n, nlink: 1 }),
} as Record<string, unknown>, { get: (t, k) => (k in t ? t[k as string] : () => err("inval")) }) as unknown as FsDescriptor;
/** What a signalfd's `desc` is: no handle; writes EINVAL; fstat an anonymous inode. (Its reads and readiness are the personality's.) */
const SIGNALFD_DESC = new Proxy({
  handle: -1, drop: () => {}, dropAsync: async () => {}, getTerminal: () => err("notty"), waitReadable: () => ok(true),
  stat: () => ok({ kind: "unknown", size: 0n, mtimeNs: 0n, mode: 0o600, ino: 0n, dev: 0n, nlink: 1 }),
} as Record<string, unknown>, { get: (t, k) => (k in t ? t[k as string] : () => err("inval")) }) as unknown as FsDescriptor;
/**
 * An AF_UNIX socket. `pair`: one end of a socketpair; `fresh`: made by socket(), with no handle
 * (UNBOUND) until it connects or listens; `listening`: the Net module's listener; `connected`:
 * one end of a pair the Net module made for connect or accept. `name` and `peer` are the bytes
 * of sun_path (a path and its NUL, or a NUL and an abstract name); `key` is how the Net module
 * knows the bound name; `peerPid` is for SO_PEERCRED.
 * `bound`: a datagram socket with a name, the Net module's receiver; a datagram
 * socket that is not a pair's sends to `dest` (connect's key) when no address is given.
 */
type UnixState = "pair" | "fresh" | "listening" | "connected" | "bound";
interface Unix {
  type: number; kept: Map<string, number>; state: UnixState; name?: Uint8Array; key?: string; peer?: Uint8Array; peerPid?: number; dest?: string;
  /** A loopback TCP socket's family: `name` and `peer` are then sockaddr_in or sockaddr_in6 bytes. */
  inet?: number;
}
/** What an AF_UNIX socket that is neither connected nor listening refers to: no handle, nothing to read (EINVAL). */
const UNBOUND = new Proxy({
  handle: -1, drop: () => {}, dropAsync: async () => {}, waitReadable: () => ok(true), getTerminal: () => err("notty"),
  poll: () => ok({ ready: FsReadiness.writable | FsReadiness.hangUp, bytes: 0 }),
} as Record<string, unknown>, { get: (t, k) => (k in t ? t[k as string] : () => err("inval")) }) as unknown as FsDescriptor;
/** What another thread's descriptor made up by the personality (O_PATH on a link) is to this one: every call EBADF. */
const GONE = new Proxy({ handle: -1, drop: () => {}, getTerminal: () => err("notty"), waitReadable: () => ok(true) } as Record<string, unknown>,
  { get: (t, k) => (k in t ? t[k as string] : () => err("badf")) }) as unknown as FsDescriptor;
/**
 * Network interfaces, as netlink (getifaddrs, if_nameindex) and the SIOCGIF* ioctls (if_nametoindex, if_indextoname) see
 * them: loopback alone. (What leaves OSSys goes through the Net module's relay or the browser, which have no interface
 * of a program's: a tunnel's address is the relay's, not one this machine answers on.)
 */
const INTERFACES = [{ index: 1, name: "lo", flags: 0x49 /* IFF_UP | IFF_LOOPBACK | IFF_RUNNING */, mtu: 65536, type: 772 /* ARPHRD_LOOPBACK */ }];
const IF_ADDRESSES: { index: number; family: number; prefix: number; address: number[] }[] = [
  { index: 1, family: 2, prefix: 8, address: [127, 0, 0, 1] },
  { index: 1, family: 10, prefix: 128, address: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1] },
];
const AF_NETLINK = 16;
const NLM = { REQUEST: 1, MULTI: 2, ACK: 4, DUMP: 0x300 } as const;
const RTM = { NEWLINK: 16, GETLINK: 18, NEWADDR: 20, GETADDR: 22 } as const;
/**
 * A netlink socket (AF_NETLINK, NETLINK_ROUTE): no handle; what it is sent is answered at once, from INTERFACES, into
 * `replies`, one datagram each, which recv takes. RTM_GETLINK and RTM_GETADDR dumps; anything else an NLMSG_ERROR.
 */
interface Netlink { replies: Uint8Array[]; port: number; /** The queue of a SIGEV_THREAD registration this socket stands for (musl's mq_notify), until its receive has been answered. */ mq?: FsDescriptor }
function netlinkReply(nl: Netlink, request: Uint8Array): number {
  if (request.length < 16) return -22;
  const rv = new DataView(request.buffer, request.byteOffset, request.byteLength);
  const type = rv.getUint16(4, true), flags = rv.getUint16(6, true), seq = rv.getUint32(8, true);
  const parts: Uint8Array[] = [];
  const message = (mtype: number, mflags: number, body: Uint8Array): void => {
    const out = new Uint8Array(16 + ((body.length + 3) & ~3)), v = new DataView(out.buffer);
    v.setUint32(0, 16 + body.length, true); v.setUint16(4, mtype, true); v.setUint16(6, mflags, true);
    v.setUint32(8, seq, true); v.setUint32(12, nl.port, true);
    out.set(body, 16);
    parts.push(out);
  };
  const attrs = (head: Uint8Array, list: [number, Uint8Array][]): Uint8Array => {
    const size = list.reduce((n, [, d]) => n + ((4 + d.length + 3) & ~3), head.length);
    const out = new Uint8Array(size), v = new DataView(out.buffer);
    out.set(head);
    let at = head.length;
    for (const [t, d] of list) { v.setUint16(at, 4 + d.length, true); v.setUint16(at + 2, t, true); out.set(d, at + 4); at += (4 + d.length + 3) & ~3; }
    return out;
  };
  const cstr = (t: string) => new TextEncoder().encode(t + "\0");
  const u32 = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };
  const family = request.length > 16 ? request[16] : 0;
  if ((type === RTM.GETLINK || type === RTM.GETADDR) && (flags & NLM.DUMP) === NLM.DUMP) {
    if (type === RTM.GETLINK) {
      for (const i of INTERFACES) {
        // struct ifinfomsg: family, pad, type, index, flags, change; then IFLA_ADDRESS (none: six zeros), IFLA_IFNAME, IFLA_MTU.
        const head = new Uint8Array(16), hv = new DataView(head.buffer);
        hv.setUint16(2, i.type, true); hv.setInt32(4, i.index, true); hv.setUint32(8, i.flags, true);
        message(RTM.NEWLINK, NLM.MULTI, attrs(head, [[1, new Uint8Array(6)], [2, new Uint8Array(6)], [3, cstr(i.name)], [4, u32(i.mtu)]]));
      }
    } else {
      for (const a of IF_ADDRESSES) {
        if (family && family !== a.family) continue;
        // struct ifaddrmsg: family, prefix length, flags (IFA_F_PERMANENT), scope (host), index; then IFA_ADDRESS, IFA_LOCAL, IFA_LABEL.
        const head = new Uint8Array(8), hv = new DataView(head.buffer);
        head[0] = a.family; head[1] = a.prefix; head[2] = 0x80; head[3] = 254; hv.setUint32(4, a.index, true);
        const name = INTERFACES.find((i) => i.index === a.index)!.name;
        const list: [number, Uint8Array][] = [[1, Uint8Array.from(a.address)]];
        if (a.family === 2) list.push([2, Uint8Array.from(a.address)], [3, cstr(name)]);
        message(RTM.NEWADDR, NLM.MULTI, attrs(head, list));
      }
    }
    message(3 /* NLMSG_DONE */, NLM.MULTI, new Uint8Array(4));
  } else {
    // NLMSG_ERROR: the error (0 is an acknowledgement) and the request's header.
    const body = new Uint8Array(20);
    new DataView(body.buffer).setInt32(0, -95 /* EOPNOTSUPP */, true);
    body.set(request.subarray(0, 16), 4);
    message(2, 0, body);
  }
  const all = new Uint8Array(parts.reduce((n, b) => n + b.length, 0));
  let at = 0;
  for (const b of parts) { all.set(b, at); at += b.length; }
  nl.replies.push(all);
  return request.length;
}
/** A netlink socket's `desc`: write is send, read is receive (EAGAIN with nothing to take: nothing more will come). */
function netlinkDesc(nl: Netlink): FsDescriptor {
  return new Proxy({
    handle: -1, drop: () => {}, dropAsync: async () => {}, getTerminal: () => err("notty"), waitReadable: () => ok(true),
    stat: () => ok({ kind: "socket", size: 0n, mtimeNs: 0n, mode: 0o777, ino: 0n, dev: 0n, nlink: 1 }),
    write: (data: Uint8Array) => { const n = netlinkReply(nl, data); return n < 0 ? err("inval") : ok(n); },
    read: (len: number) => { const r = nl.replies.shift(); return r ? ok(r.subarray(0, len)) : err("again"); },
    poll: () => ok({ ready: FsReadiness.writable | (nl.replies.length ? FsReadiness.readable : 0), bytes: nl.replies[0]?.length ?? 0 }),
  } as Record<string, unknown>, { get: (t, k) => (k in t ? t[k as string] : () => err("inval")) }) as unknown as FsDescriptor;
}
interface Sock {
  s: NetSocket;
  family: number;
  type: number;
  protocol: number;
  /** IP_RECVTTL: recvmsg hands back the time-to-live of what arrived. */
  recvTtl: boolean;
  /** Options accepted and kept here, by "level:name". */
  kept: Map<string, number>;
  /**
   * A WebSocket made a descriptor (SYS_RARE.ossys_websocket): `s` is then the WebSocket (`w`, the same object), whose
   * poll is a socket's; a read or a write is a receive or a send of it, `binary` saying how write sends.
   */
  ws?: { w: NetWebsocket; binary: boolean };
}
/** An open /dev/dsp: the classic OSS device, as the personality makes it from an Audio stream. */
/** `written` counts the bytes given to this stream, and `blocks` the fragments GETOPTR has already reported; `frag` and
    `frags` are what SETFRAGMENT asked for (a fragment's bytes, and how many), which hold what is buffered to so much. */
interface Dsp { s: AudioStream; rate: number; channels: number; fmt: DspFormat; written?: number; blocks?: number; frag?: number; frags?: number; buffer?: number }
interface Fd { file: OpenFile; cloexec: boolean }
/** A call that asks whether a descriptor is ready, prepared for core.first or core.all, and how to read its answer (null: ask again the old way). */
interface Wait { call: KernelCall; bits(status: number, payload: Uint8Array): number | null }
/** The call ring's status for a method an object does not have. */
const NO_SUCH_METHOD = 3;

/** An open file as fork, exec and SCM_RIGHTS carry it: its handle (-1 for none) and what this personality keeps about it. */
interface SavedFile {
  handle: number; flags: number; kind: FsFileType | null; path: string | null; borrowed?: boolean;
  sock?: [family: number, type: number, protocol: number];
  /** A WebSocket's descriptor (with `sock`): 1 if write sends binary messages, 0 text. */
  ws?: number;
  unix?: [type: number, state: UnixState, name: number[] | null, key: string | null, peer: number[] | null, peerPid: number, dest?: string | null];
  /** With `unix`: a loopback TCP socket's family. */
  inet?: number;
  dsp?: [rate: number, channels: number, fmt: DspFormat];
  /** Its lock owner's handle (fork and exec only: not sent with SCM_RIGHTS). */
  lock?: number;
  /** An inotify descriptor. */
  events?: true;
  /** A pidfd's process. */
  pidfd?: number;
  /** An eventfd, timerfd, signalfd or POSIX queue, a timerfd's clock (and TFD_TIMER_CANCEL_ON_SET) and a signalfd's mask. */
  anon?: NonNullable<OpenFile["anon"]>;
  clock?: number;
  cancelOnSet?: 1;
  sigmask?: [number, number];
  /** An epoll descriptor's interest list: descriptor, events, data (a decimal string), reported if EPOLLONESHOT (1). */
  epoll?: [fd: number, events: number, data: string, off: number][];
}

/**
 * A file mapped into memory (mmap of a file): a copy of its bytes from `offset`, at `at` for
 * `len` bytes (whole pages). One that is shared and open for writing is written back, the
 * bytes that differ from `snap` (what the file held as far as this process knows), at msync,
 * munmap, exit, exec and fork.
 */
interface Mapping { at: number; len: number; file: OpenFile; offset: bigint; snap: Uint8Array | null; /** In a process with threads, the snapshot is in the program's memory, here. */ snapAt?: number }

/** What fork copies to the child and exec passes to the next program, beyond memory. */
interface SavedState {
  /** Exec and posix_spawn, of a traced process: its place in ptrace's table. First, so that the program's worker sees it in the state's first bytes (process-worker.ts). */
  ptrace?: SavedTrace;
  /** prctl(PR_SET_DUMPABLE, 0) was said. */
  undumpable?: 1;
  /** A freeze only: the signal asked for at the parent's end (PR_SET_PDEATHSIG), which the kernel reads in the call buffer. */
  parentSignal?: number;
  cwd: string;
  /** The path of the program being run, as /proc/self/exe says it. */
  exe?: string;
  umask: number;
  files: SavedFile[];
  /** Which of `files` is the controlling terminal, if the process has one. */
  ctty?: number;
  fds: [fd: number, file: number, cloexec: boolean][];
  /** Handles the next program should close as it starts (close-on-exec). */
  close: number[];
  /** Signal handlers (fork) or just the ignored ones (exec), and the blocked set. */
  actions: [sig: number, handler: number, flags: number, mask: number, maskHigh?: number][];
  blocked: number;
  /** The real-time signals blocked (33 to 64; absent: none), kept across fork and exec as the rest of the mask is. */
  blockedHigh?: number;
  /** The nice value (absent: 0), which fork, exec and posix_spawn keep. */
  nice?: number;
  /** Exec only: alarm and ITIMER_REAL's time left and interval (ms), which POSIX carries across exec. */
  alarm?: [left: number, every: number];
  /** Exec only: ITIMER_VIRTUAL's and ITIMER_PROF's (ids -1, -2) processor time left and interval (ms). */
  itimers?: [id: number, left: number, every: number][];
  /** Fork only: the alternate signal stack (sigaltstack), at the same place in the child's copy of memory. */
  altStack?: { sp: number; size: number };
  /** Resource limits that are not the defaults: resource, soft, hard (decimal strings, for JSON). */
  limits?: [resource: number, soft: string, hard: string][];
  /** Exec only: the process's lock owner for record locks (its handle), and on how many files it holds them. */
  locks?: [handle: number, files: number];
  /** Exec and a freeze: the semaphore user's handle (System V semaphores' undo stays with the process). */
  semUser?: number;
  /** Exec only: descriptors closed on exec, whose record locks go (before their handles are closed). */
  released?: number[];
  /** Fork only: mapped files (at, length, which of `files`, offset, the snapshot written back against), and where memory mmap may hand out begins. */
  maps?: [at: number, len: number, file: number, offset: string, snap: Uint8Array | null][];
  base?: number;
  /** Fork only: the memory allocator's bookkeeping, and the stacks setjmp has saved. */
  free?: { at: number; len: number }[];
  heapEnd?: number;
  jumps?: [id: number, env: number, sp: number, stack: Uint8Array][];
  /** Fork only: the forking thread was not the process's first, so its stack begins at the thread entry, not at _start. */
  entry?: "thread";
  /** Fork only: the named semaphores open (their handles, and each semaphore's id). Exec closes them. */
  sems?: [handle: number, id: string][];
  /** The time the process has spent frozen that the monotonic clock did not count (ms; absent: none): fork, exec and posix_spawn pass it on. */
  asleep?: number;
  /** Fork only: the shared regions held (their handles, ids, places and sizes). Exec closes them. */
  regions?: [handle: number, id: number, at: number, size: number][];
  /** Fork only: the libraries loaded, which the child loads again at the same places. */
  dl?: SavedLinker;
  /** Fork only: the code the forking thread generated and loaded (code.ts), which the child loads again at the same table indices. */
  code?: SavedCode;
  /** A freeze only: what fork leaves out, for the same process carrying on in a new worker. */
  frozen?: Frozen;
}

/**
 * What a freeze keeps beyond a fork's state: the freeze function's type (see freeze.ts), the rest of a
 * sleep it interrupted, timers and the interval timer by the time left (milliseconds), where pending signals came from,
 * and the personality's own places in the program's memory.
 */
interface Frozen {
  wide: number; sleepLeft: number | null; alarm: [left: number, every: number] | null; timers: [number, Timer][]; origin: [number, Origin][];
  /** The sleep cut short was a relative one on the boot-time clock. */
  sleepBoot?: true;
  /**
   * Put in by the Checkpoint module at a thaw, never by a freeze: the time away that the monotonic clock did not count,
   * which CLOCK_BOOTTIME adds, and all the boot-time clock gained across the gap (ms).
   */
  away?: [slept: number, passed: number];
  blockedHigh: number; highUsed: boolean; altStack: { sp: number; size: number } | null; scratch: number; copyBuffer: number;
  nice: number; name: string; anonymous: number; jumpId: number;
  /** Its pixel surfaces: made again under their tokens before the program goes on. */
  surfaces?: SavedSurface[];
  /**
   * A process with threads: this thread's own (its slot in the group, the words it clears and walks as it
   * ends, its name), the group's block as this thread saw it at rest (the Checkpoint module keeps the latest), and, in the
   * first thread's at a thaw, each other thread's stack, globals and what its personality kept, to start it again.
   */
  thread?: { tid: number; slot: number; clearTid: number; robust: number; name: string | null };
  group?: SavedGroup;
  threads?: { asyncify: number; globals: Record<string, number>; frozen: Frozen }[];
  /** The answer of an interface call that did not wait, kept for the call made again (a freeze due at it). */
  stashed?: [status: string, payload: number[]];
  /** A process with threads that has loaded libraries: where this thread's thread-local storage of each is (-1: none), kept for a thread thawed. */
  dlTls?: number[];
}

/** An open file as the thread group keeps it: as fork passes it on, and what only threads need. */
type SharedFile = SavedFile & { uid: number; virtual?: true; /** A netlink socket: its port (each thread has its own replies; musl's mq_notify makes one in one thread and receives in another). */ netlink?: number; kept?: [string, number][]; recvTtl?: boolean; owner?: number; ioSignal?: number };
/** The thread group's three sections, as #share writes them. */
type SharedSections = [
  { fds: [number, number, boolean][]; files: SharedFile[]; ctty: number | null; maps: [number, number, number, string, number][]; record: [number, number] | null },
  { free: { at: number; len: number }[]; base: number; heapEnd: number },
  {
    cwd: string; exe: string | null; umask: number; name: string; nice: number; noChildWait: boolean; anonymous: number;
    actions: [number, number, number, number, number][]; alarm: [number, number] | null; timers: [number, Timer][];
    limits: [number, string, string][]; origin: [number, Origin][]; sems: [number, string][]; regions: [number, number, number, number][];
  },
];

/**
 * Which sections of what a thread group keeps a system call may change,
 * as a mask of 1 << SECTION; 0 for the calls that change none of it, which take no lock. Anything
 * not named here may change anything.
 */
function touches(n: number, d: number, a: number): number {
  switch (n) {
    case SYS.read: case SYS.write: case SYS.readv: case SYS.writev: case SYS.pread64: case SYS.pwrite64:
    case SYS.statx: case SYS.statfs: case SYS.fstatfs: case SYS.getcwd: case SYS.llseek: case SYS.getdents64: case SYS.readlinkat:
    case SYS.faccessat: case SYS.faccessat2: case SYS.fsync: case SYS.fdatasync: case SYS.sendto: case SYS.recvfrom:
    case SYS.getsockname: case SYS.getpeername: case SYS.getsockopt:
    case SYS.ppoll_time64: case SYS.pselect6_time64: case SYS.nanosleep: case SYS.clock_nanosleep_time64: case SYS.clock_gettime64: case SYS.clock_getres_time64:
    case SYS.getpid: case SYS.getppid: case SYS.gettid: case SYS.getuid: case SYS.geteuid: case SYS.getgid: case SYS.getegid: case SYS.set_tid_address:
    case SYS.sched_yield: case SYS.sched_getaffinity: case SYS.getpriority: case SYS.getrandom: case SYS.uname: case SYS.sysinfo: case SYS.times: case SYS.getrusage:
    case SYS.waitid: case SYS.getpgid: case SYS.getsid: case SYS.setpgid:
    case SYS.rt_sigprocmask: case SYS.rt_sigsuspend: case SYS.rt_sigpending: case SYS.sigaltstack: case SYS.tkill: case SYS.tgkill:
    case SYS.mprotect: case SYS.madvise: case SYS.exit:
    case 99: case 100: case 422: // set_robust_list, get_robust_list, futex
      return 0;
    // The Sync module's queues and semaphores, and a timerfd's setting: nothing of the group's (a wait must not hold its lock).
    case 181: case 184: case 186: case 187: case 188: case 189: case 190: case 191: case 193: case 418: case 419: case 420: case 410: case 411:
      return 0;
    // Making an eventfd, a timerfd, a signalfd or a POSIX queue, and mq_setattr: the open files.
    case 19: case 74: case 85: case 180: case 185: return 1 << SECTION.FILES;
    case SYS.mmap2: return (d & 0x100033) === 0x22 ? 1 << SECTION.MEMORY : (1 << SECTION.MEMORY) | (1 << SECTION.FILES);
    case SYS.brk: return 1 << SECTION.MEMORY;
    case SYS.munmap: case SYS.mremap: return (1 << SECTION.MEMORY) | (1 << SECTION.FILES);
    case SYS.rt_sigaction: case SYS.umask: case SYS.chdir: case SYS.fchdir: case SYS.setpriority: case SYS.prlimit64:
    case SYS.getitimer: case SYS.setitimer: case SYS.kill: case SYS.prctl:
      return 1 << SECTION.PROCESS;
    // Named semaphores: opening and closing change the process's table of them; a wait or a post changes nothing.
    case SYS_RARE.ossys_sem: return a === SEM.OPEN || a === SEM.CLOSE ? 1 << SECTION.PROCESS : 0;
    // Shared regions: the same (each operation that gives or closes a handle: KEYED and SHMAT, which Blink's threads use,
    // were left out, so a handle one thread opened was not one the others held); a wait, a wake or a look changes nothing.
    case SYS_RARE.ossys_shared: return a === REGION.CREATE || a === REGION.OPEN || a === REGION.CLOSE || a === REGION.KEYED || a === REGION.SHMAT || a === REGION.SHMPEER ? 1 << SECTION.PROCESS : 0;
    // WebSockets: making a descriptor changes the open files; a receive, a send or a close changes nothing, as read and write.
    case SYS_RARE.ossys_websocket: return a === WS.OPEN || a === WS.ADOPT ? 1 << SECTION.FILES : 0;
    // epoll: its interest list is kept with the open files (a wait marks what it reports, and lets go of closed entries).
    case SYS_RARE.epoll_create1: case SYS_RARE.epoll_ctl: case SYS_RARE.epoll_pwait: case SYS_RARE.epoll_pwait2: return 1 << SECTION.FILES;
    default: return ALL_SECTIONS;
  }
}

/** Waits Linux never restarts after a handler, whatever SA_RESTART says (pause() is a poll). */
const neverAfterHandler = (n: number) => n === SYS.ppoll_time64 || n === SYS.pselect6_time64 || n === SYS_RARE.ossys_sem || n === SYS_RARE.ossys_shared || n === SYS_RARE.epoll_pwait || n === SYS_RARE.epoll_pwait2
  // (System V's msgsnd, msgrcv, semop and semtimedop, as signal(7) lists them.)
  || n === 188 || n === 189 || n === 193 || n === 420;

type Suspension = { why: "fork" } | { why: "freeze" } | { why: "setjmp"; env: number } | { why: "longjmp"; env: number; value: number };

/** A stack setjmp saved: its jmp_buf, the stack pointer then, the saved WebAssembly stack, and how many handlers were running. */
interface Jump { env: number; sp: number; stack: Uint8Array; depth: number }

/**
 * A longjmp from a signal handler to a setjmp made outside it. The handler was
 * called by the personality, so JavaScript frames lie between it and that setjmp, which Asyncify
 * cannot unwind; nothing below the handler needs saving, since a longjmp abandons it, so the
 * program's frames are left by this exception instead (WebAssembly lets it pass), and the loop
 * that runs the setjmp's level (#drive, or #handle for a handler's own setjmp) puts back the
 * stack the setjmp saved.
 */
class HandlerJump {
  readonly jump: Jump;
  readonly value: number;
  constructor(jump: Jump, value: number) { this.jump = jump; this.value = value; }
}

interface AsyncifyExports {
  asyncify_start_unwind(buf: number): void;
  asyncify_stop_unwind(): void;
  asyncify_start_rewind(buf: number): void;
  asyncify_stop_rewind(): void;
}

interface Action { handler: number; flags: number; mask: number; maskHigh: number }

const utf8 = new TextEncoder();
const text = new TextDecoder();

/** The interpreter and its one optional argument from a script's "#!" line, or null if there is none. */
export function shebang(head: Uint8Array): string[] | null {
  if (head[0] !== 0x23 || head[1] !== 0x21) return null;
  const end = head.indexOf(10);
  const line = text.decode(head.subarray(2, end < 0 ? head.length : end)).trim();
  if (!line) return null;
  const space = line.search(/\s/);
  return space < 0 ? [line] : [line.slice(0, space), line.slice(space).trim()];
}

/** Joins and normalises: "/a/b" + "../c" is "/a/c". The result is absolute, with no trailing slash. */
export function resolvePath(cwd: string, path: string): string {
  const out: string[] = [];
  for (const part of (path.startsWith("/") ? path : `${cwd}/${path}`).split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return `/${out.join("/")}`;
}

/**
 * A path as FileSwitch is to walk it, from the root without the leading "/": `path` after `cwd`
 * (a physical path, with no links in it), a ".." at the start of `path` taken off against `cwd`,
 * and one after a name of `path` kept, since that name may be a symbolic link and POSIX's
 * "link/.." is the parent of what it points to (FileSwitch walks it).
 */
export function walkPath(cwd: string, path: string): string {
  const out: string[] = path.startsWith("/") ? [] : cwd.split("/").filter(Boolean);
  let named = false;
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") { if (named) out.push(".."); else out.pop(); continue; }
    named = true;
    out.push(part);
  }
  return out.join("/") || ".";
}

function concat(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0]!.slice();
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

export class Posix {
  readonly #o: PosixOptions;
  readonly #fds = new Map<number, Fd>();
  /**
   * The controlling terminal: what /dev/tty means to this process. It is the terminal the
   * process (or the ancestor it was forked or exec'ed from) started with as standard input,
   * output or error, and stays so however those are redirected later: a program asking for a
   * password reads the user's terminal even when its input is a pipe.
   */
  #ctty: OpenFile | null = null;
  #memory!: WebAssembly.Memory;
  #pages = 0;
  #cwd: string;
  /** The path of the program this process is running, if known (readlink of /proc/self/exe). */
  #exe: string | null;
  #umask = 0o022;
  readonly #clear = new Clearer();
  /** Page ranges returned by munmap, available to later mmaps. */
  #free: { at: number; len: number }[] = [];
  /** Where the memory mmap hands out begins (the program's own data and stack are below it): MAP_FIXED may not go lower. */
  #base = 0;
  /** The top of the program's C stack, which sits first in memory (the stack pointer the program starts with): /proc/self/maps. */
  #stackTop = 0;
  /** Files mapped into memory. */
  #maps: Mapping[] = [];
  /** The process's lock owner for POSIX record locks, once it has locked something, and on how many files it holds them. */
  #recordOwner: FsLockOwner | null = null;
  /** The named semaphores this process has open, by handle, with each one's id. */
  #sems = new Map<number, { s: SyncSemaphore; id: string }>();
  #recordFiles = 0;
  #heapEnd = 0;
  #exports!: WebAssembly.Exports;
  /** Where Asyncify saves the stack, once allocated. */
  #asyncify = 0;
  /** Why the stack is being unwound, between an import starting it and `run` acting on it. */
  #suspended: Suspension | null = null;
  /** Set while the stack is being rewound: what the import at the bottom should return. */
  #resume: { value: number } | null = null;
  /** What to do for each signal that is not left at its default. */
  #actions = new Map<number, Action>();
  /** Blocked signals: bit n-1 for signal n. (Signals above 32 are accepted and ignored.) */
  #blocked = 0;
  #blockedHigh = 0;
  /** What the kernel was last told of the real-time signals (handled, ignored, blocked: see #reportSignals). */
  readonly #highSent = new Int32Array(3);
  /** Whether this program has waited for a real-time signal (sigtimedwait): the kernel is then told what it blocks of them. */
  #highUsed = false;
  /** The Sync module's semaphore user (semop's SEM_UNDO), made at the first semop and kept across exec; a forked child makes its own. */
  #semUser: SyncSemaphoreUser | null = null;
  /** Blocked signals told to the kernel as caught while a signalfd is waited for (#awaitReady), so that one ends the wait. */
  #watching = 0;
  /**
   * ptrace (ptrace.ts): the part, in a program that imports it or was started traced; whether this process is traced
   * now (the one field a system call tests, at its entry and at its exit); and the signals the kernel is told this
   * process catches for ptrace's sake, whatever it does with them (all of them for a tracee, so that its tracer
   * sees each first; SIGCHLD for a tracer, whose wait it wakes).
   */
  #trace: Ptrace | undefined;
  #traced = false;
  /** prctl(PR_SET_DUMPABLE): 0 says no tracer may attach. Kept across fork and, unlike Linux's, across exec. */
  #dumpable = true;
  #catching = 0;
  /** What the kernel was last told of SA_NOCLDWAIT (a fork's child starts with its parent's; exec ends it). */
  #noChildWait = false;
  /** How many signal handlers are running right now. */
  #inHandler = 0;
  /** The interval timer (setitimer, alarm): when it next goes off, as a performance.now() reading; 0 when it is not set. */
  #alarmAt = 0;
  /** And how long after that it goes off again, in milliseconds; 0 for once only. */
  #alarmEvery = 0;
  /** The niceness setpriority was given: reported back, with no effect on scheduling. */
  #nice = 0;
  /** The name prctl(PR_SET_NAME) gave the process (at most 15 bytes). */
  #name: string;
  /** The name prctl(PR_SET_NAME) gave this thread, which the kernel also keeps for /proc (null: the process's, `#name`). */
  #threadName: string | null = null;
  /** Some epoll descriptor of this process has an EPOLLET entry: an EAGAIN may re-arm one (#rearm). */
  #edged = false;
  /** Resource limits (getrlimit, setrlimit): RLIMIT_NOFILE and RLIMIT_NPROC are enforced, the rest kept and reported. */
  #limits = new Map<number, [bigint, bigint]>(DEFAULT_LIMITS);
  /** The other timers: ITIMER_VIRTUAL and ITIMER_PROF (ids -1, -2), and timer_create's (ids 0 up). Not inherited by fork; exec keeps the first two (SavedState.itimers). */
  #timers = new Map<number, Timer>();
  /** Timers' signals sent and not yet taken, counted (Timer.queued). */
  #timerSends = 0;
  /** Where the signals now pending came from, where this process knows (for siginfo). */
  #origin = new Map<number, Origin>();
  /** sigaltstack: the stack handlers with SA_ONSTACK run on, and whether one is running there now. */
  #altStack: { sp: number; size: number } | null = null;
  /** The program runs its handlers itself, after a system call returns: its C library has __ossys_signalled. */
  #trampoline = false;
  /** While a system call made with that is under way: #deliver sets one handler aside (#queued) instead of running it. */
  #deferring = false;
  #queued: Queued | null = null;
  /** The thread group's mark of the freeze this thread took (threads.ts, `wakeForFreeze`), cleared as it carries on. */
  #freezeMark = 0;
  /** Whether each filing system (by device number) is read-only, as far as access(W_OK) has asked. */
  #readOnly = new Map<bigint, boolean>();
  /** Whether each filing system (by device number) keeps no modes from one session to the next, as far as `#runsUnmarked` has asked. */
  #modeless = new Map<bigint, boolean>();
  /** For naming the files O_TMPFILE and memfd_create make. */
  #anonymous = 0;
  /** A buffer in the program's memory for sendfile and its kin, once one is needed. */
  #copyBuffer = 0;
  /** Devices whose filing system has no copy-at (FICLONE answers EOPNOTSUPP there at once). */
  readonly #noClone = new Set<bigint>();
  /** Whether a handler ran while the system call now being made was waiting, and what it asked for. */
  #during: "none" | "restart" | "interrupt" = "none";
  /** Memory for the siginfo and context a three-argument handler is given. */
  #scratch = 0;
  /** A freeze: the freeze function's type (freeze.ts), and what is left of a sleep it cut short (milliseconds). */
  #wide: number | null = null;
  /** A wait-path program's list, read at its first freeze: null if it has none. */
  #listed: Set<number> | null | undefined;
  /** Where its calls inside a catch body are: read at the first freeze. */
  #caughtAt: Set<number> | null | undefined;
  /** OSSYS_FREEZE_RECORD: each wait rehearses a freeze, and the stack at it is noted, for a wait-path list. */
  #record = false;
  #recorded = new Set<number>();
  #rehearse = false;
  /** When a call was last rehearsed (a recording run's sample of the calls a busy program makes); none in its first two seconds, its start. */
  #sampled = performance.now() + 2000;
  #busy = false;
  #recordFrom = 0;
  /** OSSYS_FREEZE_RECORD's "wait=<ms>": how long a call must have waited to be rehearsed (10 ms unless said), so that a recording of a program at rest leaves out its short waits. */
  #recordWait = 10;
  #stashed: { status: string; payload: Uint8Array } | null = null;
  #sleepLeft: number | null = null;
  /** When the last relative sleep was to end (performance.now() terms), for a freeze that cuts it short. */
  #sleptTo = 0;
  /** The sleep a freeze cut short was a relative one on the boot-time clock. */
  #sleepBoot = false;
  /**
   * The time this process has spent frozen that the monotonic clock did not count, summed over every thaw (ms): what
   * CLOCK_BOOTTIME reads beyond CLOCK_MONOTONIC, as Linux's counts suspend. 0 for a process never thawed.
   */
  #asleep = 0;
  /** The reply to the last native interface call, until the program collects it. */
  #reply: Uint8Array = new Uint8Array(0);
  /**
   * Stacks saved by setjmp, by the number setjmp wrote into the jmp_buf's first word (not by its
   * address: a program may copy a jmp_buf away and back, as bash does with `top_level`, and the
   * copy must take it back to where that setjmp was).
   */
  #jumps = new Map<number, Jump>();
  #jumpId = 0;
  /** This thread's id: the pid, but in a thread that is not the process's first. */
  #tid: number;
  /** set_tid_address and CLONE_CHILD_CLEARTID: the word cleared and woken when this thread ends (a program with threads). */
  #clearTid = 0;
  /** set_robust_list: this thread's list of robust mutexes it holds (its head's address), walked when it ends as Linux's kernel walks it. */
  #robust = 0;
  /**
   * Threads: the process's thread group, made when its first thread
   * is created, and this thread's slot in it; null for a process with one thread. With a group,
   * what is kept here per process is a copy of the group's, `#gens` the generation of each section
   * the copy is of and `#texts` what was last read or written of it; `#holding` while a call holds
   * the group's lock, and the sections it may change.
   */
  #group: ThreadGroup | null = null;
  #slot = 0;
  #gens = [0, 0, 0];
  #texts = ["", "", ""];
  #holding = false;
  #holdMask = 0;
  #holdDepth = 0;
  /** A call to the kernel made under the group's mask lock: it keeps the group's lock too (see #reportSignals). */
  #underMaskLock = false;
  #uids = 0;
  /**
   * Dynamic linking: this thread's loader, made at the first
   * dlopen (or by fork or a new thread, for libraries already loaded), the `ossys` imports it gives
   * libraries, and what a forked child is to load again.
   */
  #linker: Linker | null = null;
  #ossys: Record<string, unknown> = {};
  #dlSaved: SavedLinker | null = null;
  /**
   * Libraries loaded while other threads run (#dlShare): whether this program can load any (it imports dl_*), the
   * generation of the thread group's record this thread has caught up with, how deep it holds the loader's lock, and
   * whether it is catching up now.
   */
  #dlWatch = false;
  #dlSeen = 0;
  #dlDepth = 0;
  #dlFollowing = false;
  #codeSaved: SavedCode | null = null;
  /** The user and group every process runs as: the session's, so constant. Nobody is root. */
  readonly #userId: number;
  readonly #groupId: number;
  /** Their groups: their own first, then those the gate's admin put them in. */
  readonly #groups: number[];

  constructor(options: PosixOptions) {
    this.#o = options;
    this.#code = options.code ? new options.code({
      table: () => this.#exports.__indirect_function_table as WebAssembly.Table, memory: () => this.#memory,
      exports: () => this.#exports, bytes: (at, len) => this.#bytes(at, len),
    }) : null;
    this.#dlWatch = options.linker !== undefined;
    this.#surfaces = options.surfaces ? new options.surfaces({
      memory: () => this.#memory.buffer,
      send: (message) => (this.#o.sendSurface ? (this.#o.sendSurface(message), true) : false),
      wait: (on, index, value, ms) => meteredWaitOn(this.#o.meter ?? this.#o.signals, on, index, value, ms),
    }) : null;
    this.#userId = options.user?.uid ?? 1000;
    this.#groupId = options.user?.gid ?? 1000;
    this.#groups = [this.#groupId, ...(options.user?.groups ?? []).filter((g) => Number.isInteger(g) && g > 0 && g !== this.#groupId)];
    this.#tid = options.thread?.tid ?? options.pid;
    this.#cwd = resolvePath("/", options.cwd);
    this.#exe = options.args[0]?.startsWith("/") ? resolvePath("/", options.args[0]) : null;
    this.#name = (options.args[0] ?? "").split("/").pop()!.slice(0, 15);
    this.#record = options.env.some(([k]) => k === "OSSYS_FREEZE_RECORD");
    // ("busy", and "from=<time>": nothing rehearsed before then (Date.now()), so that a program's start is left out;
    // "wait=<ms>": only waits as long.)
    const how = options.env.find(([k]) => k === "OSSYS_FREEZE_RECORD")?.[1].split(",") ?? [];
    this.#busy = how.includes("busy");
    this.#recordFrom = Number(how.find((w) => w.startsWith("from="))?.slice(5) ?? 0);
    this.#recordWait = Number(how.find((w) => w.startsWith("wait="))?.slice(5) ?? 10);
    if (options.thread) {
      // Another thread of a process: everything per process comes from the thread group.
      this.#joinGroup(options.thread.image);
      if (options.trace && options.thread.image.trace) this.#trace = new options.trace(this.#traceHost(), undefined, options.thread.image.trace.threads);
      return;
    }
    const saved = options.fork ? (options.fork.state as SavedState) : options.state ? (JSON.parse(text.decode(options.state)) as SavedState) : null;
    if (options.trace && (options.tracer || saved?.ptrace)) this.#trace = new options.trace(this.#traceHost(), saved?.ptrace);
    if (saved?.undumpable) this.#dumpable = false;
    if (saved?.frozen && saved.parentSignal) Atomics.store(options.signals, PARENT_SIGNAL_WORD, saved.parentSignal);
    if (!saved) {
      // One handle may be several of them: `2>&1` before an exec that enters a confinement, where the kernel passes on no
      // state. They are then one open file, so that closing one leaves the others. And the root stands for a stream that
      // was closed: it is the process's own, never dropped with a descriptor.
      const handleOf = (d: FsDescriptor) => (d as unknown as { handle: number }).handle;
      const given = new Map<number, OpenFile>();
      options.stdio.forEach((desc, i) => {
        const h = handleOf(desc), same = given.get(h);
        const file = same ?? this.#open(desc, i === 0 ? 0 : O.WRONLY, null, null);
        if (same) {
          same.refs++;
          if (same.flags === 0) same.flags = O.RDWR;
        } else if (h === handleOf(options.root)) file.borrowed = true;
        given.set(h, file);
        this.#fds.set(i, { cloexec: false, file });
      });
      options.listening?.forEach((l, i) => {
        const file = this.#open(l.desc, O.RDWR, "fifo", null);
        // (A datagram socket handed over is the Net module's receiver, bound already: the system log's /dev/log.)
        file.unix = { type: l.type, kept: new Map(), state: l.type === SOCK_DGRAM ? "bound" : "listening", name: l.name };
        this.#fds.set(3 + i, { file, cloexec: false });
      });
      this.#ctty = [0, 1, 2].map((fd) => this.#fds.get(fd)?.file).find((f) => f?.desc.getTerminal().ok) ?? null;
      // (Held for as long as the process lives, whatever happens to the descriptors.)
      if (this.#ctty) this.#ctty.refs++;
      return;
    }
    // Carry on from a previous program (exec) or from the parent (fork): the handles are
    // already in this process's table under the same numbers.
    this.#cwd = saved.cwd;
    this.#exe = saved.exe ?? this.#exe;
    this.#umask = saved.umask;
    this.#asleep = saved.asleep ?? 0;
    this.#free = saved.free ?? [];
    this.#heapEnd = saved.heapEnd ?? 0;
    for (const [id, env, sp, stack] of saved.jumps ?? []) { this.#jumps.set(id, { env, sp, stack, depth: 0 }); this.#jumpId = Math.max(this.#jumpId, id); }
    this.#dlSaved = saved.dl ?? null;
    this.#codeSaved = saved.code ?? null;
    for (const [sig, handler, flags, mask, maskHigh] of saved.actions ?? []) this.#actions.set(sig, { handler, flags, mask, maskHigh: maskHigh ?? 0 });
    if (options.fork) this.#noChildWait = ((this.#actions.get(SIGCHLD)?.flags ?? 0) & SA_NOCLDWAIT) !== 0;
    this.#blocked = saved.blocked ?? 0;
    this.#blockedHigh = saved.blockedHigh ?? 0;
    this.#nice = saved.nice ?? 0;
    if (saved.altStack) this.#altStack = saved.altStack;
    // (Exec: the timers POSIX carries across it, as the time left; a new worker's clocks start afresh.)
    if (saved.alarm) { this.#alarmAt = performance.now() + saved.alarm[0]; this.#alarmEvery = saved.alarm[1]; }
    for (const [id, left, every] of saved.itimers ?? []) this.#timers.set(id, { clock: "cpu", clockId: 2, at: cpuTime() / 1000 + left, every, sig: id === -1 ? SIGVTALRM : SIGPROF, value: 0, overrun: 0, quiet: false });
    for (const [res, soft, hard] of saved.limits ?? []) this.#limits.set(res, [BigInt(soft), BigInt(hard)]);
    if (saved.locks && options.wrapLock) {
      // Record locks stay with the process across exec, but those on files closed on exec go.
      this.#recordOwner = options.wrapLock(saved.locks[0]);
      this.#recordFiles = saved.locks[1];
      for (const handle of saved.released ?? []) {
        try { const r = this.#recordOwner.release(options.wrap(handle)); if (r.ok) this.#recordFiles = r.value; } catch { /* (FileSwitch has gone) */ }
      }
    }
    if (saved.semUser !== undefined && options.wrapSemaphoreUser) this.#semUser = options.wrapSemaphoreUser(saved.semUser);
    for (const handle of saved.close) options.wrap(handle).drop();
    if (options.wrapSemaphore) for (const [h, id] of saved.sems ?? []) this.#sems.set(h, { s: options.wrapSemaphore(h), id });
    for (const [h, id, at, size] of saved.regions ?? []) this.#regions.table.set(h, { id, at, size });
    const files = saved.files.map((f) => this.#fileFrom(f));
    saved.files.forEach((f, i) => { if (f.lock !== undefined && options.wrapLock) files[i]!.lock = options.wrapLock(f.lock); });
    // (A thaw: the time of day has jumped, which a timerfd set to be cancelled by that is told at its next read.)
    if (saved.frozen) for (const f of files) if (f.cancelOnSet) f.cancelled = true;
    for (const [fd, file, cloexec] of saved.fds) {
      files[file]!.refs++;
      this.#fds.set(fd, { file: files[file]!, cloexec });
    }
    // (A fork: the child has the parent's memory, mapped files and all.)
    this.#base = saved.base ?? 0;
    for (const [at, len, file, offset, snap] of saved.maps ?? []) {
      files[file]!.refs++;
      this.#maps.push({ at, len, file: files[file]!, offset: BigInt(offset), snap });
    }
    if (saved.ctty !== undefined && files[saved.ctty]) {
      this.#ctty = files[saved.ctty]!;
      this.#ctty.refs++;
    }
    if (saved.frozen) this.#thawState(saved.frozen);
  }

  /** What a freeze kept beyond a fork's state, as `#frozenState` wrote it; times were kept as the time left. */
  #thawState(f: Frozen): void {
    const now = performance.now();
    this.#wide = f.wide;
    this.#sleepLeft = f.sleepLeft;
    // The time away: the boot-time clock counts it (the first thread adds it to the process's sum, the others are given
    // that); its timers keep their deadlines and a relative sleep on it is shortened by it, the rest keep their time left.
    const passed = f.away?.[1] ?? 0;
    if (f.away && !this.#o.thread) this.#asleep += f.away[0];
    if (f.sleepBoot && this.#sleepLeft !== null) this.#sleepLeft = Math.max(0, this.#sleepLeft - passed);
    if (f.alarm) { this.#alarmAt = now + f.alarm[0]; this.#alarmEvery = f.alarm[1]; }
    // (A signal a timer had sent and was waiting to be taken is not looked for again: the timer may send its next.)
    for (const [id, t] of f.timers) this.#timers.set(id, { ...t, queued: undefined, at: t.at && t.clock === "real" ? (now + t.at - (t.clockId === 7 || t.clockId === 9 ? passed : 0)) || 1e-3 : t.at });
    this.#origin = new Map(f.origin);
    this.#blockedHigh = f.blockedHigh; this.#highUsed = f.highUsed; this.#altStack = f.altStack;
    this.#scratch = f.scratch; this.#copyBuffer = f.copyBuffer; this.#nice = f.nice; this.#name = f.name; this.#anonymous = f.anonymous;
    this.#jumpId = Math.max(this.#jumpId, f.jumpId);
    if (f.surfaces?.length) this.#surfaces?.restore(f.surfaces);
    if (f.stashed) this.#stashed = { status: f.stashed[0], payload: Uint8Array.from(f.stashed[1]) };
    if (f.thread) { this.#clearTid = f.thread.clearTid; this.#robust = f.thread.robust; this.#threadName = f.thread.name; }
    // (The first thread of a process with threads: the group made again, read once the memory is back, in run.)
    if (f.group && !this.#o.thread && f.thread) {
      this.#group = ThreadGroup.restore(f.group, this.#o.meter ?? this.#o.signals);
      this.#slot = f.thread.slot;
      this.syscall = (n, a, b, c, d, e, g, defer) => this.#threadedSyscall(n, a, b, c, d, e, g, defer);
    }
  }

  #frozenState(): Frozen {
    const now = performance.now();
    return {
      wide: this.#wide ?? 0, sleepLeft: this.#sleepLeft, ...(this.#sleepBoot && this.#sleepLeft !== null ? { sleepBoot: true as const } : {}), alarm: this.#alarmAt ? [this.#alarmAt - now, this.#alarmEvery] : null,
      timers: [...this.#timers].map(([id, t]): [number, Timer] => [id, { ...t, at: t.at && t.clock === "real" ? t.at - now : t.at }]),
      origin: [...this.#origin], blockedHigh: this.#blockedHigh, highUsed: this.#highUsed, altStack: this.#altStack,
      scratch: this.#scratch, copyBuffer: this.#copyBuffer, nice: this.#nice, name: this.#name, anonymous: this.#anonymous, jumpId: this.#jumpId,
      ...(this.#surfaces ? { surfaces: this.#surfaces.save() } : {}),
      ...(this.#stashed ? { stashed: [this.#stashed.status, Array.from(this.#stashed.payload)] as [string, number[]] } : {}),
      ...(this.#group ? { thread: { tid: this.#tid, slot: this.#slot, clearTid: this.#clearTid, robust: this.#robust, name: this.#threadName }, group: this.#group.save() } : {}),
      ...(this.#group && this.#linker?.loaded ? { dlTls: this.#linker.tlsBases() } : {}),
    };
  }

  /** The function a freeze puts in table entry 0 (freeze.ts), calling #suspend: null if the program's table does not say its type. */
  #freezer(): unknown {
    this.#wide ??= wideParams(this.#exports.__indirect_function_table as WebAssembly.Table);
    return this.#wide === null ? null : freezeFunction(this.#wide, this.#record ? () => this.#note() : () => { this.#suspend({ why: "freeze" }); });
  }

  /**
   * Why a wait-path program cannot be frozen where it is, or "": its stack is read, and every frame of
   * its own must be one its list names, with none of the system's between them, down to its entry. A program with
   * Asyncify throughout needs no list; one with exceptions may still have its section ossys.caught (ELinks), and is
   * not frozen inside an open catch.
   */
  #stackWhy(midWork = false): string {
    if (this.#listed === undefined) this.#listed = freezeList(this.#o.module);
    if (this.#caughtAt === undefined) this.#caughtAt = caughtCalls(this.#o.module);
    if (!this.#listed && !this.#caughtAt) return "";
    const x = this.#exports as Record<string, unknown>;
    const index = (f: unknown) => (typeof f === "function" ? Number(f.name) : -1);
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = Infinity;
    const stack = new Error().stack ?? "";
    Error.stackTraceLimit = limit;
    const why = (this.#listed ? stackWhy(stack, this.#listed, [index(x._start), index(x.__ossys_thread_entry)], index(x.__ossys_signalled)) : "")
      || (this.#caughtAt && inCatch(stack, this.#caughtAt) ? "it was inside a C++ exception handler (an open catch), where it cannot be unwound" : "");
    // (A call that was not cut short, made in the middle of the program's work (a socket read that does not wait, a
    // poll that only looks): the freeze is left for a later call, and given up by the kernel if none comes in time.
    // Refused only at a wait the list does not name, where the program would stay: a call cut short, or route b's.)
    // (So too after a call that did not wait answered "signalled" because a freeze was due: its answer is kept.)
    if (why && this.#stashed) return LATER;
    if (why && midWork) {
      const frames = wasmFrames(stack);
      if (typeof frames !== "string" && !frames.includes(index(x.__ossys_call_signalled))) return LATER;
    }
    return why;
  }

  // ---- Recording a wait-path list (OSSYS_FREEZE_RECORD) ----
  // Each wait (and a sample of the other system calls) is a rehearsal of a freeze: an interface call that waited answers "signalled" (its real answer kept for
  // the call made again), and a system call that waited, or the one the C runtime makes for "signalled", answers
  // SIGNALLED with the freeze queued, so the program goes all the way to the freeze function, which notes the stack
  // there instead of unwinding it. The functions seen are printed as the process ends.
  #rehearsed(n: number, a: number, b: number, c: number, d: number, e: number, f: number): number {
    if (n === SYS_RARE.ossys_caught) return this.#caught();
    if (n === SYS_RARE.ossys_poll) return this.syscall(SYS.sched_yield, 0, 0, 0, 0, 0, 0, false);
    const from = performance.now();
    const r = this.syscall(n, a, b, c, d, e, f);
    const now = performance.now();
    if (this.#recordFrom && r !== SIGNALLED && !this.#rehearse && Date.now() < this.#recordFrom) return r;
    const waited = now - from >= this.#recordWait && WAITS.has(n);
    // (And with OSSYS_FREEZE_RECORD=busy, every 50 ms the next of the calls a main loop makes, whether it waited or not: a program busy drawing, paced by its screen,
    // may never wait in a system call, and a freeze is then taken at the first call it makes.
    // So the stacks at the calls it makes most are seen too.)
    const sampled = this.#busy && (SAMPLED.has(n) || (n === 422 && (b & 127) % 9 === 0)) && now - this.#sampled >= 50;
    if ((waited || this.#rehearse || sampled) && r !== SIGNALLED && !this.#queued && this.#trampoline && this.#inHandler === 0) {
      this.#sampled = now;
      this.#rehearse = false;
      this.#queued = { sig: 0, action: { handler: 0, flags: 0, mask: 0, maskHigh: 0 }, origin: undefined, mask: this.#blocked, call: [n, a, b, c, d, e, f], result: r, ran: "none" };
      return SIGNALLED;
    }
    return r;
  }

  #rehearsedCall(method: number, handle: number, ptr: number, len: number): number {
    const from = performance.now();
    const reply = this.#stashed ?? this.#o.call(method >>> 0, handle >>> 0, this.#bytes(ptr, len).slice());
    const again = this.#stashed !== null;
    this.#stashed = null;
    const now = performance.now();
    // (A sample of the calls that did not wait too, with OSSYS_FREEZE_RECORD=busy: a freeze due is taken after one.)
    // (And, as outside a recording, after any call while a freeze is due: the end of a recording run tries one.)
    const due = reply.status !== "signalled" && (Atomics.load(this.#o.signals, SIGNAL_WORD) & 0x80000000) !== 0;
    if (!again && (((now - from >= this.#recordWait || (this.#busy && now - this.#sampled >= 50)) && Date.now() >= this.#recordFrom) || due) && typeof this.#exports.__ossys_call_signalled === "function") {
      this.#sampled = now;
      this.#stashed = reply;
      this.#rehearse = true;
      this.#reply = new Uint8Array(4);
      return CALL_STATUS.indexOf("signalled");
    }
    this.#reply = reply.payload;
    return CALL_STATUS.indexOf(reply.status);
  }

  #note(): void {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = Infinity;
    const frames = wasmFrames(new Error().stack ?? "");
    Error.stackTraceLimit = limit;
    if (typeof frames === "string") return;
    const before = this.#recorded.size;
    // (The innermost is the freeze function's own, of a module of its own.)
    for (const f of frames.slice(1)) this.#recorded.add(f);
    if (this.#recorded.size === before) return;
    // (With the program's name: a process that execs another goes on under the same pid.)
    const line = `ossys-freeze-record ${this.#o.pid} ${JSON.stringify([...this.#recorded])} ${(this.#o.args[0] ?? "").split("/").pop()}`;
    console.log(line);
    // (And on its standard error, which reaches a console at once: a worker that never goes back to its event loop,
    // a program busy drawing, has what it logs held until it does, and lost when it is ended.)
    if (this.#group) this.#fresh();
    void this.#fds.get(2)?.file.desc.write(utf8.encode(`\n${line}\n`));
  }

  #save(forExec: boolean, exe = this.#exe): SavedState {
    const files: OpenFile[] = [];
    const fds: SavedState["fds"] = [];
    const close: number[] = [];
    for (const [fd, entry] of this.#fds) {
      // (Exec closes every POSIX queue's descriptor, close-on-exec or not, as Linux does.)
      if (entry.file.virtual || (forExec && (entry.cloexec || entry.file.anon === "mqueue"))) continue;
      if (!files.includes(entry.file)) files.push(entry.file);
      fds.push([fd, files.indexOf(entry.file), entry.cloexec]);
    }
    // The controlling terminal goes with the process, whether or not a descriptor still names it.
    if (this.#ctty && !files.includes(this.#ctty)) files.push(this.#ctty);
    // A forked child has the same memory, so the files mapped into it go too; exec ends the mappings.
    if (!forExec) for (const m of this.#maps) if (!files.includes(m.file)) files.push(m.file);
    const handleOf = (o: unknown) => (o as { handle: number }).handle;
    const released: number[] = [];
    if (forExec) {
      const gone = [...[...this.#fds.values()].map((e) => e.file), ...this.#maps.map((m) => m.file)];
      for (const file of gone) {
        const h = handleOf(file.desc);
        // (An open of /dev/tty has no handle of its own to close.)
        if (h >= 0 && !files.includes(file) && !close.includes(h) && !file.borrowed && !file.virtual) {
          close.push(h);
          if (file.lock) close.push(handleOf(file.lock));
          if (this.#recordFiles > 0 && this.#lockable(file)) released.push(h);
        }
      }
    } else if (this.#recordOwner) close.push(handleOf(this.#recordOwner)); // (a child's record locks are its own)
    // (A forked child's SEM_UNDO is its own, as on Linux: it makes its own semaphore user.)
    if (!forExec && this.#semUser) close.push(handleOf(this.#semUser));
    // Named semaphores are closed by exec, as POSIX has it; a forked child has the parent's.
    if (forExec) close.push(...this.#sems.keys());
    // Shared regions too (as mappings go with exec).
    if (forExec) close.push(...this.#regions.table.keys());
    // Across exec, handlers go back to the default but ignored signals stay ignored.
    const told = forExec ? this.#trace?.save() : undefined;
    const actions = [...this.#actions].filter(([, a]) => !forExec || a.handler === SIG_IGN)
      .map(([sig, a]): SavedState["actions"][number] => (a.maskHigh ? [sig, a.handler, a.flags, a.mask, a.maskHigh] : [sig, a.handler, a.flags, a.mask]));
    // Exec keeps alarm and the interval timers (POSIX), as the time left; fork does not (the child's are cleared).
    let timing: Pick<SavedState, "alarm" | "itimers"> = {};
    if (forExec && (this.#alarmAt !== 0 || this.#timers.has(-1) || this.#timers.has(-2))) {
      const now = performance.now();
      const itimers = [-1, -2].flatMap((id): [number, number, number][] => {
        const t = this.#timers.get(id);
        return t && t.at !== 0 ? [[id, ...this.#timerLeft(t)]] : [];
      });
      timing = { ...(this.#alarmAt !== 0 ? { alarm: [Math.max(this.#alarmAt - now, 0.001), this.#alarmEvery] as [number, number] } : {}), ...(itimers.length ? { itimers } : {}) };
    }
    return {
      ...(told ? { ptrace: told } : {}),
      ...(this.#dumpable ? {} : { undumpable: 1 as const }),
      cwd: this.#cwd, umask: this.#umask, fds, close, actions, blocked: this.#blocked, ...(exe ? { exe } : {}), ...(this.#asleep ? { asleep: this.#asleep } : {}),
      ...(this.#blockedHigh ? { blockedHigh: this.#blockedHigh } : {}), ...(this.#nice ? { nice: this.#nice } : {}), ...timing,
      ...(!forExec && this.#altStack ? { altStack: this.#altStack } : {}),
      ...(this.#limitsChanged() ? { limits: [...this.#limits].map(([res, [soft, hard]]): [number, string, string] => [res, String(soft), String(hard)]) } : {}),
      ...(this.#ctty ? { ctty: files.indexOf(this.#ctty) } : {}),
      files: files.map((f) => (f.lock ? { ...this.#describe(f), lock: handleOf(f.lock) } : this.#describe(f))),
      ...(forExec && this.#semUser ? { semUser: handleOf(this.#semUser) } : {}),
      ...(forExec && this.#recordOwner ? { locks: [handleOf(this.#recordOwner), this.#recordFiles] as [number, number], ...(released.length ? { released } : {}) } : {}),
      ...(forExec ? {} : {
        free: this.#free, heapEnd: this.#heapEnd, jumps: [...this.#jumps].filter(([, j]) => j.depth === 0).map(([id, j]): [number, number, number, Uint8Array] => [id, j.env, j.sp, j.stack]), base: this.#base,
        ...(this.#maps.length ? { maps: this.#maps.map((m): [number, number, number, string, Uint8Array | null] => [m.at, m.len, files.indexOf(m.file), String(m.offset), m.snapAt ? m.snap!.slice() : m.snap]) } : {}),
        ...(this.#sems.size ? { sems: [...this.#sems].map(([h, k]): [number, string] => [h, k.id]) } : {}),
        ...(this.#regions.table.size ? { regions: this.#heldRegions() } : {}),
      }),
    };
  }

  /** An open file made again from what fork, exec or the thread group passed on, with no references yet. */
  #fileFrom(f: SavedFile): OpenFile {
    const o = this.#o;
    if (f.dsp && o.wrapStream) {
      const s = o.wrapStream(f.handle);
      const [rate, channels, fmt] = f.dsp;
      return { ...this.#open(s as unknown as FsDescriptor, f.flags, f.kind, f.path), refs: 0, dsp: { s, rate, channels, fmt } };
    }
    if (f.ws !== undefined && f.sock && o.wrapWebsocket) {
      const w = o.wrapWebsocket(f.handle);
      const [family, type, protocol] = f.sock;
      return { ...this.#open(w as unknown as FsDescriptor, f.flags, "socket", null), refs: 0, sock: { s: w as unknown as NetSocket, family, type, protocol, recvTtl: false, kept: new Map(), ws: { w, binary: f.ws === 1 } } };
    }
    if (!f.sock || !o.wrapSocket) return { ...this.#restore(f.handle < 0 ? (f.epoll ? EPOLL_DESC : f.anon === "signalfd" ? SIGNALFD_DESC : UNBOUND) : o.wrap(f.handle), f), refs: 0 };
    const s = o.wrapSocket(f.handle);
    const [family, type, protocol] = f.sock;
    return { ...this.#open(s as unknown as FsDescriptor, f.flags, "socket", null), refs: 0, sock: { s, family, type, protocol, recvTtl: false, kept: new Map() } };
  }

  #open(desc: FsDescriptor, flags: number, kind: FsFileType | null, path: string | null): OpenFile {
    return { desc, refs: 1, flags, kind, path, listing: null, cursor: 0, sock: null, dsp: null };
  }

  /** An open file as it is passed on (fork, exec, SCM_RIGHTS). */
  #describe(f: OpenFile): SavedFile {
    const u = f.unix;
    // (A listener handed over at the start has no key until asked for one, as here: a freeze describes it by it.)
    if (u && !u.key && u.name && (u.state === "listening" || u.state === "bound")) {
      if (u.name[0] === 0) u.key = `@${String.fromCharCode(...u.name.subarray(1))}`;
      else { const end = u.name.indexOf(0), key = this.#unixKey(text.decode(u.name.subarray(0, end < 0 ? u.name.length : end))); if (typeof key === "string") u.key = key; }
    }
    return {
      handle: (f.desc as unknown as { handle: number }).handle, flags: f.flags, kind: f.kind, path: f.path,
      ...(f.borrowed ? { borrowed: true } : {}),
      ...(f.events ? { events: true as const } : {}),
      ...(f.pidfd ? { pidfd: f.pidfd } : {}),
      ...(f.anon ? { anon: f.anon, ...(f.clock !== undefined ? { clock: f.clock } : {}), ...(f.cancelOnSet ? { cancelOnSet: 1 as const } : {}), ...(f.sigmask ? { sigmask: [...f.sigmask] as [number, number] } : {}) } : {}),
      ...(f.epoll ? { epoll: [...f.epoll.items.values()].map((i): [number, number, string, number] => [i.fd, i.events, String(i.data), i.off ? 1 : 0]) } : {}),
      ...(f.sock ? { sock: [f.sock.family, f.sock.type, f.sock.protocol] as [number, number, number], ...(f.sock.ws ? { ws: f.sock.ws.binary ? 1 : 0 } : {}) } : {}),
      ...(u ? { unix: [u.type, u.state, u.name ? [...u.name] : null, u.key ?? null, u.peer ? [...u.peer] : null, u.peerPid ?? 0, u.dest ?? null] as SavedFile["unix"], ...(u.inet ? { inet: u.inet } : {}) } : {}),
      ...(f.dsp ? { dsp: [f.dsp.rate, f.dsp.channels, f.dsp.fmt] as [number, number, DspFormat] } : {}),
    };
  }

  /** An open file passed on (not a socket of the Net module, nor a sound device): what #describe said, on `desc`. */
  #restore(desc: FsDescriptor, f: SavedFile): OpenFile {
    const file = this.#open(desc, f.flags, f.kind, f.path);
    if (f.borrowed) file.borrowed = true;
    if (f.events) file.events = true;
    if (f.pidfd) file.pidfd = f.pidfd;
    if (f.anon) { file.anon = f.anon; if (f.clock !== undefined) file.clock = f.clock; if (f.cancelOnSet) file.cancelOnSet = true; if (f.sigmask) file.sigmask = [...f.sigmask]; }
    if (f.epoll) {
      file.epoll = { items: new Map(f.epoll.map(([fd, events, data, off]) => [fd, { fd, file: null, events, data: BigInt(data), off: off === 1, seen: 0 }])), next: 0 };
      if (f.epoll.some(([, events]) => events & EPOLL.ET)) this.#edged = true;
    }
    if (f.unix) {
      const [type, state, name, key, peer, peerPid, dest] = f.unix;
      file.unix = { type, kept: new Map(), state, ...(name ? { name: new Uint8Array(name) } : {}), ...(key ? { key } : {}), ...(peer ? { peer: new Uint8Array(peer) } : {}), peerPid, ...(dest ? { dest } : {}), ...(f.inet ? { inet: f.inet } : {}) };
    }
    return file;
  }

  /** An import object satisfying what `module` asks of the personality. */
  imports(): WebAssembly.Imports {
    let glPart: Gl | null = null;
    const imports = {
      ossys: {
        startup_size: () => this.#startup(0).size,
        startup: (buf: number) => {
          const s = this.#startup(buf);
          const v = this.#view();
          s.words.forEach((w, i) => v.setUint32(buf + i * 4, w, true));
          for (const [at, bytes] of s.strings) this.#bytes(buf + at, bytes.length).set(bytes);
        },
        syscall: this.#record ? (n: number, a: number, b: number, c: number, d: number, e: number, f: number) => this.#rehearsed(n, a, b, c, d, e, f)
          : (n: number, a: number, b: number, c: number, d: number, e: number, f: number) => (n === SYS_RARE.ossys_caught ? this.#caught() : n === SYS_RARE.ossys_poll ? this.syscall(SYS.sched_yield, 0, 0, 0, 0, 0, 0, false) : this.syscall(n, a, b, c, d, e, f)),
        // A program that runs its signal handlers itself (the C library's __ossys_signalled).
        // ptrace, by an import of its own (packages/c/include/ossys/ptrace.h): a program that has it is given the part that answers it.
        ptrace: (request: number, pid: number, addr: number, data: number) => this.syscall(117, request, pid, addr, data, 0, 0, false),
        signal_take: (frame: number) => this.#signalTake(frame),
        signal_return: (frame: number) => this.#signalReturn(frame),
        // Native interface calls (the Python `ossys` package uses these): make the call, then
        // collect the reply, whose size is not known beforehand.
        call: this.#record ? (method: number, handle: number, ptr: number, len: number) => this.#rehearsedCall(method, handle, ptr, len) : (method: number, handle: number, ptr: number, len: number) => {
          const again = this.#stashed;
          const reply = again ?? this.#o.call(method >>> 0, handle >>> 0, this.#bytes(ptr, len).slice());
          this.#stashed = null;
          // A freeze due (bit 32 of the signal word: the kernel's queue) in a program that takes route b:
          // a call that did not wait answers "signalled" too, its answer kept for the call made again, so that a
          // program that makes interface calls but no system call between frames (a game paced by its screen) comes
          // to sched_yield, where the freeze is taken if its stack allows, and left for a later call if not.
          // Where nothing is due, one load of the signal word.
          if (!again && reply.status !== "signalled" && Atomics.load(this.#o.signals, SIGNAL_WORD) & 0x80000000 && typeof this.#exports.__ossys_call_signalled === "function") {
            this.#stashed = reply;
            this.#reply = new Uint8Array(4);
            return CALL_STATUS.indexOf("signalled");
          }
          this.#reply = reply.payload;
          return CALL_STATUS.indexOf(reply.status);
        },
        reply_size: () => this.#reply.length,
        reply_read: (ptr: number) => { this.#bytes(ptr, this.#reply.length).set(this.#reply); },
        // The handle behind a file descriptor, so that an open file can be passed to an interface. -1 if not open.
        fd_handle: (fd: number) => {
          if (this.#group) this.#fresh();
          const entry = this.#fds.get(fd);
          return entry ? (entry.file.desc as unknown as { handle: number }).handle : -1;
        },
        // (RLIMIT_NPROC is looked at before the stack is unwound, not when it is replayed.)
        fork: () => (!this.#resume && this.#tooManyProcesses() ? -E.AGAIN : !this.#resume && this.#ffiDepth > 0 ? this.#ffiFork() : this.#suspend({ why: "fork" })),
        setjmp: (env: number) => this.#suspend({ why: "setjmp", env }),
        longjmp: (env: number, value: number) => this.#suspend({ why: "longjmp", env, value }),
        // dlopen and its family, for a program built with `ossys-cc -dynamic` (toolchains/musl/dl/dl.c).
        dl_open: (file: number, mode: number) => this.#dlOpen(file, mode),
        dl_sym: (handle: number, name: number) => this.#dlSym(handle, this.#cstring(name)),
        dl_check: (handle: number) => (this.#dl().check(handle) ? 1 : 0),
        dl_addr: (addr: number, file: number, fileLen: number, name: number, nameLen: number, base: number, at: number) => this.#dlAddr(addr >>> 0, file, fileLen, name, nameLen, base, at),
        dl_error: (buf: number, len: number) => this.#putString(this.#linker?.error ?? "", buf, len),
        // Pixel surfaces (packages/c/include/ossys/surface.h).
        ...this.#surfaces?.imports(),
        // Shared regions (packages/c/include/ossys/shared.h): reading, writing and atomics, no kernel call.
        ...this.#regions.imports(),
        // The browser's video decoder (packages/c/include/ossys/vdec.h; vdec.ts): not there unless the program was started for it.
        vdec: this.#o.vdec ? new this.#o.vdec.part({ ctl: this.#o.vdec.ctl, memory: () => this.#memory.buffer, wait: (on, index, value, ms) => meteredWaitOn(this.#o.meter ?? this.#o.signals, on, index, value, ms),
          surface: () => this.#surfaces?.header(glPart?.drawing() ?? 0) ?? null }).call : () => -E.NOSYS,
        // WebGPU (toolchains/ports/webgpu; webgpu.ts): the helper that has the device, or why there is none.
        webgpu: this.#webgpu(),
        // Code the program generates and loads (packages/c/include/ossys/code.h; code.ts).
        ...this.#code?.imports(),
        ...(this.#code ? { code_error: (buf: number, len: number) => this.#putString(this.#code!.error, buf, len) } : {}),
        // How many parameters the function at a table index takes (-1: none there), for the scientific Python's call
        // trampoline: extension modules built by Emscripten declare methods with fewer than Python passes.
        // A call through OSSys's libffi (ctypes in the scientific Python: toolchains/ports/python-sci/ffi).
        ffi_call: (fn: number, cif: number, rvalue: number, avalue: number, varargs: number) => this.#ffiCall(fn >>> 0, cif >>> 0, rvalue >>> 0, avalue >>> 0, varargs >>> 0),
        // (A closure's slot is the loader's to give: every thread's table has it, and a forked child's.)
        ffi_slot: () => this.#dlClosure((linker, publish) => linker.closureSlot(publish)),
        ffi_closure: (slot: number, closure: number) => this.#dlClosure((linker, publish) => (linker.closureSet(slot >>> 0, closure >>> 0, publish) ? 0 : -1)),
        ffi_free: (slot: number) => { this.#dlClosure((linker, publish) => (linker.closureSet(slot >>> 0, 0, publish) ? 0 : -1)); },
        fn_params: (index: number) => {
          try {
            const fn = (this.#exports.__indirect_function_table as WebAssembly.Table).get(index >>> 0) as unknown;
            return typeof fn === "function" ? fn.length : -1;
          } catch { return -1; }
        },
      } as Record<string, unknown>,
    };
    this.#ossys = imports.ossys;
    // OpenGL ES and EGL: their own import module, there only for a program that imports it.
    glPart = this.#o.gl ? new this.#o.gl({
      memory: () => this.#memory.buffer,
      frames: (token) => this.#surfaces!.frames(token),
      wait: (on, index, value, ms) => meteredWaitOn(this.#o.meter ?? this.#o.signals, on, index, value, ms),
      waitAsync: (on, index, value, ms) => meteredWaitOnAsync(this.#o.meter ?? this.#o.signals, on, index, value, ms),
      suspends: this.#suspends,
      warn: (line) => void this.#fds.get(2)?.file.desc.write(utf8.encode(`${this.#o.args[0] ?? "program"}: ${line}\n`)),
    }) : null;
    const gl = glPart ? { ossys_gl: glPart.imports() } : {};
    // A program with threads imports its memory, and starts threads.
    if (!this.#o.memory) return { ...imports, ...gl } as WebAssembly.Imports;
    imports.ossys.thread_spawn = (start: number) => this.#threadSpawn(start);
    return { ...imports, ...gl, env: { memory: this.#o.memory } } as WebAssembly.Imports;
  }

  /**
   * fork, setjmp and longjmp all work by saving the call stack with Asyncify. Each import
   * lands here twice. The first time it starts unwinding the stack and returns, so that the
   * program falls all the way out to `run`, which does the real work and rewinds. The rewind
   * brings execution back to the same import call, and this time it returns the result.
   */
  /**
   * A call made from inside a catch body has returned (SYS_RARE.ossys_caught). If the stack is
   * being unwound for fork, setjmp or longjmp, it has reached code Asyncify did not instrument,
   * which would now carry on as if that call had returned: the program is ended here instead,
   * saying why.
   */
  #caught(): number {
    if (!this.#suspended) return 0;
    const what = this.#suspended.why;
    this.#suspended = null;
    this.#fds.get(2)?.file.desc.write(utf8.encode(`${this.#o.args[0] ?? "program"}: ${what} was called where a C++ exception handler is open (in a catch block, in a destructor an exception is running, or in code reached only through a handler): not supported\n`));
    this.#o.core.exit(134);
    throw new PosixExit(134); // (not reached: the kernel has stopped this worker)
  }

  #webgpu(): (op: number, ring: number, words: number) => number {
    const w = this.#o.webgpu;
    if (typeof w !== "object") return () => w ?? -E.NOSYS;
    return w.part(w.ctl, (on, index, value, ms) => meteredWaitOn(this.#o.meter ?? this.#o.signals, on, index, value, ms));
  }
  /**
   * libffi's ffi_call (ffi.h): calls the function at table index `fn` as the call interface `cif`
   * describes, following WebAssembly's C ABI: integers, pointers and floating point by value (64-bit
   * integers as BigInt, long double as two 64-bit halves), a structure by its address unless it
   * holds a single scalar (then as that scalar), a variadic call's extra arguments in a buffer
   * passed last, and a result that is a long double or a structure (not of a single scalar)
   * written through an address passed first. A function called from JavaScript is given as many
   * arguments as it takes, whatever its signature.
   */
  #ffiCall(fn: number, cif: number, rvalue: number, avalue: number, varargs: number): void {
    const v = this.#view();
    const u32 = (at: number) => v.getUint32(at, true);
    const { kind, single } = this.#ffiTypes();
    const [LONGDOUBLE, VOID] = [4, 0];
    const read = (t: number, at: number): number | bigint => {
      switch (kind(t)) {
        case 5: return v.getUint8(at);
        case 6: return v.getInt8(at);
        case 7: return v.getUint16(at, true);
        case 8: return v.getInt16(at, true);
        case 11: return v.getBigUint64(at, true);
        case 12: return v.getBigInt64(at, true);
        case 2: return v.getFloat32(at, true);
        case 3: return v.getFloat64(at, true);
        default: return v.getInt32(at, true);
      }
    };
    const nargs = u32(cif + 4), types = u32(cif + 8), rtype = u32(cif + 12), nfixed = u32(cif + 20);
    const rscalar = single(rtype), rkind = kind(rtype), rskind = rscalar ? kind(rscalar) : VOID;
    const sret = rkind !== VOID && (!rscalar || rskind === LONGDOUBLE);
    const args: (number | bigint)[] = sret ? [rvalue] : [];
    for (let i = 0; i < nfixed; i++) {
      const t = u32(types + 4 * i), at = u32(avalue + 4 * i), s = single(t);
      if (!s) args.push(at);
      else if (kind(s) === LONGDOUBLE) args.push(v.getBigInt64(at, true), v.getBigInt64(at + 8, true));
      else args.push(read(s, at));
    }
    if (nfixed < nargs) args.push(varargs);
    const f = (this.#exports.__indirect_function_table as WebAssembly.Table).get(fn) as ((...a: unknown[]) => unknown) | null;
    if (typeof f !== "function") throw new Error(`ctypes: no function at ${fn}`);
    this.#ffiDepth++;
    let r: unknown;
    try { r = f(...args); } finally { this.#ffiDepth--; }
    if (sret || rkind === VOID) return;
    // (The result as the call interface says it is, which may not be what the function returns: an
    // int declared for a function returning long long is cut down to it, as it would be natively.)
    // (The function may have grown memory: the view is made afresh, and nothing read through the old one.)
    const rv = this.#view();
    const int = typeof r === "bigint" ? Number(BigInt.asIntN(32, r)) : Number(r ?? 0) | 0;
    const real = typeof r === "bigint" ? Number(r) : Number(r ?? 0);
    switch (rskind) {
      case 11: case 12: rv.setBigInt64(rvalue, typeof r === "bigint" ? BigInt.asIntN(64, r) : BigInt(Math.trunc(real)), true); break;
      case 2: rv.setFloat32(rvalue, real, true); break;
      case 3: rv.setFloat64(rvalue, real, true); break;
      case 5: case 6: if (rscalar !== rtype) { rv.setInt8(rvalue, int); break; } rv.setInt32(rvalue, int, true); break;
      case 7: case 8: if (rscalar !== rtype) { rv.setInt16(rvalue, int, true); break; } rv.setInt32(rvalue, int, true); break;
      default: rv.setInt32(rvalue, int, true);
    }
  }

  /** How many calls through libffi (made by ffiCall, or into a closure) are under way: JavaScript frames, which Asyncify cannot unwind. */
  #ffiDepth = 0;
  /** Closure functions made, by signature. */
  readonly #ffiModules = new Map<string, WebAssembly.Module>();

  /**
   * libffi's view of types: an ffi_type's code, and the one scalar a structure holds (through nested ones; 0 if not one).
   * They outlive calls into the program (a closure's handler uses them at every call), and the program's memory may
   * grow meanwhile, which detaches the buffer under an old view: each read looks at the memory as it is now.
   */
  #ffiTypes(): { kind(t: number): number; single(t: number): number } {
    let v = this.#view();
    const view = () => (v.buffer === this.#memory.buffer ? v : (v = this.#view()));
    const kind = (t: number) => view().getUint16(t + 6, true);
    const single = (t: number): number => {
      while (kind(t) === 13) {
        const els = view().getUint32(t + 8, true);
        if (!els || !view().getUint32(els, true) || view().getUint32(els + 4, true)) return 0;
        t = view().getUint32(els, true);
      }
      return kind(t) === 15 ? 0 : t;
    };
    return { kind, single };
  }

  /** fork while a ctypes call or callback has a JavaScript frame on the stack, which Asyncify cannot save: refused. */
  #ffiFork(): number {
    this.#fds.get(2)?.file.desc.write(utf8.encode(`${this.#o.args[0] ?? "program"}: fork is not supported inside a call made through ctypes (libffi)\n`));
    return -E.OPNOTSUPP;
  }

  /**
   * libffi's closure (ffi.c): puts in table slot `slot` a function with the signature of the
   * closure's call interface (laid out as ffiCall lays out a call), which stores its arguments in
   * memory and calls closure->fun(cif, result, arguments, user_data). 0, or -1 if the interface
   * has a type the C ABI here does not pass so.
   */
  #ffiClosure(slot: number, closure: number): number {
    const v = this.#view();
    const u32 = (at: number) => v.getUint32(at, true);
    const { kind, single } = this.#ffiTypes();
    const cif = u32(closure + 4), fun = u32(closure + 8), user = u32(closure + 12);
    const nargs = u32(cif + 4), types = u32(cif + 8), rtype = u32(cif + 12);
    const VAL: Record<number, number> = { 11: 0x7e, 12: 0x7e, 2: 0x7d, 3: 0x7c };
    const val = (t: number) => VAL[kind(t)] ?? 0x7f;
    const rscalar = single(rtype);
    const sret = kind(rtype) !== 0 && (!rscalar || kind(rscalar) === 4);
    const params: number[] = sret ? [0x7f] : [];
    // (Each argument's scalar kind, -1 for one passed by address, decided now: the handler reads no types.)
    const argKinds: number[] = [];
    for (let i = 0; i < nargs; i++) {
      const sc = single(u32(types + 4 * i));
      argKinds.push(sc ? kind(sc) : -1);
      params.push(...(!sc ? [0x7f] : kind(sc) === 4 ? [0x7e, 0x7e] : [val(sc)]));
    }
    const rskind = rscalar ? kind(rscalar) : 0;
    const results = sret || kind(rtype) === 0 ? [] : [val(rscalar)];
    const key = `${params.join(",")}:${results.join(",")}`;
    let module = this.#ffiModules.get(key);
    if (!module) {
      // (type 0: the signature; import h.f of it; function 1 passes its parameters to it; exported as f.)
      const sec = (id: number, body: number[]) => [id, ...uleb(body.length), ...body];
      const name = (x: string) => [x.length, ...[...x].map((c) => c.charCodeAt(0))];
      const code = [0, ...params.flatMap((_, i) => [0x20, ...uleb(i)]), 0x10, 0, 0x0b];
      module = new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
        ...sec(1, [1, 0x60, ...uleb(params.length), ...params, ...uleb(results.length), ...results]),
        ...sec(2, [1, ...name("h"), ...name("f"), 0, 0]), ...sec(3, [1, 0]), ...sec(7, [1, ...name("f"), 0, 1]),
        ...sec(10, [1, ...uleb(code.length), ...code])]));
      this.#ffiModules.set(key, module);
    }
    const x = this.#exports as unknown as { malloc(n: number): number; free(p: number): void; __indirect_function_table: WebAssembly.Table };
    const handler = (...a: unknown[]): unknown => {
      // Storage for the arguments, their addresses and the result, from the C library's heap.
      const block = x.malloc(8 * nargs + 32 * nargs + 32);
      if (!block) throw new Error("ctypes callback: out of memory");
      const w = this.#view();
      const avalue = block, store = block + 8 * nargs;
      let at = sret ? 1 : 0;
      for (let i = 0; i < nargs; i++) {
        const k = argKinds[i]!, here = store + 32 * i;
        if (k < 0) { w.setUint32(avalue + 4 * i, a[at++] as number, true); continue; }
        w.setUint32(avalue + 4 * i, here, true);
        switch (k) {
          case 4: w.setBigInt64(here, a[at++] as bigint, true); w.setBigInt64(here + 8, a[at++] as bigint, true); break;
          case 11: case 12: w.setBigInt64(here, a[at++] as bigint, true); break;
          case 2: w.setFloat32(here, a[at++] as number, true); break;
          case 3: w.setFloat64(here, a[at++] as number, true); break;
          default: w.setInt32(here, a[at++] as number, true);
        }
      }
      const rvalue = sret ? (a[0] as number) : store + 32 * nargs;
      this.#ffiDepth++;
      try {
        (x.__indirect_function_table.get(fun) as (...b: number[]) => void)(cif, rvalue, avalue, user);
        if (!results.length) return undefined;
        // (The callback may have grown memory: a view made now.)
        const r = this.#view();
        switch (rskind) {
          case 11: case 12: return r.getBigInt64(rvalue, true);
          case 2: return r.getFloat32(rvalue, true);
          case 3: return r.getFloat64(rvalue, true);
          case 5: return r.getUint8(rvalue);
          case 6: return r.getInt8(rvalue);
          case 7: return r.getUint16(rvalue, true);
          case 8: return r.getInt16(rvalue, true);
          default: return r.getInt32(rvalue, true);
        }
      } finally {
        this.#ffiDepth--;
        x.free(block);
      }
    };
    const fn = new WebAssembly.Instance(module, { h: { f: handler } }).exports.f;
    x.__indirect_function_table.set(slot, fn as never);
    return 0;
  }

  /**
   * A fork, setjmp or longjmp is unwinding the stack through a library Asyncify did not instrument
   * (built by Emscripten: dylink.ts, foreign.ts), which would carry on as if the call had returned:
   * the program is ended here instead, saying why.
   */
  #unwound(path: string): void {
    if (!this.#suspended) return;
    const what = this.#suspended.why;
    this.#suspended = null;
    this.#fds.get(2)?.file.desc.write(utf8.encode(`${this.#o.args[0] ?? "program"}: ${what} was called while ${path} was running (a library built by Emscripten, whose frames cannot be suspended): not supported\n`));
    this.#o.core.exit(134);
    throw new PosixExit(134); // (not reached: the kernel has stopped this worker)
  }

  /**
   * exit and exit_group. A program is left by an exception of ours, which its frames let pass;
   * not one with WebAssembly's exceptions (C++ built with them), whose clean-up
   * handlers catch everything and would run the destructors of every frame on the stack, as exit
   * must not. That one ends where it stands, whichever thread calls it (the kernel ends the process
   * and every thread of it; nothing returns). So does one that has loaded a C++ library that uses them.
   */
  #leave(code: number): never {
    this.#trace?.leave(code);
    if (!("__cpp_exception" in this.#exports) && !this.#linker?.cppTag) throw new PosixExit(code);
    this.#syncAll();
    this.#o.core.exit(code);
    throw new PosixExit(code); // (not reached: the kernel has stopped this worker)
  }

  /**
   * A C++ exception that nothing caught has come out of the program (WebAssembly's own exceptions
   * leave by the top instead of calling std::terminate). Says so on standard error,
   * as std::terminate would, and returns true: the program is then ended as abort ends one, by
   * SIGABRT. False if `e` is not the program's exception.
   */
  uncaught(e: unknown): boolean {
    // (Not even instantiated: nothing of the program's has run, and `e` says why.)
    if ((this.#exports as WebAssembly.Exports | undefined) === undefined) return false;
    const wa = WebAssembly as unknown as { Exception?: new () => { is(tag: unknown): boolean }; Tag?: new () => unknown };
    const tag = (this.#exports as unknown as Record<string, unknown>).__cpp_exception ?? this.#linker?.cppTag;
    if (!wa.Exception || !wa.Tag || !(e instanceof wa.Exception) || !(tag instanceof wa.Tag) || !e.is(tag)) return false;
    try { this.#fds.get(2)?.file.desc.write(utf8.encode(`${this.#o.args[0] ?? "program"}: terminating: a C++ exception was thrown and not caught\n`)); } catch { /* (ending anyway) */ }
    return true;
  }

  /** The program failed with `e`: a tracer sees a trap before the process ends for it (ptrace.ts). */
  trapped(e: unknown): void { this.#trace?.trapped(e); }

  /** Writes to the program's standard error as it is now (descriptor 2), for a failure its worker reports. False if it has none. */
  complain(line: Uint8Array): boolean {
    const desc = this.#fds.get(2)?.file.desc;
    if (!desc) return false;
    try { desc.write(line); } catch { /* (ending anyway) */ }
    return true;
  }

  #suspend(why: Suspension): number {
    const x = this.#exports as unknown as Partial<AsyncifyExports>;
    // (A wait-path build has Asyncify on its waits' functions alone, its section ossys.freeze says so:
    // for anything but a freeze it is a program without Asyncify. less, built so, calls setjmp at each key it reads.)
    if (this.#listed === undefined) this.#listed = freezeList(this.#o.module);
    if (!x.asyncify_start_unwind || (this.#listed && why.why !== "freeze")) {
      // A program built without Asyncify (OSSYS_CC_NOASYNCIFY=1, or by clang inside OSSys): fork
      // fails, setjmp returns 0 as a first call does, and only a longjmp, which cannot get back to
      // it, ends the program.
      if (why.why === "fork") return -E.NOSYS;
      if (why.why === "setjmp") return 0;
      throw new Error("longjmp in a program built without Asyncify (OSSYS_CC_NOASYNCIFY, or by clang inside OSSys): it cannot return to its setjmp");
    }
    if (this.#resume) {
      const { value } = this.#resume;
      this.#resume = null;
      x.asyncify_stop_rewind!();
      return value;
    }
    if (this.#inHandler > 0) {
      // In a signal handler, which the personality called. A stack saved from here
      // reaches only as far as the handler: below it are the personality's own frames.
      if (why.why === "fork") {
        // fork would have to save the frames below the handler too, for the child to return there.
        // The program is ended, saying so (a failing fork is retried in a loop by some).
        this.#fds.get(2)?.file.desc.write(utf8.encode(`${this.#o.args[0] ?? "program"}: fork inside a signal handler is not supported\n`));
        this.#o.core.exit(134);
        throw new PosixExit(134); // (not reached: the kernel has stopped this worker)
      }
      if (why.why === "longjmp") {
        const saved = this.#jumps.get(this.#view().getUint32(why.env, true));
        if (!saved || saved.depth > this.#inHandler) throw new Error("longjmp to a jmp_buf that setjmp has not filled in");
        // To a setjmp outside this handler: leave by an exception, which that level's loop catches.
        if (saved.depth < this.#inHandler) throw new HandlerJump(saved, why.value);
      }
      // A setjmp in this handler, or a longjmp to one: saved and put back as at the top (#handle).
    }
    if (!this.#asyncify) {
      const at = this.#alloc(ASYNCIFY_SIZE);
      if (at < 0) {
        if (why.why === "fork") return -E.NOMEM;
        throw new Error("out of memory for setjmp");
      }
      this.#asyncify = at;
    }
    const v = this.#view();
    v.setUint32(this.#asyncify, this.#asyncify + 8, true);
    v.setUint32(this.#asyncify + 4, this.#asyncify + ASYNCIFY_SIZE, true);
    this.#suspended = why;
    x.asyncify_start_unwind(this.#asyncify);
    return 0;
  }

  /** Runs the program to completion and returns its exit code (a promise of it for a program entered so that it can be suspended: #drive). */
  run(instance: WebAssembly.Instance): number | Promise<number> {
    this.#exports = instance.exports;
    this.#memory = this.#o.memory ?? (instance.exports.memory as WebAssembly.Memory);
    this.#trampoline = typeof instance.exports.__ossys_signalled === "function";
    if (!this.#o.fork) this.#base = this.#memory.buffer.byteLength;
    this.#running = true;
    this.#reportSignals();
    // (A traced process's new program: exec's stop, before anything of it runs.)
    if (this.#traced) this.#trace!.started(instance);
    const x = instance.exports as unknown as AsyncifyExports & { _start(): void; __stack_pointer: WebAssembly.Global; __tls_base?: WebAssembly.Global };
    this.#stackTop = x.__stack_pointer.value as number;
    const image = this.#o.fork;
    if (image) {
      // A forked child: take the parent's memory and stack pointer, then resume inside fork.
      const need = image.memory.byteLength - this.#memory.buffer.byteLength;
      if (need > 0) this.#memory.grow(need / PAGE);
      new Uint8Array(this.#memory.buffer).set(new Uint8Array(image.memory));
      x.__stack_pointer.value = image.globals.__stack_pointer;
      // (A program with threads: the forking thread's thread-local storage.)
      if (x.__tls_base && image.globals.__tls_base !== undefined) x.__tls_base.value = image.globals.__tls_base;
      // (Libraries the parent had loaded, at the same places, before anything of theirs on the stack resumes.)
      if (this.#dlSaved) this.#dl().restore(this.#dlSaved, "fork");
      this.#dlSaved = null;
      if (this.#codeSaved) this.#code?.restore(this.#codeSaved);
      this.#codeSaved = null;
      this.#asyncify = image.asyncify;
      this.#resume = { value: 0 };
      // A thaw: the rewind comes back to the freeze function in table entry 0, which stops it there.
      if ((image.state as SavedState).frozen) (x as unknown as { __indirect_function_table: WebAssembly.Table }).__indirect_function_table.set(0, this.#freezer() as never);
      // (A thaw of a process with threads: the group read now the memory is back, and each other thread started again under its id.)
      const frozen = (image.state as SavedState).frozen;
      if (frozen?.group && this.#group) this.#thawThreads(frozen);
      x.asyncify_start_rewind(image.asyncify);
    }
    // (A child forked by a thread that was not its process's first resumes where that thread's stack begins.)
    if (image && (image.state as SavedState).entry === "thread") return this.#drive(instance, (x as unknown as { __ossys_thread_entry(...a: number[]): void }).__ossys_thread_entry, 0, 0, 0, 0);
    return this.#drive(instance, x._start);
  }

  /**
   * Runs a thread that is not the process's first: on the stack its
   * creator gave, into the program's thread entry. Returns only if the thread ends the process
   * (its exit code); a thread that ends by itself never returns (the kernel stops its worker).
   */
  runThread(instance: WebAssembly.Instance): number | Promise<number> {
    this.#exports = instance.exports;
    this.#trampoline = typeof instance.exports.__ossys_signalled === "function";
    const x = instance.exports as unknown as { __stack_pointer: WebAssembly.Global; __ossys_thread_entry(fn: number, arg: number, tp: number, tls: number): void };
    const st = this.#o.thread!.image.start;
    // A thread thawed: its stack, thread-local storage and personality as they were; it goes on at its wait.
    const thaw = this.#o.thread!.image.thaw;
    if (thaw) {
      const y = x as unknown as AsyncifyExports & { __tls_base?: WebAssembly.Global; __indirect_function_table: WebAssembly.Table };
      this.#thawState(thaw.frozen as Frozen);
      x.__stack_pointer.value = thaw.globals.__stack_pointer;
      if (y.__tls_base && thaw.globals.__tls_base !== undefined) y.__tls_base.value = thaw.globals.__tls_base;
      // (Its own thread-local storage of each library, as it was: not made afresh, as for a new thread.)
      if (this.#o.thread!.image.dl) this.#dl().restore(this.#o.thread!.image.dl, "thread", (thaw.frozen as Frozen).dlTls);
      if (this.#dlWatch) this.#dlCheck();
      this.#asyncify = thaw.asyncify;
      this.#resume = { value: 0 };
      y.__indirect_function_table.set(0, this.#freezer() as never);
      this.#reportSignals();
      y.asyncify_start_rewind(thaw.asyncify);
      return this.#drive(instance, x.__ossys_thread_entry, 0, 0, 0, 0);
    }
    // CLONE_PARENT_SETTID: its id is in place before it runs (its creator writes it too, after).
    if (st.ptid) Atomics.store(new Int32Array(this.#memory.buffer), st.ptid >>> 2, this.#tid);
    this.#clearTid = st.ctid;
    x.__stack_pointer.value = st.sp;
    // (Libraries its creator had loaded: this thread's own instances of them, on the same memory.)
    if (this.#o.thread!.image.dl) this.#dl().restore(this.#o.thread!.image.dl, "thread");
    // (And what another thread loaded since its creator saved that: it catches up before it runs.)
    if (this.#dlWatch) this.#dlCheck();
    this.#running = true;
    this.#reportSignals();
    // (In a process that is traced, or may be: the part is there in no other.)
    this.#trace?.threadStarted(instance);
    return this.#drive(instance, x.__ossys_thread_entry, st.fn, st.arg, st.tp, st.tls);
  }

  /**
   * The program's loop: `fn(...args)` runs it, and returns early whenever fork, setjmp or longjmp unwinds the stack.
   * A program that draws with OpenGL ES, where the engine has JSPI, is entered so that it can be suspended (jspi.ts):
   * then this returns a promise.
   */
  #drive(instance: WebAssembly.Instance, fn: (...a: number[]) => void, ...args: number[]): number | Promise<number> {
    if (this.#suspends) {
      const { enter, promising } = this.#o.jspi!;
      const promised = promising(fn);
      return runAsync(this.#steps(instance, () => enter(promised, ...args)));
    }
    const g = this.#steps(instance, () => fn(...args));
    for (let r = g.next(); ; r = g.next()) if (r.done) return r.value;
  }
  /** Whether the program is entered by jspi.ts's `enter` (it draws with OpenGL ES, and the engine has JSPI). */
  get #suspends(): boolean { return this.#o.jspi?.jspi === true && this.#o.gl !== undefined; }

  /** #drive's loop, which yields what each entry returned: nothing, or (suspendable) a promise, which the runner awaits. */
  *#steps(instance: WebAssembly.Instance, enter: () => unknown): Generator<unknown, number, unknown> {
    const x = instance.exports as unknown as AsyncifyExports & { __stack_pointer: WebAssembly.Global; __tls_base?: WebAssembly.Global };
    try {
      for (;;) {
        try {
          yield enter();
        } catch (e) {
          // A signal handler longjmp'd to a setjmp made here.
          if (!(e instanceof HandlerJump) || e.jump.depth !== 0) throw e;
          this.#putBack(e.jump, e.value);
          x.asyncify_start_rewind(this.#asyncify);
          continue;
        }
        const why = this.#suspended;
        if (!why) { this.#syncAll(); return 0; }
        this.#suspended = null;
        // The stack has been saved into memory at #asyncify.
        x.asyncify_stop_unwind();
        const buf = this.#asyncify;
        if (why.why === "fork" || why.why === "freeze") {
          // Give the kernel a copy of this process and have it started. (Shared mapped files are
          // written back first, so that what the child writes back later is only its own.)
          // A freeze hands the same image over, and its fork call waits until it is let go on.
          if (this.#group) this.#hold(ALL_SECTIONS);
          let state: SavedState;
          try {
            this.#syncAll();
            state = this.#save(false);
            // (A program with ptrace: its child is told the table, and its slot there if it is a tracee's child to be followed.)
            if (this.#trace && why.why === "fork") { const told = this.#trace.forking(); if (told) state.ptrace = told; }
            if (this.#o.thread) state.entry = "thread";
            if (this.#linker?.loaded) state.dl = this.#linker.save();
            // (A freeze's goes through the snapshot's JSON, which a module does not survive: the thaw makes each again, dylink.ts.)
            if (state.dl && why.why === "freeze") state.dl.libs = state.dl.libs.map(({ module, ...rest }) => { void module; return rest; });
            if (this.#code?.live) state.code = this.#code.save();
            if (why.why === "freeze") {
              // (The same process: its record locks stay its own.)
              state.close = [];
              if (Atomics.load(this.#o.signals, PARENT_SIGNAL_WORD)) state.parentSignal = Atomics.load(this.#o.signals, PARENT_SIGNAL_WORD);
              if (this.#recordOwner) state.locks = [(this.#recordOwner as unknown as { handle: number }).handle, this.#recordFiles];
              if (this.#semUser) state.semUser = (this.#semUser as unknown as { handle: number }).handle;
              state.frozen = this.#frozenState();
            }
          } finally {
            if (this.#group) this.#release();
          }
          this.#o.sendImage({
            // (With threads, the kernel copies the memory once every thread is at rest.)
            memory: why.why === "freeze" && this.#group ? new ArrayBuffer(0) : this.#memoryImage(), globals: { __stack_pointer: x.__stack_pointer.value as number, ...(x.__tls_base && this.#o.memory ? { __tls_base: x.__tls_base.value as number } : {}) },
            asyncify: buf, state, ...(why.why === "freeze" ? { freeze: true as const } : {}),
          });
          const r = this.#o.process.fork();
          if (this.#trace && why.why === "fork") this.#trace.forked(r.ok ? r.value : 0, false);
          if (why.why === "freeze") this.#group?.thawed(this.#freezeMark);
          // (Carrying on: the mark a freeze left in the signal word goes, unless a real-time signal is waiting, so
          // that the next wait in an interface call is not cut short at once for nothing.)
          if (why.why === "freeze" && !this.#group) {
            Atomics.and(this.#o.signals, SIGNAL_WORD, ~RT_WAITING);
            if (this.#o.process.highPending() & ~this.#blockedHigh) Atomics.or(this.#o.signals, SIGNAL_WORD, RT_WAITING);
          }
          this.#resume = { value: why.why === "freeze" ? 0 : r.ok ? r.value : -E.AGAIN };
        } else {
          this.#jumped(why, 0);
        }
        x.asyncify_start_rewind(buf);
      }
    } catch (e) {
      // What was written to shared mapped files reaches them as the program ends, as it would
      // have by munmap (a program killed by a signal loses what it had not synced).
      if (e instanceof PosixExit) { this.#syncAll(); return e.code; }
      try { this.#syncAll(); } catch { /* (ending anyway) */ }
      throw e;
    }
  }

  /**
   * A setjmp or longjmp has unwound the stack, into #asyncify, as far as the level `depth` (0: the
   * program; n: the nth signal handler running, which the personality called). setjmp: keep a copy
   * of the saved stack for a later longjmp; setjmp then returns 0. longjmp: put back the stack its
   * setjmp saved. Either way the caller then rewinds.
   */
  #jumped(why: Extract<Suspension, { why: "setjmp" | "longjmp" }>, depth: number): void {
    const x = this.#exports as unknown as { __stack_pointer: WebAssembly.Global; __heap_base?: WebAssembly.Global };
    const buf = this.#asyncify;
    if (why.why === "longjmp") {
      const saved = this.#jumps.get(this.#view().getUint32(why.env, true));
      if (!saved || saved.depth !== depth) throw new Error("longjmp to a jmp_buf that setjmp has not filled in");
      this.#putBack(saved, why.value);
      return;
    }
    const sp = x.__stack_pointer.value as number;
    // jmp_bufs in stack frames that have since returned can never be jumped to again.
    // A jmp_buf set again at the same depth or deeper replaces what it held there; what it held
    // for a setjmp further up the stack is kept, as a copy of the jmp_buf may still lead there.
    // (Only at this level: a handler's stack may be elsewhere, sigaltstack's.)
    // (`top`: the address just above the C stack, which sits first in memory and grows down.)
    const top = x.__heap_base ? (x.__heap_base.value as number) : 0;
    for (const [id, j] of this.#jumps) if (j.depth === depth && ((j.env < sp && j.env < top) || (j.env === why.env && j.sp <= sp))) this.#jumps.delete(id);
    const end = this.#view().getUint32(buf, true);
    this.#jumpId = (this.#jumpId + 1) >>> 0 || 1;
    const id = this.#jumpId;
    this.#view().setUint32(why.env, id, true);
    this.#jumps.set(id, { env: why.env, sp, stack: this.#bytes(buf + 8, end - (buf + 8)).slice(), depth });
    this.#resume = { value: 0 };
  }

  /** Puts the stack `saved` back into #asyncify, ready to rewind: its setjmp then returns `value`. */
  #putBack(saved: Jump, value: number): void {
    const buf = this.#asyncify;
    this.#bytes(buf + 8, saved.stack.length).set(saved.stack);
    this.#view().setUint32(buf, buf + 8 + saved.stack.length, true);
    (this.#exports.__stack_pointer as WebAssembly.Global).value = saved.sp;
    this.#resume = { value };
  }

  /**
   * Calls a signal handler (`call`), at the level #inHandler counts. A setjmp in it, or a longjmp
   * to one of its own, unwinds it only as far as here, and is kept or put back as #drive does at the
   * top; a longjmp from a handler it interrupted, to a setjmp made here, arrives as a HandlerJump.
   */
  #handle(call: () => void): void {
    const x = this.#exports as unknown as AsyncifyExports;
    const depth = this.#inHandler;
    // (A handler run from here, as a call that waited returns: libraries another thread loaded meanwhile first.)
    if (this.#dlWatch && this.#group) this.#dlCheck();
    try {
      for (;;) {
        try {
          call();
        } catch (e) {
          if (!(e instanceof HandlerJump) || e.jump.depth !== depth) throw e;
          this.#putBack(e.jump, e.value);
          x.asyncify_start_rewind(this.#asyncify);
          continue;
        }
        const why = this.#suspended;
        if (!why) return;
        this.#suspended = null;
        x.asyncify_stop_unwind();
        if (why.why === "fork" || why.why === "freeze") throw new Error(`${why.why} inside a signal handler`); // (not reached: #suspend ends the program; a freeze is not taken there)
        this.#jumped(why, depth);
        x.asyncify_start_rewind(this.#asyncify);
      }
    } finally {
      // What this handler saved can never be jumped to once it has gone.
      for (const [id, j] of this.#jumps) if (j.depth >= depth) this.#jumps.delete(id);
    }
  }

  // ---- Dynamic linking ---------------------------------------

  /** This thread's loader, made when first needed. */
  #dl(): Linker {
    if (this.#linker) return this.#linker;
    // (The worker loads the loader for every program that imports dl_*: nothing else reaches here.)
    if (!this.#o.linker) throw new Error("the dynamic loader was not loaded for this program");
    const errors: Partial<Record<FsErrno, string>> = { noent: "No such file or directory", access: "Permission denied", notdir: "Not a directory", isdir: "Is a directory", loop: "Too many levels of symbolic links" };
    const why = (e: FsErrno) => errors[e] ?? e;
    this.#linker = new this.#o.linker({
      memory: this.#memory,
      program: this.#exports,
      imports: { ossys: this.#ossys },
      alloc: (size, align) => (align > PAGE ? -E.INVAL : this.#alloc(size)),
      programPath: () => this.#exe ?? this.#o.args[0] ?? "",
      unwound: (path) => this.#unwound(path),
      closure: (index, closure) => { try { return this.#ffiClosure(index, closure) === 0; } catch { return false; } },
      find: (name, runpath) => {
        if (name.includes("/")) return { path: resolvePath(this.#cwd, name) };
        // As ld.so does: LD_LIBRARY_PATH as the program started with it, the needing library's RUNPATH, then the system's directories.
        const env = this.#o.env.find(([k]) => k === "LD_LIBRARY_PATH")?.[1] ?? "";
        const dirs = [...env.split(":").filter(Boolean), ...runpath, "/lib", "/usr/lib", "/usr/local/lib"];
        for (const dir of dirs) {
          const path = resolvePath(this.#cwd, `${dir}/${name}`);
          const where = this.#at(AT_FDCWD, path);
          if (typeof where !== "number" && where.dir.statAt(where.rel).ok) return { path };
        }
        return `No such file or directory (looked in ${dirs.join(":")})`;
      },
      read: (path) => {
        const where = this.#at(AT_FDCWD, path);
        if (typeof where === "number") return "No such file or directory";
        const st = where.dir.statAt(where.rel);
        if (!st.ok) return why(st.error);
        if (st.value.kind !== "regular") return "Not a regular file";
        const opened = where.dir.openAt(where.rel, FsOpenFlags.read, 0);
        if (!opened.ok) return why(opened.error);
        const parts: Uint8Array[] = [];
        try {
          for (;;) {
            const r = opened.value.read(512 * 1024);
            if (!r.ok) return why(r.error);
            if (r.value.length === 0) break;
            parts.push(r.value);
          }
        } finally { opened.value.drop(); }
        return parts.length ? concat(parts) : new Uint8Array(0);
      },
    });
    return this.#linker;
  }

  /** ossys.dl_open: a handle, or 0 (the reason for dl_error). */
  #dlOpen(file: number, mode: number): number {
    const linker = this.#dl();
    const name = file ? this.#cstring(file) : null;
    if (!this.#group || name === null) return linker.open(name, mode);
    const others = this.#dlEnter();
    try { return linker.open(name, mode, others ? () => this.#dlShare() : undefined); } finally { this.#dlLeave(); }
  }

  /** A libffi closure's slot taken, set or freed (dylink.ts), the loader's lock held and the other threads told. */
  #dlClosure(act: (linker: Linker, publish?: () => void) => number): number {
    const linker = this.#dl();
    if (!this.#group) return act(linker);
    const others = this.#dlEnter();
    try { return act(linker, others ? () => this.#dlShare() : undefined); } finally { this.#dlLeave(); }
  }

  /** ossys.dl_sym: a function's table index or a datum's address, or 0. */
  #dlSym(handle: number, name: string): number {
    const linker = this.#dl();
    if (!this.#group) return linker.sym(handle, name);
    const others = this.#dlEnter();
    try { return linker.sym(handle, name, others ? () => this.#dlShare() : undefined); } finally { this.#dlLeave(); }
  }

  /*
   * Libraries loaded while other threads run. Each thread's worker has its own instance of the program and its own
   * table, so every thread must make its own instances of what one loads, at the same indices and addresses, before
   * it can meet a pointer into it. The thread that loads (or gives a function a slot) holds the loader's lock, which
   * it takes having caught up with what others did; once the libraries are in place, before their constructors run, it
   * puts their bytes and its Linker's record in the program's memory, bumps the thread group's generation (#dlShare)
   * and waits until no other thread can run the program without them: each has caught up, or waits where it looks
   * again before the program goes on (in a call to the kernel, on a futex, asleep for a signal: it catches up as it
   * leaves). A thread running the program catches up at its next system call, which poll-loops makes at least once in
   * 2^17 times round any loop. A thread made meanwhile catches up as it starts.
   */

  /** Takes the loader's lock (again, from a constructor) having caught up; whether other threads run, to be told. */
  #dlEnter(): boolean {
    const g = this.#group!;
    if (this.#dlDepth++ === 0) {
      // (What a thread holding it loads meanwhile is taken while waiting, so that it is not kept waiting for this one.)
      while (!g.dlTryLock(this.#tid)) { this.#dlCheck(); g.dlWaitLock(5); }
      if (g.dlGeneration() !== this.#dlSeen) this.#dlCatchUp();
    }
    // (Alone, it is the only one that could make another, and a thread it makes is given what it has loaded.)
    return g.count() > 1;
  }

  #dlLeave(): void {
    if (--this.#dlDepth === 0) this.#group!.dlUnlock();
  }

  /** (The loader's lock held.) Tells the other threads what this one's Linker has done, and waits until they have it (see above). */
  #dlShare(): void {
    const g = this.#group!;
    const put = (bytes: Uint8Array): number => {
      const at = this.#alloc(bytes.length);
      if (at < 0) throw new Error("dlopen: no memory to share a library with the process's other threads");
      this.#bytes(at, bytes.length).set(bytes);
      return at;
    };
    const record = utf8.encode(this.#linker!.share(put));
    const at = put(record);
    let gen: number;
    this.#hold(1 << SECTION.MEMORY);
    try {
      const [old, length] = g.dlRecord();
      gen = g.dlPublish(at, record.length);
      if (length) this.#munmap(old, length);
    } finally { this.#release(); }
    this.#dlSeen = gen;
    g.dlMark(this.#slot, gen, false);
    for (;;) {
      const acks = g.dlAcks();
      if (!g.dlBehind(this.#slot, gen)) return;
      g.dlWaitAck(acks, 1);
    }
  }

  /** Catches up with what another thread has loaded, if it has and this is a moment this one can. */
  #dlCheck(): void {
    // (Nor before what a fork or a thaw handed over is loaded again, in run: what was shared since is taken after it.)
    if (this.#group!.dlGeneration() === this.#dlSeen || this.#holding || this.#dlFollowing || !this.#exports || this.#dlSaved) return;
    // (Not while Asyncify unwinds or rewinds the stack: left for the next look, the loader waiting for it meanwhile.)
    if ((this.#exports as { asyncify_get_state?: () => number }).asyncify_get_state?.()) return;
    this.#dlCatchUp();
  }

  #dlCatchUp(): void {
    const g = this.#group!;
    this.#dlFollowing = true;
    try {
      let gen: number, record = "";
      // (The record is let go when another replaces it, so it is read under the group's lock; the libraries' bytes stay.)
      g.lock();
      try {
        gen = g.dlGeneration();
        const [at, length] = g.dlRecord();
        if (length) record = text.decode(this.#bytes(at, length).slice());
      } finally { g.unlock(); }
      if (record) this.#dl().follow(record, (at, length) => this.#bytes(at, length).slice());
      this.#dlSeen = gen;
      g.dlMark(this.#slot, gen, false);
    } finally { this.#dlFollowing = false; }
  }

  /** A call to the kernel, in a program that loads libraries: said to be one, so that a thread loading does not wait for this one, which catches up as the call ends. */
  #dlWaiting<T>(call: () => T): T {
    const g = this.#group!;
    if ((this.#exports as { asyncify_get_state?: () => number } | undefined)?.asyncify_get_state?.()) return call();
    g.dlMark(this.#slot, this.#dlSeen, true);
    try {
      return call();
    } finally {
      g.dlMark(this.#slot, this.#dlSeen, false);
      this.#dlCheck();
    }
  }

  /** ossys.dl_addr: 0 if the address is nobody's, 1 with the file and its base, 2 with the symbol too. */
  #dlAddr(addr: number, file: number, fileLen: number, name: number, nameLen: number, base: number, at: number): number {
    const found = this.#dl().addr(addr);
    if (!found) return 0;
    this.#putString(found.file, file, fileLen);
    const v = this.#view();
    v.setUint32(base, found.base, true);
    if (found.name === undefined) return 1;
    this.#putString(found.name, name, nameLen);
    v.setUint32(at, found.at!, true);
    return 2;
  }

  /** Writes `s` into a buffer of `len` bytes as a C string (cut short to fit); its length. */
  #putString(s: string, buf: number, len: number): number {
    const b = utf8.encode(s).subarray(0, Math.max(0, len - 1));
    this.#bytes(buf, b.length).set(b);
    this.#bytes(buf + b.length, 1)[0] = 0;
    return b.length;
  }

  /** Reads a NULL-terminated array of string pointers (argv, envp). */
  #strings(ptr: number): string[] {
    const out: string[] = [];
    if (!ptr) return out;
    for (let at = ptr; ; at += 4) {
      const p = this.#view().getUint32(at, true);
      if (!p) return out;
      out.push(this.#cstring(p));
    }
  }

  /**
   * The program a path names, opened, for execve and posix_spawn: a script names its interpreter
   * on its first line ("#!/bin/python"), and that is followed, once or twice, to the program that
   * will actually run, with the arguments it is then given. An errno if there is none to run.
   */
  #program(path: string, args: string[]): { exe: FsDescriptor; exePath: string | undefined; args: string[]; app: string | null; opens: string | null } | number {
    let app: string | null = null, opens: string | null = null;
    for (let hops = 0; ; hops++) {
      const where = this.#at(AT_FDCWD, path);
      if (typeof where === "number") return where;
      const st = where.dir.statAt(where.rel);
      if (!st.ok) return fail(st.error);
      if (st.value.kind !== "regular" || !(st.value.mode & 0o111) && !this.#runsUnmarked(st.value, where)) return -E.ACCES;
      const opened = where.dir.openAt(where.rel, FsOpenFlags.read, 0);
      if (!opened.ok) return fail(opened.error);
      const head = opened.value.read(256);
      // A "#!" line, or the words of a personality that recognises the file, followed alike. (Never asked of WebAssembly.)
      const script = head.ok ? shebang(head.value) : null;
      const interpreter = script ?? (head.ok ? this.#recognised(where.abs ?? path, head.value) : null);
      if (interpreter && !script) opens = where.abs;
      // An application's own program is given its directory as APP, by its real path: asked only of a script or of one so named.
      if (hops === 0 && (interpreter || applicationDirectory(where.abs ?? ""))) {
        const real = optionalCall(() => where.dir.realPathAt(where.rel), () => err("nosys" as FsErrno));
        app = real.ok ? applicationDirectory(real.value) : null;
      }
      if (!interpreter) {
        opened.value.seek(0n, "set");
        return { exe: opened.value, exePath: where.abs ?? undefined, args, app, opens };
      }
      opened.value.drop();
      if (hops >= 4) return -E.NOEXEC;
      args = [...interpreter, where.abs ?? path, ...args.slice(1)];
      path = interpreter[0]!;
    }
  }

  /** The words a personality starts a file with, as a "#!" line's, if one recognises it. Null for WebAssembly, and for what none claims. */
  #recognised(path: string, head: Uint8Array): string[] | null {
    if (head.length === 0 || (head[0] === 0 && head[1] === 0x61 && head[2] === 0x73 && head[3] === 0x6d)) return null;
    try {
      const words = this.#o.personalities?.()?.recognise(path.slice(path.lastIndexOf("/") + 1), head);
      return words?.ok && words.value.length ? words.value : null;
    } catch { return null; }
  }

  /**
   * What the program an exec or a spawn starts is lent (ADR 0136, 0193), as preopens named "lent" beside the root: the
   * file a personality recognised (`opens`), and what the variable OSSYS_LEND names, paths between colons, which goes no
   * further than this one start. A path is lent as the Filer lends what it opens: a folder itself, a file its folder, or
   * the file alone where the folder is the root or a mount's. A program not confined makes nothing of it, and a confined
   * caller lends nothing (the Personalities module refuses it). Nothing is asked where there is neither.
   */
  #lent(opens: string | null, env: [string, string][]): FsDescriptor[] {
    const at = env.findIndex(([k]) => k === "OSSYS_LEND");
    const paths = at < 0 ? [] : env.splice(at, 1)[0]![1].split(":").filter(Boolean).map((p) => resolvePath(this.#cwd, p));
    if (opens) paths.push(opens);
    const lent: FsDescriptor[] = [];
    const stat = (path: string) => { const st = this.#o.root.statAt(path.slice(1) || "."); return st.ok ? st.value : null; };
    const above = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";
    for (const path of paths) {
      try {
        const st = stat(path), dir = above(path);
        if (!st) continue;
        const alone = st.kind === "directory" || dir === "/" || stat(dir)?.dev !== stat(above(dir))?.dev;
        const token = this.#o.personalities?.()?.lend(alone ? path : dir, true);
        if (token?.ok) lent.push(token.value);
      } catch { /* (no such module, or one that lends nothing) */ }
    }
    return lent;
  }

  /** envp as the kernel takes it, with PWD saying `cwd`, and APP saying `app` if there is one. */
  #environment(envpPtr: number, cwd: string, app: string | null): [string, string][] {
    const env = this.#strings(envpPtr).map((e): [string, string] => {
      const eq = e.indexOf("=");
      return eq < 0 ? [e, ""] : [e.slice(0, eq), e.slice(eq + 1)];
    });
    return env.filter(([k]) => k !== "PWD" && (app === null || k !== "APP")).concat([["PWD", cwd]], app === null ? [] : [["APP", app]]);
  }

  #execve(pathPtr: number, argvPtr: number, envpPtr: number): number {
    const program = this.#program(this.#cstring(pathPtr), this.#strings(argvPtr));
    if (typeof program === "number") return program;
    const { exe, exePath, args } = program;
    const handle = (d: FsDescriptor) => (d as unknown as { handle: number }).handle;
    // The next program finds its files through `state`; a WASI program uses stdio and the root.
    const stdio = [0, 1, 2].map((fd) => handle(this.#fds.get(fd)?.file.desc ?? this.#o.root));
    // The mappings end with this program's memory: what shared ones hold is written back first.
    this.#syncAll();
    const state = utf8.encode(JSON.stringify(this.#save(true, exePath ?? this.#exe)));
    // Exec closes the POSIX queues' descriptors, and with them this process's mq_notify registrations (they are by
    // pid, so would outlive the program that made them). (An exec that then fails keeps the descriptors, not those.)
    for (const e of this.#fds.values()) if (e.file.anon === "mqueue") this.#o.ipc?.()?.queueNotify(e.file.desc, 0, 0);
    const env = this.#environment(envpPtr, this.#cwd, program.app), lent = this.#lent(program.opens, env);
    const r = this.#o.process.exec(exe, args, env, stdio, [["/", handle(this.#o.root)], ...lent.map((d): [string, number] => ["lent", handle(d)])], state);
    // Still here, so it failed.
    exe.drop();
    for (const token of lent) token.drop();
    return r.ok ? -E.IO : r.error === "invalid" || r.error === "unsupported" ? -E.NOEXEC : r.error === "denied" ? -E.ACCES : -E.IO;
  }

  /**
   * posix_spawn done by the kernel, which the C library asks for before it falls
   * back on fork and exec (toolchains/musl/overlay/src/process/posix_spawn.c): the program is
   * started as a child with no copy of this process, holding the descriptors this one would have
   * left it across an exec, after the file actions, which are worked out here on a copy of the
   * descriptor table (only an `open` action does anything, and what it opens is the child's alone).
   * `ops` is `count` actions of six words (what, fd, source fd, open flags, mode, path) in the order
   * they are to happen; `extra` is the attributes' flags, process group, the low and high words of
   * the signals to default and of the mask, and the PATH to search (0: `path` is the program).
   * Returns the child's pid, an errno as posix_spawn reports one, or -ENOSYS for what is not done
   * this way, decided before anything has been changed: an fchdir action; an open of one of the
   * names this process answers itself (/proc/self, /dev/fd, /dev/tty, /dev/dsp), or with O_CLOEXEC,
   * O_PATH or O_TMPFILE, or in a new session; and a relative path after a chdir action.
   */
  #spawn(pathPtr: number, argvPtr: number, envpPtr: number, opsPtr: number, count: number, extra: number): number {
    const FDOP = { CLOSE: 1, DUP2: 2, OPEN: 3, CHDIR: 4 }, SPAWN = { SETPGROUP: 2, SETSIGDEF: 4, SETSIGMASK: 8, SETSID: 128 };
    const word = (at: number) => this.#view().getInt32(at, true);
    const [flags, pgrp, defLow, defHigh, maskLow, maskHigh, searchPtr] = [0, 1, 2, 3, 4, 5, 6].map((i) => word(extra + i * 4)) as [number, number, number, number, number, number, number];
    const ops = Array.from({ length: count }, (_, i) => {
      const at = opsPtr + i * 24;
      return { cmd: word(at), fd: word(at + 4), src: word(at + 8), oflag: word(at + 12), mode: word(at + 16), path: word(at + 20) ? this.#cstring(word(at + 20)) : "" };
    });
    const name = this.#cstring(pathPtr);
    const search = searchPtr && !name.includes("/") ? this.#cstring(searchPtr).split(":") : null;
    // ---- What is not done here (nothing has been changed yet) ----
    if (flags & ~0xff) return -E.NOSYS;
    let moved = false;
    for (const op of ops) {
      if (op.cmd === FDOP.CHDIR) moved = true;
      else if (op.cmd === FDOP.OPEN) {
        if (op.oflag & (O.CLOEXEC | O.PATH) || (op.oflag & O.TMPFILE) === O.TMPFILE || flags & SPAWN.SETSID) return -E.NOSYS;
        if (moved && !op.path.startsWith("/")) return -E.NOSYS;
        const abs = resolvePath(this.#cwd, op.path);
        if (this.#own(abs) || abs === "/dev/tty" || abs === "/dev/dsp") return -E.NOSYS;
      } else if (op.cmd !== FDOP.CLOSE && op.cmd !== FDOP.DUP2) return -E.NOSYS;
    }
    if (moved && (search ? search.some((dir) => !dir.startsWith("/")) : !name.startsWith("/"))) return -E.NOSYS;
    if (this.#tooManyProcesses()) return -E.AGAIN;
    // ---- The program (posix_spawnp looks along PATH as execvp does) ----
    const argv = this.#strings(argvPtr);
    let program = search ? -E.NOENT : this.#program(name, argv);
    if (search && name.length > 255) return -E.NAMETOOLONG;
    let refused = false;
    for (const dir of (search && name !== "" ? search : [])) {
      program = this.#program(dir === "" ? name : `${dir}/${name}`, argv);
      if (typeof program !== "number") break;
      if (program === -E.ACCES) refused = true;
      else if (program !== -E.NOENT && program !== -E.NOTDIR) return program;
    }
    if (typeof program === "number") return search ? (refused ? -E.ACCES : -E.NOENT) : program;
    // ---- The file actions, on a copy of the descriptor table ----
    const table = new Map<number, Fd>();
    for (const [fd, entry] of this.#fds) table.set(fd, { file: entry.file, cloexec: entry.cloexec });
    const opened: OpenFile[] = [];
    const handleOf = (o: unknown) => (o as { handle: number }).handle;
    let cwd = this.#cwd;
    let result = 0;
    for (const op of ops) {
      if (op.cmd === FDOP.CLOSE) table.delete(op.fd);
      else if (op.cmd === FDOP.DUP2) {
        // (Onto itself: the descriptor only loses its close-on-exec flag.)
        const from = table.get(op.src);
        if (!from || op.fd < 0 || op.fd >= this.#fdLimit()) { result = -E.BADF; break; }
        table.set(op.fd, { file: from.file, cloexec: false });
      } else if (op.cmd === FDOP.CHDIR) {
        const rel = op.path === "" ? null : op.path.includes("..") ? walkPath(cwd, op.path) : resolvePath(cwd, op.path).slice(1) || ".";
        const r = rel === null ? err("noent" as FsErrno) : optionalCall(() => this.#o.root.realPathAt(`${rel}/`), () => {
          const st = this.#o.root.statAt(rel);
          return !st.ok ? st : st.value.kind === "directory" ? ok(resolvePath("/", rel)) : err("notdir" as FsErrno);
        });
        if (!r.ok) { result = fail(r.error); break; }
        cwd = r.value;
      } else {
        const where = op.fd < 0 || op.fd >= this.#fdLimit() ? -E.BADF : this.#place(AT_FDCWD, op.path); // (a relative one: nothing has moved)
        const how = typeof where === "number" ? where : this.#openFlags(op.path, op.oflag);
        if (typeof where === "number" || how < 0) { result = typeof where === "number" ? where : how; break; }
        const r = where.dir.openAt(where.rel, how, op.mode & ~this.#umask & 0o7777);
        if (!r.ok) { result = fail(r.error); break; }
        const file = this.#open(r.value, op.oflag & KEPT_FLAGS, null, where.abs);
        opened.push(file);
        table.set(op.fd, { file, cloexec: false });
      }
    }
    if (result === 0) {
      // ---- What the child's personality starts from, as after an exec ----
      const files: OpenFile[] = [];
      const fds: SavedState["fds"] = [];
      for (const [fd, entry] of table) {
        if (entry.file.virtual || entry.cloexec || entry.file.anon === "mqueue") continue;
        if (!files.includes(entry.file)) files.push(entry.file);
        fds.push([fd, files.indexOf(entry.file), false]);
      }
      // (A new session has no controlling terminal.)
      const ctty = flags & SPAWN.SETSID ? null : this.#ctty;
      if (ctty && !files.includes(ctty)) files.push(ctty);
      const defaulted = (sig: number) => (flags & SPAWN.SETSIGDEF) !== 0 && ((sig <= 32 ? defLow >>> (sig - 1) : defHigh >>> (sig - 33)) & 1) !== 0;
      const state: SavedState = {
        cwd, umask: this.#umask, fds, close: [], ...(program.exePath ? { exe: program.exePath } : {}), ...(this.#asleep ? { asleep: this.#asleep } : {}),
        // Handlers go back to the default; what is ignored stays ignored, unless the attributes say otherwise.
        actions: [...this.#actions].filter(([sig, a]) => a.handler === SIG_IGN && !defaulted(sig)).map(([sig, a]): [number, number, number, number] => [sig, a.handler, a.flags, a.mask]),
        blocked: flags & SPAWN.SETSIGMASK ? (maskLow & ~(bit(SIGKILL) | bit(SIGSTOP))) >>> 0 : this.#blocked,
        ...((flags & SPAWN.SETSIGMASK ? maskHigh : this.#blockedHigh) ? { blockedHigh: (flags & SPAWN.SETSIGMASK ? maskHigh : this.#blockedHigh) >>> 0 } : {}),
        ...(this.#nice ? { nice: this.#nice } : {}),
        ...(this.#limitsChanged() ? { limits: [...this.#limits].map(([res, [soft, hard]]): [number, string, string] => [res, String(soft), String(hard)]) } : {}),
        ...(ctty ? { ctty: files.indexOf(ctty) } : {}),
        files: files.map((f) => (f.lock ? { ...this.#describe(f), lock: handleOf(f.lock) } : this.#describe(f))),
      };
      const root = handleOf(this.#o.root);
      const held = files.flatMap((f) => (f.lock ? [handleOf(f.desc), handleOf(f.lock)] : [handleOf(f.desc)])).filter((h) => h > 0);
      const stdio = [0, 1, 2].map((fd) => { const e = table.get(fd); const h = e && !e.cloexec && !e.file.virtual ? handleOf(e.file.desc) : 0; return h > 0 ? h : root; });
      // (A tracer that asked for the program it starts next to be traced: the program's worker is told, first in its state.)
      const traced = this.#trace?.spawning();
      const env = this.#environment(envpPtr, cwd, program.app), lent = this.#lent(program.opens, env);
      const r = this.#o.process.startChild(program.exe, program.args, env, stdio, [["/", root], ...lent.map((d): [string, number] => ["lent", handleOf(d)])], held, utf8.encode(JSON.stringify(traced ? { ptrace: traced, ...state } : state)), flags & SPAWN.SETSID ? KernelStartOptions.newSession : 0);
      if (this.#trace) { this.#trace.spawned(r.ok ? r.value : 0); this.#trace.forked(r.ok ? r.value : 0, true); }
      for (const token of lent) token.drop();
      result = r.ok ? r.value : r.error === "invalid" || r.error === "unsupported" ? -E.NOEXEC : r.error === "failed" ? -E.AGAIN : r.error === "denied" ? -E.ACCES : -E.IO;
      // (As the child's own setpgid(0, group) would have: the group is there before posix_spawn returns.)
      if (r.ok && flags & SPAWN.SETPGROUP) this.#o.process.setGroup(r.value, pgrp || r.value);
    }
    // What was opened for the child is the child's: this process never had it as a descriptor.
    program.exe.drop();
    for (const file of opened) file.desc.drop();
    return result;
  }

  /**
   * waitid, and with its fifth argument wait4 and wait3 (musl's wait4 is waitid with the address the kernel's rusage goes
   * to): a child reaped here has its processor time added to the kernel's total for children, so the difference over the
   * wait is that child's. The rest of the rusage (memory size, faults, switches) is zero.
   */
  #waitid(idtype: number, id: number, info: number, options: number, rusage = 0): number {
    const P_ALL = 0, P_PID = 1, P_PGID = 2, P_PIDFD = 3, WNOHANG = 1, WSTOPPED = 2, WEXITED = 4, WCONTINUED = 8, WNOWAIT = 0x1000000;
    if (idtype === P_PIDFD) {
      const pid = this.#fds.get(id)?.file.pidfd;
      if (pid === undefined) return -E.BADF;
      idtype = P_PID; id = pid;
    }
    if (idtype !== P_ALL && idtype !== P_PID && idtype !== P_PGID) return -E.INVAL;
    if (options & ~(WNOHANG | WSTOPPED | WEXITED | WCONTINUED | WNOWAIT | 0xe0000000) || !(options & (WSTOPPED | WEXITED | WCONTINUED))) return -E.INVAL;
    const pid = idtype === P_PID ? id : idtype === P_PGID ? (id ? -id : 0) : -1;
    const W = KernelWaitOptions;
    const before = rusage ? this.#o.process.times() : null;
    const how = (options & WNOHANG ? W.nohang : 0) | (options & WEXITED ? W.exited : 0) | (options & WSTOPPED ? W.stopped : 0)
      | (options & WCONTINUED ? W.continued : 0) | (options & WNOWAIT ? W.nowait : 0);
    // (A program with ptrace may be a tracer: its tracees' stops are reported before its children's changes of state.)
    const r = this.#trace ? this.#trace.wait(pid, how, (o) => this.#o.process.waitFor(pid, o), "interrupted" as const) : this.#o.process.waitFor(pid, how);
    if (!r.ok) return r.error === "interrupted" ? -E.INTR : r.error === "invalid" ? -E.INVAL : -E.CHILD;
    if (rusage) {
      this.#bytes(rusage, 72).fill(0);
      if (before && r.value.pid !== 0) {
        const t = this.#o.process.times();
        const user = Number(t.childrenUser - before.childrenUser), system = Number(t.childrenSystem - before.childrenSystem);
        [Math.floor(user / 1e6), user % 1e6, Math.floor(system / 1e6), system % 1e6].forEach((n, i) => this.#view().setInt32(rusage + i * 4, n, true));
      }
    }
    if (info) {
      this.#bytes(info, 128).fill(0);
      if (r.value.pid !== 0) this.#childInfo(info, r.value);
    }
    return 0;
  }

  /** A siginfo_t for SIGCHLD: what happened to which child. */
  #childInfo(info: number, w: Waited): void {
    const CLD = { exited: 1, killed: 2, trapped: 4, stopped: 5, continued: 6 } as const;
    const v = this.#view();
    v.setInt32(info, SIGCHLD, true);
    v.setInt32(info + 8, CLD[w.state], true);
    v.setInt32(info + 12, w.pid, true);
    v.setInt32(info + 16, this.#userId, true);
    v.setInt32(info + 20, w.state === "exited" || w.state === "trapped" ? w.code : w.signal, true);
  }

  // ---- Resource limits ------------------------------------------------------------------------

  /** The lowest descriptor a new one may not reach (RLIMIT_NOFILE's soft limit). */
  #fdLimit(): number {
    return Number(this.#limits.get(RLIMIT.NOFILE)![0]);
  }

  /** The lowest free descriptor number from `from` up, or -EMFILE if that is past the limit. */
  #newFd(from = 0): number {
    const fd = this.#lowestFd(from);
    return fd < this.#fdLimit() ? fd : -E.MFILE;
  }

  #limitsChanged(): boolean {
    if (this.#limits.size !== DEFAULT_LIMITS.length) return true;
    return DEFAULT_LIMITS.some(([res, [soft, hard]]) => { const l = this.#limits.get(res)!; return l[0] !== soft || l[1] !== hard; });
  }

  /** RLIMIT_NPROC, if it has been set: every process is the one user's. */
  #tooManyProcesses(): boolean {
    const limit = this.#limits.get(RLIMIT.NPROC);
    if (!limit || limit[0] === RLIM_INFINITY) return false;
    return BigInt(this.#o.process.stats().processes) >= limit[0];
  }

  /** prlimit64, under getrlimit and setrlimit: this process's own limits only. */
  #prlimit(pid: number, resource: number, next: number, old: number): number {
    if (pid !== 0 && pid !== this.#o.pid) return -E.PERM;
    if (resource < 0 || resource >= 16) return -E.INVAL;
    const v = this.#view();
    const was = this.#limits.get(resource) ?? [RLIM_INFINITY, RLIM_INFINITY];
    let set: [bigint, bigint] | null = null;
    if (next) {
      set = [v.getBigUint64(next, true), v.getBigUint64(next + 8, true)];
      if (set[0] > set[1]) return -E.INVAL;
      // Only a privileged user raises a hard limit; the descriptor table has a ceiling of its own.
      if (set[1] > was[1] || (resource === RLIMIT.NOFILE && set[1] > NR_OPEN)) return -E.PERM;
    }
    if (old) { v.setBigUint64(old, was[0], true); v.setBigUint64(old + 8, was[1], true); }
    if (set) this.#limits.set(resource, set);
    return 0;
  }

  // ---- Signals ------------------------------------------------------------------------------

  /** A tracer attaches: the handle the kernel gave this process for it (`value`) is the part's to take or give up. */
  #attached(q: { pid: number; value: number }): void {
    if (!this.#o.trace) { try { this.#o.wrapRegion?.(q.value).drop(); } catch { /* (no handle) */ } return; }
    const trace = (this.#trace ??= new this.#o.trace(this.#traceHost()));
    this.#unheld(() => trace.attached(q.pid, q.value, this.#dumpable));
  }
  /** Runs `f` without the thread group's lock, if this call holds it: it waits for other threads, which may want the lock. */
  #unheld<T>(f: () => T): T { return this.#holding ? this.#outside(f) : f(); }

  /**
   * A tracer has come (ptrace.ts): every other thread is called to look, by a SIGSTOP of its own, which nothing else
   * sends one (SIGSTOP is the kernel's to act on) and none blocks. Asleep, or in a call to the kernel, it is woken; on
   * a futex it is woken to look. `first`: all of them, else those only that have not yet looked.
   */
  #summon(first: boolean): void {
    const g = this.#group;
    if (!g) return;
    let any = false;
    for (const slot of g.taken()) {
      if (slot === this.#slot) continue;
      if (first) g.post(slot, SIGSTOP);
      if (!(g.pending(slot)[0] & bit(SIGSTOP))) continue;
      any = true;
      const at = g.parked(slot);
      if (at) Atomics.notify(new Int32Array(this.#memory.buffer), at >>> 2);
    }
    if (any) { Atomics.notify(this.#o.signals, SIGNAL_WORD); this.#o.process.wake(); }
  }

  /** What ptrace.ts is given of this personality. */
  #traceHost(): TraceHost {
    const o = this.#o;
    return {
      pid: o.pid, ppid: o.ppid, tid: this.#tid, many: () => this.#group !== null, group: () => this.#group?.live() ?? [[this.#slot, this.#tid]], slot: () => this.#slot,
      summon: (first) => this.#summon(first), unheld: (f) => this.#unheld(f),
      stops: o.stops, instance: () => ({ exports: this.#exports }) as WebAssembly.Instance, forked: !!o.fork, threads: !!o.memory, tracer: !!o.tracer, process: o.process, regions: () => o.regions?.(), wrapRegion: o.wrapRegion, shared: o.sharedBuffer,
      signals: o.signals, meter: o.meter ?? o.signals, root: o.root, exe: () => this.#exe ?? "", memory: () => this.#memory.buffer,
      sp: () => (this.#exports.__stack_pointer as WebAssembly.Global).value as number,
      // (Before the program runs, `run` tells the kernel.)
      set: (traced, catching) => { this.#traced = traced; this.#catching = catching; if (this.#running) this.#reportSignals(); },
      byDefault: (sig) => {
        this.#catching &= ~bit(sig); this.#reportSignals();
        this.#o.process.kill(o.pid, sig);
        this.#catching |= bit(sig); this.#reportSignals();
      },
      interrupted: (seen) => {
        if ((seen & ~(this.#blocked & ~RT_WAITING)) === 0) return false;
        const ran = this.#deliver();
        if (ran === "none") return false;
        if (this.#during !== "interrupt") this.#during = ran;
        return true;
      },
      // (An empty set takes no signal of the program's: only what the kernel has for the personality.)
      asked: () => { const q = this.#o.process.takeHighSignal(0); if (q?.signal === 32) this.#attached(q); },
      sleep: (seen, ms) => this.#waitSignals(seen, ms),
    };
  }
  #running = false;

  /** Keeps the kernel's idea of what this process does with each signal up to date. */
  #reportSignals(): void {
    let caught = 0, ignored = 0, caughtHigh = 0, ignoredHigh = 0;
    for (const [sig, a] of this.#actions) {
      if (a.handler === SIG_IGN) { ignored |= bit(sig); if (sig > 32) ignoredHigh |= highBit(sig); }
      else if (a.handler !== SIG_DFL) { caught |= bit(sig); if (sig > 32) caughtHigh |= highBit(sig); }
    }
    // Real-time signals (33 to 64, queued by the kernel): told only to a process that
    // uses them, which handles or ignores one or blocks some and not others (the C library's
    // blocking of all signals around fork and the like is not that), so others make no more calls.
    const b = this.#blockedHigh >>> 0;
    const high = this.#highUsed || (caughtHigh | ignoredHigh) !== 0 || (b !== 0 && b !== 0xffffffff && b !== 0xfffffffc);
    // (With threads, the kernel is told what every thread blocks: a signal for the process waits only if none takes it.
    // The calls are made under the mask lock without letting go of the group's lock, if this thread holds it: let go
    // and taken again, a thread waiting here for the mask lock while holding the group's would wait for ever.)
    if (this.#group) {
      this.#group.setMask(this.#slot, this.#blocked, this.#blockedHigh, (all, allHigh) => {
        this.#underMaskLock = true;
        try {
          // (#catching: as below.)
          this.#o.process.setSignals((caught | this.#catching) >>> 0, (ignored & ~this.#catching) >>> 0, all);
          if (high || this.#highSent[0] !== 0) { this.#highSent[0] = high ? 1 : 0; this.#o.process.setHighSignals(caughtHigh >>> 0, ignoredHigh >>> 0, allHigh); }
        } finally { this.#underMaskLock = false; }
      });
    } else {
      // (#catching, ptrace's: a signal a traced process ignores is its tracer's to see first, so the kernel is not told it is ignored.)
      this.#o.process.setSignals((caught | this.#watching | this.#catching) >>> 0, (ignored & ~this.#catching) >>> 0, (this.#blocked & ~this.#watching) >>> 0);
      this.#tellHigh(caughtHigh, ignoredHigh, high ? b : 0);
    }
    // SA_NOCLDWAIT on SIGCHLD: the kernel forgets ended children (told only when it changes).
    const noWait = ((this.#actions.get(SIGCHLD)?.flags ?? 0) & SA_NOCLDWAIT) !== 0;
    if (noWait !== this.#noChildWait) { this.#noChildWait = noWait; this.#o.process.setNoChildWait(noWait); }
  }

  /** Without threads: tells the kernel what this process does with the real-time signals, if that has changed. */
  #tellHigh(caughtHigh: number, ignoredHigh: number, blockedHigh: number): void {
    const sent = this.#highSent;
    if (sent[0] === (caughtHigh | 0) && sent[1] === (ignoredHigh | 0) && sent[2] === (blockedHigh | 0)) return;
    sent[0] = caughtHigh; sent[1] = ignoredHigh; sent[2] = blockedHigh;
    // Once it has used them, every change is told: else the C library's blocking of all signals around raise() and the
    // like, not told, would tell the kernel "none blocked", and a real-time signal the program blocks would end it.
    if (caughtHigh | ignoredHigh | blockedHigh) this.#highUsed = true;
    this.#o.process.setHighSignals(caughtHigh >>> 0, ignoredHigh >>> 0, blockedHigh >>> 0);
  }

  /** Without threads, when only what it blocks of the real-time signals has changed: the same rule as #reportSignals, and no other call. */
  #reportHigh(): void {
    let caughtHigh = 0, ignoredHigh = 0;
    for (const [sig, a] of this.#actions) {
      if (sig <= 32) continue;
      if (a.handler === SIG_IGN) ignoredHigh |= highBit(sig);
      else if (a.handler !== SIG_DFL) caughtHigh |= highBit(sig);
    }
    const b = this.#blockedHigh >>> 0;
    const high = this.#highUsed || (caughtHigh | ignoredHigh) !== 0 || (b !== 0 && b !== 0xffffffff && b !== 0xfffffffc);
    this.#tellHigh(caughtHigh, ignoredHigh, high ? b : 0);
  }

  /**
   * Runs the handlers of signals that have arrived and are not blocked. Called after every
   * system call, which is when signals are delivered. Returns "none" if nothing ran, and
   * otherwise whether every handler that ran asked for interrupted calls to be restarted. `n` and `r`: the system call
   * just made and its result, if it was one: a freeze in a wait-path program is refused only at a call cut short, a wait
   * (#stackWhy).
   */
  #deliver(n = -1, r = 0): "none" | "restart" | "interrupt" {
    let outcome: "none" | "restart" | "interrupt" = "none";
    // (One handler set aside for the program to run is enough: the call returns, and the rest are looked at after it.)
    if (this.#queued && this.#deferring) return outcome;
    for (;;) {
      let sig: number;
      if (this.#group) {
        // A thread takes its own signals and those of the process it does not block,
        // as the process now has them handled (another thread may have set a handler while this one waited).
        this.#fresh();
        sig = this.#claim();
        if (sig === 0) return outcome;
        // (A tracer has come, or gone: #summon.)
        if (sig === SIGSTOP) { this.#trace?.summoned(); continue; }
      } else {
        const due = (Atomics.load(this.#o.signals, SIGNAL_WORD) & ~(this.#blocked & ~RT_WAITING)) >>> 0;
        if (due === 0) return outcome;
        sig = 32 - Math.clz32(due & -due);
        Atomics.and(this.#o.signals, SIGNAL_WORD, ~bit(sig));
        if (sig === 32) sig = QUEUED;
      }
      let origin: Origin | undefined;
      if (sig === QUEUED || sig === LOOK) {
        // (Bit 31: real-time signals wait in the kernel's queue. One that this thread blocks is left there.)
        const mark = this.#group?.mark() ?? 0;
        const q = this.#o.process.takeHighSignal(~this.#blockedHigh >>> 0);
        // (No freeze is due: a mark left by one is cleared, so that no parked thread looks again for nothing; read
        // before asking, it cannot be the mark of a freeze begun after.)
        if (!q) {
          if (mark) this.#group?.thawed(mark);
          // (With threads: one this thread blocks waits for another that does not, which must still see bit 31, taken here.)
          if (this.#group && sig === QUEUED && this.#o.process.highPending() !== 0) { Atomics.or(this.#o.signals, SIGNAL_WORD, RT_WAITING); Atomics.notify(this.#o.signals, SIGNAL_WORD); }
          return outcome;
        }
        // A freeze: taken only at a call whose handlers the program runs itself, with nothing but its
        // own frames on the stack, and left for the next such call otherwise. The call is made again after it.
        // A tracer attaches (ptrace.ts; the kernel decided that it may ask, and gave this process the handle that is the
        // value): the part's object is made now, in a program that had none.
        if (q.signal === 32) { this.#attached(q); continue; }
        if (q.signal === 0) {
          // (Taking bit 31 cleared it until the kernel set it again in answer, with no wake: another thread that looked
          // meanwhile, found nothing, and went to sleep on the signal word (a sleep, sigsuspend) is woken now to look again,
          // else it sleeps through the freeze, which gives up "it did not come to a wait in time".)
          if (this.#group) Atomics.notify(this.#o.signals, SIGNAL_WORD);
          if (!this.#deferring || this.#inHandler > 0 || this.#ffiDepth > 0 || this.#queued || !(this.#exports as Partial<AsyncifyExports>).asyncify_start_unwind) return outcome;
          if ((this.#wide ??= wideParams(this.#exports.__indirect_function_table as WebAssembly.Table)) === null) return outcome;
          // (A wait-path program: only where its list covers the whole stack. If not, the kernel is told, and gives the freeze up.)
          // (And not with an OpenGL ES surface: its textures, buffers and shaders are the GPU's.)
          // (Not in a recording run, whose freeze function only notes the stack: every wait is to be seen.)
          const why = this.#surfaces?.framed() ? "it draws with OpenGL ES, whose textures, buffers and shaders are the GPU's" : this.#code?.live ? "it runs code it generated (ossys/code.h), which is not kept" : this.#record ? "" : this.#stackWhy(n >= 0 && r !== -E.INTR);
          if (why === LATER) return outcome;
          if (why) { this.#o.sendImage({ refused: why } as ForkImage); return outcome; }
          if (this.#group) this.#freezeMark = this.#group.wakeForFreeze(new Int32Array(this.#memory.buffer), this.#slot);
          this.#queued = { sig: 0, action: { handler: 0, flags: 0, mask: 0, maskHigh: 0 }, origin: undefined, mask: this.#blocked, call: [], result: 0, ran: "none" };
          return "restart";
        }
        sig = q.signal;
        origin = this.#timerOrigin(q);
      } else origin = this.#takenOrigin(sig);
      // A traced process stops here, before the handler runs or the default is taken, and goes on with the signal its
      // tracer gives it: this one, another, or none.
      // (Asked of the part, where it is, and not of #traced: another thread may have been attached to since this one looked.)
      if (this.#trace?.tracing()) {
        const was = sig;
        sig = this.#unheld(() => this.#trace!.signal(was, origin?.pid));
        if (sig === 0) continue;
        if (sig !== was) origin = undefined;
      }
      const action = this.#actions.get(sig);
      if (!action || action.handler === SIG_DFL) {
        // (One the kernel sent only for ptrace's sake: it would be sent straight back.)
        if (sig < 32 && this.#catching & bit(sig)) { this.#trace!.byDefault(sig); continue; }
        // It was only waiting because it was blocked. Have the kernel apply the default action.
        this.#o.process.kill(this.#o.pid, sig);
        continue;
      }
      if (action.handler === SIG_IGN) continue;
      // SA_NOCLDSTOP: SIGCHLD only for a child that ended, not one stopped or continued (asked of the kernel, which sends it for all three).
      if (sig === SIGCHLD && action.flags & SA_NOCLDSTOP && !origin) {
        const W = KernelWaitOptions;
        const r = this.#o.process.waitFor(-1, W.nohang | W.exited | W.nowait);
        if (!r.ok || r.value.pid === 0) continue;
      }
      if (this.#deferring) {
        // The program runs it, once this call has returned: the mask it runs with is
        // decided now, as Linux decides it at delivery (sigsuspend's own, not the one put back after).
        const mask = (this.#blocked | action.mask | (action.flags & SA_NODEFER ? 0 : bit(sig))) >>> 0;
        if (action.flags & SA_RESETHAND) {
          if (this.#group) this.#changeShared(SECTION.PROCESS, () => this.#actions.delete(sig));
          else this.#actions.delete(sig);
          this.#reportSignals();
        }
        this.#queued = { sig, action, origin, mask, call: [], result: 0, ran: "none" };
        return outcome !== "interrupt" && action.flags & SA_RESTART ? "restart" : "interrupt";
      }
      const x = this.#exports as unknown as {
        __ossys_call_handler(fn: number, sig: number): void;
        __ossys_call_handler3(fn: number, sig: number, info: number, context: number): void;
        __stack_pointer: WebAssembly.Global;
      };
      const before = this.#blocked;
      this.#blocked = (before | action.mask | (action.flags & SA_NODEFER ? 0 : bit(sig))) >>> 0;
      if (action.flags & SA_RESETHAND) {
        if (this.#group) this.#changeShared(SECTION.PROCESS, () => this.#actions.delete(sig));
        else this.#actions.delete(sig);
      }
      // (A handler that blocks nothing, SA_NODEFER with an empty mask, changes nothing the kernel is told: with no call,
      // it runs in a process stopped by SIGSTOP too, which Blink's kShmSignal needs, ADR 0137.)
      const told = this.#blocked !== (before >>> 0) || (action.flags & SA_RESETHAND) !== 0;
      if (told) this.#reportSignals();
      // SA_ONSTACK: the handler runs on the stack sigaltstack gave, unless one is running there already.
      const sp = action.flags & SA_ONSTACK && this.#altStack && !this.#onAltStack() ? x.__stack_pointer.value as number : null;
      if (sp !== null) x.__stack_pointer.value = (this.#altStack!.sp + this.#altStack!.size) & ~15;
      this.#inHandler++;
      let left = false;
      try {
        let call = () => x.__ossys_call_handler(action.handler, sig);
        if (action.flags & SA_SIGINFO) {
          if (!this.#scratch) this.#scratch = this.#alloc(PAGE);
          // (A handler interrupted by another has its own siginfo and context.)
          const info = this.#scratch + Math.min(this.#inHandler - 1, 63) * 1024;
          this.#bytes(info, 1024).fill(0);
          this.#signalInfo(info, sig, origin);
          call = () => x.__ossys_call_handler3(action.handler, sig, info, info + 256);
        }
        // (With threads, a handler runs without the group's lock: its own calls take it.)
        if (this.#holding) this.#outside(() => this.#handle(call));
        else this.#handle(call);
      } catch (e) {
        // A longjmp out of the handler keeps the handler's signal mask, as musl's
        // longjmp does: siglongjmp to a sigsetjmp that saved the mask puts it back itself.
        left = e instanceof HandlerJump;
        // (A trap in it: while the stack pointer is still its own.)
        if (!left) this.trapped(e);
        throw e;
      } finally {
        this.#inHandler--;
        if (sp !== null) x.__stack_pointer.value = sp;
        if (!left) {
          const report = told || this.#blocked !== before;
          this.#blocked = before;
          if (report) this.#reportSignals();
        }
      }
      if (outcome !== "interrupt") outcome = action.flags & SA_RESTART ? "restart" : "interrupt";
    }
  }

  /**
   * Fills in a siginfo_t (zeroed) for a signal: who sent it where this process knows that (it
   * sent it to itself, or one of its timers did), and for SIGCHLD which child changed state
   * and how (asked of the kernel without reaping it). Every process is the one user's, so
   * si_uid is 1000. A signal from another process: its pid (and sigqueue's value), as the
   * kernel noted the last sender of that signal; from the system (a terminal's Ctrl-C),
   * SI_KERNEL with pid 0.
   */
  #signalInfo(info: number, sig: number, known: Origin | undefined): void {
    const v = this.#view();
    v.setInt32(info, sig, true);
    if (sig === SIGCHLD && !known) {
      const W = KernelWaitOptions;
      const r = this.#o.process.waitFor(-1, W.nohang | W.exited | W.stopped | W.continued | W.nowait);
      if (r.ok && r.value.pid !== 0) return this.#childInfo(info, r.value);
    }
    const sent = known ? undefined : this.#o.process.signalOrigin(sig);
    const origin: Origin | undefined = known ?? (sent && { code: sent.pid === 0 ? SI.KERNEL : sent.queued ? SI.QUEUE : SI.USER, pid: sent.pid, ...(sent.queued ? { value: sent.value } : {}) });
    v.setInt32(info + 8, origin?.code ?? SI.USER, true);
    if (origin?.timer !== undefined && origin.code === SI.TIMER) {
      v.setInt32(info + 12, origin.timer, true);
      v.setInt32(info + 16, origin.overrun ?? this.#timers.get(origin.timer)?.overrun ?? 0, true);
    } else {
      v.setInt32(info + 12, origin?.pid ?? 0, true);
      v.setInt32(info + 16, origin?.code === SI.KERNEL ? 0 : this.#userId, true);
    }
    if (origin?.value !== undefined) v.setInt32(info + 20, origin.value, true);
  }

  /** Sends this process a signal of its own, noting where it came from. */
  #raise(sig: number, origin: Origin): void {
    this.#origin.set(sig, origin);
    this.#o.process.kill(this.#o.pid, sig);
  }

  /**
   * OSSys's own call for named semaphores (sem_open and its kin in the C library):
   * `op` is one of SEM. The semaphores are the Sync module's; this process keeps their handles, and a
   * second open of one it has gives the handle it has, so that the C library hands back the same
   * sem_t. A wait is a cancellation point and is never made again after a handler (as on Linux).
   */
  #semaphore(op: number, a: number, b: number, c: number, d: number): number {
    if (op === SEM.OPEN || op === SEM.UNLINK) {
      const sems = this.#o.semaphores?.() ?? null;
      if (!sems) return -E.NOSYS;
      const name = this.#cstring(a);
      if (op === SEM.UNLINK) {
        const r = sems.unlink(name);
        return r.ok ? 0 : -SEM_ERRNO[r.error];
      }
      const r = sems.open(name, (b & O.CREAT) !== 0, (b & O.EXCL) !== 0, c >>> 0, d >>> 0);
      if (!r.ok) return -SEM_ERRNO[r.error];
      const id = String(r.value.id());
      for (const [h, known] of this.#sems) {
        if (known.id !== id) continue;
        r.value.drop();
        return h;
      }
      const handle = (r.value as unknown as { handle: number }).handle;
      this.#sems.set(handle, { s: r.value, id });
      return handle;
    }
    const known = this.#sems.get(a);
    if (!known) return -E.INVAL;
    switch (op) {
      case SEM.CLOSE:
        this.#sems.delete(a);
        known.s.drop();
        return 0;
      case SEM.POST: {
        const r = known.s.post();
        return r.ok ? 0 : -SEM_ERRNO[r.error];
      }
      case SEM.VALUE: return known.s.value();
      case SEM.WAIT: return this.#semWait(known.s, b, c !== 0);
      default: return -E.INVAL;
    }
  }

  /** Takes one of a named semaphore: waiting until `at` (a CLOCK_REALTIME timespec; 0: for ever), or with `tryOnly`, not at all. */
  #semWait(s: SyncSemaphore, at: number, tryOnly: boolean): number {
    if (tryOnly) {
      const r = s.wait(0);
      return r.ok ? 0 : -SEM_ERRNO[r.error];
    }
    let deadline = Infinity;
    if (at) {
      // (The program's own timespec: 64-bit seconds, then a 32-bit tv_nsec and padding.)
      const v = this.#view();
      deadline = performance.now() + Number(v.getBigInt64(at, true)) * 1000 + v.getInt32(at + 8, true) / 1e6 - Date.now();
    }
    for (;;) {
      // The interval timer and timer_create's timers are this process's: the wait ends for them, too.
      const until = Math.min(deadline, this.#nextWake());
      const ms = until === Infinity ? -1 : Math.min(MOST_MS, Math.max(0, Math.ceil(until - performance.now())));
      const r = s.wait(ms);
      if (r.ok) return 0;
      if (r.error !== "again") return -SEM_ERRNO[r.error];
      if (performance.now() >= deadline) return -E.TIMEDOUT;
      if (this.#sleepUntil(performance.now()) < 0) return -E.INTR;
    }
  }

  #heldRegions(): [number, number, number, number][] {
    return [...this.#regions.table].map(([h, r]) => [h, r.id, r.at, r.size]);
  }

  /**
   * OSSys's own call for regions of the shared buffer: `op` is one of REGION.
   * CREATE (size) and OPEN (a token's C string) give a handle; CLOSE (handle); TOKEN (handle, a
   * buffer of 33 bytes for the token and its NUL); SIZE (handle); WAIT (handle, offset, the value
   * expected, milliseconds or negative for ever: 0 when woken, EAGAIN if the word was not the value,
   * ETIMEDOUT, EINTR); WAKE (handle, offset, how many; negative: all) gives how many were woken.
   * The Sync module keeps the regions; this process keeps their handles and places.
   *
   * What Blink asks of the regions for a Linux program's shared memory (sync 0.6.0, ADR 0109), each within the caller's
   * scope: KEYED (a key's C string, size, keep) and SHMAT (id, write) give a handle as CREATE does; UNKEEP (a key's C
   * string); SCOPE (a buffer of 33 bytes for the scope's name); SHMGET (key, size, flags) gives an id; SHMCTL (id, one of
   * SHMCTL, IPC_SET's mode or IPC_STAT's buffer of 56 bytes: key, size, mode, cpid, lpid, attachments, removed, 0 as
   * 32-bit words, then atime, dtime, ctime as 64-bit); SHMLIST (a buffer of 32-bit words, how many fit) gives how many
   * segments there are and writes the ids of as many as fit.
   *
   * SHMPEER (pid, id, write, where to put a second handle): the X server's MIT-SHM (sync 0.8.0, ADR 0137), a handle on
   * segment `id` of the scope of process `pid`, given as SHMAT gives it, and one on that scope's lock, written as a
   * 32-bit word at the last argument.
   */
  #shared(op: number, a: number, b: number, c: number, d: number): number {
    if (op >= REGION.UNKEEP && op <= REGION.SHMLIST && op !== REGION.SHMAT) return this.#segments(op, a, b, c);
    if (op === REGION.SHMPEER) {
      const regions = this.#o.regions?.() ?? null;
      if (!regions || !this.#regions.words()) return -E.NOSYS;
      const r = regions.shmAttachPeer(a, b, c !== 0);
      if (!r.ok) return -REGION_ERRNO[r.error];
      const [seg, lock] = r.value.map((region) => {
        const place = region.place(), handle = (region as unknown as { handle: number }).handle;
        this.#regions.table.set(handle, { id: place.id, at: place.offset, size: place.size });
        return handle;
      }) as [number, number];
      new DataView(this.#bytes(d, 4).buffer, d, 4).setInt32(0, lock, true);
      return seg;
    }
    if (op === REGION.CREATE || op === REGION.OPEN || op === REGION.KEYED || op === REGION.SHMAT) {
      const regions = this.#o.regions?.() ?? null;
      if (!regions || !this.#regions.words()) return -E.NOSYS;
      const r = op === REGION.CREATE ? regions.create(a >>> 0) : op === REGION.OPEN ? regions.open(this.#cstring(a))
        : op === REGION.KEYED ? regions.keyed(this.#cstring(a), b >>> 0, c !== 0) : regions.shmAttach(a, b !== 0);
      if (!r.ok) return -REGION_ERRNO[r.error];
      const place = r.value.place();
      const handle = (r.value as unknown as { handle: number }).handle;
      this.#regions.table.set(handle, { id: place.id, at: place.offset, size: place.size });
      return handle;
    }
    const held = this.#regions.table.get(a);
    if (!held) return -E.BADF;
    switch (op) {
      case REGION.CLOSE:
        this.#regions.table.delete(a);
        (this.#o.wrapRegion?.(a) ?? this.#o.wrap(a)).drop();
        return 0;
      case REGION.TOKEN: {
        if (!this.#o.wrapRegion) return -E.NOSYS;
        const token = utf8.encode(this.#o.wrapRegion(a).token());
        this.#bytes(b, token.length + 1).set([...token, 0]);
        return 0;
      }
      case REGION.SIZE: return held.size;
      case REGION.WAIT: {
        const at = this.#regions.where(a, b, 4);
        if (at < 0 || (b & 3)) return at < 0 ? at : -E.INVAL;
        const look = this.#catches() || this.#o.trace ? () => (this.#group ? this.#mayTake() !== 0 || this.#ownDue() : (Atomics.load(this.#o.signals, SIGNAL_WORD) & ~this.#blocked) !== 0) : null;
        const r = futexWait(this.#regions.words()!, this.#o.meter ?? this.#o.signals, at, c, d < 0 ? Infinity : d, 50, look);
        return r === "look" ? -E.INTR : r;
      }
      case REGION.WAKE: {
        const at = this.#regions.where(a, b, 4);
        if (at < 0 || (b & 3)) return at < 0 ? at : -E.INVAL;
        return Atomics.notify(this.#regions.words()!, at >>> 2, c < 0 ? Infinity : c);
      }
      default: return -E.INVAL;
    }
  }

  /** The operations of #shared that give no handle: keyed regions' keeping, the scope's name, System V's segments. */
  #segments(op: number, a: number, b: number, c: number): number {
    const regions = this.#o.regions?.() ?? null;
    if (!regions) return -E.NOSYS;
    switch (op) {
      case REGION.UNKEEP: regions.unkeep(this.#cstring(a)); return 0;
      case REGION.SCOPE: this.#bytes(a, 33).set([...utf8.encode(regions.scope()), 0]); return 0;
      case REGION.SHMGET: { const r = regions.shmGet(a, b >>> 0, c); return r.ok ? r.value : -REGION_ERRNO[r.error]; }
      case REGION.SHMCTL: {
        if (b === SHMCTL.RMID || b === SHMCTL.SET) {
          const r = b === SHMCTL.RMID ? regions.shmRemove(a) : regions.shmSet(a, c >>> 0);
          return r.ok ? 0 : -REGION_ERRNO[r.error];
        }
        if (b !== SHMCTL.STAT) return -E.INVAL;
        const r = regions.shmStat(a);
        if (!r.ok) return -REGION_ERRNO[r.error];
        const s = r.value, v = new DataView(this.#bytes(c, 56).buffer, c, 56);
        [s.key, s.size, s.mode, s.cpid, s.lpid, s.attached, s.removed ? 1 : 0, 0].forEach((x, i) => v.setInt32(i * 4, x | 0, true));
        [s.atime, s.dtime, s.ctime].forEach((x, i) => v.setBigInt64(32 + i * 8, x, true));
        return 0;
      }
      case REGION.SHMLIST: {
        const ids = regions.shmList(), n = Math.min(ids.length, Math.max(0, b));
        if (n) { const v = new DataView(this.#bytes(a, n * 4).buffer, a, n * 4); for (let i = 0; i < n; i++) v.setInt32(i * 4, ids[i]!, true); }
        return ids.length;
      }
      default: return -E.INVAL;
    }
  }

  /**
   * sigtimedwait, sigwaitinfo and sigwait: takes a pending signal of the set (which the
   * program has blocked) without running its handler. Waits for one up to `ts` (null: for
   * ever); EAGAIN when the time is up, EINTR if another signal's handler ran meanwhile.
   */
  #sigtimedwait(setPtr: number, info: number, ts: number): number {
    const v = this.#view();
    const set = v.getUint32(setPtr, true) & ~(bit(SIGKILL) | bit(SIGSTOP) | RT_WAITING);
    const setHigh = v.getUint32(setPtr + 4, true);
    // (Signal 32, SIGTIMER, is the process's word's bit 31, the kernel's; with threads, one sent to this thread is its own:
    // musl's SIGEV_THREAD helper waits for it.)
    const own32 = this.#group ? v.getUint32(setPtr, true) & RT_WAITING : 0;
    // (Waiting for a real-time signal makes the kernel keep those blocked from now on: see #reportSignals.)
    if (setHigh && !this.#highUsed) { this.#highUsed = true; this.#reportSignals(); }
    let deadline = Infinity;
    if (ts) {
      const sec = v.getBigInt64(ts, true), nsec = v.getBigInt64(ts + 8, true);
      if (sec < 0n || nsec < 0n || nsec >= 1_000_000_000n) return -E.INVAL;
      deadline = performance.now() + Number(sec) * 1000 + Number(nsec) / 1e6;
    }
    return this.#sigwait(set, setHigh, info, deadline, own32);
  }

  /** sigtimedwait's taking and waiting, for it and a signalfd's read: a signal of the sets, its siginfo_t at `info` (if not 0); -EAGAIN at `deadline`, -EINTR if a handler ran. */
  #sigwait(set: number, setHigh: number, info: number, deadline: number, own32 = 0): number {
    for (;;) {
      // (With threads, the timers as the process has them now: another thread may have set one since this call began.)
      if (this.#group) this.#fresh();
      this.#tick();
      const seen = Atomics.load(this.#o.signals, SIGNAL_WORD);
      // (With threads: this thread's own first, then the process's, each taken so that one thread has it.)
      const hit = this.#group ? this.#claimFrom(set, own32, setHigh) : (seen & set) >>> 0;
      if (hit) {
        const sig = this.#group ? hit : 32 - Math.clz32(hit & -hit);
        if (!this.#group) Atomics.and(this.#o.signals, SIGNAL_WORD, ~bit(sig));
        // (With threads, where it came from as the process has it now: a timer of another thread's may have sent it.)
        if (this.#group) this.#fresh();
        const origin = this.#takenOrigin(sig);
        if (info) { this.#bytes(info, 128).fill(0); this.#signalInfo(info, sig, origin); }
        return sig;
      }
      const q = setHigh ? this.#o.process.takeHighSignal(setHigh) : undefined;
      // (A tracer attaching, which the kernel gives whoever takes next: no signal of the program's.)
      if (q?.signal === 32) { this.#attached(q); continue; }
      if (q?.signal) {
        const origin = this.#timerOrigin(q);
        if (info) { this.#bytes(info, 128).fill(0); this.#signalInfo(info, q.signal, origin); }
        return q.signal;
      }
      if (((seen & ~(this.#blocked & ~RT_WAITING)) !== 0 || (this.#group && this.#ownDue())) && this.#deliver() !== "none") {
        this.#during = "interrupt";
        return -E.INTR;
      }
      const now = performance.now();
      if (now >= deadline) return -E.AGAIN;
      const until = Math.min(deadline, this.#nextWake());
      // (A real-time signal that comes blocked changes no bit: the kernel's queue is looked at again every 50 ms, should its wake-up come just before this wait.
      // So is this thread's own SIGTIMER, which another thread posts blocked, so without waiting for this one to wake.)
      this.#waitSignals(seen, Math.min(Math.max(until - now, 0), setHigh || own32 ? 50 : 60_000));
    }
  }

  /** Whether a handler is running on the alternate stack now: the stack pointer is in it, as Linux tells. */
  #onAltStack(): boolean {
    const a = this.#altStack;
    if (!a) return false;
    const sp = (this.#exports.__stack_pointer as WebAssembly.Global).value as number;
    return sp > a.sp && sp <= a.sp + a.size;
  }

  /**
   * ossys.signal_take: the program, told by a system call's answer that a handler is
   * due, asks for it. Fills in its frame (FRAME): the handler, how it is called, siginfo, the mask to put
   * back and the call; sets the handler's mask and, for SA_ONSTACK, the alternate stack. 0 if none is
   * waiting (the call's own result was SIGNALLED), else 1 or 3, how many arguments the handler takes.
   */
  #signalTake(frame: number): number {
    const q = this.#queued;
    if (!q) return 0;
    this.#queued = null;
    const v = this.#view();
    this.#bytes(frame, FRAME.end).fill(0);
    const kind = q.action.flags & SA_SIGINFO ? 3 : 1;
    v.setUint32(frame + FRAME.handler, q.action.handler, true);
    v.setInt32(frame + FRAME.sig, q.sig, true);
    v.setInt32(frame + FRAME.kind, kind, true);
    v.setUint32(frame + FRAME.restore, this.#blocked, true);
    v.setUint32(frame + FRAME.restore + 4, this.#blockedHigh, true);
    q.call.forEach((w, i) => v.setInt32(frame + FRAME.call + i * 4, w, true));
    v.setInt32(frame + FRAME.result, q.result, true);
    v.setInt32(frame + FRAME.ran, RAN.indexOf(q.ran), true);
    const stack = this.#exports.__stack_pointer as WebAssembly.Global;
    if (q.action.flags & SA_ONSTACK && this.#altStack && !this.#onAltStack()) {
      v.setUint32(frame + FRAME.sp, stack.value as number, true);
      stack.value = (this.#altStack.sp + this.#altStack.size) & ~15;
    }
    if (kind === 3) this.#signalInfo(frame + FRAME.info, q.sig, q.origin);
    if (q.sig === 0) {
      // The freeze: its function in table entry 0 until the unwind (or the rewind) is over; what is left of a sleep it cut short.
      (this.#exports.__indirect_function_table as WebAssembly.Table).set(0, this.#freezer() as never);
      const n = q.call[0];
      this.#sleepLeft = (n === SYS.nanosleep || n === SYS.clock_nanosleep_time64) && this.#sleptTo ? Math.max(0, this.#sleptTo - performance.now()) : null;
      this.#sleepBoot = n === SYS.clock_nanosleep_time64 && (q.call[1] === 7 || q.call[1] === 9);
      return kind;
    }
    // (Reported only if it changes, as in #deliver: a handler that blocks nothing is reached with no call to the kernel.)
    if (q.mask >>> 0 !== this.#blocked >>> 0) {
      this.#blocked = q.mask;
      this.#reportSignals();
    }
    return kind;
  }

  /**
   * ossys.signal_return: the handler has returned. Puts back the mask and stack, then
   * finishes the call it interrupted as syscall() would have: another handler due (SIGNALLED again), the
   * call made again (SA_RESTART), or its result.
   */
  #signalReturn(frame: number): number {
    const v = this.#view();
    // Back from a freeze, in the same worker or a new one: the call it cut short is made again.
    if (v.getUint32(frame + FRAME.handler, true) === 0 && v.getInt32(frame + FRAME.sig, true) === 0) {
      (this.#exports.__indirect_function_table as WebAssembly.Table).set(0, null);
      this.#reportSignals();
      const [n, a, b, c, d, e, f] = Array.from({ length: 7 }, (_, i) => v.getInt32(frame + FRAME.call + i * 4, true)) as [number, number, number, number, number, number, number];
      const r = v.getInt32(frame + FRAME.result, true);
      return r === -E.INTR && RAN[v.getInt32(frame + FRAME.ran, true)] !== "interrupt" ? this.syscall(n, a, b, c, d, e, f) : r;
    }
    const was = this.#blocked >>> 0, wasHigh = this.#blockedHigh >>> 0;
    this.#blocked = (v.getUint32(frame + FRAME.restore, true) & ~(bit(SIGKILL) | bit(SIGSTOP))) >>> 0;
    this.#blockedHigh = v.getUint32(frame + FRAME.restore + 4, true);
    if (this.#blocked !== was || this.#blockedHigh >>> 0 !== wasHigh) this.#reportSignals();
    const sp = v.getUint32(frame + FRAME.sp, true);
    if (sp) (this.#exports.__stack_pointer as WebAssembly.Global).value = sp;
    const call = Array.from({ length: 7 }, (_, i) => v.getInt32(frame + FRAME.call + i * 4, true));
    const r = v.getInt32(frame + FRAME.result, true);
    const before = RAN[v.getInt32(frame + FRAME.ran, true)] ?? "interrupt";
    this.#deferring = true;
    const after = this.#deliver(call[0]!, r);
    this.#deferring = false;
    // (A thread that came to rest meanwhile, for a tracer, is so no longer.)
    if (this.#traced) this.#trace!.back();
    const ran = before === "interrupt" || after === "none" ? before : after;
    if (this.#queued) return this.#park(call, r, ran);
    const [n, a, b, c, d, e, f] = call as [number, number, number, number, number, number, number];
    return again(r, ran, n) ? this.syscall(n, a, b, c, d, e, f) : r;
  }

  /** A handler has been set aside for the program: the call it interrupted is kept with it, and the program told. */
  #park(call: number[], result: number, ran: "none" | "restart" | "interrupt"): number {
    const q = this.#queued!;
    q.call = call;
    q.result = result;
    q.ran = ran;
    return SIGNALLED;
  }

  /** sigaltstack: a stack_t is the stack's address, flags and size, four bytes each. */
  #sigaltstack(next: number, old: number): number {
    const v = this.#view();
    if (old) {
      v.setUint32(old, this.#altStack?.sp ?? 0, true);
      v.setInt32(old + 4, this.#onAltStack() ? SS_ONSTACK : this.#altStack ? 0 : SS_DISABLE, true);
      v.setUint32(old + 8, this.#altStack?.size ?? 0, true);
    }
    if (next) {
      if (this.#onAltStack()) return -E.PERM;
      const flags = v.getInt32(next + 4, true);
      if (flags & ~(SS_DISABLE | 0x80000000)) return -E.INVAL; // (SS_AUTODISARM is accepted)
      if (flags & SS_DISABLE) this.#altStack = null;
      else {
        const size = v.getUint32(next + 8, true);
        if (size < MINSIGSTKSZ) return -E.NOMEM;
        this.#altStack = { sp: v.getUint32(next, true), size };
      }
    }
    return 0;
  }

  #sigaction(sig: number, act: number, old: number): number {
    if (sig < 1 || sig > 64 || (act && (sig === SIGKILL || sig === SIGSTOP))) return -E.INVAL;
    const v = this.#view();
    const was = this.#actions.get(sig);
    // (The C library's struct k_sigaction: handler, flags, restorer, mask: SA_RESTORER is defined, as on
    // riscv32, which the wasm32 port starts from. The restorer is not used: handlers return to the caller.)
    if (old) {
      v.setUint32(old, was?.handler ?? SIG_DFL, true);
      v.setUint32(old + 4, was?.flags ?? 0, true);
      v.setUint32(old + 8, 0, true);
      v.setUint32(old + 12, was?.mask ?? 0, true);
      v.setUint32(old + 16, was?.maskHigh ?? 0, true);
    }
    if (act) {
      const next = { handler: v.getUint32(act, true), flags: v.getUint32(act + 4, true), mask: (v.getUint32(act + 12, true) & ~(bit(SIGKILL) | bit(SIGSTOP))) >>> 0, maskHigh: v.getUint32(act + 16, true) };
      if (next.handler === SIG_DFL) this.#actions.delete(sig);
      else this.#actions.set(sig, next);
      this.#reportSignals();
    }
    return 0;
  }

  #sigprocmask(how: number, set: number, old: number): number {
    const v = this.#view();
    const before = this.#blocked, beforeHigh = this.#blockedHigh;
    if (set) {
      const lo = v.getUint32(set, true), hi = v.getUint32(set + 4, true);
      if (how === 0) { this.#blocked |= lo; this.#blockedHigh |= hi; }
      else if (how === 1) { this.#blocked &= ~lo; this.#blockedHigh &= ~hi; }
      else if (how === 2) { this.#blocked = lo; this.#blockedHigh = hi; }
      else return -E.INVAL;
      this.#blocked = (this.#blocked & ~(bit(SIGKILL) | bit(SIGSTOP))) >>> 0;
      if (this.#blocked !== before || (this.#group && this.#blockedHigh !== beforeHigh)) this.#reportSignals();
      else if (this.#blockedHigh !== beforeHigh) this.#reportHigh();
    }
    if (old) { v.setUint32(old, before, true); v.setUint32(old + 4, beforeHigh, true); }
    return 0;
  }

  /**
   * Sends this process SIGALRM if its interval timer has run out. The timer is kept here, not
   * in the kernel, so it is looked at when the program makes a system call and while it
   * sleeps, waits for something to read (read, poll, select) or waits for a signal. It does
   * not cut short a wait for a child or a write that has to wait.
   */
  #tick(): void {
    if (this.#alarmAt === 0 && this.#timers.size === 0) return;
    if (this.#group) {
      // The timers are the process's: looked at and changed under the thread group's lock.
      if (!this.#holding) { this.#changeShared(SECTION.PROCESS, () => this.#tickNow()); return; }
      this.#holdMask |= 1 << SECTION.PROCESS;
    }
    this.#tickNow();
  }

  #tickNow(): void {
    if (this.#alarmAt !== 0) {
      const now = performance.now();
      if (now >= this.#alarmAt) {
        this.#alarmAt = this.#alarmEvery > 0 ? Math.max(this.#alarmAt + this.#alarmEvery, now) : 0;
        this.#raise(SIGALRM, { code: SI.KERNEL, pid: 0 });
      }
    }
    if (this.#timers.size > 0) this.#tickTimers();
  }

  /** The other timers' turn in #tick: those that count processor time are looked at here, at system calls (and the loop checks). */
  #tickTimers(): void {
    const now = performance.now();
    let cpu = -1;
    for (const [id, t] of this.#timers) {
      if (t.at === 0) continue;
      const clock = t.clock === "real" ? now : cpu < 0 ? (cpu = cpuTime() / 1000) : cpu;
      if (clock < t.at) continue;
      // An interval timer that went off more than once since it was last looked at counts the extra times as overruns.
      let missed = 0;
      if (t.every > 0) {
        missed = Math.floor((clock - t.at) / t.every);
        t.at += (missed + 1) * t.every;
      } else t.at = 0;
      if (t.quiet) { t.overrun = missed; continue; }
      if (id < 0) { t.overrun = missed; this.#raise(t.sig, { code: SI.KERNEL, pid: 0 }); continue; }
      // A real-time signal, or one for a thread, still waiting from before: this expiry is an overrun, not another signal.
      if (t.queued !== undefined) { t.overrun += missed + 1; continue; }
      t.overrun = missed;
      const origin: Origin = { code: SI.TIMER, pid: 0, value: t.value, timer: id };
      if (t.tid !== undefined && this.#group) {
        // For one thread (SIGEV_THREAD_ID): where it came from is noted with the process's, and the signal is that thread's.
        t.queued = ++this.#timerSends;
        this.#origin.set(t.sig, origin);
        if (this.#threadKill(t.tid, t.sig, true) !== 0) t.queued = undefined;
      } else if (t.sig > 32) {
        // A real-time signal: queued by the kernel as sigqueue's are, and known for the timer's when it is taken (#timerOrigin).
        t.queued = ++this.#timerSends;
        if (!this.#o.process.queueSignal(this.#o.pid, t.sig, t.value).ok) t.queued = undefined;
      } else this.#raise(t.sig, origin);
    }
  }

  /**
   * A real-time signal taken from the kernel's queue: a timer's, if this process sent it to itself with the value of one of
   * its timers whose signal it is and that is waiting for it (the first sent first), and then that timer may send again.
   * (A sigqueue to itself of the same signal and value while the timer's waits would be taken for the timer's.)
   */
  #timerOrigin(q: { signal: number; pid: number; value: number; queued: boolean }): Origin {
    const sent: Origin = { code: q.pid === 0 ? SI.KERNEL : q.queued ? SI.QUEUE : SI.USER, pid: q.pid, ...(q.queued ? { value: q.value } : {}) };
    if (!q.queued || q.pid !== this.#o.pid || this.#timers.size === 0) return sent;
    let found: Origin = sent;
    this.#perProcess(() => {
      let best: [number, Timer] | null = null;
      for (const [id, t] of this.#timers) if (id >= 0 && t.queued !== undefined && t.sig === q.signal && t.value === q.value && (!best || t.queued < best[1].queued!)) best = [id, t];
      if (best) { const t = best[1]; t.queued = undefined; t.told = t.overrun; found = { code: SI.TIMER, pid: 0, value: q.value, timer: best[0], overrun: t.overrun }; }
    });
    return found;
  }

  /** A signal for one thread taken, where it came from as noted: a timer's lets that timer send again. */
  #takenOrigin(sig: number): Origin | undefined {
    const origin = this.#origin.get(sig);
    if (origin?.code === SI.TIMER && origin.timer !== undefined) {
      let overrun = 0;
      this.#perProcess(() => { const t = this.#timers.get(origin.timer!); if (t) { if (t.queued !== undefined) t.told = t.overrun; t.queued = undefined; overrun = t.overrun; } this.#origin.delete(sig); });
      return { ...origin, overrun };
    } else this.#origin.delete(sig);
    return origin;
  }

  /** Changes what is kept per process: with threads, under the thread group's lock (as #tick does). */
  #perProcess(change: () => void): void {
    if (!this.#group) { change(); return; }
    if (!this.#holding) { this.#changeShared(SECTION.PROCESS, change); return; }
    this.#holdMask |= 1 << SECTION.PROCESS;
    change();
  }

  /** When the next timer that counts real time goes off (performance.now() terms), Infinity if none is set: a wait must end then. */
  #nextWake(): number {
    let next = this.#alarmAt === 0 ? Infinity : this.#alarmAt;
    if (this.#timers.size > 0) for (const t of this.#timers.values()) if (t.clock === "real" && t.at !== 0 && t.at < next) next = t.at;
    return next;
  }

  /** How long until a timer goes off, and its interval, in milliseconds of its own clock (0 when it is not set). */
  #timerLeft(t: Timer): [left: number, every: number] {
    if (t.at === 0) return [0, t.every];
    const clock = t.clock === "real" ? performance.now() : cpuTime() / 1000;
    // (A timer that is due but has not been noticed yet still reads as running.)
    return [Math.max(t.at - clock, 0.001), t.every];
  }

  /** getitimer and setitimer. An itimerval here is four 32-bit words. ITIMER_VIRTUAL and ITIMER_PROF both count this process's processor time. */
  #itimer(which: number, next: number, old: number): number {
    if (which === 1 || which === 2) return this.#cpuItimer(which, next, old);
    if (which !== 0) return -E.INVAL;
    const v = this.#view();
    const now = performance.now();
    if (old) {
      // A timer that is due but has not been noticed yet still reads as running.
      const left = this.#alarmAt === 0 ? 0 : Math.max(Math.round((this.#alarmAt - now) * 1000), 1);
      const every = Math.round(this.#alarmEvery * 1000);
      for (const [i, micros] of [every, left].entries()) {
        v.setInt32(old + i * 8, Math.floor(micros / 1e6), true);
        v.setInt32(old + i * 8 + 4, micros % 1e6, true);
      }
    }
    if (next) {
      const ms = (at: number) => v.getInt32(at, true) * 1000 + v.getInt32(at + 4, true) / 1000;
      const value = ms(next + 8);
      if (value < 0 || ms(next) < 0) return -E.INVAL;
      this.#alarmEvery = ms(next);
      this.#alarmAt = value > 0 ? now + value : 0;
    }
    return 0;
  }

  #cpuItimer(which: number, next: number, old: number): number {
    const v = this.#view();
    const id = -which;
    const t = this.#timers.get(id);
    if (old) {
      const [left, every] = t ? this.#timerLeft(t) : [0, 0];
      for (const [i, ms] of [every, left].entries()) {
        const micros = Math.round(ms * 1000);
        v.setInt32(old + i * 8, Math.floor(micros / 1e6), true);
        v.setInt32(old + i * 8 + 4, micros % 1e6, true);
      }
    }
    if (next) {
      const ms = (at: number) => v.getInt32(at, true) * 1000 + v.getInt32(at + 4, true) / 1000;
      const value = ms(next + 8), every = ms(next);
      if (value < 0 || every < 0) return -E.INVAL;
      if (value === 0) this.#timers.delete(id);
      else this.#timers.set(id, { clock: "cpu", clockId: 2, at: cpuTime() / 1000 + value, every, sig: which === 1 ? SIGVTALRM : SIGPROF, value: 0, overrun: 0, quiet: false });
    }
    return 0;
  }

  /** timer_create: a ksigevent is the value, the signal, how to notify and a thread id, four bytes each. */
  #timerCreate(clock: number, event: number, idPtr: number): number {
    const SIGEV_SIGNAL = 0, SIGEV_NONE = 1, SIGEV_THREAD_ID = 4;
    let kind: Timer["clock"];
    if ([0, 1, 4, 5, 6, 7, 8, 9, 11].includes(clock)) kind = "real";
    else if (clock === 2 || clock === 3) kind = "cpu";
    else return -E.INVAL;
    const v = this.#view();
    let id = 0;
    while (this.#timers.has(id)) id++;
    let sig = SIGALRM, value = id, notify = SIGEV_SIGNAL;
    if (event) {
      value = v.getInt32(event, true);
      sig = v.getInt32(event + 4, true);
      notify = v.getInt32(event + 8, true);
    }
    if (notify !== SIGEV_SIGNAL && notify !== SIGEV_NONE && notify !== SIGEV_THREAD_ID) return -E.INVAL;
    // Signals 1 to 64; 32 (SIGTIMER) only for one thread, as musl's SIGEV_THREAD asks for its helper thread.
    if (notify !== SIGEV_NONE && (sig < 1 || sig > 64 || (sig === 32 && notify !== SIGEV_THREAD_ID))) return -E.INVAL;
    // SIGEV_THREAD_ID: a thread of this process (EINVAL for any other, as on Linux).
    const tid = notify === SIGEV_THREAD_ID ? v.getInt32(event + 12, true) : 0;
    if (notify === SIGEV_THREAD_ID && tid !== this.#tid && (!this.#group || this.#group.find(tid) < 0)) return -E.INVAL;
    if (id >= 256) return -E.AGAIN;
    this.#timers.set(id, { clock: kind, clockId: clock, at: 0, every: 0, sig, value, overrun: 0, quiet: notify === SIGEV_NONE, ...(tid ? { tid } : {}) });
    v.setInt32(idPtr, id, true);
    return 0;
  }

  /**
   * timer_settime and timer_gettime (with 64-bit times): an itimerspec is the interval then
   * the value, each a 64-bit second count and a 64-bit nanosecond count. With TIMER_ABSTIME
   * the value is a reading of the timer's clock.
   */
  #timerSet(id: number, flags: number, next: number, old: number): number {
    const t = this.#timers.get(id);
    if (!t || id < 0) return -E.INVAL;
    const v = this.#view();
    if (old) {
      const [left, every] = this.#timerLeft(t);
      for (const [i, ms] of [every, left].entries()) {
        const ns = BigInt(Math.round(ms * 1e6));
        v.setBigInt64(old + i * 16, ns / 1_000_000_000n, true);
        v.setBigInt64(old + i * 16 + 8, ns % 1_000_000_000n, true);
      }
    }
    if (next) {
      const read = (at: number): number | null => {
        const sec = v.getBigInt64(at, true), nsec = v.getBigInt64(at + 8, true);
        return sec < 0n || nsec < 0n || nsec >= 1_000_000_000n ? null : Number(sec) * 1000 + Number(nsec) / 1e6;
      };
      const every = read(next), value = read(next + 16);
      if (every === null || value === null) return -E.INVAL;
      const now = t.clock === "real" ? performance.now() : cpuTime() / 1000;
      t.every = every;
      t.overrun = 0;
      t.told = undefined;
      // TIMER_ABSTIME: a moment on the timer's own clock, which may already have passed.
      const reading = t.clock === "cpu" ? now : [0, 5, 8, 11].includes(t.clockId) ? Date.now() : this.#uptime() + (t.clockId >= 7 ? this.#asleep : 0);
      t.at = value === 0 ? 0 : flags & 1 ? now + Math.max(value - reading, 0.001) : now + value;
    }
    return 0;
  }

  /**
   * Milliseconds since the system started: what the monotonic clocks read, the same in every
   * process (performance.now() alone counts from when this process's worker began).
   */
  #uptime(): number {
    return performance.timeOrigin + performance.now() - this.#o.boot;
  }

  /**
   * A processor-time clock id of clock_getcpuclockid or pthread_getcpuclockid (negative, as musl and Linux make them:
   * the pid or tid, less one, negated, times 8, plus 2 for a process or 6 for a thread; pid 0 is the caller): its reading
   * in nanoseconds, or EINVAL for a process or thread that is not there, or a thread of another process (as on Linux).
   * Only these ids take the kernel's lists; the common clocks never come here.
   */
  #cpuClock(id: number): bigint | number {
    const which = id & 3, thread = (id & 4) !== 0, who = -(id >> 3) - 1;
    if (which === 3) return -E.INVAL;
    if (thread) {
      if (who === 0 || who === this.#tid) return BigInt(cpuTime()) * 1000n;
      // (Another thread of this process: the time its own worker counted, as /proc/<pid>/task shows.)
      const t = this.#group ? this.#o.process.listThreads(this.#o.pid).find((x) => x.tid === who) : undefined;
      return t ? t.userTime * 1000n : -E.INVAL;
    }
    if (who === 0 || who === this.#o.pid) return this.#group ? this.#o.process.times().user * 1000n : BigInt(cpuTime()) * 1000n;
    const p = this.#o.process.list().find((x) => x.pid === who);
    return p ? p.userTime * 1000n : -E.INVAL;
  }

  /** Sleeps until `deadline` (in performance.now() terms) or until a signal handler has run. */
  #sleepUntil(deadline: number): number {
    for (;;) {
      if (this.#group) this.#fresh();
      this.#tick();
      const seen = Atomics.load(this.#o.signals, SIGNAL_WORD);
      if ((seen & ~this.#blocked) !== 0 || (this.#group && this.#ownDue())) {
        const ran = this.#deliver();
        // Noted for syscall(), which decides whether the call is made again.
        if (ran !== "none") {
          if (this.#during !== "interrupt") this.#during = ran;
          return -E.INTR;
        }
      }
      const now = performance.now();
      if (deadline <= now) return 0;
      // Wake for the interval timer too.
      const until = Math.min(deadline, this.#nextWake());
      // (Metered: time asleep is not processor time.)
      this.#waitSignals(seen, Math.min(Math.max(until - now, 0), 60_000));
    }
  }

  /** A timespec pointer as milliseconds; a null pointer means wait for ever (-1). */
  #timeout(ts: number): number {
    if (!ts) return -1;
    return Number(this.#view().getBigInt64(ts, true)) * 1000 + Math.ceil(Number(this.#view().getBigInt64(ts + 8, true)) / 1e6);
  }

  /**
   * What a descriptor is ready for, as poll's bits: POLLIN and POLLOUT as asked for, and
   * POLLHUP and POLLERR whatever was asked, where the object can say. Waits up to `timeoutMs`
   * for it to be ready. Files and directories are always ready, and are not asked.
   */
  #readyNow(fd: number, wantIn: boolean, wantOut: boolean, timeoutMs = 0): number | "intr" {
    const f = this.#fds.get(fd)!.file;
    // An epoll descriptor: readable while it has something to report (never waited on here: see #waitsFor).
    if (f.epoll) return wantIn && this.#epollReady(f.epoll) ? POLL.IN : 0;
    // A signalfd: readable while a signal of its mask is pending (waited for in #awaitReady).
    // (And a timerfd cancelled by a thaw: readable, its read saying ECANCELED.)
    if (f.anon) {
      if (f.anon === "signalfd") return wantIn && this.#signalPending(f.sigmask!) ? POLL.IN : 0;
      if (f.cancelled) return wantIn ? POLL.IN : 0;
    }
    // An AF_UNIX socket neither connected nor listening: writable, and (a stream) hung up, as on Linux.
    if (f.unix?.state === "fresh") return (wantOut ? POLL.OUT : 0) | (f.unix.type !== SOCK_DGRAM ? POLL.HUP : 0);
    if (f.sock) {
      const want = (wantIn ? NetReadiness.readable : 0) | (wantOut ? NetReadiness.writable : 0);
      let r: Result<number, NetError>;
      try { r = f.sock.s.poll(want, timeoutMs); } catch { return POLL.ERR | POLL.HUP; }
      if (!r.ok) return r.error === "intr" ? "intr" : POLL.ERR;
      return netBits(r.value, wantIn, wantOut);
    }
    if (f.dsp) {
      // A sound device is written to, never read: ready for writing when there is room (within what SETFRAGMENT holds it to).
      if (!wantOut) return 0;
      for (const end = timeoutMs < 0 ? Infinity : performance.now() + timeoutMs; ;) {
        const held = this.#dspHeld(f.dsp);
        if (typeof held === "number") return POLL.ERR;
        if (!held || held.room > 0) break;
        if (performance.now() >= end) return 0;
        if (this.#sleepUntil(Math.min(end, performance.now() + 5)) < 0) return "intr";
      }
      const room = this.#sound(() => f.dsp!.s.waitWritable(timeoutMs));
      if (typeof room === "number" || !room.ok) return typeof room !== "number" && room.error === "intr" ? "intr" : POLL.ERR;
      return room.value ? POLL.OUT : 0;
    }
    const kind = this.#kind(f);
    if (kind === "regular" || kind === "directory" || f.virtual) return (wantIn ? POLL.IN : 0) | (wantOut ? POLL.OUT : 0);
    if (!f.noPoll) {
      // Pipes, terminals and socket pairs say what they are ready for in one call.
      let r: Result<FsPollState, FsErrno> | null = null;
      try { r = f.desc.poll((wantIn ? FsReadiness.readable : 0) | (wantOut ? FsReadiness.writable : 0), timeoutMs); } catch (e) {
        // (A local listener or named datagram socket whose module has gone: an error, as for the Net module's other sockets above.)
        if (e instanceof CallError && e.status === "revoked" && f.unix) return POLL.ERR | POLL.HUP;
        if (!(e instanceof CallError && e.status === "no-such-method")) throw e;
        f.noPoll = true;
      }
      if (r) return r.ok ? fsBits(r.value.ready, wantIn, wantOut) : r.error === "intr" ? "intr" : POLL.ERR;
    }
    if (wantOut && kind === "fifo" && (f.flags & 3) === O.WRONLY) {
      // A pipe's write end: ready when there is room (or, POLLERR, when nobody reads).
      const room = this.#room(f, timeoutMs);
      return room === "intr" ? "intr" : room === null || room > 0 ? POLL.OUT : room < 0 ? POLL.ERR : 0;
    }
    if (wantOut) return POLL.OUT | (wantIn && this.#readable(f.desc, 0) === true ? POLL.IN : 0);
    if (!wantIn) return 0;
    const r = this.#readable(f.desc, timeoutMs);
    return r === "intr" ? "intr" : r ? POLL.IN : 0;
  }

  /**
   * The call that asks whether `e`'s descriptor is ready, waiting up to `timeoutMs` (negative:
   * with no limit), made for `core.first` and `core.all` (#awaitReady) instead of being made, and
   * how to read its answer as poll's bits. Null for a file or directory (always ready, and not
   * asked), and for what can never become ready: a sound device asked only for reading, or an
   * object without `poll` asked only for writing (its writes never wait).
   */
  #waitCall(e: { fd: number; in: boolean; out: boolean }, timeoutMs: number): Wait | null {
    const f = this.#fds.get(e.fd)!.file;
    if (f.unix?.state === "fresh" || f.epoll || f.anon === "signalfd") return null;
    const prepare = (on: unknown, js: string, args: unknown[], bits: (value: never) => number): Wait => {
      const stub = on as Stub;
      const p = stub.client.prepare(stub, js, args);
      return {
        call: p.call as KernelCall,
        bits: (status, payload) => {
          // An object without `poll` (a device) is asked the old way from now on.
          if (status === NO_SUCH_METHOD && js === "poll" && !f.sock) { f.noPoll = true; return null; }
          try { return bits(p.answer(status, payload) as never); } catch { return POLL.ERR; }
        },
      };
    };
    const ok = <T>(then: (v: T) => number) => (r: Result<T, unknown>) => (r.ok ? then(r.value) : POLL.ERR);
    if (f.sock) {
      const want = (e.in ? NetReadiness.readable : 0) | (e.out ? NetReadiness.writable : 0);
      return prepare(f.sock.s, "poll", [want, timeoutMs], ok((v: number) => netBits(v, e.in, e.out)));
    }
    // (Held by SETFRAGMENT: asked the old way, which knows the hold.)
    if (f.dsp) return e.out && !f.dsp.frag ? prepare(f.dsp.s, "waitWritable", [timeoutMs], ok((v: boolean) => (v ? POLL.OUT : 0))) : null;
    const kind = this.#kind(f);
    if (kind === "regular" || kind === "directory" || f.virtual) return null;
    if (!f.noPoll) {
      const want = (e.in ? FsReadiness.readable : 0) | (e.out ? FsReadiness.writable : 0);
      return prepare(f.desc, "poll", [want, timeoutMs], ok((v: FsPollState) => fsBits(v.ready, e.in, e.out)));
    }
    if (e.out) return null;
    return e.in ? prepare(f.desc, "waitReadable", [timeoutMs], (r: Result<boolean, FsErrno>) => (!r.ok || r.value ? POLL.IN : 0)) : null;
  }

  /** The waits that stand for a descriptor in #awaitReady's wait on several: its own, or an epoll's entries'. */
  #waitsFor(e: { fd: number; in: boolean; out: boolean }): Wait[] {
    const ep = this.#fds.get(e.fd)!.file.epoll;
    if (ep) return e.in ? this.#epollWaits(ep) : [];
    const w = this.#waitCall(e, -1);
    return w ? [w] : [];
  }

  #readable(desc: FsDescriptor, timeoutMs: number): boolean | "intr" {
    const r = desc.waitReadable(timeoutMs);
    return r.ok ? r.value : r.error === "intr" ? "intr" : true;
  }

  /**
   * How much a write to a pipe would take without waiting, waiting up to `timeoutMs` for room:
   * -EPIPE if nobody reads, null if the object cannot say (its writes do not wait).
   */
  #room(f: OpenFile, timeoutMs: number): number | null | "intr" {
    let r: Result<number, FsErrno>;
    try { r = f.desc.waitWritable(timeoutMs); } catch (e) {
      if (e instanceof CallError && e.status === "no-such-method") return null;
      throw e;
    }
    return r.ok ? r.value : r.error === "intr" ? "intr" : r.error === "pipe" ? -E.PIPE : null;
  }

  /**
   * Which of the descriptors are ready (as poll's bits, by descriptor), waiting up to
   * `timeoutMs` for the first. Returns -EINTR if a signal handler ran while waiting.
   *
   * Level-triggered, as poll is. All of them are asked at once without waiting (`core.all`:
   * one call to the kernel however many there are); if none is ready, the process waits once
   * in the kernel for all of them together (`core.first`: it makes a waiting call on each
   * object, answers with the first to answer and abandons the rest), and then all
   * are asked again, so that everything ready by then is reported. One descriptor is asked
   * and waited on directly. The interval timer and timer_create's timers cut the wait short
   * so that they can go off; a signal that interrupts the wait is delivered here, while
   * ppoll's or pselect's mask is in force.
   */
  #awaitReady(list: { fd: number; in: boolean; out: boolean }[], timeoutMs: number): Map<number, number> | number {
    const check = () => {
      const ready = new Map<number, number>();
      const add = (fd: number, bits: number | "intr" | null) => { if (bits !== "intr" && bits) ready.set(fd, (ready.get(fd) ?? 0) | bits); };
      if (list.length === 1) { add(list[0]!.fd, this.#readyNow(list[0]!.fd, list[0]!.in, list[0]!.out)); return ready; }
      const asked: { e: (typeof list)[number]; w: Wait }[] = [];
      for (const e of list) {
        const w = this.#waitCall(e, 0);
        if (w) asked.push({ e, w });
        else add(e.fd, this.#readyNow(e.fd, e.in, e.out));
      }
      const answers = asked.length > 1 ? this.#o.core.all(asked.map((a) => a.w.call)) : [];
      asked.forEach(({ e, w }, i) => {
        const a = answers[i];
        const bits = a ? w.bits(a.status, a.payload) : null;
        add(e.fd, bits ?? this.#readyNow(e.fd, e.in, e.out));
      });
      return ready;
    };
    const ready = check();
    if (ready.size > 0 || timeoutMs === 0) return ready;
    const deadline = timeoutMs < 0 ? Infinity : performance.now() + timeoutMs;
    // A signalfd among them: the signals of its mask that the program blocks are told to the kernel as caught while
    // this waits, so that one coming ends the wait as a handled signal would (it stays pending: the personality
    // still blocks it, and the signalfd reads it). With threads, or for real-time signals, the wait is looked at
    // again every 50 ms instead.
    const sfd = this.#signalfds(list);
    // (A sound device held by SETFRAGMENT has no call that waits for room within the hold: looked at every 5 ms.)
    const held = list.length > 1 && list.some((e) => e.out && this.#fds.get(e.fd)!.file.dsp?.frag) ? 5 : null;
    if (!sfd) return this.#awaitLoop(list, deadline, check, held);
    this.#watching = this.#group ? 0 : sfd[0] & this.#blocked;
    if (this.#watching) this.#reportSignals();
    try {
      return this.#awaitLoop(list, deadline, check, held ?? (this.#group || sfd[1] ? 50 : 60_000));
    } finally {
      if (this.#watching) { this.#watching = 0; this.#reportSignals(); }
    }
  }

  /** The signals of the signalfds among `list` (1 to 32, 33 to 64), or null if there is none. */
  #signalfds(list: { fd: number }[]): [number, number] | null {
    let m: [number, number] | null = null;
    for (const e of list) {
      const f = this.#fds.get(e.fd)?.file;
      if (f?.anon === "signalfd") m = [((m?.[0] ?? 0) | f.sigmask![0]) >>> 0, ((m?.[1] ?? 0) | f.sigmask![1]) >>> 0];
    }
    return m;
  }

  /** #awaitReady's waiting, after a first look found nothing ready. `slice`: a signalfd is waited for (the longest wait before looking again), or null. */
  #awaitLoop(list: { fd: number; in: boolean; out: boolean }[], deadline: number, check: () => Map<number, number>, slice: number | null): Map<number, number> | number {
    for (;;) {
      const until = Math.min(deadline, this.#nextWake());
      // (A wait is an s32 of milliseconds: a farther deadline waits the most it can, and the loop goes round again.)
      let ms = until === Infinity ? -1 : Math.min(MOST_MS, Math.max(0, Math.ceil(until - performance.now())));
      if (slice !== null && (ms < 0 || ms > slice)) ms = slice;
      let interrupted = false;
      if (slice === null && list.length === 1 && !this.#fds.get(list[0]!.fd)!.file.epoll) {
        // The usual case (a shell waiting for a key, a program for its connection): one call
        // that waits on the object itself.
        const e = list[0]!;
        const bits = this.#readyNow(e.fd, e.in, e.out, ms);
        if (bits === "intr") interrupted = true;
        else if (bits) return new Map([[e.fd, bits]]);
      } else {
        const waits = list.flatMap((e) => this.#waitsFor(e));
        if (waits.length === 0 && slice !== null) {
          // Only signalfds (and what can never become ready): a wait for a signal.
          const seen = Atomics.load(this.#o.signals, SIGNAL_WORD);
          const now = check();
          if (now.size > 0) return now;
          this.#waitSignals(seen, ms);
          const after = check();
          if (after.size > 0) return after;
          if (this.#sleepUntil(performance.now()) < 0) return -E.INTR; // a handler or a timer's moment
          if (performance.now() >= deadline) return check();
          continue;
        }
        if (waits.length === 0) {
          // Nothing that can become ready: a sleep.
          if (this.#sleepUntil(until) < 0) return -E.INTR;
          if (performance.now() >= deadline) return check();
          continue;
        }
        const r = this.#o.core.first(waits.map((w) => w.call), ms);
        if (!r.ok) interrupted = true;
        else if (r.value) {
          // One has answered: now everything ready is reported. (An answer that says not
          // ready after all, or that its object has no `poll`, means waiting again.)
          waits[r.value.index]!.bits(r.value.status, r.value.payload);
          const now = check();
          if (now.size > 0) return now;
          continue;
        }
      }
      if (interrupted) {
        // A signal: its handler runs now. If none ran (the process was stopped and
        // continued, or the signal is ignored) the wait goes on, to the same deadline.
        const ran = this.#deliver();
        if (ran !== "none") {
          if (this.#during !== "interrupt") this.#during = ran;
          return -E.INTR;
        }
      } else if (this.#sleepUntil(performance.now()) < 0) return -E.INTR; // a timer's moment: it goes off
      if (slice !== null) { const now = check(); if (now.size > 0) return now; }
      if (performance.now() >= deadline) return check();
    }
  }

  /** ppoll (poll is ppoll with no mask): kept out of #call, as its closures would cost every call there. */
  #ppoll(a: number, b: number, c: number, d: number): number {
    const v = () => this.#view();
    const entries = Array.from({ length: b }, (_, i) => ({ at: a + i * 8, fd: v().getInt32(a + i * 8, true), want: v().getInt16(a + i * 8 + 4, true) }));
    const open = entries.filter((e) => e.fd >= 0 && this.#fds.has(e.fd));
    // (POLLRDNORM and POLLWRNORM are the same as POLLIN and POLLOUT here.)
    const list = open.map((e) => ({ fd: e.fd, in: (e.want & (POLL.IN | 0x40)) !== 0, out: (e.want & (POLL.OUT | 0x100)) !== 0 }));
    const bad = entries.some((e) => e.fd >= 0 && !this.#fds.has(e.fd));
    const ready = this.#masked(d, () => this.#awaitReady(list, bad ? 0 : this.#timeout(c)));
    if (typeof ready === "number") return ready;
    let count = 0;
    for (const e of entries) {
      const bits = ready.get(e.fd) ?? 0;
      const got = e.fd < 0 ? 0 : !this.#fds.has(e.fd) ? POLL.NVAL
        : (bits & (POLL.ERR | POLL.HUP)) | (bits & POLL.IN ? e.want & (POLL.IN | 0x40) : 0) | (bits & POLL.OUT ? e.want & (POLL.OUT | 0x100) : 0);
      v().setInt16(e.at + 6, got, true);
      if (got) count++;
    }
    return count;
  }

  /** pselect6 (select is pselect6 with no mask). */
  #pselect(a: number, b: number, c: number, d: number, e: number, f: number): number {
    const v = () => this.#view();
    const bytes = Math.ceil(a / 8);
    const isSet = (set: number, fd: number) => set !== 0 && (this.#bytes(set, bytes)[fd >> 3]! & (1 << (fd & 7))) !== 0;
    const all = Array.from({ length: a }, (_, fd) => fd);
    const list = all.filter((fd) => (isSet(b, fd) || isSet(c, fd)) && this.#fds.has(fd)).map((fd) => ({ fd, in: isSet(b, fd), out: isSet(c, fd) }));
    // The sixth argument points at { the signal mask, its size }.
    const ready = this.#masked(f ? v().getUint32(f, true) : 0, () => this.#awaitReady(list, this.#timeout(e)));
    if (typeof ready === "number") return ready;
    for (const set of [b, c, d]) if (set) this.#bytes(set, bytes).fill(0);
    let count = 0;
    for (const x of list) {
      const bits = ready.get(x.fd) ?? 0;
      if (x.in && bits & (POLL.IN | POLL.HUP | POLL.ERR)) { this.#bytes(b, bytes)[x.fd >> 3]! |= 1 << (x.fd & 7); count++; }
      if (x.out && bits & (POLL.OUT | POLL.ERR)) { this.#bytes(c, bytes)[x.fd >> 3]! |= 1 << (x.fd & 7); count++; }
    }
    return count;
  }

  /** Runs `wait` with the signal mask at `mask` in force (ppoll, pselect), if it is not null. */
  #masked<T>(mask: number, wait: () => T): T {
    if (!mask) return wait();
    const saved = this.#blocked;
    this.#blocked = (this.#view().getUint32(mask, true) & ~(bit(SIGKILL) | bit(SIGSTOP))) >>> 0;
    this.#reportSignals();
    try {
      return wait();
    } finally {
      this.#blocked = saved;
      this.#reportSignals();
    }
  }

  /**
   * FICLONE: the destination's contents made the source's, whole, by the filing system itself where it can (FileSwitch's
   * copy-at, within one mount: Dropbox copies a file there). As Linux answers: EOPNOTSUPP from a filing system that
   * never does (learnt once for its device, then answered with no call), EXDEV across two, EINVAL for these files
   * (one of 1 MiB or less is never asked for: the program copies it as quickly). The program then copies the bytes.
   * What the program's own fstat said of each is used, so cp's copy of a small file costs no call.
   */
  #clone(outFd: number, inFd: number): number {
    const dst = this.#fds.get(outFd), src = this.#fds.get(inFd);
    if (!dst || !src || (src.file.flags & 3) === O.WRONLY || (dst.file.flags & 3) === 0) return -E.BADF;
    const files = [src.file, dst.file];
    if (files.some((f) => f.sock || f.dsp || f.virtual || f.listing || f.path === null || (f.kind !== null && f.kind !== "regular"))) return -E.INVAL;
    const seen = (f: OpenFile) => {
      if (!f.seen) {
        const st = f.desc.stat();
        if (!st.ok) return null;
        f.seen = { dev: st.value.dev, ino: st.value.ino, size: st.value.size };
        f.kind ??= st.value.kind;
      }
      return f.seen;
    };
    const a = seen(src.file), b = seen(dst.file);
    if (!a || !b || src.file.kind !== "regular" || dst.file.kind !== "regular") return -E.INVAL;
    if (a.dev !== b.dev) return -E.XDEV;
    if (this.#noClone.has(b.dev)) return -E.OPNOTSUPP;
    if (a.size <= BigInt(CLONE_LEAST)) return -E.INVAL;
    // (The copy is made by name: each name must still be its descriptor's file.)
    for (const [f, at] of [[src.file, a], [dst.file, b]] as const) {
      const there = this.#o.root.statAt(f.path!.slice(1) || ".");
      if (!there.ok || there.value.ino !== at.ino || there.value.dev !== at.dev) return -E.INVAL;
    }
    const r = optionalCall(() => this.#o.root.copyAt(src.file.path!.slice(1), dst.file.path!.slice(1)), () => err("nosys" as FsErrno));
    dst.file.seen = undefined;
    if (r.ok) return 0;
    if (r.error === "nosys") { this.#noClone.add(b.dev); return -E.OPNOTSUPP; }
    return r.error === "xdev" ? -E.XDEV : -E.INVAL;
  }

  #terminal(fd: number, request: number, arg: number): number {
    const entry = this.#fds.get(fd);
    if (!entry) return -E.BADF;
    if (request === FIONBIO) {
      // Non-blocking or not, for any descriptor (Python's socket.setblocking uses this).
      const was = entry.file.flags & O.NONBLOCK;
      entry.file.flags = this.#view().getInt32(arg, true) ? entry.file.flags | O.NONBLOCK : entry.file.flags & ~O.NONBLOCK;
      this.#anonBlocking(entry.file, was);
      return 0;
    }
    if (request === FIOCLEX || request === FIONCLEX) { entry.cloexec = request === FIOCLEX; return 0; }
    if (request === FICLONE) return this.#clone(fd, arg);
    if (entry.file.dsp) return this.#dspIoctl(entry.file, request, arg);
    if ((request & 0xff00) === 0x8900 && (entry.file.sock || entry.file.unix || entry.file.netlink)) return this.#ifIoctl(request, arg);
    if (entry.file.sock) {
      if (request !== FIONREAD) return -E.NOTTY;
      // (A WebSocket cannot say how long its next message is without taking it: none is counted.)
      if (entry.file.sock.ws) { this.#view().setInt32(arg, 0, true); return 0; }
      const n = this.#net(() => entry.file.sock!.s.pending());
      if (n < 0) return n;
      this.#view().setInt32(arg, n, true);
      return 0;
    }
    if (request === FIONREAD && !entry.file.listing && this.#kind(entry.file) === "regular") {
      // What is left to read: the size less the position.
      const st = entry.file.desc.stat(), at = entry.file.desc.seek(0n, "cur");
      if (!st.ok || !at.ok) return fail(!st.ok ? st.error : (at as { error: FsErrno }).error);
      this.#view().setInt32(arg, Math.max(0, Math.min(0x7fffffff, Number(st.value.size - at.value))), true);
      return 0;
    }
    if (request === FIONREAD && !entry.file.listing && !entry.file.noPoll && this.#kind(entry.file) !== "regular") {
      // A pipe, a terminal or a socket pair: what a read would take at once.
      try {
        const r = entry.file.desc.poll(0, 0);
        if (!r.ok) return fail(r.error);
        this.#view().setInt32(arg, r.value.bytes, true);
        return 0;
      } catch (e) {
        if (!(e instanceof CallError && e.status === "no-such-method")) throw e;
        entry.file.noPoll = true;
      }
    }
    const req = request >>> 0;
    if (req === TIOCGPTN || req === TIOCSPTLCK || req === TIOCGPTLCK || req === TIOCSIG || req === TIOCGPTPEER || req === TIOCPKT || req === TIOCGPKT) return this.#ptyIoctl(entry.file, req, arg);
    const got = entry.file.desc.getTerminal();
    if (!got.ok) return fail(got.error);
    const t = got.value;
    const v = this.#view();
    switch (request) {
      // Output is never held back here, so draining it and a break have nothing to wait for.
      case TCSBRK: case TCSBRKP: return 0;
      // Flow control (tcflow): a pseudo-terminal's slave stops and starts its output; elsewhere nothing to do.
      case TCXONC: this.#control(entry.file, request, arg); return 0;
      case TIOCOUTQ: v.setInt32(arg, 0, true); return 0;
      case TCFLSH: {
        // Throws away what has been typed and not yet read (TCIFLUSH, TCIOFLUSH); there is no output queue (TCOFLUSH).
        if (arg < 0 || arg > 2) return -E.INVAL;
        // (A terminal of the kernel's does it itself, telling a pseudo-terminal's master in packet mode.)
        if (this.#control(entry.file, request, arg).ok) return 0;
        if (arg !== 1) {
          for (let i = 0; i < 256 && this.#readable(entry.file.desc, 0) === true; i++) {
            const r = entry.file.desc.read(4096);
            if (!r.ok || r.value.length === 0) break;
          }
        }
        return 0;
      }
      case TIOCGSID: {
        // The session a terminal belongs to: answered for the process's own controlling terminal.
        if (!this.#ctty) return -E.NOTTY;
        const r = this.#o.process.getSession(0);
        if (!r.ok) return -E.NOTTY;
        v.setInt32(arg, r.value, true);
        return 0;
      }
      case TIOCSCTTY: {
        // A session leader with no controlling terminal takes this one (login_tty, after setsid).
        if (this.#ctty) return 0;
        const sid = this.#o.process.getSession(0);
        if (!sid.ok || sid.value !== this.#o.pid) return -E.PERM;
        this.#takeCtty(entry.file);
        return 0;
      }
      case TIOCNOTTY:
        // Gives up the controlling terminal (descriptors open on it stay open).
        if (!this.#ctty) return -E.NOTTY;
        this.#dropCtty();
        return 0;
      case TCGETS:
        this.#bytes(arg, 60).fill(0);
        v.setUint32(arg, t.iflag, true);
        v.setUint32(arg + 4, t.oflag, true);
        v.setUint32(arg + 8, t.cflag, true);
        v.setUint32(arg + 12, t.lflag, true);
        this.#bytes(arg + 17, 32).set(t.cc.subarray(0, 32));
        v.setUint32(arg + 52, 15, true); // B38400
        v.setUint32(arg + 56, 15, true);
        return 0;
      case TIOCGWINSZ:
        v.setUint16(arg, t.rows, true);
        v.setUint16(arg + 2, t.cols, true);
        v.setUint32(arg + 4, 0, true);
        return 0;
      case TIOCSWINSZ: {
        // (A pseudo-terminal's size is its programs' to set; a window's next resize sets it again.)
        const r = entry.file.desc.setTerminal({ ...t, rows: v.getUint16(arg, true), cols: v.getUint16(arg + 2, true) });
        return r.ok ? 0 : fail(r.error);
      }
      case TIOCGPGRP:
        v.setInt32(arg, t.foreground, true);
        return 0;
      case TIOCSPGRP: {
        const r = entry.file.desc.setTerminal({ ...t, foreground: v.getInt32(arg, true) });
        return r.ok ? 0 : fail(r.error);
      }
      default:
        if (request >= TCSETS && request <= TCSETSF) {
          const r = entry.file.desc.setTerminal({
            ...t, iflag: v.getUint32(arg, true), oflag: v.getUint32(arg + 4, true), cflag: v.getUint32(arg + 8, true),
            lflag: v.getUint32(arg + 12, true), cc: this.#bytes(arg + 17, 32).slice(),
          });
          return r.ok ? 0 : fail(r.error);
        }
        return -E.NOTTY;
    }
  }

  /** The controlling terminal becomes `f`, and the terminal is told which session has it (so that a hang-up reaches the session's leader). */
  #takeCtty(f: OpenFile): void {
    this.#ctty = f;
    f.refs++;
    try { f.desc.control(TIOCSCTTY, this.#o.pid); } catch (e) { if (!(e instanceof CallError && e.status === "no-such-method")) throw e; }
  }

  /** Gives up the controlling terminal (TIOCNOTTY, setsid). */
  #dropCtty(): void {
    const was = this.#ctty;
    this.#ctty = null;
    if (was && --was.refs === 0 && !was.borrowed) this.#dropFile(was);
  }

  /** A descriptor's `control`; ENOTTY from one that has none. */
  #control(f: OpenFile, req: number, a: number): Result<number, FsErrno> {
    try { return f.desc.control(req, a); } catch (e) {
      if (e instanceof CallError && e.status === "no-such-method") return err("notty");
      throw e;
    }
  }

  /** The pseudo-terminal ioctls on a master: its number, its lock, packet mode, a signal for the slave's foreground group, and opening the slave. */
  #ptyIoctl(f: OpenFile, request: number, arg: number): number {
    const v = this.#view();
    const control = (req: number, a: number) => this.#control(f, req, a);
    switch (request) {
      case TIOCGPTN: case TIOCGPTLCK: case TIOCGPKT: {
        const r = control(request, 0);
        if (!r.ok) return fail(r.error);
        v.setUint32(arg, r.value, true);
        return 0;
      }
      case TIOCSPTLCK: case TIOCPKT: { const r = control(request, v.getInt32(arg, true)); return r.ok ? 0 : fail(r.error); }
      case TIOCSIG: { const r = control(request, arg); return r.ok ? 0 : fail(r.error); }
      default: {
        // TIOCGPTPEER: the slave, opened with the flags given, without a path being looked up by the program.
        const n = control(TIOCGPTN, 0);
        if (!n.ok) return fail(n.error);
        if (arg & ~(3 | O.NONBLOCK | O.CLOEXEC | O.NOCTTY)) return -E.INVAL;
        const fd = this.#newFd();
        if (fd < 0) return fd;
        const path = `/dev/pts/${n.value}`;
        const r = this.#o.root.openAt(path.slice(1), FsOpenFlags.read | FsOpenFlags.write, 0);
        if (!r.ok) return fail(r.error);
        return this.#install(fd, { cloexec: (arg & O.CLOEXEC) !== 0, file: this.#open(r.value, (arg & 3) | (arg & O.NONBLOCK), "character-device", path) });
      }
    }
  }

  #pipe(ptr: number, flags: number): number {
    if (flags & ~(O.CLOEXEC | O.NONBLOCK | 0o40000)) return -E.INVAL; // (O_DIRECT, a packet pipe, is accepted and ignored)
    const rfd = this.#newFd();
    if (rfd < 0 || this.#lowestFd(rfd + 1) >= this.#fdLimit()) return -E.MFILE;
    const [reader, writer] = this.#o.process.pipe();
    const rfdNow = this.#install(rfd, { cloexec: (flags & O.CLOEXEC) !== 0, file: this.#open(reader, flags & O.NONBLOCK, "fifo", null) });
    const wfd = this.#lowestFd();
    this.#fds.set(wfd, { cloexec: (flags & O.CLOEXEC) !== 0, file: this.#open(writer, O.WRONLY | (flags & O.NONBLOCK), "fifo", null) });
    this.#view().setInt32(ptr, rfdNow, true);
    this.#view().setInt32(ptr + 4, wfd, true);
    return 0;
  }

  /** What a Linux kernel leaves on a new program's stack: argc, argv, envp, auxv, then the strings. */
  #startup(base: number): { size: number; words: number[]; strings: [number, Uint8Array][] } {
    const env = this.#o.env.map(([k, v]) => `${k}=${v}`);
    const AT_PAGESZ = 6, AT_NULL = 0;
    let at = (1 + this.#o.args.length + 1 + env.length + 1 + 4) * 4;
    const words = [this.#o.args.length];
    const strings: [number, Uint8Array][] = [];
    for (const list of [this.#o.args, env]) {
      for (const s of list) {
        const bytes = utf8.encode(`${s}\0`);
        words.push(base + at);
        strings.push([at, bytes]);
        at += bytes.length;
      }
      words.push(0);
    }
    words.push(AT_PAGESZ, PAGE, AT_NULL, 0);
    return { size: at, words, strings };
  }

  // ---- Memory access ------------------------------------------------------------------------

  #view(): DataView { const b = this.#memory.buffer; return b.byteLength > 2 ** 31 ? new HighView(b) : new DataView(b); }
  /** This thread's pixel surfaces, for a program that has them (PosixOptions.surfaces). */
  readonly #surfaces: Surfaces | null;
  /** The regions of the shared buffer this process holds. */
  readonly #regions = new SharedRegions(() => this.#o.sharedBuffer, () => this.#memory.buffer, () => { if (this.#group) this.#fresh(); });
  #bytes(ptr: number, len: number): Uint8Array { return new Uint8Array(this.#memory.buffer, ptr >>> 0, len); }
  /** The code this thread generated and loaded; null for a program that imports none of code_* (PosixOptions.code). */
  readonly #code: LoadedCode | null;
  #cstring(ptr: number): string {
    const mem = new Uint8Array(this.#memory.buffer);
    let end = ptr >>> 0;
    while (mem[end] !== 0) end++;
    return text.decode(mem.slice(ptr >>> 0, end));
  }
  #iovecs(ptr: number, count: number): { ptr: number; len: number }[] {
    const v = this.#view();
    return Array.from({ length: count }, (_, i) => ({ ptr: v.getUint32(ptr + i * 8, true), len: v.getUint32(ptr + i * 8 + 4, true) }));
  }

  // ---- Files --------------------------------------------------------------------------------

  #lowestFd(from = 0): number {
    let fd = from;
    while (this.#fds.has(fd)) fd++;
    return fd;
  }

  /**
   * Puts an open file at descriptor `fd`, a number chosen before the call waited for the kernel.
   * With threads the table is reloaded after every such wait (#outside), and another thread may
   * have taken that number meanwhile: then the lowest free one is used instead (the descriptor
   * limit was checked when `fd` was chosen). Returns the descriptor.
   */
  #install(fd: number, entry: Fd): number {
    if (this.#fds.has(fd)) fd = this.#lowestFd();
    this.#fds.set(fd, entry);
    return fd;
  }

  /**
   * fsync and fdatasync (`all` false), syncfs (`all` true): a filing system that saves behind (CloudFS: fs 0.5.0's
   * `sync`) is waited for. Only a file open for writing is asked, for fsync (what a program wrote through it), and
   * an object that answers it has no `sync` is not asked again: so on every other filing system this costs
   * at most one call per open file, and nothing for one opened only to read.
   */
  #sync(fd: number, all: boolean): number {
    const entry = this.#fds.get(fd);
    if (!entry) return -E.BADF;
    const f = entry.file;
    if (f.noSync || f.sock || f.unix || f.dsp || f.virtual || f.borrowed || (!all && (f.flags & 3) === 0)) return 0;
    if (f.kind !== null && f.kind !== "regular" && f.kind !== "directory") return 0;
    const r = optionalCall(() => f.desc.sync(all), () => { f.noSync = true; return ok(undefined); });
    return r.ok ? 0 : -E.IO;
  }

  #kind(f: OpenFile): FsFileType {
    if (f.kind === null) {
      const s = f.desc.stat();
      f.kind = s.ok ? s.value.kind : "unknown";
    }
    return f.kind;
  }

  #close(fd: number): number {
    const entry = this.#fds.get(fd);
    if (!entry) return -E.BADF;
    this.#fds.delete(fd);
    // (Closing a descriptor on a POSIX queue gives up the process's mq_notify registration on it, as on Linux.)
    if (entry.file.anon === "mqueue") this.#o.ipc?.()?.queueNotify(entry.file.desc, 0, 0);
    this.#unref(entry);
    return 0;
  }

  /**
   * A descriptor's entry has left the table. The kernel is called for the last one on a file, which with threads lets
   * other threads in, so whatever the caller does to the table (dup3 puts the new file at the number) comes first.
   */
  #unref(entry: Fd): void {
    // Closing any descriptor on a file gives up the process's record locks on it (POSIX).
    if (this.#recordFiles > 0) this.#releaseRecords(entry.file);
    if (--entry.file.refs === 0 && !entry.file.borrowed) {
      // What was written to a sound device plays out before it is closed, as on any card.
      if (entry.file.dsp) this.#sound(() => entry.file.dsp!.s.drain());
      this.#dropFile(entry.file);
    }
  }

  /** The last reference to an open file has gone: its handle, and its lock owner's (so its flock locks go once no other process holds it). */
  #dropFile(f: OpenFile): void {
    f.desc.drop();
    f.lock?.drop();
  }

  /**
   * futimens and fchmod: a change made to the open file itself where its filing system can
   * (an empty path), which works when it no longer has a name; otherwise by the path it was opened at.
   */
  #onOpen(fd: number, change: (dir: FsDescriptor, rel: string) => Result<unknown, FsErrno>): number {
    const entry = this.#fds.get(fd);
    if (!entry) return -E.BADF;
    if (!entry.file.sock && !entry.file.dsp && !entry.file.virtual && !entry.file.borrowed) {
      const r = change(entry.file.desc, "");
      if (r.ok) return 0;
      if (r.error !== "noent" && r.error !== "notdir" && r.error !== "inval") return fail(r.error);
    }
    const where = this.#opened(fd);
    if (typeof where === "number") return where;
    const r = change(where.dir, where.rel);
    return r.ok ? 0 : fail(r.error);
  }

  /** An open file as a path from the root, for calls that change the file itself rather than its contents. */
  #opened(fd: number): { dir: FsDescriptor; rel: string } | number {
    const entry = this.#fds.get(fd);
    if (!entry) return -E.BADF;
    // Something with no place in the tree (a pipe, a terminal): there is nothing to change.
    if (entry.file.path === null) return -E.INVAL;
    return { dir: this.#o.root, rel: entry.file.path.slice(1) || "." };
  }

  /**
   * Where a path argument leads. The links in /proc that this process can answer for itself
   * (exe, cwd, root, and the files its descriptors are open on) are followed, unless
   * `follow` is false (lstat, readlink): there are no symbolic links in the file tree, so
   * these few are made up here.
   */
  #at(dirfd: number, path: string, follow = true): Where | number {
    const where = this.#place(dirfd, path);
    if (typeof where === "number" || !follow || !where.abs) return where;
    const link = this.#link(where.abs);
    return link && link !== "fd-dir" && link.follow ? { dir: this.#o.root, rel: link.follow.slice(1) || ".", abs: link.follow, full: link.follow.slice(1) || "." } : where;
  }

  /**
   * The part of a path below this process's own directory in /proc ("/proc/self/fd/3" is ["fd", "3"]); null if it is not there.
   * /dev/fd, /dev/stdin, /dev/stdout and /dev/stderr are Linux's links into it, and are answered the same way.
   */
  #own(abs: string): string[] | null {
    if (abs.startsWith("/dev/")) {
      if (abs === "/dev/fd" || abs.startsWith("/dev/fd/")) return abs.split("/").slice(2);
      const std = ["/dev/stdin", "/dev/stdout", "/dev/stderr"].indexOf(abs);
      return std < 0 ? null : ["fd", String(std)];
    }
    if (!abs.startsWith("/proc/")) return null;
    const [, , who, ...rest] = abs.split("/");
    return who === "self" || who === "thread-self" || who === String(this.#o.pid) ? rest : null;
  }

  /** The time of what /proc makes up here: when the system started (as when a link in /proc/<pid>/fd was made, for Linux). */
  #since(): bigint { return BigInt(Math.floor(this.#o.boot)) * 1_000_000n; }

  /** What an open descriptor is, as /proc/self/fd/N says it: its path, or what kind of thing it is. */
  #fdText(fd: number): string | null {
    const f = this.#fds.get(fd)?.file;
    if (!f) return null;
    const handle = (f.desc as unknown as { handle: number }).handle;
    if (f.sock || f.unix) return `socket:[${handle}]`;
    if (f.events) return "anon_inode:inotify";
    if (f.epoll) return "anon_inode:[eventpoll]";
    if (f.anon) return f.anon === "mqueue" ? "anon_inode:[mqueue]" : `anon_inode:[${f.anon}]`;
    if (f.path !== null) return f.path;
    if (!f.desc.getTerminal().ok) return `pipe:[${handle}]`;
    // A terminal by its name in /dev, from its device number: the console, a Terminal window (ttyN) or a pseudo-terminal.
    const number = optionalCall(() => f.desc.deviceNumber(), () => err("notsup" as FsErrno));
    if (!number.ok) return "/dev/tty";
    const rdev = number.value;
    const major = rdev >> 32n, minor = rdev & 0xffffffffn;
    return major === 4n ? `/dev/tty${minor}` : major === 136n ? `/dev/pts/${minor}` : major === 5n && minor === 1n ? "/dev/console" : "/dev/tty";
  }

  /**
   * The paths in /proc that are symbolic links on Linux and that this process can answer for
   * itself, since the kernel does not know them: `text` is what readlink says, `follow` the
   * path to use instead when there is one, `fd` the descriptor for /proc/self/fd/N. "fd-dir"
   * is /proc/self/fd, a directory of its own descriptors. Null for anything else.
   */
  #link(abs: string): { text: string; follow: string | null; fd?: number } | "fd-dir" | null {
    const rest = this.#own(abs);
    if (!rest) return null;
    const [what, n] = rest;
    // /proc/thread-self is this thread's directory in the process's task/ (FileSwitch, which cannot tell threads apart, would give the process's).
    const thread = abs === "/proc/thread-self" ? `/proc/${this.#o.pid}/task/${this.#tid}` : null;
    if (thread) return { text: thread.slice(6), follow: thread };
    if (rest.length === 0 && abs !== `/proc/${this.#o.pid}`) return { text: String(this.#o.pid), follow: null };
    if (rest.length === 1 && what === "exe") return this.#exe ? { text: this.#exe, follow: this.#exe } : null;
    if (rest.length === 1 && what === "cwd") return { text: this.#cwd, follow: this.#cwd };
    if (rest.length === 1 && what === "root") return { text: "/", follow: "/" };
    if (rest.length === 1 && what === "fd") return "fd-dir";
    if (rest.length === 2 && what === "fd" && /^[0-9]+$/.test(n!)) {
      const text = this.#fdText(Number(n));
      return text === null ? null : { text, follow: this.#fds.get(Number(n))!.file.path, fd: Number(n) };
    }
    return null;
  }

  /**
   * The files of /proc/self that only this process can make up: `environ`, the environment the program started with
   * (as Linux's: what setenv changed later is not in it), and `maps`, its memory. Null for anything else. Read-only,
   * size 0 as /proc's files are; made when opened.
   */
  #ownFile(abs: string): { stat: FsStat; text: () => Uint8Array } | null {
    const rest = this.#own(abs);
    if (!rest || rest.length !== 1 || (rest[0] !== "environ" && rest[0] !== "maps")) return null;
    const environ = rest[0] === "environ";
    const stat: FsStat = { kind: "regular", size: 0n, mtimeNs: this.#since(), mode: environ ? 0o400 : 0o444, ino: BigInt(this.#o.pid) * 256n + (environ ? 250n : 251n), dev: PROC_DEV, nlink: 1 };
    return { stat, text: () => utf8.encode(environ ? this.#o.env.map(([k, v]) => `${k}=${v}\0`).join("") : this.#mapsText()) };
  }

  /**
   * /proc/self/maps, in Linux's form, for a WebAssembly process: one linear memory, readable and writable throughout
   * (there is no protection, and no code in it: the program's code is the module's, outside memory). From 0 the C
   * stack ([stack], first in memory: the program is linked so), the program's static data up to __heap_base (named by
   * the program's path), the rest of the memory the program started with, then what mmap handed out: files by their
   * path and offset (rw-s if shared), libraries' data by their path, the rest anonymous (malloc's memory, threads'
   * stacks), joined where it touches. What munmap gave back is not listed.
   */
  #mapsText(): string {
    const x = this.#exports as unknown as { __heap_base?: WebAssembly.Global };
    const end = this.#memory.buffer.byteLength;
    const heap = Math.min(end, Math.ceil((x.__heap_base ? x.__heap_base.value as number : this.#stackTop) / PAGE) * PAGE);
    const exe = this.#exe ?? this.#o.args[0] ?? "";
    const named: { lo: number; hi: number; perm: string; off: bigint; dev: bigint; ino: bigint; path: string }[] = [];
    for (const m of this.#maps) named.push({ lo: m.at, hi: m.at + m.len, perm: m.snap ? "rw-s" : "rw-p", off: m.offset, dev: m.file.seen?.dev ?? 0n, ino: m.file.seen?.ino ?? 0n, path: m.file.path ?? "" });
    for (const l of this.#linker?.places() ?? []) named.push({ lo: l.base, hi: l.base + l.size, perm: "rw-p", off: 0n, dev: 0n, ino: 0n, path: l.path });
    named.sort((a, b) => a.lo - b.lo);
    const rows: { lo: number; hi: number; perm: string; off: bigint; dev: bigint; ino: bigint; path: string }[] = [];
    const add = (lo: number, hi: number, path = "", perm = "rw-p", off = 0n, dev = 0n, ino = 0n) => {
      if (hi <= lo) return;
      const last = rows[rows.length - 1];
      if (last && path === "" && last.path === "" && last.hi === lo) { last.hi = hi; return; }
      rows.push({ lo, hi, perm, off, dev, ino, path });
    };
    if (this.#stackTop > 0) add(0, Math.min(this.#stackTop, heap), "[stack]");
    add(Math.min(this.#stackTop, heap), heap, exe);
    add(heap, Math.min(this.#base, end));
    // From where mmap begins: what is not free, split around what is named.
    const free = [...this.#free].sort((a, b) => a.at - b.at);
    const anon = (lo: number, hi: number) => {
      for (const f of free) {
        if (f.at + f.len <= lo || f.at >= hi) continue;
        add(lo, Math.max(lo, f.at));
        lo = Math.max(lo, f.at + f.len);
      }
      add(lo, hi);
    };
    let at = Math.max(this.#base, heap);
    for (const n of named) {
      if (n.hi <= at) continue;
      anon(at, Math.max(at, n.lo));
      add(Math.max(at, n.lo), n.hi, n.path, n.perm, n.off, n.dev, n.ino);
      at = n.hi;
    }
    anon(at, end);
    const hex = (n: number | bigint, w = 8) => n.toString(16).padStart(w, "0");
    return rows.map((r) => {
      const head = `${hex(r.lo)}-${hex(r.hi)} ${r.perm} ${hex(r.off)} ${hex(r.dev >> 32n, 2)}:${hex(r.dev & 0xffffffffn, 2)} ${r.ino} `;
      return r.path ? `${head.padEnd(73)}${r.path}\n` : `${head}\n`;
    }).join("");
  }

  /**
   * /proc/self/task/<tid>/comm (or /proc/<pid>/...) opened for writing: how pthread_setname_np names
   * another thread. A file of this process's making, whose writes name the thread through the kernel.
   */
  #threadCommWriter(abs: string, oflags: number, fd: number): number | null {
    const m = /^\/proc\/(?:self|(\d+))\/task\/(\d+)\/comm$/.exec(abs);
    if (!m || (m[1] !== undefined && Number(m[1]) !== this.#o.pid)) return null;
    const tid = Number(m[2]);
    const write = (bytes: Uint8Array): Result<number, FsErrno> => {
      const name = new TextDecoder().decode(bytes.subarray(0, 15)).replace(/\n$/, "").replace(/\uFFFD$/, "");
      try {
        const r = this.#o.process.nameThread(tid, name);
        if (!r.ok) return err("noent");
      } catch { return err("noent"); }
      if (tid === this.#tid) this.#threadName = name;
      return ok(bytes.length);
    };
    const desc = new Proxy({ handle: -1, drop: () => {}, write, getTerminal: () => err("notty"), waitReadable: () => ok(true) } as Record<string, unknown>,
      { get: (t, k) => (k in t ? t[k as string] : () => err("inval")) }) as unknown as FsDescriptor;
    return this.#install(fd, { cloexec: (oflags & O.CLOEXEC) !== 0, file: { ...this.#open(desc, oflags & KEPT_FLAGS, "regular", abs), virtual: true } });
  }

  /** The directory /proc/self/fd, listing the descriptors this process has open at the time it is read. */
  #fdDirectory(): FsDescriptor {
    const stat = (): Result<FsStat, FsErrno> => ok({ kind: "directory", size: 0n, mtimeNs: this.#since(), mode: 0o500, ino: BigInt(this.#o.pid) * 256n + 1n, dev: PROC_DEV, nlink: 1 });
    const base: Record<string, unknown> = {
      readDir: () => ok([...this.#fds.keys()].sort((a, b) => a - b).map((fd) => ({ name: String(fd), kind: "symlink" as const, ino: BigInt(this.#o.pid) * 256n + BigInt(fd) + 2n }))),
      stat,
      statFs: () => ok({ fsType: "proc", label: "proc", dev: PROC_DEV, blockSize: 4096, blocks: 0n, free: 0n, available: 0n, files: 0n, filesFree: 0n, nameMax: 255, readOnly: false }),
      read: () => err("isdir"), write: () => err("isdir"), seek: () => err("isdir"), setSize: () => err("isdir"),
      getTerminal: () => err("notty"), setTerminal: () => err("notty"), waitReadable: () => ok(true),
      drop: () => {},
    };
    // Anything else asked of it (opening or changing something in it) finds nothing there.
    return new Proxy(base, { get: (t, k) => (k in t ? t[k as string] : () => err("noent")) }) as unknown as FsDescriptor;
  }

  /**
   * Where a path argument is: the directory to give it to and the path relative to that; `abs`,
   * the path as written from the root with ".." taken off (what the special cases here are known
   * by); `full`, the path from the root as FileSwitch walks it (null if the directory has no path).
   */
  #place(dirfd: number, path: string): Where | number {
    // An empty path names nothing (AT_EMPTY_PATH is dealt with before this); nor does one too long.
    if (path === "") return -E.NOENT;
    if (path.length >= 4096 || (path.length > 255 && /[^/]{256}/.test(path))) return -E.NAMETOOLONG;
    if (path.startsWith("/") || dirfd === AT_FDCWD) {
      // What is in /proc/thread-self is this thread's in the process's task/ (see #link for the name itself).
      if (path.charCodeAt(1) === 112 && path.startsWith("/proc/thread-self/")) path = `/proc/${this.#o.pid}/task/${this.#tid}${path.slice(17)}`;
      const abs = resolvePath(this.#cwd, path);
      // (Only a path with ".." in it is walked otherwise than as `abs` says.)
      const rel = path.includes("..") ? walkPath(this.#cwd, path) : abs.slice(1) || ".";
      return { dir: this.#o.root, rel, abs, full: rel };
    }
    const entry = this.#fds.get(dirfd);
    if (!entry) return -E.BADF;
    // (A socket or the sound device is no directory: its object has no methods of one.)
    if (entry.file.sock || entry.file.dsp || entry.file.unix) return -E.NOTDIR;
    if (entry.file.path !== null && !entry.file.virtual && path.includes("..") && /(?:^|\/)\.\.(?:\/|$)/.test(path)) {
      // The filing system's handle refuses a ".." that leads out of its directory, so the path is given from the root, after
      // where the directory really is (find, du, rm -r and grep -r climb back so from a tree deeper than a few levels).
      const real = optionalCall(() => entry.file.desc.realPathAt("./"), () => err("nosys" as FsErrno));
      if (real.ok) {
        const full = walkPath(real.value, path);
        return { dir: this.#o.root, rel: full, abs: resolvePath(real.value, path), full };
      }
    }
    const abs = entry.file.path === null ? null : resolvePath(entry.file.path, path);
    return { dir: entry.file.desc, rel: path || ".", abs, full: entry.file.path === null ? null : walkPath(entry.file.path, path) };
  }

  /** open's flags as a filing system takes them, for `path` as it was written; an errno if they cannot be. */
  #openFlags(path: string, oflags: number): number {
    const access = oflags & 3;
    let flags = 0;
    // (O_PATH: a descriptor to name the object by, not to read it, so the read bit is not needed.)
    if (access !== O.WRONLY && !(oflags & O.PATH)) flags |= FsOpenFlags.read;
    if (access !== 0) flags |= FsOpenFlags.write;
    if (oflags & O.CREAT) flags |= FsOpenFlags.create;
    if (oflags & O.EXCL) flags |= FsOpenFlags.exclusive;
    if (oflags & O.TRUNC) flags |= FsOpenFlags.truncate;
    if (oflags & O.APPEND) flags |= FsOpenFlags.append;
    if (oflags & O.DIRECTORY) flags |= FsOpenFlags.directory;
    if (oflags & O.NOFOLLOW) flags |= FsOpenFlags.nofollow;
    if (oflags & O.NONBLOCK) flags |= FsOpenFlags.nonblock; // (for a named pipe's open)
    // "name/" must be a directory: a file there is ENOTDIR, and nothing there cannot be created.
    // (A link there is followed, O_NOFOLLOW or not.)
    if (path.length > 1 && path.endsWith("/")) {
      if (oflags & O.CREAT) return -E.ISDIR;
      flags = (flags | FsOpenFlags.directory) & ~FsOpenFlags.nofollow;
    }
    return flags;
  }

  #openat(dirfd: number, pathPtr: number, oflags: number, mode: number): number {
    const path = this.#cstring(pathPtr);
    let where = this.#at(dirfd, path, false);
    if (typeof where === "number") return where;
    const fd = this.#newFd();
    if (fd < 0) return fd;
    if ((oflags & O.TMPFILE) === O.TMPFILE) return this.#anonymousFile(where, oflags, mode, fd);
    const link = where.abs ? this.#link(where.abs) : null;
    if (link === null && oflags & 3 && where.abs?.startsWith("/proc/")) {
      const named = this.#threadCommWriter(where.abs, oflags, fd);
      if (named !== null) return named;
    }
    const own = link === null && where.abs ? this.#ownFile(where.abs) : null;
    if (own) {
      if (oflags & 3) return -E.ACCES;
      return this.#install(fd, { cloexec: (oflags & O.CLOEXEC) !== 0, file: { ...this.#open(madeFile(own.text(), own.stat), 0, "regular", where.abs), virtual: true } });
    }
    if (link === "fd-dir") {
      if (oflags & 3) return -E.ISDIR;
      return this.#install(fd, { cloexec: (oflags & O.CLOEXEC) !== 0, file: { ...this.#open(this.#fdDirectory(), 0, "directory", where.abs), virtual: true } });
    }
    if (link && link.fd !== undefined) {
      // Opening /proc/self/fd/N gives another descriptor on what N is open on (as Linux does, for a pipe or a terminal).
      const file = this.#fds.get(link.fd)?.file;
      if (!file) return -E.BADF;
      file.refs++;
      return this.#install(fd, { file, cloexec: (oflags & O.CLOEXEC) !== 0 });
    }
    // exe, cwd and root lead on to the files they stand for.
    if (link && link.follow) where = { dir: this.#o.root, rel: link.follow.slice(1) || ".", abs: link.follow, full: link.follow.slice(1) || "." };
    if (where.abs === "/dev/tty") {
      // The process's own terminal, not the system console: ENXIO if it has none.
      if (!this.#ctty) return -E.NXIO;
      return this.#install(fd, { cloexec: (oflags & O.CLOEXEC) !== 0, file: { ...this.#open(this.#ctty.desc, oflags & KEPT_FLAGS, this.#ctty.kind, where.abs), borrowed: true } });
    }
    if (where.abs === "/dev/dsp") return this.#openDsp(oflags);
    if ((oflags & (O.PATH | O.NOFOLLOW)) === (O.PATH | O.NOFOLLOW)) {
      // A symbolic link itself (gnulib's lchmod asks for one): fstat is its lstat, readlinkat(fd, "")
      // reads it, and reads and writes are EBADF. (O_PATH on anything else opens it as for reading.)
      const st = this.#statWhere(where, false);
      if (st.ok && st.value.kind === "symlink") {
        const link: Record<string, unknown> = { handle: -1, drop: () => {}, stat: () => this.#statWhere(where, false), getTerminal: () => err("notty"), waitReadable: () => ok(true) };
        const desc = new Proxy(link, { get: (t, k) => (k in t ? t[k as string] : () => err("badf")) }) as unknown as FsDescriptor;
        return this.#install(fd, { cloexec: (oflags & O.CLOEXEC) !== 0, file: { ...this.#open(desc, O.PATH, "symlink", where.abs), virtual: true } });
      }
    }
    const flags = this.#openFlags(path, oflags);
    if (flags < 0) return flags;
    const r = where.dir.openAt(where.rel, flags, mode & ~this.#umask & 0o7777);
    if (!r.ok) return fail(r.error);
    const file = this.#open(r.value, oflags & KEPT_FLAGS, null, where.abs);
    const opened = this.#install(fd, { cloexec: (oflags & O.CLOEXEC) !== 0, file });
    // A session leader with no controlling terminal takes the first terminal it opens, unless told not to (O_NOCTTY).
    if (!this.#ctty && !(oflags & O.NOCTTY) && where.abs?.startsWith("/dev/") && file.desc.getTerminal().ok) {
      const sid = this.#o.process.getSession(0);
      if (sid.ok && sid.value === this.#o.pid) this.#takeCtty(file);
    }
    return opened;
  }

  /**
   * A file with no name, for O_TMPFILE and memfd_create: made in `where` (a directory) under
   * a name no one else uses, and unlinked at once, so it lasts as long as it is open.
   */
  #anonymousFile(where: Where, oflags: number, mode: number, fd: number): number {
    if ((oflags & 3) === 0) return -E.INVAL;
    const st = where.dir.statAt(where.rel);
    if (!st.ok) return fail(st.error);
    if (st.value.kind !== "directory") return -E.NOTDIR;
    const name = `${where.rel === "." ? "" : `${where.rel}/`}.#anonymous-${this.#o.pid}-${this.#anonymous++}`;
    const r = where.dir.openAt(name, FsOpenFlags.read | FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.exclusive, mode & ~this.#umask & 0o7777 || 0o600);
    if (!r.ok) return fail(r.error);
    where.dir.unlinkAt(name);
    return this.#install(fd, { cloexec: (oflags & O.CLOEXEC) !== 0, file: this.#open(r.value, oflags & KEPT_FLAGS, "regular", null) });
  }

  // ---- inotify ----
  // An inotify descriptor is FileSwitch's watcher: one queue for its watches, wherever they are,
  // shared by every process holding it (dup, fork, SCM_RIGHTS). It is waited on as any other
  // descriptor (its `poll`); reading takes whole records, as many as fit.

  #inotifyInit(flags: number): number {
    if (flags & ~(O.NONBLOCK | O.CLOEXEC)) return -E.INVAL;
    const fd = this.#newFd();
    if (fd < 0) return fd;
    const watcher = this.#o.watcher?.();
    if (!watcher) return -E.NOSYS;
    return this.#install(fd, { cloexec: (flags & O.CLOEXEC) !== 0, file: { ...this.#open(watcher, flags & O.NONBLOCK, "unknown", null), events: true } });
  }

  #inotifyAdd(fd: number, pathPtr: number, mask: number): number {
    const f = this.#fds.get(fd)?.file;
    if (!f) return -E.BADF;
    if (!f.events) return -E.INVAL;
    const IN = { ONLYDIR: 0x01000000, DONT_FOLLOW: 0x02000000, MASK_ADD: 0x20000000, ONESHOT: 0x80000000 };
    const where = this.#place(AT_FDCWD, this.#cstring(pathPtr));
    if (typeof where === "number") return where;
    const options = (mask & IN.ONLYDIR ? FsWatchOptions.onlyDir : 0) | (mask & IN.DONT_FOLLOW ? FsWatchOptions.noFollow : 0)
      | (mask & IN.MASK_ADD ? FsWatchOptions.add : 0) | (mask & IN.ONESHOT ? FsWatchOptions.oneshot : 0);
    const r = f.desc.addWatch(where.full ?? where.rel, mask & 0xfff, options);
    return r.ok ? r.value : fail(r.error);
  }

  /** Reads changes as struct inotify_event records: as many whole ones as fit; EINVAL if not even the first does. */
  #readEvents(fd: number, f: OpenFile, ptr: number, len: number): number {
    const wait = (f.flags & O.NONBLOCK) === 0;
    if (wait && this.#nextWake() !== Infinity) {
      // A timer of this process is running: wait where it can cut the wait short.
      const ready = this.#awaitReady([{ fd, in: true, out: false }], -1);
      if (typeof ready === "number") return ready;
    }
    const r = f.desc.takeChanges(len, wait);
    if (!r.ok) return fail(r.error);
    const v = this.#view();
    let at = ptr;
    for (const c of r.value) {
      const name = c.name ? utf8.encode(c.name) : null;
      const size = name ? (name.length + 16) & ~15 : 0;
      v.setInt32(at, c.watch, true);
      v.setUint32(at + 4, (c.kinds | (c.isDir ? 0x40000000 : 0)) >>> 0, true);
      v.setUint32(at + 8, c.cookie, true);
      v.setUint32(at + 12, size, true);
      if (name) { const out = this.#bytes(at + 16, size); out.fill(0); out.set(name); }
      at += 16 + size;
    }
    return at - ptr;
  }

  // ---- eventfd, timerfd, signalfd ----
  // An eventfd and a timerfd are the Sync module's descriptors (ossys:sync/events, packages/modules/src/sync-events.ts):
  // reads, writes and polls go to them as to a pipe, so poll, select, epoll, dup, fork, exec and SCM_RIGHTS treat them
  // as any descriptor, and a forked child shares the parent's object, as on Linux. A signalfd is the personality's:
  // its mask, on an open file with no handle (as an epoll descriptor), whose read takes a pending signal of the mask as
  // sigtimedwait does and whose readiness is whether one is pending. Each is looked up only by a program that makes one.

  #anonFile(desc: FsDescriptor, flags: number, anon: NonNullable<OpenFile["anon"]>, kind: FsFileType): OpenFile {
    // (O_NONBLOCK is the object's too, so that a read or write that would wait says EAGAIN there, never waiting
    // after a look that said it would not: sync 0.5.)
    if (flags & O.NONBLOCK && (anon === "eventfd" || anon === "timerfd")) this.#o.events?.()?.setNonblocking(desc, true);
    return { ...this.#open(desc, O.RDWR | (flags & O.NONBLOCK), kind, null), anon };
  }

  #eventfd(count: number, flags: number): number {
    const EFD_SEMAPHORE = 1;
    if (flags & ~(EFD_SEMAPHORE | O.NONBLOCK | O.CLOEXEC)) return -E.INVAL;
    const events = this.#o.events?.();
    if (!events) return -E.NOSYS;
    const fd = this.#newFd();
    if (fd < 0) return fd;
    const desc = events.counter(BigInt(count >>> 0), (flags & EFD_SEMAPHORE) !== 0);
    // (As a pipe: a read with nothing there waits, or with O_NONBLOCK says EAGAIN; a write waits for room.)
    return this.#install(fd, { cloexec: (flags & O.CLOEXEC) !== 0, file: this.#anonFile(desc, flags, "eventfd", "fifo") });
  }

  #timerfdCreate(clock: number, flags: number): number {
    // CLOCK_REALTIME, CLOCK_MONOTONIC, CLOCK_BOOTTIME and their _ALARM forms (the machine never sleeps here).
    if (![0, 1, 7, 8, 9].includes(clock)) return -E.INVAL;
    if (flags & ~(O.NONBLOCK | O.CLOEXEC)) return -E.INVAL;
    const events = this.#o.events?.();
    if (!events) return -E.NOSYS;
    const fd = this.#newFd();
    if (fd < 0) return fd;
    // (Its clock is the Sync module's too, for a suspended session: a timer on the time of day keeps its deadline.)
    const file = this.#anonFile(events.timerOn(clock === 0 || clock === 8 ? "realtime" : clock === 1 ? "monotonic" : "boottime"), flags, "timerfd", "fifo");
    file.clock = clock;
    return this.#install(fd, { cloexec: (flags & O.CLOEXEC) !== 0, file });
  }

  /** What a clock reads now, in nanoseconds: the time of day for CLOCK_REALTIME (and its alarm form), else time since the system started (with the time spent frozen, for CLOCK_BOOTTIME and its alarm form). */
  #clockNs(clock: number): bigint {
    return clock === 0 || clock === 8 ? BigInt(Date.now()) * 1_000_000n : BigInt(Math.round((this.#uptime() + (clock >= 7 ? this.#asleep : 0)) * 1e6));
  }

  /** Writes a timer setting as struct itimerspec (it_interval, then it_value; 64-bit seconds). */
  #putItimerspec(at: number, s: { valueNs: bigint; intervalNs: bigint }): void {
    const v = this.#view();
    v.setBigInt64(at, s.intervalNs / 1_000_000_000n, true);
    v.setBigInt64(at + 8, s.intervalNs % 1_000_000_000n, true);
    v.setBigInt64(at + 16, s.valueNs / 1_000_000_000n, true);
    v.setBigInt64(at + 24, s.valueNs % 1_000_000_000n, true);
  }

  #timerfdSet(fd: number, flags: number, setting: number, old: number): number {
    const TFD_TIMER_ABSTIME = 1, TFD_TIMER_CANCEL_ON_SET = 2;
    const f = this.#fds.get(fd)?.file;
    if (!f) return -E.BADF;
    if (f.anon !== "timerfd" || flags & ~(TFD_TIMER_ABSTIME | TFD_TIMER_CANCEL_ON_SET)) return -E.INVAL;
    const v = this.#view();
    const [is, ins, vs, vns] = [0, 8, 16, 24].map((o) => v.getBigInt64(setting + o, true)) as [bigint, bigint, bigint, bigint];
    if (is < 0n || vs < 0n || ins < 0n || vns < 0n || ins >= 1_000_000_000n || vns >= 1_000_000_000n) return -E.INVAL;
    let valueNs = vs * 1_000_000_000n + vns;
    // An absolute time is made the time left on the timer's clock; one already past expires at once.
    // (TFD_TIMER_CANCEL_ON_SET: the time of day is never set here, but it jumps when a suspended session comes back,
    // which cancels such a timer on it, as Linux does at a resume: see `cancelled`.)
    if (valueNs > 0n && flags & TFD_TIMER_ABSTIME) { valueNs -= this.#clockNs(f.clock ?? 1); if (valueNs <= 0n) valueNs = 1n; }
    const r = this.#o.events!()!.setTimer(f.desc, { valueNs, intervalNs: is * 1_000_000_000n + ins });
    if (!r.ok) return fail(r.error);
    const cancels = (flags & (TFD_TIMER_ABSTIME | TFD_TIMER_CANCEL_ON_SET)) === (TFD_TIMER_ABSTIME | TFD_TIMER_CANCEL_ON_SET) && (f.clock === 0 || f.clock === 8);
    if (cancels) f.cancelOnSet = true; else delete f.cancelOnSet;
    delete f.cancelled;
    if (old) this.#putItimerspec(old, r.value);
    return 0;
  }

  #timerfdGet(fd: number, cur: number): number {
    const f = this.#fds.get(fd)?.file;
    if (!f) return -E.BADF;
    if (f.anon !== "timerfd") return -E.INVAL;
    const r = this.#o.events!()!.getTimer(f.desc);
    if (!r.ok) return fail(r.error);
    this.#putItimerspec(cur, r.value);
    return 0;
  }

  #signalfd(fd: number, maskPtr: number, size: number, flags: number): number {
    if (size !== 8 || flags & ~(O.NONBLOCK | O.CLOEXEC)) return -E.INVAL;
    const v = this.#view();
    // (SIGKILL and SIGSTOP are never read so, as on Linux: they are left out of the mask.)
    const mask: [number, number] = [(v.getUint32(maskPtr, true) & ~(bit(SIGKILL) | bit(SIGSTOP) | RT_WAITING)) >>> 0, v.getUint32(maskPtr + 4, true) >>> 0];
    if (mask[1] && !this.#highUsed) { this.#highUsed = true; this.#reportSignals(); }
    if (fd !== -1) {
      const f = this.#fds.get(fd)?.file;
      if (!f) return -E.BADF;
      if (f.anon !== "signalfd") return -E.INVAL;
      f.sigmask = mask;
      return fd;
    }
    const n = this.#newFd();
    if (n < 0) return n;
    const file = this.#anonFile(SIGNALFD_DESC, flags, "signalfd", "unknown");
    file.sigmask = mask;
    return this.#install(n, { cloexec: (flags & O.CLOEXEC) !== 0, file });
  }

  /** A cancelled timerfd's read: ECANCELED, once, what it had counted let go without waiting (as Linux sets its count to 0). */
  #readCancelled(f: OpenFile, len: number): number {
    if (len < 8) return -E.INVAL;
    delete f.cancelled;
    const p = f.desc.poll(FsReadiness.readable, 0);
    if (p.ok && p.value.ready & FsReadiness.readable) f.desc.read(8);
    return -E.CANCELED;
  }

  /** Whether a signal of a signalfd's mask is pending for this thread (its own, or the process's). */
  #signalPending(mask: [number, number]): boolean {
    const lo = (Atomics.load(this.#o.signals, SIGNAL_WORD) | (this.#group ? this.#group.pending(this.#slot)[0] : 0)) & mask[0];
    return lo !== 0 || (mask[1] !== 0 && (this.#o.process.highPending() & mask[1]) !== 0);
  }

  /**
   * A signalfd's read: struct signalfd_siginfo records (128 bytes each) for pending signals of its mask, as many as
   * fit; waiting for the first unless O_NONBLOCK. Taken as sigtimedwait takes them, so a signal read is not delivered.
   */
  #readSignalfd(f: OpenFile, ptr: number, len: number): number {
    if (len < 128) return -E.INVAL;
    const [set, setHigh] = f.sigmask!;
    let at = ptr;
    while (at + 128 <= ptr + len) {
      const first = at === ptr;
      const sig = this.#sigwait(set, setHigh, at, first && !(f.flags & O.NONBLOCK) ? Infinity : 0);
      if (sig < 0) return first ? sig : at - ptr;
      // siginfo_t as #sigwait wrote it, made signalfd_siginfo: signo, errno, code, pid, uid stay where they are.
      const v = this.#view();
      const value = v.getInt32(at + 20, true);
      this.#bytes(at + 20, 108).fill(0);
      if (sig === SIGCHLD) v.setInt32(at + 40, value, true); // ssi_status
      v.setInt32(at + 44, value, true); // ssi_int
      v.setUint32(at + 48, value, true); // ssi_ptr
      at += 128;
    }
    return at - ptr;
  }

  // ---- System V message queues and semaphores, POSIX message queues ----
  // All the Sync module's (ossys:sync/ipc, packages/modules/src/sync-ipc.ts), since processes share no memory: a
  // System V queue or set is known by its id, a POSIX queue is a descriptor (pollable, passed on as any other). The
  // personality turns the C library's structures into the interface's records and back. A wait is a held call,
  // ended by a signal; when the process has a timer of its own running (alarm, setitimer, timer_create) the wait is
  // cut at its moment so that it goes off, and then made again.

  /** The ipc interface, or -ENOSYS where the Sync module is not loaded. */
  #ipc(): SyncIpc | number {
    return this.#o.ipc?.() ?? -E.NOSYS;
  }

  /**
   * Makes a wait of the ipc interface (`call` with a timeout in milliseconds) up to `deadline`, cut at this process's
   * timers so that they go off between (a handler that runs ends it: -EINTR). `timedOut` is the errno for the deadline.
   */
  #ipcWait<T>(deadline: number, call: (ms: number) => Result<T, SyncIpcError>, timedOut = -E.TIMEDOUT): T | number {
    for (;;) {
      const until = Math.min(deadline, this.#nextWake());
      const ms = until === Infinity ? -1 : Math.min(MOST_MS, Math.max(0, Math.ceil(until - performance.now())));
      // (0 asks not to wait at all: a timer's moment that has come waits 1 ms rather; a deadline past MOST_MS goes round again.)
      const r = call(deadline === 0 ? 0 : ms === 0 && until !== deadline ? 1 : ms);
      if (r.ok) return r.value;
      if (r.error !== "timed-out") return -IPC_ERRNO[r.error];
      if (performance.now() >= deadline) return timedOut;
      if (this.#sleepUntil(performance.now()) < 0) return -E.INTR; // a timer's moment: it goes off
    }
  }

  /** An absolute CLOCK_REALTIME timespec (mq_timed*) as a deadline in performance.now() terms; Infinity for none. */
  #absDeadline(ts: number): number {
    if (!ts) return Infinity;
    const v = this.#view();
    const sec = v.getBigInt64(ts, true), nsec = v.getBigInt64(ts + 8, true);
    if (nsec < 0n || nsec >= 1_000_000_000n) return NaN;
    return performance.now() + (Number(sec) * 1000 + Number(nsec) / 1e6 - Date.now());
  }

  /** Writes struct ipc_perm (36 bytes). */
  #putPerm(at: number, p: SyncIpcPerm): void {
    const v = this.#view();
    this.#bytes(at, 36).fill(0);
    [p.key, p.uid, p.gid, p.cuid, p.cgid, p.mode, p.seq].forEach((x, i) => v.setInt32(at + i * 4, x, true));
  }

  /** A 64-bit time as the kernel's two halves (musl puts them together: IPC_HILO). */
  #putHiLo(at: number, t: bigint): void {
    this.#view().setUint32(at, Number(t & 0xffffffffn), true);
    this.#view().setUint32(at + 4, Number((t >> 32n) & 0xffffffffn), true);
  }

  #msgget(key: number, flags: number): number {
    const ipc = this.#ipc();
    if (typeof ipc === "number") return ipc;
    const r = ipc.queueGet(key, flags);
    return r.ok ? r.value : -IPC_ERRNO[r.error];
  }

  #msgsnd(id: number, ptr: number, size: number, flags: number): number {
    const ipc = this.#ipc();
    if (typeof ipc === "number") return ipc;
    if (size < 0) return -E.INVAL;
    const mtype = BigInt(this.#view().getInt32(ptr, true));
    if (mtype < 1n) return -E.INVAL;
    const msg = { mtype, text: this.#bytes(ptr + 4, size).slice() };
    const r = this.#ipcWait(flags & IPC_NOWAIT ? 0 : Infinity, (ms) => ipc.queueSend(id, msg, ms));
    return typeof r === "number" ? r : 0;
  }

  #msgrcv(id: number, ptr: number, size: number, mtype: number, flags: number): number {
    const ipc = this.#ipc();
    if (typeof ipc === "number") return ipc;
    if (size < 0) return -E.INVAL;
    const r = this.#ipcWait(Infinity, (ms) => ipc.queueReceive(id, size, BigInt(mtype), flags, ms));
    if (typeof r === "number") return r;
    this.#view().setInt32(ptr, Number(r.mtype), true);
    this.#bytes(ptr + 4, r.text.length).set(r.text);
    return r.text.length;
  }

  /** msgctl. struct msqid_ds: ipc_perm, the times as halves at 36, cbytes 60, qnum 64, qbytes 68, lspid 72, lrpid 76. */
  #msgctl(id: number, cmd: number, buf: number): number {
    const ipc = this.#ipc();
    if (typeof ipc === "number") return ipc;
    const v = this.#view();
    cmd &= ~IPC_64;
    switch (cmd) {
      case IPC_RMID: { const r = ipc.queueRemove(id); return r.ok ? 0 : -IPC_ERRNO[r.error]; }
      case IPC_SET: {
        const r = ipc.queueSet(id, v.getUint32(buf + 4, true), v.getUint32(buf + 8, true), v.getUint32(buf + 20, true), v.getUint32(buf + 68, true));
        return r.ok ? 0 : r.error === "access" ? -E.PERM : -IPC_ERRNO[r.error];
      }
      case IPC_INFO: case MSG_INFO: {
        // struct msginfo: msgpool, msgmap, msgmax, msgmnb, msgmni, msgssz, msgtql, msgseg. The highest index in use.
        const ids = ipc.queues();
        [MSG_LIMITS.msgmnb >> 10, ids.length, MSG_LIMITS.msgmax, MSG_LIMITS.msgmnb, MSG_LIMITS.msgmni, 16, 0, 0].forEach((x, i) => v.setInt32(buf + i * 4, x, true));
        return Math.max(0, ids.length - 1);
      }
      case IPC_STAT: case MSG_STAT: case MSG_STAT_ANY: {
        // MSG_STAT: `id` is an index into the table (as ipcs walks it), and the answer is the queue's id.
        const ids = ipc.queues().sort((x, y) => x - y);
        const which = cmd === IPC_STAT ? id : ids[id];
        if (which === undefined) return -E.INVAL;
        const r = ipc.queueStat(which);
        if (!r.ok) return -IPC_ERRNO[r.error];
        const s = r.value;
        this.#bytes(buf, 88).fill(0);
        this.#putPerm(buf, s.perm);
        this.#putHiLo(buf + 36, s.stime); this.#putHiLo(buf + 44, s.rtime); this.#putHiLo(buf + 52, s.ctime);
        [s.cbytes, s.qnum, s.qbytes, s.lspid, s.lrpid].forEach((x, i) => v.setInt32(buf + 60 + i * 4, x, true));
        return cmd === IPC_STAT ? 0 : which;
      }
      default: return -E.INVAL;
    }
  }

  #semget(key: number, nsems: number, flags: number): number {
    const ipc = this.#ipc();
    if (typeof ipc === "number") return ipc;
    const r = ipc.setGet(key, nsems, flags);
    return r.ok ? r.value : -IPC_ERRNO[r.error];
  }

  /** semop and semtimedop: through this process's semaphore user (made at the first), so that SEM_UNDO is undone when it ends. */
  #semop(id: number, sops: number, n: number, ts: number): number {
    const ipc = this.#ipc();
    if (typeof ipc === "number") return ipc;
    if (n <= 0) return -E.INVAL;
    if (n > 500) return -E.TOOBIG;
    const v = this.#view();
    const ops = Array.from({ length: n }, (_, i) => ({ num: v.getUint16(sops + i * 6, true), op: v.getInt16(sops + i * 6 + 2, true), flags: v.getInt16(sops + i * 6 + 4, true) }));
    let deadline = Infinity;
    if (ts) {
      const sec = v.getBigInt64(ts, true), nsec = v.getBigInt64(ts + 8, true);
      if (sec < 0n || nsec < 0n || nsec >= 1_000_000_000n) return -E.INVAL;
      deadline = performance.now() + Number(sec) * 1000 + Number(nsec) / 1e6;
    }
    this.#semUser ??= ipc.semaphoreUser();
    const user = this.#semUser;
    // (A semtimedop whose time is up says EAGAIN, as on Linux.)
    const r = this.#ipcWait(deadline, (ms) => user.op(id, ops, ms), -E.AGAIN);
    return typeof r === "number" ? r : 0;
  }

  /** semctl. struct semid_ds: ipc_perm, the times as halves at 36 and 44, sem_nsems 52. `arg` is the union semun's word. */
  #semctl(id: number, num: number, cmd: number, arg: number): number {
    const ipc = this.#ipc();
    if (typeof ipc === "number") return ipc;
    const v = this.#view();
    cmd &= ~IPC_64;
    const values = () => { const r = ipc.setValues(id); return r.ok ? r.value : -IPC_ERRNO[r.error]; };
    const one = (pick: (s: SyncSemaphoreState) => number) => {
      const all = values();
      if (typeof all === "number") return all;
      return num < 0 || num >= all.length ? -E.INVAL : pick(all[num]!);
    };
    switch (cmd) {
      case IPC_RMID: { const r = ipc.setRemove(id); return r.ok ? 0 : -IPC_ERRNO[r.error]; }
      case IPC_SET: { const r = ipc.setSet(id, v.getUint32(arg + 4, true), v.getUint32(arg + 8, true), v.getUint32(arg + 20, true)); return r.ok ? 0 : -IPC_ERRNO[r.error]; }
      case IPC_INFO: case SEM_INFO: {
        // struct seminfo: semmap, semmni, semmns, semmnu, semmsl, semopm, semume, semusz, semvmx, semaem.
        const ids = ipc.sets();
        [32000, 32000, 1024000000, 32000, 32000, 500, 500, cmd === SEM_INFO ? ids.length : 20, 32767, 32767].forEach((x, i) => v.setInt32(arg + i * 4, x, true));
        return Math.max(0, ids.length - 1);
      }
      case IPC_STAT: case SEM_STAT: case SEM_STAT_ANY: {
        const ids = ipc.sets().sort((x, y) => x - y);
        const which = cmd === IPC_STAT ? id : ids[id];
        if (which === undefined) return -E.INVAL;
        const r = ipc.setStat(which);
        if (!r.ok) return -IPC_ERRNO[r.error];
        this.#bytes(arg, 64).fill(0);
        this.#putPerm(arg, r.value.perm);
        this.#putHiLo(arg + 36, r.value.otime); this.#putHiLo(arg + 44, r.value.ctime);
        v.setUint16(arg + 52, r.value.nsems, true);
        return cmd === IPC_STAT ? 0 : which;
      }
      case GETVAL: return one((s) => s.value);
      case GETPID: return one((s) => s.pid);
      case GETNCNT: return one((s) => s.ncount);
      case GETZCNT: return one((s) => s.zcount);
      case GETALL: {
        const all = values();
        if (typeof all === "number") return all;
        all.forEach((s, i) => v.setUint16(arg + i * 2, s.value, true));
        return 0;
      }
      case SETVAL: {
        if (arg < 0 || arg > 32767) return -E.RANGE;
        if (num < 0) return -E.INVAL; // (setValue takes a negative number as SETALL's)
        const r = ipc.setValue(id, num, [arg]);
        return r.ok ? 0 : -IPC_ERRNO[r.error];
      }
      case SETALL: {
        const st = ipc.setStat(id);
        if (!st.ok) return -IPC_ERRNO[st.error];
        const r = ipc.setValue(id, -1, Array.from({ length: st.value.nsems }, (_, i) => v.getUint16(arg + i * 2, true)));
        return r.ok ? 0 : -IPC_ERRNO[r.error];
      }
      default: return -E.INVAL;
    }
  }

  /** mq_open: `name` without its leading "/"; `attr` struct mq_attr (longs: flags, maxmsg, msgsize, curmsgs). */
  #mqOpen(namePtr: number, flags: number, mode: number, attr: number): number {
    const ipc = this.#ipc();
    if (typeof ipc === "number") return ipc;
    if (flags & ~(3 | O.CREAT | O.EXCL | O.NONBLOCK | O.CLOEXEC)) return -E.INVAL;
    const fd = this.#newFd();
    if (fd < 0) return fd;
    const v = this.#view();
    const create = (flags & O.CREAT) !== 0;
    const maxmsg = create && attr ? v.getInt32(attr + 4, true) : 0, msgsize = create && attr ? v.getInt32(attr + 8, true) : 0;
    if (create && attr && (maxmsg <= 0 || msgsize <= 0)) return -E.INVAL;
    const access = flags & 3;
    const r = ipc.queueOpen(this.#cstring(namePtr), create, (flags & O.EXCL) !== 0, mode & ~this.#umask & 0o777, maxmsg, msgsize, access !== O.WRONLY, access !== 0);
    if (!r.ok) return r.error === "too-long" ? -E.NAMETOOLONG : r.error === "invalid" && !create ? -E.INVAL : -IPC_ERRNO[r.error];
    const file = { ...this.#open(r.value, flags & (3 | O.NONBLOCK), "unknown", null), anon: "mqueue" as const };
    // (Always close-on-exec, as Linux's mq_open makes it.)
    return this.#install(fd, { cloexec: true, file });
  }

  /** The open POSIX queue on `fd`, or an errno. */
  #mq(fd: number): OpenFile | number {
    const f = this.#fds.get(fd)?.file;
    return f && f.anon === "mqueue" ? f : -E.BADF;
  }

  #mqSend(fd: number, ptr: number, len: number, prio: number, ts: number): number {
    const f = this.#mq(fd);
    if (typeof f === "number") return f;
    if ((f.flags & 3) === 0) return -E.BADF;
    const deadline = f.flags & O.NONBLOCK ? 0 : this.#absDeadline(ts);
    if (Number.isNaN(deadline)) return -E.INVAL;
    const text = this.#bytes(ptr, len).slice();
    const ipc = this.#o.ipc!()!;
    // (A time already past: it is sent if there is room, as on Linux, else ETIMEDOUT.)
    const r = this.#ipcWait(deadline, (ms) => ipc.queuePut(f.desc, text, prio >>> 0, ms));
    return typeof r === "number" ? (r === -E.AGAIN && deadline !== 0 ? -E.TIMEDOUT : r) : 0;
  }

  #mqReceive(fd: number, ptr: number, len: number, prioPtr: number, ts: number): number {
    const f = this.#mq(fd);
    if (typeof f === "number") return f;
    if ((f.flags & 3) === O.WRONLY) return -E.BADF;
    const deadline = f.flags & O.NONBLOCK ? 0 : this.#absDeadline(ts);
    if (Number.isNaN(deadline)) return -E.INVAL;
    const ipc = this.#o.ipc!()!;
    const r = this.#ipcWait(deadline, (ms) => ipc.queueTake(f.desc, len, ms));
    if (typeof r === "number") return r === -E.AGAIN && deadline !== 0 ? -E.TIMEDOUT : r;
    const [text, prio] = r;
    this.#bytes(ptr, text.length).set(text);
    if (prioPtr) this.#view().setUint32(prioPtr, prio, true);
    return text.length;
  }

  /**
   * mq_notify: struct sigevent is { sigev_value, sigev_signo, sigev_notify }; SIGEV_SIGNAL (0), SIGEV_NONE (1) and SIGEV_THREAD (2).
   * SIGEV_THREAD is musl's: its helper thread makes this call with `sigev_signo` the netlink socket it made, then receives on
   * the socket 32 bytes, the last 1 when the notification is made and 0 when the registration goes. Here the registration is the
   * module's (signal 254, no signal sent) and the receive waits for it (#netlinkNotified).
   */
  #mqNotify(fd: number, sev: number): number {
    const f = this.#mq(fd);
    if (typeof f === "number") return f;
    const v = this.#view();
    const how = sev ? v.getInt32(sev + 8, true) : -1;
    if (sev && how !== 0 && how !== 1 && how !== 2) return -E.INVAL;
    let nl: Netlink | undefined;
    if (how === 2) {
      nl = this.#fds.get(v.getInt32(sev + 4, true))?.file.netlink;
      if (!nl) return -E.INVAL;
    }
    const sig = !sev ? 0 : how === 2 ? 254 : how === 1 ? 255 : v.getInt32(sev + 4, true);
    if (sev && how === 0 && (sig < 1 || sig > 64)) return -E.INVAL;
    const r = this.#o.ipc!()!.queueNotify(f.desc, sig, sev && how !== 2 ? v.getInt32(sev, true) : 0);
    if (r.ok && nl) nl.mq = f.desc;
    return r.ok ? 0 : r.error === "exists" ? -E.BUSY : -IPC_ERRNO[r.error];
  }

  /** The receive of a netlink socket that has a SIGEV_THREAD registration (#mqNotify): waits for it, then 32 bytes, the last 1 if it fired. */
  #netlinkNotified(nl: Netlink): number {
    const ipc = this.#ipc();
    if (typeof ipc === "number") return ipc;
    const r = this.#ipcWait(Infinity, (ms) => ipc.queueNotified(nl.mq!, ms));
    // (No registration, or one the process's restart has not brought back, is one that has gone.)
    if (typeof r === "number" && r !== -IPC_ERRNO["not-found"] && r !== -IPC_ERRNO.bad) return r;
    nl.mq = undefined;
    const reply = new Uint8Array(32);
    reply[31] = r === true ? 1 : 0;
    nl.replies.push(reply);
    return 0;
  }

  /** mq_getsetattr: only O_NONBLOCK can be changed, and is the descriptor's. */
  #mqAttr(fd: number, set: number, old: number): number {
    const f = this.#mq(fd);
    if (typeof f === "number") return f;
    const v = this.#view();
    if (old) {
      const r = this.#o.ipc!()!.queueAttributes(f.desc);
      if (!r.ok) return -IPC_ERRNO[r.error];
      this.#bytes(old, 32).fill(0);
      [f.flags & O.NONBLOCK, r.value.maxmsg, r.value.msgsize, r.value.curmsgs].forEach((x, i) => v.setInt32(old + i * 4, x, true));
    }
    if (set) f.flags = (f.flags & ~O.NONBLOCK) | (v.getInt32(set, true) & O.NONBLOCK);
    return 0;
  }

  // ---- epoll ----
  // An epoll instance is the personality's: an interest list on an open file of its own (no
  // handle), which dup shares, fork, exec and the thread group pass on as they pass any open
  // file, and close lets go. Waiting is poll's: the entries are asked at once (`core.all`) and
  // waited on together (`core.first`), so it costs what poll on the same descriptors costs.
  // Level-triggered entries are exact. Edge-triggered ones (EPOLLET) are as near as readiness
  // that is asked for, not told, allows: an entry reported stays quiet while it stays ready, and
  // may be reported again once the process has found it empty (a read, write, recv, send or
  // accept on it answered EAGAIN) or a wait has found it not ready. More data arriving on a
  // descriptor already reported and not yet drained does not report it again, as on Linux it
  // would. Programs that read until EAGAIN, as EPOLLET asks, see no difference.

  #epollCreate(flags: number): number {
    if (flags & ~O.CLOEXEC) return -E.INVAL;
    const fd = this.#newFd();
    if (fd < 0) return fd;
    return this.#install(fd, { cloexec: (flags & O.CLOEXEC) !== 0, file: { ...this.#open(EPOLL_DESC, O.RDWR, "unknown", null), epoll: { items: new Map(), next: 0 } } });
  }

  #epollCtl(epfd: number, op: number, fd: number, event: number): number {
    const ep = this.#fds.get(epfd), target = this.#fds.get(fd);
    if (!ep || !target) return -E.BADF;
    if (!ep.file.epoll || fd === epfd) return -E.INVAL;
    const kind = target.file.epoll ? "unknown" : this.#kind(target.file);
    // (Files and directories are always ready: Linux refuses them.)
    if (!target.file.sock && !target.file.dsp && !target.file.unix && (kind === "regular" || kind === "directory" || target.file.virtual)) return -E.PERM;
    const items = ep.file.epoll.items;
    let item = items.get(fd);
    if (item && this.#epollFile(item) === null) { items.delete(fd); item = undefined; }
    const v = this.#view();
    const events = op === 2 ? 0 : v.getUint32(event, true), data = op === 2 ? 0n : v.getBigUint64(event + 8, true);
    switch (op) {
      case 1: { // EPOLL_CTL_ADD
        if (item) return -E.EXIST;
        if (events & EPOLL.EXCLUSIVE && events & EPOLL.ONESHOT) return -E.INVAL;
        if (target.file.epoll && this.#epollReaches(target.file.epoll, ep.file, 0)) return -E.LOOP;
        items.set(fd, { fd, file: target.file, events, data, off: false, seen: 0 });
        break;
      }
      case 3: // EPOLL_CTL_MOD
        if (!item) return -E.NOENT;
        if (item.events & EPOLL.EXCLUSIVE || events & EPOLL.EXCLUSIVE) return -E.INVAL;
        Object.assign(item, { events, data, off: false, seen: 0 });
        break;
      case 2: // EPOLL_CTL_DEL
        if (!item) return -E.NOENT;
        items.delete(fd);
        break;
      default: return -E.INVAL;
    }
    if (events & EPOLL.ET) this.#edged = true;
    return 0;
  }

  /** Whether `ep` watches `file`, or an epoll that does, within Linux's limit of nesting (ELOOP). */
  #epollReaches(ep: Epoll, file: OpenFile, depth: number): boolean {
    if (depth >= 4) return true;
    for (const i of ep.items.values()) {
      const f = this.#epollFile(i);
      if (f === file || (f?.epoll && this.#epollReaches(f.epoll, file, depth + 1))) return true;
    }
    return false;
  }

  /** The open file an entry watches, or null if its descriptor has been closed or now names something else. */
  #epollFile(i: EpollItem): OpenFile | null {
    const now = this.#fds.get(i.fd)?.file;
    if (!now) return null;
    i.file ??= now;
    return now === i.file ? now : null;
  }

  /** The entries that may be reported (closed ones let go), as #awaitReady takes descriptors. */
  #epollEntries(ep: Epoll): { item: EpollItem; e: { fd: number; in: boolean; out: boolean } }[] {
    const out = [];
    for (const i of [...ep.items.values()]) {
      if (this.#epollFile(i) === null) { ep.items.delete(i.fd); continue; }
      if (i.off) continue;
      out.push({ item: i, e: { fd: i.fd, in: (i.events & (EPOLL.IN | EPOLL.RDNORM | EPOLL.RDHUP)) !== 0, out: (i.events & (EPOLL.OUT | EPOLL.WRNORM)) !== 0 } });
    }
    return out;
  }

  /** What an entry is to report, given poll's bits for its descriptor. */
  #epollBits(i: EpollItem, bits: number): number {
    const want = i.events;
    return (bits & POLL.IN ? want & (EPOLL.IN | EPOLL.RDNORM) : 0) | (bits & POLL.OUT ? want & (EPOLL.OUT | EPOLL.WRNORM) : 0)
      | (bits & POLL.ERR ? EPOLL.ERR : 0) | (bits & POLL.HUP ? EPOLL.HUP | (want & EPOLL.RDHUP) : 0);
  }

  /** Whether an epoll descriptor has something to report now (an epoll in poll, select or another epoll). */
  #epollReady(ep: Epoll): boolean {
    if (this.#epollDepth >= 4) return false;
    const entries = this.#epollEntries(ep).filter(({ item }) => !(item.events & EPOLL.ET && item.seen));
    if (entries.length === 0) return false;
    this.#epollDepth++;
    try {
      const ready = this.#awaitReady(entries.map((x) => x.e), 0);
      return typeof ready !== "number" && entries.some(({ item }) => this.#epollBits(item, ready.get(item.fd) ?? 0) !== 0);
    } finally { this.#epollDepth--; }
  }
  #epollDepth = 0;

  /** The waits an epoll descriptor in poll, select or another epoll stands for: its entries' own. */
  #epollWaits(ep: Epoll): Wait[] {
    if (this.#epollDepth >= 4) return [];
    this.#epollDepth++;
    try {
      return this.#epollEntries(ep).filter(({ item }) => !(item.events & EPOLL.ET && item.seen)).flatMap(({ e }) => this.#waitsFor(e));
    } finally { this.#epollDepth--; }
  }

  /** epoll_pwait (epoll_wait is it with no mask) and epoll_pwait2 (`timeoutMs` from a timespec). */
  #epollWait(epfd: number, events: number, max: number, timeoutMs: number, mask: number): number {
    const entry = this.#fds.get(epfd);
    if (!entry) return -E.BADF;
    if (!entry.file.epoll || max <= 0 || max > 0x7fffffff / 16) return -E.INVAL;
    const deadline = timeoutMs < 0 ? Infinity : performance.now() + timeoutMs;
    return this.#masked(mask, () => {
      for (;;) {
        // (Looked up afresh each time round: another thread may have changed the list while this one waited.)
        const ep = this.#fds.get(epfd)?.file.epoll;
        if (!ep) return -E.BADF;
        const entries = this.#epollEntries(ep);
        const quiet = entries.filter(({ item }) => item.events & EPOLL.ET && item.seen);
        if (quiet.length > 0) {
          // Edge-triggered entries already reported: one found no longer ready may be reported again.
          const now = this.#awaitReady(quiet.map((x) => x.e), 0);
          if (typeof now === "number") return now;
          for (const { item } of quiet) if (this.#epollBits(item, now.get(item.fd) ?? 0) === 0) item.seen = 0;
        }
        const waiting = entries.filter(({ item }) => !(item.events & EPOLL.ET && item.seen));
        const left = deadline === Infinity ? -1 : Math.max(0, Math.ceil(deadline - performance.now()));
        const ready = this.#awaitReady(waiting.map((x) => x.e), left);
        if (typeof ready === "number") return ready;
        const n = this.#epollReport(epfd, ready, events, max);
        if (n !== 0 || performance.now() >= deadline) return n;
      }
    });
  }

  /** Writes what is ready as struct epoll_event (16 bytes: the events, then the data at 8), at most `max`, starting where the last report left off. */
  #epollReport(epfd: number, ready: Map<number, number>, events: number, max: number): number {
    const ep = this.#fds.get(epfd)?.file.epoll;
    if (!ep || ready.size === 0) return 0;
    const items = [...ep.items.values()];
    const start = ep.next % Math.max(1, items.length);
    const v = this.#view();
    let n = 0;
    for (let k = 0; k < items.length && n < max; k++) {
      const i = items[(start + k) % items.length]!;
      if (i.off || this.#epollFile(i) === null) continue;
      const bits = this.#epollBits(i, ready.get(i.fd) ?? 0);
      if (bits === 0) continue;
      if (i.events & EPOLL.ET) { if (i.seen) continue; i.seen = bits; }
      if (i.events & EPOLL.ONESHOT) i.off = true;
      v.setUint32(events + n * 16, bits >>> 0, true);
      v.setBigUint64(events + n * 16 + 8, i.data, true);
      n++;
      ep.next = (start + k + 1) % items.length;
    }
    return n;
  }

  /** A read, write, recv, send or accept on `fd` answered EAGAIN: its edge-triggered entries may be reported again. */
  #rearm(n: number, fd: number): void {
    if (n !== SYS.read && n !== SYS.write && n !== SYS.readv && n !== SYS.writev && n !== SYS.recvfrom && n !== SYS.sendto
      && n !== SYS.recvmsg && n !== SYS.sendmsg && n !== SYS.accept && n !== SYS.accept4) return;
    const f = this.#fds.get(fd)?.file;
    if (!f) return;
    for (const e of this.#fds.values()) {
      if (e.file.epoll) for (const i of e.file.epoll.items.values()) if (i.file === f) i.seen = 0;
    }
  }

  #read(fd: number, ptr: number, len: number): number {
    const entry = this.#fds.get(fd);
    if (!entry) return -E.BADF;
    if (entry.file.sock) return this.#recvfrom(fd, ptr, len, 0, 0, 0);
    if (entry.file.dsp) return -E.BADF; // (there is no recording)
    if (entry.file.events) return this.#readEvents(fd, entry.file, ptr, len);
    // (A signalfd's reads are the personality's; a POSIX queue's are mq_receive, and Linux's line about the queue is not given.)
    if (entry.file.anon) {
      if (entry.file.anon !== "eventfd" && entry.file.anon !== "timerfd") return entry.file.anon === "signalfd" ? this.#readSignalfd(entry.file, ptr, len) : -E.BADF;
      if (entry.file.cancelled) return this.#readCancelled(entry.file, len);
    }
    if (entry.file.flags & O.NONBLOCK) {
      // A pipe or a terminal with nothing to read: EAGAIN rather than wait. (Files never wait.)
      const kind = this.#kind(entry.file);
      if (kind === "fifo" || kind === "character-device") {
        const r = this.#readable(entry.file.desc, 0);
        if (r === "intr") return -E.INTR;
        if (!r) return -E.AGAIN;
      }
    }
    if (this.#nextWake() !== Infinity) {
      // The interval timer is running: wait where it can cut the wait short.
      const ready = this.#awaitReady([{ fd, in: true, out: false }], -1);
      if (typeof ready === "number") return ready;
    }
    const most = len > CHUNK && this.#kind(entry.file) === "regular" ? FILE_CHUNK : CHUNK;
    let got = 0;
    while (got < len) {
      const want = Math.min(most, len - got);
      const r = entry.file.desc.read(want);
      if (!r.ok) return got > 0 ? got : fail(r.error);
      this.#bytes(ptr + got, r.value.length).set(r.value);
      got += r.value.length;
      // A short read means "that is all for now": return it rather than wait for more. So
      // does anything from a pipe, which would otherwise wait for the rest.
      if (r.value.length < want || (got < len && this.#kind(entry.file) === "fifo")) break;
    }
    return got;
  }

  #write(fd: number, ptr: number, len: number): number {
    const entry = this.#fds.get(fd);
    if (!entry) return -E.BADF;
    if (entry.file.sock) return this.#sockSend(fd, entry.file.sock, this.#bytes(ptr, len), 0, null);
    if (entry.file.unix) return this.#unixSend(fd, this.#bytes(ptr, len), 0);
    if (entry.file.dsp) return this.#dspWrite(entry.file, ptr, len);
    if (entry.file.flags & O.NONBLOCK && this.#kind(entry.file) === "fifo" && entry.file.anon !== "eventfd") {
      // A full pipe: EAGAIN rather than wait; what fits, if there is room (all or nothing up to PIPE_BUF). (An eventfd
      // says EAGAIN itself, being told it is non-blocking.)
      const room = this.#room(entry.file, 0);
      if (room === "intr") return -E.INTR;
      if (room === 0 || (room !== null && room > 0 && room < len && len <= PIPE_BUF)) return -E.AGAIN;
      if (room !== null && room > 0) len = Math.min(len, room);
    }
    let done = 0;
    while (done < len) {
      const r = entry.file.desc.write(this.#bytes(ptr + done, Math.min(CHUNK, len - done)).slice());
      if (!r.ok) {
        // Writing to a pipe nobody reads raises SIGPIPE, which by default ends the writer
        // quietly: that is how `sort | head` stops.
        if (r.error === "pipe" && done === 0) this.#o.process.kill(this.#o.pid, 13);
        return done > 0 ? done : fail(r.error);
      }
      if (r.value === 0) break;
      done += r.value;
      if (entry.file.anon === "eventfd") break; // (one number a write, as on Linux, however many bytes are given)
    }
    return done;
  }

  /** An eventfd's or timerfd's O_NONBLOCK, changed from `was`, told to its object (sync 0.5). */
  #anonBlocking(f: OpenFile, was: number): void {
    if ((f.anon === "eventfd" || f.anon === "timerfd") && was !== (f.flags & O.NONBLOCK)) this.#o.events?.()?.setNonblocking(f.desc, !was);
  }

  /**
   * Copies up to `count` bytes from one descriptor to another, for sendfile, copy_file_range
   * and splice: read at `inAt` (and written at `outAt`) without moving that descriptor's
   * position, or at its position when null. Through a buffer of the program's memory, by
   * #read and #write, so pipes, sockets and SIGPIPE behave as they do there. With `holes` (copy_file_range)
   * a hole met is made one in the copy: asked about only where a whole piece read is zeros, so that data costs nothing more.
   */
  #copy(inFd: number, inAt: bigint | null, outFd: number, outAt: bigint | null, count: number, holes = false): { done: number; error: number } {
    const src = this.#fds.get(inFd), dst = this.#fds.get(outFd);
    if (!src || !dst || (src.file.flags & 3) === O.WRONLY || (dst.file.flags & 3) === 0) return { done: 0, error: -E.BADF };
    if (src.file.dsp || src.file.listing || this.#kind(src.file) === "directory") return { done: 0, error: -E.INVAL };
    if (!this.#copyBuffer) {
      const at = this.#mmap(CHUNK);
      if (at < 0) return { done: 0, error: at };
      this.#copyBuffer = at;
    }
    const buf = this.#copyBuffer;
    const at = (fd: number, base: bigint, plus: number, io: () => number) => {
      const x = base + BigInt(plus);
      return this.#positioned(fd, Number(x & 0xffffffffn), Number(x >> 32n), io);
    };
    let done = 0;
    /** Where the run of data last asked about ends. */
    let dataTo = 0n;
    count = Math.min(count, 0x7ffff000); // (as Linux: what is answered must be a positive number)
    while (done < count) {
      const want = Math.min(CHUNK, count - done);
      const got = inAt === null ? this.#read(inFd, buf, want) : this.#readAtOffset(src.file, buf, want, inAt + BigInt(done)) ?? at(inFd, inAt, done, () => this.#read(inFd, buf, want));
      if (got < 0) return { done, error: got };
      if (got === 0) break;
      if (holes && got === CHUNK && this.#bytes(buf, CHUNK).every((x) => x === 0)) {
        const now = inAt === null ? src.file.desc.seek(0n, "cur") : null;
        const from = inAt !== null ? inAt + BigInt(done) : now!.ok ? now!.value - BigInt(got) : null;
        if (from === null) holes = false;
        else if (from >= dataTo) {
          const run = this.#dataAt(src.file, from);
          if (typeof run === "number" || src.file.noDataAt) holes = false;
          else if (run && run.start === from) dataTo = run.end;
          else {
            const size = run ? null : src.file.desc.stat();
            const room = BigInt(count - done), wide = (run ? run.start : size!.ok ? size!.value.size : from) - from;
            const skip = wide < room ? wide : room;
            // (One that ends within the piece read is written with it.)
            if (skip >= BigInt(got)) {
              if (this.#leaveHole(dst.file, outAt === null ? null : outAt + BigInt(done), skip)) {
                if (inAt === null) src.file.desc.seek(from + skip, "set");
                done += Number(skip);
                continue;
              }
              holes = false;
            }
          }
        }
      }
      for (let put = 0; put < got;) {
        const w = outAt === null ? this.#write(outFd, buf + put, got - put)
          : this.#writeAtOffset(dst.file, buf + put, got - put, outAt + BigInt(done + put)) ?? at(outFd, outAt, done + put, () => this.#write(outFd, buf + put, got - put));
        if (w < 0) return { done: done + put, error: w };
        if (w === 0) return { done: done + put, error: -E.IO };
        put += w;
      }
      done += got;
      if (got < want) break;
    }
    return { done, error: 0 };
  }

  /**
   * The first run of a regular file's data at `offset` or after it (`data-at`), null if there is only a hole from there to
   * its end, or an error (ENXIO: at the end or past it). Where the object has no such call (remembered) it is all data.
   */
  #dataAt(f: OpenFile, offset: bigint): { start: bigint; end: bigint } | null | number {
    if (!f.noDataAt) {
      try {
        const r = f.desc.dataAt(offset);
        return r.ok ? r.value ?? null : fail(r.error);
      } catch (e) {
        if (!(e instanceof CallError && e.status === "no-such-method")) throw e;
        f.noDataAt = true;
      }
    }
    const st = f.desc.stat();
    if (!st.ok) return fail(st.error);
    return offset >= st.value.size ? -E.NXIO : { start: offset, end: st.value.size };
  }

  /** FALLOC_FL_PUNCH_HOLE: 0 or an error, EOPNOTSUPP where the filing system keeps no holes. */
  #punch(f: OpenFile, offset: bigint, len: bigint): number {
    try {
      const r = f.desc.punchHole(offset, len);
      return r.ok ? 0 : fail(r.error);
    } catch (e) {
      if (!(e instanceof CallError && e.status === "no-such-method")) throw e;
      return -E.OPNOTSUPP;
    }
  }

  /** `len` bytes of zeros at `at` (or the position, which moves past them) without writing any: past the end by the file's size, before it by a hole. False if it cannot be done so. */
  #leaveHole(f: OpenFile, at: bigint | null, len: bigint): boolean {
    if (f.flags & O.APPEND || this.#kind(f) !== "regular") return false;
    const st = f.desc.stat(), now = at === null ? f.desc.seek(0n, "cur") : null;
    if (!st.ok || (now && !now.ok)) return false;
    const from = at ?? now!.value!, end = from + len;
    if (from < st.value.size && this.#punch(f, from, len) !== 0) return false;
    if (end > st.value.size && !f.desc.setSize(end).ok) return false;
    return at !== null || f.desc.seek(end, "set").ok;
  }

  /**
   * Reads a regular file at `offset` into memory at `ptr`, in one call and with the position untouched (`read-at`).
   * Seeking, reading and seeking back are three calls that another process sharing the open file (a fork's child)
   * can come between, taking the wrong bytes. A short read ends it, unless `whole` (a mapping: only the end of the file does). Null where the object has no such call (remembered), or is no regular
   * file: the caller then does it that way.
   */
  #readAtOffset(f: OpenFile, ptr: number, len: number, offset: bigint, whole = false): number | null {
    if (f.noReadAt || f.sock || f.dsp || f.events || this.#kind(f) !== "regular") return null;
    if (offset < 0n) return -E.INVAL;
    let got = 0;
    while (got < len) {
      const want = Math.min(FILE_CHUNK, len - got);
      let r;
      try {
        r = f.desc.readAt(offset + BigInt(got), want);
      } catch (e) {
        if (!(e instanceof CallError && e.status === "no-such-method")) throw e;
        f.noReadAt = true;
        return got > 0 ? got : null;
      }
      if (!r.ok) return got > 0 ? got : fail(r.error);
      this.#bytes(ptr + got, r.value.length).set(r.value);
      got += r.value.length;
      if (whole ? r.value.length === 0 : r.value.length < want) break;
    }
    return got;
  }

  /**
   * Writes memory at `ptr` to a regular file at `offset`, in one call and with the position untouched (`write-at`), for the
   * reason `#readAtOffset` reads so. On a file opened for appending the filing system writes at the end, as Linux's pwrite
   * does (the seek, write and seek back this replaces did the same). Null where the object has no such call (remembered), or
   * is no regular file: the caller then does it that way.
   */
  #writeAtOffset(f: OpenFile, ptr: number, len: number, offset: bigint): number | null {
    if (f.noWriteAt || f.sock || f.unix || f.dsp || f.events || this.#kind(f) !== "regular") return null;
    if (offset < 0n) return -E.INVAL;
    let done = 0;
    while (done < len) {
      let r;
      try {
        r = f.desc.writeAt(offset + BigInt(done), this.#bytes(ptr + done, Math.min(CHUNK, len - done)).slice());
      } catch (e) {
        if (!(e instanceof CallError && e.status === "no-such-method")) throw e;
        f.noWriteAt = true;
        return done > 0 ? done : null;
      }
      if (!r.ok) return done > 0 ? done : fail(r.error);
      if (r.value === 0) break;
      done += r.value;
    }
    return done;
  }

  /** Reads or writes at an offset without moving the file position, as pread and pwrite do. */
  #positioned(fd: number, lo: number, hi: number, io: () => number): number {
    const entry = this.#fds.get(fd);
    if (!entry) return -E.BADF;
    if (entry.file.sock || entry.file.dsp) return -E.SPIPE;
    const before = entry.file.desc.seek(0n, "cur");
    if (!before.ok) return fail(before.error);
    const moved = entry.file.desc.seek((BigInt(hi) << 32n) | BigInt(lo >>> 0), "set");
    if (!moved.ok) return fail(moved.error);
    const n = io();
    entry.file.desc.seek(before.value, "set");
    return n;
  }

  #writeStatx(ptr: number, s: FsStat, rdev?: bigint): void {
    this.#bytes(ptr, 256).fill(0);
    const v = this.#view();
    const sec = s.mtimeNs / 1_000_000_000n;
    const nsec = Number(s.mtimeNs % 1_000_000_000n);
    // STATX_BASIC_STATS, and STATX_BTIME where the filing system knows when the file was made.
    v.setUint32(ptr, s.btimeNs === undefined ? 0x7ff : 0xfff, true);
    v.setUint32(ptr + 4, 4096, true);
    v.setUint32(ptr + 16, s.nlink, true);
    // Root's, or the user's, by where it is.
    const root = rootOwns(s.dev, s.kind, rdev);
    v.setUint32(ptr + 20, root ? 0 : this.#userId, true); // uid
    // (A group's directory of the image is that group's: its gid is the device's minor.)
    v.setUint32(ptr + 24, root ? groupOfDev(s.dev) ?? 0 : this.#groupId, true); // gid
    v.setUint16(ptr + 28, S_IF[s.kind] | (s.mode & 0o7777), true);
    v.setBigUint64(ptr + 32, s.ino, true);
    v.setBigUint64(ptr + 40, s.size, true);
    if (rdev !== undefined) {
      v.setUint32(ptr + 128, Number(rdev >> 32n), true); // stx_rdev_major
      v.setUint32(ptr + 132, Number(rdev & 0xffffffffn), true); // stx_rdev_minor
    }
    v.setUint32(ptr + 136, Number(s.dev >> 32n), true); // stx_dev_major
    v.setUint32(ptr + 140, Number(s.dev & 0xffffffffn), true); // stx_dev_minor
    // (The blocks a file holds where its filing system says, a file with holes holding fewer; else its size's.)
    v.setBigUint64(ptr + 48, s.blocks ?? (s.size + 511n) / 512n, true);
    // atime, btime, ctime, mtime (a filing system that keeps no change time: the modification time).
    v.setBigInt64(ptr + 112, sec, true);
    v.setUint32(ptr + 120, nsec, true);
    const other = (at: number, ns: bigint | undefined) => {
      v.setBigInt64(ptr + at, ns === undefined ? sec : ns / 1_000_000_000n, true);
      v.setUint32(ptr + at + 8, ns === undefined ? nsec : Number(ns % 1_000_000_000n), true);
    };
    other(64, s.atimeNs);
    if (s.btimeNs !== undefined) other(80, s.btimeNs);
    other(96, s.ctimeNs);
  }

  /**
   * Writes a struct statfs as our musl lays it out on wasm32 (sizeof 88): f_type and f_bsize
   * are 32 bits; the counts f_blocks, f_bfree, f_bavail, f_files, f_ffree are 64, from offset
   * 8; then f_fsid (two ints), f_namelen, f_frsize, f_flags (32 bits each). `size` is the
   * length musl says its struct has.
   */
  #writeStatfs(ptr: number, size: number, s: FsFsStat): number {
    this.#bytes(ptr, size).fill(0);
    const v = this.#view();
    const put32 = (at: number, n: number) => { if (at + 4 <= size) v.setUint32(ptr + at, n >>> 0, true); };
    const put64 = (at: number, n: bigint) => { if (at + 8 <= size) v.setBigUint64(ptr + at, n, true); };
    put32(0, STATFS_MAGIC[s.fsType] ?? 0);
    put32(4, s.blockSize);
    put64(8, s.blocks);
    put64(16, s.free);
    put64(24, s.available);
    put64(32, s.files);
    put64(40, s.filesFree);
    put32(48, Number(s.dev & 0xffffffffn));
    put32(52, Number(s.dev >> 32n));
    put32(56, s.nameMax);
    put32(60, s.blockSize);
    put32(64, (s.readOnly ? ST_RDONLY : 0) | ST_NOSUID);
    return 0;
  }

  #statfs(pathPtr: number, size: number, ptr: number): number {
    const where = this.#at(AT_FDCWD, this.#cstring(pathPtr));
    if (typeof where === "number") return where;
    const opened = where.dir.openAt(where.rel, FsOpenFlags.read, 0);
    if (!opened.ok) return fail(opened.error);
    const r = opened.value.statFs();
    opened.value.drop();
    return r.ok ? this.#writeStatfs(ptr, size, r.value) : fail(r.error);
  }

  #fstatfs(fd: number, size: number, ptr: number): number {
    const entry = this.#fds.get(fd);
    if (!entry) return -E.BADF;
    if (entry.file.sock || entry.file.dsp) return -E.NOSYS;
    const r = entry.file.desc.statFs();
    return r.ok ? this.#writeStatfs(ptr, size, r.value) : fail(r.error);
  }

  #statx(dirfd: number, pathPtr: number, flags: number, ptr: number): number {
    const path = this.#cstring(pathPtr);
    // (A trailing slash follows a link whatever the flags say.)
    if (path.length > 1 && path.endsWith("/")) flags &= ~AT_SYMLINK_NOFOLLOW;
    let s: Result<FsStat, FsErrno>;
    let fd = -1;
    // The device a character device stands for (st_rdev): asked only for one (fs 0.4.0's device-number).
    let rdev: (() => Result<bigint, FsErrno>) | null = null;
    if (path === "" && flags & AT_EMPTY_PATH) fd = dirfd;
    else {
      const where = this.#at(dirfd, path, (flags & AT_SYMLINK_NOFOLLOW) === 0);
      if (typeof where === "number") return where;
      const link = where.abs ? this.#link(where.abs) : null;
      if (link && link !== "fd-dir" && flags & AT_SYMLINK_NOFOLLOW) {
        // lstat of what Linux has as a symbolic link: it is one, and its size is its length.
        this.#writeStatx(ptr, { kind: "symlink", size: BigInt(utf8.encode(link.text).length), mtimeNs: this.#since(), mode: 0o777, ino: 0n, dev: PROC_DEV, nlink: 1 });
        return 0;
      }
      // /proc/self/fd/N for something with no path (a pipe, a terminal) is that open file itself.
      if (link && link !== "fd-dir" && link.fd !== undefined && !link.follow) fd = link.fd;
      else {
        s = this.#statWhere(where, (flags & AT_SYMLINK_NOFOLLOW) === 0);
        rdev = link && link !== "fd-dir" && link.fd !== undefined ? () => this.#deviceNumber(link.fd!) : () => where.dir.deviceNumberAt(where.rel);
      }
      // "name/" must be a directory.
      if (fd < 0 && s!.ok && s!.value.kind !== "directory" && path.length > 1 && path.endsWith("/")) return -E.NOTDIR;
    }
    if (fd >= 0) {
      const entry = this.#fds.get(fd);
      if (!entry) return -E.BADF;
      if (entry.file.sock || entry.file.unix) {
        // A socket: S_IFSOCK, read and write for everyone.
        this.#writeStatx(ptr, { kind: "unknown", size: 0n, mtimeNs: BigInt(Date.now()) * 1_000_000n, mode: 0o777, ino: BigInt(Math.max(0, (entry.file.desc as unknown as { handle: number }).handle)), dev: 0n, nlink: 1 });
        this.#view().setUint16(ptr + 28, 0o140777, true);
        return 0;
      }
      if (entry.file.dsp) s = ok({ kind: "character-device", size: 0n, mtimeNs: BigInt(Date.now()) * 1_000_000n, mode: 0o666, ino: 9n, dev: 3n, nlink: 1 });
      else {
        s = entry.file.desc.stat();
        if (s.ok) { entry.file.seen = { dev: s.value.dev, ino: s.value.ino, size: s.value.size }; entry.file.kind ??= s.value.kind; }
      }
      rdev = () => this.#deviceNumber(fd);
    }
    if (!s!.ok) return fail(s!.error);
    const number = s!.value.kind === "character-device" && rdev ? optionalCall(rdev, () => err("notsup" as FsErrno)) : null;
    this.#writeStatx(ptr, s!.value, number?.ok ? number.value : undefined);
    return 0;
  }

  /** The device an open character device stands for (/dev/dsp is the personality's own: 14:3). */
  #deviceNumber(fd: number): Result<bigint, FsErrno> {
    const f = this.#fds.get(fd)?.file;
    if (!f || f.sock || f.unix) return err("notsup");
    if (f.dsp) return ok((14n << 32n) | 3n);
    return f.desc.deviceNumber();
  }

  /**
   * access(): whether this process may read, write or execute (search) what it has the stat
   * of. Every process runs as the user of OSSys, who owns every file but root's:
   * the owner's bits decide for theirs, the others' for root's (the user is in none of root's
   * groups), as Linux decides. Writing to a read-only filing system (the image) is EROFS; that is
   * asked of the filing system once for each device.
   */
  #permits(st: FsStat, mode: number, where: { dir: FsDescriptor; rel: string }): number {
    const W_OK = 2;
    if (mode === 0) return 0;
    const refused = mode & ~userBits(st.mode, st.dev, st.kind, undefined, this.#groups);
    if (refused && !(refused === 1 && this.#runsUnmarked(st, where))) return -E.ACCES;
    if (mode & W_OK && st.kind !== "character-device") {
      // Where FileSwitch would refuse to change it by this path (a read-only mount; a read-only part of a confined
      // program's reach), its stat says so (fs 0.10.0), as an open for writing would answer; else the filing system's own
      // answer, kept by device.
      if (st.readOnly) return -E.ROFS;
      let readOnly = this.#readOnly.get(st.dev);
      if (readOnly === undefined) {
        const opened = where.dir.openAt(where.rel, st.kind === "directory" ? FsOpenFlags.read | FsOpenFlags.directory : FsOpenFlags.read, 0);
        const fs = opened.ok ? opened.value.statFs() : null;
        if (opened.ok) opened.value.drop();
        readOnly = fs?.ok ? fs.value.readOnly : false;
        if (fs?.ok) this.#readOnly.set(st.dev, readOnly);
      }
      if (readOnly) return -E.ROFS;
    }
    return 0;
  }

  /**
   * Whether a regular file the user may read, with no execute bit, may still be run: one that begins "#!" or
   * "\0asm" (a script, a program), or one a personality recognises (an emulator's program: what the personalities'
   * table says, as a start would ask), on a filing system that keeps no modes from one session to the next (a Dropbox,
   * a host folder: CloudFS, HostFS), where what was made runnable in an earlier session (a venv's bin/pip, a
   * script in ~/bin, a program apt installed) reads 0644 now. Asked only when the bits refuse, so it costs nothing
   * elsewhere. (A personality not the user's, or turned off, still recognises its files: the start then says why not.)
   */
  #runsUnmarked(st: FsStat, where: { dir: FsDescriptor; rel: string }): boolean {
    if (st.kind !== "regular" || !(userBits(st.mode, st.dev, st.kind, undefined, this.#groups) & 4) || this.#modeless.get(st.dev) === false) return false;
    const opened = where.dir.openAt(where.rel, FsOpenFlags.read, 0);
    if (!opened.ok) return false;
    try {
      let modeless = this.#modeless.get(st.dev);
      if (modeless === undefined) {
        const fs = opened.value.statFs();
        if (!fs.ok) return false;
        modeless = MODELESS.has(fs.value.fsType);
        this.#modeless.set(st.dev, modeless);
      }
      if (!modeless) return false;
      const head = opened.value.read(256);
      if (!head.ok) return false;
      const h = head.value;
      return (h[0] === 0x23 && h[1] === 0x21) || (h.length >= 4 && h[0] === 0 && h[1] === 0x61 && h[2] === 0x73 && h[3] === 0x6d) || this.#recognised(where.rel, h) !== null;
    } finally { opened.value.drop(); }
  }

  /** What stat (or, not following a link at the end, lstat) says of a path found by `#at`: /proc/self/fd is a directory of this process's own making. */
  #statWhere(where: Where, follow = true): Result<FsStat, FsErrno> {
    const link = where.abs ? this.#link(where.abs) : null;
    if (link === "fd-dir") return ok({ kind: "directory", size: 0n, mtimeNs: this.#since(), mode: 0o500, ino: BigInt(this.#o.pid) * 256n + 1n, dev: PROC_DEV, nlink: 1 });
    const own = link === null && where.abs ? this.#ownFile(where.abs) : null;
    if (own) return ok(own.stat);
    // /proc/self/fd/N (or /dev/stdin) for something with no path, a pipe or a terminal, is that open file.
    if (link && link.fd !== undefined && !link.follow) {
      const f = this.#fds.get(link.fd)!.file;
      return f.sock || f.dsp ? ok({ kind: "character-device", size: 0n, mtimeNs: 0n, mode: 0o666, ino: 0n, dev: 0n, nlink: 1 }) : f.desc.stat();
    }
    return follow ? where.dir.statAt(where.rel) : optionalCall(() => where.dir.lstatAt(where.rel), () => where.dir.statAt(where.rel));
  }

  /** readlink: a link in the file tree, or one of those in /proc that this process answers for itself. */
  #readlinkat(dirfd: number, pathPtr: number, buf: number, size: number): number { return this.#readlink(dirfd, this.#cstring(pathPtr), buf, size); }
  #readlink(dirfd: number, path: string, buf: number, size: number): number {
    if (path === "") {
      // The link an O_PATH|O_NOFOLLOW descriptor is open on; anything else is not a link (EINVAL).
      const f = this.#fds.get(dirfd)?.file;
      if (!f) return dirfd === AT_FDCWD ? -E.NOENT : -E.BADF;
      if (f.kind !== "symlink" || f.path === null) return -E.INVAL;
      return this.#readlink(AT_FDCWD, f.path, buf, size);
    }
    const where = this.#at(dirfd, path, false);
    if (typeof where === "number") return where;
    if (size <= 0) return -E.INVAL;
    const link = where.abs ? this.#link(where.abs) : null;
    let text: string;
    if (link && link !== "fd-dir") text = link.text;
    else {
      // (Something that is there and is not a link is EINVAL.)
      const r = optionalCall(() => where.dir.readLinkAt(where.rel), () => { const st = this.#statWhere(where); return st.ok ? err("inval") : st; });
      if (!r.ok) return fail(r.error);
      text = r.value.target;
    }
    const bytes = utf8.encode(text).subarray(0, size);
    this.#bytes(buf, bytes.length).set(bytes);
    return bytes.length;
  }

  /** symlink: a link holding `target`, made at the path. */
  #symlinkat(targetPtr: number, dirfd: number, pathPtr: number): number {
    const target = this.#cstring(targetPtr);
    if (target === "") return -E.NOENT;
    if (target.length >= 4096) return -E.NAMETOOLONG;
    const where = this.#at(dirfd, this.#cstring(pathPtr), false);
    if (typeof where === "number") return where;
    const r = optionalCall(() => where.dir.symlinkAt(target, where.rel), () => err("perm"));
    return r.ok ? 0 : fail(r.error);
  }

  /** link: a second name (a hard link), on the same filing system. A link at the old path is linked itself unless AT_SYMLINK_FOLLOW. */
  #linkat(olddirfd: number, oldPtr: number, newdirfd: number, newPtr: number, flags: number): number {
    if (flags & ~(AT_SYMLINK_FOLLOW | AT_EMPTY_PATH)) return -E.INVAL;
    const oldPath = this.#cstring(oldPtr);
    let from: string | null;
    if (oldPath === "" && flags & AT_EMPTY_PATH) {
      // The open file itself, by the name it has (a file with none cannot be given one here).
      const entry = this.#fds.get(olddirfd);
      if (!entry) return -E.BADF;
      if (entry.file.path === null) return -E.NOENT;
      from = entry.file.path.slice(1) || ".";
    } else {
      const where = this.#at(olddirfd, oldPath, false);
      if (typeof where === "number") return where;
      from = where.full;
    }
    const to = this.#at(newdirfd, this.#cstring(newPtr), false);
    if (typeof to === "number") return to;
    if (from === null || to.full === null) return -E.XDEV;
    if (flags & AT_SYMLINK_FOLLOW) {
      const real = optionalCall(() => this.#o.root.realPathAt(from!), () => ok(`/${from}`));
      if (!real.ok) return fail(real.error);
      from = real.value.slice(1) || ".";
    }
    const r = optionalCall(() => this.#o.root.linkAt(from!, to.full!), () => err("perm"));
    return r.ok ? 0 : fail(r.error);
  }

  #getdents(fd: number, ptr: number, len: number): number {
    const entry = this.#fds.get(fd);
    if (!entry) return -E.BADF;
    const f = entry.file;
    if (f.sock || f.dsp) return -E.NOTDIR;
    if (!f.listing) {
      const r = f.desc.readDir();
      if (!r.ok) return fail(r.error);
      f.listing = [{ name: ".", kind: "directory", ino: 1n }, { name: "..", kind: "directory", ino: 1n }, ...r.value];
      if (f.cursor > f.listing.length) f.cursor = f.listing.length;
    }
    const v = this.#view();
    let used = 0;
    while (f.cursor < f.listing.length) {
      const e = f.listing[f.cursor]!;
      const name = utf8.encode(e.name);
      const reclen = (19 + name.length + 1 + 7) & ~7;
      if (used + reclen > len) return used > 0 ? used : -E.INVAL;
      const at = ptr + used;
      this.#bytes(at, reclen).fill(0);
      v.setBigUint64(at, e.ino || BigInt(f.cursor + 1), true);
      v.setBigInt64(at + 8, BigInt(f.cursor + 1), true);
      v.setUint16(at + 16, reclen, true);
      v.setUint8(at + 18, DT[e.kind]);
      this.#bytes(at + 19, name.length).set(name);
      used += reclen;
      f.cursor++;
    }
    return used;
  }

  #fcntl(fd: number, cmd: number, arg: number): number {
    const entry = this.#fds.get(fd);
    if (!entry) return -E.BADF;
    switch (cmd) {
      case F.DUPFD:
      case F.DUPFD_CLOEXEC: {
        if (arg < 0 || arg >= this.#fdLimit()) return -E.INVAL;
        const nfd = this.#newFd(arg);
        if (nfd < 0) return nfd;
        entry.file.refs++;
        this.#fds.set(nfd, { file: entry.file, cloexec: cmd === F.DUPFD_CLOEXEC });
        return nfd;
      }
      case F.GETFD: return entry.cloexec ? 1 : 0;
      case F.SETFD: entry.cloexec = (arg & 1) !== 0; return 0;
      case F.GETFL: return entry.file.flags;
      // (The access mode and O_SYNC cannot be changed after opening.)
      case F.SETFL: {
        const was = entry.file.flags & O.NONBLOCK;
        entry.file.flags = (entry.file.flags & (3 | O.SYNC)) | (arg & (O.APPEND | O.NONBLOCK));
        this.#anonBlocking(entry.file, was);
        return 0;
      }
      // The owner of the file for SIGIO, and the signal: kept and reported, though no SIGIO is sent (there is no O_ASYNC).
      case F.SETOWN: entry.file.owner = arg; return 0;
      case F.GETOWN: return entry.file.owner ?? 0;
      case F.SETSIG: if (arg < 0 || arg > 64) return -E.INVAL; entry.file.ioSignal = arg; return 0;
      case F.GETSIG: return entry.file.ioSignal ?? 0;
      // A pipe's size, rounded as Linux rounds it: a page at least, else a power of two; past 1 MiB EPERM (nobody is privileged).
      case F.GETPIPE_SZ: case F.SETPIPE_SZ: {
        if (this.#kind(entry.file) !== "fifo" || entry.file.anon) return -E.BADF;
        const want = arg >>> 0, size = want <= PIPE_BUF ? PIPE_BUF : 2 ** Math.ceil(Math.log2(want));
        if (cmd === F.SETPIPE_SZ && size > 1 << 20) return want > 2 ** 31 ? -E.INVAL : -E.PERM;
        const r = optionalCall(() => (cmd === F.SETPIPE_SZ ? entry.file.desc.setPipeCapacity(size) : entry.file.desc.pipeCapacity()), () => ok(PIPE_SIZE));
        return r.ok ? r.value : fail(r.error);
      }
      case F.GETLK: case F.SETLK: case F.SETLKW: case F.OFD_GETLK: case F.OFD_SETLK: case F.OFD_SETLKW: return this.#recordLock(entry.file, cmd, arg);
      default: return -E.INVAL;
    }
  }

  // ---- Advisory locks ------------------------------------------------------------------------
  //
  // FileSwitch keeps them, for every filing system, by the file's device and inode (ossys:fs/locks).
  // An owner is a handle: one per open file (flock, OFD
  // locks), shared over fork and dup, and one per process (record locks), kept across exec and not
  // inherited by fork. The kernel drops an owner when its last handle goes, however the process
  // ended, and its locks go with it. Nothing here touches a file nobody has locked: the record
  // locks' release on close is made only while the process holds some.

  /** Whether an open file can be locked: sockets, sound and the made-up directories have nothing to lock by (as before, they are granted). */
  #lockable(f: OpenFile): boolean { return !f.sock && !f.dsp && !f.unix && !f.virtual; }

  /** The open file's lock owner (flock and OFD locks), made when first wanted. Null if FileSwitch keeps no locks. */
  #fileOwner(f: OpenFile): FsLockOwner | null {
    if (!f.lock) {
      const locks = this.#o.locks?.();
      if (!locks) return null;
      f.lock = locks.newOwner(false);
    }
    return f.lock;
  }

  /** The process's own lock owner (record locks), made when first wanted. */
  #processOwner(): FsLockOwner | null {
    if (!this.#recordOwner) {
      const locks = this.#o.locks?.();
      if (!locks) return null;
      this.#recordOwner = locks.newOwner(true);
    }
    return this.#recordOwner;
  }

  /**
   * A lock call that may wait (`wait`): FileSwitch holds it until the lock is granted. The interval
   * timer and timer_create's cut the wait short so that they go off on time (and SIGALRM can end
   * it, the old way of putting a limit on a lock wait). A number is an errno; null means the lock
   * is not kept (a pipe, or no FileSwitch), and is taken as granted, as before.
   */
  #lockWait<T>(call: (timeoutMs: number) => Result<T, FsLockError>, wait: boolean): { value: T } | number | null {
    for (;;) {
      const until = wait ? this.#nextWake() : 0;
      const ms = !wait ? 0 : until === Infinity ? -1 : Math.min(MOST_MS, Math.max(1, Math.ceil(until - performance.now())));
      let r: Result<T, FsLockError>;
      try { r = call(ms); } catch (e) { if (e instanceof CallError) return null; throw e; }
      if (r.ok) return { value: r.value };
      if (r.error === "invalid") return null;
      if (r.error === "intr") return -E.INTR;
      if (r.error === "deadlock") return -EDEADLK;
      if (!wait) return -E.AGAIN;
      if (this.#sleepUntil(performance.now()) < 0) return -E.INTR; // a timer's moment: it goes off
    }
  }

  /** flock: LOCK_SH, LOCK_EX or LOCK_UN on the open file, LOCK_NB not to wait (EWOULDBLOCK). */
  #flock(fd: number, op: number): number {
    const entry = this.#fds.get(fd);
    if (!entry) return -E.BADF;
    const what = op & ~4;
    const type = what === 1 ? "shared" : what === 2 ? "exclusive" : what === 8 ? "unlocked" : null;
    if (!type) return -E.INVAL;
    const f = entry.file;
    if (!this.#lockable(f) || (type === "unlocked" && !f.lock)) return 0;
    const owner = this.#fileOwner(f);
    if (!owner) return 0;
    const r = this.#lockWait((ms) => owner.flock(f.desc, type, ms), (op & 4) === 0);
    return typeof r === "number" ? r : 0;
  }

  /**
   * fcntl's record locks: F_GETLK, F_SETLK, F_SETLKW (the process's) and F_OFD_GETLK, F_OFD_SETLK,
   * F_OFD_SETLKW (the open file's). A struct flock here is l_type and l_whence (16 bits each), then
   * l_start and l_len (64 bits, at 8 and 16), then l_pid (at 24).
   */
  #recordLock(f: OpenFile, cmd: number, ptr: number): number {
    const v = this.#view();
    const ofd = cmd >= F.OFD_GETLK, get = cmd === F.GETLK || cmd === F.OFD_GETLK, wait = cmd === F.SETLKW || cmd === F.OFD_SETLKW;
    const F_UNLCK = 2;
    const type = (["shared", "exclusive", "unlocked"] as const)[v.getInt16(ptr, true)];
    const whence = v.getInt16(ptr + 2, true);
    let start = v.getBigInt64(ptr + 8, true), len = v.getBigInt64(ptr + 16, true);
    if (!type || (get && type === "unlocked") || (ofd && v.getInt32(ptr + 24, true) !== 0)) return -E.INVAL;
    const access = f.flags & 3;
    if (!get && ((type === "shared" && access === O.WRONLY) || (type === "exclusive" && access === 0))) return -E.BADF;
    const unheld = () => { v.setInt16(ptr, F_UNLCK, true); return 0; };
    if (!this.#lockable(f)) return get ? unheld() : 0;
    // Where the range starts: from the start, the current position or the end of the file.
    if (whence === 1 || whence === 2) {
      const r = whence === 1 ? f.desc.seek(0n, "cur") : f.desc.stat();
      if (!r.ok) return fail(r.error);
      start += typeof r.value === "bigint" ? r.value : r.value.size;
    } else if (whence !== 0) return -E.INVAL;
    // A negative length runs back from the start.
    if (len < 0n) { start += len; len = -len; }
    if (start < 0n) return -E.INVAL;
    if (len > 0n && start + len - 1n > OFF_MAX) return -EOVERFLOW;
    const owner = ofd ? this.#fileOwner(f) : this.#processOwner();
    if (!owner) return get ? unheld() : 0;
    if (get) {
      let r: Result<{ type: string; start: bigint; len: bigint; pid: number } | undefined, FsLockError>;
      try { r = owner.test(f.desc, type, start, len); } catch (e) { if (e instanceof CallError) return unheld(); throw e; }
      if (!r.ok || !r.value) return unheld();
      v.setInt16(ptr, r.value.type === "shared" ? 0 : 1, true);
      v.setInt16(ptr + 2, 0, true);
      v.setBigInt64(ptr + 8, r.value.start, true);
      v.setBigInt64(ptr + 16, r.value.len, true);
      v.setInt32(ptr + 24, r.value.pid, true);
      return 0;
    }
    const r = this.#lockWait((ms) => owner.lock(f.desc, type, start, len, ms), wait);
    if (typeof r === "number") return r;
    if (r && !ofd) this.#recordFiles = r.value;
    return 0;
  }

  /** The process's record locks on what `f` is open on go: it closed a descriptor on it. */
  #releaseRecords(f: OpenFile): void {
    if (!this.#recordOwner || !this.#lockable(f)) return;
    try {
      const r = this.#recordOwner.release(f.desc);
      if (r.ok) this.#recordFiles = r.value;
    } catch { /* (FileSwitch has gone) */ }
  }

  // ---- Sound: /dev/dsp ---------------------------------------------------------------------
  //
  // /dev/dsp is the classic OSS device: open it, say what the samples are with ioctl (they start as
  // 8000 Hz, one channel, unsigned 8-bit), write them. It is made here, not by DevFS (which only
  // names it): the file is a stream of the Audio module (ossys:audio/output), the way a socket
  // is a socket of the Net module, and the ioctls become calls on it. A change of rate,
  // channels or format makes a new stream (what was written plays out first).

  /** Calls the Audio module, turning a failed call (the module has gone) into ENODEV. */
  #sound<T>(call: () => T): T | number {
    try {
      return call();
    } catch (e) {
      if (e instanceof CallError) return -E.NODEV;
      throw e;
    }
  }

  #dspStream(audio: AudioOutput, rate: number, channels: number, fmt: DspFormat): AudioStream | number {
    const r = this.#sound(() => audio.openOutput(rate, channels, fmt === "s32le" || fmt === "s24le" ? "f32le" : fmt));
    if (typeof r === "number") return r;
    return r.ok ? r.value : -AUDIO_ERRNO[r.error];
  }

  #openDsp(oflags: number): number {
    if (this.#newFd() < 0) return -E.MFILE;
    // (Only for playing: there is no recording.)
    if ((oflags & 3) === 0) return -E.NODEV;
    const audio = this.#sound(() => this.#o.audio?.() ?? null);
    if (typeof audio === "number" || !audio) return -E.NODEV;
    const s = this.#dspStream(audio, 8000, 1, "u8");
    if (typeof s === "number") return s;
    const file = this.#open(s as unknown as FsDescriptor, oflags & KEPT_FLAGS, "character-device", "/dev/dsp");
    file.dsp = { s, rate: 8000, channels: 1, fmt: "u8" };
    const fd = this.#lowestFd();
    this.#fds.set(fd, { file, cloexec: (oflags & O.CLOEXEC) !== 0 });
    return fd;
  }

  /**
   * What SETFRAGMENT holds the buffered sound to (null: the device's whole buffer, as before it is asked), in the
   * device's bytes, and the room left within it. At least 20 ms, so that a small ask does not underrun; at most the
   * device's buffer.
   */
  #dspHeld(d: Dsp): { limit: number; room: number } | number | null {
    if (!d.frag) return null;
    // (The device's buffer, asked once a stream.)
    if (d.buffer === undefined) {
      const info = this.#sound(() => d.s.info());
      if (typeof info === "number") return info;
      d.buffer = info.bufferBytes;
    }
    const space = this.#sound(() => d.s.space());
    if (space < 0) return space;
    const frame = d.channels * (d.fmt === "u8" ? 1 : d.fmt === "s16le" ? 2 : 4);
    const limit = Math.min(d.buffer, Math.max(Math.ceil(d.rate / 50) * frame, d.frag * d.frags!));
    return { limit, room: limit - (d.buffer - space) };
  }

  #dspWrite(f: OpenFile, ptr: number, len: number): number {
    const d = f.dsp!;
    const nonblocking = (f.flags & O.NONBLOCK) !== 0;
    let done = 0;
    while (done < len) {
      let size = Math.min(SOCKET_CHUNK, len - done);
      // (Held to what SETFRAGMENT asked for: a blocking write waits while that much is buffered, as OSS's does.)
      const held = this.#dspHeld(d);
      if (typeof held === "number") return done > 0 ? done : held;
      if (held && held.room <= 0) {
        if (nonblocking) { if (done === 0) return -E.AGAIN; break; }
        // (Until about a fragment has played.)
        const frame = d.channels * (d.fmt === "u8" ? 1 : d.fmt === "s16le" ? 2 : 4);
        const r = this.#sleepUntil(performance.now() + Math.max(1, (Math.min(d.frag!, held.limit) / frame / d.rate) * 1000));
        if (r < 0) return done > 0 ? done : r;
        continue;
      }
      if (held) size = Math.min(size, held.room);
      let piece = this.#bytes(ptr + done, size).slice();
      if (d.fmt === "s32le" || d.fmt === "s24le") {
        // (32-bit integers become f32le, four bytes each: the counts stay the program's. A last part of a sample is not played.)
        const words = piece.length >> 2;
        if (words === 0) { done = len; break; }
        const src = new DataView(piece.buffer, piece.byteOffset, words * 4), out = new Float32Array(words);
        if (d.fmt === "s32le") for (let i = 0; i < words; i++) out[i] = src.getInt32(i * 4, true) / 2147483648;
        else for (let i = 0; i < words; i++) out[i] = (src.getInt32(i * 4, true) << 8 >> 8) / 8388608;
        piece = new Uint8Array(out.buffer);
      }
      const r = this.#sound(() => d.s.write(piece, nonblocking));
      if (typeof r === "number") return done > 0 ? done : r;
      if (!r.ok) return done > 0 ? done : -AUDIO_ERRNO[r.error];
      if (r.value === 0) break;
      done += r.value;
    }
    d.written = (d.written ?? 0) + done;
    return done;
  }

  /** Gives the device another rate, channel count or format: a new stream, after what is written has played. */
  #dspConfigure(f: OpenFile, change: { rate?: number; channels?: number; fmt?: DspFormat }): number {
    const d = f.dsp!;
    const rate = change.rate ?? d.rate, channels = change.channels ?? d.channels, fmt = change.fmt ?? d.fmt;
    if (rate === d.rate && channels === d.channels && fmt === d.fmt) return 0;
    const audio = this.#sound(() => this.#o.audio?.() ?? null);
    if (typeof audio === "number" || !audio) return -E.NODEV;
    const wait = this.#sound(() => d.s.drain());
    if (typeof wait === "number") return wait;
    const s = this.#dspStream(audio, rate, channels, fmt);
    if (typeof s === "number") return s;
    const old = d.s;
    f.dsp = { s, rate, channels, fmt, ...(d.frag ? { frag: d.frag, frags: d.frags } : {}) };
    f.desc = s as unknown as FsDescriptor;
    this.#sound(() => old.drop());
    return 0;
  }

  #dspIoctl(f: OpenFile, request: number, arg: number): number {
    const d = f.dsp!;
    const v = this.#view();
    const given = () => v.getInt32(arg, true);
    const put = (n: number) => { v.setInt32(arg, n, true); return 0; };
    const frame = d.channels * (d.fmt === "u8" ? 1 : d.fmt === "s16le" ? 2 : 4);
    const afmt = (fmt: DspFormat) => (fmt === "u8" ? AFMT.U8 : fmt === "s32le" ? AFMT.S32_LE : fmt === "s24le" ? AFMT.S24_LE : AFMT.S16_LE);
    // (A fragment is a quarter of the buffer, in whole frames; or what SETFRAGMENT asked for, the buffer held to so many.)
    const sizes = () => {
      const held = this.#dspHeld(d);
      if (typeof held === "number") return held;
      // (The asked fragments, made larger where the floor or smaller where the device's buffer moved the hold: so many of them.)
      if (held) return { total: held.limit, space: Math.max(0, held.room), queued: held.limit - held.room, fragment: Math.max(frame, Math.floor(held.limit / d.frags! / frame) * frame) };
      const info = this.#sound(() => d.s.info());
      if (typeof info === "number") return info;
      // (A space is never negative; an error is.)
      const space = this.#sound(() => d.s.space());
      if (space < 0) return space;
      const fragment = Math.max(frame, Math.floor(info.bufferBytes / 4 / frame) * frame);
      return { total: info.bufferBytes, space, queued: info.bufferBytes - space, fragment };
    };
    switch (request >>> 0) {
      case DSP.RESET: { const r = this.#sound(() => d.s.flush()); return typeof r === "number" ? r : 0; }
      case DSP.SYNC: { const r = this.#sound(() => d.s.drain()); return typeof r === "number" ? r : r.ok ? 0 : -AUDIO_ERRNO[r.error]; }
      // (Playing starts with the first write: a trigger is accepted and means nothing.)
      case DSP.POST: case DSP.SETTRIGGER: return 0;
      case DSP.SETFRAGMENT: {
        // 0xMMMMSSSS: at most MMMM fragments of 2^SSSS bytes (16 bytes to 64 KiB, at least two), which then hold what is
        // buffered to so much (a blocking write waits, a non-blocking one is short; poll waits for room within it), and
        // are what GETBLKSIZE and GETOSPACE say. A sound program asks it for low latency (SDL's driver: two fragments).
        const asked = given();
        d.frag = 2 ** Math.min(16, Math.max(4, asked & 0xffff));
        d.frags = Math.max(2, (asked >>> 16) & 0x7fff);
        return put(asked);
      }
      // (Asked for a subdivision: the device has its own fragments, and says so with GETBLKSIZE.)
      case DSP.SUBDIVIDE: return put(given());
      case DSP.NONBLOCK: f.flags |= O.NONBLOCK; return 0;
      case DSP.SPEED: {
        // The nearest rate the device does, written back.
        const rate = Math.min(96000, Math.max(8000, given()));
        const r = this.#dspConfigure(f, { rate });
        return r < 0 ? r : put(rate);
      }
      case DSP.STEREO: {
        const r = this.#dspConfigure(f, { channels: given() ? 2 : 1 });
        return r < 0 ? r : put(f.dsp!.channels - 1);
      }
      case DSP.CHANNELS: {
        const r = this.#dspConfigure(f, { channels: given() >= 2 ? 2 : 1 });
        return r < 0 ? r : put(f.dsp!.channels);
      }
      case DSP.SETFMT: {
        const asked = given();
        const fmt = asked === AFMT.U8 ? "u8" : asked === AFMT.S16_LE ? "s16le" : asked === AFMT.S32_LE ? "s32le" : asked === AFMT.S24_LE ? "s24le" : null;
        const r = fmt ? this.#dspConfigure(f, { fmt }) : 0;
        // What the device is set to, which is not what was asked for if it cannot do that (or AFMT_QUERY).
        return r < 0 ? r : put(afmt(f.dsp!.fmt));
      }
      case DSP.GETFMTS: return put(AFMT.U8 | AFMT.S16_LE | AFMT.S32_LE | AFMT.S24_LE);
      case DSP.READ_RATE: return put(d.rate);
      case DSP.READ_CHANNELS: return put(d.channels);
      case DSP.READ_BITS: return put(d.fmt === "u8" ? 8 : d.fmt === "s16le" ? 16 : d.fmt === "s24le" ? 24 : 32);
      case DSP.GETCAPS: return put(DSP_CAPS);
      case DSP.GETBLKSIZE: { const z = sizes(); return typeof z === "number" ? z : put(z.fragment); }
      case DSP.GETOSPACE: {
        // audio_buf_info: fragments (free), fragstotal, fragsize, bytes (free).
        const z = sizes();
        if (typeof z === "number") return z;
        v.setInt32(arg, Math.floor(z.space / z.fragment), true);
        v.setInt32(arg + 4, Math.floor(z.total / z.fragment), true);
        v.setInt32(arg + 8, z.fragment, true);
        v.setInt32(arg + 12, z.space, true);
        return 0;
      }
      case DSP.GETOPTR: {
        // count_info: bytes played since the stream began, fragments played since the last ask, and the position in the buffer.
        const z = sizes();
        if (typeof z === "number") return z;
        const played = Math.max(0, (d.written ?? 0) - (z.total - z.space));
        const blocks = Math.floor(played / z.fragment);
        v.setInt32(arg, played | 0, true);
        v.setInt32(arg + 4, blocks - (d.blocks ?? 0), true);
        v.setInt32(arg + 8, played % z.total, true);
        d.blocks = blocks;
        return 0;
      }
      case DSP.GETODELAY: { const z = sizes(); return typeof z === "number" ? z : put(z.queued); }
      default: return -E.NOTTY;
    }
  }

  // ---- Sockets ------------------------------------------------------------------------------
  //
  // A socket is a handle on a socket of the Net module (ossys:net/network), kept in the table
  // of open files like any other. read and write are receive and send.

  #sockOf(fd: number): Sock | number {
    const entry = this.#fds.get(fd);
    if (!entry) return -E.BADF;
    return entry.file.sock ?? -E.NOTSOCK;
  }

  /** Calls the Net module, turning a failed call (the module has gone) into ENETDOWN. */
  #net<T>(call: () => T): T | number {
    try {
      return call();
    } catch (e) {
      if (e instanceof CallError) return -E.NETDOWN;
      throw e;
    }
  }

  /** Whether this thread has ever had each of the Net module's interfaces: without one now, the network is down, not absent. */
  #netHad = { net: false, local: false };

  /**
   * Calls one of the Net module's interfaces (`net`: ossys:net/network, `local`: ossys:net/local).
   * Null if the module is not loaded and never was. A handle that is a dead instance's (the module
   * died and was loaded again: `revoked`) is looked up again, once, and the call made
   * again on the new one: the first was never carried out. ENETDOWN while the module is away.
   * (With threads each thread looks up for itself; the lookup is a kernel call like any other.)
   */
  #viaNet<K extends "net" | "local", T>(which: K, call: (i: K extends "net" ? NetNetwork : NetLocal) => T): T | number | null {
    type I = K extends "net" ? NetNetwork : NetLocal;
    const get = (again: boolean): I | null => {
      try { return ((which === "net" ? this.#o.net?.(again) : this.#o.local?.(again)) ?? null) as I | null; } catch { return null; }
    };
    const had = this.#netHad;
    let i = get(false);
    if (!i) return had[which] ? -E.NETDOWN : null;
    had[which] = true;
    try {
      return call(i);
    } catch (e) {
      if (!(e instanceof CallError)) throw e;
      if (e.status !== "revoked" && e.status !== "bad-handle") return -E.NETDOWN;
    }
    i = get(true);
    return i ? this.#net(() => call(i)) : -E.NETDOWN;
  }

  #socket(domain: number, type: number, protocol: number): number {
    if (domain === AF_UNIX) return this.#unixSocket(type, protocol);
    if (domain === AF_NETLINK) return this.#netlinkSocket(type, protocol);
    if (domain !== AF_INET && domain !== AF_INET6) return -E.AFNOSUPPORT;
    const base = type & 0xf;
    if (type & ~(0xf | O.NONBLOCK | O.CLOEXEC)) return -E.INVAL;
    let kind: NetSocketKind;
    if (base === SOCK_STREAM && (protocol === 0 || protocol === IPPROTO_TCP)) kind = "stream";
    else if (base === SOCK_DGRAM && (protocol === 0 || protocol === 17)) kind = "datagram";
    else if (base === SOCK_DGRAM && protocol === (domain === AF_INET ? 1 : 58)) kind = "icmp";
    else if (base === SOCK_RAW) return -E.PERM; // raw sockets need a privilege no program has here
    else if (base === SOCK_STREAM || base === SOCK_DGRAM) return -E.PROTONOSUPPORT;
    else return -E.SOCKTNOSUPPORT;
    if (this.#newFd() < 0) return -E.MFILE;
    const r = this.#viaNet("net", (net) => net.createSocket(domain === AF_INET6, kind));
    if (r === null) return -E.AFNOSUPPORT; // no Net module: no networking
    if (typeof r === "number") return r;
    // An ICMP socket refused is EACCES, as Linux says when ping sockets are not allowed.
    if (!r.ok) return kind === "icmp" ? -E.ACCES : netFail(r.error);
    const file = this.#open(r.value as unknown as FsDescriptor, O.RDWR | (type & O.NONBLOCK), "socket", null);
    file.sock = { s: r.value, family: domain, type: base, protocol: protocol || (base === SOCK_STREAM ? IPPROTO_TCP : 17), recvTtl: false, kept: new Map() };
    const fd = this.#lowestFd();
    this.#fds.set(fd, { file, cloexec: (type & O.CLOEXEC) !== 0 });
    return fd;
  }

  /** socket(AF_NETLINK): NETLINK_ROUTE only, raw or datagram (see Netlink). */
  #netlinkSocket(type: number, protocol: number): number {
    if (type & ~(0xf | O.NONBLOCK | O.CLOEXEC)) return -E.INVAL;
    if ((type & 0xf) !== SOCK_RAW && (type & 0xf) !== SOCK_DGRAM) return -E.SOCKTNOSUPPORT;
    if (protocol !== 0) return -E.PROTONOSUPPORT;
    const fd = this.#newFd();
    if (fd < 0) return -E.MFILE;
    const nl: Netlink = { replies: [], port: this.#o.pid };
    return this.#install(fd, { cloexec: (type & O.CLOEXEC) !== 0, file: { ...this.#open(netlinkDesc(nl), O.RDWR | (type & O.NONBLOCK), "socket", null), virtual: true, netlink: nl } });
  }

  /** The socket calls on a netlink socket: sends answered at once, receives of those answers; its address is struct sockaddr_nl. */
  #netlinkCall(n: number, nl: Netlink, b: number, c: number, d: number, e: number, f: number): number {
    const v = this.#view();
    const putAddr = (addr: number, lenPtr: number, port: number) => {
      if (!addr || !lenPtr) return;
      const out = new Uint8Array(12), ov = new DataView(out.buffer);
      ov.setUint16(0, AF_NETLINK, true); ov.setUint32(4, port, true);
      const n2 = Math.min(v.getUint32(lenPtr, true), 12);
      this.#bytes(addr, n2).set(out.subarray(0, n2));
      v.setUint32(lenPtr, 12, true);
    };
    const take = (flags: number): Uint8Array | number => {
      const r = flags & MSG.PEEK ? nl.replies[0] : nl.replies.shift();
      return r ?? -E.AGAIN;
    };
    switch (n) {
      case SYS.bind: case SYS.connect: return b && c >= 2 && v.getUint16(b, true) === AF_NETLINK ? 0 : -E.INVAL;
      case SYS.getsockname: putAddr(b, c, nl.port); return 0;
      case SYS.getpeername: putAddr(b, c, 0); return 0;
      case SYS.sendto: return netlinkReply(nl, this.#bytes(b, c).slice());
      case SYS.sendmsg: return netlinkReply(nl, concat(this.#msg(b).iov.map((io) => this.#bytes(io.ptr, io.len))));
      case SYS.recvfrom: {
        if (nl.mq && !nl.replies.length) { const w = this.#netlinkNotified(nl); if (w < 0) return w; }
        const r = take(d);
        if (typeof r === "number") return r;
        this.#bytes(b, Math.min(c, r.length)).set(r.subarray(0, c));
        putAddr(e, f, 0);
        return d & MSG.TRUNC ? r.length : Math.min(c, r.length);
      }
      case SYS.recvmsg: {
        const m = this.#msg(b);
        const total = m.iov.reduce((s2, io) => s2 + io.len, 0);
        if (nl.mq && !nl.replies.length) { const w = this.#netlinkNotified(nl); if (w < 0) return w; }
        const r = take(c);
        if (typeof r === "number") return r;
        let at = 0;
        for (const io of m.iov) { const k = Math.min(io.len, r.length - at); if (k <= 0) break; this.#bytes(io.ptr, k).set(r.subarray(at, at + k)); at += k; }
        if (m.name) putAddr(m.name, b + 4, 0); else v.setUint32(b + 4, 0, true);
        v.setUint32(b + 20, 0, true);
        v.setInt32(b + 24, r.length > total ? MSG.TRUNC : 0, true);
        return c & MSG.TRUNC ? r.length : Math.min(total, r.length);
      }
      case SYS.setsockopt: return 0;
      case SYS.getsockopt: return -E.NOPROTOOPT;
      case SYS.shutdown: return 0;
      default: return -E.OPNOTSUPP;
    }
  }

  /**
   * The SIOCGIF* ioctls, on any socket (musl's if_nametoindex opens an AF_UNIX one), from INTERFACES. struct ifreq on
   * wasm32: the name (16 bytes), then a union of 16 (a sockaddr, an int, a short).
   */
  #ifIoctl(request: number, arg: number): number {
    const v = this.#view();
    const SIOC = { GIFNAME: 0x8910, GIFCONF: 0x8912, GIFFLAGS: 0x8913, GIFADDR: 0x8915, GIFNETMASK: 0x891b, GIFMTU: 0x8921, GIFINDEX: 0x8933 };
    if (request === SIOC.GIFCONF) {
      // struct ifconf { int len; char *buf }: one ifreq per IPv4 address; a null buffer asks only for the length.
      const list = IF_ADDRESSES.filter((a) => a.family === AF_INET);
      const room = v.getInt32(arg, true), buf = v.getUint32(arg + 4, true);
      if (!buf) { v.setInt32(arg, list.length * 32, true); return 0; }
      let n = 0;
      for (const a of list) {
        if ((n + 1) * 32 > room) break;
        const req = this.#bytes(buf + n * 32, 32);
        req.fill(0);
        req.set(new TextEncoder().encode(INTERFACES.find((i) => i.index === a.index)!.name));
        v.setUint16(buf + n * 32 + 16, AF_INET, true);
        req.set(a.address, 20);
        n++;
      }
      v.setInt32(arg, n * 32, true);
      return 0;
    }
    if (!Object.values(SIOC).includes(request)) return -E.NOTTY;
    if (request === SIOC.GIFNAME) {
      const i = INTERFACES.find((x) => x.index === v.getInt32(arg + 16, true));
      if (!i) return -E.NODEV;
      const name = this.#bytes(arg, 16);
      name.fill(0);
      name.set(new TextEncoder().encode(i.name));
      return 0;
    }
    const raw = this.#bytes(arg, 16);
    const end = raw.indexOf(0);
    const i = INTERFACES.find((x) => x.name === new TextDecoder().decode(raw.subarray(0, end < 0 ? 16 : end)));
    if (!i) return -E.NODEV;
    const field = this.#bytes(arg + 16, 16);
    switch (request) {
      case SIOC.GIFINDEX: v.setInt32(arg + 16, i.index, true); return 0;
      case SIOC.GIFFLAGS: v.setUint16(arg + 16, i.flags, true); return 0;
      case SIOC.GIFMTU: v.setInt32(arg + 16, i.mtu, true); return 0;
      default: {
        const a = IF_ADDRESSES.find((x) => x.index === i.index && x.family === AF_INET);
        if (!a) return -E.ADDRNOTAVAIL;
        field.fill(0);
        v.setUint16(arg + 16, AF_INET, true);
        if (request === SIOC.GIFADDR) field.set(a.address, 4);
        else field.set([0, 1, 2, 3].map((k) => (0xff << (8 - Math.min(8, Math.max(0, a.prefix - k * 8)))) & 0xff), 4);
        return 0;
      }
    }
  }

  /** A socket address from the program's memory: sockaddr_in or sockaddr_in6 (or AF_UNSPEC). */
  #sockaddr(ptr: number, len: number, sock: Sock): { ip: Uint8Array; port: number } | number {
    if (!ptr || len < 2) return -E.INVAL;
    const v = this.#view();
    const family = v.getUint16(ptr, true);
    if (family === 0) return { ip: new Uint8Array(sock.family === AF_INET6 ? 16 : 4), port: 0 };
    if (family !== sock.family) return -E.AFNOSUPPORT;
    if (family === AF_INET) return len < 16 ? -E.INVAL : { ip: this.#bytes(ptr + 4, 4).slice(), port: v.getUint16(ptr + 2, false) };
    return len < 24 ? -E.INVAL : { ip: this.#bytes(ptr + 8, 16).slice(), port: v.getUint16(ptr + 2, false) };
  }

  /** Writes a socket address (as the socket's family) where the program asked, with its length. */
  #putSockaddr(ptr: number, lenPtr: number, sock: Sock, addr: { ip: Uint8Array; port: number }): void {
    if (!ptr || !lenPtr) return;
    const v = this.#view();
    const room = v.getUint32(lenPtr, true);
    const out = new Uint8Array(sock.family === AF_INET6 ? 28 : 16);
    const o = new DataView(out.buffer);
    o.setUint16(0, sock.family, true);
    o.setUint16(2, addr.port, false);
    if (sock.family === AF_INET) out.set(addr.ip.length === 4 ? addr.ip : addr.ip.subarray(12), 4);
    else if (addr.ip.length === 16) out.set(addr.ip, 8);
    else out.set([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, ...addr.ip], 8);
    this.#bytes(ptr, Math.min(room, out.length)).set(out.subarray(0, Math.min(room, out.length)));
    v.setUint32(lenPtr, out.length, true);
  }

  #nonblocking(fd: number, flags: number): boolean {
    return (this.#fds.get(fd)!.file.flags & O.NONBLOCK) !== 0 || (flags & MSG.DONTWAIT) !== 0;
  }

  /** Sends `data` (to `to`, for a datagram socket): all of it, unless the socket does not wait. */
  #sockSend(fd: number, sock: Sock, data: Uint8Array, flags: number, to: { ip: Uint8Array; port: number } | null): number {
    if (sock.ws) return this.#wsSend(fd, sock.ws, data, sock.ws.binary, (flags & MSG.MORE) !== 0, flags);
    const nonblocking = this.#nonblocking(fd, flags);
    const pipe = (e: NetError) => {
      // As writing to a pipe nobody reads: SIGPIPE, unless MSG_NOSIGNAL.
      if (e === "pipe" && !(flags & MSG.NOSIGNAL)) this.#o.process.kill(this.#o.pid, 13);
      return netFail(e);
    };
    if (sock.type !== SOCK_STREAM) {
      if (data.length > 65507) return -E.MSGSIZE;
      const r = this.#net(() => (to ? sock.s.sendTo(data.slice(), to, nonblocking) : sock.s.send(data.slice(), nonblocking)));
      return typeof r === "number" ? r : r.ok ? r.value : netFail(r.error);
    }
    let done = 0;
    while (done < data.length || data.length === 0) {
      const piece = data.slice(done, done + SOCKET_CHUNK);
      const r = this.#net(() => sock.s.send(piece, nonblocking));
      if (typeof r === "number") return done > 0 ? done : r;
      if (!r.ok) return done > 0 ? done : pipe(r.error);
      done += r.value;
      if (data.length === 0 || (r.value < piece.length && nonblocking)) break;
    }
    return done;
  }

  /** Receives up to `len` bytes. */
  #sockReceive(fd: number, sock: Sock, len: number, flags: number): { data: Uint8Array; size: number; from: { ip: Uint8Array; port: number } | null; ttl: number; eor?: boolean } | number {
    if (sock.ws) {
      const r = this.#wsReceive(fd, sock.ws, len, flags);
      if (typeof r === "number") return r;
      return r ? { data: r.data, size: r.data.length, from: null, ttl: 0, eor: !r.more } : { data: new Uint8Array(0), size: 0, from: null, ttl: 0 };
    }
    if (this.#nextWake() !== Infinity && !this.#nonblocking(fd, flags)) {
      // The interval timer is running: wait where it can cut the wait short.
      const ready = this.#awaitReady([{ fd, in: true, out: false }], -1);
      if (typeof ready === "number") return ready;
    }
    const want = Math.min(len, SOCKET_CHUNK);
    const rflags = (flags & MSG.PEEK ? NetReceiveFlags.peek : 0) | (this.#nonblocking(fd, flags) ? NetReceiveFlags.dontWait : 0);
    if (sock.type === SOCK_STREAM) {
      const parts: Uint8Array[] = [];
      let got = 0;
      for (;;) {
        const r = this.#net(() => sock.s.receive(want - got, got > 0 && !(flags & MSG.WAITALL) ? rflags | NetReceiveFlags.dontWait : rflags));
        if (typeof r === "number") return got > 0 ? { data: concat(parts), size: got, from: null, ttl: 0 } : r;
        if (!r.ok) {
          if (got > 0) break;
          return netFail(r.error);
        }
        parts.push(r.value);
        got += r.value.length;
        // MSG_WAITALL waits for all of it (or the end); otherwise what there is will do.
        if (r.value.length === 0 || got >= want || !(flags & MSG.WAITALL) || flags & MSG.PEEK) break;
      }
      const data = concat(parts);
      return { data, size: data.length, from: null, ttl: 0 };
    }
    const r = this.#net(() => sock.s.receiveFrom(want, rflags));
    if (typeof r === "number") return r;
    if (!r.ok) return netFail(r.error);
    return { data: r.value.data, size: r.value.size, from: r.value.sender, ttl: r.value.ttl };
  }

  #recvfrom(fd: number, buf: number, len: number, flags: number, addr: number, addrLen: number): number {
    const sock = this.#sockOf(fd);
    if (typeof sock === "number") return sock;
    const r = this.#sockReceive(fd, sock, len, flags);
    if (typeof r === "number") return r;
    this.#bytes(buf, r.data.length).set(r.data);
    if (r.from) this.#putSockaddr(addr, addrLen, sock, r.from);
    else if (addrLen) this.#view().setUint32(addrLen, 0, true);
    return flags & MSG.TRUNC && sock.type !== SOCK_STREAM ? r.size : r.data.length;
  }

  #sendto(fd: number, buf: number, len: number, flags: number, addr: number, addrLen: number): number {
    const sock = this.#sockOf(fd);
    if (typeof sock === "number") return sock;
    let to: { ip: Uint8Array; port: number } | null = null;
    if (addr && sock.type !== SOCK_STREAM) {
      const a = this.#sockaddr(addr, addrLen, sock);
      if (typeof a === "number") return a;
      to = a;
    }
    return this.#sockSend(fd, sock, this.#bytes(buf, len), flags, to);
  }

  /** struct msghdr on wasm32: name, namelen, iov, iovlen, control, controllen, flags; four bytes each. */
  #msg(ptr: number) {
    const v = this.#view();
    return { name: v.getUint32(ptr, true), nameLen: v.getUint32(ptr + 4, true), iov: this.#iovecs(v.getUint32(ptr + 8, true), v.getInt32(ptr + 12, true)), control: v.getUint32(ptr + 16, true), controlLen: v.getUint32(ptr + 20, true) };
  }

  #sendmsg(fd: number, ptr: number, flags: number): number {
    const sock = this.#sockOf(fd);
    if (typeof sock === "number") return sock;
    const m = this.#msg(ptr);
    let to: { ip: Uint8Array; port: number } | null = null;
    if (m.name && sock.type !== SOCK_STREAM) {
      const a = this.#sockaddr(m.name, m.nameLen, sock);
      if (typeof a === "number") return a;
      to = a;
    }
    // (Gathered into one piece: a datagram must go as one, and a stream does not mind.)
    const data = concat(m.iov.map((io) => this.#bytes(io.ptr, io.len)));
    return this.#sockSend(fd, sock, data, flags, to);
  }

  #recvmsg(fd: number, ptr: number, flags: number): number {
    const sock = this.#sockOf(fd);
    if (typeof sock === "number") return sock;
    const m = this.#msg(ptr);
    const total = m.iov.reduce((n, io) => n + io.len, 0);
    const r = this.#sockReceive(fd, sock, total, flags);
    if (typeof r === "number") return r;
    let at = 0;
    for (const io of m.iov) {
      const n = Math.min(io.len, r.data.length - at);
      if (n <= 0) break;
      this.#bytes(io.ptr, n).set(r.data.subarray(at, at + n));
      at += n;
    }
    const v = this.#view();
    if (m.name && r.from) this.#putSockaddr(m.name, ptr + 4, sock, r.from);
    else v.setUint32(ptr + 4, 0, true);
    // Control messages: only the time-to-live (IP_RECVTTL), as struct cmsghdr { len, level, type } and an int.
    let control = 0;
    if (sock.recvTtl && r.ttl && m.control && m.controlLen >= 16) {
      v.setUint32(m.control, 16, true);
      v.setInt32(m.control + 4, IPPROTO_IP, true);
      v.setInt32(m.control + 8, 2, true); // IP_TTL
      v.setInt32(m.control + 12, r.ttl, true);
      control = 16;
    }
    v.setUint32(ptr + 20, control, true);
    v.setInt32(ptr + 24, (r.size > r.data.length ? MSG.TRUNC : 0) | (r.eor ? MSG.EOR : 0), true);
    return flags & MSG.TRUNC && sock.type !== SOCK_STREAM ? r.size : r.data.length;
  }

  // ---- WebSockets as descriptors ------------------------------------------------------------
  //
  // A WebSocket of the Net module made a descriptor by OSSys's own call (SYS_RARE.ossys_websocket;
  // packages/c/include/ossys/websocket.h), opened by it or adopted from a handle the program holds. It is a socket
  // (`sock`, SOCK_SEQPACKET) whose object is the WebSocket, so poll, select, epoll, dup, fork, exec and close treat it
  // as one with nothing more asked of them. A read is one receive: the next message or a piece of it, never parts of
  // two (recvmsg sets MSG_EOR at a message's end, and WS.RECV says text or binary); 0 at the close, after all that
  // came before it. A write is one whole message (MSG_MORE: a piece, the rest following), text or binary as chosen.

  #websocket(op: number, a: number, b: number, c: number, d: number, e: number): number {
    if (op === WS.OPEN || op === WS.ADOPT) {
      const flags = op === WS.OPEN ? e : b;
      if (flags & ~(WS_FLAG.BINARY | O.NONBLOCK | O.CLOEXEC)) return -E.INVAL;
      const fd = this.#newFd();
      if (fd < 0) return fd;
      let w: NetWebsocket;
      if (op === WS.OPEN) {
        if (!a) return -E.FAULT;
        const url = this.#cstring(a);
        // Subprotocols separated by commas; headers one to a line, "Name: value".
        const protocols = b ? this.#cstring(b).split(",").map((p) => p.trim()).filter((p) => p) : [];
        const headers: NetHttpHeader[] = [];
        for (const line of c ? this.#cstring(c).split("\n") : []) {
          const l = line.replace(/\r$/, "");
          if (!l.trim()) continue;
          const colon = l.indexOf(":");
          if (colon <= 0) return -E.INVAL;
          headers.push({ name: l.slice(0, colon).trim(), value: l.slice(colon + 1).trim() });
        }
        const r = this.#viaNet("net", (net) => net.websocketOpen(url, protocols, headers, Math.max(0, d)));
        if (r === null) return -E.NETDOWN;
        if (typeof r === "number") return r;
        if (!r.ok) return netFail(r.error);
        w = r.value;
      } else {
        if (!this.#o.wrapWebsocket) return -E.NOSYS;
        // (A handle already behind a descriptor is that descriptor's.)
        for (const x of this.#fds.values()) if ((x.file.desc as unknown as { handle: number }).handle === a) return -E.BUSY;
        w = this.#o.wrapWebsocket(a);
        try { w.info(); } catch (x) {
          if (x instanceof CallError) return -E.BADF;
          throw x;
        }
      }
      // (Its kind is known: a WebSocket has no stat to ask.)
      const file = this.#open(w as unknown as FsDescriptor, O.RDWR | (flags & O.NONBLOCK), "socket", null);
      file.sock = { s: w as unknown as NetSocket, family: AF_INET, type: SOCK_SEQPACKET, protocol: 0, recvTtl: false, kept: new Map(), ws: { w, binary: (flags & WS_FLAG.BINARY) !== 0 } };
      return this.#install(fd, { file, cloexec: (flags & O.CLOEXEC) !== 0 });
    }
    const sock = this.#sockOf(a);
    if (typeof sock === "number") return sock;
    if (!sock.ws) return -E.INVAL;
    switch (op) {
      case WS.RECV: {
        const r = this.#wsReceive(a, sock.ws, c, 0);
        if (typeof r === "number") return r;
        if (r) this.#bytes(b, r.data.length).set(r.data);
        if (d) this.#view().setInt32(d, r ? (r.binary ? WS_FLAG.BINARY : 0) | (r.more ? WS_FLAG.MORE : 0) : WS_FLAG.CLOSED, true);
        return r ? r.data.length : 0;
      }
      case WS.SEND: return this.#wsSend(a, sock.ws, this.#bytes(b, c), (d & WS_FLAG.BINARY) !== 0, (d & WS_FLAG.MORE) !== 0, 0);
      case WS.CLOSE: {
        const r = this.#net(() => sock.ws!.w.startClose(b, c ? this.#cstring(c) : ""));
        return typeof r === "number" ? r : r.ok ? 0 : netFail(r.error);
      }
      default: return -E.INVAL;
    }
  }

  /** The next message or piece of one on a WebSocket's descriptor (at most `len` bytes): null once it has closed. */
  #wsReceive(fd: number, ws: NonNullable<Sock["ws"]>, len: number, flags: number): { data: Uint8Array; binary: boolean; more: boolean } | null | number {
    if (flags & MSG.PEEK) return -E.OPNOTSUPP;
    const wait = !this.#nonblocking(fd, flags);
    if (wait && this.#nextWake() !== Infinity) {
      // The interval timer is running: wait where it can cut the wait short.
      const ready = this.#awaitReady([{ fd, in: true, out: false }], -1);
      if (typeof ready === "number") return ready;
    }
    if (len <= 0) return { data: new Uint8Array(0), binary: false, more: true };
    const r = this.#net(() => ws.w.receive(Math.min(len, SOCKET_CHUNK), wait ? -1 : 0));
    if (typeof r === "number") return r;
    if (!r.ok) return netFail(r.error);
    return r.value ?? null;
  }

  /** Sends `data` on a WebSocket's descriptor as one message (`more`: a piece of one, the rest following); a large one goes in pieces. */
  #wsSend(fd: number, ws: NonNullable<Sock["ws"]>, data: Uint8Array, binary: boolean, more: boolean, flags: number): number {
    const wait = !this.#nonblocking(fd, flags);
    let at = 0;
    do {
      const piece = data.slice(at, at + WS_PIECE);
      const last = at + piece.length >= data.length;
      // (Only the first piece can wait for room: the rest of a message begun is always taken.)
      const r = this.#net(() => ws.w.send(piece, binary, more || !last, wait ? -1 : 0));
      if (typeof r === "number") return at > 0 ? at : r;
      if (!r.ok) {
        if (at > 0) return at;
        // As writing to a pipe nobody reads: SIGPIPE, unless MSG_NOSIGNAL.
        if (r.error === "pipe" && !(flags & MSG.NOSIGNAL)) this.#o.process.kill(this.#o.pid, 13);
        return netFail(r.error);
      }
      at += piece.length;
    } while (at < data.length);
    return data.length;
  }

  #setsockopt(fd: number, level: number, name: number, ptr: number, len: number): number {
    const sock = this.#sockOf(fd);
    if (typeof sock === "number") return sock;
    if (!ptr && len) return -E.FAULT;
    const v = this.#view();
    const int = len >= 4 ? v.getInt32(ptr, true) : len >= 1 ? this.#bytes(ptr, 1)[0]! : 0;
    let option: NetSocketOption | null = null;
    let value = BigInt(int);
    if (level === SOL_SOCKET && SOCKET_OPTIONS[name]) {
      option = SOCKET_OPTIONS[name]!;
      if (name === 20 || name === 21) value = BigInt(v.getInt32(ptr, true)) * 1_000_000n + BigInt(v.getInt32(ptr + 4, true));
      else if (name === 66 || name === 67) { if (len < 16) return -E.INVAL; value = v.getBigInt64(ptr, true) * 1_000_000n + v.getBigInt64(ptr + 8, true); }
      else if (name === 13) value = len >= 8 && v.getInt32(ptr, true) ? BigInt(v.getInt32(ptr + 4, true)) : 0n;
    } else if (level === IPPROTO_TCP && name === 1) option = "no-delay";
    else if ((level === IPPROTO_IP && name === 2) || (level === 41 && name === 16)) option = "ttl";
    else if (level === IPPROTO_IP && name === 12) sock.recvTtl = int !== 0;
    else if (![SOL_SOCKET, IPPROTO_IP, IPPROTO_TCP, 17, 41, 255].includes(level)) return -E.NOPROTOOPT;
    if (option && !sock.ws) {
      if (value < 0n) return -E.INVAL;
      const r = this.#net(() => sock.s.setOption(option, value));
      if (typeof r === "number") return r;
      if (!r.ok) return netFail(r.error);
    }
    // Options that change nothing here are kept, so that reading one back gives what was set.
    sock.kept.set(`${level}:${name}`, int);
    return 0;
  }

  #getsockopt(fd: number, level: number, name: number, ptr: number, lenPtr: number): number {
    const sock = this.#sockOf(fd);
    if (typeof sock === "number") return sock;
    if (!ptr || !lenPtr) return -E.FAULT;
    const v = this.#view();
    const room = v.getUint32(lenPtr, true);
    const put = (bytes: Uint8Array) => {
      this.#bytes(ptr, Math.min(room, bytes.length)).set(bytes.subarray(0, Math.min(room, bytes.length)));
      v.setUint32(lenPtr, Math.min(room, bytes.length), true);
      return 0;
    };
    const int = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, n, true); return put(b); };
    const option = (o: NetSocketOption) => {
      if (sock.ws) return 0n; // (a WebSocket's options are kept here only: see below)
      const r = this.#net(() => sock.s.getOption(o));
      return typeof r === "number" ? 0n : r.ok ? r.value : 0n;
    };
    if (sock.ws && level === SOL_SOCKET && SOCKET_OPTIONS[name]) return int(sock.kept.get(`${level}:${name}`) ?? 0);
    if (level === SOL_SOCKET) {
      switch (name) {
        case 3: return int(sock.type); // SO_TYPE
        case 4: { // SO_ERROR: the waiting error, cleared by asking
          const e = sock.ws ? 0 : this.#net(() => sock.s.takeError());
          return int(typeof e === "number" ? -e : e ? NET_ERRNO[e] : 0);
        }
        case 38: return int(sock.protocol); // SO_PROTOCOL
        case 39: return int(sock.family); // SO_DOMAIN
        case 30: return int(0); // SO_ACCEPTCONN
      }
      const o = SOCKET_OPTIONS[name];
      if (o) {
        const value = option(o);
        if (name === 20 || name === 21 || name === 66 || name === 67) {
          const sec = value / 1_000_000n, usec = value % 1_000_000n;
          const b = new Uint8Array(name > 60 ? 16 : 8);
          const d = new DataView(b.buffer);
          if (name > 60) { d.setBigInt64(0, sec, true); d.setBigInt64(8, usec, true); } else { d.setInt32(0, Number(sec), true); d.setInt32(4, Number(usec), true); }
          return put(b);
        }
        if (name === 13) { const b = new Uint8Array(8); new DataView(b.buffer).setInt32(0, value ? 1 : 0, true); new DataView(b.buffer).setInt32(4, Number(value), true); return put(b); }
        return int(Number(value));
      }
    }
    if (level === IPPROTO_TCP && name === 1) return int(Number(option("no-delay")));
    if ((level === IPPROTO_IP && name === 2) || (level === 41 && name === 16)) return int(Number(option("ttl")));
    if (level === IPPROTO_IP && name === 12) return int(sock.recvTtl ? 1 : 0);
    const kept = sock.kept.get(`${level}:${name}`);
    if (kept !== undefined) return int(kept);
    if (level === IPPROTO_TCP && name === 2) return int(1460); // TCP_MAXSEG
    if (level === IPPROTO_IP && name === 14) return int(1500); // IP_MTU
    return [SOL_SOCKET, IPPROTO_IP, IPPROTO_TCP, 17, 41, 255].includes(level) ? int(0) : -E.NOPROTOOPT;
  }

  #sockCall(n: number, a: number, b: number, c: number, d: number, e: number, f: number): number {
    if (n !== SYS.socket && n !== SYS.socketpair && this.#fds.get(a)?.file.unix) return this.#unixCall(n, a, b, c, d, e, f);
    const nl = n !== SYS.socket && n !== SYS.socketpair ? this.#fds.get(a)?.file.netlink : undefined;
    if (nl) return this.#netlinkCall(n, nl, b, c, d, e, f);
    switch (n) {
      case SYS.socket: return this.#socket(a, b, c);
      case SYS.socketpair: return this.#socketpair(a, b, c, d);
      case SYS.listen: case SYS.accept: case SYS.accept4: {
        // Nothing outside OSSys connects in: a TCP socket listens on loopback only, as a Unix socket underneath.
        const sock = this.#sockOf(a);
        if (typeof sock === "number") return sock;
        if (sock.ws || sock.type !== SOCK_STREAM) return -E.OPNOTSUPP;
        return n === SYS.listen ? this.#tcpListen(a, sock, b) : -E.INVAL;
      }
      case SYS.bind: case SYS.connect: {
        const sock = this.#sockOf(a);
        if (typeof sock === "number") return sock;
        if (sock.ws) return n === SYS.connect ? -E.ISCONN : -E.INVAL;
        const addr = this.#sockaddr(b, c, sock);
        if (typeof addr === "number") return addr;
        // (The one test for loopback: at bind a port is chosen or checked, at connect a loopback address goes to a listener here.)
        let loopback = false;
        if (sock.type === SOCK_STREAM) {
          if (n === SYS.bind) {
            const port = this.#tcpPort(addr, !!sock.kept.get(V6ONLY));
            if (port < 0) return port;
            addr.port = port;
          } else if (staysHere(addr.ip, addr.port)) {
            const here = this.#tcpConnect(a, sock, addr);
            if (here !== null) return here;
            loopback = true;
          }
        }
        const r = this.#net(() => (n === SYS.bind ? sock.s.bind(addr) : sock.s.connect(addr, this.#nonblocking(a, 0))));
        // (Nobody listening on loopback, here or through a relay: refused, as on Linux, not a want of network.)
        if (loopback && typeof r !== "number" && !r.ok && ["network-down", "network-unreachable", "access"].includes(r.error)) return -E.CONNREFUSED;
        return typeof r === "number" ? r : r.ok ? 0 : netFail(r.error);
      }
      case SYS.getsockname: case SYS.getpeername: {
        const sock = this.#sockOf(a);
        if (typeof sock === "number") return sock;
        if (!b || !c) return -E.FAULT;
        if (sock.ws) return -E.OPNOTSUPP; // (a WebSocket's ends are its URL, which info() gives)
        const r = this.#net(() => (n === SYS.getsockname ? sock.s.localAddress() : sock.s.peerAddress()));
        if (typeof r === "number") return r;
        if (!r.ok) return netFail(r.error);
        this.#putSockaddr(b, c, sock, r.value);
        return 0;
      }
      case SYS.sendto: return this.#sendto(a, b, c, d, e, f);
      case SYS.recvfrom: return this.#recvfrom(a, b, c, d, e, f);
      case SYS.sendmsg: return this.#sendmsg(a, b, c);
      case SYS.recvmsg: return this.#recvmsg(a, b, c);
      case SYS.setsockopt: return this.#setsockopt(a, b, c, d, e);
      case SYS.getsockopt: return this.#getsockopt(a, b, c, d, e);
      case SYS.shutdown: {
        const sock = this.#sockOf(a);
        if (typeof sock === "number") return sock;
        if (b < 0 || b > 2) return -E.INVAL;
        // A WebSocket's sending side shut is its closing handshake (1000); its receiving side has nothing to shut.
        if (sock.ws) { if (b === 0) return 0; const c = this.#net(() => sock.ws!.w.startClose(1000, "")); return typeof c === "number" ? c : 0; }
        const r = this.#net(() => sock.s.shutdown(b !== 1, b !== 0));
        return typeof r === "number" ? r : r.ok ? 0 : netFail(r.error);
      }
      default: return -E.NOSYS;
    }
  }

  // ---- Loopback TCP ---------------------------------------------------------
  //
  // A TCP socket is the Net module's until it listens, or connects to a loopback address: then the Net module's socket
  // is let go and the descriptor becomes a Unix-domain stream socket underneath (listening, or one end of a pair), with
  // `unix.inet` its family, so reads, writes, poll, select, epoll, fork, exec and SCM_RIGHTS treat it as one. Its keys:
  // tcpListenKey and tcpConnectKeys above. bind only chooses or checks the port (and tells the Net module's socket, so
  // getsockname and a later connect elsewhere are as before); a port is held from listen to close.

  /** Whether a socket listens under any of `keys`: a connect of no kind (0) to it is `invalid` (EPROTOTYPE) before anything is made. */
  #tcpTaken(keys: string[]): boolean {
    for (const key of keys) {
      const r = this.#viaNet("local", (local) => local.connect(key, new Uint8Array(0), 0, false));
      if (r !== null && typeof r !== "number" && !r.ok && r.error === "invalid") return true;
    }
    return false;
  }

  /** The port a TCP socket's bind to `addr` takes: a free one from the ephemeral range for 0; EADDRINUSE if one is listened on there. */
  #tcpPort(addr: { ip: Uint8Array; port: number }, v6only: boolean): number {
    if (addr.port !== 0) return this.#tcpTaken(tcpClashes(tcpListenKey(addr.ip, addr.port, v6only), addr.port)) ? -E.ADDRINUSE : addr.port;
    for (let i = 0; i < 32; i++) {
      const port = ephemeralPort();
      if (!this.#tcpTaken(tcpClashes(tcpListenKey(addr.ip, port, v6only), port))) return port;
    }
    return -E.ADDRINUSE;
  }

  /** The descriptor's Net module socket is let go, and the open file is a loopback one on `desc` from now on. */
  #tcpBecome(fd: number, sock: Sock, desc: FsDescriptor, unix: Omit<Unix, "type" | "kept" | "inet">): void {
    const f = this.#fds.get(fd)!.file;
    const net = f.desc;
    f.desc = desc;
    f.sock = null;
    f.kind = "fifo";
    f.unix = { type: SOCK_STREAM, kept: sock.kept, inet: sock.family, ...unix };
    try { net.drop(); } catch { /* gone */ }
  }

  /** listen on a TCP socket: under its bound address (unbound: the any-address and a port from the ephemeral range). */
  #tcpListen(fd: number, sock: Sock, backlog: number): number {
    // (One connected through the Net module cannot listen, as on Linux.)
    const pa = this.#net(() => sock.s.peerAddress());
    if (typeof pa !== "number" && pa.ok) return -E.INVAL;
    const la = this.#net(() => sock.s.localAddress());
    if (typeof la === "number") return la;
    const at = la.ok ? la.value : { ip: new Uint8Array(sock.family === AF_INET6 ? 16 : 4), port: 0 };
    for (let i = 0; i < 32; i++) {
      const port = at.port || ephemeralPort();
      const name = inetBytes(sock.family, { ip: at.ip, port });
      const key = tcpListenKey(at.ip, port, !!sock.kept.get(V6ONLY));
      const r = this.#viaNet("local", (local) => local.listen(key, name, SOCK_STREAM, Math.max(0, backlog)));
      if (r === null) return -E.OPNOTSUPP;
      if (typeof r === "number") return r;
      if (!r.ok) {
        if (r.error === "address-in-use" && at.port === 0) continue;
        return netFail(r.error);
      }
      this.#tcpBecome(fd, sock, r.value, { state: "listening", name, key });
      return 0;
    }
    return -E.ADDRINUSE;
  }

  /**
   * connect on a TCP socket to a loopback address: to the listener under the first of its keys that has one. The
   * listener is told both ends (this socket's address, then the one connected to), for its accept to give getpeername
   * and getsockname. A non-blocking one says EINPROGRESS, as Linux's does, though connected. Null if no program here
   * listens there: the connection goes to the Net module as before (the relay helper on the computer may reach the
   * computer's own loopback; without it the Net module refuses at once).
   */
  #tcpConnect(fd: number, sock: Sock, to: { ip: Uint8Array; port: number }): number | null {
    const la = this.#net(() => sock.s.localAddress());
    if (typeof la === "number") return la;
    const v4 = unmapIp(to.ip).length === 4;
    const mine = la.ok && la.value.ip.some((b) => b !== 0) ? la.value.ip : v4 ? Uint8Array.of(127, 0, 0, 1) : Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1);
    const name = inetBytes(sock.family, { ip: mine, port: (la.ok && la.value.port) || ephemeralPort() });
    const peer = inetBytes(sock.family, to);
    const nonblocking = this.#nonblocking(fd, 0);
    for (const key of tcpConnectKeys(to.ip, to.port)) {
      const r = this.#viaNet("local", (local) => local.connect(key, concat([name, peer]), SOCK_STREAM, !nonblocking));
      if (r === null) return null;
      if (typeof r === "number") return r;
      if (!r.ok) {
        if (r.error === "connection-refused" || r.error === "invalid") continue;
        return netFail(r.error);
      }
      this.#tcpBecome(fd, sock, r.value.end, { state: "connected", name, peer, peerPid: r.value.peerPid });
      return nonblocking ? -E.INPROGRESS : 0;
    }
    return null;
  }

  /** Writes a loopback TCP socket's address (sockaddr bytes of either family) as `family`'s, with its length. */
  #putInet(ptr: number, lenPtr: number, family: number, name: Uint8Array | undefined): void {
    if (!ptr || !lenPtr) return;
    const out = inetBytes(family, name?.length ? inetParse(name) : { ip: new Uint8Array(4), port: 0 });
    const v = this.#view();
    const k = Math.min(v.getUint32(lenPtr, true), out.length);
    this.#bytes(ptr, k).set(out.subarray(0, k));
    v.setUint32(lenPtr, out.length, true);
  }

  // ---- Unix-domain sockets ------------------------------------------------------------------
  //
  // AF_UNIX sockets. A connected one is always one end of a socket pair made by the
  // kernel (packages/kernel/src/pipe.ts): socketpair makes both ends at once; connect gets one
  // from the Net module (ossys:net/local), whose listener queues the other for accept. read and
  // write work on them as on pipes (they are FIFOs to the kernel); the socket calls are answered
  // here. A socket not yet connected or listening has no handle at all (UNBOUND below); a
  // listening one is the Net module's listener, a descriptor with `accept` and `poll`. bind makes
  // the name in the file tree (MemFS keeps it as an inode), and the Net module knows the
  // listener by that inode; an abstract name (a leading NUL) is known by its bytes alone.
  // Handles travel with SCM_RIGHTS through the kernel's pairs (`send-with`, `receive-with`).

  #unixSocket(type: number, protocol: number): number {
    if (type & ~(0xf | O.NONBLOCK | O.CLOEXEC)) return -E.INVAL;
    const base = type & 0xf;
    if (base !== SOCK_STREAM && base !== SOCK_DGRAM && base !== SOCK_SEQPACKET) return -E.SOCKTNOSUPPORT;
    if (protocol !== 0 && protocol !== AF_UNIX) return -E.PROTONOSUPPORT;
    const fd = this.#newFd();
    if (fd < 0) return fd;
    const file = this.#open(UNBOUND, O.RDWR | (type & O.NONBLOCK), "fifo", null);
    file.unix = { type: base, kept: new Map(), state: "fresh" };
    this.#fds.set(fd, { file, cloexec: (type & O.CLOEXEC) !== 0 });
    return fd;
  }

  #socketpair(domain: number, type: number, protocol: number, sv: number): number {
    if (domain !== AF_UNIX) return domain === AF_INET || domain === AF_INET6 ? -E.OPNOTSUPP : -E.AFNOSUPPORT;
    if (type & ~(0xf | O.NONBLOCK | O.CLOEXEC)) return -E.INVAL;
    const base = type & 0xf;
    if (base !== SOCK_STREAM && base !== SOCK_DGRAM && base !== SOCK_SEQPACKET) return -E.SOCKTNOSUPPORT;
    if (protocol !== 0 && protocol !== AF_UNIX) return -E.PROTONOSUPPORT;
    if (!sv) return -E.FAULT;
    const first = this.#newFd();
    if (first < 0) return -E.MFILE;
    // (Both numbers must be free before either is taken.)
    const second = this.#newFd(first + 1);
    if (second < 0) return -E.MFILE;
    const [x, y] = this.#o.process.socketPair(base !== SOCK_STREAM);
    const fds = ([[first, x], [second, y]] as const).map(([fd, desc]) => {
      const file = this.#open(desc, O.RDWR | (type & O.NONBLOCK), "fifo", null);
      file.unix = { type: base, kept: new Map(), state: "pair" };
      return this.#install(fd, { file, cloexec: (type & O.CLOEXEC) !== 0 });
    });
    this.#view().setInt32(sv, fds[0]!, true);
    this.#view().setInt32(sv + 4, fds[1]!, true);
    return 0;
  }

  /**
   * A sockaddr_un from the program's memory: the bytes of sun_path that name it (a path and its
   * NUL, or a NUL and an abstract name), the path if it is one, and the key the Net module
   * knows a listener by for an abstract name. Null for an address of the family alone.
   */
  #unixAddress(ptr: number, len: number): { name: Uint8Array; path: string | null; key: string | null } | null | number {
    if (!ptr || len < 2 || len > 110) return -E.INVAL;
    if (this.#view().getUint16(ptr, true) !== AF_UNIX) return -E.INVAL;
    if (len === 2) return null;
    const raw = this.#bytes(ptr + 2, len - 2).slice();
    if (raw[0] === 0) return { name: raw, path: null, key: `@${String.fromCharCode(...raw.subarray(1))}` };
    const end = raw.indexOf(0);
    const path = raw.subarray(0, end < 0 ? raw.length : end);
    if (path.length === 0) return -E.INVAL;
    return { name: concat([path, new Uint8Array(1)]), path: text.decode(path), key: null };
  }

  /** Writes a sockaddr_un (unnamed if `name` is undefined or empty), with its length. */
  #putUnixAddress(ptr: number, lenPtr: number, name: Uint8Array | undefined): void {
    if (!ptr || !lenPtr) return;
    const v = this.#view();
    const out = new Uint8Array(2 + (name?.length ?? 0));
    new DataView(out.buffer).setUint16(0, AF_UNIX, true);
    if (name) out.set(name, 2);
    const k = Math.min(v.getUint32(lenPtr, true), out.length);
    this.#bytes(ptr, k).set(out.subarray(0, k));
    v.setUint32(lenPtr, out.length, true);
  }

  /** The key of the socket named by a path: its inode, as bind made it. */
  #unixKey(path: string): string | number {
    const where = this.#at(AT_FDCWD, path);
    if (typeof where === "number") return where;
    const st = where.dir.statAt(where.rel);
    if (!st.ok) return fail(st.error);
    // (Linux says the same of a path that is not a socket: nobody listens there.)
    if (st.value.kind !== "socket") return -E.CONNREFUSED;
    return `fs:${st.value.dev}:${st.value.ino}`;
  }

  #unixBind(f: OpenFile, ptr: number, len: number): number {
    const unix = f.unix!;
    if (unix.state === "pair" || unix.name) return -E.INVAL;
    const addr = this.#unixAddress(ptr, len);
    if (typeof addr === "number") return addr;
    if (!addr) {
      // Autobind: an abstract name of five hex digits, as Linux makes.
      const name = utf8.encode(`\0${((this.#o.pid * 31 + this.#anonymous++) & 0xfffff).toString(16).padStart(5, "0")}`);
      unix.name = name;
      unix.key = `@${String.fromCharCode(...name.subarray(1))}`;
      return unix.type === SOCK_DGRAM ? this.#unixReceiver(f) : 0;
    }
    if (addr.path !== null) {
      const where = this.#at(AT_FDCWD, addr.path);
      if (typeof where === "number") return where;
      const r = where.dir.makeNodeAt(where.rel, "socket", 0o777 & ~this.#umask);
      if (!r.ok) return r.error === "exist" ? -E.ADDRINUSE : fail(r.error);
      const key = this.#unixKey(addr.path);
      if (typeof key === "number") return key;
      unix.key = key;
    } else unix.key = addr.key!;
    unix.name = addr.name;
    return unix.type === SOCK_DGRAM ? this.#unixReceiver(f) : 0;
  }

  /** A datagram socket that has been given a name receives what is sent to it there: the Net module's receiver. */
  #unixReceiver(f: OpenFile): number {
    const unix = f.unix!;
    const r = this.#viaNet("local", (local) => local.bindDatagram(unix.key!, unix.name!));
    if (r === null || typeof r === "number" || !r.ok) { delete unix.name; delete unix.key; return r === null ? -E.OPNOTSUPP : typeof r === "number" ? r : netFail(r.error); }
    f.desc = r.value;
    unix.state = "bound";
    return 0;
  }

  #unixListen(f: OpenFile, backlog: number): number {
    const unix = f.unix!;
    if (unix.state === "listening") return 0;
    if (unix.state !== "fresh" || !unix.key || unix.type === SOCK_DGRAM) return -E.INVAL;
    const r = this.#viaNet("local", (local) => local.listen(unix.key!, unix.name!, unix.type, Math.max(0, backlog)));
    if (r === null) return -E.OPNOTSUPP;
    if (typeof r === "number") return r;
    if (!r.ok) return netFail(r.error);
    f.desc = r.value;
    unix.state = "listening";
    return 0;
  }

  #unixConnect(fd: number, f: OpenFile, ptr: number, len: number): number {
    const unix = f.unix!;
    if (unix.state === "pair" || unix.state === "connected") return -E.ISCONN;
    if (unix.state === "listening") return -E.INVAL;
    const addr = this.#unixAddress(ptr, len);
    if (typeof addr === "number") return addr;
    if (!addr) {
      // AF_UNSPEC (a family alone): a datagram socket forgets where it was sending.
      if (unix.type !== SOCK_DGRAM) return -E.INVAL;
      delete unix.dest; delete unix.peer;
      return 0;
    }
    const key = addr.path !== null ? this.#unixKey(addr.path) : addr.key!;
    if (typeof key === "number") return key;
    // A datagram socket only notes where it sends to (each send finds the receiver there).
    if (unix.type === SOCK_DGRAM) { unix.dest = key; unix.peer = addr.name; return 0; }
    const r = this.#viaNet("local", (local) => local.connect(key, unix.name ?? new Uint8Array(0), unix.type, !this.#nonblocking(fd, 0)));
    if (r === null) return -E.CONNREFUSED;
    if (typeof r === "number") return r;
    if (!r.ok) return r.error === "invalid" ? -E.PROTOTYPE : netFail(r.error);
    f.desc = r.value.end;
    unix.state = "connected";
    unix.peer = addr.name;
    unix.peerPid = r.value.peerPid;
    return 0;
  }

  #unixAccept(fd: number, f: OpenFile, addr: number, lenPtr: number, flags: number): number {
    const unix = f.unix!;
    if (unix.state !== "listening") return -E.INVAL;
    if (flags & ~(O.NONBLOCK | O.CLOEXEC)) return -E.INVAL;
    if (this.#newFd() < 0) return -E.MFILE;
    const nonblocking = this.#nonblocking(fd, 0);
    if (!nonblocking && this.#nextWake() !== Infinity) {
      // The interval timer is running: wait where it can cut the wait short.
      const ready = this.#awaitReady([{ fd, in: true, out: false }], -1);
      if (typeof ready === "number") return ready;
    }
    const r = f.desc.accept(!nonblocking);
    if (!r.ok) return fail(r.error);
    // (Taken now: a handler that ran while accept waited may have opened descriptors.)
    const nfd = this.#newFd();
    if (nfd < 0) { r.value.end.drop(); return nfd; }
    const file = this.#open(r.value.end, O.RDWR | (flags & O.NONBLOCK), "fifo", null);
    if (unix.inet) {
      // A loopback TCP connection: the connecting socket's address, then the one it connected to, as this socket's family's.
      const them = inetParse(r.value.peerName);
      const peer = inetBytes(unix.inet, them), name = inetBytes(unix.inet, inetParse(r.value.peerName, them.end));
      file.unix = { type: unix.type, kept: new Map(), state: "connected", name, peer, peerPid: r.value.peerPid, inet: unix.inet };
      this.#fds.set(nfd, { file, cloexec: (flags & O.CLOEXEC) !== 0 });
      this.#putInet(addr, lenPtr, unix.inet, peer);
      return nfd;
    }
    file.unix = { type: unix.type, kept: new Map(), state: "connected", name: unix.name, peer: r.value.peerName, peerPid: r.value.peerPid };
    this.#fds.set(nfd, { file, cloexec: (flags & O.CLOEXEC) !== 0 });
    this.#putUnixAddress(addr, lenPtr, r.value.peerName);
    return nfd;
  }

  /**
   * Sends on a connected Unix socket: all of a stream's data unless it does not wait; a datagram
   * whole or not at all. `handles`: descriptors to send with it (SCM_RIGHTS), and the notes that
   * let the receiver make descriptors of them.
   */
  #unixSend(fd: number, data: Uint8Array, flags: number, rights?: { handles: FsDescriptor[]; notes: Uint8Array }, to?: string): number {
    const f = this.#fds.get(fd)!.file;
    const state = f.unix!.state;
    if (f.unix!.type === SOCK_DGRAM && state !== "pair") {
      // A named datagram socket's: to the address given, or the one connect noted.
      const dest = to ?? f.unix!.dest;
      if (!dest) return -E.NOTCONN;
      if (rights) return -E.OPNOTSUPP;
      const r = this.#viaNet("local", (local) => local.sendDatagram(dest, data, f.unix!.name ?? new Uint8Array(0), !this.#nonblocking(fd, flags)));
      return r === null ? -E.CONNREFUSED : typeof r === "number" ? r : r.ok ? r.value : netFail(r.error);
    }
    if (state !== "pair" && state !== "connected") return -E.NOTCONN;
    const datagram = f.unix!.type !== SOCK_STREAM;
    if (datagram && data.length > PIPE_SIZE) return -E.MSGSIZE;
    const sigpipe = () => { if (!(flags & MSG.NOSIGNAL)) this.#o.process.kill(this.#o.pid, 13); return -E.PIPE; };
    if (this.#nonblocking(fd, flags)) {
      const room = this.#room(f, 0);
      if (room === "intr") return -E.INTR;
      if (room !== null && room < 0) return sigpipe();
      if (room === 0 || (datagram && room !== null && room < data.length)) return -E.AGAIN;
      if (room !== null) data = data.subarray(0, Math.min(data.length, room));
    }
    let done = 0;
    while (done < data.length || (datagram && done === 0)) {
      const piece = datagram ? data.slice() : data.slice(done, done + CHUNK);
      // (The handles go with the first piece.)
      const r = rights && done === 0 ? f.desc.sendWith(piece, rights.handles, rights.notes) : f.desc.write(piece);
      if (!r.ok) return done > 0 ? done : r.error === "pipe" ? sigpipe() : fail(r.error);
      done += r.value;
      if (datagram || r.value === 0) break;
    }
    return done;
  }

  /**
   * Receives from a connected Unix socket: what there is (MSG_WAITALL: all of `len`, or the end);
   * a datagram is one message. With `rights`, handles sent with it come too.
   */
  #unixReceive(fd: number, len: number, flags: number, rights = false): { data: Uint8Array; handles: FsDescriptor[]; notes: Uint8Array; from?: Uint8Array } | number {
    const f = this.#fds.get(fd)!.file;
    const bound = f.unix!.state === "bound";
    if (flags & MSG.PEEK) {
      // What is there, left to be read again (the kernel's pairs and the Net module's receivers can be looked into).
      if (f.unix!.state === "fresh" || f.unix!.state === "listening") return -E.INVAL;
      const r = optionalCall(() => f.desc.peek(len, !this.#nonblocking(fd, flags)), () => err("notsup"));
      if (!r.ok) return fail(r.error);
      return { data: r.value.data, handles: [], notes: new Uint8Array(0), ...(bound ? { from: r.value.notes } : {}) };
    }
    if (bound) {
      // (One datagram, with its sender's address.)
      if (this.#nonblocking(fd, flags)) {
        const ready = this.#readable(f.desc, 0);
        if (ready === "intr") return -E.INTR;
        if (!ready) return -E.AGAIN;
      }
      const m = f.desc.receiveWith(len);
      return m.ok ? { data: m.value.data, handles: [], notes: new Uint8Array(0), from: m.value.notes } : fail(m.error);
    }
    if (this.#nonblocking(fd, flags)) {
      const r = this.#readable(f.desc, 0);
      if (r === "intr") return -E.INTR;
      if (!r) return -E.AGAIN;
    } else if (this.#nextWake() !== Infinity) {
      const ready = this.#awaitReady([{ fd, in: true, out: false }], -1);
      if (typeof ready === "number") return ready;
    }
    const parts: Uint8Array[] = [];
    let handles: FsDescriptor[] = [], notes: Uint8Array = new Uint8Array(0);
    let got = 0;
    while (got < len || len === 0) {
      const want = Math.min(CHUNK, len - got);
      let r: Result<Uint8Array, FsErrno>;
      if (rights) {
        const m = f.desc.receiveWith(want);
        r = m.ok ? ok(m.value.data) : m;
        if (m.ok && m.value.handles.length > 0) { handles = m.value.handles; notes = m.value.notes; }
      } else r = f.desc.read(want);
      if (!r.ok) return got > 0 ? { data: concat(parts), handles, notes } : fail(r.error);
      parts.push(r.value);
      got += r.value.length;
      if (len === 0 || r.value.length === 0 || handles.length > 0 || f.unix!.type !== SOCK_STREAM || !(flags & MSG.WAITALL)) break;
    }
    return { data: parts.length === 0 ? new Uint8Array(0) : concat(parts), handles, notes };
  }

  /**
   * The descriptors named by an SCM_RIGHTS control message, as handles to lend to `send-with`
   * and notes on each (what this personality keeps about an open file), or an error. Sockets of
   * the Net module, sound devices and descriptors with no handle cannot be sent.
   */
  #rightsOut(control: number, controlLen: number): { handles: FsDescriptor[]; notes: Uint8Array } | null | number {
    const v = this.#view();
    const fds: number[] = [];
    for (let at = control; at + 12 <= control + controlLen;) {
      const len = v.getUint32(at, true), level = v.getInt32(at + 4, true), type = v.getInt32(at + 8, true);
      if (len < 12 || at + len > control + controlLen) return -E.INVAL;
      if (level === SOL_SOCKET && type === SCM_RIGHTS) for (let i = at + 12; i + 4 <= at + len; i += 4) fds.push(v.getInt32(i, true));
      else if (!(level === SOL_SOCKET && type === SCM_CREDENTIALS)) return -E.INVAL;
      at += (len + 3) & ~3;
    }
    if (fds.length === 0) return null;
    if (fds.length > SCM_MAX_FD) return -E.INVAL;
    const handles: FsDescriptor[] = [], notes: SavedFile[] = [];
    for (const fd of fds) {
      const file = this.#fds.get(fd)?.file;
      if (!file) return -E.BADF;
      if (file.sock || file.dsp || file.virtual || (file.desc as unknown as { handle: number }).handle < 0) return -E.OPNOTSUPP;
      handles.push(file.desc);
      notes.push(this.#describe(file));
    }
    return { handles, notes: utf8.encode(JSON.stringify(notes)) };
  }

  /**
   * Gives descriptors for handles that arrived with SCM_RIGHTS, and writes the control message
   * that names them. Those that do not fit (the control buffer, the descriptor limit) are closed,
   * and MSG_CTRUNC says so. Returns the control message's length and whether it was cut short.
   */
  #rightsIn(handles: FsDescriptor[], notes: Uint8Array, control: number, controlLen: number, cloexec: boolean): { len: number; truncated: boolean } {
    let saved: SavedFile[] = [];
    try { saved = JSON.parse(text.decode(notes)) as SavedFile[]; } catch { /* no notes: plain descriptors */ }
    const room = control ? Math.max(0, Math.floor((controlLen - 12) / 4)) : 0;
    const fds: number[] = [];
    handles.forEach((desc, i) => {
      const fd = i < room ? this.#newFd() : -1;
      if (fd < 0) { desc.drop(); return; }
      const note = saved[i];
      // (A /dev/tty sent on is a handle of the receiver's own, not its controlling terminal's.)
      const file = note ? this.#restore(desc, { ...note, borrowed: false }) : this.#open(desc, O.RDWR, null, null);
      this.#fds.set(fd, { file, cloexec });
      fds.push(fd);
    });
    if (fds.length === 0) return { len: 0, truncated: handles.length > 0 };
    const v = this.#view();
    v.setUint32(control, 12 + fds.length * 4, true);
    v.setInt32(control + 4, SOL_SOCKET, true);
    v.setInt32(control + 8, SCM_RIGHTS, true);
    fds.forEach((fd, i) => v.setInt32(control + 12 + i * 4, fd, true));
    return { len: 12 + fds.length * 4, truncated: fds.length < handles.length };
  }

  /** Where a datagram socket's sendto or sendmsg is to go: the key of the address given (undefined if none, or for a socket that is not a named datagram one). */
  #unixDest(unix: Unix, ptr: number, len: number): string | undefined | number {
    if (!ptr || unix.type !== SOCK_DGRAM || unix.state === "pair") return undefined;
    const addr = this.#unixAddress(ptr, len);
    if (typeof addr === "number") return addr;
    if (!addr) return undefined;
    return addr.path !== null ? this.#unixKey(addr.path) : addr.key!;
  }

  /** The socket calls on an AF_UNIX socket. */
  #unixCall(n: number, fd: number, b: number, c: number, d: number, e: number, f6: number): number {
    const f = this.#fds.get(fd)!.file;
    const unix = f.unix!;
    const v = this.#view();
    switch (n) {
      // (A loopback TCP socket is already bound: it listens or is connected.)
      case SYS.bind: return unix.inet ? -E.INVAL : this.#unixBind(f, b, c);
      case SYS.connect: return this.#unixConnect(fd, f, b, c);
      case SYS.listen: return this.#unixListen(f, b);
      case SYS.accept: return this.#unixAccept(fd, f, b, c, 0);
      case SYS.accept4: return this.#unixAccept(fd, f, b, c, d);
      case SYS.getsockname: case SYS.getpeername: {
        if (!b || !c) return -E.FAULT;
        if (n === SYS.getpeername && unix.state !== "pair" && unix.state !== "connected" && !unix.dest) return -E.NOTCONN;
        if (unix.inet) this.#putInet(b, c, unix.inet, n === SYS.getsockname ? unix.name : unix.peer);
        else this.#putUnixAddress(b, c, n === SYS.getsockname ? unix.name : unix.peer);
        return 0;
      }
      case SYS.sendto: {
        const to = this.#unixDest(unix, e, f6);
        return typeof to === "number" ? to : this.#unixSend(fd, this.#bytes(b, c), d, undefined, to);
      }
      case SYS.sendmsg: {
        const m = this.#msg(b);
        const to = this.#unixDest(unix, m.name, m.nameLen);
        if (typeof to === "number") return to;
        const rights = m.controlLen > 0 ? this.#rightsOut(m.control, m.controlLen) : null;
        if (typeof rights === "number") return rights;
        return this.#unixSend(fd, concat(m.iov.map((io) => this.#bytes(io.ptr, io.len))), c, rights ?? undefined, to);
      }
      case SYS.recvfrom: {
        const r = this.#unixReceive(fd, c, d);
        if (typeof r === "number") return r;
        this.#bytes(b, r.data.length).set(r.data);
        // (The sender's address if it has one; none for an unnamed peer, as Linux.)
        // (TCP gives no address here.)
        const from = unix.inet ? undefined : r.from ?? unix.peer;
        if (e && f6 && from?.length) this.#putUnixAddress(e, f6, from);
        else if (f6) v.setUint32(f6, 0, true);
        return r.data.length;
      }
      case SYS.recvmsg: {
        const m = this.#msg(b);
        const r = this.#unixReceive(fd, m.iov.reduce((t, io) => t + io.len, 0), c, m.controlLen > 0);
        if (typeof r === "number") return r;
        let at = 0;
        for (const io of m.iov) {
          const k = Math.min(io.len, r.data.length - at);
          if (k <= 0) break;
          this.#bytes(io.ptr, k).set(r.data.subarray(at, at + k));
          at += k;
        }
        const from = unix.inet ? undefined : r.from ?? unix.peer;
        if (m.name && from?.length) this.#putUnixAddress(m.name, b + 4, from);
        else v.setUint32(b + 4, 0, true);
        const control = r.handles.length > 0 ? this.#rightsIn(r.handles, r.notes, m.control, m.controlLen, (c & MSG.CMSG_CLOEXEC) !== 0) : { len: 0, truncated: false };
        // SO_PASSCRED: the sender's struct ucred as SCM_CREDENTIALS, on a connected socket or a pair (whose sender is the one SO_PEERCRED names).
        if (unix.kept.get(`${SOL_SOCKET}:16`) && (unix.state === "pair" || unix.state === "connected")) {
          const at = (control.len + 3) & ~3;
          if (at + 24 > m.controlLen) control.truncated = true;
          else {
            const pid = unix.state === "pair" ? this.#o.pid : unix.peerPid ?? 0;
            [24, SOL_SOCKET, SCM_CREDENTIALS, pid, this.#userId, this.#groupId].forEach((x, i) => v.setInt32(m.control + at + i * 4, x, true));
            control.len = at + 24;
          }
        }
        v.setUint32(b + 20, control.len, true);
        v.setInt32(b + 24, control.truncated ? MSG.CTRUNC : 0, true);
        return r.data.length;
      }
      case SYS.shutdown: {
        if (b < 0 || b > 2) return -E.INVAL;
        if (unix.state !== "pair" && unix.state !== "connected") return -E.NOTCONN;
        const r = f.desc.shutDown(b !== 1, b !== 0);
        return r.ok ? 0 : fail(r.error);
      }
      case SYS.setsockopt: {
        if (!d && e) return -E.FAULT;
        unix.kept.set(`${b}:${c}`, e >= 4 ? v.getInt32(d, true) : e >= 1 ? this.#bytes(d, 1)[0]! : 0);
        // (A loopback TCP socket keeps IP, TCP and IPv6 options too: none changes anything here.)
        return b === SOL_SOCKET || (unix.inet && [IPPROTO_IP, IPPROTO_TCP, 41].includes(b)) ? 0 : -E.NOPROTOOPT;
      }
      case SYS.getsockopt: {
        if (!d || !e) return -E.FAULT;
        const room = v.getUint32(e, true);
        const put = (...ints: number[]) => {
          const bytes = new Uint8Array(ints.length * 4);
          ints.forEach((x, i) => new DataView(bytes.buffer).setInt32(i * 4, x, true));
          const k = Math.min(room, bytes.length);
          this.#bytes(d, k).set(bytes.subarray(0, k));
          v.setUint32(e, k, true);
          return 0;
        };
        if (b !== SOL_SOCKET) {
          if (!unix.inet || ![IPPROTO_IP, IPPROTO_TCP, 41].includes(b)) return -E.NOPROTOOPT;
          return put(unix.kept.get(`${b}:${c}`) ?? (b === IPPROTO_TCP && c === 2 ? 65483 : 0)); // (TCP_MAXSEG: loopback's)
        }
        switch (c) {
          case 3: return put(unix.type); // SO_TYPE
          case 4: return put(0); // SO_ERROR
          case 38: return put(unix.inet ? IPPROTO_TCP : 0); // SO_PROTOCOL
          case 39: return put(unix.inet ?? AF_UNIX); // SO_DOMAIN
          case 30: return put(unix.state === "listening" ? 1 : 0); // SO_ACCEPTCONN
          // SO_PEERCRED: who is at the other end (for a pair, this process: both ends were made here); one user.
          case 17: return unix.state === "connected" ? put(unix.peerPid ?? 0, this.#userId, this.#groupId) : unix.state === "pair" ? put(this.#o.pid, this.#userId, this.#groupId) : put(0, -1, -1);
          case 7: case 8: return put(unix.kept.get(`${b}:${c}`) ?? PIPE_SIZE); // SO_SNDBUF, SO_RCVBUF
        }
        return put(unix.kept.get(`${b}:${c}`) ?? 0);
      }
      default: return -E.NOSYS;
    }
  }

  // ---- Memory -------------------------------------------------------------------------------

  /** Anonymous memory: whole Wasm pages, reusing ranges that munmap gave back. */
  #mmap(len: number): number {
    const size = Math.ceil(len / PAGE) * PAGE;
    if (size === 0) return -E.INVAL;
    const i = this.#free.findIndex((r) => r.len >= size);
    if (i >= 0) {
      const r = this.#free[i]!;
      const at = r.at;
      if (r.len === size) this.#free.splice(i, 1);
      else { r.at += size; r.len -= size; }
      this.#clear.clear(this.#memory, at, size);
      return at;
    }
    try {
      return this.#memory.grow(size / PAGE) * PAGE;
    } catch {
      return -E.NOMEM;
    }
  }

  #munmap(at: number, len: number): number {
    const size = Math.ceil((len >>> 0) / PAGE) * PAGE;
    at >>>= 0;
    if (at % PAGE !== 0 || size === 0) return -E.INVAL;
    // (Memory mmap never handed out, the program's own or beyond the end, is not given to it later.)
    if (at < this.#base || at + size > this.#memory.buffer.byteLength) return 0;
    if (this.#maps.length > 0) this.#unmapFiles(at, at + size);
    this.#takeFree(at, at + size);
    this.#free.push({ at, len: size });
    // Merge neighbours so that large mappings can be satisfied again.
    this.#free.sort((x, y) => x.at - y.at);
    for (let i = this.#free.length - 1; i > 0; i--) {
      const a = this.#free[i - 1]!, b = this.#free[i]!;
      if (a.at + a.len === b.at) { a.len += b.len; this.#free.splice(i, 1); }
    }
    return 0;
  }

  /** Takes [lo, hi) out of the free list, wherever it falls in it. */
  #takeFree(lo: number, hi: number): void {
    if (!this.#free.some((r) => r.at < hi && r.at + r.len > lo)) return;
    const out: { at: number; len: number }[] = [];
    for (const r of this.#free) {
      const end = r.at + r.len;
      if (end <= lo || r.at >= hi) { out.push(r); continue; }
      if (r.at < lo) out.push({ at: r.at, len: lo - r.at });
      if (end > hi) out.push({ at: hi, len: end - hi });
    }
    this.#free = out;
  }

  /** Whether [lo, hi) is all in one free range (the list keeps neighbours merged). */
  #isFree(lo: number, hi: number): boolean {
    return lo >= hi || this.#free.some((r) => r.at <= lo && r.at + r.len >= hi);
  }

  // ---- Mapped files -------------------------------------------------------------------------
  //
  // WebAssembly cannot map pages, so a mapping of a file is a copy of its bytes, read in when it
  // is made. MAP_PRIVATE is then right, except that
  // later changes to the file are not seen (which POSIX allows). MAP_SHARED of a file open for
  // reading and writing is written back: the bytes that differ from what was read in (or last
  // written back), at msync, munmap, exec, fork and exit, never past the file's end; a process
  // killed by a signal loses what it had not synced, as it loses what stdio had not flushed. Two
  // processes cannot share memory through a file: neither sees the other's writes in its own
  // copy. MAP_SHARED of a file open only for reading is a copy. Shared anonymous memory is
  // refused (ENODEV): fork copies memory, so it could not be shared, and seeming to work would be
  // worse. mprotect stays a no-op: nothing traps, and a write to a read-only mapping only changes
  // the copy.

  /** mmap2, for everything but private anonymous memory placed where mmap likes. The offset comes in 4096-byte units. */
  #mapFile(addr: number, len: number, prot: number, flags: number, fd: number, pgoff: number): number {
    const MAP_PRIVATE = 2, MAP_FIXED = 0x10, MAP_ANONYMOUS = 0x20, MAP_FIXED_NOREPLACE = 0x100000, PROT_WRITE = 2;
    const type = flags & 3; // (3 is MAP_SHARED_VALIDATE)
    len >>>= 0;
    if (len === 0 || type === 0) return -E.INVAL;
    const size = Math.ceil(len / PAGE) * PAGE;
    let file: OpenFile | null = null;
    if (!(flags & MAP_ANONYMOUS)) {
      const entry = this.#fds.get(fd);
      if (!entry) return -E.BADF;
      file = entry.file;
      // (/dev/zero is the old way of asking for anonymous memory.)
      if (file.path === "/dev/zero") file = null;
      else {
        if (!this.#lockable(file) || this.#kind(file) !== "regular") return -E.NODEV;
        const access = file.flags & 3;
        if (access === O.WRONLY || (type !== MAP_PRIVATE && prot & PROT_WRITE && access !== O.RDWR)) return -E.ACCES;
      }
    }
    if (!file && type !== MAP_PRIVATE) return -E.NODEV;
    const shared = file !== null && type !== MAP_PRIVATE && (file.flags & 3) === O.RDWR;
    // (A descriptor opened for appending writes only at the end: nothing could be written back through it.)
    if (shared && file!.flags & O.APPEND) return -E.ACCES;
    const at = flags & (MAP_FIXED | MAP_FIXED_NOREPLACE) ? this.#fixed(addr >>> 0, size, (flags & MAP_FIXED) === 0) : this.#mmap(size);
    if (at < 0 || !file) return at;
    const offset = BigInt(pgoff >>> 0) * 4096n;
    const read = this.#readInto(file, offset, at, size);
    if (read < 0) { this.#munmap(at, size); return read; }
    file.refs++;
    const m: Mapping = { at, len: size, file, offset, snap: shared ? this.#bytes(at, size).slice() : null };
    // (With threads, the snapshot is kept where every thread sees it.)
    if (shared && this.#group && !this.#snapInMemory(m)) { file.refs--; this.#munmap(at, size); return -E.NOMEM; }
    this.#maps.push(m);
    return at;
  }

  /**
   * MAP_FIXED: [addr, addr + size) is the new mapping, whatever was there, except the program's own
   * data and stack below the memory mmap hands out (EINVAL). Memory grows to reach it, and what was
   * free there is taken out of the free list. MAP_FIXED_NOREPLACE (`keep`): EEXIST if any of it is in use.
   */
  #fixed(addr: number, size: number, keep: boolean): number {
    if (addr % PAGE !== 0 || addr < this.#base || addr + size > 2 ** 32) return -E.INVAL;
    const top = this.#memory.buffer.byteLength, end = addr + size;
    let used = end; // (memory is zero as it is grown: only what was there before is cleared)
    if (keep && addr < top && !this.#isFree(addr, Math.min(end, top))) return -E.EXIST;
    if (end > top) {
      try { used = this.#memory.grow((end - top) / PAGE) * PAGE; } catch { return -E.NOMEM; }
      if (addr > top) this.#munmap(top, addr - top); // (the gap is free for later)
    }
    this.#takeFree(addr, Math.min(end, top));
    if (this.#maps.length > 0) this.#unmapFiles(addr, end);
    this.#clear.clear(this.#memory, addr, Math.min(end, used) - addr);
    return addr;
  }

  /** Reads a file from `offset` into memory at `at`, up to `size` bytes (what lies past its end stays zero), leaving its position as it was. */
  #readInto(f: OpenFile, offset: bigint, at: number, size: number): number {
    const MAP_CHUNK = 512 * 1024;
    const direct = this.#readAtOffset(f, at, size, offset, true);
    if (direct !== null) return direct < 0 ? direct : 0;
    const before = f.desc.seek(0n, "cur");
    if (!before.ok) return fail(before.error);
    try {
      const moved = f.desc.seek(offset, "set");
      if (!moved.ok) return fail(moved.error);
      for (let done = 0; done < size;) {
        const r = f.desc.read(Math.min(MAP_CHUNK, size - done));
        if (!r.ok) return fail(r.error);
        if (r.value.length === 0) break;
        this.#bytes(at + done, r.value.length).set(r.value);
        done += r.value.length;
      }
      return 0;
    } finally {
      f.desc.seek(before.value, "set");
    }
  }

  /**
   * Writes back what a shared mapping holds between `lo` and `hi` (offsets in it) that differs
   * from its snapshot, short of the file's end (a mapping never makes a file longer), and makes
   * the snapshot what was written. The file's position is left as it was.
   */
  #writeBack(m: Mapping, lo: number, hi: number): number {
    const snap = m.snap;
    if (!snap) return 0;
    const now = this.#bytes(m.at, m.len);
    // The runs that differ (gaps of less than 256 bytes are written with them).
    const runs: [number, number][] = [];
    for (let i = lo; i < hi; i++) {
      if (now[i] === snap[i]) continue;
      let last = i;
      for (let j = i + 1; j < hi && j - last < 256; j++) if (now[j] !== snap[j]) last = j;
      runs.push([i, last + 1]);
      i = last;
    }
    if (runs.length === 0) return 0;
    const st = m.file.desc.stat();
    if (!st.ok) return fail(st.error);
    const inFile = st.value.size - m.offset;
    const limit = inFile <= 0n ? 0 : inFile >= BigInt(m.len) ? m.len : Number(inFile);
    const before = m.file.desc.seek(0n, "cur");
    if (!before.ok) return fail(before.error);
    try {
      for (const [a, b0] of runs) {
        const b = Math.min(b0, limit);
        if (a >= b) continue;
        const moved = m.file.desc.seek(m.offset + BigInt(a), "set");
        if (!moved.ok) return fail(moved.error);
        for (let at = a; at < b;) {
          const w = m.file.desc.write(now.slice(at, Math.min(b, at + CHUNK)));
          if (!w.ok) return fail(w.error);
          if (w.value === 0) return -E.IO;
          snap.set(now.subarray(at, at + w.value), at);
          at += w.value;
        }
      }
      return 0;
    } finally {
      m.file.desc.seek(before.value, "set");
    }
  }

  /** Every shared mapping is written back: the program is ending, exec'ing or forking. */
  #syncAll(): void {
    for (const m of this.#maps) if (m.snap) this.#writeBack(m, 0, m.len);
  }

  /**
   * The mappings over [lo, hi) end there (munmap; MAP_FIXED over them): what shared ones hold
   * there is written back first, and what lies outside the range stays mapped.
   */
  #unmapFiles(lo: number, hi: number): void {
    const kept: Mapping[] = [];
    const freed: [number, number][] = [];
    for (const m of this.#maps) {
      const end = m.at + m.len;
      if (end <= lo || m.at >= hi) { kept.push(m); continue; }
      this.#writeBack(m, Math.max(lo, m.at) - m.at, Math.min(hi, end) - m.at);
      // (A snapshot in the program's memory, with threads: the part of it that goes is freed.)
      if (m.snapAt) freed.push([m.snapAt + Math.max(lo, m.at) - m.at, Math.min(hi, end) - Math.max(lo, m.at)]);
      const piece = (from: number, to: number): Mapping => (m.snapAt
        ? { at: from, len: to - from, file: m.file, offset: m.offset + BigInt(from - m.at), snap: m.snap!.subarray(from - m.at, to - m.at), snapAt: m.snapAt + from - m.at }
        : { at: from, len: to - from, file: m.file, offset: m.offset + BigInt(from - m.at), snap: m.snap?.slice(from - m.at, to - m.at) ?? null });
      let pieces = 0;
      if (m.at < lo) { kept.push(piece(m.at, lo)); pieces++; }
      if (end > hi) { kept.push(piece(hi, end)); pieces++; }
      m.file.refs += pieces - 1;
      if (m.file.refs === 0) this.#dropFile(m.file);
    }
    this.#maps = kept;
    for (const [at, len] of freed) this.#munmap(at, len);
  }

  /** msync: shared mappings in the range are written back (MS_ASYNC as MS_SYNC; MS_INVALIDATE has nothing to do). */
  #msync(addr: number, len: number, flags: number): number {
    const MS_ASYNC = 1, MS_SYNC = 4;
    addr >>>= 0;
    if (addr % 4096 || flags & ~7 || (flags & MS_ASYNC && flags & MS_SYNC)) return -E.INVAL;
    const hi = addr + (len >>> 0);
    for (const m of this.#maps) {
      if (m.at + m.len <= addr || m.at >= hi) continue;
      const r = this.#writeBack(m, Math.max(addr, m.at) - m.at, Math.min(hi, m.at + m.len) - m.at);
      if (r < 0) return r;
    }
    return 0;
  }

  /**
   * mremap: shrinking gives back the end; growing takes the memory after it if that is free, or
   * with MREMAP_MAYMOVE copies it to a new place. A mapped file grows too, as a whole mapping: the
   * new part is read from the file (Python's mmap.resize: ftruncate, then mremap). MREMAP_FIXED and
   * MREMAP_DONTUNMAP are EINVAL.
   */
  #mremap(old: number, oldLen: number, newLen: number, flags: number): number {
    const MAYMOVE = 1;
    old >>>= 0;
    const from = Math.ceil((oldLen >>> 0) / PAGE) * PAGE, to = Math.ceil((newLen >>> 0) / PAGE) * PAGE;
    if (old % PAGE || to === 0 || flags & ~MAYMOVE) return -E.INVAL;
    if (to <= from) {
      if (to < from) this.#munmap(old + to, from - to);
      return old;
    }
    // A mapped file grows as a whole mapping: the part of one, or several, is not done (ENOMEM).
    const mapped = this.#maps.filter((m) => m.at < old + from && m.at + m.len > old);
    const m = mapped[0];
    if (m && (mapped.length > 1 || m.at !== old || m.len !== from)) return -E.NOMEM;
    // (With threads, a shared mapping's snapshot is in the program's memory: its larger place is found first.)
    const snapPlace = m?.snapAt ? this.#mmap(to) : 0;
    if (snapPlace < 0) return -E.NOMEM;
    // (Taken out of the list meanwhile, so that giving back its old place below writes nothing back and ends nothing.)
    if (m) this.#maps.splice(this.#maps.indexOf(m), 1);
    const lo = old + from, hi = old + to, top = this.#memory.buffer.byteLength;
    let at = -E.NOMEM, used = hi;
    if (lo <= top && this.#isFree(lo, Math.min(hi, top))) {
      at = old;
      if (hi > top) {
        try { used = this.#memory.grow((hi - top) / PAGE) * PAGE; } catch { at = -E.NOMEM; }
      }
      if (at === old) {
        this.#takeFree(lo, Math.min(hi, top));
        this.#clear.clear(this.#memory, lo, Math.min(hi, used) - lo);
      }
    } else if (flags & MAYMOVE) {
      at = this.#mmap(to);
      if (at >= 0) {
        this.#bytes(at, from).set(this.#bytes(old, from));
        this.#munmap(old, from);
      }
    }
    if (m) {
      this.#maps.push(m);
      if (at >= 0) {
        // The new part is the file's bytes that follow (zeros past its end), and a shared mapping's snapshot grows with it.
        const read = this.#readInto(m.file, m.offset + BigInt(from), at + from, to - from);
        m.at = at; m.len = to;
        if (m.snap) {
          const was = m.snap, wasAt = m.snapAt;
          if (wasAt) {
            m.snapAt = snapPlace; m.snap = this.#bytes(snapPlace, to);
            m.snap.set(this.#bytes(wasAt, from));
            this.#munmap(wasAt, from);
          } else { m.snap = new Uint8Array(to); m.snap.set(was); }
          m.snap.set(this.#bytes(at + from, to - from), from);
        }
        if (read < 0) return read;
      }
    }
    if (at < 0 && snapPlace > 0) this.#munmap(snapPlace, to);
    return at;
  }

  // ---- Threads -----------------------------------------------------
  //
  // A thread is another worker running this program on the same shared memory, with a Posix of
  // its own. While a process has more than one thread, what this class keeps per process is a
  // copy of its thread group's (threads.ts), in three sections: open files and mappings, the free
  // list, the rest. A call that changes none of it takes no lock: one look at the generations, and
  // a reload of what another thread has changed. One that may change some (`touches`) takes the
  // group's lock and writes back the sections it may have changed. A call that waits while it
  // holds the lock (for the kernel, a sleep, a signal handler) writes back and lets the lock go
  // meanwhile, so that no thread's wait holds up the others.

  /** A copy of the program's memory for a forked child: a plain buffer (a shared one cannot be handed on). */
  #memoryImage(): ArrayBuffer {
    const buf = this.#memory.buffer as ArrayBuffer | SharedArrayBuffer;
    if (!(buf instanceof SharedArrayBuffer)) return buf.slice(0);
    const copy = new ArrayBuffer(buf.byteLength);
    new Uint8Array(copy).set(new Uint8Array(buf));
    return copy;
  }

  /** The process's first thread is being created: the group is made, with this thread in its first slot. Null if it cannot be. */
  #makeGroup(): ThreadGroup | null {
    // Mapped shared files keep their snapshots where every thread sees them.
    for (const m of this.#maps) if (m.snap && !m.snapAt && !this.#snapInMemory(m)) return null;
    const g = ThreadGroup.create(this.#o.meter ?? this.#o.signals);
    g.lock();
    this.#slot = g.reserve(this.#blocked, this.#blockedHigh);
    g.name(this.#slot, this.#tid);
    this.#group = g;
    this.#commit(ALL_SECTIONS, true);
    g.unlock();
    this.syscall = (n, a, b, c, d, e, f, defer) => this.#threadedSyscall(n, a, b, c, d, e, f, defer);
    return g;
  }

  /** A new thread's personality: everything per process is the group's. */
  #joinGroup(image: ThreadImage): void {
    this.#memory = this.#o.memory!;
    const g = new ThreadGroup(image.group, this.#o.meter ?? this.#o.signals);
    this.#group = g;
    this.#slot = image.slot;
    this.#asleep = image.asleep ?? 0;
    [this.#blocked, this.#blockedHigh] = image.mask;
    g.name(image.slot, this.#tid);
    g.lock();
    try { this.#reload(); } finally { g.unlock(); }
    this.syscall = (n, a, b, c, d, e, f, defer) => this.#threadedSyscall(n, a, b, c, d, e, f, defer);
  }

  /**
   * A thaw of a process with threads, in its first thread before it goes on: what the
   * group holds is read (the memory is back), and each other thread is started again in its slot with what it kept; the
   * kernel gives each its old id, in the same order.
   */
  #thawThreads(frozen: Frozen): void {
    const g = this.#group!;
    g.lock();
    try { this.#reload(); } finally { g.unlock(); }
    const zero = { fn: 0, arg: 0, tp: 0, tls: 0, sp: 0, ptid: 0, ctid: 0 };
    for (const t of frozen.threads ?? []) {
      const slot = t.frozen.thread!.slot;
      this.#o.sendThread!({ memory: this.#memory, group: g.sab, slot, mask: g.mask(slot), start: zero, thaw: t, asleep: this.#asleep, ...(this.#linker?.loaded ? { dl: this.#linker.save() } : {}), ...(this.#o.vdec ? { vdec: this.#o.vdec.ctl } : {}), ...(this.#o.webgpu !== undefined ? { webgpu: typeof this.#o.webgpu === "object" ? this.#o.webgpu.ctl : this.#o.webgpu } : {}) });
      const r = this.#o.process.startThread();
      if (!r.ok) throw new Error(`a thread could not be started again (${r.error})`);
    }
  }

  /** ossys.thread_spawn, from the overlay's __clone: a new thread, as `start` (a struct in memory) says. Its id, or -errno. */
  #threadSpawn(ptr: number): number {
    if (!this.#o.memory || !this.#o.sendThread) return -E.NOSYS;
    const v = this.#view();
    const word = (i: number) => v.getUint32(ptr + i * 4, true);
    const start = { fn: word(0), arg: word(1), tp: word(2), tls: word(3), sp: word(4), ptid: word(6), ctid: word(7) };
    const g = this.#group ?? this.#makeGroup();
    if (!g) return -E.AGAIN;
    g.lock();
    const slot = g.reserve(this.#blocked, this.#blockedHigh);
    g.unlock();
    if (slot < 0) return -E.AGAIN;
    // (Traced, or in a session in which it may yet be: the part is loaded in no other.)
    const trace = this.#o.trace ? (this.#trace ??= new this.#o.trace(this.#traceHost())).threadMade(slot) : undefined;
    this.#o.sendThread({ ...(trace ? { trace } : {}), memory: this.#memory, group: g.sab, slot, mask: [this.#blocked, this.#blockedHigh], start, ...(this.#asleep ? { asleep: this.#asleep } : {}), ...(this.#linker?.loaded ? { dl: this.#linker.save() } : {}), ...(this.#o.vdec ? { vdec: this.#o.vdec.ctl } : {}), ...(this.#o.webgpu !== undefined ? { webgpu: typeof this.#o.webgpu === "object" ? this.#o.webgpu.ctl : this.#o.webgpu } : {}) });
    const r = this.#o.process.startThread();
    if (!r.ok) { g.release(slot); return -E.AGAIN; }
    g.name(slot, r.value);
    if (start.ptid) Atomics.store(new Int32Array(this.#memory.buffer), start.ptid >>> 2, r.value);
    return r.value;
  }

  /**
   * SYS_exit in a process with threads: this thread ends (musl's pthread_exit has run). The word
   * set_tid_address named is cleared and whoever waits on it woken (pthread_join; the thread list
   * lock musl holds over a thread's end), and the kernel stops this worker. Does not return.
   */
  #exitThread(): number {
    const g = this.#group!;
    g.lock();
    g.release(this.#slot);
    g.unlock();
    // (What every remaining thread blocks may have changed: the kernel is told.)
    this.#reportSignals();
    this.#robustDeath();
    if (this.#clearTid) {
      const i32 = new Int32Array(this.#memory.buffer);
      Atomics.store(i32, this.#clearTid >>> 2, 0);
      g.waking(this.#clearTid);
      Atomics.notify(i32, this.#clearTid >>> 2);
    }
    this.#o.process.endThread(this.#tid);
    // (The kernel stops this worker; nothing here runs again.)
    for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  }

  /**
   * A thread ends: the robust mutexes it still holds are marked as their owner's death leaves them,
   * as Linux's kernel does (musl's pthread_exit has walked the list already; this is for a thread that
   * ends otherwise): each futex word in the list, and the one pending, whose owner is this thread gets
   * FUTEX_OWNER_DIED, keeping FUTEX_WAITERS, and one waiter is woken, whose lock then says EOWNERDEAD.
   * At most 2048 entries, as Linux; a list that leads outside memory is left where it does.
   */
  #robustDeath(): void {
    const head = this.#robust;
    if (!head) return;
    try {
      const v = this.#view(), i32 = new Int32Array(this.#memory.buffer);
      const offset = v.getInt32(head + 4, true), pending = v.getUint32(head + 8, true) & ~1;
      const death = (entry: number) => {
        const at = (entry + offset) >>> 0;
        if (at & 3 || at + 4 > i32.byteLength) return;
        for (;;) {
          const was = Atomics.load(i32, at >>> 2);
          if ((was & 0x3fffffff) !== this.#tid) return;
          if (Atomics.compareExchange(i32, at >>> 2, was, (was & 0x80000000) | 0x40000000) !== was) continue;
          this.#group?.waking(at);
          Atomics.notify(i32, at >>> 2, 1);
          return;
        }
      };
      let entry = v.getUint32(head, true) & ~1;
      for (let n = 0; entry && entry !== head && n < 2048; n++) {
        const next = v.getUint32(entry, true) & ~1;
        if (entry !== pending) death(entry);
        entry = next;
      }
      if (pending) death(pending);
    } catch { /* (a list that leads outside memory) */ }
  }

  /**
   * tkill and tgkill with threads: a signal for one thread of this process, or for another process if `tid` is none of them.
   * `timer`: a timer's (SIGEV_THREAD_ID), where it came from noted already; for this process's threads only.
   */
  #threadKill(tid: number, sig: number, timer = false): number {
    if (sig < 0 || sig > 64) return -E.INVAL;
    const g = this.#group!;
    const slot = tid === this.#tid ? this.#slot : tid > 0 ? g.find(tid) : -1;
    if (slot < 0) {
      if (sig === 32 || timer) return -E.SRCH;
      const r = this.#o.process.kill(tid, sig);
      return r.ok ? 0 : r.error === "not-found" ? -E.SRCH : r.error === "busy" ? -E.AGAIN : -E.INVAL;
    }
    if (sig === 0) return 0;
    if (slot === this.#slot && !timer) this.#origin.set(sig, { code: SI.TKILL, pid: this.#o.pid });
    const action = this.#actions.get(sig);
    if (action?.handler === SIG_IGN && sig !== SIGKILL && sig !== SIGSTOP) return 0;
    const [blocked, blockedHigh] = slot === this.#slot ? [this.#blocked, this.#blockedHigh] : g.mask(slot);
    const blocks = sig <= 32 ? (blocked & bit(sig)) !== 0 : (blockedHigh & (1 << (sig - 33))) !== 0;
    if (sig <= 31 && (sig === SIGKILL || sig === SIGSTOP || ((!action || action.handler === SIG_DFL) && !blocks))) {
      // Its default action is the whole process's, which the kernel applies.
      const r = this.#o.process.kill(this.#o.pid, sig);
      return r.ok ? 0 : -E.INVAL;
    }
    g.post(slot, sig);
    if (slot !== this.#slot) {
      // Woken wherever it waits: asleep, on a futex, or in a call to the kernel (whose other waits are made again).
      Atomics.notify(this.#o.signals, SIGNAL_WORD);
      const at = g.parked(slot);
      if (at) Atomics.notify(new Int32Array(this.#memory.buffer), at >>> 2);
      this.#o.process.wake();
      // (A thread that has looked and is not yet in its wait would sleep through the post: it is woken until it leaves.)
      if (!blocks) g.rouse(slot, () => Atomics.notify(this.#o.signals, SIGNAL_WORD));
    }
    return 0;
  }

  /** syscall(), in a process with threads. */
  #threadedSyscall(n: number, a: number, b: number, c: number, d: number, e: number, f: number, defer = this.#trampoline): number {
    const pages = this.#memory.buffer.byteLength >>> 16;
    if (pages !== this.#pages) Atomics.store(this.#o.signals, MEMORY_WORD, (this.#pages = pages));
    if (n === SYS.sched_yield && (this.#exports as { asyncify_get_state?: () => number }).asyncify_get_state?.()) return 0;
    const mask = touches(n, d, a);
    for (;;) {
      // (Traced: as in `syscall`; and as the call ends this thread stops, if another has (ptrace.ts, `back`).)
      if (this.#traced) { const changed = this.#trace!.enter(n, defer, a, b, c, d, e, f); if (changed) [, a, b, c, d, e, f] = changed as unknown as [number, number, number, number, number, number, number]; }
      this.#during = "none";
      this.#deferring = defer;
      let r: number;
      if (mask === 0) {
        this.#fresh();
        r = this.#call(n, a, b, c, d, e, f);
      } else {
        this.#hold(mask);
        try { r = this.#call(n, a, b, c, d, e, f); } finally { this.#release(); }
      }
      if (this.#traced) r = this.#trace!.exit(n, defer, r);
      this.#tick();
      const during = this.#during as "none" | "restart" | "interrupt";
      const after = this.#deliver(n, r);
      this.#deferring = false;
      // (Libraries another thread has loaded, before the program goes on: one read of the group's generation.)
      if (this.#dlWatch) this.#dlCheck();
      const ran = during === "interrupt" || after === "none" ? during : after;
      const parked = this.#queued && defer;
      if (!parked && again(r, ran, n)) continue;
      if (this.#traced) this.#trace!.back();
      return parked ? this.#park([n, a, b, c, d, e, f], r, ran) : r;
    }
  }

  /** For the worker's ring: a call to the kernel is made outside the thread group's lock (see #outside). */
  aroundCall<T>(call: () => T): T {
    if (this.#dlWatch && this.#group && !this.#underMaskLock && !this.#dlFollowing) {
      const marked = () => this.#dlWaiting(call);
      return this.#holding ? this.#outside(marked) : marked();
    }
    return this.#holding && !this.#underMaskLock ? this.#outside(call) : call();
  }

  /** Runs `wait` without the group's lock, which this call holds: what it has changed is written back first, and what others change meanwhile is read after. */
  #outside<T>(wait: () => T): T {
    const g = this.#group!, mask = this.#holdMask, depth = this.#holdDepth;
    this.#commit(mask);
    this.#holding = false;
    this.#holdDepth = 0;
    g.unlock();
    try {
      return wait();
    } finally {
      g.lock();
      this.#holding = true;
      this.#holdMask = mask;
      this.#holdDepth = depth;
      this.#reload();
    }
  }

  #hold(mask: number): void {
    if (this.#holding) { this.#holdMask |= mask; this.#holdDepth++; return; }
    this.#group!.lock();
    this.#holding = true;
    this.#holdMask = mask;
    this.#holdDepth = 1;
    this.#reload();
  }

  #release(): void {
    if (--this.#holdDepth > 0) return;
    try {
      this.#commit(this.#holdMask);
    } finally {
      this.#holding = false;
      this.#group!.unlock();
    }
  }

  /** Changes something per process from outside a system call (a timer going off, SA_RESETHAND). */
  #changeShared(section: number, change: () => void): void {
    this.#hold(1 << section);
    try { change(); } finally { this.#release(); }
  }

  /** Memory from mmap, from outside a system call (Asyncify's buffer, a handler's siginfo). */
  #alloc(len: number): number {
    if (!this.#group || this.#holding) return this.#mmap(len);
    this.#hold(1 << SECTION.MEMORY);
    try { return this.#mmap(len); } finally { this.#release(); }
  }

  /** Brings this thread's copy up to date where another thread has changed it. */
  #fresh(): void {
    const g = this.#group!;
    if (g.generation(0) === this.#gens[0] && g.generation(1) === this.#gens[1] && g.generation(2) === this.#gens[2]) return;
    if (this.#holding) { this.#reload(); return; }
    g.lock();
    try { this.#reload(); } finally { g.unlock(); }
  }

  /** (The lock held.) Reads the sections another thread has written since this one last did. */
  #reload(): void {
    const g = this.#group!;
    for (let s = 0; s < 3; s++) {
      const gen = g.generation(s);
      if (gen === this.#gens[s]) continue;
      const text = g.read(s);
      if (text !== null && text !== this.#texts[s]) this.#adopt(s, JSON.parse(text));
      this.#gens[s] = gen;
      this.#texts[s] = text ?? "";
    }
  }

  /** (The lock held.) Writes the sections in `mask` that differ from what the group has. */
  #commit(mask: number, always = false): void {
    const g = this.#group!;
    for (let s = 0; s < 3; s++) {
      if (!(mask & (1 << s))) continue;
      const text = JSON.stringify(this.#share(s));
      if (!always && text === this.#texts[s]) continue;
      this.#gens[s] = g.write(s, text);
      this.#texts[s] = text;
    }
  }

  #uid(f: OpenFile): number { return (f.uid ??= this.#tid * 0x100000 + ++this.#uids); }

  /** A section of what this process keeps, as the thread group holds it (plain data: the forms fork passes on). */
  #share(section: number): unknown {
    if (section === SECTION.MEMORY) return { free: this.#free, base: this.#base, heapEnd: this.#heapEnd };
    const origin = performance.timeOrigin;
    if (section === SECTION.PROCESS) {
      return {
        cwd: this.#cwd, exe: this.#exe, umask: this.#umask, name: this.#name, nice: this.#nice, noChildWait: this.#noChildWait, anonymous: this.#anonymous,
        actions: [...this.#actions].map(([sig, a]) => [sig, a.handler, a.flags, a.mask, a.maskHigh]),
        // (Each worker's clock starts at its own moment: times are passed as the wall clock's.)
        alarm: this.#alarmAt ? [this.#alarmAt + origin, this.#alarmEvery] : null,
        timers: [...this.#timers].map(([id, t]) => [id, t.clock === "real" && t.at ? { ...t, at: t.at + origin } : t]),
        limits: [...this.#limits].map(([r, [soft, hard]]) => [r, String(soft), String(hard)]),
        origin: [...this.#origin],
        sems: [...this.#sems].map(([h, k]) => [h, k.id]),
        regions: this.#heldRegions(),
      };
    }
    const files = new Set<OpenFile>();
    for (const e of this.#fds.values()) files.add(e.file);
    for (const m of this.#maps) files.add(m.file);
    if (this.#ctty) files.add(this.#ctty);
    const handleOf = (o: unknown) => (o as { handle: number }).handle;
    return {
      fds: [...this.#fds].map(([fd, e]) => [fd, this.#uid(e.file), e.cloexec]),
      files: [...files].map((f): SharedFile => ({
        ...this.#describe(f), uid: this.#uid(f),
        ...(f.lock ? { lock: handleOf(f.lock) } : {}), ...(f.virtual ? { virtual: true as const } : {}), ...(f.netlink ? { netlink: f.netlink.port } : {}),
        ...(f.sock ? { kept: [...f.sock.kept], recvTtl: f.sock.recvTtl } : f.unix ? { kept: [...f.unix.kept] } : {}),
        ...(f.owner !== undefined ? { owner: f.owner } : {}), ...(f.ioSignal !== undefined ? { ioSignal: f.ioSignal } : {}),
      })),
      ctty: this.#ctty ? this.#uid(this.#ctty) : null,
      maps: this.#maps.map((m) => [m.at, m.len, this.#uid(m.file), String(m.offset), m.snapAt ?? 0]),
      record: this.#recordOwner ? [handleOf(this.#recordOwner), this.#recordFiles] : null,
    };
  }

  /** Takes a section the thread group holds as this thread's own; open files it already knows keep their objects. */
  #adopt(section: number, v: SharedSections[number]): void {
    if (section === SECTION.MEMORY) {
      const m = v as SharedSections[1];
      this.#free = m.free; this.#base = m.base; this.#heapEnd = m.heapEnd;
      return;
    }
    const origin = performance.timeOrigin;
    if (section === SECTION.PROCESS) {
      const p = v as SharedSections[2];
      this.#cwd = p.cwd; this.#exe = p.exe; this.#umask = p.umask; this.#name = p.name; this.#nice = p.nice; this.#noChildWait = p.noChildWait; this.#anonymous = p.anonymous;
      this.#actions = new Map(p.actions.map(([sig, handler, flags, mask, maskHigh]) => [sig, { handler, flags, mask, maskHigh }]));
      this.#alarmAt = p.alarm ? p.alarm[0] - origin : 0;
      this.#alarmEvery = p.alarm ? p.alarm[1] : 0;
      this.#timers = new Map(p.timers.map(([id, t]) => [id, t.clock === "real" && t.at ? { ...t, at: t.at - origin } : t]));
      this.#limits = new Map(p.limits.map(([r, soft, hard]) => [r, [BigInt(soft), BigInt(hard)]]));
      this.#origin = new Map(p.origin);
      // (A thread keeps the objects it has for the handles it knows already.)
      const wrap = this.#o.wrapSemaphore;
      if (wrap) this.#sems = new Map(p.sems.map(([h, id]) => [h, this.#sems.get(h) ?? { s: wrap(h), id }]));
      this.#regions.table = new Map(p.regions.map(([h, id, at, size]) => [h, { id, at, size }]));
      return;
    }
    const s = v as SharedSections[0];
    const known = new Map<number, OpenFile>();
    const note = (f: OpenFile | null | undefined) => { if (f?.uid !== undefined) known.set(f.uid, f); };
    for (const e of this.#fds.values()) note(e.file);
    for (const m of this.#maps) note(m.file);
    note(this.#ctty);
    const byUid = new Map<number, OpenFile>();
    // (This thread's numbering goes on past every file it numbered: a thread thawed starts counting again, and a file
    // it opened after the thaw must not take the number of one opened before, which another thread knows by it.)
    for (const sf of s.files) if (Math.floor(sf.uid / 0x100000) === this.#tid) this.#uids = Math.max(this.#uids, sf.uid % 0x100000);
    for (const sf of s.files) {
      const nl: Netlink | undefined = sf.netlink !== undefined ? { replies: [], port: sf.netlink } : undefined;
      const f = known.get(sf.uid) ?? (nl
        ? { ...this.#open(netlinkDesc(nl), sf.flags, "socket", null), virtual: true, netlink: nl }
        : sf.virtual
        ? { ...this.#open(sf.kind === "directory" ? this.#fdDirectory() : GONE, sf.flags, sf.kind, sf.path), virtual: true }
        : this.#fileFrom(sf));
      f.uid = sf.uid;
      f.refs = 0;
      this.#refresh(f, sf);
      byUid.set(sf.uid, f);
    }
    this.#fds.clear();
    for (const [fd, uid, cloexec] of s.fds) {
      const f = byUid.get(uid)!;
      f.refs++;
      this.#fds.set(fd, { file: f, cloexec });
    }
    this.#maps = s.maps.map(([at, len, uid, offset, snapAt]) => {
      const file = byUid.get(uid)!;
      file.refs++;
      return snapAt ? { at, len, file, offset: BigInt(offset), snap: this.#bytes(snapAt, len), snapAt } : { at, len, file, offset: BigInt(offset), snap: null };
    });
    this.#ctty = s.ctty === null ? null : byUid.get(s.ctty)!;
    if (this.#ctty) this.#ctty.refs++;
    const handleOf = (o: unknown) => (o as { handle: number }).handle;
    if (s.record && this.#o.wrapLock) {
      if (!this.#recordOwner || handleOf(this.#recordOwner) !== s.record[0]) this.#recordOwner = this.#o.wrapLock(s.record[0]);
      this.#recordFiles = s.record[1];
    } else {
      this.#recordOwner = null;
      this.#recordFiles = 0;
    }
  }

  /** What another thread may have changed about an open file this one already knows. */
  #refresh(f: OpenFile, sf: SharedFile): void {
    const handleOf = (o: unknown) => (o as { handle: number }).handle;
    f.flags = sf.flags;
    if (sf.kind !== null) f.kind = sf.kind;
    f.path = sf.path;
    // (An AF_UNIX socket gets a handle when it connects or listens; a TCP socket that another thread made a loopback one is one now.)
    if (f.sock && !sf.sock && sf.unix) { f.sock = null; f.kind = sf.kind; }
    if (sf.handle >= 0 && handleOf(f.desc) !== sf.handle && !f.sock && !f.dsp) f.desc = this.#o.wrap(sf.handle);
    if (sf.unix) {
      const [type, state, name, key, peer, peerPid, dest] = sf.unix;
      const unix: Unix = { type, kept: new Map(sf.kept ?? []), state, ...(name ? { name: new Uint8Array(name) } : {}), ...(key ? { key } : {}), ...(peer ? { peer: new Uint8Array(peer) } : {}), peerPid, ...(dest ? { dest } : {}), ...(sf.inet ? { inet: sf.inet } : {}) };
      // (The object is kept: a call that waited outside the lock, such as listen, goes on to change the one it holds.)
      if (f.unix) {
        const was = f.unix;
        delete was.name; delete was.key; delete was.peer; delete was.dest; delete was.inet;
        Object.assign(was, unix);
      } else f.unix = unix;
    }
    if (f.sock) { f.sock.kept = new Map(sf.kept ?? []); f.sock.recvTtl = sf.recvTtl ?? false; }
    if (sf.epoll && f.epoll) {
      // (An entry this thread already has keeps its open file, and its edge as this thread saw it.)
      const was = f.epoll.items;
      f.epoll.items = new Map(sf.epoll.map(([fd, events, data, off]) => {
        const old = was.get(fd);
        return [fd, { fd, file: old?.file ?? null, events, data: BigInt(data), off: off === 1, seen: old && old.events === events ? old.seen : 0 }];
      }));
      if (sf.epoll.some(([, events]) => events & EPOLL.ET)) this.#edged = true;
    }
    if (sf.dsp && f.dsp) {
      [f.dsp.rate, f.dsp.channels, f.dsp.fmt] = sf.dsp;
      // (A change of rate, channels or format in another thread made a new stream and dropped the
      // old one, which this thread must no longer write to or close.)
      if (handleOf(f.dsp.s) !== sf.handle && this.#o.wrapStream) f.desc = (f.dsp.s = this.#o.wrapStream(sf.handle)) as unknown as FsDescriptor;
    }
    if (sf.lock !== undefined && !f.lock && this.#o.wrapLock) f.lock = this.#o.wrapLock(sf.lock);
    if (sf.owner !== undefined) f.owner = sf.owner;
    if (sf.ioSignal !== undefined) f.ioSignal = sf.ioSignal;
  }

  /** A shared mapping's snapshot moved into the program's memory, where every thread can compare with it. False if there is no room. */
  #snapInMemory(m: Mapping): boolean {
    const at = this.#mmap(m.len);
    if (at < 0) return false;
    this.#bytes(at, m.len).set(m.snap!);
    m.snapAt = at;
    m.snap = this.#bytes(at, m.len);
    return true;
  }

  /** The next signal this thread is to take: its own first, then the process's that it does not block; 0 if there is none. */
  #claim(): number {
    const g = this.#group!;
    for (;;) {
      const [own, ownHigh] = g.pending(this.#slot);
      const lo = (own & ~this.#blocked) >>> 0, hi = (ownHigh & ~this.#blockedHigh) >>> 0;
      if (lo || hi) {
        const sig = lo ? 32 - Math.clz32(lo & -lo) : 64 - Math.clz32(hi & -hi);
        if (g.take(this.#slot, sig)) return sig;
        continue;
      }
      const due = this.#mayTake();
      if (due === 0) return 0;
      const sig = 32 - Math.clz32(due & -due);
      // (Real-time signals wait, and this thread handles none it does not block: it asks the kernel, as it may be a freeze
      // or a tracer, but leaves the bit. Taken here and put back after the answer, it was missing meanwhile for the thread
      // the signal is for, which slept on: up to 15 ms late on a quiet machine, more on a busy one.)
      if (sig === 32 && !this.#handlesHigh() && this.#o.process.highPending() !== 0) return LOOK;
      // (Another thread may take it first.)
      if (Atomics.and(this.#o.signals, SIGNAL_WORD, ~bit(sig)) & bit(sig)) return sig === 32 ? QUEUED : sig;
    }
  }

  /** Whether this thread could run a handler of a real-time signal: the process has one, and it is not blocked here. */
  #handlesHigh(): boolean {
    for (const [sig, a] of this.#actions) if (sig > 32 && a.handler !== SIG_DFL && a.handler !== SIG_IGN && !(this.#blockedHigh & highBit(sig))) return true;
    return false;
  }

  /** As #claim, for sigtimedwait: a signal of `set` (blocked, so not delivered), this thread's own first; 0 if none. */
  #claimFrom(set: number, own32 = 0, setHigh = 0): number {
    const g = this.#group!;
    for (;;) {
      const [pending, pendingHigh] = g.pending(this.#slot);
      const own = (pending & (set | own32)) >>> 0, ownHigh = (pendingHigh & setHigh) >>> 0;
      if (own || ownHigh) {
        // (A real-time signal for this thread alone, pthread_kill's or a timer's, as well as one for the process in the kernel's queue.)
        const sig = own ? 32 - Math.clz32(own & -own) : 64 - Math.clz32(ownHigh & -ownHigh);
        if (g.take(this.#slot, sig)) return sig;
        continue;
      }
      const hit = (Atomics.load(this.#o.signals, SIGNAL_WORD) & set) >>> 0;
      if (!hit) return 0;
      const sig = 32 - Math.clz32(hit & -hit);
      if (Atomics.and(this.#o.signals, SIGNAL_WORD, ~bit(sig)) & bit(sig)) return sig;
    }
  }

  /** Whether a signal for this thread alone is waiting that it does not block. */
  /**
   * The process's pending signals this thread may take: those it does not block, less those left
   * for the process's first thread when that does not block them (Linux gives a signal for the
   * process to its main thread when it can; Python, for one, handles signals only there).
   */
  #mayTake(): number {
    let due = (Atomics.load(this.#o.signals, SIGNAL_WORD) & ~(this.#blocked & ~RT_WAITING)) >>> 0;
    if (due !== 0 && this.#tid !== this.#o.pid) {
      const first = this.#group!.find(this.#o.pid);
      // (Traced, any may take SIGCONT, which carries its tracer's interrupt: the first may be where it takes nothing.)
      if (first >= 0) due = (due & (this.#group!.mask(first)[0] | RT_WAITING | (this.#traced ? bit(SIGCONT) : 0))) >>> 0;
    }
    return due;
  }

  #ownDue(): boolean {
    const [own, ownHigh] = this.#group!.pending(this.#slot);
    return ((own & ~this.#blocked) | (ownHigh & ~this.#blockedHigh)) !== 0;
  }

  /** Waits (a sleep, sigtimedwait) until the process's pending signals change, another thread wakes this one, or `ms` pass. */
  #waitSignals(seen: number, ms: number): void {
    if (!this.#group) { meteredWait(this.#o.signals, SIGNAL_WORD, seen, ms); return; }
    // (Said to be asleep before looking once more, so that a thread-directed post between that look and the wait is
    // noticed by the poster, which wakes this thread until it has left: see ThreadGroup.rouse.)
    const g = this.#group, slot = this.#slot;
    const wait = () => {
      g.sleeping(slot, true);
      try {
        if (this.#ownDue()) return;
        // (And at the process's word: another thread taking bit 31 clears it until the kernel sets it again for a
        // freeze and that thread wakes this one (#deliver), perhaps all between the caller's look and this wait. Changed
        // since the look, the caller looks again; the same with the bit, it may have been cleared and set again with the
        // wake already past, so the caller looks again if it could take a freeze here, as a parked thread does in #futex.)
        const now = Atomics.load(this.#o.signals, SIGNAL_WORD);
        if (now !== seen || (now & RT_WAITING && this.#deferring && !this.#inHandler && !this.#ffiDepth && !this.#queued)) return;
        if (this.#o.meter) meteredWaitOn(this.#o.meter, this.#o.signals, SIGNAL_WORD, seen, ms); else meteredWait(this.#o.signals, SIGNAL_WORD, seen, ms);
      } finally { g.sleeping(slot, false); }
    };
    if (this.#holding) this.#outside(wait); else wait();
  }

  /** Whether the process handles a signal this thread does not block: a futex wait then looks for one now and then. */
  #catches(): boolean {
    if (this.#traced) return true; // (its tracer sees every signal, handled or not)
    for (const [sig, a] of this.#actions) if (sig <= 31 && a.handler !== SIG_DFL && a.handler !== SIG_IGN && !(this.#blocked & bit(sig))) return true;
    return false;
  }

  /**
   * futex: musl's locks, condition variables, semaphores, joins and once, on the program's memory.
   * A wait is an atomic wait on the word (memory.atomic.wait32); a requeue wakes every waiter, to
   * look again, since a waiter cannot be moved to another word; the priority-inheritance calls keep
   * the lock word as Linux does (the owner's id, and a bit for waiters). In a program without
   * shared memory nothing else can change the word, so a wait is a sleep until a signal or the time.
   */
  #futex(uaddr: number, op: number, val: number, ts: number, uaddr2: number, val3: number): number {
    const FUTEX = { WAIT: 0, WAKE: 1, REQUEUE: 3, CMP_REQUEUE: 4, LOCK_PI: 6, UNLOCK_PI: 7, TRYLOCK_PI: 8, WAIT_BITSET: 9, WAKE_BITSET: 10 };
    const cmd = op & 127;
    if (uaddr & 3) return -E.INVAL;
    const v = this.#view();
    const shared = this.#memory.buffer instanceof SharedArrayBuffer;
    const i32 = new Int32Array(this.#memory.buffer);
    const wake = (n?: number) => { this.#group?.waking(uaddr); return Atomics.notify(i32, uaddr >>> 2, n); };
    let ms = Infinity;
    if (ts && (cmd === FUTEX.WAIT || cmd === FUTEX.WAIT_BITSET || cmd === FUTEX.LOCK_PI)) {
      const sec = v.getBigInt64(ts, true), nsec = v.getBigInt64(ts + 8, true);
      if (sec < 0n || nsec < 0n || nsec >= 1_000_000_000n) return -E.INVAL;
      ms = Number(sec) * 1000 + Number(nsec) / 1e6;
      // WAIT_BITSET and LOCK_PI give a time on a clock (LOCK_PI's is the time of day), WAIT a duration.
      if (cmd === FUTEX.LOCK_PI || (cmd === FUTEX.WAIT_BITSET && op & 256)) ms -= Date.now();
      else if (cmd === FUTEX.WAIT_BITSET) ms -= this.#uptime();
    }
    const meter = this.#o.meter ?? this.#o.signals;
    const due = () => (this.#group ? this.#mayTake() !== 0 || this.#ownDue() : (Atomics.load(this.#o.signals, SIGNAL_WORD) & ~this.#blocked) !== 0);
    const catches = this.#catches();
    const look = catches || this.#o.trace ? due : null;
    const wait = (expect: number): number => {
      if (!shared) {
        if (Atomics.load(i32, uaddr >>> 2) !== expect) return -E.AGAIN;
        const r = this.#sleepUntil(ms === Infinity ? Infinity : performance.now() + ms);
        return r < 0 ? r : -E.TIMEDOUT;
      }
      this.#group?.park(this.#slot, uaddr);
      // (A thread that could take a freeze looks for one when woken: the thread that takes it first wakes the parked
      // ones, which are frozen at their wait and wait again after the thaw. Never by the clock.)
      const g = this.#group;
      const frozen = g && this.#deferring && !this.#inHandler && !this.#ffiDepth && !this.#queued ? () => g.freezing() && (Atomics.load(this.#o.signals, SIGNAL_WORD) & RT_WAITING) !== 0 : null;
      // (For a tracer that may come, the first thread looks as for a signal and calls the rest (#summon), which are woken
      // for it; they look once a second themselves, for a program whose first thread has ended.)
      const slice = catches || this.#tid === this.#o.pid ? 50 : 1000;
      // (WebGPU's helper wakes words of the program's memory itself, uncounted.)
      const woken = g && this.#o.webgpu === undefined ? () => g.woken(uaddr) : null;
      try {
        const r = futexWait(i32, meter, uaddr, expect, Math.max(ms, 0), slice, look, frozen, woken, due);
        return r === "look" ? -E.INTR : r;
      } finally {
        this.#group?.park(this.#slot, 0);
      }
    };
    switch (cmd) {
      case FUTEX.WAIT: case FUTEX.WAIT_BITSET: return wait(val);
      case FUTEX.WAKE: case FUTEX.WAKE_BITSET: return shared ? wake(val >= 0 ? val : 0x7fffffff) : 0;
      case FUTEX.CMP_REQUEUE: case FUTEX.REQUEUE:
        if (cmd === FUTEX.CMP_REQUEUE && Atomics.load(i32, uaddr >>> 2) !== val3) return -E.AGAIN;
        void uaddr2;
        return shared ? wake() : 0;
      case FUTEX.UNLOCK_PI:
        if ((Atomics.load(i32, uaddr >>> 2) & 0x3fffffff) !== this.#tid) return -E.PERM;
        Atomics.store(i32, uaddr >>> 2, 0);
        if (shared) wake();
        return 0;
      case FUTEX.LOCK_PI: case FUTEX.TRYLOCK_PI:
        for (;;) {
          const was = Atomics.load(i32, uaddr >>> 2);
          const owner = was & 0x3fffffff;
          if (owner === 0) {
            // (FUTEX_OWNER_DIED stays, for musl to report EOWNERDEAD; the waiters bit too.)
            if (Atomics.compareExchange(i32, uaddr >>> 2, was, this.#tid | (was & 0xc0000000)) === was) return 0;
            continue;
          }
          if (owner === this.#tid) return -EDEADLK;
          if (cmd === FUTEX.TRYLOCK_PI) return -E.AGAIN;
          const waiting = was | 0x80000000;
          if (was !== waiting && Atomics.compareExchange(i32, uaddr >>> 2, was, waiting) !== was) continue;
          const r = wait(waiting);
          if (r === -E.TIMEDOUT || r === -E.INTR) return r;
        }
      default: return -E.NOSYS;
    }
  }

  // ---- The system call table ----------------------------------------------------------------

  /** _llseek: a 64-bit offset in two halves (high first here), the result written to `d`. */
  #lseek(a: number, b: number, c: number, d: number, e: number): number {
    const entry = this.#fds.get(a);
    if (!entry) return -E.BADF;
    if (entry.file.sock || entry.file.dsp) return -E.SPIPE;
    const offset = BigInt.asIntN(64, (BigInt(b >>> 0) << 32n) | BigInt(c >>> 0));
    if (e === 3 || e === 4) {
      // SEEK_DATA, SEEK_HOLE. (On a filing system that keeps no holes a file is all data, with the hole at its end.)
      if (this.#kind(entry.file) !== "regular") return -E.INVAL;
      if (offset < 0n) return -E.NXIO;
      const run = this.#dataAt(entry.file, offset);
      if (typeof run === "number") return run;
      if (!run && e === 3) return -E.NXIO;
      const to = entry.file.desc.seek(e === 3 ? run!.start : run?.start === offset ? run.end : offset, "set");
      if (!to.ok) return fail(to.error);
      this.#view().setBigUint64(d, to.value, true);
      return 0;
    }
    const whence = (["set", "cur", "end"] as const)[e];
    if (!whence) return -E.INVAL;
    const directory = () => {
      // A directory's position is the number of entries getdents has given (seekdir, rewinddir).
      const f = entry.file;
      const to = whence === "set" ? offset : whence === "cur" ? BigInt(f.cursor) + offset : -1n;
      if (to < 0n) return -E.INVAL;
      if (to === 0n) f.listing = null; // (read afresh: rewinddir sees new entries)
      f.cursor = Number(to);
      this.#view().setBigUint64(d, to, true);
      return 0;
    };
    if (entry.file.listing || entry.file.kind === "directory") return directory();
    const r = entry.file.desc.seek(offset, whence);
    if (!r.ok) return entry.file.path !== null && r.error === "isdir" ? directory() : fail(r.error);
    this.#view().setBigUint64(d, r.value, true);
    return 0;
  }

  /**
   * One system call, followed by delivery of any signals that have arrived. With `defer` (the program
   * runs its handlers itself) a handler due is set aside, and the call answers SIGNALLED.
   */
  syscall(n: number, a: number, b: number, c: number, d: number, e: number, f: number, defer = this.#trampoline): number {
    // The check for signals that poll-loops adds to every loop arrives as sched_yield. While a
    // saved call stack is being unwound or replayed (fork, setjmp), it must not run a handler.
    // Keep the kernel's note of this process's memory size current, for the task list.
    const pages = this.#memory.buffer.byteLength >>> 16;
    if (pages !== this.#pages) Atomics.store(this.#o.signals, MEMORY_WORD, (this.#pages = pages));
    if (n === SYS.sched_yield && (this.#exports as { asyncify_get_state?: () => number }).asyncify_get_state?.()) return 0;
    for (;;) {
      // (A traced process: its tracer may see the call's entry here, and its exit below. ptrace.ts.)
      if (this.#traced) { const changed = this.#trace!.enter(n, defer, a, b, c, d, e, f); if (changed) [, a, b, c, d, e, f] = changed as unknown as [number, number, number, number, number, number, number]; }
      this.#during = "none";
      this.#deferring = defer;
      let r = this.#call(n, a, b, c, d, e, f);
      if (this.#traced) r = this.#trace!.exit(n, defer, r);
      this.#tick();
      // (The call may have changed it; the compiler supposes not.)
      const during = this.#during as "none" | "restart" | "interrupt";
      const after = this.#deliver(n, r);
      this.#deferring = false;
      const ran = during === "interrupt" || after === "none" ? during : after;
      // A handler for the program to run: it is told so, and finishes the call afterwards (#signalReturn).
      if (this.#queued && defer) return this.#park([n, a, b, c, d, e, f], r, ran);
      // A call cut short by a signal is made again if no handler ran (the process was only
      // stopped and continued) or if the handlers that ran all asked for that (SA_RESTART).
      // (Linux never restarts poll or select after a handler, whatever SA_RESTART says: pause() is a poll.)
      if (again(r, ran, n)) continue;
      return r;
    }
  }

  /**
   * One system call. A descriptor that is an object of the Net module's (a local socket that
   * listens, or a datagram socket with a name) answers nothing once the module has died:
   * the call that finds it so is ENETDOWN, as for any other socket, whichever
   * call it is (accept, recv, read, an ioctl). A handle the kernel says is not of the kind
   * the call was for, or is no longer a handle (one the program let go of behind the
   * descriptor), is EBADF rather than the end of the process: found only here, after the
   * call failed, so a call that succeeds pays nothing for it.
   */
  #call(n: number, a: number, b: number, c: number, d: number, e: number, f: number): number {
    try {
      const r = this.#perform(n, a, b, c, d, e, f);
      if (r === -E.AGAIN && this.#edged) this.#rearm(n, a);
      return r;
    } catch (x) {
      if (x instanceof CallError && (x.status === "wrong-type" || x.status === "bad-handle")) return -E.BADF;
      if (!(x instanceof CallError) || x.status !== "revoked") throw x;
      const state = this.#fds.get(a)?.file.unix?.state;
      if (state !== "listening" && state !== "bound") throw x;
      return -E.NETDOWN;
    }
  }

  #perform(n: number, a: number, b: number, c: number, d: number, e: number, f: number): number {
    const v = () => this.#view();
    switch (n) {
      case SYS.read: return this.#read(a, b, c);
      case SYS.write: return this.#write(a, b, c);
      case SYS.readv: {
        let total = 0;
        for (const io of this.#iovecs(b, c)) {
          const got = this.#read(a, io.ptr, io.len);
          if (got < 0) return total > 0 ? total : got;
          total += got;
          if (got < io.len) break;
        }
        return total;
      }
      case SYS.writev: {
        let total = 0;
        for (const io of this.#iovecs(b, c)) {
          const done = this.#write(a, io.ptr, io.len);
          if (done < 0) return total > 0 ? total : done;
          total += done;
          if (done < io.len) break;
        }
        return total;
      }
      case SYS.pread64: {
        const entry = this.#fds.get(a);
        if (entry) {
          const got = this.#readAtOffset(entry.file, b, c, (BigInt(e) << 32n) | BigInt(d >>> 0));
          if (got !== null) return got;
        }
        return this.#positioned(a, d, e, () => this.#read(a, b, c));
      }
      case SYS.pwrite64: {
        const entry = this.#fds.get(a);
        if (entry) {
          const done = this.#writeAtOffset(entry.file, b, c, (BigInt(e) << 32n) | BigInt(d >>> 0));
          if (done !== null) return done;
        }
        return this.#positioned(a, d, e, () => this.#write(a, b, c));
      }
      case SYS.openat: return this.#openat(a, b, c, d);
      case SYS.close: return this.#close(a);
      case SYS.llseek: return this.#lseek(a, b, c, d, e);
      case SYS.statx: return this.#statx(a, b, c, e);
      case SYS.statfs: return this.#statfs(a, b, c);
      case SYS.fstatfs: return this.#fstatfs(a, b, c);
      case SYS.getdents64: return this.#getdents(a, b, c);
      case SYS.fcntl64: return this.#fcntl(a, b, c);
      case SYS.ioctl: return this.#terminal(a, b, c);
      case SYS.dup: return this.#fcntl(a, F.DUPFD, 0);
      case SYS.dup3: {
        const entry = this.#fds.get(a);
        if (!entry) return -E.BADF;
        if (a === b || c & ~O.CLOEXEC) return -E.INVAL;
        if (b < 0 || b >= this.#fdLimit()) return -E.BADF;
        // Atomic, as on Linux: the number is never free. (Closing it first dropped the old file's handle, a call to the
        // kernel that lets another thread in, which took the free number: its descriptor was then overwritten here.)
        const old = this.#fds.get(b);
        entry.file.refs++;
        this.#fds.set(b, { file: entry.file, cloexec: (c & O.CLOEXEC) !== 0 });
        if (old) this.#unref(old);
        return b;
      }
      case SYS.ftruncate64: {
        const entry = this.#fds.get(a);
        if (!entry) return -E.BADF;
        if (entry.file.sock || entry.file.dsp) return -E.INVAL;
        const r = entry.file.desc.setSize((BigInt(c >>> 0) << 32n) | BigInt(b >>> 0));
        return r.ok ? 0 : fail(r.error);
      }
      case SYS.fsync: case SYS.fdatasync: return this.#sync(a, false);
      case SYS.sync: return 0; // (each filing system that saves behind is asked by fsync or syncfs)
      case SYS.flock: return this.#flock(a, b);
      case SYS.mkdirat: {
        const where = this.#at(a, this.#cstring(b));
        if (typeof where === "number") return where;
        const r = where.dir.createDirAt(where.rel, c & ~this.#umask & 0o7777);
        return r.ok ? 0 : fail(r.error);
      }
      case SYS.unlinkat: {
        const where = this.#at(a, this.#cstring(b));
        if (typeof where === "number") return where;
        const r = c & AT_REMOVEDIR ? where.dir.removeDirAt(where.rel) : where.dir.unlinkAt(where.rel);
        return r.ok ? 0 : fail(r.error);
      }
      case SYS.renameat2: {
        // Flags: RENAME_NOREPLACE (1) is honoured; RENAME_EXCHANGE (2), RENAME_WHITEOUT (4) and any other bit are
        // EINVAL, as Linux answers where a filing system cannot do them, so callers (gnulib's renameatu) fall back.
        if (e & ~1) return -E.INVAL;
        const from = this.#at(a, this.#cstring(b));
        const to = this.#at(c, this.#cstring(d));
        if (typeof from === "number") return from;
        if (typeof to === "number") return to;
        // Both paths must be reachable from one directory handle: the root, in practice.
        if (from.full === null || to.full === null) return -E.XDEV;
        if (e & 1) {
          // NOREPLACE: EEXIST if anything is at the new name, a dangling link included (lstat). FileSwitch's rename-at
          // always replaces, so this is a check then a rename, not atomic against another process: the same race
          // gnulib's own fallback accepts. As on Linux, a missing old name is ENOENT before EEXIST.
          const lstat = (p: string): Result<FsStat, FsErrno> => optionalCall(() => this.#o.root.lstatAt(p), () => this.#o.root.statAt(p));
          const there = lstat(to.full);
          if (there.ok) { const old = lstat(from.full); return old.ok ? -E.EXIST : fail(old.error); }
          if (there.error !== "noent") return fail(there.error);
        }
        const r = this.#o.root.renameAt(from.full, to.full);
        return r.ok ? 0 : fail(r.error);
      }
      case SYS.readlinkat: return this.#readlinkat(a, b, c, d);
      case SYS.fchown: case SYS.fchownat: {
        // Owners follow from where a file is, and nobody is root: -1 changes nothing,
        // the ids a file has already are no change, and any other is refused (EROFS on the image).
        const [uid, gid] = (n === SYS.fchown ? [b, c] : [c, d]).map((id) => id >>> 0) as [number, number];
        let st: Result<FsStat, FsErrno>;
        // (Whose a device is goes by its number: asked only of a character device, rarely chowned.)
        let rdev: () => Result<bigint, FsErrno>;
        if (n === SYS.fchown) {
          const f = this.#fds.get(a)?.file;
          if (!f) return -E.BADF;
          st = f.sock || f.dsp ? ok({ kind: "socket", size: 0n, mtimeNs: 0n, mode: 0o666, ino: 0n, dev: 0n, nlink: 1 }) : f.desc.stat();
          rdev = () => this.#deviceNumber(a);
        } else {
          if (e & ~(AT_SYMLINK_NOFOLLOW | AT_EMPTY_PATH)) return -E.INVAL;
          const path = this.#cstring(b);
          const where = path === "" && e & AT_EMPTY_PATH ? this.#opened(a) : this.#at(a, path, (e & AT_SYMLINK_NOFOLLOW) === 0);
          if (typeof where === "number") return where;
          st = this.#statWhere({ abs: null, full: null, ...where }, (e & AT_SYMLINK_NOFOLLOW) === 0);
          rdev = () => where.dir.deviceNumberAt(where.rel);
        }
        if (!st.ok) return fail(st.error);
        if (imageDev(st.value.dev)) return -E.ROFS;
        if (uid === NO_ID && gid === NO_ID) return 0;
        const number = st.value.kind === "character-device" ? optionalCall(rdev, () => err("notsup" as FsErrno)) : null;
        if (rootOwns(st.value.dev, st.value.kind, number?.ok ? number.value : 0n)) return -E.PERM;
        // A group the user is in is allowed, but not kept: a file's group follows from where it is.
        return (uid === NO_ID || uid === this.#userId) && (gid === NO_ID || this.#groups.includes(gid)) ? 0 : -E.PERM;
      }
      case SYS.getcwd: {
        const bytes = utf8.encode(`${this.#cwd}\0`);
        if (bytes.length > b) return -E.RANGE;
        this.#bytes(a, bytes.length).set(bytes);
        return bytes.length;
      }
      case SYS.chdir: {
        const path = this.#cstring(a);
        if (path === "") return -E.NOENT;
        // The working directory is kept as where it really is (links followed): getcwd says that,
        // and ".." from it is then its real parent. One call, as the stat it replaces.
        const rel = path.includes("..") ? walkPath(this.#cwd, path) : resolvePath(this.#cwd, path).slice(1) || ".";
        const r = optionalCall(() => this.#o.root.realPathAt(`${rel}/`), () => {
          const st = this.#o.root.statAt(rel);
          return !st.ok ? st : st.value.kind === "directory" ? ok(resolvePath("/", rel)) : err("notdir");
        });
        if (!r.ok) return fail(r.error);
        this.#cwd = r.value;
        return 0;
      }
      case SYS.fchdir: {
        const entry = this.#fds.get(a);
        if (!entry) return -E.BADF;
        if (entry.file.sock || entry.file.dsp || entry.file.path === null || this.#kind(entry.file) !== "directory") return -E.NOTDIR;
        // Where the directory really is (it may have been opened through a link).
        const real = entry.file.virtual ? null : optionalCall(() => entry.file.desc.realPathAt("./"), () => ok(entry.file.path!));
        if (real && !real.ok && real.error === "access") return -E.ACCES;
        this.#cwd = real?.ok ? real.value : entry.file.path;
        return 0;
      }
      case SYS.umask: {
        const old = this.#umask;
        this.#umask = a & 0o777;
        return old;
      }

      case SYS.brk:
        // The break never moves, which tells malloc to get its memory from mmap.
        if (this.#heapEnd === 0) this.#heapEnd = this.#memory.buffer.byteLength;
        return this.#heapEnd;
      case SYS.mmap2:
        // Private anonymous memory where mmap likes (malloc's way) is answered at once; files,
        // MAP_FIXED and the rest by #mapFile.
        if ((d & 0x100033) === 0x22) return this.#mmap(b);
        return this.#mapFile(a, b, c, d, e, f);
      case SYS.munmap: return this.#munmap(a, b);
      case SYS.mremap: return this.#mremap(a, b, c, d);
      case SYS.mprotect: case SYS.madvise: return 0;

      case SYS.exit:
        // A thread of several ends alone (pthread_exit); the process's last, or one alone, ends the process.
        if (this.#group) return this.#exitThread();
        return this.#leave(a & 0xff);
      case SYS.exit_group: return this.#leave(a & 0xff);
      case SYS.execve: return this.#execve(a, b, c);
      case SYS.waitid: return this.#waitid(a, b, c, d, e);
      case SYS.pipe2: return this.#pipe(a, b);
      case SYS.set_tid_address:
        // (Kept for a program with threads: the word cleared and woken when the thread ends.)
        if (this.#o.memory) this.#clearTid = a;
        return this.#tid;
      case SYS.gettid: return this.#tid;
      case SYS.getpid: return this.#o.pid;
      // (No call: the kernel writes there who the parent is once the first has ended. A plain read: written once, and an atomic one costs a tenth more.)
      case SYS.getppid: return this.#o.signals[PARENT_WORD] || this.#o.ppid;
      case SYS.getuid: case SYS.geteuid: return this.#userId;
      case SYS.getgid: case SYS.getegid: return this.#groupId;
      case SYS.sched_yield: return 0;
      case SYS.rt_sigaction: return this.#sigaction(a, b, c);
      case SYS.rt_sigprocmask: return this.#sigprocmask(a, b, c);
      case SYS.rt_sigpending: {
        const [own, ownHigh] = this.#group ? this.#group.pending(this.#slot) : [0, 0];
        v().setUint32(a, ((Atomics.load(this.#o.signals, SIGNAL_WORD) | own) & this.#blocked) >>> 0, true);
        v().setUint32(a + 4, ((ownHigh | (this.#blockedHigh ? this.#o.process.highPending() : 0)) & this.#blockedHigh) >>> 0, true);
        return 0;
      }
      case SYS.rt_sigsuspend: {
        // Wait, with a temporary mask, until a handler has run.
        const saved = this.#blocked;
        this.#blocked = (v().getUint32(a, true) & ~(bit(SIGKILL) | bit(SIGSTOP))) >>> 0;
        this.#reportSignals();
        this.#sleepUntil(Infinity);
        this.#blocked = saved;
        this.#reportSignals();
        return -E.INTR;
      }
      case SYS.sigaltstack: return this.#sigaltstack(a, b);
      case SYS.kill: case SYS.tkill: case SYS.tgkill: {
        const [pid, sig] = n === SYS.tgkill ? [b, c] : [a, b];
        // With threads, tkill and tgkill name a thread.
        if (this.#group && n !== SYS.kill) return this.#threadKill(pid, sig);
        // A signal this process sends itself (raise, abort, kill of its own pid or group) carries its own pid in siginfo.
        if (sig > 0 && (pid === this.#o.pid || (n === SYS.kill && pid === 0))) this.#origin.set(sig, { code: n === SYS.kill ? SI.USER : SI.TKILL, pid: this.#o.pid });
        // (SIGSTOP to itself from a traced process, or from a tracer to its tracee: a stop its tracer sees. ptrace.ts.)
        if (sig === SIGSTOP && this.#trace?.stopSignal(pid)) return 0;
        const r = this.#o.process.kill(pid, sig);
        return r.ok ? 0 : r.error === "not-found" ? -E.SRCH : r.error === "busy" ? -E.AGAIN : -E.INVAL;
      }
      case SYS.getitimer: return this.#itimer(a, 0, b);
      case SYS.setitimer: return this.#itimer(a, b, c);
      case SYS.getpgid: { const r = this.#o.process.getGroup(a); return r.ok ? r.value : -E.SRCH; }
      case SYS.getsid: { const r = this.#o.process.getSession(a); return r.ok ? r.value : -E.SRCH; }
      case SYS.setpgid: { const r = this.#o.process.setGroup(a, b); return r.ok ? 0 : r.error === "denied" ? -E.PERM : -E.SRCH; }
      case SYS.setsid: {
        const r = this.#o.process.newSession();
        if (!r.ok) return -E.PERM;
        // A new session has no controlling terminal until its leader takes one.
        this.#dropCtty();
        return r.value;
      }
      case SYS.socket: case SYS.socketpair: case SYS.bind: case SYS.listen: case SYS.accept: case SYS.accept4: case SYS.connect:
      case SYS.getsockname: case SYS.getpeername: case SYS.sendto: case SYS.recvfrom: case SYS.setsockopt: case SYS.getsockopt:
      case SYS.shutdown: case SYS.sendmsg: case SYS.recvmsg:
        return this.#sockCall(n, a, b, c, d, e, f);
      case 243: case 269: case 417: return -E.NOSYS; // recvmmsg, sendmmsg (musl falls back to one at a time)
      // Extended attributes: there are none. (ls asks, to decide whether to mark a file.)
      case 11: case 12: case 13: return 0; // listxattr, llistxattr, flistxattr
      case 8: case 9: case 10: return -61; // getxattr family: ENODATA
      case 5: case 6: case 7: case 14: case 15: case 16: return -E.OPNOTSUPP; // set and remove
      case SYS.sched_getaffinity: {
        // Every processor of the machine, as /proc/cpuinfo says (the workers run on all of them).
        const cpus = Math.max(1, Math.min(1024, Math.floor((globalThis.navigator as { hardwareConcurrency?: number } | undefined)?.hardwareConcurrency ?? 1)));
        // The kernel's answer is the size of its own mask, a multiple of the size of a long.
        const need = Math.ceil(cpus / 32) * 4;
        if (b < need) return -E.INVAL;
        this.#bytes(c, need).fill(0);
        for (let i = 0; i < cpus; i++) this.#bytes(c + (i >> 3), 1)[0]! |= 1 << (i & 7);
        return need;
      }
      case SYS.sysinfo: {
        const stats = this.#o.process.stats();
        this.#bytes(a, 64).fill(0);
        v().setUint32(a, Math.floor((Number(stats.uptime) / 1000 + this.#asleep) / 1000), true); // seconds since the system started, as CLOCK_BOOTTIME counts them
        // The load averages, already in sysinfo's own form (multiplied by 65536).
        stats.load.forEach((load, i) => v().setUint32(a + 4 + i * 4, load, true));
        // A page is not told how much memory the machine has. The total is a nominal 1 GiB,
        // which programs that size their buffers by it (sort) do well with; what is free is
        // that less what every process holds now and what the RAM discs hold (shared, as
        // /proc/meminfo's Shmem: tmpfs counts so on Linux).
        const total = 1 << 30;
        const shared = Math.min(total, this.#o.shared?.() ?? 0);
        v().setUint32(a + 16, total, true);
        v().setUint32(a + 20, Math.max(0, total - Number(stats.memory) - shared), true);
        v().setUint32(a + 24, shared, true);
        v().setUint16(a + 40, Math.min(stats.processes, 0xffff), true);
        v().setUint32(a + 52, 1, true); // memory unit: bytes
        return 0;
      }
      case SYS.getpriority: return a === 0 || a === 1 || a === 2 ? 20 - this.#nice : -E.INVAL; // (the raw call counts from 40 down)
      case SYS.setpriority: {
        // Kept and reported, and nothing more: there is one scheduler and it is the browser's.
        if (a < 0 || a > 2) return -E.INVAL;
        const nice = Math.max(-20, Math.min(19, c));
        if (nice < this.#nice) return -E.ACCES; // only a privileged user lowers it
        this.#nice = nice;
        return 0;
      }
      case SYS.fadvise64: return 0;
      // The user's groups: their own, and those the gate's admin put them in.
      case SYS.getgroups: {
        const n = this.#groups.length;
        if (a === 0) return n;
        if (a < n) return -E.INVAL;
        this.#groups.forEach((g, i) => v().setUint32(b + 4 * i, g, true));
        return n;
      }
      case SYS.times: {
        // Four clock_t: this process's user and system time, then its ended children's. A
        // clock tick is a hundredth of a second (musl's _SC_CLK_TCK).
        if (a) {
          const t = this.#o.process.times();
          [this.#group ? Number(t.user) : cpuTime(), Number(t.system), Number(t.childrenUser), Number(t.childrenSystem)]
            .forEach((micros, i) => v().setInt32(a + i * 4, Math.floor(micros / 10_000) & 0x7fffffff, true));
        }
        return Math.floor(this.#uptime() / 10) & 0x7fffffff;
      }
      case SYS.getrusage: {
        // The kernel's form of struct rusage: eighteen longs, the first four being the user
        // and system time in seconds and microseconds, the fifth the largest memory size in
        // KiB. `a` is RUSAGE_SELF (0), RUSAGE_CHILDREN (-1) or RUSAGE_THREAD (1): a process
        // has one thread.
        if (a < -1 || a > 1) return -E.INVAL;
        const t = this.#o.process.times();
        const [user, system] = a === -1 ? [Number(t.childrenUser), Number(t.childrenSystem)] : [a === 0 && this.#group ? Number(t.user) : cpuTime(), Number(t.system)];
        this.#bytes(b, 72).fill(0);
        [Math.floor(user / 1e6), user % 1e6, Math.floor(system / 1e6), system % 1e6, a === -1 ? 0 : this.#pages * 64]
          .forEach((n, i) => v().setInt32(b + i * 4, n, true));
        return 0;
      }
      case SYS.ppoll_time64: return this.#ppoll(a, b, c, d);
      case SYS.pselect6_time64: return this.#pselect(a, b, c, d, e, f);
      case SYS.uname: {
        this.#bytes(a, 65 * 6).fill(0);
        // (The release is the Kernel module's version, as /proc/version has it: that of the kernel's interfaces.)
        ["ossys", "ossys", KERNEL_RELEASE, "ossys", "wasm32", ""].forEach((s, i) => this.#bytes(a + i * 65, s.length).set(utf8.encode(s)));
        return 0;
      }
      case SYS.prlimit64: return this.#prlimit(a, b, c, d);
      case SYS.clock_settime64: return -E.PERM; // as for any user who is not root: the clock is the browser's
      case SYS.clock_getres_time64: {
        // The resolution of a reading: what Date.now gives for the time of day, microseconds for the rest.
        if (a < 0) { const t = this.#cpuClock(a); if (typeof t === "number") return t; } // (a process's or thread's processor time: it must be there)
        else if (a > 11 || a === 10) return -E.INVAL;
        if (b) { v().setBigInt64(b, 0n, true); v().setBigInt64(b + 8, a === 0 || a === 5 || a === 8 ? 1_000_000n : 1_000n, true); }
        return 0;
      }
      case SYS.clock_gettime64: {
        if (a < 0) {
          const t = this.#cpuClock(a);
          if (typeof t === "number") return t;
          v().setBigInt64(b, t / 1_000_000_000n, true);
          v().setBigInt64(b + 8, t % 1_000_000_000n, true);
          return 0;
        }
        if (a > 11 || a === 10) return -E.INVAL;
        // 0, 5, 8 and 11 are the time of day (TAI as UTC: no leap seconds are kept); 2 and 3 the processor time of the
        // process and of its (one) thread, which it measures itself (packages/abi/src/ring.ts); the rest count from when
        // the system started, boot time (7, 9) with the time this process spent frozen added (0 if it never was).
        const ns = a === 0 || a === 5 || a === 8 || a === 11 ? BigInt(Date.now()) * 1_000_000n
          : a === 2 && this.#group ? this.#o.process.times().user * 1000n // (every thread's, which the kernel adds up)
          : a === 2 || a === 3 ? BigInt(cpuTime()) * 1000n
            : BigInt(Math.round((this.#uptime() + (a >= 7 ? this.#asleep : 0)) * 1e6));
        v().setBigInt64(b, ns / 1_000_000_000n, true);
        v().setBigInt64(b + 8, ns % 1_000_000_000n, true);
        return 0;
      }
      case SYS.getrandom: {
        if (c & ~7) return -E.INVAL; // GRND_NONBLOCK, GRND_RANDOM and GRND_INSECURE: the browser's source never blocks
        for (let at = 0; at < b; at += CHUNK) {
          const chunk = new Uint8Array(Math.min(CHUNK, b - at));
          crypto.getRandomValues(chunk);
          this.#bytes(a + at, chunk.length).set(chunk);
        }
        return b;
      }
      // symlinkat, linkat. (Where a filing system keeps no links, EPERM, as Linux gives for vfat.)
      case 36: return this.#symlinkat(a, b, c);
      case 37: return this.#linkat(a, b, c, d, e);
      // eventfd2, signalfd4, timerfd_create, timerfd_settime64, timerfd_gettime64 (the 32-bit-time ones are not called on wasm32).
      case 19: return this.#eventfd(a, b);
      case 74: return this.#signalfd(a, b, c, d);
      case 85: return this.#timerfdCreate(a, b);
      case 411: return this.#timerfdSet(a, b, c, d);
      case 410: return this.#timerfdGet(a, b);
      default: return this.#rareCall(n, a, b, c, d, e, f);
    }
  }

  /**
   * The calls that are made rarely, kept out of #call so that it stays small enough for the
   * JavaScript engine to optimise (every system call goes through it).
   */
  #rareCall(n: number, a: number, b: number, c: number, d: number, e: number, f: number): number {
    const v = () => this.#view();
    switch (n) {
      case SYS_RARE.rt_sigtimedwait_time64: return this.#sigtimedwait(a, b, c);
      case SYS_RARE.ossys_sem: return this.#semaphore(a, b, c, d, e);
      case SYS_RARE.ossys_shared: return this.#shared(a, b, c, d, e);
      case SYS_RARE.ossys_websocket: return this.#websocket(a, b, c, d, e, f);
      case SYS_RARE.ossys_spawn: return this.#spawn(a, b, c, d, e, f);
      case SYS_RARE.inotify_init1: return this.#inotifyInit(a);
      case SYS_RARE.epoll_create1: return this.#epollCreate(a);
      case SYS_RARE.epoll_ctl: return this.#epollCtl(a, b, c, d);
      case SYS_RARE.epoll_pwait: return this.#epollWait(a, b, c, d, e);
      case SYS_RARE.epoll_pwait2: return this.#epollWait(a, b, c, this.#timeout(d), e);
      case SYS_RARE.pidfd_open: {
        // A descriptor that polls readable once process `a` has ended (asyncio's PidfdChildWatcher waits on it); always close-on-exec.
        if (a <= 0 || b & ~O.NONBLOCK) return -E.INVAL;
        const fd = this.#newFd();
        if (fd < 0) return fd;
        const r = this.#o.process.watch(a);
        if (!r.ok) return -E.SRCH;
        return this.#install(fd, { cloexec: true, file: { ...this.#open(r.value, O.RDWR | (b & O.NONBLOCK), "unknown", null), pidfd: a } });
      }
      case SYS_RARE.pidfd_send_signal: {
        // (No siginfo may be given, as Linux allows only for the caller itself, and no flags.)
        const pid = this.#fds.get(a)?.file.pidfd;
        if (pid === undefined) return -E.BADF;
        if (c || d) return -E.INVAL;
        const r = this.#o.process.kill(pid, b);
        return r.ok ? 0 : r.error === "not-found" ? -E.SRCH : r.error === "busy" ? -E.AGAIN : -E.INVAL;
      }
      case SYS_RARE.inotify_add_watch: return this.#inotifyAdd(a, b, c);
      case SYS_RARE.inotify_rm_watch: {
        const f = this.#fds.get(a)?.file;
        if (!f) return -E.BADF;
        if (!f.events) return -E.INVAL;
        const r = f.desc.removeWatch(b);
        return r.ok ? 0 : fail(r.error);
      }
      case SYS_RARE.fchmodat2: {
        // fchmodat with flags. A link's own mode cannot be set (AT_SYMLINK_NOFOLLOW on one: EOPNOTSUPP), as on Linux.
        if (d & ~(AT_SYMLINK_NOFOLLOW | AT_EMPTY_PATH)) return -E.INVAL;
        const path = this.#cstring(b);
        const mode = c & 0o7777;
        if (path === "" && d & AT_EMPTY_PATH) return this.#onOpen(a, (dir, rel) => dir.setModeAt(rel, mode));
        const where = this.#at(a, path, (d & AT_SYMLINK_NOFOLLOW) === 0);
        if (typeof where === "number") return where;
        if (d & AT_SYMLINK_NOFOLLOW) {
          const st = this.#statWhere(where, false);
          if (!st.ok) return fail(st.error);
          if (st.value.kind === "symlink") return -E.OPNOTSUPP;
        }
        const r = where.dir.setModeAt(where.rel, mode);
        return r.ok || r.error === "notsup" ? 0 : fail(r.error);
      }
      // ---- Files, beyond the basic calls ----
      case SYS_RARE.truncate64: {
        const where = this.#at(AT_FDCWD, this.#cstring(a));
        if (typeof where === "number") return where;
        const size = BigInt.asIntN(64, (BigInt(c >>> 0) << 32n) | BigInt(b >>> 0));
        if (size < 0n) return -E.INVAL;
        const opened = where.dir.openAt(where.rel, FsOpenFlags.write, 0);
        if (!opened.ok) return fail(opened.error);
        const r = opened.value.setSize(size);
        opened.value.drop();
        return r.ok ? 0 : fail(r.error);
      }
      case SYS_RARE.fallocate: {
        // Space is not set aside ahead of time here, so allocating is making the file long enough (mode 0) or nothing
        // (FALLOC_FL_KEEP_SIZE, 1). A hole is made (FALLOC_FL_PUNCH_HOLE, 2, only with KEEP_SIZE) where the filing system keeps
        // them. The rest (ZERO_RANGE, COLLAPSE_RANGE, ...) are refused as Linux's tmpfs refuses them.
        const entry = this.#fds.get(a);
        if (!entry) return -E.BADF;
        const base = BigInt.asIntN(64, (BigInt(d >>> 0) << 32n) | BigInt(c >>> 0)), len = BigInt.asIntN(64, (BigInt(f >>> 0) << 32n) | BigInt(e >>> 0));
        if (base < 0n || len <= 0n) return -E.INVAL;
        if (b & ~3 || b === 2) return -E.OPNOTSUPP;
        if ((entry.file.flags & 3) === 0) return -E.BADF;
        if (entry.file.sock || this.#kind(entry.file) === "fifo") return -E.SPIPE;
        if (this.#kind(entry.file) !== "regular") return -E.NODEV;
        if (b & 2) return this.#punch(entry.file, base, len);
        const st = entry.file.desc.stat();
        if (!st.ok) return fail(st.error);
        if (b & 1 || base + len <= st.value.size) return 0;
        const r = entry.file.desc.setSize(base + len);
        return r.ok ? 0 : fail(r.error);
      }
      case SYS_RARE.preadv: case SYS_RARE.pwritev: case SYS_RARE.preadv2: case SYS_RARE.pwritev2: {
        // As readv and writev at an offset; preadv2 and pwritev2 at the current position when the offset is -1.
        const reading = n === SYS_RARE.preadv || n === SYS_RARE.preadv2;
        if ((n === SYS_RARE.preadv2 || n === SYS_RARE.pwritev2) && f & ~0x1f) return -E.OPNOTSUPP;
        const vec = (io: (ptr: number, len: number) => number) => {
          let total = 0;
          for (const x of this.#iovecs(b, c)) {
            const got = io(x.ptr, x.len);
            if (got < 0) return total > 0 ? total : got;
            total += got;
            if (got < x.len) break;
          }
          return total;
        };
        const io = (ptr: number, len: number) => (reading ? this.#read(a, ptr, len) : this.#write(a, ptr, len));
        if ((n === SYS_RARE.preadv2 || n === SYS_RARE.pwritev2) && d === -1 && e === -1) return vec(io);
        if (e < 0) return -E.INVAL;
        const entry = this.#fds.get(a);
        if (entry) {
          // (Blink's pread is a preadv of one vector.)
          const at = (BigInt(e) << 32n) | BigInt(d >>> 0);
          let total = 0, answered = true;
          for (const x of this.#iovecs(b, c)) {
            const got = reading ? this.#readAtOffset(entry.file, x.ptr, x.len, at + BigInt(total)) : this.#writeAtOffset(entry.file, x.ptr, x.len, at + BigInt(total));
            if (got === null) { answered = total > 0; break; }
            if (got < 0) return total > 0 ? total : got;
            total += got;
            if (got < x.len) break;
          }
          if (answered) return total;
        }
        return this.#positioned(a, d, e, () => vec(io));
      }
      case SYS_RARE.sendfile64: {
        // From a file to anything: `c` is the offset to read from (and is moved on), or null for the file's own position.
        const at = c ? v().getBigInt64(c, true) : null;
        if (at !== null && at < 0n) return -E.INVAL;
        const r = this.#copy(b, at, a, null, d >>> 0);
        if (c && r.done > 0) v().setBigInt64(c, at! + BigInt(r.done), true);
        return r.done > 0 ? r.done : r.error;
      }
      case SYS_RARE.copy_file_range: case SYS_RARE.splice: {
        // copy_file_range(in, &in_off, out, &out_off, len, flags), splice likewise: both are a copy here.
        if (n === SYS_RARE.copy_file_range && f !== 0) return -E.INVAL;
        if (n === SYS_RARE.splice && !this.#fds.has(a)) return -E.BADF;
        const inAt = b ? v().getBigInt64(b, true) : null, outAt = d ? v().getBigInt64(d, true) : null;
        if ((inAt !== null && inAt < 0n) || (outAt !== null && outAt < 0n)) return -E.INVAL;
        if (n === SYS_RARE.splice && this.#kind(this.#fds.get(a)!.file) !== "fifo" && (!this.#fds.has(c) || this.#kind(this.#fds.get(c)!.file) !== "fifo")) return -E.INVAL;
        const r = this.#copy(a, inAt, c, outAt, e >>> 0, n === SYS_RARE.copy_file_range);
        if (r.done > 0) {
          if (b) v().setBigInt64(b, inAt! + BigInt(r.done), true);
          if (d) v().setBigInt64(d, outAt! + BigInt(r.done), true);
        }
        return r.done > 0 ? r.done : r.error;
      }
      case SYS_RARE.vmsplice: {
        // Into a pipe it is writev; out of one, readv.
        const entry = this.#fds.get(a);
        if (!entry) return -E.BADF;
        if (this.#kind(entry.file) !== "fifo") return -E.BADF;
        return this.#call((entry.file.flags & 3) === O.WRONLY ? SYS.writev : SYS.readv, a, b, c, 0, 0, 0);
      }
      case SYS_RARE.tee: return -E.INVAL; // (copying a pipe's contents without taking them needs a pipe that can be looked into)
      case 267: return this.#sync(a, true); // syncfs
      case 84: case 213: return this.#fds.has(a) ? 0 : -E.BADF; // sync_file_range, readahead: nothing is held back, nothing read ahead
      case SYS_RARE.mknodat: {
        // A regular file or a named pipe (mkfifo) can be made this way; devices cannot (as on a filing system without them).
        const S_IFMT = 0o170000, S_IFREG = 0o100000, S_IFIFO = 0o010000;
        const where = this.#at(a, this.#cstring(b));
        if (typeof where === "number") return where;
        if ((c & S_IFMT) === S_IFIFO) {
          const r = where.dir.makeNodeAt(where.rel, "fifo", c & ~this.#umask & 0o7777);
          return r.ok ? 0 : fail(r.error);
        }
        if ((c & S_IFMT) !== 0 && (c & S_IFMT) !== S_IFREG) return -E.PERM;
        const r = where.dir.openAt(where.rel, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.exclusive, c & ~this.#umask & 0o7777);
        if (!r.ok) return fail(r.error);
        r.value.drop();
        return 0;
      }
      case SYS_RARE.memfd_create: {
        // An unnamed file in /tmp, gone when the last descriptor on it is closed.
        if (b & ~0x1f) return -E.INVAL;
        const fd = this.#newFd();
        if (fd < 0) return fd;
        return this.#anonymousFile({ dir: this.#o.root, rel: "tmp", abs: "/tmp", full: "tmp" }, O.RDWR | (b & 1 ? O.CLOEXEC : 0), 0o600, fd);
      }

      // ---- Timers (timer_create) ----
      case SYS_RARE.timer_create: return this.#timerCreate(a, b, c);
      case SYS_RARE.timer_settime: case SYS_RARE.timer_settime64: return this.#timerSet(a, b, c, d);
      case SYS_RARE.timer_gettime: case SYS_RARE.timer_gettime64: return this.#timerSet(a, 0, 0, b);
      case SYS_RARE.timer_getoverrun: { const t = a >= 0 ? this.#timers.get(a) : undefined; return t ? t.told ?? t.overrun : -E.INVAL; }
      case SYS_RARE.timer_delete: return a >= 0 && this.#timers.delete(a) ? 0 : -E.INVAL;

      // ---- Scheduling: one policy, the browser's; nothing to set ----
      case 118: return v().getInt32(b, true) === 0 ? 0 : -E.INVAL; // sched_setparam
      case 119: { // sched_setscheduler: SCHED_OTHER, BATCH and IDLE at priority 0; the real-time ones need a privilege
        const policy = b & ~0x40000000;
        if (policy === 1 || policy === 2) return -E.PERM;
        return (policy === 0 || policy === 3 || policy === 5) && v().getInt32(c, true) === 0 ? 0 : -E.INVAL;
      }
      case 120: return 0; // sched_getscheduler: SCHED_OTHER
      case 121: v().setInt32(b, 0, true); return 0; // sched_getparam
      case 122: return 0; // sched_setaffinity: every processor stays in use
      case 125: case 126: return a === 1 || a === 2 ? (n === 125 ? 99 : 1) : a === 0 || a === 3 || a === 5 ? 0 : -E.INVAL; // sched_get_priority_max, _min
      case 423: v().setBigInt64(b, 0n, true); v().setBigInt64(b + 8, 100_000_000n, true); return 0; // sched_rr_get_interval
      case 168: if (a) v().setUint32(a, 0, true); if (b) v().setUint32(b, 0, true); return 0; // getcpu

      // ---- Memory that is never paged out, and has no file behind it ----
      case 227: return this.#msync(a, b, c);
      case 228: case 229: case 230: case 231: case 284: return 0; // mlock, munlock, mlockall, munlockall, mlock2
      case 232: { // mincore: every page is in memory
        if (a % PAGE) return -E.INVAL;
        const pages = Math.ceil(b / PAGE);
        if ((a >>> 0) + (b >>> 0) > this.#memory.buffer.byteLength) return -E.NOMEM;
        this.#bytes(c, pages).fill(1);
        return 0;
      }

      // ---- What only a privileged user may do, or what a process here cannot be given ----
      case 90: { // capget: no capabilities
        if (b) this.#bytes(b, 24).fill(0);
        return 0;
      }
      case 92: return a === -1 || a === 0 ? 0 : -E.INVAL; // personality: PER_LINUX, and no other
      case 99: if (b !== 12) return -E.INVAL; this.#robust = a; return 0; // set_robust_list (the head is 12 bytes on wasm32)
      case 422: return this.#futex(a, b, c, d, e, f); // futex_time64
      case 100: // get_robust_list: this thread's (another thread's or process's is not known here)
        if (a !== 0 && a !== this.#tid) return -E.PERM;
        if (b) v().setUint32(b, this.#robust, true);
        if (c) v().setUint32(c, 12, true);
        return 0;
      case 51: case 161: case 162: case 91: return -E.PERM; // chroot, sethostname, setdomainname, capset
      case 39: case 40: case 41: case 58: case 60: case 89: case 97: case 105: case 106: case 116: case 142: case 224: case 225:
      case 262: case 263: case 264: case 265: case 268:
        // umount2, mount, pivot_root, vhangup, quotactl, acct, unshare, init_module, delete_module, syslog, reboot,
        // swapon, swapoff, fanotify_init, fanotify_mark, name_to_handle_at, open_by_handle_at, setns
        return -E.PERM;
      // ptrace, process_vm_readv and process_vm_writev: the part that answers them (ptrace.ts) is there only in a program
      // that imports ossys.ptrace (ossys/ptrace.h) or is traced; any other program is refused, as it always was.
      case 117: return this.#trace ? this.#trace.request(a, b, c, d) : -E.PERM;
      case 270: case 271: return this.#trace ? this.#trace.vm(n === 271, a, b, c, d, e, f) : -E.PERM;
      // POSIX message queues and System V's message queues and semaphores: the Sync module's.
      case 180: return this.#mqOpen(a, b, c, d);
      case 181: { const ipc = this.#ipc(); if (typeof ipc === "number") return ipc; const r = ipc.queueUnlink(this.#cstring(a)); return r.ok ? 0 : r.error === "too-long" ? -E.NAMETOOLONG : -IPC_ERRNO[r.error]; }
      case 418: return this.#mqSend(a, b, c, d, e);
      case 419: return this.#mqReceive(a, b, c, d, e);
      case 184: return this.#mqNotify(a, b);
      case 185: return this.#mqAttr(a, b, c);
      case 186: return this.#msgget(a, b);
      case 187: return this.#msgctl(a, b, c);
      case 188: return this.#msgrcv(a, b, c, d, e);
      case 189: return this.#msgsnd(a, b, c, d);
      case 190: return this.#semget(a, b, c);
      case 191: return this.#semctl(a, b, c, d);
      case 193: return this.#semop(a, b, c, 0);
      case 420: return this.#semop(a, b, c, d);
      // Not provided, and said so without a message: System V shared memory (a gap the owner keeps, 23 Dec 2026: processes
      // share no memory), remap_file_pages, the architecture call, execveat (musl's fexecve falls back to /proc/self/fd), membarrier.
      case 182: case 183: case 194: case 195: case 196: case 197: case 234: case 244: case 281: case 283:
        return -E.NOSYS;

      // Every process runs as the user of OSSys, who is not root: a process may
      // "change" to the ids it has, and to no others.
      case SYS.setuid: return a === this.#userId ? 0 : -E.PERM;
      case SYS.setgid: return a === this.#groupId ? 0 : -E.PERM;
      case SYS_RARE.setreuid: return (a === -1 || a === this.#userId) && (b === -1 || b === this.#userId) ? 0 : -E.PERM;
      case SYS_RARE.setregid: return (a === -1 || a === this.#groupId) && (b === -1 || b === this.#groupId) ? 0 : -E.PERM;
      case SYS_RARE.setresuid: return [a, b, c].every((id) => id === -1 || id === this.#userId) ? 0 : -E.PERM; // (seteuid)
      case SYS_RARE.setresgid: return [a, b, c].every((id) => id === -1 || id === this.#groupId) ? 0 : -E.PERM; // (setegid)
      case SYS_RARE.getresuid: for (const p of [a, b, c]) v().setUint32(p, this.#userId, true); return 0;
      case SYS_RARE.getresgid: for (const p of [a, b, c]) v().setUint32(p, this.#groupId, true); return 0;
      case SYS_RARE.setfsuid: return this.#userId; // (the previous one, whatever was asked)
      case SYS_RARE.setfsgid: return this.#groupId;
      case SYS_RARE.setgroups: return -E.PERM;
      case SYS.prctl: {
        const PR_SET_PDEATHSIG = 1, PR_GET_PDEATHSIG = 2, PR_SET_CHILD_SUBREAPER = 36, PR_GET_CHILD_SUBREAPER = 37, PR_SET_NAME = 15, PR_GET_NAME = 16, PR_GET_DUMPABLE = 3, PR_SET_DUMPABLE = 4, PR_SET_PTRACER = 0x59616d61;
        // (Whether a tracer may attach, ptrace.ts: a program that holds what others should not read says 0. Nothing here dumps core.)
        if (a === PR_GET_DUMPABLE) return this.#dumpable ? 1 : 0;
        if (a === PR_SET_DUMPABLE) { if (b !== 0 && b !== 1) return -E.INVAL; this.#dumpable = b === 1; return 0; }
        // The kernel reads the word as the parent ends (the process, where Linux has the thread that made this one). Kept across exec, not by a fork's child.
        if (a === PR_SET_PDEATHSIG) { if (b < 0 || b > 64) return -E.INVAL; Atomics.store(this.#o.signals, PARENT_SIGNAL_WORD, b); return 0; }
        if (a === PR_GET_PDEATHSIG) { v().setInt32(b, Atomics.load(this.#o.signals, PARENT_SIGNAL_WORD), true); return 0; }
        // (An orphan is nobody's here: a program that would look after its descendants' is told so, not left to wait for them.)
        if (a === PR_SET_CHILD_SUBREAPER) return b === 0 ? 0 : -E.INVAL;
        if (a === PR_GET_CHILD_SUBREAPER) { v().setInt32(b, 0, true); return 0; }
        // (Yama's: who may attach is a grant's to say here, not the program's. ADR 0150.)
        if (a === PR_SET_PTRACER) return -E.INVAL;
        if (a === PR_SET_NAME) {
          // The calling thread's name (the first thread's is the process's too), which the kernel keeps for /proc/<pid>/task.
          const name = new TextDecoder().decode(utf8.encode(this.#cstring(b)).subarray(0, 15)).replace(/\uFFFD$/, "");
          this.#threadName = name;
          if (this.#tid === this.#o.pid) this.#name = name;
          try { this.#o.process.nameThread(this.#tid, name); } catch { /* (a kernel without it) */ }
          return 0;
        }
        if (a === PR_GET_NAME) {
          const bytes = utf8.encode(this.#threadName ?? this.#name).subarray(0, 15);
          this.#bytes(b, 16).fill(0);
          this.#bytes(b, bytes.length).set(bytes);
          return 0;
        }
        return 0;
      }
      case SYS_RARE.rt_tgsigqueueinfo:
        // sigqueue for one thread (LLVM's crash handling raises its signal again with it): with
        // threads, a thread of this process has it as tgkill would give it (its value is not
        // carried); otherwise it is rt_sigqueueinfo for the process.
        if (this.#group && a === this.#o.pid) return this.#threadKill(b, c);
        return this.#rareCall(SYS_RARE.rt_sigqueueinfo, a, c, d, 0, 0, 0);
      case SYS_RARE.rt_sigqueueinfo: {
        // sigqueue: the value travels with the signal (the kernel notes it, with the sender, for
        // the receiver's siginfo). A real-time signal (33 to 64) is queued with it, to this process too.
        if (b < 0 || b > 64 || b === 32) return -E.INVAL;
        const value = v().getInt32(c + 20, true);
        if (b > 0 && b <= 32 && a === this.#o.pid) this.#origin.set(b, { code: SI.QUEUE, pid: this.#o.pid, value });
        const r = a > 0 && b > 0 && (a !== this.#o.pid || b > 32) ? this.#o.process.queueSignal(a, b, value) : this.#o.process.kill(a, b);
        return r.ok ? 0 : r.error === "not-found" ? -E.SRCH : r.error === "busy" ? -E.AGAIN : -E.INVAL;
      }
      case SYS.utimensat_time64: {
        // `c` points at two timespecs (access, then modification), each a 64-bit count of seconds
        // and a long of nanoseconds; no pointer or UTIME_NOW is "now", UTIME_OMIT leaves that time
        // as it is, and a filing system that keeps its own dates (or no access time) is left to.
        // With no path it is the open file `a` itself (futimens).
        const now = BigInt(Date.now()) * 1_000_000n;
        let atime: bigint | undefined = now, mtime: bigint | undefined = now;
        if (c) {
          const view = this.#view();
          const time = (at: number): bigint | undefined | null => {
            const nsec = view.getInt32(at + 8, true);
            if (nsec === 0x3ffffffe) return undefined; // UTIME_OMIT
            if (nsec === 0x3fffffff) return now; // UTIME_NOW
            return nsec < 0 || nsec >= 1e9 ? null : view.getBigInt64(at, true) * 1_000_000_000n + BigInt(nsec);
          };
          const [a2, m2] = [time(c), time(c + 16)];
          if (a2 === null || m2 === null) return -E.INVAL;
          atime = a2; mtime = m2;
        }
        // With AT_SYMLINK_NOFOLLOW a link at the end has its own times set (lutimes).
        const own = (d & AT_SYMLINK_NOFOLLOW) !== 0;
        const set = (dir: FsDescriptor, rel: string) => {
          const r = atime === undefined && mtime === undefined ? dir.statAt(rel)
            : optionalCall<unknown>(() => dir.setTimesAt(rel, atime, mtime, !(own && b)), () => mtime === undefined ? dir.statAt(rel)
              : own && b ? optionalCall(() => dir.setLinkTimeAt(rel, mtime), () => dir.setTimeAt(rel, mtime)) : dir.setTimeAt(rel, mtime));
          // (A filing system that keeps its own dates: done, if the file is there.)
          return r.ok ? ok(undefined) : r.error !== "notsup" ? err(r.error) : dir.statAt(rel);
        };
        if (!b) return atime === undefined && mtime === undefined ? (this.#fds.has(a) ? 0 : -E.BADF) : this.#onOpen(a, set);
        const where = this.#at(a, this.#cstring(b), !own);
        if (typeof where === "number") return where;
        const r = set(where.dir, where.rel);
        return r.ok ? 0 : fail(r.error);
      }
      case SYS.fchmod:
      case SYS.fchmodat: {
        const mode = (n === SYS.fchmod ? b : c) & 0o7777;
        const set = (dir: FsDescriptor, rel: string) => {
          const r = dir.setModeAt(rel, mode);
          return r.ok || r.error === "notsup" ? ok(undefined) : err(r.error);
        };
        if (n === SYS.fchmod) return this.#onOpen(a, set);
        const where = this.#at(a, this.#cstring(b));
        if (typeof where === "number") return where;
        const r = set(where.dir, where.rel);
        return r.ok ? 0 : fail(r.error);
      }
      case SYS.nanosleep:
      case SYS.clock_nanosleep_time64: {
        const [req, rem] = n === SYS.nanosleep ? [a, b] : [c, d];
        const sec = v().getBigInt64(req, true), nsec = v().getBigInt64(req + 8, true);
        if (sec < 0n || nsec < 0n || nsec >= 1_000_000_000n) return -E.INVAL;
        if (n === SYS.clock_nanosleep_time64 && (a < 0 || a > 11 || a === 3 || a === 10)) return -E.INVAL;
        const ms = Number(sec) * 1000 + Number(nsec) / 1e6;
        // With TIMER_ABSTIME the time given is a clock reading, not a duration.
        const absolute = n === SYS.clock_nanosleep_time64 && (b & 1) !== 0;
        const start = absolute ? (a === 0 || a === 8 || a === 11 ? Date.now() : this.#uptime() + (a >= 7 ? this.#asleep : 0)) : 0;
        // (What was left of a relative sleep a freeze cut short, when it is made again.)
        const deadline = performance.now() + (absolute ? ms - start : this.#sleepLeft ?? ms);
        this.#sleepLeft = null;
        this.#sleptTo = absolute ? 0 : deadline;
        const r = this.#sleepUntil(deadline);
        if (r === -E.INTR && rem && !absolute) {
          // What was left of the sleep, for the caller to sleep again.
          const left = BigInt(Math.max(0, Math.round((deadline - performance.now()) * 1e6)));
          v().setBigInt64(rem, left / 1_000_000_000n, true);
          v().setBigInt64(rem + 8, left % 1_000_000_000n, true);
        }
        return r;
      }
      case SYS.faccessat:
      case SYS.faccessat2: {
        const AT_EACCESS = 0x200;
        const flags = n === SYS.faccessat2 ? d : 0;
        if (c & ~7 || flags & ~(AT_EACCESS | AT_SYMLINK_NOFOLLOW | AT_EMPTY_PATH)) return -E.INVAL;
        const path = this.#cstring(b);
        const where = path === "" && flags & AT_EMPTY_PATH ? this.#opened(a) : this.#at(a, path, (flags & AT_SYMLINK_NOFOLLOW) === 0);
        if (typeof where === "number") return where;
        const r = this.#statWhere({ abs: null, full: null, ...where }, (flags & AT_SYMLINK_NOFOLLOW) === 0 || path.endsWith("/"));
        if (!r.ok) return fail(r.error);
        if (path.length > 1 && path.endsWith("/") && r.value.kind !== "directory") return -E.NOTDIR;
        return this.#permits(r.value, c, where);
      }
      default:
        this.#o.onUnimplemented?.(n);
        return -E.NOSYS;
    }
  }
}

/** An unsigned LEB128 number's bytes. */
function uleb(n: number): number[] {
  const out: number[] = [];
  do { const b = n & 0x7f; n >>>= 7; out.push(n ? b | 0x80 : b); } while (n);
  return out;
}
