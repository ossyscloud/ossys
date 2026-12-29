// Pseudo-terminals: /dev/ptmx and /dev/pts, served by DevFS. Each is a terminal
// (tty.ts, the line discipline the console and Terminal windows use) whose screen is a program:
// what the slave side's programs write, after output processing, is read from the master; what
// is written to the master is typed at the slave. Opening /dev/ptmx makes one, numbered from 0
// (the lowest free number), locked until unlockpt; closing the master hangs the slave up.
import { err, FsReadiness, ok, type Caller, type FsDescriptorImpl, type FsErrno, type FsPollState, type FsStat, type FsTerminalState, type KernelProcess, type Result } from "@ossys/abi";
import type { Trees } from "./trees.ts";
import { createTerminal, deviceNumber, PKT, type Screen, type Terminal } from "./tty.ts";

/** The pseudo-terminal ioctls a master answers (Linux's numbers, <asm-generic/ioctls.h>). */
export const PTY = { TIOCGPTN: 0x80045430, TIOCSPTLCK: 0x40045431, TIOCGPTLCK: 0x80045439, TIOCSIG: 0x40045436, TIOCPKT: 0x5420, TIOCGPKT: 0x80045438 } as const;
/** What the slave side writes before it waits for the master to read. */
const CAPACITY = 1 << 16;
/** Inodes on DevFS's device: /dev/pts/N is PTS_INO + N. (/dev/ptmx and /dev/pts are named in devfs.ts.) */
export const PTS_INO = 0x1000n;
/** At most this many at once. */
export const MOST = 256;
/** /dev/ptmx's inode (its place in DevFS's list of names, plus 2). */
export const PTMX_INO = 10n;
function waitOn(list: (() => void)[], caller: Caller, timeoutMs: number): Promise<"woken" | "timeout" | "intr"> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (how: "woken" | "timeout" | "intr") => {
      forget();
      if (timer !== undefined) clearTimeout(timer);
      const i = list.indexOf(woken);
      if (i >= 0) list.splice(i, 1);
      resolve(how);
    };
    const woken = () => done("woken");
    const forget = caller.onInterrupt(() => done("intr"));
    if (timeoutMs >= 0) timer = setTimeout(() => done("timeout"), timeoutMs);
    list.push(woken);
  });
}

/** A master's own settings, which nothing reads (the slave's are the ones that count): raw, as Linux starts them. */
function masterSettings(): FsTerminalState {
  const cc = new Uint8Array(32);
  cc[6] = 1;
  return { iflag: 0, oflag: 0, cflag: 0o277, lflag: 0, cc, rows: 0, cols: 0, foreground: 0 };
}

/** A pseudo-terminal as a snapshot keeps it: its number, whether locked, what its master has not read. Its terminal is kept as any is. */
export interface PtySaved { n: number; locked: boolean; out: Uint8Array; packet?: boolean }
/** The pseudo-terminals of a system, for the Checkpoint module: DevFS's. `wanted`: the number the next open of /dev/ptmx gives, if it is one made by `make`. */
export interface PtyTable { wanted: number; get(n: number): Pty | undefined; make(saved: PtySaved | undefined): boolean; settle(n: number): void }
const tables = new WeakMap<object, PtyTable>();
export const offerPtys = (host: object, table: PtyTable): PtyTable => { tables.set(host, table); return table; };
export const ptysOf = (host: object): PtyTable | undefined => tables.get(host);
/** Each master descriptor's pseudo-terminal. */
const masters = new WeakMap<object, Pty>();
export const ptyOfMaster = (rep: object): Pty | undefined => masters.get(rep);

export class Pty {
  readonly n: number;
  locked = true;
  readonly #terminal: Terminal;
  /** What the slave side has written, for the master to read. */
  readonly #out: Uint8Array[] = [];
  #outSize = 0;
  readonly #readers: (() => void)[] = [];
  #masterOpen = true;
  #slaves = 0;
  #slaveOpened = false;
  #own = masterSettings();
  /** Packet mode (TIOCPKT), and the slave's changes of state its master has not yet read (PKT's bits; only ever set in packet mode). */
  #packet = false;
  #status = 0;
  readonly #gone: (pty: Pty) => void;
  readonly #screen: Screen;

  constructor(n: number, procs: KernelProcess, log: (message: string) => void, gone: (pty: Pty) => void, trees?: Trees) {
    this.n = n;
    this.#gone = gone;
    const screen: Screen = {
      rows: 0, cols: 0, onInput: null, onResize: null,
      write: (bytes) => {
        if (bytes.length === 0) return;
        this.#out.push(bytes.slice());
        this.#outSize += bytes.length;
        this.#wake();
      },
      full: () => this.#outSize >= CAPACITY,
    };
    this.#terminal = createTerminal(screen, procs, log, {
      ino: PTS_INO + BigInt(n), rdev: deviceNumber(136, n), hangUpFails: true, ...(trees ? { trees } : {}),
      onCount: (open) => {
        this.#slaves = open;
        if (open > 0) this.#slaveOpened = true;
        // The last slave closing: the master reads end of input (EIO) once it has read what there is.
        if (open === 0) this.#wake();
        if (open === 0 && !this.#masterOpen) this.#gone(this);
      },
      flow: (s) => {
        if (!this.#packet) return;
        // STOP and START undo each other, as DOSTOP and NOSTOP do.
        this.#status = (this.#status & ~(s & (PKT.STOP | PKT.START) ? PKT.STOP | PKT.START : s & (PKT.DOSTOP | PKT.NOSTOP) ? PKT.DOSTOP | PKT.NOSTOP : 0)) | s;
        this.#wake();
      },
    });
    this.#screen = screen;
  }

  /** What a snapshot keeps of it; and putting that back into one just made (unlocked until `settle`, so its ends can be opened). */
  save(): PtySaved {
    const out = new Uint8Array(this.#outSize);
    let at = 0;
    for (const c of this.#out) { out.set(c, at); at += c.length; }
    return { n: this.n, locked: this.locked, out, packet: this.#packet };
  }
  #saved: PtySaved | null = null;
  restore(saved: PtySaved): void {
    this.#saved = saved;
    this.locked = false;
    this.#packet = saved.packet === true;
    if (saved.out.length) { this.#out.push(saved.out.slice()); this.#outSize = saved.out.length; }
  }
  settle(): void { if (this.#saved) this.locked = this.#saved.locked; this.#saved = null; }

  #wake(): void { for (const w of this.#readers.splice(0)) w(); }
  /** No slave is open any more, though one was. */
  #slaveGone(): boolean { return this.#slaveOpened && this.#slaves === 0; }

  /** The slave side's terminal (for the table of terminals, tty.ts). */
  get terminal(): Terminal { return this.#terminal; }

  /** A descriptor on the slave side (/dev/pts/N): a terminal. */
  slave(): Result<FsDescriptorImpl, FsErrno> {
    if (this.locked || !this.#masterOpen) return err("io");
    return ok(this.#terminal.open());
  }

  /** The master side (what opening /dev/ptmx gives). */
  master(): FsDescriptorImpl {
    const R = FsReadiness;
    const state = (): FsPollState => ({ ready: R.writable | (this.#outSize > 0 || this.#status || this.#slaveGone() ? R.readable : 0) | (this.#slaveGone() ? R.hangUp : 0), bytes: this.#outSize });
    /** Up to `len` bytes of output, after `skip` bytes left 0 (packet mode's TIOCPKT_DATA). */
    const take = (len: number, skip = 0): Uint8Array => {
      const out = new Uint8Array(skip + Math.min(len, this.#outSize));
      let at = skip;
      while (at < out.length) {
        const chunk = this.#out[0]!;
        const n = Math.min(chunk.length, out.length - at);
        out.set(chunk.subarray(0, n), at);
        at += n;
        if (n === chunk.length) this.#out.shift(); else this.#out[0] = chunk.subarray(n);
      }
      this.#outSize -= out.length - skip;
      this.#terminal.roomMade();
      return out;
    };
    const notDir = () => err("notdir" as const);
    const poll = async (want: number, timeoutMs: number, caller: Caller): Promise<Result<FsPollState, FsErrno>> => {
      const deadline = timeoutMs < 0 ? Infinity : performance.now() + timeoutMs;
      for (;;) {
        const s = state();
        if (s.ready & (want | R.hangUp) || timeoutMs === 0) return ok(s);
        const left = deadline - performance.now();
        if (left <= 0) return ok(s);
        if ((await waitOn(this.#readers, caller, deadline === Infinity ? -1 : left)) === "intr") return err("intr");
      }
    };
    const master: FsDescriptorImpl = {
      read: async (len: number, caller: Caller): Promise<Result<Uint8Array, FsErrno>> => {
        if (len === 0) return ok(new Uint8Array(0));
        while (this.#outSize === 0 && this.#status === 0) {
          // As Linux: once every slave has closed, and all they wrote has been read, EIO.
          if (this.#slaveGone()) return err("io");
          if ((await waitOn(this.#readers, caller, -1)) === "intr") return err("intr");
        }
        if (!this.#packet) return ok(take(len));
        // Packet mode: a byte of the slave's changes of state alone, or TIOCPKT_DATA (0) before what it wrote.
        const status = this.#status;
        this.#status = 0;
        return ok(status ? Uint8Array.of(status) : take(len - 1, 1));
      },
      write: (data: Uint8Array): Result<number, FsErrno> => {
        // Typed at the slave, through its line discipline (echo, signals, line editing).
        this.#screen.onInput?.(data);
        return ok(data.length);
      },
      poll,
      waitReadable: async (timeoutMs: number, caller: Caller): Promise<Result<boolean, FsErrno>> => {
        const r = await poll(R.readable, timeoutMs, caller);
        return r.ok ? ok((r.value.ready & R.readable) !== 0) : r;
      },
      /** The master's own settings, with the slave's size and foreground group (TIOCGWINSZ, TIOCGPGRP on a master). */
      getTerminal: (): Result<FsTerminalState, FsErrno> => {
        const slave = this.#terminal.state();
        return ok({ ...this.#own, cc: this.#own.cc.slice(), rows: slave.rows, cols: slave.cols, foreground: slave.foreground });
      },
      /** Sets the master's own settings (which change nothing) and the window size (TIOCSWINSZ: SIGWINCH for the slave's foreground). */
      setTerminal: (next: FsTerminalState): Result<void, FsErrno> => {
        this.#own = { ...next, cc: next.cc.slice() };
        this.#terminal.resize(next.rows, next.cols);
        return ok(undefined);
      },
      control: (request: number, arg: number, caller?: Caller): Result<number, FsErrno> | Promise<Result<number, FsErrno>> => {
        switch (request) {
          case PTY.TIOCGPTN: return ok(this.n);
          case PTY.TIOCSPTLCK: this.locked = arg !== 0; return ok(0);
          case PTY.TIOCGPTLCK: return ok(this.locked ? 1 : 0);
          case PTY.TIOCPKT: this.#packet = arg !== 0; this.#status = 0; return ok(0);
          case PTY.TIOCGPKT: return ok(this.#packet ? 1 : 0);
          case PTY.TIOCSIG:
            if (arg < 1 || arg > 31) return err("inval");
            // (A confined program's: only to a group wholly its own tree's.)
            if (caller?.confined) return this.#terminal.foregroundIsOf(caller).then((is) => { if (!is) return err("perm"); this.#terminal.signalForeground(arg); return ok(0); });
            this.#terminal.signalForeground(arg);
            return ok(0);
        }
        return err("notty");
      },
      stat: (): Result<FsStat, FsErrno> => ok({ kind: "character-device", size: 0n, mtimeNs: 0n, mode: 0o666, ino: PTMX_INO, dev: 3n, nlink: 1 }),
      deviceNumber: (): Result<bigint, FsErrno> => ok(deviceNumber(5, 2)),
      statFs: () => err("notsup" as const),
      seek: () => err("spipe" as const), setSize: () => err("inval" as const),
      readDir: notDir, openAt: notDir, statAt: notDir, createDirAt: notDir, unlinkAt: notDir, removeDirAt: notDir, renameAt: notDir, setTimeAt: notDir, setModeAt: notDir,
      /** The master closing hangs the slave up: its readers get end of file, its session and foreground group SIGHUP. */
      drop: () => {
        this.#masterOpen = false;
        this.#terminal.hangUp();
        this.#wake();
        if (this.#slaves === 0) this.#gone(this);
      },
    };
    masters.set(master, this);
    return master;
  }
}
