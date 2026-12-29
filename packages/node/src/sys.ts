// The Node personality's link to the kernel: the call ring, the kernel's interfaces, the
// process's descriptors, its directory and its signals. Everything the built-in modules do to the system goes
// through here. One process to a worker, so this is set once, by runNode (worker.ts), and read by the rest.
import { Client, HEADER_WORDS, PARENT_WORD, interfaces, RingConn, meteredWait, rootOwns, type FsDescriptor, type FsErrno, type KernelCore, type KernelProcess, type Result } from "../../abi/src/process.ts";

/** The call buffer's header: word 4 holds the signals waiting for the process (packages/abi/src/ring.ts). */
export const SIGNAL_WORD = 4;
/** Bit 31 of the signal word is the kernel's (real-time signals waiting): never a signal of ours. */
const RT_WAITING = 1 << 31;

/** Linux's signals by name, as Node's `os.constants.signals` has them. */
export const SIGNALS: Readonly<Record<string, number>> = {
  SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGILL: 4, SIGTRAP: 5, SIGABRT: 6, SIGIOT: 6, SIGBUS: 7, SIGFPE: 8, SIGKILL: 9, SIGUSR1: 10,
  SIGSEGV: 11, SIGUSR2: 12, SIGPIPE: 13, SIGALRM: 14, SIGTERM: 15, SIGCHLD: 17, SIGSTKFLT: 16, SIGCONT: 18, SIGSTOP: 19, SIGTSTP: 20,
  SIGTTIN: 21, SIGTTOU: 22, SIGURG: 23, SIGXCPU: 24, SIGXFSZ: 25, SIGVTALRM: 26, SIGPROF: 27, SIGWINCH: 28, SIGIO: 29, SIGPOLL: 29,
  SIGPWR: 30, SIGSYS: 31,
};
const NAMES = new Map<number, string>();
for (const [name, n] of Object.entries(SIGNALS)) if (!NAMES.has(n)) NAMES.set(n, name);
export const signalName = (n: number): string | undefined => NAMES.get(n);
const bit = (n: number) => 1 << (n - 1);

/** What the kernel's start message carries that the Node personality reads (a ProcessInit, packages/kernel). */
export interface StartMessage {
  pid: number;
  ppid: number;
  sab: SharedArrayBuffer;
  args: string[];
  env: [string, string][];
  stdio: number[];
  preopens: { name: string; handle: number }[];
  state?: Uint8Array;
  boot: number;
  cpu: number;
  /** Who the process runs as, added by the kernel's host. */
  user?: { uid: number; gid: number; groups?: number[] };
  /** A thread of the process (worker_threads): its id, and what its Worker sent (lib/worker_threads.ts). */
  thread?: { tid: number; image?: unknown };
}

export class Sys {
  readonly client: Client;
  readonly core: KernelCore;
  readonly kernel: KernelProcess;
  readonly root: FsDescriptor;
  /** Descriptors 0, 1 and 2. */
  readonly stdio: (FsDescriptor | undefined)[];
  readonly pid: number;
  readonly #ppid: number;
  readonly uid: number;
  readonly gid: number;
  readonly groups: number[];
  /** When the system started (performance.timeOrigin + performance.now() then). */
  readonly boot: number;
  readonly header: Int32Array;
  cwd: string;
  umask = 0o022;
  /** Signals the process deals with itself (bit n-1 for signal n), as last told to the kernel. */
  #caught = 0;
  #ignored = bit(SIGNALS.SIGPIPE!);
  /** Signals taken off the call buffer and not yet dispatched (see `takeSignals`). */
  #taken = 0;
  /** The kernel's id of this thread when it is a worker thread (lib/worker_threads.ts), else 0: a thread leaves the process's signals alone. */
  readonly thread: number;
  /** Descriptors 3 and up the previous program or the parent left open (exec's or posix_spawn's state), by number. */
  readonly inherited = new Map<number, FsDescriptor>();
  /** Set for a worker thread: how it ends (its Worker told, the thread alone ended). Does not return. */
  exitHook: ((code: number) => never) | null = null;

  /** The parent now: the kernel says in the header when the first has ended. */
  get ppid(): number { return Atomics.load(this.header, PARENT_WORD) || this.#ppid; }

  constructor(init: StartMessage) {
    this.thread = init.thread?.tid ?? 0;
    this.client = new Client(new RingConn(init.sab), interfaces);
    this.core = this.client.core<KernelCore>();
    this.kernel = this.client.lookup<KernelProcess>("ossys:kernel/process@0.2");
    this.header = new Int32Array(init.sab, 0, HEADER_WORDS);
    this.stdio = init.stdio.map((h) => this.descriptor(h));
    const root = init.preopens.find((p) => p.name === "/");
    if (!root) throw new Error("a Node program needs the root directory");
    this.root = this.descriptor(root.handle);
    this.pid = init.pid;
    this.#ppid = init.ppid;
    this.uid = init.user?.uid ?? 1000;
    this.gid = init.user?.gid ?? 1000;
    this.groups = init.user?.groups ?? [];
    this.boot = init.boot;
    this.cwd = resolvePath("/", init.env.find(([k]) => k === "PWD")?.[1] ?? "/");
    this.#inherit(init.state);
    this.#tell();
  }

  /** A handle of the process's as a descriptor. */
  descriptor(handle: number): FsDescriptor {
    return this.client.wrap("ossys:fs/types@0.11.0#descriptor", handle) as unknown as FsDescriptor;
  }

  /** What exec passed on from the program before (the POSIX personality's state, JSON): close-on-exec handles, the umask, what is ignored. */
  #inherit(state: Uint8Array | undefined): void {
    if (!state) return;
    let saved: { umask?: number; close?: number[]; actions?: [number, number, number, number][]; fds?: [number, number, boolean][]; files?: { handle: number }[] };
    try { saved = JSON.parse(new TextDecoder().decode(state)); } catch { return; }
    if (typeof saved.umask === "number") this.umask = saved.umask & 0o777;
    for (const [fd, file, cloexec] of saved.fds ?? []) { const h = saved.files?.[file]?.handle; if (fd > 2 && !cloexec && typeof h === "number" && h > 0) this.inherited.set(fd, this.descriptor(h)); }
    // (A thread starts from the program's start message: what its first thread closed then is not closed again.)
    if (!this.thread) for (const handle of saved.close ?? []) { try { this.descriptor(handle).drop(); } catch { /* gone already */ } }
    // (SIG_IGN is 1: an ignored signal stays ignored across exec, as on Linux.)
    for (const [sig, handler] of saved.actions ?? []) if (handler === 1 && sig >= 1 && sig <= 31) this.#ignored |= bit(sig);
  }

  // ---- paths ----

  /** `path` made absolute against the working directory, with "." and ".." taken out (no links followed). */
  abs(path: string): string { return resolvePath(this.cwd, path); }
  /** `path` as FileSwitch walks it from the root (see walkPath). */
  walk(path: string): string { return walkPath(this.cwd, path); }

  /** Who owns what a stat describes: root for the system's filing systems, the user for the rest. */
  ownerOf(dev: bigint, kind: Parameters<typeof rootOwns>[1]): [uid: number, gid: number] {
    return rootOwns(dev, kind) ? [0, 0] : [this.uid, this.gid];
  }

  // ---- signals ----

  /** Signals the process handles: told to the kernel, so that it interrupts waits for them rather than applying their default action. */
  setCaught(sig: number, on: boolean): void {
    const was = this.#caught;
    this.#caught = on ? this.#caught | bit(sig) : this.#caught & ~bit(sig);
    if (this.#caught !== was) this.#tell();
  }
  setIgnored(sig: number, on: boolean): void {
    const was = this.#ignored;
    this.#ignored = on ? this.#ignored | bit(sig) : this.#ignored & ~bit(sig);
    if (this.#ignored !== was) this.#tell();
  }
  caught(sig: number): boolean { return (this.#caught & bit(sig)) !== 0; }
  #tell(): void { if (!this.thread) this.kernel.setSignals(this.#caught >>> 0, this.#ignored >>> 0, 0); }

  /**
   * Takes the signals that have arrived off the call buffer, to be dispatched by the event loop. A waiting call made
   * while a signal the process handles is pending is interrupted at once (the kernel's rule), so this is done before
   * any such call is made again.
   */
  takeSignals(): void {
    const due = Atomics.load(this.header, SIGNAL_WORD) & ~RT_WAITING;
    if (due) {
      const had = Atomics.and(this.header, SIGNAL_WORD, ~due) & due;
      this.#taken |= had;
    }
  }
  /** The signals taken and not yet dispatched, which are then forgotten. */
  drainSignals(): number[] {
    this.takeSignals();
    const out: number[] = [];
    for (let n = 1; n <= 31; n++) if (this.#taken & bit(n)) out.push(n);
    this.#taken = 0;
    return out;
  }
  /** Whether a signal is waiting to be dispatched. */
  signalled(): boolean { return this.#taken !== 0 || (Atomics.load(this.header, SIGNAL_WORD) & ~RT_WAITING) !== 0; }

  /** Sleeps up to `ms` (Infinity: until a signal), waking early for a signal. The time asleep is not processor time. */
  sleep(ms: number): void {
    const seen = Atomics.load(this.header, SIGNAL_WORD);
    if ((seen & ~RT_WAITING) !== 0 || this.#taken) return;
    meteredWait(this.header, SIGNAL_WORD, seen, ms === Infinity ? undefined : Math.max(0, ms));
  }

  /**
   * Makes a call that may wait (a write to a full pipe, a read of a terminal) until it is not interrupted: an
   * interruption is a signal, which is taken for the event loop, and the call is made again.
   */
  again<T>(call: () => Result<T, FsErrno>): Result<T, FsErrno> {
    for (;;) {
      const r = call();
      if (r.ok || r.error !== "intr") return r;
      this.takeSignals();
    }
  }

  /** Ends the process. Does not return: the kernel ends the worker. */
  exit(code: number): never {
    if (this.exitHook) this.exitHook(code | 0);
    this.core.exit(code | 0);
    for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  }
}

let current: Sys | null = null;
/** The process's link to the kernel. */
export function sys(): Sys {
  if (!current) throw new Error("the Node personality has not started");
  return current;
}
export function startSys(init: StartMessage): Sys {
  current = new Sys(init);
  return current;
}

/** `path` made absolute against `cwd`, "." and ".." taken out by name (as the POSIX personality's resolvePath). */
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
 * A path as FileSwitch is to walk it, from the root without the leading "/": `path` after `cwd`, a ".." at the start
 * taken off against `cwd` and one after a name kept, since that name may be a link (the POSIX personality's walkPath,
 * kept here so that the Node runtime does not load the POSIX personality).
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
