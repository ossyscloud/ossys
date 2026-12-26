// node:tty, and the streams of descriptors 0, 1 and 2 (process.stdin, stdout, stderr). Writes are synchronous, as Node's
// are to terminals, files and (on Linux) pipes. Reading waits in the event loop: a terminal or pipe is watched for
// input, a file read straight through. A terminal's size is asked of it, and again at SIGWINCH.
import { FsReadiness, type FsDescriptor, type FsTerminalState } from "../../../abi/src/process.ts";
import { sysError } from "../errors.ts";
import { loop, type Watch } from "../loop.ts";
import { sys } from "../sys.ts";
import { Buffer } from "./buffer.ts";
import { Readable, Writable } from "./stream.ts";

const CHUNK = 64 * 1024;
type Cb = (err?: Error | null) => void;

/** The descriptor behind a number, for the three standard ones (the rest are fs's). */
function descOf(fd: number): FsDescriptor | undefined { return sys().stdio[fd]; }
export function isatty(fd: number): boolean {
  const d = typeof fd === "number" ? descOf(fd) : undefined;
  if (!d) return false;
  try { return d.getTerminal().ok; } catch { return false; }
}

/** Writes all of `bytes` to `desc`, waiting for room as a blocking write does. */
export function writeAllSync(desc: FsDescriptor, bytes: Uint8Array, syscall = "write"): void {
  const s = sys();
  for (let at = 0; at < bytes.length;) {
    const r = s.again(() => desc.write(bytes.subarray(at, at + CHUNK)));
    if (!r.ok) throw sysError(r.error, syscall);
    if (r.value === 0) throw sysError("io", syscall);
    at += r.value;
  }
}

/** A stream writing to a descriptor (a file, a pipe), synchronously. */
export class FdWriteStream extends Writable {
  readonly fd: number;
  readonly desc: FsDescriptor | undefined;
  _type = "fs";
  constructor(fd: number, desc?: FsDescriptor) {
    super({ decodeStrings: false, emitClose: false, autoDestroy: false });
    this.fd = fd;
    this.desc = desc ?? descOf(fd);
  }
  _write(chunk: unknown, enc: string, cb: Cb): void {
    try {
      const bytes = typeof chunk === "string" ? Buffer.from(chunk, enc) : (chunk as Uint8Array);
      if (this.desc) writeAllSync(this.desc, bytes);
      cb();
    } catch (e) { cb(e as Error); }
  }
  _destroy(err: Error | null, cb: Cb): void { cb(err); }
  /** (The standard streams are never closed by end(), as in Node.) */
  _final(cb: Cb): void { cb(); }
}

const COLOURS: Record<string, number> = { "xterm-256color": 8, "screen-256color": 8, "tmux-256color": 8 };
/** A terminal being written to (process.stdout or stderr when it is one). */
export class WriteStream extends FdWriteStream {
  isTTY = true;
  columns = 80;
  rows = 24;
  #sized = false;
  constructor(fd: number) {
    super(fd);
    this._type = "tty";
    this._refreshSize();
    this.#sized = true;
  }
  _refreshSize(): void {
    const r = this.desc?.getTerminal();
    if (!r?.ok) return;
    const [cols, rows] = [r.value.cols || 80, r.value.rows || 24];
    if (cols !== this.columns || rows !== this.rows) {
      this.columns = cols;
      this.rows = rows;
      if (this.#sized) this.emit("resize");
    }
  }
  getWindowSize(): [number, number] { return [this.columns, this.rows]; }
  getColorDepth(env: Record<string, string | undefined> = (globalThis as unknown as { process: { env: Record<string, string> } }).process.env): number {
    if (env.FORCE_COLOR !== undefined) {
      const f = env.FORCE_COLOR;
      return f === "" || f === "1" || f === "true" ? 4 : f === "2" ? 8 : f === "3" ? 24 : 1;
    }
    if ("NODE_DISABLE_COLORS" in env || "NO_COLOR" in env || env.TERM === "dumb") return 1;
    if (env.COLORTERM === "truecolor" || env.COLORTERM === "24bit") return 24;
    const term = env.TERM ?? "";
    if (COLOURS[term]) return COLOURS[term]!;
    if (/-256(colou?r)?$/i.test(term)) return 8;
    if (/^(xterm|screen|vt100|vt220|rxvt|linux|cygwin|ansi|color|console|konsole|tmux)/i.test(term)) return 4;
    return env.COLORTERM ? 4 : 1;
  }
  hasColors(count?: number | Record<string, string>, env?: Record<string, string | undefined>): boolean {
    if (typeof count === "object") { env = count; count = 16; }
    return (count ?? 16) <= 2 ** this.getColorDepth(env);
  }
  clearLine(dir: number, cb?: Cb): boolean { return this.write(dir < 0 ? "\u001b[1K" : dir > 0 ? "\u001b[0K" : "\u001b[2K", cb); }
  clearScreenDown(cb?: Cb): boolean { return this.write("\u001b[0J", cb); }
  cursorTo(x: number, y?: number | Cb, cb?: Cb): boolean {
    if (typeof y === "function") { cb = y; y = undefined; }
    return this.write(typeof y === "number" ? `\u001b[${y + 1};${x + 1}H` : `\u001b[${x + 1}G`, cb);
  }
  moveCursor(dx: number, dy: number, cb?: Cb): boolean {
    let s = "";
    if (dx < 0) s += `\u001b[${-dx}D`; else if (dx > 0) s += `\u001b[${dx}C`;
    if (dy < 0) s += `\u001b[${-dy}A`; else if (dy > 0) s += `\u001b[${dy}B`;
    return this.write(s, cb);
  }
}

/** A stream reading a descriptor: a file straight through, a terminal or pipe when the loop says it has input. */
export class FdReadStream extends Readable {
  readonly fd: number;
  readonly desc: FsDescriptor | undefined;
  #watch: Watch | null = null;
  /** Whether a wait for input keeps the process alive: kept apart from the watch, which is made at the first read. */
  #refed = true;
  #file: boolean;
  constructor(fd: number, desc?: FsDescriptor) {
    super({ highWaterMark: CHUNK });
    this.fd = fd;
    this.desc = desc ?? descOf(fd);
    const st = this.desc?.stat();
    this.#file = !!st?.ok && (st.value.kind === "regular" || st.value.kind === "directory");
  }
  _read(): void {
    const d = this.desc;
    if (!d) { this.push(null); return; }
    if (this.#file) { this.#readNow(); return; }
    if (!this.#watch) {
      this.#watch = { desc: d, want: FsReadiness.readable, refed: this.#refed, ready: () => { this.#stop(); this.#readNow(); } };
    }
    loop.watch(this.#watch);
  }
  #stop(): boolean {
    if (!this.#watch) return false;
    const was = this.#watch;
    loop.unwatch(was);
    return true;
  }
  #readNow(): void {
    const r = sys().again(() => this.desc!.read(CHUNK));
    if (!r.ok) { this.destroy(sysError(r.error, "read")); return; }
    if (r.value.length === 0) { this.push(null); return; }
    this.push(Buffer.from(r.value.buffer, r.value.byteOffset, r.value.byteLength));
  }
  _destroy(err: Error | null, cb: Cb): void { this.#stop(); cb(err); }
  /** As Node stops reading a paused stream's handle: no longer watched, so no longer keeping the process alive. */
  pause(): this {
    if (this.#stop()) this._readableState.reading = false;
    return super.pause();
  }
  /** Node's handles: stdin keeps the process alive only while read from, and not at all once unref'ed (before its first read too). */
  ref(): this { this.#refed = true; if (this.#watch) loop.setRef(this.#watch, true); return this; }
  unref(): this { this.#refed = false; if (this.#watch) loop.setRef(this.#watch, false); return this; }
  hasRef(): boolean { return this.#refed; }
}

const ICANON = 0o2, ECHO = 0o10, ISIG = 0o1, IEXTEN = 0o100000;
const BRKINT = 0o2, ICRNL = 0o400, INPCK = 0o20, ISTRIP = 0o40, IXON = 0o2000;
const VTIME = 5, VMIN = 6;
/** Terminals put in raw mode, and how they were, to put back at exit. */
export const rawModes = new Map<FsDescriptor, FsTerminalState>();

/** A terminal being read (process.stdin when it is one). */
export class ReadStream extends FdReadStream {
  isTTY = true;
  isRaw = false;
  constructor(fd: number) { super(fd); }
  setRawMode(flag: boolean): this {
    const d = this.desc;
    if (!d) return this;
    const now = d.getTerminal();
    if (!now.ok) throw sysError(now.error, "setRawMode");
    if (flag && !this.isRaw) {
      if (!rawModes.has(d)) rawModes.set(d, now.value);
      const t = now.value;
      const cc = Uint8Array.from(t.cc);
      cc[VMIN] = 1; cc[VTIME] = 0;
      const r = d.setTerminal({ ...t, iflag: t.iflag & ~(BRKINT | ICRNL | INPCK | ISTRIP | IXON), lflag: t.lflag & ~(ECHO | ICANON | IEXTEN | ISIG), cc });
      if (!r.ok) throw sysError(r.error, "setRawMode");
    } else if (!flag && this.isRaw) {
      const was = rawModes.get(d);
      if (was) { d.setTerminal({ ...was, rows: now.value.rows, cols: now.value.cols }); rawModes.delete(d); }
    }
    this.isRaw = flag;
    return this;
  }
}

/** Puts back every terminal left in raw mode (at exit). */
export function restoreTerminals(): void {
  for (const [d, was] of rawModes) {
    try { const now = d.getTerminal(); d.setTerminal(now.ok ? { ...was, rows: now.value.rows, cols: now.value.cols } : was); } catch { /* gone */ }
  }
  rawModes.clear();
}

export function makeTty(): Record<string, unknown> {
  return { isatty, ReadStream, WriteStream };
}
