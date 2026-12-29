// A terminal device: the line discipline between a screen with a keyboard and the programs
// using it. Echo, line editing, end of file, VMIN and VTIME, and turning Ctrl-C, Ctrl-\ and
// Ctrl-Z into signals for the foreground process group. The screen only supplies keystrokes and
// shows bytes. The system console is one of these; so is the terminal in each Terminal window,
// and the slave side of each pseudo-terminal (pty.ts), whose screen is a program.
//
// A confined program (ADR 0169) may put in the foreground, or signal, only a process group that is wholly its own
// tree's, and only take the keyboard from such a group; it reads only while the foreground is its tree's, or is the group
// it was started in. Checked when a confined caller asks, and again for a read of its that waits when the foreground
// changes. For any other caller each is one test of `caller.confined`.
import { err, FsReadiness, ok, type Caller, type FsDescriptorImpl, type FsErrno, type FsFsStat, type FsPollState, type FsStat, type FsTerminalState, type KernelProcess, type Result } from "@ossys/abi";
import type { ConsolePort } from "@ossys/kernel";
import type { Tree, Trees } from "./trees.ts";

const BACKSPACE = 8, LF = 10, CR = 13;
const ERASE = new Uint8Array([8, 32, 8]);
// Linux termios bits (octal, as in <bits/termios.h>).
const ICRNL = 0o400, IXON = 0o2000, IXANY = 0o4000, OPOST = 0o1, ONLCR = 0o4, ISIG = 0o1, ICANON = 0o2, ECHO = 0o10;
// Indices into the control-character array.
const VINTR = 0, VQUIT = 1, VERASE = 2, VKILL = 3, VEOF = 4, VTIME = 5, VMIN = 6, VSTART = 8, VSTOP = 9, VSUSP = 10;
const SIGINT = 2, SIGQUIT = 3, SIGTSTP = 20, SIGTTIN = 21, SIGTTOU = 22, SIGWINCH = 28;
/** c_lflag: a background process group writing to the terminal is stopped with SIGTTOU. */
const TOSTOP = 0o400;
/** The ioctl a session leader makes to take a terminal as its controlling terminal (its argument here: the session). */
export const TIOCSCTTY = 0x540e;
/** tcflow and tcflush, sent on to the terminal (TCXONC, TCFLSH). */
export const TCXONC = 0x540a, TCFLSH = 0x540b;
/** The status bytes of a pseudo-terminal's packet mode (Linux's TIOCPKT_*), which `flow` is told. */
export const PKT = { FLUSHREAD: 1, FLUSHWRITE: 2, STOP: 4, START: 8, NOSTOP: 16, DOSTOP: 32 } as const;

/** A device number as `device-number` gives it: Linux's major in the high 32 bits, the minor in the low. */
export const deviceNumber = (major: number, minor: number): bigint => (BigInt(major) << 32n) | BigInt(minor);
/** Inodes on DevFS's device: a Terminal window's /dev/ttyN is TTY_INO + N (pty.ts has /dev/pts/N's). */
export const TTY_INO = 0x2000n;
/** /dev/console's inode on DevFS's device (its place in DevFS's list of names, plus 2). */
export const CONSOLE_INO = 2n;

/**
 * Every terminal of one system (the kernel's modules share it: the Console, the Wimp and DevFS),
 * by device number: the console (5:1, /dev/console), each Terminal window and console window of the
 * desktop (4:N, /dev/ttyN, from 1), and each pseudo-terminal (136:N, /dev/pts/N). DevFS gives the
 * windows their names in /dev from it, and the io interface `terminals` lists it for ProcFS.
 */
export class TerminalTable {
  readonly #all = new Map<bigint, { path: string; terminal: Terminal }>();
  add(rdev: bigint, path: string, terminal: Terminal): void { this.#all.set(rdev, { path, terminal }); }
  /** Takes it out, if it is still that terminal. */
  remove(rdev: bigint, terminal: Terminal): void { if (this.#all.get(rdev)?.terminal === terminal) this.#all.delete(rdev); }
  get(rdev: bigint): Terminal | undefined { return this.#all.get(rdev)?.terminal; }
  /** The lowest window number (tty1 and up) not in use. */
  nextWindow(): number {
    let n = 1;
    while (this.#all.has(deviceNumber(4, n))) n++;
    return n;
  }
  /** The window numbers in use. */
  windows(): number[] { return [...this.#all.keys()].filter((d) => d >> 32n === 4n).map((d) => Number(d & 0xffffffffn)).sort((a, b) => a - b); }
  list(): { dev: bigint; path: string; foreground: number; session: number }[] {
    return [...this.#all].map(([dev, { path, terminal }]) => ({ dev, path, foreground: terminal.state().foreground, session: terminal.session() }));
  }
}
const tables = new WeakMap<object, TerminalTable>();
/** The table of the system whose modules share `host` (their context's host). */
export function terminalsOf(host: object): TerminalTable {
  let t = tables.get(host);
  if (!t) tables.set(host, (t = new TerminalTable()));
  return t;
}

/**
 * A terminal as a program expects to find it: cooked, echoing, signals on. The local flags
 * are ISIG, ICANON, ECHO, ECHOE, ECHOK, ECHOCTL, ECHOKE and IEXTEN.
 */
function cooked(): FsTerminalState {
  const cc = new Uint8Array(32);
  cc.set([3, 28, 127, 21, 4, 0, 1, 0, 17, 19, 26, 0, 18, 15, 23, 22]);
  return { iflag: ICRNL | 0o2000, oflag: 0o5, cflag: 0o277, lflag: ISIG | ICANON | ECHO | 0o20 | 0o40 | 0o1000 | 0o4000 | 0o100000, cc, rows: 24, cols: 80, foreground: 0 };
}

const SIGHUP = 1, SIGCONT = 18;

/** A read waiting for input. `checking`: the kernel has not yet said whether this reader may read (job control), so no input is given to it yet. `confined`: its caller, if confined. */
interface Reader { owner: object; len: number; resolve: (r: Result<Uint8Array, FsErrno>) => void; forget: () => void; timer?: ReturnType<typeof setTimeout>; checking?: boolean; asked?: number; confined?: Caller }

/** Waits to be woken through any of `lists` for at most `timeoutMs` (negative: no limit). */
function waitOn(lists: (() => void)[][], caller: Caller, timeoutMs: number): Promise<"woken" | "timeout" | "intr"> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (how: "woken" | "timeout" | "intr") => {
      forget();
      if (timer !== undefined) clearTimeout(timer);
      for (const list of lists) { const i = list.indexOf(woken); if (i >= 0) list.splice(i, 1); }
      resolve(how);
    };
    const woken = () => done("woken");
    const forget = caller.onInterrupt(() => done("intr"));
    if (timeoutMs >= 0) timer = setTimeout(() => done("timeout"), timeoutMs);
    for (const list of lists) list.push(woken);
  });
}

/** The screen side of a terminal: the page's console, a Terminal window, or a pseudo-terminal's master. */
export interface Screen extends ConsolePort {
  /** Whether output must wait because the screen has not taken what it was given (a pseudo-terminal whose master is not reading). */
  full?(): boolean;
}

export interface TerminalOptions {
  /** The inode it stats as on DevFS's device: /dev/console's unless given (a window's is its /dev/ttyN entry's, a pseudo-terminal's its /dev/pts entry's). */
  ino?: bigint;
  /** Its device number (`device-number`, st_rdev): 5:1, /dev/console's, unless given. */
  rdev?: bigint;
  /** The system's confined trees (trees.ts). Without them a confined caller is refused what it would be asked about. */
  trees?: Trees;
  /** Once hung up, writes fail with EIO, as Linux's do (a pseudo-terminal; the console and windows let them vanish). */
  hangUpFails?: boolean;
  /** Told how many descriptors are open on the terminal whenever that changes. */
  onCount?(open: number): void;
  /** Given (a pseudo-terminal's slave), the terminal honours IXON, ^S and ^Q (and tcflow) stopping and starting its
      output, and tells this of each change of its flow and of each flush, as `PKT`'s bits: the master's packet mode. */
  flow?(status: number): void;
}

/** A terminal as a snapshot keeps it: its settings (the size aside), its session, the line being typed and the input not yet read. */
export interface TerminalSaved { state: FsTerminalState; session: number; line: number[]; ready: Uint8Array[] }

/** Each descriptor's terminal, by device number, for a snapshot. */
const ttys = new WeakMap<object, bigint>();
/** The device number of the terminal a descriptor is on; undefined if it is not a terminal's. */
export const terminalOf = (rep: object): bigint | undefined => ttys.get(rep);

export interface Terminal {
  /** A descriptor on the terminal, for a program's standard input or output. */
  open(): FsDescriptorImpl;
  /** The screen has gone: readers get end of file, and the foreground programs and the session's leader a hangup. */
  hangUp(): void;
  /** The screen side's view: the settings, size and foreground group. */
  state(): FsTerminalState;
  /** The screen side sets the size (a pseudo-terminal's master): SIGWINCH for the foreground group if it changed. */
  resize(rows: number, cols: number): void;
  /** The screen side has taken output: writers waiting for room may go on. */
  roomMade(): void;
  /** Sends a signal to the foreground process group (TIOCSIG on a master). */
  signalForeground(sig: number): void;
  /** Whether the foreground group is wholly a confined caller's tree's, so that it may signal it. */
  foregroundIsOf(caller: Caller): Promise<boolean>;
  /** The session that took it as its controlling terminal (TIOCSCTTY), 0 if none has said so. */
  session(): number;
  /** What a snapshot keeps of it, and putting that back (the screen's own size is kept). */
  save(): TerminalSaved;
  restore(saved: TerminalSaved): void;
}

export function createTerminal(port: Screen, procs: KernelProcess, log: (message: string) => void, options: TerminalOptions = {}): Terminal {
  let state = { ...cooked(), rows: port.rows, cols: port.cols };
  /** The session that has taken this terminal as its controlling terminal (TIOCSCTTY), if one has said so. */
  let session = 0;
  const ino = options.ino ?? CONSOLE_INO;
  const rdev = options.rdev ?? deviceNumber(5, 1);

  /** The confined tree that last set the foreground group, if one did: a group of its that has ended is still its to replace. */
  let holder: object | undefined;
  const trees = options.trees;
  const treeOf = async (caller: Caller): Promise<Tree | null> => {
    if (!trees) return null;
    const first = trees.note(caller);
    if (first) await first;
    const list = await procs.listAsync().catch(() => null);
    return list && trees.of(caller, list);
  };
  /** Whether every live process of `group` is the tree's; null if there is none. */
  const wholly = (t: Tree, group: number): boolean | null => {
    const live = t.list.filter((p) => p.group === group);
    return live.length ? live.every((p) => t.pids.has(p.pid)) : null;
  };
  /**
   * Whether a confined caller may make `group` the foreground: the group is wholly its tree's, and so is the one that has
   * the keyboard now (or it ended, and this tree had set it; or, on a terminal nobody has taken, there is none).
   * `leader`: it takes the terminal for its session (TIOCSCTTY), which must be its tree's, as Linux has it.
   */
  const mayTake = async (caller: Caller, group: number, leader = false): Promise<boolean> => {
    for (;;) {
      const was = state.foreground, by = holder, belonged = session;
      const t = await treeOf(caller);
      if (!t) return false;
      // (Changed meanwhile, by the shell that has taken the keyboard back, say: looked at again.)
      if (was !== state.foreground || by !== holder || belonged !== session) continue;
      if (wholly(t, group) !== true) return false;
      if (leader) {
        if (!t.list.some((p) => p.pid === group && p.session === group)) return false;
        const owner = belonged || t.list.find((p) => p.group === was)?.session || 0;
        if (owner && !t.pids.has(owner) && t.list.some((p) => p.session === owner)) return false;
      }
      return was ? wholly(t, was) ?? by === caller.confined : !belonged || t.pids.has(belonged);
    }
  };
  /** What a confined caller's read is to do: go on (as the kernel says, for job control), wait until a program is given the keyboard, or fail. */
  const mayRead = async (caller: Caller): Promise<"yes" | "wait" | "no"> => {
    const t = await treeOf(caller);
    const fg = state.foreground;
    if (!t?.me) return "no";
    // (No foreground: a pseudo-terminal no one has taken is anyone's who has it; at a window or the console the
    // Supervisor is reading, or this program has just been started and is about to be given the keyboard.)
    if (!fg) return rdev >> 32n === 136n ? "yes" : "wait";
    const own = wholly(t, fg);
    if (own ?? holder === caller.confined) return "yes";
    if (t.me.group === fg) return trees!.entered(caller) === fg ? "yes" : "no";
    return t.list.find((p) => p.group === fg)?.session === t.me.session ? "yes" : "no";
  };

  /** Output processing: a newline becomes carriage return + newline on its way to the screen. */
  const emit = (bytes: Uint8Array) => {
    if (!(state.oflag & OPOST) || !(state.oflag & ONLCR) || !bytes.includes(LF)) return port.write(bytes);
    const out: number[] = [];
    for (const b of bytes) {
      if (b === LF) out.push(CR);
      out.push(b);
    }
    port.write(new Uint8Array(out));
  };
  const resize = (rows: number, cols: number) => {
    const changed = rows !== state.rows || cols !== state.cols;
    state = { ...state, rows, cols };
    if (changed && state.foreground) void procs.killAsync(-state.foreground, SIGWINCH).catch(() => {});
  };
  port.onResize = () => resize(port.rows, port.cols);
  /** The line being typed (canonical mode). */
  let line: number[] = [];
  /** Input waiting to be read. In canonical mode an empty chunk is an end of file. */
  const ready: Uint8Array[] = [];
  const readers: Reader[] = [];
  /** Callers of wait-readable and poll, woken (without taking anything) when input arrives. */
  const watchers: (() => void)[] = [];
  /** Writers (and pollers) waiting for the screen side to take output. */
  const roomWaiters: (() => void)[] = [];
  /** Output stopped by ^S or tcflow (only with `flow`): writers wait as for a full screen. */
  let stopped = false;
  const flow = options.flow;
  const full = () => stopped || port.full?.() === true;
  const setStopped = (on: boolean) => {
    if (flow && on !== stopped) { stopped = on; flow(on ? PKT.STOP : PKT.START); if (!on) for (const wake of roomWaiters.splice(0)) wake(); }
  };
  let open = 0;
  const count = (by: number) => { open += by; options.onCount?.(open); };

  const available = () => ready.reduce((n, chunk) => n + chunk.length, 0);
  /** Up to `len` bytes of raw input, across chunks (the end-of-file marks of line mode are dropped). */
  const takeBytes = (len: number): Uint8Array => {
    const out = new Uint8Array(Math.min(len, available()));
    let at = 0;
    while (ready.length > 0 && at < out.length) {
      const chunk = ready[0]!;
      const n = Math.min(chunk.length, out.length - at);
      out.set(chunk.subarray(0, n), at);
      at += n;
      if (n === chunk.length) ready.shift(); else ready[0] = chunk.subarray(n);
    }
    while (ready.length > 0 && ready[0]!.length === 0) ready.shift();
    return out;
  };
  const finish = (r: Reader, value: Result<Uint8Array, FsErrno>) => {
    const i = readers.indexOf(r);
    if (i >= 0) readers.splice(i, 1);
    r.forget();
    if (r.timer !== undefined) clearTimeout(r.timer);
    r.resolve(value);
  };

  /**
   * Hands input to readers. In line mode each read takes one line (or what there is of it). In
   * raw mode, as POSIX's VMIN and VTIME say: a read waits for VMIN bytes (or as many as it asked
   * for, if fewer), and with VTIME too, gives up that long after the last byte came; with VMIN 0,
   * VTIME is how long to wait for any byte at all.
   */
  const serve = () => {
    if (ready.length > 0) for (const wake of watchers.splice(0)) wake();
    while (ready.length > 0) {
      // (The first reader the kernel has cleared: one still being checked is passed over, and keeps its place.)
      const r = readers.find((x) => !x.checking);
      if (!r) break;
      if (!(state.lflag & ICANON)) {
        const have = available();
        const min = Math.min(state.cc[VMIN]!, r.len), time = state.cc[VTIME]! * 100;
        if (have === 0) { ready.length = 0; break; }
        if (have < min) {
          // Waiting for more: VTIME runs from each byte that comes.
          if (time > 0) {
            if (r.timer !== undefined) clearTimeout(r.timer);
            r.timer = setTimeout(() => finish(r, ok(takeBytes(r.len))), time);
          }
          break;
        }
        finish(r, ok(takeBytes(r.len)));
        continue;
      }
      const chunk = ready[0]!;
      if (chunk.length > r.len) {
        ready[0] = chunk.subarray(r.len);
        finish(r, ok(chunk.slice(0, r.len)));
      } else {
        ready.shift();
        finish(r, ok(chunk));
      }
    }
  };
  const echo = (bytes: Uint8Array | number[]) => { if (state.lflag & ECHO) emit(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)); };
  const eraseChar = () => {
    // Remove one UTF-8 character: its continuation bytes, then its lead byte.
    while (line.length > 0 && (line[line.length - 1]! & 0xc0) === 0x80) line.pop();
    if (line.pop() !== undefined) echo(ERASE);
  };

  const signalGroup = (sig: number) => {
    if (!state.foreground) return;
    void procs.killAsync(-state.foreground, sig).then((r) => { if (!r.ok) log(`could not signal group ${state.foreground}: ${r.error}`); }, (e) => log(`could not signal: ${String(e)}`));
  };
  /** Ctrl-C and friends: a signal for whoever owns the keyboard. */
  const signal = (sig: number, shown: string) => {
    echo(new TextEncoder().encode(`${shown}\n`));
    line = [];
    if (state.foreground) {
      ready.length = 0;
      flow?.(PKT.FLUSHREAD | PKT.FLUSHWRITE);
      signalGroup(sig);
    } else {
      // Nobody to signal (the Supervisor is reading): the line is simply abandoned.
      ready.push(new Uint8Array([LF]));
    }
  };

  port.onInput = (bytes) => {
    const canonical = (state.lflag & ICANON) !== 0;
    const raw: number[] = [];
    for (let b of bytes) {
      if (b === CR && state.iflag & ICRNL) b = LF;
      if (flow && state.iflag & IXON) {
        if (b === state.cc[VSTOP]) { setStopped(true); continue; }
        if (b === state.cc[VSTART]) { setStopped(false); continue; }
        if (state.iflag & IXANY) setStopped(false);
      }
      if (state.lflag & ISIG) {
        if (b === state.cc[VINTR]) { signal(SIGINT, "^C"); continue; }
        if (b === state.cc[VQUIT]) { signal(SIGQUIT, "^\\"); continue; }
        if (b === state.cc[VSUSP]) { signal(SIGTSTP, "^Z"); continue; }
      }
      if (!canonical) {
        raw.push(b);
        continue;
      }
      if (b === LF) {
        echo([LF]);
        ready.push(new Uint8Array([...line, LF]));
        line = [];
      } else if (b === state.cc[VERASE] || b === BACKSPACE) {
        eraseChar();
      } else if (b === state.cc[VKILL]) {
        while (line.length > 0) eraseChar();
      } else if (b === state.cc[VEOF]) {
        // On an empty line: end of file. Otherwise: hand over what has been typed so far.
        ready.push(new Uint8Array(line));
        line = [];
      } else if (b >= 32 || b === 9) {
        line.push(b);
        echo([b]);
      }
    }
    if (raw.length > 0) {
      echo(raw);
      ready.push(new Uint8Array(raw));
    }
    serve();
  };

  /**
   * Job control: a process outside the foreground group that reads (or, with TOSTOP, writes) is
   * stopped by SIGTTIN (SIGTTOU), or refused (EIO), as the kernel decides (`terminal-access`):
   * null to go on, else the answer for the call (`intr`: the call is made again once continued). A confined reader is
   * held to its tree's part of the terminal first, and may have to `wait` until the foreground changes.
   */
  const jobControl = async (caller: Caller, sig: number): Promise<Result<never, FsErrno> | "wait" | null> => {
    if (caller.confined && sig === SIGTTIN) {
      const may = await mayRead(caller);
      if (may !== "yes") return may === "wait" ? "wait" : err("io");
    }
    if (!state.foreground || caller.kind !== "process") return null;
    const a = await procs.terminalAccessAsync(caller.id, state.foreground, sig).catch(() => "allowed" as const);
    return a === "allowed" ? null : err(a === "refused" ? "io" : "intr");
  };
  /** Asks whether a waiting reader may read, and gives it input from then on if so. */
  const admit = (reader: Reader, caller: Caller, go: () => void) => {
    const asked = reader.asked = (reader.asked ?? 0) + 1;
    reader.checking = true;
    void jobControl(caller, SIGTTIN).then((refused) => {
      // (Ended meanwhile: a signal, a hang-up, or its process has gone. Or asked again since.)
      if (!readers.includes(reader) || reader.asked !== asked || refused === "wait") return;
      if (refused) return finish(reader, refused);
      reader.checking = false;
      go();
    });
  };
  /** Gives a process group the keyboard. A confined program's read that waits is asked about again: it may no longer be its to make. */
  const setForeground = (group: number, by: Caller | undefined) => {
    holder = by?.confined;
    if (group === state.foreground) return;
    state = { ...state, foreground: group };
    for (const r of [...readers]) if (r.confined) admit(r, r.confined, serve);
  };

  class Tty implements FsDescriptorImpl {
    constructor() { count(1); ttys.set(this, rdev); }
    /**
     * The job-control check and the read are one step: the reader takes its place in the queue
     * and listens for signals at once, before the kernel is asked, and is given no input until
     * the answer comes. So nothing typed or sent while the kernel is asked can pass it by.
     */
    read(len: number, caller: Caller): Promise<Result<Uint8Array, FsErrno>> {
      if (len === 0 || hungUp) return Promise.resolve(ok(new Uint8Array(0)));
      const raw = !(state.lflag & ICANON);
      const min = state.cc[VMIN]!, time = state.cc[VTIME]! * 100;
      const check = (state.foreground !== 0 || caller.confined !== undefined) && caller.kind === "process";
      // VMIN 0 and VTIME 0: what there is, at once (it never waits, so it has no place in the queue).
      if (raw && min === 0 && time === 0) {
        if (!check) return Promise.resolve(ok(takeBytes(len)));
        const fg = state.foreground;
        return jobControl(caller, SIGTTIN).then((refused) => (caller.confined && fg !== state.foreground ? this.read(len, caller)
          : refused === "wait" ? ok(new Uint8Array(0)) : refused ?? ok(takeBytes(len))));
      }
      return new Promise((resolve) => {
        const reader: Reader = { owner: this, len, resolve, forget: () => {}, checking: check, ...(caller.confined ? { confined: caller } : {}) };
        // A signal for the reading process ends the read, so that it never takes the next line.
        reader.forget = caller.onInterrupt(() => finish(reader, err("intr")));
        // VMIN 0 with VTIME: wait that long for a byte, then give up with none.
        const go = () => {
          if (raw && min === 0 && available() === 0) reader.timer = setTimeout(() => finish(reader, ok(new Uint8Array(0))), time);
          serve();
        };
        readers.push(reader);
        if (!check) return go();
        admit(reader, caller, go);
      });
    }
    write(data: Uint8Array, caller: Caller): Result<number, FsErrno> | Promise<Result<number, FsErrno>> {
      // (Only with TOSTOP does a background writer wait: then the kernel is asked.)
      if (state.lflag & TOSTOP && state.foreground && caller.kind === "process") {
        return jobControl(caller, SIGTTOU).then((refused) => (refused && refused !== "wait" ? refused : this.#write(data, caller)));
      }
      return this.#write(data, caller);
    }
    #write(data: Uint8Array, caller: Caller): Result<number, FsErrno> | Promise<Result<number, FsErrno>> {
      if (hungUp) return options.hangUpFails ? err("io") : ok(data.length);
      if (!full()) {
        emit(data);
        return ok(data.length);
      }
      // The screen has not taken what it was given (a pseudo-terminal's master that does not read): wait for room.
      return (async () => {
        while (full() && !hungUp) if ((await waitOn([roomWaiters], caller, -1)) === "intr") return err("intr");
        if (hungUp) return options.hangUpFails ? err("io") : ok(data.length);
        emit(data);
        return ok(data.length);
      })();
    }
    stat(): Result<FsStat, FsErrno> {
      // (The inode is the terminal's entry in DevFS: ttyname() reads the path of descriptor N
      // from /proc/self/fd/N and takes it for this terminal only if the two stat alike.)
      return ok({ kind: "character-device", size: 0n, mtimeNs: 0n, mode: 0o620, ino, dev: 3n, nlink: 1 });
    }
    deviceNumber(): Result<bigint, FsErrno> { return ok(rdev); }
    statFs(): Result<FsFsStat, FsErrno> { return err("notsup"); }
    waitReadable(timeoutMs: number, caller: Caller): Result<boolean, FsErrno> | Promise<Result<boolean, FsErrno>> {
      if (ready.length > 0 || hungUp) return ok(true);
      if (timeoutMs === 0) return ok(false);
      return waitOn([watchers], caller, timeoutMs).then((how) => (how === "intr" ? err("intr") : ok(how === "woken")));
    }
    /** Reading waits for a line (or a key, in raw mode) or a hang-up; writing, on a pseudo-terminal, for its master to read. */
    async poll(want: number, timeoutMs: number, caller: Caller): Promise<Result<FsPollState, FsErrno>> {
      const now = (): FsPollState => ({
        ready: (full() && !hungUp ? 0 : FsReadiness.writable) | (ready.length > 0 || hungUp ? FsReadiness.readable : 0) | (hungUp ? FsReadiness.hangUp : 0),
        bytes: available(),
      });
      const deadline = timeoutMs < 0 ? Infinity : performance.now() + timeoutMs;
      for (;;) {
        const s = now();
        if (s.ready & (want | FsReadiness.hangUp) || timeoutMs === 0) return ok(s);
        const left = deadline - performance.now();
        if (left <= 0) return ok(s);
        const how = await waitOn(want & FsReadiness.writable ? [watchers, roomWaiters] : [watchers], caller, deadline === Infinity ? -1 : left);
        if (how === "intr") return err("intr");
      }
    }
    getTerminal(): Result<FsTerminalState, FsErrno> { return ok({ ...state, cc: state.cc.slice() }); }
    setTerminal(next: FsTerminalState, caller?: Caller): Result<void, FsErrno> | Promise<Result<void, FsErrno>> {
      if (caller?.confined && next.foreground !== state.foreground) return mayTake(caller, next.foreground).then((may) => (may ? this.#set(next, caller) : err("perm")));
      return this.#set(next, caller);
    }
    #set(next: FsTerminalState, caller: Caller | undefined): Result<void, FsErrno> {
      const wasCanonical = (state.lflag & ICANON) !== 0;
      const was = state;
      const cc = new Uint8Array(32);
      cc.set(next.cc.subarray(0, 32));
      // A program may set the size too (TIOCSWINSZ), as on Linux; the screen's next resize sets it again.
      const { rows, cols } = state;
      const { foreground } = state;
      state = { ...next, cc, rows, cols, foreground };
      if (next.foreground !== foreground) setForeground(next.foreground, caller);
      resize(next.rows, next.cols);
      // (Packet mode: whether ^S and ^Q now stop and start output, if that changed; IXON off restarts it.)
      if (flow && ((was.iflag ^ state.iflag) & IXON || was.cc[VSTART] !== cc[VSTART] || was.cc[VSTOP] !== cc[VSTOP])) {
        flow(state.iflag & IXON && cc[VSTART] === 17 && cc[VSTOP] === 19 ? PKT.DOSTOP : PKT.NOSTOP);
        if (!(state.iflag & IXON)) setStopped(false);
      }
      // Leaving line mode hands over whatever was being typed.
      if (wasCanonical && !(state.lflag & ICANON) && line.length > 0) {
        ready.push(new Uint8Array(line));
        line = [];
      }
      // (VMIN and VTIME may have changed what a waiting read is waiting for.)
      serve();
      return ok(undefined);
    }
    /** TIOCSCTTY: a session takes this as its controlling terminal, and its group has the keyboard. TCXONC: output
        stopped or started (TCOOFF, TCOON). TCFLSH: what was typed and not read thrown away (TCIFLUSH, TCIOFLUSH). */
    control(request: number, arg: number, caller?: Caller): Result<number, FsErrno> | Promise<Result<number, FsErrno>> {
      if (request === TCXONC) { if (arg < 2) setStopped(arg === 0); return ok(0); }
      // (TCFLSH's 0, 1 and 2 are FLUSHREAD, FLUSHWRITE and both, less one.)
      if (request === TCFLSH) { if (arg !== 1) { ready.length = 0; line = []; } flow?.(arg + 1); return ok(0); }
      if (request !== TIOCSCTTY) return err("notty");
      if (!arg || session === arg) return ok(0);
      if (caller?.confined) return mayTake(caller, arg, true).then((may) => (may ? take() : err("perm")));
      return take();
      function take(): Result<number, FsErrno> { session = arg; setForeground(arg, caller); return ok(0); }
    }
    seek() { return err("spipe" as const); }
    setSize() { return err("inval" as const); }
    readDir() { return err("notdir" as const); }
    /** Opening "." gives another descriptor on the same terminal: how a module that was lent
        a terminal gets ones of its own to keep, or to hand to a program it starts. */
    openAt(path: string): Result<FsDescriptorImpl, FsErrno> { return path === "." || path === "" ? ok(new Tty()) : err("notdir"); }
    statAt() { return err("notdir" as const); }
    createDirAt() { return err("notdir" as const); }
    unlinkAt() { return err("notdir" as const); }
    removeDirAt() { return err("notdir" as const); }
    renameAt() { return err("notdir" as const); }
    setTimeAt() { return err("notdir" as const); }
    setModeAt() { return err("notdir" as const); }
    /** A reader that has gone away (its process exited) must not swallow the next line. */
    drop(): void {
      for (const r of readers.filter((r) => r.owner === this)) finish(r, ok(new Uint8Array(0)));
      count(-1);
    }
  }

  let hungUp = false;
  return {
    open: () => new Tty(),
    hangUp() {
      hungUp = true;
      port.onInput = null;
      port.onResize = null;
      for (const r of [...readers]) finish(r, ok(new Uint8Array(0)));
      for (const wake of watchers.splice(0)) wake();
      for (const wake of roomWaiters.splice(0)) wake();
      // The session's leader hears of it as well as the foreground group (Linux sends both).
      if (session && session !== state.foreground) void procs.killAsync(session, SIGHUP).catch(() => {});
      if (state.foreground) {
        void procs.killAsync(-state.foreground, SIGHUP).catch(() => {});
        void procs.killAsync(-state.foreground, SIGCONT).catch(() => {});
      }
    },
    state: () => ({ ...state, cc: state.cc.slice() }),
    resize,
    roomMade: () => { for (const wake of roomWaiters.splice(0)) wake(); },
    signalForeground: (sig) => signalGroup(sig),
    foregroundIsOf: async (caller) => { const t = await treeOf(caller); return !!t && !!state.foreground && wholly(t, state.foreground) === true; },
    session: () => session,
    save: () => ({ state: { ...state, cc: state.cc.slice() }, session, line: [...line], ready: ready.map((c) => c.slice()) }),
    restore(saved) {
      state = { ...saved.state, cc: saved.state.cc.slice(), rows: state.rows, cols: state.cols };
      session = saved.session;
      line = [...saved.line];
      ready.splice(0, ready.length, ...saved.ready.map((c) => c.slice()));
      serve();
    },
  };
}
