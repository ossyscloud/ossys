// ptrace for OSSys's own programs (ADR 0150, stage 1). A part of the POSIX personality loaded only for a program that
// imports `ossys.ptrace` (a tracer, and the child it forks: packages/c/include/ossys/ptrace.h) or that is started
// traced (process-worker.ts): no other program's worker loads this file, and what such a program pays is one test of
// a field at a system call's entry and one at its exit (posix.ts, `syscall`).
//
// One process cannot reach into another: each is a WebAssembly instance with its own memory. So, as Blink's ptrace
// does for Linux programs (ADR 0140), a traced program stops itself and answers for itself. Tracer and tracee meet in
// a table (a region of the buffer processes share): a slot a traced process, which holds its tracer, its state, the
// wait status of its stop, its options and a buffer.
//
// The table is a tracer's own, and no name finds it: the tracer makes it, and only what the tracer starts is told its
// token (the child of a fork in the fork's state, a spawned program and an exec'd one in the state they are given),
// so the processes that can open it are the tracer, its tracees and theirs. What is in it is believed only as far as
// that: a process outside cannot write a command, read a transfer or make a wait see a stop (the audit in ADR 0150).
// A tracer does not trust a tracee's lengths, nor a tracee its tracer's.
//
// The tracee: where Linux would stop it (a system call's entry and exit under PTRACE_SYSCALL, a signal about to be
// delivered, exec, fork and exit as its options ask, a stop point of a program loaded with them) it writes the stop's
// status into its slot, sends its tracer SIGCHLD and waits on the slot's command word (#stop). What needs its memory,
// its stack or its program it does itself between two waits; a command to go on ends the stop. A tracer that has gone
// lets it go.
//
// The tracer: its wait looks in the table for a tracee's stop before it asks the kernel for a child's (wait), and
// sleeps on its own signal word, which SIGCHLD changes: a process with this part has the kernel send it SIGCHLD
// though it has no handler. ptrace's requests read and write the slot, or put a command in it and wait for the
// tracee's answer.
//
// Not here: PTRACE_ATTACH, SEIZE, INTERRUPT and LISTEN (EPERM: a running process cannot be made to listen without the
// kernel), threads (a program with threads is not traced). A tracee's children are followed where its tracer asked
// (PTRACE_O_TRACEFORK for a fork's, TRACEVFORK for a posix_spawn's): the child takes a slot of the same table with the
// same tracer and options, and stops with SIGSTOP before anything of it runs. It is not its tracer's child, so its end
// is reported through the table. A forked child has no stop points (it runs the program as its file has it).
import { FsOpenFlags, KernelWaitOptions, err, ok, meteredWaitOn, type FsDescriptor, type KernelProcess, type KernelWaitStatus, type Result, type SyncRegions } from "@ossys/abi/process";

const E = { PERM: 1, SRCH: 3, IO: 5, AGAIN: 11, FAULT: 14, INVAL: 22, NOSYS: 38 };
const SIGKILL = 9, SIGTRAP = 5, SIGCHLD = 17, SIGCONT = 18, SIGSTOP = 19, SIGTSTP = 20, SIGTTIN = 21, SIGTTOU = 22, SIGURG = 23, SIGWINCH = 28;
const SIGNAL_WORD = 4;
const SYS_SCHED_YIELD = 124, SYS_EXECVE = 221;
const bit = (sig: number) => (1 << (sig - 1)) >>> 0;
/** What a traced process has the kernel send it and not act on: every signal below 32 but SIGKILL and SIGSTOP, which are the kernel's alone. */
const ALL = (0x7fffffff & ~(bit(SIGKILL) | bit(SIGSTOP))) >>> 0;

/** ptrace's requests (ptrace(2)), and OSSys's own two (packages/c/include/ossys/ptrace.h). */
const REQ = {
  TRACEME: 0, PEEKTEXT: 1, PEEKDATA: 2, POKETEXT: 4, POKEDATA: 5, CONT: 7, KILL: 8, SINGLESTEP: 9, ATTACH: 16, DETACH: 17, SYSCALL: 24,
  SETOPTIONS: 0x4200, GETEVENTMSG: 0x4201, GETSIGINFO: 0x4202, GETREGSET: 0x4204, SETREGSET: 0x4205, SEIZE: 0x4206, INTERRUPT: 0x4207,
  LISTEN: 0x4208, GET_SYSCALL_INFO: 0x420e, OSSYS_STEP: 0x4f01, OSSYS_SPAWN: 0x4f02,
} as const;
export const OPTION = { SYSGOOD: 1, FORK: 2, VFORK: 4, CLONE: 8, EXEC: 16, VFORKDONE: 32, EXIT: 64, EXITKILL: 0x100000, STOPS: 0x01000000 } as const;
const OPTIONS = 0x7f | OPTION.EXITKILL | OPTION.STOPS;
const EVENT = { FORK: 1, VFORK: 2, EXEC: 4, VFORKDONE: 5, EXIT: 6 } as const;
/** The register sets: NT_PRSTATUS (struct user_regs_struct), OSSys's own three, and (inside this file) PTRACE_GET_SYSCALL_INFO's. */
const SET = { PRSTATUS: 1, STOPS: 0x4f530001, FRAMES: 0x4f530002, PLACES: 0x4f530003, LOCALS: 0x4f530004, SYSCALL_INFO: -1 } as const;
const ARCH = 0x40004f57;
const TRAP = { BRKPT: 1, TRACE: 2 };

/** The table: a head, then the slots. */
const HEAD = 64, SLOTS = 32, SLOT = 5120, DATA = 4096;
/** A slot's words (byte offsets), then the siginfo of its stop and a transfer's bytes. */
const S = {
  pid: 0,        // the tracee: 0 for a free slot, -1 for one a tracer keeps for the program it is about to start
  tracer: 4,
  state: 8,      // RUNNING, STOPPED, or ENDED (one that is not its tracer's child: `status` is then its end's)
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
  inject: 56,    // a signal the tracer has for it that the kernel would act on unseen (SIGSTOP), carried by SIGCONT
  arg: 60,       // a command's own: which register set, which step
  stops: 64,     // how many stop points its program has
  parent: 68,    // its parent, where that is not its tracer (a followed child: the kernel tells its tracer nothing of it)
  siginfo: 128, buffer: 1024,
} as const;
const RUNNING = 0, STOPPED = 1, ENDED = 2;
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
  /** The call stack now, innermost first, as [place, frame base]; `id` and `base` are the stop point's, if it is at one (-1, 0). `locals`: the local that holds each frame's base (-1: none). */
  frames(id: number, base: number): { frames: [number, number][]; cut: boolean; locals?: number[] };
  /** It is to stop at the next statement: 0 anywhere, 1 no deeper than now, 2 shallower. */
  step(kind: number, id: number, base: number): void;
  /** Every breakpoint cleared and no step under way: it runs on undebugged. */
  clear(): void;
}

/** What an exec or a posix_spawn passes of a traced process to the program's worker: first in the state, so that the worker sees it at once (process-worker.ts). */
export interface SavedTrace {
  stops: 0 | 1;
  /** The table's token, and which slot is this process's (-1: none: a fork's child, which may yet say PTRACE_TRACEME). */
  table: string; slot: number; tracer: number;
  /** A tracee's child, followed: it stops before it runs. */
  followed?: 1;
}

/** What this part needs of the personality. */
export interface TraceHost {
  pid: number; ppid: number;
  /** Made by fork and not since replaced by exec; a program with threads. */
  forked: boolean; threads: boolean;
  process: KernelProcess;
  regions(): SyncRegions | null | undefined;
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
  /** Sleeps until the signal word is no longer `seen`, or `ms` pass. */
  sleep(seen: number, ms: number): void;
}

/** What a wait reports: a child's change of state, or a tracee's stop (`code` is then the stop's signal, with what ptrace adds to it). */
export type Waited = KernelWaitStatus | { pid: number; state: "trapped"; code: number; signal: number };

export class Ptrace {
  readonly #h: TraceHost;
  #w: Int32Array | null = null;
  #u8: Uint8Array | null = null;
  /** Where the table is in the shared buffer (-1: not opened), its token, and whether SIGCHLD is asked of the kernel for a tracer's wait. */
  #table = -1;
  #token = "";
  #watching = false;
  /** A tracee's: where its slot is (-1: not traced) and who traces it. */
  #slot = -1;
  #tracer = 0;
  /** A tracer's: the slot kept for the program it starts next (PTRACE_OSSYS_SPAWN). A tracee's: the one kept for the child it is making. */
  #pending = -1;
  #follow = -1;
  /** A followed child that has not yet stopped for its tracer. */
  #born = false;
  /** A tracee's: the system call it is in (number, six arguments, result), and what kind of stop it is at. */
  readonly #regs = new Int32Array(8).fill(-1);
  #kind = 0;
  /** The stop point it is at, and that check's frame base. */
  #at: [number, number] = [-1, 0];
  #stops: StopPoints | undefined;
  /** Where the program's code section begins in its file (for a program without stop points: found when first asked). */
  #code: number | undefined;

  constructor(host: TraceHost, saved?: SavedTrace, stops?: StopPoints) {
    this.#h = host;
    if (!saved || typeof saved.table !== "string") return;
    // (A fork's child knows its parent's table, to say PTRACE_TRACEME in; it is traced from here only if followed.)
    this.#token = saved.table;
    if (!host.forked || saved.followed) this.#resume(saved, stops);
  }

  // ---- The table ----------------------------------------------------------------------------------

  /** The table: the one this process was told of, or (`make`) a new one of its own. */
  #open(make = false): boolean {
    if (this.#table >= 0) return true;
    const regions = this.#h.regions();
    if (!regions || !this.#h.shared || (!this.#token && !make)) return false;
    const r = this.#token ? regions.open(this.#token) : regions.create(HEAD + SLOTS * SLOT);
    if (!r.ok) return false;
    const place = r.value.place();
    if (place.size < HEAD + SLOTS * SLOT) { r.value.drop(); return false; }
    if (!this.#token) this.#token = r.value.token();
    this.#table = place.offset;
    this.#w = new Int32Array(this.#h.shared);
    this.#u8 = new Uint8Array(this.#h.shared);
    return true;
  }
  #get(slot: number, word: number): number { return Atomics.load(this.#w!, (slot + word) >> 2); }
  #put(slot: number, word: number, value: number): void { Atomics.store(this.#w!, (slot + word) >> 2, value); }
  #alive(pid: number): boolean { const r = this.#h.process.kill(pid, 0); return r.ok || r.error !== "not-found"; }
  #free(slot: number): void { this.#put(slot, S.tracer, 0); this.#put(slot, S.state, RUNNING); this.#put(slot, S.pid, 0); }

  /**
   * A slot for `pid` (-1: a program yet to be started), traced by `tracer`: where it is, or -1 when the table is full.
   * One whose tracer has gone is anyone's (a tracee that has gone is its tracer's wait's to report and free).
   */
  #claim(pid: number, tracer: number, options: number): number {
    for (let i = 0; i < SLOTS; i++) {
      const s = this.#table + HEAD + i * SLOT, was = this.#get(s, S.pid);
      if (was && !this.#alive(this.#get(s, S.tracer)) && (was < 0 || !this.#alive(was))) this.#free(s);
      if (Atomics.compareExchange(this.#w!, (s + S.pid) >> 2, 0, pid) !== 0) continue;
      for (const word of [S.state, S.reported, S.command, S.inject, S.stops, S.message, S.parent]) this.#put(s, word, 0);
      this.#put(s, S.options, options);
      this.#put(s, S.mode, REQ.CONT);
      this.#put(s, S.tracer, tracer);
      return s;
    }
    return -1;
  }

  /** The slot of `pid`, a tracee of this process: where it is, or -1. */
  #find(pid: number): number {
    if (this.#table < 0 || pid <= 0) return -1;
    for (let i = 0; i < SLOTS; i++) {
      const s = this.#table + HEAD + i * SLOT;
      if (this.#get(s, S.pid) === pid && this.#get(s, S.tracer) === this.#h.pid) return s;
    }
    return -1;
  }

  // ---- The tracee ---------------------------------------------------------------------------------

  /** PTRACE_TRACEME: the parent is the tracer. Only for a process made by fork, whose parent ran the same program and so has this part too. */
  #traceme(data: number): number {
    if (this.#slot >= 0 || !this.#h.forked || this.#h.threads || !this.#open()) return -E.PERM;
    // (In a table of its parent's parent's, its parent being traced itself: the slot's tracer says whose it is.)
    const s = this.#claim(this.#h.pid, this.#h.ppid, data & OPTION.STOPS);
    if (s < 0) return -E.AGAIN;
    this.#slot = s; this.#tracer = this.#h.ppid;
    this.#h.set(true, ALL);
    return 0;
  }

  /**
   * A program started traced (an exec of a traced process, a tracer's PTRACE_OSSYS_SPAWN, a tracee's child that is
   * followed): its slot is there already. What it is told is its starter's word: the slot must be one of the table's.
   */
  #resume(saved: SavedTrace, stops: StopPoints | undefined): void {
    if (this.#h.threads || !Number.isInteger(saved.slot) || saved.slot < 0 || saved.slot >= SLOTS || !this.#open()) return;
    const s = this.#table + HEAD + saved.slot * SLOT, pid = this.#get(s, S.pid);
    if (this.#get(s, S.tracer) !== saved.tracer || (pid !== this.#h.pid && Atomics.compareExchange(this.#w!, (s + S.pid) >> 2, -1, this.#h.pid) !== -1)) return;
    this.#slot = s; this.#tracer = saved.tracer; this.#stops = stops;
    this.#put(s, S.stops, stops ? stops.places.length : 0);
    if (saved.tracer !== this.#h.ppid) this.#put(s, S.parent, this.#h.ppid);
    this.#born = saved.followed === 1;
    this.#h.set(true, ALL);
  }

  #index(slot: number): number { return (slot - this.#table - HEAD) / SLOT; }

  /** What an exec passes on, for the program's worker to see before it loads the program. */
  save(): SavedTrace {
    return { stops: this.#get(this.#slot, S.options) & OPTION.STOPS ? 1 : 0, table: this.#token, slot: this.#index(this.#slot), tracer: this.#tracer };
  }

  /** It is traced no longer: its tracer has gone, or let it go. */
  #release(): void {
    const s = this.#slot, kill = s >= 0 && (this.#get(s, S.options) & OPTION.EXITKILL) !== 0 && this.#get(s, S.tracer) === this.#tracer && !this.#alive(this.#tracer);
    this.#stops?.clear();
    if (s >= 0 && this.#get(s, S.pid) === this.#h.pid) this.#free(s);
    this.#slot = -1;
    this.#h.set(false, this.#watching ? bit(SIGCHLD) : 0);
    // (PTRACE_O_EXITKILL, where the tracer ended in a way that left it no time to say so.)
    if (kill) this.#h.process.kill(this.#h.pid, SIGKILL);
  }

  /**
   * The tracee stops: `status` is what its tracer's wait gives, `code` the siginfo's. It comes back when the tracer
   * says go on, with the signal the tracer gave; or when the tracer has gone, with `otherwise`.
   */
  #stop(status: number, kind: number, code: number, sender = 0, otherwise = 0): number {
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
      const command = Atomics.load(w, (s + S.command) >> 2);
      if (!command) {
        if (meteredWaitOn(this.#h.meter, w, (s + S.command) >> 2, 0, WATCH) === "timed-out") {
          if (this.#get(s, S.tracer) !== this.#tracer || !this.#alive(this.#tracer)) { this.#release(); return otherwise; }
          // (A tracer that blocks SIGCHLD and went to sleep as the signal reached it has not looked at the table.)
          if (!this.#get(s, S.reported)) this.#h.process.kill(this.#tracer, SIGCHLD);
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
        if (command === REQ.OSSYS_STEP) this.#stops?.step(Math.max(0, Math.min(this.#get(s, S.arg), 2)), ...this.#at);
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
    let code = 0;
    // (SIGSTOP from its tracer, or its own: carried by SIGCONT, since the kernel would act on the real one unseen.)
    if (sig === SIGCONT) { const carried = Atomics.exchange(this.#w!, (s + S.inject) >> 2, 0); if (carried) { sig = carried; pid = undefined; } }
    if (sig === SIGKILL) return sig;
    if (pid === undefined) { const from = this.#h.process.signalOrigin(sig === SIGSTOP ? SIGCONT : sig); pid = from?.pid ?? 0; code = from && from.pid === 0 ? 0x80 : 0; }
    return this.#stop((sig << 8) | 0x7f, KIND.NONE, code, pid, sig);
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
   * A fork is about to be made (posix.ts): what the child is told. The table, so that it can say PTRACE_TRACEME (a
   * program with this part that forks is a tracer, or about to be: its table is made here if it has none); and, the
   * child of a tracee whose tracer follows forks, the slot kept for it.
   */
  forking(): SavedTrace | undefined {
    if (this.#h.threads || !this.#open(true)) return undefined;
    const follow = this.#following(OPTION.FORK);
    return { stops: 0, table: this.#token, slot: follow < 0 ? -1 : this.#index(follow), tracer: follow < 0 ? 0 : this.#tracer, ...(follow < 0 ? {} : { followed: 1 as const }) };
  }

  /** A tracee whose tracer asked for children of this kind to be followed keeps a slot for the one it is making: the slot, or -1. */
  #following(option: number): number {
    if (this.#follow >= 0) this.#free(this.#follow);
    const options = this.#slot >= 0 ? this.#get(this.#slot, S.options) : 0;
    return (this.#follow = options & option ? this.#claim(-1, this.#tracer, options) : -1);
  }

  /**
   * A fork or a posix_spawn made a child (posix.ts; 0: it did not): the event, if the tracer asked for it, which is
   * also when the child is its tracee (it has the slot kept for it, and stops before it runs).
   */
  forked(child: number, spawned: boolean): void {
    const follow = this.#follow;
    this.#follow = -1;
    if (follow >= 0) { if (child > 0) Atomics.compareExchange(this.#w!, (follow + S.pid) >> 2, -1, child); else this.#free(follow); }
    if (this.#slot < 0 || child <= 0) return;
    const options = this.#get(this.#slot, S.options);
    if (options & (spawned ? OPTION.VFORK : OPTION.FORK)) this.#event(spawned ? EVENT.VFORK : EVENT.FORK, child);
    if (spawned && this.#slot >= 0 && options & OPTION.VFORKDONE) this.#event(EVENT.VFORKDONE, child);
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
    this.#stops?.attach(instance, (id, base, stepped) => {
      if (this.#slot < 0) return;
      this.#at = [id, base];
      this.#stop((SIGTRAP << 8) | 0x7f, KIND.NONE, stepped ? TRAP.TRACE : TRAP.BRKPT);
    });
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

  /**
   * The process ends with `code` (posix.ts, `#leave`). A tracee: the event's stop if its tracer asked for it, and its
   * slot given up. A tracer: its tracees are let go, or ended (PTRACE_O_EXITKILL).
   */
  leave(code: number): void {
    if (this.#slot >= 0) {
      if (this.#get(this.#slot, S.options) & OPTION.EXIT) this.#event(EVENT.EXIT, (code & 0xff) << 8);
      this.#ended((code & 0xff) << 8);
      if (this.#slot >= 0) { if (this.#get(this.#slot, S.state) !== ENDED) this.#free(this.#slot); this.#slot = -1; }
    }
    if (this.#follow >= 0) this.#free(this.#follow);
    if (this.#table < 0) return;
    for (let i = 0; i < SLOTS; i++) {
      const s = this.#table + HEAD + i * SLOT, pid = this.#get(s, S.pid);
      if (!pid || this.#get(s, S.tracer) !== this.#h.pid) continue;
      if (pid < 0 || this.#get(s, S.state) === ENDED) { this.#free(s); continue; }
      if (this.#get(s, S.options) & OPTION.EXITKILL) this.#h.process.kill(pid, SIGKILL);
      // (A stopped tracee wakes, finds its tracer another, and runs on.)
      this.#put(s, S.tracer, 0);
      Atomics.notify(this.#w!, (s + S.command) >> 2);
    }
  }

  // ---- What a stopped tracee says of itself -------------------------------------------------------

  readonly #sets = new Map<number, Uint8Array>();

  /** A register set's bytes, made when first asked for at this stop. */
  #set(type: number): Uint8Array | null {
    let set = this.#sets.get(type);
    if (set) return set;
    const words = (n: number[]) => new Uint8Array(Uint32Array.from(n).buffer);
    const r = this.#regs;
    if (type === SET.PRSTATUS) set = words([...r, this.#frames().frames[0]?.[0] ?? 0, this.#h.sp()]);
    else if (type === SET.STOPS) set = words([this.#stops?.table ?? 0, this.#stops?.places.length ?? 0, this.#at[0], this.#frames().cut ? 1 : 0]);
    else if (type === SET.FRAMES) set = words(this.#frames().frames.flat());
    else if (type === SET.PLACES) set = words(this.#stops?.places ?? []);
    // (For a debugger that asks by WebAssembly's own names, as DWARF does: the stack pointer's global, then the local that holds each frame's base.)
    else if (type === SET.LOCALS) set = this.#stops ? new Uint8Array(Int32Array.from([this.#stops.global, ...(this.#frames().locals ?? [])]).buffer) : new Uint8Array(0);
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
    if (this.#stops) return (this.#stack = this.#stops.frames(...this.#at));
    (Error as unknown as { stackTraceLimit: number }).stackTraceLimit = Infinity;
    const code = (this.#code ??= this.#codeStart());
    const frames: [number, number][] = [];
    if (code > 0) for (const m of (new Error().stack ?? "").matchAll(/wasm-function\[\d+\]:0x([0-9a-f]+)/g)) frames.push([parseInt(m[1]!, 16) - code, 0]);
    return (this.#stack = { frames, cut: false });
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

  /** The system call: ptrace(request, pid, addr, data). */
  request(request: number, pid: number, addr: number, data: number): number {
    if (request === REQ.TRACEME) return this.#traceme(data);
    if (request === REQ.ATTACH || request === REQ.SEIZE || request === REQ.INTERRUPT || request === REQ.LISTEN) return -E.PERM;
    if (request === REQ.OSSYS_SPAWN) {
      if (data & ~OPTIONS || this.#h.threads || !this.#open(true)) return data & ~OPTIONS ? -E.INVAL : -E.PERM;
      if (this.#pending >= 0) this.#free(this.#pending);
      this.#pending = this.#claim(-1, this.#h.pid, data);
      return this.#pending < 0 ? -E.AGAIN : 0;
    }
    const s = this.#find(pid);
    if (s < 0) return -E.SRCH;
    if (request === REQ.KILL) { this.#h.process.kill(pid, SIGKILL); return 0; }
    if (this.#get(s, S.state) !== STOPPED) return -E.SRCH;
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
        return this.#ask(s, step ? REQ.OSSYS_STEP : request);
      }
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
        const from = v.getUint32(data, true), n = Math.min(v.getUint32(data + 4, true), 40);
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
    if (!this.#watching && this.#table >= 0) { this.#watching = true; this.#h.set(this.#slot >= 0, this.#slot >= 0 ? ALL : bit(SIGCHLD)); }
    if (this.#table < 0) return kernel(options);
    const w = this.#w!, me = this.#h.pid;
    for (;;) {
      const seen = Atomics.load(this.#h.signals, SIGNAL_WORD);
      // (`others`: tracees that are not this process's children, of whose ends the kernel says nothing here.)
      let others = false;
      for (let i = 0; i < SLOTS; i++) {
        const s = this.#table + HEAD + i * SLOT, tracee = this.#get(s, S.pid);
        if (tracee <= 0 || this.#get(s, S.tracer) !== me || (pid > 0 && pid !== tracee)) continue;
        const state = this.#get(s, S.state);
        if (state === STOPPED && Atomics.compareExchange(w, (s + S.reported) >> 2, 0, 1) === 0) {
          if (options & KernelWaitOptions.nowait) this.#put(s, S.reported, 0);
          return ok({ pid: tracee, state: "trapped" as const, code: this.#get(s, S.status) >> 8, signal: 0 });
        }
        if (!this.#get(s, S.parent) || this.#get(s, S.parent) === me) continue;
        // (One that ended with no time to say so was killed outright.)
        if (state === ENDED || !this.#alive(tracee)) {
          if (!(options & KernelWaitOptions.exited)) continue;
          const status = state === ENDED ? this.#get(s, S.status) : SIGKILL;
          if (!(options & KernelWaitOptions.nowait)) this.#free(s);
          return ok({ pid: tracee, state: status & 0x7f ? "killed" as const : "exited" as const, code: (status >> 8) & 0xff, signal: status & 0x7f });
        }
        others = true;
      }
      let r = kernel(options | KernelWaitOptions.nohang);
      if (!r.ok && others) r = ok({ pid: 0, state: "exited" as const, code: 0, signal: 0 });
      if (!r.ok || r.value.pid !== 0) {
        // (A tracee that ended otherwise than by its own exit left its slot behind.)
        if (r.ok && (r.value.state === "exited" || r.value.state === "killed") && !(options & KernelWaitOptions.nowait)) { const s = this.#find(r.value.pid); if (s >= 0) this.#free(s); }
        return r;
      }
      if (options & KernelWaitOptions.nohang) return r;
      if (this.#h.interrupted(seen)) return err(interrupted);
      // (SIGCHLD already pending, blocked: another changes nothing in the word, so the table is looked at again soon.)
      this.#h.sleep(seen, seen & bit(SIGCHLD) ? 20 : others ? 250 : 60_000);
    }
  }

  /**
   * kill with SIGSTOP (posix.ts): the kernel stops a process by it unseen, so one sent by a traced process to itself,
   * or by a tracer to its tracee, goes by the table, carried by SIGCONT, and is a stop its tracer sees. False: not such a one.
   */
  stopSignal(pid: number): boolean {
    if (this.#slot >= 0 && pid === this.#h.pid) {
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
    let s = this.#pending, followed = false;
    // (A tracee's own posix_spawn, where its tracer follows those: Linux's vfork and exec.)
    if (s < 0 && this.#slot >= 0) { s = this.#following(OPTION.VFORK); followed = true; }
    if (s < 0) return undefined;
    return { stops: this.#get(s, S.options) & OPTION.STOPS ? 1 : 0, table: this.#token, slot: this.#index(s), tracer: this.#get(s, S.tracer), ...(followed ? { followed: 1 as const } : {}) };
  }
  /** And it was started as `pid` (0: it was not). */
  spawned(pid: number): void {
    const s = this.#pending;
    if (s < 0) return;
    this.#pending = -1;
    if (pid > 0) Atomics.compareExchange(this.#w!, (s + S.pid) >> 2, -1, pid); else this.#free(s);
  }
}
