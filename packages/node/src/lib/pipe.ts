// Writing and reading pipes and socket pairs without holding the program up, for child processes'
// standard input, the IPC channel of child_process.fork and the channels between threads: a write takes only what the
// other end has room for (`wait-writable`) and the rest waits in the event loop until there is room, as libuv writes
// a pipe; a read is made when the loop says there is something to read.
import { FsReadiness, type FsDescriptor } from "../../../abi/src/process.ts";
import { sysError } from "../errors.ts";
import { loop, type Watch } from "../loop.ts";
import { sys } from "../sys.ts";

const CHUNK = 64 * 1024;

interface Pending { bytes: Uint8Array; at: number; done?: (e?: Error | null) => void }

/** Bytes written to a descriptor in order, each write going as soon as there is room for it. */
export class Outbox {
  readonly desc: FsDescriptor;
  #queue: Pending[] = [];
  #watch: Watch | null = null;
  #failed: Error | null = null;
  #onError: (e: Error) => void;
  /** Whether waiting writes keep the process alive (they do unless the owner was unref'ed). */
  #refed = true;
  constructor(desc: FsDescriptor, onError: (e: Error) => void) { this.desc = desc; this.#onError = onError; }

  get pending(): number { return this.#queue.reduce((n, p) => n + p.bytes.length - p.at, 0); }

  write(bytes: Uint8Array, done?: (e?: Error | null) => void): void {
    if (this.#failed) { const e = this.#failed; if (done) loop.nextTick(() => done(e), []); return; }
    this.#queue.push({ bytes, at: 0, ...(done ? { done } : {}) });
    if (this.#queue.length === 1) this.#flush();
  }

  /** Writes whatever waits now, waiting for room (at exit, or where a program must not go on before it is written). */
  flushSync(): void {
    const s = sys();
    while (this.#queue.length > 0 && !this.#failed) {
      const p = this.#queue[0]!;
      const r = s.again(() => this.desc.write(p.bytes.subarray(p.at, p.at + CHUNK)));
      if (!r.ok) { this.#fail(sysError(r.error, "write")); return; }
      p.at += r.value;
      if (p.at >= p.bytes.length) { this.#queue.shift(); if (p.done) loop.nextTick(p.done as (...a: unknown[]) => void, [null]); }
    }
    this.#unwatch();
  }

  setRef(on: boolean): void { this.#refed = on; if (this.#watch) loop.setRef(this.#watch, on); }

  /** Forgets what waits (the descriptor is the caller's to close). */
  clear(): void { this.#queue = []; this.#unwatch(); }

  #flush(): void {
    const s = sys();
    while (this.#queue.length > 0) {
      const p = this.#queue[0]!;
      let room: number;
      try {
        const r = this.desc.waitWritable(0);
        if (!r.ok) { this.#fail(sysError(r.error, "write")); return; }
        room = r.value;
      } catch {
        // (An object whose writes never wait.)
        room = CHUNK;
      }
      if (room === 0) { this.#wait(); return; }
      const r = s.again(() => this.desc.write(p.bytes.subarray(p.at, p.at + Math.min(room, CHUNK))));
      if (!r.ok) { this.#fail(sysError(r.error, "write")); return; }
      p.at += r.value;
      if (p.at >= p.bytes.length) { this.#queue.shift(); if (p.done) loop.nextTick(p.done as (...a: unknown[]) => void, [null]); }
    }
    this.#unwatch();
  }
  #wait(): void {
    if (this.#watch) return;
    this.#watch = { desc: this.desc, want: FsReadiness.writable, refed: this.#refed, ready: (bits) => {
      if (bits & FsReadiness.failed && !(bits & FsReadiness.writable)) { this.#fail(sysError("EPIPE", "write")); return; }
      this.#unwatch(); this.#flush();
    } };
    loop.watch(this.#watch);
  }
  #unwatch(): void { if (this.#watch) { loop.unwatch(this.#watch); this.#watch = null; } }
  #fail(e: Error): void {
    this.#failed = e;
    this.#unwatch();
    const queue = this.#queue;
    this.#queue = [];
    for (const p of queue) if (p.done) loop.nextTick(p.done as (...a: unknown[]) => void, [e]);
    this.#onError(e);
  }
}

/** Reads a descriptor as the loop finds it readable, handing each piece to `data` and the end (or a failure) to `end`. */
export class Inbox {
  readonly desc: FsDescriptor;
  #watch: Watch | null = null;
  #refed = true;
  #ended = false;
  readonly data: (bytes: Uint8Array, handles?: FsDescriptor[]) => void;
  readonly end: (e?: Error) => void;
  /** Whether reads take the handles a socket pair carries (`receive-with`) and give them with the bytes. */
  readonly withHandles: boolean;
  constructor(desc: FsDescriptor, data: (bytes: Uint8Array, handles?: FsDescriptor[]) => void, end: (e?: Error) => void, withHandles = false) { this.desc = desc; this.data = data; this.end = end; this.withHandles = withHandles; }
  get reading(): boolean { return this.#watch !== null; }
  start(): void {
    if (this.#watch || this.#ended) return;
    this.#watch = { desc: this.desc, want: FsReadiness.readable, refed: this.#refed, ready: () => this.readNow() };
    loop.watch(this.#watch);
  }
  stop(): void { if (this.#watch) { loop.unwatch(this.#watch); this.#watch = null; } }
  setRef(on: boolean): void { this.#refed = on; if (this.#watch) loop.setRef(this.#watch, on); }
  /** Reads what there is now (waits for something if nothing is there yet). */
  readNow(): void {
    if (this.#ended) return;
    if (this.withHandles) {
      const m = sys().again(() => this.desc.receiveWith(CHUNK));
      if (!m.ok) { this.#finish(m.error === "pipe" ? undefined : sysError(m.error, "read")); return; }
      if (m.value.data.length === 0) { for (const h of m.value.handles) h.drop(); this.#finish(); return; }
      this.data(m.value.data, m.value.handles.length ? m.value.handles : undefined);
      return;
    }
    const r = sys().again(() => this.desc.read(CHUNK));
    if (!r.ok) { this.#finish(r.error === "pipe" ? undefined : sysError(r.error, "read")); return; }
    if (r.value.length === 0) { this.#finish(); return; }
    this.data(r.value);
  }
  /** Whether a read now would not wait. */
  ready(): boolean {
    try { const r = this.desc.poll(FsReadiness.readable, 0); return r.ok && (r.value.ready & (FsReadiness.readable | FsReadiness.hangUp | FsReadiness.failed)) !== 0; } catch { return true; }
  }
  #finish(e?: Error): void { this.#ended = true; this.stop(); this.end(e); }
}
