// When a web stream has closed or failed, for stream.finished. The engine's own ReadableStream and WritableStream tell
// that only to whoever holds the stream's lock, so it is learnt without disturbing the stream:
//  - a stream nobody holds is asked by taking its lock and giving it back at once: `closed`, read in between, has
//    settled if the stream has closed or failed, and is refused (a TypeError) if it is still open;
//  - one held by a reader, a writer or a pipe is watched by that one's own promise. Who holds each stream is noted as
//    the lock is taken (`noteHolders`, put over getReader, getWriter and pipeTo when a program starts);
//  - what else can close a stream (cancel, close, abort, tee, for await, pipeThrough) is put over on the watched stream
//    alone, and the controllers' close and error once something is watched.
// Not seen: the end of a stream that was already being read by for await, tee or pipeThrough when it was first
// watched, or that is read by the engine itself (`new Response(stream)`).
type Any = Record<PropertyKey, unknown>;
type Fn = (this: unknown, ...a: unknown[]) => unknown;
type Holder = ReadableStreamDefaultReader | WritableStreamDefaultWriter | Promise<unknown>;
type WebStream = ReadableStream | WritableStream;

const holders = new WeakMap<object, Holder>();
const hidden = (o: object, name: PropertyKey, value: unknown) => Object.defineProperty(o, name, { value, writable: true, configurable: true, enumerable: false });
const nothing = () => {};

export function isWebReadable(s: unknown): s is ReadableStream {
  const o = s as Any | null | undefined;
  return !!o && typeof o.getReader === "function" && typeof o.pipeThrough === "function" && typeof o.cancel === "function";
}
export function isWebWritable(s: unknown): s is WritableStream {
  const o = s as Any | null | undefined;
  return !!o && typeof o.getWriter === "function" && typeof o.abort === "function";
}
export function isWebTransform(s: unknown): s is TransformStream {
  const o = s as Any | null | undefined;
  return !!o && isWebReadable(o.readable) && isWebWritable(o.writable);
}

/** Notes who takes a stream's lock from now on. */
export function noteHolders(): void {
  const over = (o: object, name: string, note: (stream: object, got: unknown, args: unknown[]) => void) => {
    const was = (o as Any)[name] as Fn;
    const now = { [name](this: object, ...args: unknown[]) { const got = was.apply(this, args); note(this, got, args); return got; } }[name]!;
    Object.defineProperty(now, "length", { value: was.length, configurable: true });
    Object.defineProperty(o, name, { ...Object.getOwnPropertyDescriptor(o, name), value: now });
  };
  const held = (stream: object, by: Holder) => { holders.set(stream, by); watches.get(stream)?.held(by); };
  over(ReadableStream.prototype, "getReader", (s, r) => held(s, r as Holder));
  over(WritableStream.prototype, "getWriter", (s, w) => held(s, w as Holder));
  over(ReadableStream.prototype, "pipeTo", (s, p, [to]) => { for (const x of [s, to]) if (x !== null && typeof x === "object" && (x as WebStream).locked) held(x, p as Holder); });
}

const takeReader = ReadableStream.prototype.getReader, takeWriter = WritableStream.prototype.getWriter;
/** Takes the lock and gives it back, for the promise read in between (one the engine marks as handled). */
function ask(s: WebStream): Promise<unknown> {
  // (Another library's stream, by its own method.)
  const h: ReadableStreamDefaultReader | WritableStreamDefaultWriter = isWebReadable(s)
    ? (s instanceof ReadableStream ? takeReader.call(s) as ReadableStreamDefaultReader : (s as ReadableStream).getReader())
    : (s instanceof WritableStream ? takeWriter.call(s) : (s as WritableStream).getWriter());
  const closed: Promise<unknown> = h.closed;
  h.releaseLock();
  return closed;
}
/** What an open stream's promise is refused with, where that is one object for every reader and one for every writer (the host's Node, in the tests); a browser makes one each time. */
let refusals: Promise<unknown[]> | null = null;

/** One stream whose end is waited for. */
class Watch {
  readonly #stream: WebStream;
  #then: ((err?: unknown) => void)[] = [];
  #over: { err?: unknown } | null = null;
  readonly #ref = new WeakRef(this);
  constructor(stream: WebStream) {
    this.#stream = stream;
    live.add(this.#ref);
    const by = holders.get(stream);
    if (stream.locked && by) this.held(by);
    else this.look();
    this.#putOver();
  }
  add(fn: (err?: unknown) => void): void { if (this.#over) fn(this.#over.err); else this.#then.push(fn); }
  #done(err?: unknown): void {
    if (this.#over) return;
    this.#over = { err };
    live.delete(this.#ref);
    const then = this.#then;
    this.#then = [];
    for (const fn of then) fn(err);
  }

  /** Asks a stream nobody holds whether it is over. */
  readonly look = (): void => {
    if (this.#over || this.#stream.locked) return;
    // (Asked twice: a stream's own error is the same object both times.)
    const first = ask(this.#stream), second = ask(this.#stream);
    refusals ??= Promise.all([new ReadableStream(), new WritableStream()].map((s) => ask(s).catch((e: unknown) => e)));
    first.then(() => this.#done(), (e: unknown) => second.catch(async (again: unknown) => { if (e === again && !(await refusals!).includes(e)) this.#done(e); }));
  };
  /** Waits for whoever holds the stream to see its end, or to let go. */
  held(by: Holder): void {
    if (this.#over) return;
    if (by instanceof Promise) { by.then(this.look, this.look); return; }
    // (A writer may close the stream and let go before it has closed.)
    if ("close" in by) { const close = by.close.bind(by); hidden(by, "close", () => this.#after(close())); }
    by.closed.then(() => this.#done(), (e: unknown) => { if (this.#stream.locked && holders.get(this.#stream) === by) this.#done(e); else this.look(); });
  }
  #after<T>(p: Promise<T>): Promise<T> { p.then(this.look, this.look); return p; }

  /** Puts over, on this stream alone, what takes its lock or ends it unseen. */
  #putOver(): void {
    const s = this.#stream as unknown as Any;
    for (const name of ["cancel", "close", "abort"]) {
      const was = s[name] as Fn | undefined;
      if (typeof was === "function") hidden(s, name, (...a: unknown[]) => this.#after(was.apply(s, a) as Promise<unknown>));
    }
    if (!(this.#stream instanceof ReadableStream)) return;
    const stream = this.#stream;
    const { values, pipeThrough, tee } = stream as unknown as Record<string, Fn>;
    if (values) {
      const iterate = (o?: unknown) => {
        holders.delete(stream);
        const it = values.call(stream, o) as AsyncIterator<unknown>;
        return {
          next: () => { const p = it.next(); p.then((r) => { if (r.done) this.look(); }, (e: unknown) => this.#done(e)); return p; },
          return: (v?: unknown) => this.#after(it.return!(v)),
          [Symbol.asyncIterator]() { return this; },
        };
      };
      hidden(s, "values", iterate);
      hidden(s, Symbol.asyncIterator, iterate);
    }
    hidden(s, "pipeThrough", (to: ReadableWritablePair, o?: StreamPipeOptions) => {
      // (The engine's own where it will refuse.)
      if (stream.locked || !isWebWritable(to?.writable) || to.writable.locked || !to.readable) return pipeThrough!.call(stream, to, o);
      stream.pipeTo(to.writable, o).catch(nothing);
      return to.readable;
    });
    // tee holds the stream for good: what it reads goes through a reader seen here.
    hidden(s, "tee", () => {
      if (stream.locked) return tee!.call(stream);
      let bytes = true;
      try { takeReader.call(stream, { mode: "byob" }).releaseLock(); } catch { bytes = false; }
      const reader = stream.getReader();
      return new ReadableStream({
        ...(bytes ? { type: "bytes" } : {}),
        async pull(c: ReadableByteStreamController) {
          const { done, value } = await reader.read();
          if (!done) { c.enqueue(value as Uint8Array<ArrayBuffer>); return; }
          c.close();
          c.byobRequest?.respond(0);
        },
        cancel: (why: unknown) => reader.cancel(why),
      } as unknown as UnderlyingDefaultSource, { highWaterMark: 0 }).tee();
    });
  }
}
const watches = new WeakMap<object, Watch>();
/** The watches not over yet, for `lookAll`: a stream that is dropped takes its watch with it. */
const live = new Set<WeakRef<Watch>>();
function lookAll(): void {
  for (const ref of live) { const w = ref.deref(); if (w) w.look(); else live.delete(ref); }
}

let controllers = false;
/** The controllers' close and error, by which a stream nobody is reading ends: looked at after each, once something is watched. */
function noteControllers(): void {
  controllers = true;
  const g = globalThis as unknown as Record<string, { prototype: Any } | undefined>;
  for (const [name, does] of [["ReadableStreamDefaultController", ["close", "error"]], ["ReadableByteStreamController", ["close", "error"]], ["WritableStreamDefaultController", ["error"]], ["TransformStreamDefaultController", ["terminate", "error"]]] as const) {
    const proto = g[name]?.prototype;
    if (!proto) continue;
    for (const does1 of does) {
      const was = proto[does1] as Fn;
      hidden(proto, does1, { [does1](this: object, ...a: unknown[]) { was.apply(this, a); if (live.size) lookAll(); } }[does1]);
    }
  }
}

/** Calls `fn` once `stream` has closed, or with the error it failed with. */
export function whenOver(stream: WebStream, fn: (err?: unknown) => void): void {
  if (!controllers) noteControllers();
  let w = watches.get(stream);
  if (!w) watches.set(stream, w = new Watch(stream));
  w.add(fn);
}
