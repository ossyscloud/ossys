// Pipes: a bounded byte queue with a read end and a write end. Each end is a kernel object,
// so "all writers have gone" is simply the write end's last handle closing. A socket pair is
// two of them crossed: each end reads one and writes the other, and can carry handles
// (SCM_RIGHTS) with what it writes.
import { err, FsReadiness, ok, type Caller, type FsDescriptor, type FsDescriptorImpl, type FsErrno, type FsMessage, type FsPollState, type FsStat, type Result } from "@ossys/abi";

const CAPACITY = 1 << 16;

/**
 * How a socket pair holds the objects behind handles sent through it (the kernel's part): a
 * hold on each while it is on its way, let go if it is never delivered, and handed over to the
 * reader's table when it is.
 */
export interface Carrier {
  /** Takes a hold on the objects behind handles lent to the call being made. */
  hold(handles: readonly FsDescriptor[]): unknown[];
  /** Lets go of objects that will not be delivered. */
  release(held: readonly unknown[]): void;
  /** What a result carries to move held objects into the receiver's table. */
  give(held: readonly unknown[]): FsDescriptor[];
}
/** Handles travelling with the first byte of a chunk, and the sender's notes on them. */
interface Mark { held: unknown[]; notes: Uint8Array }

class Pipe {
  /** Datagrams: each write is one chunk, and a read takes one chunk. */
  readonly datagram: boolean;
  constructor(datagram = false) { this.datagram = datagram; }
  readonly chunks: Uint8Array[] = [];
  size = 0;
  capacity = CAPACITY;
  readerOpen = true;
  writerOpen = true;
  readonly waitingReaders: (() => void)[] = [];
  readonly waitingWriters: (() => void)[] = [];
  /** Chunks that carry handles (made only once a socket pair sends some). */
  marks?: Map<Uint8Array, Mark>;
  carrier?: Carrier;
  wake(list: (() => void)[]): void { for (const w of list.splice(0)) w(); }
  /** Throws away what is waiting to be read, letting go of any handles in it. */
  discard(): void {
    if (this.marks) {
      for (const m of this.marks.values()) this.carrier?.release(m.held);
      this.marks.clear();
    }
    this.chunks.length = 0;
    this.size = 0;
  }
}

/** Waits to be woken through `list`. True if a signal for the caller ended the wait instead. */
function waitOn(list: (() => void)[], caller: Caller): Promise<boolean> {
  return new Promise((resolve) => {
    const woken = () => { forget(); resolve(false); };
    const forget = caller.onInterrupt(() => {
      const i = list.indexOf(woken);
      if (i >= 0) list.splice(i, 1);
      resolve(true);
    });
    list.push(woken);
  });
}

const FIFO: FsStat = { kind: "fifo", size: 0n, mtimeNs: 0n, mode: 0o600, ino: 0n, dev: 0n, nlink: 1 };
const notHere = {
  statFs: () => err("notsup" as const), seek: () => err("spipe" as const), setSize: () => err("inval" as const), readDir: () => err("notdir" as const),
  openAt: () => err("notdir" as const), statAt: () => err("notdir" as const), createDirAt: () => err("notdir" as const),
  unlinkAt: () => err("notdir" as const), removeDirAt: () => err("notdir" as const), renameAt: () => err("notdir" as const),
  setTimeAt: () => err("notdir" as const), setModeAt: () => err("notdir" as const),
  getTerminal: () => err("notty" as const), setTerminal: () => err("notty" as const),
};

/** Waits to be woken through `list`, for at most `timeoutMs` (negative: for ever). "intr" if a signal came first. */
export function waitFor(list: (() => void)[], caller: Caller, timeoutMs: number): Promise<"woken" | "timeout" | "intr"> {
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

/**
 * Waits until `now()` has one of `want` (or hang-up or failure) for at most `timeoutMs`, woken
 * through `lists`, and reports the state then. The wait on several things (core.first) is
 * made of calls to this.
 */
async function poll(now: () => FsPollState, want: number, timeoutMs: number, lists: (() => void)[][], caller: Caller): Promise<Result<FsPollState, FsErrno>> {
  const deadline = timeoutMs < 0 ? Infinity : performance.now() + timeoutMs;
  for (;;) {
    const state = now();
    if (state.ready & (want | FsReadiness.hangUp | FsReadiness.failed) || timeoutMs === 0) return ok(state);
    const left = deadline - performance.now();
    if (left <= 0) return ok(state);
    // (Woken through any of the lists; each wait takes itself off all of them.)
    const how = await new Promise<"woken" | "timeout" | "intr">((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (how: "woken" | "timeout" | "intr") => {
        forget();
        if (timer !== undefined) clearTimeout(timer);
        for (const list of lists) { const i = list.indexOf(woken); if (i >= 0) list.splice(i, 1); }
        resolve(how);
      };
      const woken = () => done("woken");
      const forget = caller.onInterrupt(() => done("intr"));
      if (deadline !== Infinity) timer = setTimeout(() => done("timeout"), left);
      for (const list of lists) list.push(woken);
    });
    if (how === "intr") return err("intr");
  }
}

/**
 * Takes up to `len` bytes, and the handles that came with them, from a pipe some of whose chunks
 * carry handles. A read that has bytes already stops before a chunk with handles, and one that
 * takes such a chunk stops after it, so that handles arrive with the bytes they were sent with.
 */
function takeMarked(p: Pipe, len: number): { data: Uint8Array; mark: Mark | undefined } {
  const parts: Uint8Array[] = [];
  let got = 0, mark: Mark | undefined;
  while (p.chunks.length > 0 && (got < len || p.datagram)) {
    const chunk = p.chunks[0]!;
    const m = p.marks!.get(chunk);
    if (m) {
      if (got > 0) break;
      mark = m;
      p.marks!.delete(chunk);
    }
    const n = Math.min(chunk.length, len - got);
    parts.push(chunk.subarray(0, n));
    got += n;
    p.size -= p.datagram ? chunk.length : n;
    if (n === chunk.length || p.datagram) p.chunks.shift();
    else p.chunks[0] = chunk.subarray(n);
    if (mark || p.datagram) break;
  }
  p.wake(p.waitingWriters);
  const data = new Uint8Array(got);
  let at = 0;
  for (const part of parts) { data.set(part, at); at += part.length; }
  return { data, mark };
}

/** Takes up to `len` bytes from a pipe that has some (a datagram pipe: at most one message, the rest of it lost). */
function take(p: Pipe, len: number): Uint8Array {
  if (p.marks?.size) {
    // A plain read throws away handles that were sent (SCM_RIGHTS needs recvmsg).
    const t = takeMarked(p, len);
    if (t.mark) p.carrier?.release(t.mark.held);
    return t.data;
  }
  if (p.datagram) {
    const chunk = p.chunks.shift()!;
    p.size -= chunk.length;
    p.wake(p.waitingWriters);
    return chunk.subarray(0, Math.min(len, chunk.length));
  }
  const out = new Uint8Array(Math.min(len, p.size));
  let at = 0;
  while (at < out.length) {
    const chunk = p.chunks[0]!;
    const n = Math.min(chunk.length, out.length - at);
    out.set(chunk.subarray(0, n), at);
    at += n;
    if (n === chunk.length) p.chunks.shift();
    else p.chunks[0] = chunk.subarray(n);
  }
  p.size -= out.length;
  p.wake(p.waitingWriters);
  return out;
}

/** A copy of what a read of up to `len` bytes would take from `p`, which keeps it (MSG_PEEK): one datagram, or bytes up to the next that carry handles. */
function look(p: Pipe, len: number): Uint8Array {
  if (p.datagram) return p.chunks[0]!.slice(0, len);
  const out = new Uint8Array(Math.min(len, p.size));
  let at = 0;
  for (const chunk of p.chunks) {
    if (at >= out.length || (at > 0 && p.marks?.has(chunk))) break;
    const n = Math.min(chunk.length, out.length - at);
    out.set(chunk.subarray(0, n), at);
    at += n;
  }
  return out.subarray(0, at);
}

/** Reads from `p`, waiting for data or for the last writer to go (end of file). `shut`: reading has been ended here (end of file at once). */
async function readFrom(p: Pipe, len: number, caller: Caller, shut?: () => boolean): Promise<Result<Uint8Array, FsErrno>> {
  if (len === 0) return ok(new Uint8Array(0));
  // (A datagram pipe may hold an empty message, which counts as data.)
  while (p.chunks.length === 0 && p.writerOpen && !shut?.()) if (await waitOn(p.waitingReaders, caller)) return err("intr");
  if (p.chunks.length === 0 || shut?.()) return ok(new Uint8Array(0));
  return ok(take(p, len));
}

/** Writes to `p`, waiting for room. A datagram goes in whole or not at all. */
async function writeTo(p: Pipe, data: Uint8Array, caller: Caller, shut?: () => boolean): Promise<Result<number, FsErrno>> {
  if (p.datagram) {
    if (data.length > CAPACITY) return err("inval");
    for (;;) {
      if (!p.readerOpen || shut?.()) return err("pipe");
      if (CAPACITY - p.size >= data.length) break;
      if (await waitOn(p.waitingWriters, caller)) return err("intr");
    }
    p.chunks.push(data.slice());
    p.size += data.length;
    p.wake(p.waitingReaders);
    return ok(data.length);
  }
  let done = 0;
  while (done < data.length) {
    if (!p.readerOpen || shut?.()) return done > 0 ? ok(done) : err("pipe");
    const room = p.capacity - p.size;
    if (room === 0) {
      if (await waitOn(p.waitingWriters, caller)) return done > 0 ? ok(done) : err("intr");
      continue;
    }
    const piece = data.slice(done, done + room);
    p.chunks.push(piece);
    p.size += piece.length;
    done += piece.length;
    p.wake(p.waitingReaders);
  }
  return ok(done);
}

/**
 * As writeTo, with handles that go with the first byte written (SCM_RIGHTS). If nothing is
 * written (the reader has gone, a signal), the pair lets them go.
 */
async function writeMarked(p: Pipe, data: Uint8Array, caller: Caller, shut: () => boolean, mark: Mark): Promise<Result<number, FsErrno>> {
  // Wait for room for the first piece (all of a datagram), then put it in with its mark.
  const need = p.datagram ? data.length : Math.min(1, data.length);
  if (p.datagram && data.length > CAPACITY) { p.carrier?.release(mark.held); return err("inval"); }
  for (;;) {
    if (!p.readerOpen || shut()) { p.carrier?.release(mark.held); return err("pipe"); }
    if (CAPACITY - p.size >= need) break;
    if (await waitOn(p.waitingWriters, caller)) { p.carrier?.release(mark.held); return err("intr"); }
  }
  const first = data.slice(0, p.datagram ? data.length : CAPACITY - p.size);
  p.chunks.push(first);
  p.size += first.length;
  (p.marks ??= new Map()).set(first, mark);
  p.wake(p.waitingReaders);
  if (first.length === data.length) return ok(data.length);
  const rest = await writeTo(p, data.subarray(first.length), caller, shut);
  return ok(first.length + (rest.ok ? rest.value : 0));
}

/** F_SETPIPE_SZ: what a pipe holds before a write waits, 4 KiB to 1 MiB, never less than is waiting in it; a writer waiting may go on. */
function resize(p: Pipe, n: number): Result<number, FsErrno> {
  if (n < 4096 || n > 1 << 20) return err("inval");
  if (n < p.size) return err("busy");
  p.capacity = n;
  p.wake(p.waitingWriters);
  return ok(n);
}
const sizing = (p: Pipe) => ({ pipeCapacity: () => ok(p.capacity), setPipeCapacity: (n: number) => resize(p, n) });

/** The pipe behind each end createPipe made, for a snapshot. */
const ends = new WeakMap<object, { pipe: Pipe; reads: boolean }>();

/**
 * What a pipe end shows a snapshot: the pipe (the same object for both ends), which end it is, which
 * ends are still open, and a copy of the bytes waiting to be read. Null for anything but an end of a plain pipe.
 */
export function pipeContents(end: object): { pipe: object; reads: boolean; readerOpen: boolean; writerOpen: boolean; bytes: Uint8Array; capacity: number } | null {
  const e = ends.get(end);
  if (!e) return null;
  const { pipe, reads } = e;
  const bytes = new Uint8Array(pipe.size);
  let at = 0;
  for (const chunk of pipe.chunks) { bytes.set(chunk, at); at += chunk.length; }
  return { pipe, reads, readerOpen: pipe.readerOpen, writerOpen: pipe.writerOpen, bytes, capacity: pipe.capacity };
}

/** Creates a pipe and returns its (read end, write end). */
export function createPipe(): [FsDescriptorImpl, FsDescriptorImpl] {
  const p = new Pipe();
  const R = FsReadiness;
  // (As on Linux: a pipe whose writers have gone is POLLHUP, and POLLIN only while data is left.)
  const readerState = (): FsPollState => ({ ready: (p.size > 0 ? R.readable : 0) | (p.writerOpen ? 0 : R.hangUp), bytes: p.size });
  const writerState = (): FsPollState => ({ ready: !p.readerOpen ? R.failed : p.size < p.capacity ? R.writable : 0, bytes: 0 });
  const reader: FsDescriptorImpl = {
    ...notHere, ...sizing(p),
    read: (len, caller) => readFrom(p, len, caller),
    write: () => err("badf"),
    async waitReadable(timeoutMs, caller): Promise<Result<boolean, FsErrno>> {
      if (p.size > 0 || !p.writerOpen) return ok(true);
      if (timeoutMs === 0) return ok(false);
      const how = await waitFor(p.waitingReaders, caller, timeoutMs);
      return how === "intr" ? err("intr") : ok(how === "woken");
    },
    poll: (want, timeoutMs, caller) => poll(readerState, want & R.readable, timeoutMs, [p.waitingReaders], caller),
    stat: () => ok(FIFO),
    drop() {
      p.readerOpen = false;
      p.wake(p.waitingWriters);
    },
  };
  const writer: FsDescriptorImpl = {
    ...notHere, ...sizing(p),
    read: () => err("badf"),
    waitReadable: () => ok(false),
    async waitWritable(timeoutMs, caller): Promise<Result<number, FsErrno>> {
      for (;;) {
        if (!p.readerOpen) return err("pipe");
        if (p.size < p.capacity) return ok(p.capacity - p.size);
        if (timeoutMs === 0) return ok(0);
        const how = await waitFor(p.waitingWriters, caller, timeoutMs);
        if (how === "intr") return err("intr");
        if (how === "timeout") return ok(0);
      }
    },
    poll: (want, timeoutMs, caller) => poll(writerState, want & R.writable, timeoutMs, [p.waitingWriters], caller),
    write: (data, caller) => writeTo(p, data, caller),
    stat: () => ok(FIFO),
    drop() {
      p.writerOpen = false;
      p.wake(p.waitingReaders);
    },
  };
  ends.set(reader, { pipe: p, reads: true });
  ends.set(writer, { pipe: p, reads: false });
  return [reader, writer];
}

/** A named pipe's one pipe, shared by every open of it: each open is an end of its own. */
export interface Fifo {
  /** How many ends read from it and write to it now. */
  readonly readers: number;
  readonly writers: number;
  /** A further end, reading, writing or both (O_RDWR). Nothing here waits: FileSwitch keeps the rules for opening. */
  open(read: boolean, write: boolean): FsDescriptorImpl;
}

/** The pipe behind a named pipe: `stat` is what its ends say they are, `closed` is called when its last end has gone (what was left in it is thrown away, and its capacity goes back to 64 KiB). */
export function createFifo(stat: FsStat, closed: () => void): Fifo {
  const p = new Pipe();
  p.readerOpen = p.writerOpen = false;
  let readers = 0, writers = 0, writerOpens = 0;
  const R = FsReadiness;
  const count = (read: boolean, write: boolean, by: number) => {
    readers += read ? by : 0;
    writers += write ? by : 0;
    p.readerOpen = readers > 0;
    p.writerOpen = writers > 0;
    p.wake(p.waitingReaders);
    p.wake(p.waitingWriters);
  };
  return {
    get readers() { return readers; },
    get writers() { return writers; },
    open(read, write) {
      if (write) writerOpens++;
      count(read, write, 1);
      // (As Linux: a reader sees hang-up only once a writer that came after it has gone.)
      const since = writerOpens;
      const state = (): FsPollState => ({
        ready: (read ? (p.size > 0 ? R.readable : 0) | (!p.writerOpen && writerOpens !== since ? R.hangUp : 0) : 0)
          | (write ? (!p.readerOpen ? R.failed : p.size < p.capacity ? R.writable : 0) : 0),
        bytes: read ? p.size : 0,
      });
      return {
        ...notHere, ...sizing(p),
        read: read ? (len, caller) => readFrom(p, len, caller) : () => err("badf"),
        write: write ? (data, caller) => writeTo(p, data, caller) : () => err("badf"),
        waitReadable: async (timeoutMs, caller) => {
          if (!read) return ok(false);
          // (A read with no writer is end of file, not a wait.)
          if (p.size > 0 || !p.writerOpen) return ok(true);
          const r = await poll(state, R.readable, timeoutMs, [p.waitingReaders], caller);
          return r.ok ? ok((r.value.ready & (R.readable | R.hangUp)) !== 0) : r;
        },
        waitWritable: async (timeoutMs, caller) => {
          const r = await poll(state, R.writable, timeoutMs, [p.waitingWriters], caller);
          if (!r.ok) return r;
          if (!p.readerOpen) return err("pipe");
          return ok(r.value.ready & R.writable ? p.capacity - p.size : 0);
        },
        poll: (want, timeoutMs, caller) => poll(state, want, timeoutMs, [p.waitingReaders, p.waitingWriters], caller),
        stat: () => ok(stat),
        drop() {
          count(read, write, -1);
          if (readers === 0 && writers === 0) { p.discard(); p.capacity = CAPACITY; closed(); }
        },
      };
    },
  };
}

/** A descriptor that turns readable once `ended()` (pidfd_open: a process has ended), woken through `waiters`. Reads are `inval`, as Linux's. */
export function createWatch(ended: () => boolean, waiters: (() => void)[]): FsDescriptorImpl {
  const state = (): FsPollState => ({ ready: ended() ? FsReadiness.readable : 0, bytes: 0 });
  return {
    ...notHere,
    read: () => err("inval"),
    write: () => err("inval"),
    waitReadable: async (timeoutMs, caller) => {
      const r = await poll(state, FsReadiness.readable, timeoutMs, [waiters], caller);
      return r.ok ? ok(r.value.ready !== 0) : r;
    },
    poll: (want, timeoutMs, caller) => poll(state, want & FsReadiness.readable, timeoutMs, [waiters], caller),
    stat: () => ok({ ...FIFO, kind: "unknown" }),
  };
}

const SOCKET: FsStat = { ...FIFO, mode: 0o777 };

/**
 * Creates two connected sockets (socketpair). Each end reads from one pipe and writes to the
 * other; shutting an end down closes its side of those pipes for everyone who holds it.
 */
export function createSocketPair(datagram: boolean, carrier?: Carrier): [FsDescriptorImpl, FsDescriptorImpl] {
  const ab = new Pipe(datagram), ba = new Pipe(datagram);
  ab.carrier = ba.carrier = carrier;
  const R = FsReadiness;
  const end = (rx: Pipe, tx: Pipe): FsDescriptorImpl => {
    let readShut = false, writeShut = false;
    const state = (): FsPollState => {
      const eof = !rx.writerOpen || readShut;
      const gone = !tx.readerOpen || writeShut;
      return {
        ready: (rx.chunks.length > 0 || eof ? R.readable : 0) | (gone || tx.size < CAPACITY ? R.writable : 0) | (eof && gone ? R.hangUp : 0),
        bytes: readShut ? 0 : datagram ? (rx.chunks[0]?.length ?? 0) : rx.size,
      };
    };
    return {
      ...notHere,
      read: (len, caller) => readFrom(rx, len, caller, () => readShut),
      write: (data, caller) => writeTo(tx, data, caller, () => writeShut),
      async sendWith(data, handles, notes, caller): Promise<Result<number, FsErrno>> {
        if (!carrier) return err("notsup");
        // (Handles go with a byte of a stream: a stream cannot send them with nothing.)
        if (!datagram && data.length === 0) return ok(0);
        if (handles.length === 0) return writeTo(tx, data, caller, () => writeShut);
        return writeMarked(tx, data, caller, () => writeShut, { held: carrier.hold(handles), notes: notes.slice() });
      },
      async receiveWith(len, caller): Promise<Result<FsMessage, FsErrno>> {
        const none = (data: Uint8Array): FsMessage => ({ data, handles: [], notes: new Uint8Array(0) });
        if (len === 0 && !datagram) return ok(none(new Uint8Array(0)));
        while (rx.chunks.length === 0 && rx.writerOpen && !readShut) if (await waitOn(rx.waitingReaders, caller)) return err("intr");
        if (rx.chunks.length === 0 || readShut) return ok(none(new Uint8Array(0)));
        if (!rx.marks?.size) return ok(none(take(rx, len)));
        const t = takeMarked(rx, len);
        return ok(t.mark && carrier ? { data: t.data, handles: carrier.give(t.mark.held), notes: t.mark.notes } : none(t.data));
      },
      async peek(len, wait, caller): Promise<Result<FsMessage, FsErrno>> {
        while (rx.chunks.length === 0 && rx.writerOpen && !readShut) {
          if (!wait) return err("again");
          if (await waitOn(rx.waitingReaders, caller)) return err("intr");
        }
        return ok({ data: rx.chunks.length === 0 || readShut ? new Uint8Array(0) : look(rx, len), handles: [], notes: new Uint8Array(0) });
      },
      waitReadable: async (timeoutMs, caller) => {
        const r = await poll(state, R.readable, timeoutMs, [rx.waitingReaders], caller);
        return r.ok ? ok((r.value.ready & R.readable) !== 0) : r;
      },
      waitWritable: async (timeoutMs, caller) => {
        const r = await poll(state, R.writable, timeoutMs, [tx.waitingWriters], caller);
        if (!r.ok) return r;
        if (!tx.readerOpen || writeShut) return err("pipe");
        return ok(r.value.ready & R.writable ? CAPACITY - tx.size : 0);
      },
      poll: (want, timeoutMs, caller) => poll(state, want, timeoutMs, [rx.waitingReaders, tx.waitingWriters], caller),
      shutDown(read, write) {
        if (read && !readShut) {
          readShut = true;
          // What the other end writes from now on fails, as on Linux.
          rx.readerOpen = false;
          rx.discard();
          rx.wake(rx.waitingReaders);
          rx.wake(rx.waitingWriters);
        }
        if (write && !writeShut) {
          writeShut = true;
          tx.writerOpen = false;
          tx.wake(tx.waitingReaders);
          tx.wake(tx.waitingWriters);
        }
        return ok(undefined);
      },
      stat: () => ok(SOCKET),
      drop() {
        rx.readerOpen = false;
        tx.writerOpen = false;
        // Nobody will read what was sent here: handles in it are let go.
        rx.discard();
        rx.wake(rx.waitingWriters);
        tx.wake(tx.waitingReaders);
      },
    };
  };
  const pair = {}, ends = [end(ba, ab), end(ab, ba)] as [FsDescriptorImpl, FsDescriptorImpl];
  pairs.set(ends[0], { pair, side: 0, rx: ba });
  pairs.set(ends[1], { pair, side: 1, rx: ab });
  return ends;
}

/** The pair behind each end createSocketPair made, for a snapshot. */
const pairs = new WeakMap<object, { pair: object; side: 0 | 1; rx: Pipe }>();

/**
 * What a socket pair's end shows a snapshot: the pair (the same object for both ends), which end it is, whether it carries
 * datagrams, a copy of what waits to be read at this end, whether the other end is still open, and whether handles are on
 * their way in it (they are not kept). Null for anything but an end of a socket pair.
 */
export function pairContents(end: object): { pair: object; side: 0 | 1; datagram: boolean; chunks: Uint8Array[]; peerOpen: boolean; carrying: boolean } | null {
  const e = pairs.get(end);
  return e ? { pair: e.pair, side: e.side, datagram: e.rx.datagram, chunks: e.rx.chunks.map((c) => c.slice()), peerOpen: e.rx.writerOpen, carrying: (e.rx.marks?.size ?? 0) > 0 } : null;
}
