// ptrace for OSSys's own programs (ADR 0150, stage 1). A part of the POSIX personality whose object is made only in a
// program that imports `ossys.ptrace` (a tracer, and the child it forks: packages/c/include/ossys/ptrace.h), that is
// started traced (process-worker.ts) or that a tracer attaches to while it runs (posix.ts, `#deliver`): what any other
// program pays is one test of a field at a system call's entry and one at its exit (posix.ts, `syscall`). An attach
// comes when nothing can be loaded, so this file is also loaded, and no object made, for a program started while some
// program holds the grant to attach (`ProcessInit.attach`): no other can be attached to, and the kernel refuses it.
//
// One process cannot reach into another: each is a WebAssembly instance with its own memory. So, as Blink's ptrace
// does for Linux programs (ADR 0140), a traced program stops itself and answers for itself. Tracer and tracee meet in
// a slot (a region of the buffer processes share), which holds the tracee, its tracer, its state, the wait status of
// its stop, its options and a buffer.
//
// A slot is a region of its own, and no name finds it: its tracer holds one for each tracee, and a tracee holds its
// own and no other, so a tracee reaches its own slot and nobody else's (the audit in ADR 0150). The tracer makes the
// region and tells its token to the program it starts (a fork's child inherits the handle, and drops every other
// region of ptrace's it inherited); a running program a tracer attaches to is given the handle by the kernel, which
// decides who may (kernel.ts, `#attach`); a tracee's child that is followed has a region its parent makes, whose
// token the parent tells its tracer through its own slot. What is in a slot is believed only as far as that: a
// tracer does not trust a tracee's lengths, nor a tracee its tracer's.
//
// The tracee: where Linux would stop it (a system call's entry and exit under PTRACE_SYSCALL, a signal about to be
// delivered, exec, fork and exit as its options ask, a stop point of a program loaded with them) it writes the stop's
// status into its slot, sends its tracer SIGCHLD and waits on the slot's command word (#stop). What needs its memory,
// its stack or its program it does itself between two waits; a command to go on ends the stop. A tracer that has gone
// lets it go.
//
// The tracer: its wait looks in its slots for a tracee's stop before it asks the kernel for a child's (wait), and
// sleeps on its own signal word, which SIGCHLD changes: a process with this part has the kernel send it SIGCHLD
// though it has no handler. ptrace's requests read and write the slot, or put a command in it and wait for the
// tracee's answer.
//
// A tracee with threads is one tracee: each thread has an object of this class on the one slot, the thread that stops
// answers, and the others are stopped with it (trace-threads.ts). One with threads that is attached to is the same from
// then on: the thread that takes the request says so to the others (`attached`, `tracing`). It traces nothing itself.
//
// Not here: PTRACE_LISTEN (EPERM). A tracee's
// children are followed where its tracer asked (PTRACE_O_TRACEFORK for a fork's, TRACEVFORK for a posix_spawn's): the
// child has a slot with the same tracer and options, and stops with SIGSTOP before anything of it runs. It is not its
// tracer's child, so its end is reported through its slot, as an attached program's is. A forked child has no stop
// points (it runs the program as its file has it), and neither has a program attached to, unless it was started to be
// debugged later (process-worker.ts, OSSYS_DEBUGGABLE).
import { FsOpenFlags, KernelWaitOptions, err, ok, meteredWaitOn, type FsDescriptor, type KernelProcess, type KernelWaitStatus, type Result, type SyncRegion, type SyncRegions } from "@ossys/abi/process";
import { ThreadStops, type Place } from "./trace-threads.ts";

const E = { PERM: 1, SRCH: 3, IO: 5, AGAIN: 11, FAULT: 14, INVAL: 22, NOSYS: 38 };
const SIGILL = 4, SIGFPE = 8, SIGSEGV = 11, SIGKILL = 9, SIGTRAP = 5, SIGCHLD = 17, SIGCONT = 18, SIGSTOP = 19, SIGTSTP = 20, SIGTTIN = 21, SIGTTOU = 22, SIGURG = 23, SIGWINCH = 28;
const SIGNAL_WORD = 4;
const SYS_SCHED_YIELD = 124, SYS_EXECVE = 221;
const bit = (sig: number) => (1 << (sig - 1)) >>> 0;
/** What a traced process has the kernel send it and not act on: every signal below 32 but SIGKILL and SIGSTOP, which are the kernel's alone. */
const ALL = (0x7fffffff & ~(bit(SIGKILL) | bit(SIGSTOP))) >>> 0;

/** ptrace's requests (ptrace(2)), and OSSys's own two (packages/c/include/ossys/ptrace.h). */
const REQ = {
  TRACEME: 0, PEEKTEXT: 1, PEEKDATA: 2, POKETEXT: 4, POKEDATA: 5, CONT: 7, KILL: 8, SINGLESTEP: 9, ATTACH: 16, DETACH: 17, SYSCALL: 24,
  SETOPTIONS: 0x4200, GETEVENTMSG: 0x4201, GETSIGINFO: 0x4202, GETREGSET: 0x4204, SETREGSET: 0x4205, SEIZE: 0x4206, INTERRUPT: 0x4207,
  LISTEN: 0x4208, GET_SYSCALL_INFO: 0x420e, OSSYS_STEP: 0x4f01, OSSYS_SPAWN: 0x4f02, OSSYS_THREAD: 0x4f03,
} as const;
export const OPTION = { SYSGOOD: 1, FORK: 2, VFORK: 4, CLONE: 8, EXEC: 16, VFORKDONE: 32, EXIT: 64, EXITKILL: 0x100000, STOPS: 0x01000000, STACKS: 0x02000000 } as const;
const OPTIONS = 0x7f | OPTION.EXITKILL | OPTION.STOPS | OPTION.STACKS;
const EVENT = { FORK: 1, VFORK: 2, EXEC: 4, VFORKDONE: 5, EXIT: 6, STOP: 128 } as const;
/** The register sets: NT_PRSTATUS (struct user_regs_struct), OSSys's own three, and (inside this file) PTRACE_GET_SYSCALL_INFO's. */
const SET = { PRSTATUS: 1, STOPS: 0x4f530001, FRAMES: 0x4f530002, PLACES: 0x4f530003, LOCALS: 0x4f530004, THREADS: 0x4f530005, SYSCALL_INFO: -1 } as const;
const ARCH = 0x40004f57;
const TRAP = { BRKPT: 1, TRACE: 2 };

/** How many tracees a tracer may have; a slot's size (a region each), and a transfer's bytes within it. */
const SLOTS = 32, SLOT = 5120, DATA = 4096;
/** A slot's words (byte offsets), then the token of a followed child's slot, the siginfo of its stop and a transfer's bytes. */
const S = {
  pid: 0,        // the tracee: 0 for a slot nobody has (offered to a fork's child, or given up), -1 for one kept for a program about to start
  tracer: 4,
  state: 8,      // RUNNING, STOPPED, ENDED (one that is not its tracer's child: `status` is then its end's), or an attach asked or refused
  status: 12,    // the stop's wait status
  reported: 16,  // the tracer's wait has given this stop
  options: 20,   // PTRACE_SETOPTIONS's
  command: 24,   // what the tracer asks of the stopped tracee (the tracee waits on this word)
  reply: 28,     // set when the tracee has done it (the tracer waits on this word)
  result: 32,    // 0, or the errno
  sig: 36,       // the signal the tracee goes on with
  mode: 40,      // how it was last told to go on: CONT or SYSCALL
  length: 44,    // a transfer's bytes
  address: 48,   // a transfer's address in the tracee, or its offset in a register set
  message: 52,   // PTRACE_GETEVENTMSG's
  inject: 56,    // a signal the tracer has for it that the kernel would act on unseen (SIGSTOP), carried by SIGCONT; INTERRUPT for PTRACE_INTERRUPT
  arg: 60,       // a command's own: which register set, which step
  stops: 64,     // how many stop points its program has
  parent: 68,    // its parent, where that is not its tracer (a followed child, a program attached to: the kernel tells its tracer nothing of it)
  seized: 72,    // attached to by PTRACE_SEIZE
  thread: 76,    // in a program with threads, whose registers and stack are asked for, and which thread steps: the one that stopped, until the tracer names another
  child: 80,     // 32 bytes: the token of the slot it made for the child it is making, until its tracer has taken it
  siginfo: 128, buffer: 1024,
} as const;
const RUNNING = 0, STOPPED = 1, ENDED = 2, ATTACHING = 3, SEIZING = 4, REFUSED = 5;
const INTERRUPT = -1;
/** What the kernel takes, by `queue-signal`, as a request to attach: no signal has this number (bit 31 of the signal word is the kernel's). */
const ATTACH_SIGNAL = 32;
/** How long PTRACE_ATTACH waits for a program to answer (it does at its next system call or loop check), in milliseconds. */
const ATTACH_WAIT = 5000;
/** What a stop is of a system call (PTRACE_SYSCALL_INFO's op). */
const KIND = { NONE: 0, ENTRY: 1, EXIT: 2 } as const;
/** What the tracer asks beyond ptrace's own requests. */
const ASK = { PEEK: 0x100, POKE: 0x101, GET: 0x102, SET: 0x103 } as const;
/** How often a stopped tracee looks whether its tracer still is, in milliseconds. */
const WATCH = 500;

/** What stop points (stops.ts) offer: the program was loaded with a check before each statement. */
export interface StopPoints {
  /** Where the stop points' bytes are in the program's memory, and each one's place (an offset in the code section). */
  readonly table: number;
  readonly places: number[];
  /** Which global is the stack pointer. */
  readonly global: number;
  /** The program is instantiated: `hit` is called at a check that stops (`stepped`: by a step, not a breakpoint), `leave` as it runs on. */
  attach(instance: WebAssembly.Instance, hit: (id: number, base: number, stepped: boolean) => void): void;
  /** The call stack now (or the one `stack` tells, an engine's error's), innermost first, as [place, frame base]; `id` and `base` are the stop point's, if it is at one (-1, 0). `locals`: the local that holds each frame's base (-1: none). */
  frames(id: number, base: number, stack?: string): { frames: [number, number][]; cut: boolean; locals?: number[] };
  /** It is to stop at the next statement: 0 anywhere, 1 no deeper than now, 2 shallower. */
  step(kind: number, id: number, base: number): void;
  /** A step this thread was told to make is begun, from where it is. */
  begin(id?: number, base?: number): void;
  /** Every breakpoint cleared and no step under way: it runs on undebugged. */
  clear(): void;
  /** Threads: `stops` is what they stop one another by, and `rest` says where this one is before it waits. All are to stop at their next check (`on`), or need not; `keep`: this one has begun a step. What a new thread's worker is given. */
  join(stops: ThreadStops, rest: (id: number, base: number) => void): void;
  halt(on: boolean, keep?: boolean): void;
  share(): unknown;
}

/** What an exec or a posix_spawn passes of a traced process to the program's worker: first in the state, so that the worker sees it at once (process-worker.ts). */
export interface SavedTrace {
  stops: 0 | 1;
  /** The token of this process's slot ("": none, or `handle` says), and its tracer (0: a fork's child offered a slot, which may yet say PTRACE_TRACEME). */
  table: string; tracer: number;
  /** The slot's region as a handle the process already holds: a fork's child's (inherited), an exec's (its own). */
  handle?: number;
  /** A tracee's child, followed: it stops before it runs. */
  followed?: 1;
  /** A fork's child: the handles on ptrace's regions it inherited that are not its own, which it gives up before it runs. */
  drop?: number[];
}

/** What a new thread's worker is given in a process that is traced or may yet be (ThreadImage.trace). */
export interface ThreadTrace { /** The block the threads stop one another by. */ threads: SharedArrayBuffer; /** Its program with stop points (stops.ts). */ stops?: unknown }

/** What this part needs of the personality. */
export interface TraceHost {
  pid: number; ppid: number; tid: number;
  /** Whether it has made a thread; its thread group's slots and thread ids (its own alone, if it has not); and this thread's slot. */
  many(): boolean;
  group(): [number, number][];
  slot(): number;
  /** Calls every other thread to look whether the program is traced (`summoned`): all of them (`first`), or again those that have not yet. */
  summon(first: boolean): void;
  /** Runs what waits for other threads without the thread group's lock, if this thread holds it. */
  unheld<T>(f: () => T): T;
  /** The stop points the program was loaded with (traced from its start, or to be attached to: OSSYS_DEBUGGABLE), and its instance. */
  stops: StopPoints | undefined;
  instance(): WebAssembly.Instance;
  /** Made by fork and not since replaced by exec; a program with threads; one that imports `ossys.ptrace` (a tracer, or its fork). */
  forked: boolean; threads: boolean; tracer: boolean;
  process: KernelProcess;
  regions(): SyncRegions | null | undefined;
  /** A region for a handle number this process holds; undefined where there are none. */
  wrapRegion: ((handle: number) => SyncRegion) | undefined;
  shared: SharedArrayBuffer | undefined;
  /** The process's signal word's array, and the one its waits are metered on. */
  signals: Int32Array; meter: Int32Array;
  root: FsDescriptor;
  exe(): string;
  memory(): ArrayBufferLike;
  /** The stack pointer in memory. */
  sp(): number;
  /** Whether this process is traced now, and which signals the kernel is to send it whatever it does with them. */
  set(traced: boolean, catching: number): void;
  /** Has the kernel act on `sig` by its default, which it otherwise leaves to this process. */
  byDefault(sig: number): void;
  /** In a wait: runs the handlers of signals due; true if one ran (the wait is cut short). */
  interrupted(seen: number): boolean;
  /** Bit 31 of the signal word is set while this process is stopped for its tracer: if that is a tracer asking to attach, it is answered (`attached`). */
  asked(): void;
  /** Sleeps until the signal word is no longer `seen`, or `ms` pass. */
  sleep(seen: number, ms: number): void;
}

const words = (n: number[]) => new Uint8Array(Uint32Array.from(n).buffer);

/** What a wait reports: a child's change of state, or a tracee's stop (`code` is then the stop's signal, with what ptrace adds to it). */
export type Waited = KernelWaitStatus | { pid: number; state: "trapped"; code: number; signal: number };

/** A slot: where it is in the shared buffer, and the region that it is. */
interface Slot { s: number; region: SyncRegion; offer?: number }

export class Ptrace {
  readonly #h: TraceHost;
  #w: Int32Array | null = null;
  #u8: Uint8Array | null = null;
  /** A tracer's: its tracees' slots, a region each (`offer`: made for a fork's child, -1 until its number is known, which may say PTRACE_TRACEME). Whether SIGCHLD is asked of the kernel for its wait. */
  readonly #mine: Slot[] = [];
  #watching = false;
  /** A tracee's: its slot's region and where it is (-1: not traced), and who traces it. */
  #region: SyncRegion | null = null;
  #slot = -1;
  #tracer = 0;
  /** A fork's child's: the slot it was offered, for PTRACE_TRACEME. */
  #offered: SavedTrace | undefined;
  /** A tracer's: the slot kept for the program it starts next (PTRACE_OSSYS_SPAWN), or for the child it is forking. A tracee's: the one it made for the child it is making. */
  #pending: Slot | undefined;
  #offer: Slot | undefined;
  #follow: Slot | undefined;
  /** A followed child that has not yet stopped for its tracer. */
  #born = false;
  /** A tracee's: the system call it is in (number, six arguments, result), and what kind of stop it is at. */
  readonly #regs = new Int32Array(8).fill(-1);
  #kind = 0;
  /** The stop point it is at, and that check's frame base. */
  #at: [number, number] = [-1, 0];
  /** The program has trapped: the engine's account of the stack it was on. */
  #fallen: string | undefined;
  #stops: StopPoints | undefined;
  /** Where the program's code section begins in its file (for a program without stop points: found when first asked). */
  #code: number | undefined;
  /** Threads: what they stop one another by; and which step the tracer asked for, of which thread, at this stop. */
  #all: ThreadStops | undefined;
  #next: [number, number] = [0, 0];
  /** This thread has just come to be traced, and has not yet said where it is: it says all, whatever its tracer has asked for (which it has had no time to). */
  #fresh = false;

  /** `threads`: in a thread that is not its process's first, the threads' block. */
  constructor(host: TraceHost, saved?: SavedTrace, threads?: SharedArrayBuffer) {
    this.#h = host;
    this.#stops = host.stops;
    if (threads) { this.#block(threads); this.tracing(); return; }
    if (!saved || typeof saved.table !== "string") return;
    if (host.forked) {
      // (What a fork's child inherited of its parent's slots, its tracees' and its own: none of them is the child's.)
      if (Array.isArray(saved.drop)) for (const handle of saved.drop.slice(0, 2 * SLOTS + 4)) this.#wrap(handle)?.drop();
      if (!saved.followed) { this.#offered = saved; return; }
    }
    this.#resume(saved);
  }

  // ---- The slots ----------------------------------------------------------------------------------

  #wrap(handle: unknown): SyncRegion | undefined {
    try { return Number.isInteger(handle) && (handle as number) > 0 ? this.#h.wrapRegion?.(handle as number) : undefined; } catch { return undefined; }
  }
  /** Where a region that is to be a slot lies in the shared buffer: -1 if it is no region, or too small. */
  #place(region: SyncRegion): number {
    const shared = this.#h.shared;
    if (!shared) return -1;
    try {
      const place = region.place() as { offset: number; size: number } | undefined;
      if (!place || !Number.isInteger(place.offset) || place.offset < 0 || place.offset & 3 || !(place.size >= SLOT) || place.offset + SLOT > shared.byteLength) return -1;
      this.#map(shared);
      return place.offset;
    } catch { return -1; }
  }
  #map(shared: SharedArrayBuffer): void { this.#w ??= new Int32Array(shared); this.#u8 ??= new Uint8Array(shared); }
  /** The slot this process is told of: by a handle it holds, or by its token. */
  #told(saved: SavedTrace): Slot | undefined {
    let region: SyncRegion | undefined;
    if (saved.handle !== undefined) region = this.#wrap(saved.handle);
    else if (/^[0-9a-f]{32}$/.test(saved.table)) { const r = this.#h.regions()?.open(saved.table); if (r?.ok) region = r.value; }
    if (!region) return undefined;
    const s = this.#place(region);
    if (s < 0) { region.drop(); return undefined; }
    return { s, region };
  }
  #handle(region: SyncRegion): number { return (region as unknown as { handle: number }).handle; }
  #get(slot: number, word: number): number { return Atomics.load(this.#w!, (slot + word) >> 2); }
  #put(slot: number, word: number, value: number): void { Atomics.store(this.#w!, (slot + word) >> 2, value); }
  #alive(pid: number): boolean { const r = this.#h.process.kill(pid, 0); return r.ok || r.error !== "not-found"; }

  /**
   * A new slot, this process's to hold, for `pid` (-1: a program yet to be started; 0: whoever takes it), traced by
   * `tracer`: undefined when it has as many as it may, or no region is to be had.
   */
  #make(pid: number, tracer: number, options: number): Slot | undefined {
    // (One given up by its tracee, or offered to a fork's child that has ended without it, is forgotten first.)
    for (const e of [...this.#mine]) if (e !== this.#pending && e !== this.#offer && this.#get(e.s, S.pid) === 0 && !(e.offer && this.#alive(e.offer))) this.#forget(e);
    if (this.#mine.length >= SLOTS) return undefined;
    const r = this.#h.regions()?.create(SLOT);
    if (!r?.ok) return undefined;
    const s = this.#place(r.value);
    if (s < 0) { r.value.drop(); return undefined; }
    this.#put(s, S.options, options);
    this.#put(s, S.mode, REQ.CONT);
    this.#put(s, S.tracer, tracer);
    this.#put(s, S.pid, pid);
    return { s, region: r.value };
  }
  /** A tracer's: the slot is its tracee's no longer (which, if it waits there, finds its tracer another and runs on), and is forgotten. */
  #forget(e: Slot): void {
    const at = this.#mine.indexOf(e);
    if (at >= 0) this.#mine.splice(at, 1);
    this.#put(e.s, S.tracer, 0);
    Atomics.notify(this.#w!, (e.s + S.command) >> 2);
    try { e.region.drop(); } catch { /* (the Sync module has gone) */ }
  }

  /** The slots of followed children that this process's tracees have made since it last looked are taken among its own. */
  #adopt(): void {
    for (const e of [...this.#mine]) {
      if (!this.#get(e.s, S.child) || this.#get(e.s, S.tracer) !== this.#h.pid) continue;
      const token = String.fromCharCode(...this.#u8!.subarray(e.s + S.child, e.s + S.child + 32));
      const child = this.#mine.length < SLOTS ? this.#told({ stops: 0, table: token, tracer: 0 }) : undefined;
      // (Believed as far as this: it is a slot whose tracer is this process; what it says of itself is its own word.)
      if (child && this.#get(child.s, S.tracer) === this.#h.pid && !this.#mine.some((m) => m.s === child.s)) this.#mine.push(child);
      else child?.region.drop();
      this.#put(e.s, S.child, 0);
      Atomics.notify(this.#w!, (e.s + S.child) >> 2);
    }
  }

  /** The slot of `pid`, a tracee of this process: its entry, or undefined. */
  #entry(pid: number): Slot | undefined {
    if (pid <= 0) return undefined;
    this.#adopt();
    return this.#mine.find((e) => this.#get(e.s, S.pid) === pid && this.#get(e.s, S.tracer) === this.#h.pid);
  }
  #find(pid: number): number { return this.#entry(pid)?.s ?? -1; }

  // ---- The tracee ---------------------------------------------------------------------------------

  /** PTRACE_TRACEME: the parent is the tracer. Only for a process made by fork, whose parent ran the same program, has this part too, and offered it a slot. */
  #traceme(data: number): number {
    if (this.#slot >= 0 || !this.#h.forked || this.#h.threads || !this.#offered) return -E.PERM;
    const e = this.#told(this.#offered);
    this.#offered = undefined;
    if (!e || this.#get(e.s, S.tracer) !== this.#h.ppid || Atomics.compareExchange(this.#w!, (e.s + S.pid) >> 2, 0, this.#h.pid) !== 0) { e?.region.drop(); return -E.PERM; }
    this.#put(e.s, S.options, data & OPTION.STOPS);
    this.#region = e.region; this.#slot = e.s; this.#tracer = this.#h.ppid;
    this.#h.set(true, ALL);
    return 0;
  }

  /**
   * A program started traced (an exec of a traced process, a tracer's PTRACE_OSSYS_SPAWN, a tracee's child that is
   * followed): its slot is there already. What it is told is its starter's word: it must be a slot that names it.
   */
  #resume(saved: SavedTrace): void {
    const e = this.#told(saved);
    if (!e) return;
    const s = e.s, pid = this.#get(s, S.pid);
    if (!saved.tracer || this.#get(s, S.tracer) !== saved.tracer || (pid !== this.#h.pid && Atomics.compareExchange(this.#w!, (s + S.pid) >> 2, -1, this.#h.pid) !== -1)) { e.region.drop(); return; }
    this.#region = e.region; this.#slot = s; this.#tracer = saved.tracer;
    this.#put(s, S.stops, this.#stops ? this.#stops.places.length : 0);
    if (saved.tracer !== this.#h.ppid) this.#put(s, S.parent, this.#h.ppid);
    this.#born = saved.followed === 1;
    this.#block()?.begin(s, this.#handle(e.region), saved.tracer);
    this.#h.set(true, ALL);
  }

  // ---- Its threads (trace-threads.ts) ---------------------------------------------------------------

  /** The block (made, if this is the first to want it), in a program with threads. */
  #block(sab?: SharedArrayBuffer): ThreadStops | undefined {
    if (!this.#all && this.#h.threads) {
      this.#all = new ThreadStops(this.#h.meter, this.#h.tid, this.#h.slot, sab);
      this.#stops?.join(this.#all, (id, base) => { if (this.tracing()) this.#rest(id, base); });
    }
    return this.#all;
  }
  /**
   * Whether this process is traced, as this thread now knows: with threads, another may have been the one a tracer came
   * to, or that let it go, and this one then takes up its part of that, or lays it down.
   */
  tracing(): boolean {
    const all = this.#all;
    if (!all?.gone()) return this.#slot >= 0;
    const was = this.#slot >= 0, now = all.told(), shared = this.#h.shared;
    const region = now && shared ? this.#wrap(now.handle) : undefined;
    this.#slot = -1; this.#region = null;
    if (now && region && shared) {
      this.#map(shared);
      this.#slot = now.slot; this.#region = region; this.#tracer = now.tracer;
      this.#regs.fill(-1);
      this.#fresh = true;
      this.#h.set(true, ALL);
    } else if (was) this.#h.set(false, 0);
    return this.#slot >= 0;
  }
  /** Called to look (TraceHost.summon), in a system call: this thread is stopped with the rest, if there is a tracer and its stop is on. */
  summoned(): void {
    if (!this.tracing()) return;
    this.#rest(-1, 0);
    this.#h.unheld(() => this.#all!.wait());
  }

  /** This thread is at rest where it is. (Only a debugger wants every thread's stack, and says so by an option.) */
  #rest(id: number, base: number): void {
    const debugged = this.#fresh || (this.#get(this.#slot, S.options) & (OPTION.STOPS | OPTION.STACKS)) !== 0;
    let place: Place | null = null;
    this.#fresh = false;
    if (debugged) {
      const f = this.#stops ? this.#stops.frames(id, base) : this.#raw(undefined);
      place = { id, sp: this.#h.sp(), cut: f.cut, frames: f.frames, locals: f.locals ?? [] };
    }
    this.#all!.rest(place);
  }
  /** A system call is over, and the program goes on: here a thread stops for another's stop. */
  back(): void { if (this.tracing() && this.#all) { this.#all.run(); this.#stops?.begin(); } }
  /** This thread is making another, in `slot`: what its worker is given, in a process that is traced or may yet be. */
  threadMade(slot: number): ThreadTrace | undefined {
    const all = this.#block();
    if (!all) return undefined;
    // (Whichever thread a tracer comes to, this one's checks must be able to stop it.)
    this.#attachStops(this.#h.instance());
    all.made(slot);
    return { threads: all.sab, ...(this.#stops ? { stops: this.#stops.share() } : {}) };
  }
  /** A thread that is not the first is about to run. (It may have been made before a tracer came, and it looks after its slot was taken: it is called, or finds out here.) */
  threadStarted(instance: WebAssembly.Instance): void {
    this.#attachStops(instance);
    this.back();
  }

  /**
   * A tracer asks to trace this process as it runs (posix.ts, `#deliver`: the kernel, which decided that it may ask,
   * gave this process `handle`, the slot the tracer made). The program may have said no (`dumpable`), and a process
   * has one tracer: the slot then says it is refused, and nothing of it is kept. PTRACE_ATTACH's stop is SIGSTOP's.
   * With threads, whichever came to the request answers it, and calls the others.
   */
  attached(tracer: number, handle: number, dumpable: boolean): void {
    const region = this.#wrap(handle);
    if (!region) return;
    const s = this.#place(region), w = this.#w!, asked = s < 0 ? 0 : this.#get(s, S.state);
    // (Not a slot that asks for this process: its tracer gave up waiting, or it is something else.)
    if (s < 0 || this.#get(s, S.pid) !== this.#h.pid || this.#get(s, S.tracer) !== tracer || (asked !== ATTACHING && asked !== SEIZING)) { region.drop(); return; }
    const all = this.#block(), answer = (state: number) => {
      const took = Atomics.compareExchange(w, (s + S.state) >> 2, asked, state) === asked;
      Atomics.notify(w, (s + S.state) >> 2);
      return took;
    };
    // (One thread at a time: another may be answering another tracer.)
    let may = dumpable && tracer !== this.#h.pid && !this.tracing();
    while (may && all && !all.hold()) { all.wait(); may = !this.tracing(); }
    if (may && this.tracing()) { may = false; all!.release(0, 0); }
    if (!may) { answer(REFUSED); region.drop(); return; }
    // (All is in place before the tracer hears of it: its first request, an interrupt, may come at once.)
    this.#region = region; this.#slot = s; this.#tracer = tracer;
    if (this.#stops) { this.#put(s, S.stops, this.#stops.places.length); this.#attachStops(this.#h.instance()); }
    this.#put(s, S.seized, asked === SEIZING ? 1 : 0);
    if (tracer !== this.#h.ppid) this.#put(s, S.parent, this.#h.ppid);
    this.#regs.fill(-1);
    all?.begin(s, this.#handle(region), tracer);
    this.#h.set(true, ALL);
    if (!answer(RUNNING)) this.#release(); // (It gave up meanwhile.)
    else {
      if (this.#h.many()) { this.#fresh = true; this.#rest(-1, 0); this.#h.summon(true); }
      if (asked === ATTACHING) { this.#stop((SIGSTOP << 8) | 0x7f, KIND.NONE, 0, tracer); return; }
    }
    all?.release(0, 0);
  }

  /** What an exec passes on, for the program's worker to see before it loads the program: undefined if it is not traced. */
  save(): SavedTrace | undefined {
    if (!this.tracing()) return undefined;
    return { stops: this.#get(this.#slot, S.options) & OPTION.STOPS ? 1 : 0, table: "", tracer: this.#tracer, handle: this.#handle(this.#region!) };
  }

  /** It is traced no longer: its tracer has gone, or let it go. */
  #release(): void {
    const s = this.#slot, kill = s >= 0 && (this.#get(s, S.options) & OPTION.EXITKILL) !== 0 && this.#get(s, S.tracer) === this.#tracer && !this.#alive(this.#tracer);
    this.#stops?.clear();
    this.#all?.end();
    this.#giveUp();
    this.#h.set(false, this.#watching ? bit(SIGCHLD) : 0);
    // (PTRACE_O_EXITKILL, where the tracer ended in a way that left it no time to say so.)
    if (kill) this.#h.process.kill(this.#h.pid, SIGKILL);
  }
  /** Its slot is nobody's (unless it holds its end, for its tracer to read), and its region is let go. */
  #giveUp(): void {
    const s = this.#slot;
    if (s >= 0 && this.#get(s, S.state) !== ENDED) Atomics.compareExchange(this.#w!, (s + S.pid) >> 2, this.#h.pid, 0);
    this.#slot = -1;
    try { this.#region?.drop(); } catch { /* (the Sync module has gone) */ }
    this.#region = null;
    this.#unfollow();
  }

  /**
   * The tracee stops: `status` is what its tracer's wait gives, `code` the siginfo's. It comes back when the tracer
   * says go on, with the signal the tracer gave; or when the tracer has gone, with `otherwise`.
   */
  #stop(status: number, kind: number, code: number, sender = 0, otherwise = 0): number {
    const all = this.#all;
    if (!all) return this.#stopped(status, kind, code, sender, otherwise);
    if (!this.tracing()) return otherwise;
    if (this.#h.many()) this.#rest(...this.#at);
    if (!all.take()) { this.tracing(); return otherwise; }
    // (At a system call's own stop the others need not stop: they wait only if they come to one.)
    const every = kind === KIND.NONE;
    if (every) { this.#stops?.halt(true); all.settle(() => this.#h.group(), () => this.#h.summon(false)); }
    this.#put(this.#slot, S.thread, this.#h.tid);
    this.#next = [0, 0];
    try { return this.#stopped(status, kind, code, sender, otherwise); } finally {
      const [stepper, how] = this.#next;
      if (every) this.#stops?.halt(false, stepper === this.#h.tid);
      all.release(stepper, how);
    }
  }
  #stopped(status: number, kind: number, code: number, sender: number, otherwise: number): number {
    const s = this.#slot, w = this.#w!;
    this.#kind = kind;
    this.#sets.clear();
    this.#stack = undefined;
    const info = this.#u8!.subarray(s + S.siginfo, s + S.siginfo + 128);
    info.fill(0);
    const v = new DataView(info.buffer, info.byteOffset, 128);
    v.setInt32(0, (status >> 8) & 0x7f, true); v.setInt32(8, code, true); v.setInt32(12, sender, true);
    this.#put(s, S.status, status);
    this.#put(s, S.command, 0);
    this.#put(s, S.reported, 0);
    this.#put(s, S.state, STOPPED);
    // (As Linux tells a tracer of a tracee's stop; here it is also what wakes the tracer's wait.)
    if (!this.#h.process.kill(this.#tracer, SIGCHLD).ok) { this.#release(); return otherwise; }
    for (;;) {
      // (A program killed while it waits here may wake once more before its worker ends, and its tracer's region,
      // let go, may by then be another tracee's slot at the same place: it answers nothing there and writes nothing.)
      if (this.#get(s, S.pid) !== this.#h.pid) {
        this.#slot = -1;
        try { this.#region?.drop(); } catch { /* (the Sync module has gone) */ }
        this.#region = null;
        return otherwise;
      }
      const command = Atomics.load(w, (s + S.command) >> 2);
      if (!command) {
        if (meteredWaitOn(this.#h.meter, w, (s + S.command) >> 2, 0, WATCH) === "timed-out") {
          if (this.#get(s, S.tracer) !== this.#tracer || !this.#alive(this.#tracer)) { this.#release(); return otherwise; }
          // (A tracer that blocks SIGCHLD and went to sleep as the signal reached it has not looked at its slots.)
          if (!this.#get(s, S.reported)) this.#h.process.kill(this.#tracer, SIGCHLD);
          // (Another tracer that asks to attach meanwhile is told no now, not when this stop ends.)
          if (Atomics.load(this.#h.signals, SIGNAL_WORD) < 0) this.#h.asked();
        }
        continue;
      }
      let result = 0, going = false, sig = 0;
      const address = this.#get(s, S.address) >>> 0, length = Math.max(0, Math.min(this.#get(s, S.length), DATA));
      if (command === ASK.PEEK || command === ASK.POKE) {
        const memory = new Uint8Array(this.#h.memory());
        const n = Math.max(0, Math.min(length, memory.length - address));
        if (command === ASK.PEEK) this.#u8!.set(memory.subarray(address, address + n), s + S.buffer);
        else memory.set(this.#u8!.subarray(s + S.buffer, s + S.buffer + n), address);
        this.#put(s, S.length, n);
      } else if (command === ASK.GET) {
        const set = this.#set(this.#get(s, S.arg));
        if (!set) result = E.INVAL;
        else {
          const part = set.subarray(Math.min(address, set.length), Math.min(address + length, set.length));
          this.#u8!.set(part, s + S.buffer);
          this.#put(s, S.length, part.length);
        }
      } else if (command === ASK.SET) {
        // The registers written: a system call's arguments at its entry, its result at its exit; the rest are not the tracer's to change.
        const from = new DataView(this.#u8!.buffer, this.#u8!.byteOffset + s + S.buffer, 32);
        if (this.#get(s, S.arg) !== SET.PRSTATUS || length < 32) result = E.INVAL;
        else if (this.#kind === KIND.ENTRY) { for (let i = 1; i <= 6; i++) this.#regs[i] = from.getInt32(i * 4, true); this.#changed = true; }
        else if (this.#kind === KIND.EXIT) { this.#regs[7] = from.getInt32(28, true); this.#changed = true; }
      } else if (command === REQ.CONT || command === REQ.SYSCALL || command === REQ.OSSYS_STEP || command === REQ.DETACH) {
        sig = this.#get(s, S.sig);
        if (command === REQ.OSSYS_STEP) {
          const how = Math.max(0, Math.min(this.#get(s, S.arg), 2)), who = this.#all ? this.#get(s, S.thread) : this.#h.tid;
          this.#next = [who, how];
          if (who === this.#h.tid) this.#stops?.step(how, ...this.#at);
        }
        this.#put(s, S.mode, command === REQ.SYSCALL ? REQ.SYSCALL : REQ.CONT);
        this.#put(s, S.state, RUNNING);
        going = true;
      } else result = E.IO;
      this.#put(s, S.result, result);
      this.#put(s, S.command, 0);
      this.#put(s, S.reply, 1);
      Atomics.notify(w, (s + S.reply) >> 2);
      if (command === REQ.DETACH) this.#release();
      if (going) { this.#at = [-1, 0]; return sig; }
    }
  }
  #changed = false;

  #trap(): number { return SIGTRAP | (this.#get(this.#slot, S.options) & OPTION.SYSGOOD ? 0x80 : 0); }
  #event(event: number, message: number): void {
    this.#put(this.#slot, S.message, message);
    this.#stop(((SIGTRAP | event << 8) << 8) | 0x7f, KIND.NONE, SIGTRAP | event << 8);
  }

  /**
   * A system call's entry (posix.ts, `syscall`): a stop, under PTRACE_SYSCALL. The loop checks' call is not one the
   * program made, and is not shown. Returns the arguments if the tracer changed them.
   */
  enter(n: number, defer: boolean, a: number, b: number, c: number, d: number, e: number, f: number): Int32Array | undefined {
    const r = this.#regs;
    if (this.#all && this.#h.many()) {
      if (!this.tracing()) return undefined;
      this.#rest(-1, 0);
      // (A stop is on: the call waits for its end, so that nothing more of the program is done meanwhile.)
      this.#all.wait();
      if (!this.tracing()) return undefined;
    }
    if (n === SYS_SCHED_YIELD && !defer) return undefined;
    r[0] = n; r[1] = a; r[2] = b; r[3] = c; r[4] = d; r[5] = e; r[6] = f; r[7] = -E.NOSYS;
    if (this.#get(this.#slot, S.mode) !== REQ.SYSCALL) return undefined;
    this.#changed = false;
    const trap = this.#trap();
    this.#stop((trap << 8) | 0x7f, KIND.ENTRY, trap);
    return this.#changed ? r : undefined;
  }

  /** A system call's exit, with its result: a stop, under PTRACE_SYSCALL. Returns the result, which the tracer may have changed. */
  exit(n: number, defer: boolean, result: number): number {
    if (this.#slot < 0 || this.#get(this.#slot, S.mode) !== REQ.SYSCALL || (n === SYS_SCHED_YIELD && !defer)) return result;
    const r = this.#regs;
    if (r[0] !== n) { r.fill(0); r[0] = n; }
    r[7] = result;
    this.#changed = false;
    const trap = this.#trap();
    this.#stop((trap << 8) | 0x7f, KIND.EXIT, trap);
    r[0] = -1;
    return this.#changed ? r[7]! : result;
  }

  /**
   * A signal about to be delivered (a handler run, or the default taken): the tracee stops, and goes on with the
   * signal its tracer gives it, which is returned (0: none). `pid`: who sent it, where the personality knows.
   */
  signal(sig: number, pid: number | undefined): number {
    const s = this.#slot;
    if (s < 0) return sig;
    let code = 0;
    // (SIGSTOP from its tracer, or its own: carried by SIGCONT, since the kernel would act on the real one unseen.)
    if (sig === SIGCONT) {
      const carried = Atomics.exchange(this.#w!, (s + S.inject) >> 2, 0);
      // (PTRACE_INTERRUPT: a stop that is no signal's, and nothing to deliver after it.)
      if (carried === INTERRUPT) { this.#event(EVENT.STOP, 0); return 0; }
      if (carried) { sig = carried; pid = undefined; }
    }
    if (sig === SIGKILL) return sig;
    if (pid === undefined) { const from = this.#h.process.signalOrigin(sig === SIGSTOP ? SIGCONT : sig); pid = from?.pid ?? 0; code = from && from.pid === 0 ? 0x80 : 0; }
    return this.#stop((sig << 8) | 0x7f, KIND.NONE, code, pid, sig);
  }

  /**
   * The program failed with `e`, and its process is about to end for it (process-worker.ts). If that is a trap, its
   * tracer sees it first, as the signal Linux would have sent. The engine has unwound its own stack, but the error
   * tells it, and a trap runs nobody's epilogue: the stack pointer is the faulting frame's still, and the program's
   * memory, where its variables are, is as it was. There is no going on from it: whatever signal comes back, the process ends.
   */
  trapped(e: unknown): void {
    if (!this.tracing() || this.#fallen !== undefined || !(e instanceof Error) || !e.stack?.includes("wasm-function[")) return;
    // (Too deep a recursion is not a RuntimeError: V8's RangeError, Firefox's InternalError.)
    const deep = /call stack|recursion/.test(e.message);
    if (!deep && !(e instanceof WebAssembly.RuntimeError)) return;
    const [sig, code] = !deep && /unreachable/.test(e.message) ? [SIGILL, 2]
      : !deep && /divi|remainder|overflow|unrepresentable|conversion/.test(e.message) ? [SIGFPE, /zero/.test(e.message) ? 1 : 2] : [SIGSEGV, 1];
    this.#fallen = e.stack;
    this.#at = [-1, 0];
    this.#stop((sig << 8) | 0x7f, KIND.NONE, code);
  }

  /**
   * A signal the kernel sent this process only because it is traced (or is a tracer, for SIGCHLD) has no handler:
   * what the kernel would have done with it is done now. One that ends the process is an exit to report first.
   */
  byDefault(sig: number): void {
    if (sig === SIGCHLD || sig === SIGCONT || sig === SIGURG || sig === SIGWINCH) return;
    const stops = sig === SIGTSTP || sig === SIGTTIN || sig === SIGTTOU;
    if (!stops && this.#slot >= 0 && this.#get(this.#slot, S.options) & OPTION.EXIT) this.#event(EVENT.EXIT, sig);
    if (!stops) this.#ended(sig);
    this.#h.byDefault(sig);
  }

  /**
   * A fork is about to be made (posix.ts): what the child is told. The handles on ptrace's regions it will inherit
   * and must give up; and its own slot: the child of a tracee whose tracer follows forks, the one made for it, and
   * otherwise, in a program that may trace (one that imports ptrace), one offered it, in which it can say PTRACE_TRACEME.
   */
  forking(): SavedTrace | undefined {
    if (!this.tracing() && this.#h.threads) return undefined;
    const drop = [...this.#mine.map((e) => e.region), ...(this.#region ? [this.#region] : [])].map((r) => this.#handle(r));
    const follow = this.#following(OPTION.FORK);
    if (follow) return { stops: 0, table: "", tracer: this.#tracer, handle: this.#handle(follow.region), followed: 1, drop };
    if (this.#offer) this.#forget(this.#offer);
    const offer = (this.#offer = this.#h.tracer ? this.#make(0, this.#h.pid, 0) : undefined);
    if (offer) { offer.offer = -1; this.#mine.push(offer); }
    return offer || drop.length ? { stops: 0, table: "", tracer: 0, ...(offer ? { handle: this.#handle(offer.region) } : {}), drop } : undefined;
  }

  /**
   * A tracee whose tracer asked for children of this kind to be followed makes a slot for the one it is making, and
   * tells its tracer the slot's token through its own: the slot, or undefined.
   */
  #following(option: number): Slot | undefined {
    this.#unfollow();
    const s = this.#slot, options = s >= 0 ? this.#get(s, S.options) : 0;
    if (!(options & option)) return undefined;
    // (The token of the child before this one is its tracer's to take first: it has, unless it never looked at that child's event.)
    for (let n = 0; n < 20 && this.#get(s, S.child) && this.#get(s, S.tracer) === this.#tracer; n++) meteredWaitOn(this.#h.meter, this.#w!, (s + S.child) >> 2, this.#get(s, S.child), 50);
    const e = this.#make(-1, this.#tracer, options);
    if (!e) return undefined;
    let token = "";
    try { token = e.region.token(); } catch { /* (no token: no slot) */ }
    if (!/^[0-9a-f]{32}$/.test(token)) { e.region.drop(); return undefined; }
    // (Its first word last and at once: that is what the tracer looks for.)
    for (let i = 31; i >= 4; i--) Atomics.store(this.#u8!, s + S.child + i, token.charCodeAt(i));
    this.#put(s, S.child, token.charCodeAt(0) | token.charCodeAt(1) << 8 | token.charCodeAt(2) << 16 | token.charCodeAt(3) << 24);
    return (this.#follow = e);
  }
  /** The slot made for a child is this process's to hold no longer (its tracer has it, and the child). */
  #unfollow(): void {
    try { this.#follow?.region.drop(); } catch { /* (the Sync module has gone) */ }
    this.#follow = undefined;
  }

  /**
   * A fork or a posix_spawn made a child (posix.ts; 0: it did not): the event, if the tracer asked for it, which is
   * also when the child is its tracee (it has the slot made for it, and stops before it runs).
   */
  forked(child: number, spawned: boolean): void {
    const follow = this.#follow, offer = this.#offer;
    if (offer && !spawned) { this.#offer = undefined; if (child > 0) offer.offer = child; else this.#forget(offer); }
    if (follow) Atomics.compareExchange(this.#w!, (follow.s + S.pid) >> 2, -1, child > 0 ? child : 0);
    if (this.#slot < 0 || child <= 0) { this.#unfollow(); return; }
    const options = this.#get(this.#slot, S.options);
    if (options & (spawned ? OPTION.VFORK : OPTION.FORK)) this.#event(spawned ? EVENT.VFORK : EVENT.FORK, child);
    if (spawned && this.#slot >= 0 && options & OPTION.VFORKDONE) this.#event(EVENT.VFORKDONE, child);
    this.#unfollow();
  }

  /** A tracee that is not its tracer's child ends (`status`: as wait gives it): the kernel tells its parent, and the table its tracer. */
  #ended(status: number): void {
    const s = this.#slot;
    if (s < 0 || !this.#get(s, S.parent) || this.#get(s, S.tracer) !== this.#tracer) return;
    this.#put(s, S.status, status);
    this.#put(s, S.reported, 0);
    this.#put(s, S.state, ENDED);
    this.#h.process.kill(this.#tracer, SIGCHLD);
  }

  /**
   * The program is instantiated and nothing of it has run (posix.ts, `run`), in a process that is traced: exec's
   * stop, which is SIGTRAP's, or the event's if the tracer asked for that; and execve's exit.
   */
  started(instance: WebAssembly.Instance): void {
    if (this.#slot < 0) return;
    const s = this.#slot;
    // (A followed child's first stop is SIGSTOP's, as Linux has it; a fork's child then runs on inside its fork.)
    if (this.#born) { this.#born = false; this.#stop((SIGSTOP << 8) | 0x7f, KIND.NONE, 0, this.#h.ppid); }
    if (this.#h.forked || this.#slot < 0) return;
    this.#attachStops(instance);
    const exit = () => {
      if (this.#slot < 0 || this.#get(s, S.mode) !== REQ.SYSCALL) return;
      this.#regs.fill(0); this.#regs[0] = SYS_EXECVE;
      const trap = this.#trap();
      this.#stop((trap << 8) | 0x7f, KIND.EXIT, trap);
    };
    if (this.#get(s, S.options) & OPTION.EXEC) { this.#event(EVENT.EXEC, this.#h.pid); exit(); }
    else { exit(); if (this.#slot >= 0) this.#stop((SIGTRAP << 8) | 0x7f, KIND.NONE, 0, this.#h.pid); }
    this.#regs[0] = -1;
  }

  #attachStops(instance: WebAssembly.Instance): void {
    this.#stops?.attach(instance, (id, base, stepped) => {
      if (!this.tracing()) return;
      this.#at = [id, base];
      this.#stop((SIGTRAP << 8) | 0x7f, KIND.NONE, stepped ? TRAP.TRACE : TRAP.BRKPT);
      if (this.#all) { this.#all.run(); this.#stops?.begin(id, base); }
    });
  }

  /**
   * The process ends with `code` (posix.ts, `#leave`). A tracee: the event's stop if its tracer asked for it, and its
   * slot given up. A tracer: its tracees are let go, or ended (PTRACE_O_EXITKILL).
   */
  leave(code: number): void {
    // (With threads: not while another's stop is on, and none begins after.)
    if (this.tracing() && this.#all && !this.#all.take()) this.tracing();
    if (this.#slot >= 0) {
      if (this.#get(this.#slot, S.options) & OPTION.EXIT) this.#event(EVENT.EXIT, (code & 0xff) << 8);
      this.#ended((code & 0xff) << 8);
      if (this.#slot >= 0) this.#giveUp();
    }
    for (const e of [...this.#mine]) {
      const pid = this.#get(e.s, S.pid);
      if (pid > 0 && this.#get(e.s, S.tracer) === this.#h.pid && this.#get(e.s, S.state) !== ENDED && this.#get(e.s, S.options) & OPTION.EXITKILL) this.#h.process.kill(pid, SIGKILL);
      // (A stopped tracee wakes, finds its tracer another, and runs on.)
      this.#forget(e);
    }
  }

  // ---- What a stopped tracee says of itself -------------------------------------------------------

  readonly #sets = new Map<number, Uint8Array>();

  /** A register set's bytes, made when first asked for at this stop. */
  #set(type: number): Uint8Array | null {
    if (this.#all) {
      const group = this.#h.group(), who = this.#get(this.#slot, S.thread);
      // struct ptrace_ossys_thread each, the one that stopped first.
      if (type === SET.THREADS) return words([this.#h.tid, 0, ...group.flatMap(([slot, tid]) => (tid === this.#h.tid ? [] : [tid, this.#all!.rests(slot) ? 0 : 1]))]);
      if (who !== this.#h.tid && type !== SET.PLACES) {
        const slot = group.find(([, tid]) => tid === who)?.[0];
        if (slot === undefined) return null;
        const p = this.#all.place(slot);
        if (type === SET.PRSTATUS) return words([-1, 0, 0, 0, 0, 0, 0, 0, p.frames[0]?.[0] ?? 0, p.sp, who]);
        if (type === SET.STOPS) return words([this.#stops?.table ?? 0, this.#stops?.places.length ?? 0, p.id, p.cut ? 1 : 0]);
        if (type === SET.FRAMES) return words(p.frames.flat());
        if (type === SET.LOCALS) return this.#stops ? words([this.#stops.global, ...p.locals]) : new Uint8Array(0);
        return null;
      }
    } else if (type === SET.THREADS) return words([this.#h.tid, 0]);
    let set = this.#sets.get(type);
    if (set) return set;
    const r = this.#regs;
    if (type === SET.PRSTATUS) set = words([...r, this.#frames().frames[0]?.[0] ?? 0, this.#h.sp(), this.#h.tid]);
    else if (type === SET.STOPS) set = words([this.#stops?.table ?? 0, this.#stops?.places.length ?? 0, this.#at[0], this.#frames().cut ? 1 : 0]);
    else if (type === SET.FRAMES) set = words(this.#frames().frames.flat());
    else if (type === SET.PLACES) set = words(this.#stops?.places ?? []);
    // (For a debugger that asks by WebAssembly's own names, as DWARF does: the stack pointer's global, then the local that holds each frame's base.)
    else if (type === SET.LOCALS) set = this.#stops ? words([this.#stops.global, ...(this.#frames().locals ?? [])]) : new Uint8Array(0);
    else if (type === SET.SYSCALL_INFO) {
      // struct ptrace_syscall_info: what kind of stop, the place and the stack pointer, then the call's number and arguments or its result.
      set = new Uint8Array(this.#kind === KIND.ENTRY ? 80 : this.#kind === KIND.EXIT ? 33 : 24);
      const v = new DataView(set.buffer);
      v.setUint8(0, this.#kind); v.setUint32(4, ARCH, true);
      v.setUint32(8, this.#frames().frames[0]?.[0] ?? 0, true); v.setUint32(16, this.#h.sp(), true);
      if (this.#kind === KIND.ENTRY) for (let i = 0; i < 7; i++) v.setBigUint64(24 + i * 8, BigInt(r[i]! >>> 0), true);
      if (this.#kind === KIND.EXIT) { v.setBigInt64(24, BigInt(r[7]!), true); v.setUint8(32, r[7]! < 0 && r[7]! > -4096 ? 1 : 0); }
    } else return null;
    this.#sets.set(type, set);
    return set;
  }

  #stack: { frames: [number, number][]; cut: boolean; locals?: number[] } | undefined;
  /** The call stack at this stop. A program without stop points gives each frame's place alone: nothing says how large its frames are. */
  #frames(): { frames: [number, number][]; cut: boolean; locals?: number[] } {
    if (this.#stack) return this.#stack;
    return (this.#stack = this.#stops ? this.#stops.frames(...this.#at, this.#fallen) : this.#raw(this.#fallen));
  }
  #raw(stack: string | undefined): { frames: [number, number][]; cut: boolean; locals?: number[] } {
    (Error as unknown as { stackTraceLimit: number }).stackTraceLimit = Infinity;
    const code = (this.#code ??= this.#codeStart());
    const frames: [number, number][] = [];
    if (code > 0) for (const m of (stack ?? new Error().stack ?? "").matchAll(/wasm-function\[\d+\]:0x([0-9a-f]+)/g)) frames.push([parseInt(m[1]!, 16) - code, 0]);
    return { frames, cut: false };
  }

  /** Where the code section's contents begin in the program's file (what the engine's stack counts from the file's start, DWARF from here); 0 if it cannot be read. */
  #codeStart(): number {
    const file = this.#h.root.openAt(this.#h.exe().replace(/^\/+/, ""), FsOpenFlags.read, 0);
    if (!file.ok) return 0;
    try {
      for (let at = 8; ;) {
        if (!file.value.seek(BigInt(at), "set").ok) return 0;
        const head = file.value.read(8);
        if (!head.ok || head.value.length < 2) return 0;
        let size = 0, shift = 0, i = 1;
        for (;;) { const byte = head.value[i++]!; size += (byte & 0x7f) * 2 ** shift; shift += 7; if (!(byte & 0x80)) break; if (i >= head.value.length) return 0; }
        if (head.value[0] === 10) return at + i;
        at += i + size;
      }
    } finally { file.value.drop(); }
  }

  // ---- The tracer ---------------------------------------------------------------------------------

  /** Asks the stopped tracee of slot `s` to do `command` and waits for it: 0, or -errno (ESRCH if it died meanwhile). */
  #ask(s: number, command: number): number {
    const w = this.#w!, pid = this.#get(s, S.pid);
    this.#put(s, S.reply, 0);
    this.#put(s, S.command, command);
    Atomics.notify(w, (s + S.command) >> 2);
    while (!this.#get(s, S.reply)) {
      if (meteredWaitOn(this.#h.meter, w, (s + S.reply) >> 2, 0, 50) === "timed-out" && !this.#alive(pid)) return -E.SRCH;
    }
    return -this.#get(s, S.result);
  }

  /** How many bytes the tracee says it transferred, of `n` asked for: its word is not taken beyond that. */
  #got(s: number, n: number): number { return Math.max(0, Math.min(this.#get(s, S.length), n)); }

  /** Copies `length` bytes between the tracee's memory at `address` and this process's at `mine`: how many were done, or -errno. */
  #transfer(s: number, write: boolean, address: number, mine: number, length: number): number {
    const memory = new Uint8Array(this.#h.memory());
    mine >>>= 0;
    if (mine + length > memory.length) return -E.FAULT;
    let done = 0;
    while (done < length) {
      const n = Math.min(length - done, DATA);
      this.#put(s, S.address, address + done);
      this.#put(s, S.length, n);
      if (write) this.#u8!.set(memory.subarray(mine + done, mine + done + n), s + S.buffer);
      const r = this.#ask(s, write ? ASK.POKE : ASK.PEEK);
      if (r < 0) return r;
      const got = this.#got(s, n);
      if (!write) memory.set(this.#u8!.subarray(s + S.buffer, s + S.buffer + got), mine + done);
      done += got;
      if (got < n) break;
    }
    return done;
  }

  /** Reads register set `type` of the tracee into this process's memory at `to`, `length` bytes at most: how many, or -errno. */
  #read(s: number, type: number, to: number, length: number): number {
    const memory = new Uint8Array(this.#h.memory());
    to >>>= 0;
    if (to + length > memory.length) return -E.FAULT;
    let done = 0;
    while (done < length) {
      const n = Math.min(length - done, DATA);
      this.#put(s, S.arg, type); this.#put(s, S.address, done); this.#put(s, S.length, n);
      const r = this.#ask(s, ASK.GET);
      if (r < 0) return r;
      const got = this.#got(s, n);
      memory.set(this.#u8!.subarray(s + S.buffer, s + S.buffer + got), to + done);
      done += got;
      if (got < n) break;
    }
    return done;
  }

  /**
   * PTRACE_ATTACH and PTRACE_SEIZE: a slot is made for `pid` and the kernel asked to give it the slot (who may ask is
   * the kernel's to say: EPERM); the program then answers for itself, at its next system call or loop check (EPERM
   * if it said no or is traced already; EAGAIN if it did not answer in time, and is then left alone).
   */
  #attach(pid: number, seize: boolean, data: number): number {
    if (seize && data & ~(OPTIONS & ~OPTION.STOPS)) return -E.INVAL;
    // (Process numbers begin at 2: below that is the system, which nobody traces.)
    if (pid <= 1 || pid === this.#h.pid || this.#h.threads || this.#entry(pid)) return -E.PERM;
    const e = this.#make(pid, this.#h.pid, seize ? data : 0);
    if (!e) return -E.AGAIN;
    const asking = seize ? SEIZING : ATTACHING, at = (e.s + S.state) >> 2, w = this.#w!;
    this.#put(e.s, S.state, asking);
    this.#mine.push(e);
    const ask = () => this.#h.process.queueSignal(pid, ATTACH_SIGNAL, this.#handle(e.region)), r = ask();
    if (!r.ok) { this.#forget(e); return r.error === "not-found" ? -E.SRCH : -E.PERM; }
    for (let waited = 0; Atomics.load(w, at) === asking; waited += 50) {
      if (meteredWaitOn(this.#h.meter, w, at, asking, 50) !== "timed-out" || (waited < ATTACH_WAIT && this.#alive(pid))) {
        // (Asked again: the threads of a program are woken once each time, and one may have been about to begin its wait.)
        if (Atomics.load(w, at) === asking) ask();
        continue;
      }
      // (Given up: the slot no longer asks, so the program, if it ever looks, takes nothing.)
      if (Atomics.compareExchange(w, at, asking, REFUSED) === asking) { this.#forget(e); return this.#alive(pid) ? -E.AGAIN : -E.SRCH; }
    }
    if (Atomics.load(w, at) === REFUSED) { this.#forget(e); return -E.PERM; }
    return 0;
  }

  /** The system call: ptrace(request, pid, addr, data). */
  request(request: number, pid: number, addr: number, data: number): number {
    if (request === REQ.TRACEME) return this.#traceme(data);
    if (request === REQ.ATTACH || request === REQ.SEIZE) return this.#attach(pid, request === REQ.SEIZE, data);
    if (request === REQ.LISTEN) return -E.PERM;
    if (request === REQ.OSSYS_SPAWN) {
      if (data & ~OPTIONS) return -E.INVAL;
      if (this.#h.threads) return -E.PERM;
      if (this.#pending) this.#forget(this.#pending);
      this.#pending = this.#make(-1, this.#h.pid, data);
      if (this.#pending) this.#mine.push(this.#pending);
      return this.#pending ? 0 : -E.AGAIN;
    }
    const entry = this.#entry(pid), s = entry?.s ?? -1, state = entry ? this.#get(s, S.state) : RUNNING;
    if (!entry || state === ATTACHING || state === SEIZING) return -E.SRCH;
    if (request === REQ.KILL) { this.#h.process.kill(pid, SIGKILL); return 0; }
    if (request === REQ.INTERRUPT) {
      // (Of a program attached to by PTRACE_SEIZE, as Linux has it: it stops with PTRACE_EVENT_STOP, at its next system call or loop check.)
      if (!this.#get(s, S.seized)) return -E.IO;
      if (state === RUNNING) { this.#put(s, S.inject, INTERRUPT); this.#h.process.kill(pid, SIGCONT); }
      return 0;
    }
    if (state !== STOPPED) return -E.SRCH;
    const v = new DataView(this.#h.memory());
    const fits = (at: number, n: number) => (at >>> 0) + n <= v.byteLength;
    switch (request) {
      // (A WebAssembly program's code has no address: "text" is its memory, as "data" is.)
      case REQ.PEEKTEXT: case REQ.PEEKDATA: { const r = this.#transfer(s, false, addr >>> 0, data, 4); return r < 0 ? r : r < 4 ? -E.IO : 0; }
      case REQ.POKETEXT: case REQ.POKEDATA: {
        this.#put(s, S.address, addr); this.#put(s, S.length, 4);
        new DataView(this.#u8!.buffer, s + S.buffer, 4).setInt32(0, data, true);
        const r = this.#ask(s, ASK.POKE);
        return r < 0 ? r : this.#got(s, 4) < 4 ? -E.IO : 0;
      }
      case REQ.CONT: case REQ.SYSCALL: case REQ.DETACH: case REQ.SINGLESTEP: case REQ.OSSYS_STEP: {
        if (data < 0 || data > 64) return -E.IO;
        const step = request === REQ.SINGLESTEP || request === REQ.OSSYS_STEP;
        if (step && (!this.#get(s, S.stops) || (request === REQ.OSSYS_STEP && (addr < 0 || addr > 2)))) return -E.IO;
        this.#put(s, S.sig, data);
        this.#put(s, S.arg, request === REQ.OSSYS_STEP ? addr : 0);
        const r = this.#ask(s, step ? REQ.OSSYS_STEP : request);
        // (Let go: the slot is nobody's now.)
        if (request === REQ.DETACH && r === 0) this.#forget(entry);
        return r;
      }
      case REQ.OSSYS_THREAD: this.#put(s, S.thread, addr); return 0;
      case REQ.SETOPTIONS: if (data & ~OPTIONS) return -E.INVAL; this.#put(s, S.options, data); return 0;
      case REQ.GETEVENTMSG: if (!fits(data, 4)) return -E.FAULT; v.setUint32(data, this.#get(s, S.message), true); return 0;
      case REQ.GETSIGINFO:
        if (!fits(data, 128)) return -E.FAULT;
        new Uint8Array(v.buffer, data >>> 0, 128).set(this.#u8!.subarray(s + S.siginfo, s + S.siginfo + 128));
        return 0;
      case REQ.GETREGSET: {
        // `data` is an iovec: where the set goes and how much of it, and afterwards how much there was.
        if (!fits(data, 8)) return -E.FAULT;
        const r = this.#read(s, addr, v.getUint32(data, true), v.getUint32(data + 4, true));
        if (r < 0) return r;
        new DataView(this.#h.memory()).setUint32(data + 4, r, true);
        return 0;
      }
      case REQ.SETREGSET: {
        if (!fits(data, 8)) return -E.FAULT;
        const from = v.getUint32(data, true), n = Math.min(v.getUint32(data + 4, true), 44);
        if (!fits(from, n)) return -E.FAULT;
        this.#u8!.set(new Uint8Array(v.buffer, from, n), s + S.buffer);
        this.#put(s, S.arg, addr); this.#put(s, S.length, n);
        return this.#ask(s, ASK.SET);
      }
      case REQ.GET_SYSCALL_INFO: {
        // (`addr` is the size of the tracer's structure; the answer is how much there is.)
        this.#put(s, S.arg, SET.SYSCALL_INFO); this.#put(s, S.address, 0); this.#put(s, S.length, 88);
        const r = this.#ask(s, ASK.GET);
        if (r < 0) return r;
        const n = this.#got(s, 88), take = Math.min(n, addr >>> 0);
        if (!fits(data, take)) return -E.FAULT;
        new Uint8Array(this.#h.memory(), data >>> 0, take).set(this.#u8!.subarray(s + S.buffer, s + S.buffer + take));
        return n;
      }
      // (PEEKUSER and POKEUSER: there is no struct user. SETSIGINFO, GETREGS and the rest: not here.)
      default: return -E.IO;
    }
  }

  /** process_vm_readv and process_vm_writev: of a stopped tracee of this process, and of nobody else. */
  vm(write: boolean, pid: number, local: number, locals: number, remote: number, remotes: number, flags: number): number {
    const s = this.#find(pid);
    if (s < 0 || this.#get(s, S.state) !== STOPPED) return -E.PERM;
    if (flags) return -E.INVAL;
    const v = new DataView(this.#h.memory());
    if ((local >>> 0) + locals * 8 > v.byteLength || (remote >>> 0) + remotes * 8 > v.byteLength) return -E.FAULT;
    let total = 0, l = 0, within = 0;
    for (let r = 0; r < remotes; r++) {
      let at = v.getUint32(remote + r * 8, true), left = v.getUint32(remote + r * 8 + 4, true);
      while (left > 0) {
        while (l < locals && within === v.getUint32(local + l * 8 + 4, true)) { l++; within = 0; }
        if (l >= locals) return total;
        const n = Math.min(left, v.getUint32(local + l * 8 + 4, true) - within);
        const done = this.#transfer(s, write, at, v.getUint32(local + l * 8, true) + within, n);
        if (done < 0) return total || done;
        total += done; within += done; at += done; left -= done;
        if (done < n) return total || -E.FAULT;
      }
    }
    return total;
  }

  /**
   * The tracer's wait (posix.ts, `#waitid`): a tracee's stop, from the table, before a child's change of state, from
   * the kernel (`kernel`, asked without waiting); with neither it sleeps on this process's signal word, which the
   * SIGCHLD of a tracee's stop and of a child's end changes. Asking for SIGCHLD is what makes that so: a process with
   * this part has it sent though it has no handler for it.
   */
  wait<F>(pid: number, options: number, kernel: (options: number) => Result<KernelWaitStatus, F>, interrupted: F): Result<Waited, F> {
    // (A program with threads traces nothing, and its signals are its threads' to share: its wait is the kernel's.)
    if (this.#h.threads) return kernel(options);
    if (!this.#watching && this.#mine.length) { this.#watching = true; this.#h.set(this.#slot >= 0, this.#slot >= 0 ? ALL : bit(SIGCHLD)); }
    if (!this.#mine.length) return kernel(options);
    const w = this.#w!, me = this.#h.pid;
    for (;;) {
      const seen = Atomics.load(this.#h.signals, SIGNAL_WORD);
      this.#adopt();
      // (`others`: tracees that are not this process's children, of whose ends the kernel says nothing here.)
      let others = false;
      for (const e of [...this.#mine]) {
        const s = e.s, tracee = this.#get(s, S.pid), state = this.#get(s, S.state);
        if (tracee <= 0 || this.#get(s, S.tracer) !== me || (pid > 0 && pid !== tracee) || state === ATTACHING || state === SEIZING) continue;
        if (state === STOPPED && Atomics.compareExchange(w, (s + S.reported) >> 2, 0, 1) === 0) {
          if (options & KernelWaitOptions.nowait) this.#put(s, S.reported, 0);
          return ok({ pid: tracee, state: "trapped" as const, code: this.#get(s, S.status) >> 8, signal: 0 });
        }
        if (!this.#get(s, S.parent) || this.#get(s, S.parent) === me) continue;
        // (One that ended with no time to say so was killed outright.)
        if (state === ENDED || !this.#alive(tracee)) {
          if (!(options & KernelWaitOptions.exited)) continue;
          const status = state === ENDED ? this.#get(s, S.status) : SIGKILL;
          if (!(options & KernelWaitOptions.nowait)) this.#forget(e);
          return ok({ pid: tracee, state: status & 0x7f ? "killed" as const : "exited" as const, code: (status >> 8) & 0xff, signal: status & 0x7f });
        }
        others = true;
      }
      let r = kernel(options | KernelWaitOptions.nohang);
      if (!r.ok && others) r = ok({ pid: 0, state: "exited" as const, code: 0, signal: 0 });
      if (!r.ok || r.value.pid !== 0) {
        // (A child that has ended: its slot, a tracee's or one it was offered and never took, goes with it.)
        if (r.ok && (r.value.state === "exited" || r.value.state === "killed") && !(options & KernelWaitOptions.nowait)) {
          const gone = r.value.pid;
          for (const e of this.#mine.filter((m) => m.offer === gone || (this.#get(m.s, S.pid) === gone && this.#get(m.s, S.tracer) === me))) this.#forget(e);
        }
        return r;
      }
      if (options & KernelWaitOptions.nohang) return r;
      if (this.#h.interrupted(seen)) return err(interrupted);
      // (SIGCHLD already pending, blocked: another changes nothing in the word, so the slots are looked at again soon.)
      this.#h.sleep(seen, seen & bit(SIGCHLD) ? 20 : others ? 250 : 60_000);
    }
  }

  /**
   * kill with SIGSTOP (posix.ts): the kernel stops a process by it unseen, so one sent by a traced process to itself,
   * or by a tracer to its tracee, goes by the table, carried by SIGCONT, and is a stop its tracer sees. False: not such a one.
   */
  stopSignal(pid: number): boolean {
    if (pid === this.#h.pid && this.tracing()) {
      this.#put(this.#slot, S.inject, SIGSTOP);
      Atomics.or(this.#h.signals, SIGNAL_WORD, bit(SIGCONT));
      return true;
    }
    const s = this.#find(pid);
    if (s < 0) return false;
    this.#put(s, S.inject, SIGSTOP);
    this.#h.process.kill(pid, SIGCONT);
    return true;
  }

  /** posix_spawn is about to start a program (posix.ts, `#spawn`): what its worker is told, if the tracer asked for it to be traced. */
  spawning(): SavedTrace | undefined {
    let e = this.#pending, followed = false;
    // (A tracee's own posix_spawn, where its tracer follows those: Linux's vfork and exec.)
    if (!e && this.tracing()) { e = this.#following(OPTION.VFORK); followed = true; }
    if (!e) return undefined;
    let token: string;
    try { token = e.region.token(); } catch { return undefined; }
    return { stops: this.#get(e.s, S.options) & OPTION.STOPS ? 1 : 0, table: token, tracer: this.#get(e.s, S.tracer), ...(followed ? { followed: 1 as const } : {}) };
  }
  /** And it was started as `pid` (0: it was not). */
  spawned(pid: number): void {
    const e = this.#pending;
    if (!e) return;
    this.#pending = undefined;
    if (pid > 0) Atomics.compareExchange(this.#w!, (e.s + S.pid) >> 2, -1, pid); else this.#forget(e);
  }
}
