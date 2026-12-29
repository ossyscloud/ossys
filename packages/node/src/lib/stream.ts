// node:stream: Readable, Writable, Duplex, Transform and PassThrough, pipeline and finished, as Node's streams behave
// for the common uses (flowing and paused reading, 'readable', back-pressure and 'drain', cork, _final and _flush,
// destroy, async iteration, Readable.from, objectMode). Byte streams of Buffers, or of strings with setEncoding.
// The newer helpers (map, filter, reduce... compose, fromWeb and toWeb, Duplex.from, duplexPair) are at the end.
// Parts follow Node.js's lib/internal/streams/ (readable.js, writable.js, destroy.js and others), Copyright Node.js
// contributors, MIT: see ../../NOTICE.
import { callable } from "../callable.ts";
import { argType, nodeError } from "../errors.ts";
import { loop } from "../loop.ts";
import { Buffer } from "./buffer.ts";
import { EventEmitter } from "./events.ts";
import { StringDecoder } from "./string_decoder.ts";
import { isWebReadable, isWebTransform, isWebWritable, whenOver } from "./webfinished.ts";

type Cb = (err?: Error | null) => void;
const tick = (fn: (...a: never[]) => void, ...args: unknown[]) => loop.nextTick(fn as (...a: unknown[]) => void, args);
let defaultHwm = 64 * 1024;
let defaultObjectHwm = 16;
export function getDefaultHighWaterMark(objectMode: boolean): number { return objectMode ? defaultObjectHwm : defaultHwm; }
export function setDefaultHighWaterMark(objectMode: boolean, value: number): void { if (objectMode) defaultObjectHwm = value; else defaultHwm = value; }

interface ReadableOptions {
  highWaterMark?: number; encoding?: string; objectMode?: boolean; readableObjectMode?: boolean; readableHighWaterMark?: number;
  emitClose?: boolean; autoDestroy?: boolean; signal?: AbortSignal;
  read?(this: Readable, n: number): void; destroy?(this: Readable, e: Error | null, cb: Cb): void; construct?(this: Readable, cb: Cb): void;
}
interface WritableOptions {
  highWaterMark?: number; decodeStrings?: boolean; defaultEncoding?: string; objectMode?: boolean; writableObjectMode?: boolean;
  writableHighWaterMark?: number; emitClose?: boolean; autoDestroy?: boolean; signal?: AbortSignal;
  write?(this: Writable, chunk: unknown, enc: string, cb: Cb): void; writev?(this: Writable, chunks: { chunk: unknown; encoding: string }[], cb: Cb): void;
  final?(this: Writable, cb: Cb): void; destroy?(this: Writable, e: Error | null, cb: Cb): void; construct?(this: Writable, cb: Cb): void;
}
type DuplexOptions = ReadableOptions & WritableOptions & { allowHalfOpen?: boolean; readable?: boolean; writable?: boolean; transform?: unknown; flush?: unknown };

interface RState {
  objectMode: boolean; highWaterMark: number; buffer: unknown[]; length: number; flowing: boolean | null; ended: boolean; endEmitted: boolean;
  reading: boolean; sync: boolean; needReadable: boolean; emittedReadable: boolean; readableListening: boolean; resumeScheduled: boolean;
  decoder: StringDecoder | null; encoding: string | null; destroyed: boolean; errored: Error | null; closed: boolean; closeEmitted: boolean;
  emitClose: boolean; autoDestroy: boolean; pipes: Writable[]; constructed: boolean; dataEmitted: boolean; paused: boolean;
  readingMore?: boolean; readable?: boolean;
}
interface WState {
  objectMode: boolean; highWaterMark: number; decodeStrings: boolean; defaultEncoding: string; length: number; writing: boolean;
  corked: number; buffered: { chunk: unknown; encoding: string; cb: Cb }[]; ending: boolean; ended: boolean; finished: boolean;
  needDrain: boolean; destroyed: boolean; errored: Error | null; closed: boolean; closeEmitted: boolean; emitClose: boolean; autoDestroy: boolean;
  finalCalled: boolean; prefinished: boolean; pendingcb: number; constructed: boolean; sync: boolean; writecb: Cb | null; writelen: number;
  writable?: boolean;
}

const kR = Symbol("readableState");
const kW = Symbol("writableState");
type Any = Record<PropertyKey, unknown>;

function sizeOf(chunk: unknown, objectMode: boolean): number {
  return objectMode ? 1 : typeof chunk === "string" ? chunk.length : (chunk as Uint8Array).length;
}

// ---- Stream: the legacy base, an emitter with pipe ----
class StreamClass extends EventEmitter {
  constructor(opts?: { captureRejections?: boolean }) { super(opts); }
  pipe<T extends Writable>(dest: T, options?: { end?: boolean }): T { return Readable.prototype.pipe.call(this as unknown as Readable, dest, options) as T; }
}

// ---- Readable ----
function initReadable(self: Readable, opts: ReadableOptions = {}, duplex = false): void {
  const objectMode = !!(opts.objectMode || (duplex && opts.readableObjectMode));
  const hwm = opts.readableHighWaterMark ?? opts.highWaterMark ?? getDefaultHighWaterMark(objectMode);
  (self as unknown as Any)[kR] = {
    objectMode, highWaterMark: hwm, buffer: [], length: 0, flowing: null, ended: false, endEmitted: false, reading: false, sync: true,
    needReadable: false, emittedReadable: false, readableListening: false, resumeScheduled: false, decoder: null, encoding: null,
    destroyed: false, errored: null, closed: false, closeEmitted: false, emitClose: opts.emitClose !== false, autoDestroy: opts.autoDestroy !== false,
    pipes: [], constructed: true, dataEmitted: false, paused: false,
  } satisfies RState;
  if (opts.encoding) self.setEncoding(opts.encoding);
  if (typeof opts.read === "function") self._read = opts.read;
  if (typeof opts.destroy === "function") self._destroy = opts.destroy as Readable["_destroy"];
  if (typeof opts.construct === "function") self._construct = opts.construct as Readable["_construct"];
  if (opts.signal) addAbortSignal(opts.signal, self);
  // (A duplex's is started once its writable side is set up too: initDuplex.)
  if (typeof self._construct === "function" && !(self instanceof DuplexClass)) construct(self);
}
function construct(self: Readable | Writable): void {
  const r = (self as unknown as Any)[kR] as RState | undefined, w = (self as unknown as Any)[kW] as WState | undefined;
  if (r) r.constructed = false;
  if (w) w.constructed = false;
  tick(() => {
    (self._construct as (cb: Cb) => void).call(self, (err) => {
      if (r) r.constructed = true;
      if (w) w.constructed = true;
      self.emit(kConstruct);
      if (err) { self.destroy(err); return; }
      if (r?.needReadable || (r && r.flowing)) maybeReadMore(self as Readable);
      if (w) { clearBuffer(self as Writable, w); finishMaybe(self as Writable, w); }
    });
  });
}

class ReadableClass extends StreamClass {
  _construct?: (cb: Cb) => void;
  constructor(opts?: ReadableOptions) { super(opts as never); initReadable(this as unknown as Readable, opts, false); }
  get _readableState(): RState { return (this as unknown as Any)[kR] as RState; }
  get readable(): boolean { const s = this._readableState; return !!s && !s.destroyed && !s.errored && !s.endEmitted; }
  set readable(v: boolean) { if (!v && this._readableState) this._readableState.endEmitted = true; }
  get readableEnded(): boolean { return this._readableState.endEmitted; }
  get readableFlowing(): boolean | null { return this._readableState.flowing; }
  set readableFlowing(v: boolean | null) { this._readableState.flowing = v; }
  get readableLength(): number { return this._readableState.length; }
  get readableHighWaterMark(): number { return this._readableState.highWaterMark; }
  get readableObjectMode(): boolean { return this._readableState.objectMode; }
  get readableEncoding(): string | null { return this._readableState.encoding; }
  get readableAborted(): boolean { const s = this._readableState; return (s.destroyed || !!s.errored) && !s.endEmitted; }
  get readableDidRead(): boolean { return this._readableState.dataEmitted; }
  get destroyed(): boolean { return this._readableState.destroyed; }
  set destroyed(v: boolean) { this._readableState.destroyed = v; }
  get closed(): boolean { return this._readableState.closed; }
  get errored(): Error | null { return this._readableState.errored; }

  _read(n: number): void { void n; throw nodeError("ERR_METHOD_NOT_IMPLEMENTED", "The _read() method is not implemented"); }
  _destroy(err: Error | null, cb: Cb): void { cb(err); }

  push(chunk: unknown, encoding?: string): boolean { return addChunk(this as unknown as Readable, chunk, encoding, false); }
  unshift(chunk: unknown, encoding?: string): boolean { return addChunk(this as unknown as Readable, chunk, encoding, true); }

  read(n?: number): unknown {
    const self = this as unknown as Readable;
    const s = this._readableState;
    if (n === undefined || Number.isNaN(n)) n = undefined;
    if (n !== undefined && n > s.highWaterMark) s.highWaterMark = Math.min(2 ** 30, 2 ** Math.ceil(Math.log2(n)));
    if (n !== 0) s.emittedReadable = false;
    if (n === 0 && s.needReadable && (s.length >= s.highWaterMark || s.ended)) {
      if (s.length === 0 && s.ended) endReadable(self); else emitReadable(self);
      return null;
    }
    let want = howMuch(n, s);
    if (want === 0 && s.ended) { if (s.length === 0) endReadable(self); return null; }
    const doRead = s.needReadable || s.length === 0 || s.length - want < s.highWaterMark;
    if (!(s.ended || s.reading || s.destroyed || s.errored || !s.constructed) && doRead) {
      s.reading = true;
      s.sync = true;
      if (s.length === 0) s.needReadable = true;
      try { this._read(s.highWaterMark); } catch (e) { self.destroy(e as Error); }
      s.sync = false;
      if (!s.reading) want = howMuch(n, s);
    }
    const ret = want > 0 ? take(want, s) : null;
    if (ret === null) { s.needReadable = s.length <= s.highWaterMark; want = 0; }
    else { s.length -= s.objectMode ? 1 : (ret as { length: number }).length; }
    if (s.length === 0) {
      if (!s.ended) s.needReadable = true;
      if (n !== want && s.ended) endReadable(self);
    }
    if (ret !== null && !s.errored) { s.dataEmitted = true; this.emit("data", ret); }
    return ret;
  }

  setEncoding(enc: string): this {
    const s = this._readableState;
    const decoder = new StringDecoder(enc);
    s.decoder = decoder;
    s.encoding = decoder.encoding;
    // What is buffered already is decoded now.
    const text = s.buffer.map((c) => decoder.write(c as Buffer)).join("");
    s.buffer = text ? [text] : [];
    s.length = text.length;
    return this;
  }

  on(ev: string | symbol, fn: (...a: never[]) => unknown): this {
    const r = super.on(ev, fn as (...a: unknown[]) => unknown);
    const s = this._readableState;
    if (ev === "data") {
      s.readableListening = this.listenerCount("readable") > 0;
      if (s.flowing !== false) this.resume();
    } else if (ev === "readable") {
      if (!s.endEmitted && !s.readableListening) {
        s.readableListening = s.needReadable = true;
        s.flowing = false;
        s.emittedReadable = false;
        if (s.length) emitReadable(this as unknown as Readable);
        else if (!s.reading) tick(() => (this as unknown as Readable).read(0));
      }
    }
    return r;
  }
  removeListener(ev: string | symbol, fn: (...a: never[]) => unknown): this {
    const r = super.removeListener(ev, fn as (...a: unknown[]) => unknown);
    if (ev === "readable") tick(() => updateReadableListening(this as unknown as Readable));
    return r;
  }
  removeAllListeners(ev?: string | symbol): this {
    const r = super.removeAllListeners(ev);
    if (ev === "readable" || ev === undefined) tick(() => updateReadableListening(this as unknown as Readable));
    return r;
  }

  resume(): this {
    const s = this._readableState;
    if (!s.flowing) {
      s.flowing = !s.readableListening;
      if (!s.resumeScheduled) {
        s.resumeScheduled = true;
        tick(() => {
          s.resumeScheduled = false;
          if (!s.reading) (this as unknown as Readable).read(0);
          this.emit("resume");
          flow(this as unknown as Readable);
          if (s.flowing && !s.reading) (this as unknown as Readable).read(0);
        });
      }
    }
    s.paused = false;
    return this;
  }
  pause(): this {
    const s = this._readableState;
    if (s.flowing !== false) { s.flowing = false; this.emit("pause"); }
    s.paused = true;
    return this;
  }
  isPaused(): boolean { return this._readableState.paused || this._readableState.flowing === false; }

  pipe<T extends Writable>(dest: T, options?: { end?: boolean }): T {
    const src = this as unknown as Readable;
    const s = this._readableState;
    s.pipes.push(dest);
    const doEnd = options?.end !== false && dest !== (globalThis as { process?: { stdout?: unknown } }).process?.stdout && dest !== (globalThis as { process?: { stderr?: unknown } }).process?.stderr;
    const onend = () => dest.end();
    const ondata = (chunk: unknown) => { if (dest.write(chunk) === false) src.pause(); };
    const ondrain = () => { if (s.flowing === false) src.resume(); };
    const cleanup = () => {
      dest.removeListener("drain", ondrain);
      dest.removeListener("close", onclose);
      dest.removeListener("finish", onfinish);
      dest.removeListener("error", onerror);
      src.removeListener("data", ondata);
      src.removeListener("end", onend);
      src.removeListener("end", unpipeAll);
    };
    const unpipeAll = () => cleanup();
    const onerror = (er: Error) => { src.unpipe(dest); dest.removeListener("error", onerror); if (dest.listenerCount("error") === 0) dest.destroy(er); };
    const onclose = () => { dest.removeListener("finish", onfinish); src.unpipe(dest); };
    const onfinish = () => { dest.removeListener("close", onclose); src.unpipe(dest); };
    (dest as unknown as Any)[Symbol.for("ossys.unpipe")] = cleanup;
    if (doEnd) src.once("end", onend); else src.once("end", unpipeAll);
    src.on("data", ondata);
    dest.on("drain", ondrain);
    dest.prependListener("error", onerror);
    dest.once("close", onclose);
    dest.once("finish", onfinish);
    dest.emit("pipe", src);
    if ((dest as unknown as { writableNeedDrain?: boolean }).writableNeedDrain) src.pause();
    else if (!s.flowing) src.resume();
    return dest;
  }
  unpipe(dest?: Writable): this {
    const s = this._readableState;
    const targets = dest ? s.pipes.filter((d) => d === dest) : s.pipes.slice();
    for (const d of targets) {
      s.pipes.splice(s.pipes.indexOf(d), 1);
      ((d as unknown as Any)[Symbol.for("ossys.unpipe")] as (() => void) | undefined)?.();
      d.emit("unpipe", this);
    }
    if (s.pipes.length === 0) this.pause();
    return this;
  }

  destroy(err?: Error | null, cb?: Cb): this { return destroy(this as unknown as Readable, err, cb) as unknown as this; }
  [Symbol.asyncDispose](): Promise<void> { this.destroy(); return Promise.resolve(); }

  wrap(stream: EventEmitter & { pause?(): void; resume?(): void }): this {
    let paused = false;
    stream.on("data", (chunk: unknown) => { if (!this.push(chunk) && stream.pause) { paused = true; stream.pause(); } });
    stream.on("end", () => this.push(null));
    stream.on("error", (e: Error) => this.destroy(e));
    stream.on("close", () => this.destroy());
    this._read = () => { if (paused && stream.resume) { paused = false; stream.resume(); } };
    return this;
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<unknown> { return iterate(this as unknown as Readable); }
  iterator(): AsyncIterableIterator<unknown> { return iterate(this as unknown as Readable); }

  static from(iterable: unknown, opts?: ReadableOptions): Readable { return from(iterable, opts); }
  static isDisturbed(s: Readable): boolean { return s._readableState?.dataEmitted || s._readableState?.endEmitted || false; }
}

function updateReadableListening(self: Readable): void {
  const s = self._readableState;
  s.readableListening = self.listenerCount("readable") > 0;
  if (s.resumeScheduled && !s.paused) s.flowing = true;
  else if (self.listenerCount("data") > 0) self.resume();
  else if (!s.readableListening) s.flowing = null;
}

function addChunk(self: Readable, chunk: unknown, encoding: string | undefined, front: boolean): boolean {
  const s = self._readableState;
  if (chunk === null) {
    s.reading = false;
    if (!s.ended) {
      if (s.decoder) { const rest = s.decoder.end(); if (rest) { s.buffer.push(rest); s.length += rest.length; } }
      s.ended = true;
      if (s.sync) emitReadable(self); else { s.needReadable = false; s.emittedReadable = true; emitReadable_(self); }
    }
    return false;
  }
  if (!s.objectMode) {
    if (typeof chunk === "string") {
      if (!s.decoder || (encoding && encoding !== s.encoding)) chunk = Buffer.from(chunk, encoding);
    } else if (chunk instanceof Uint8Array && !(chunk instanceof Buffer)) chunk = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    else if (!(chunk instanceof Uint8Array)) {
      self.destroy(nodeError("ERR_INVALID_ARG_TYPE", `The "chunk" argument must be of type string or an instance of Buffer or Uint8Array. Received ${typeof chunk}`, TypeError));
      return false;
    }
  }
  if (s.ended && !front) { self.destroy(nodeError("ERR_STREAM_PUSH_AFTER_EOF", "stream.push() after EOF")); return false; }
  if (s.destroyed || s.errored) return false;
  s.reading = false;
  if (s.decoder && !s.objectMode && typeof chunk !== "string") chunk = s.decoder.write(chunk as Buffer);
  const size = sizeOf(chunk, s.objectMode);
  if (size === 0 && !s.objectMode) { if (!front) maybeReadMore(self); return s.length < s.highWaterMark; }
  if (s.flowing && s.length === 0 && !s.sync && self.listenerCount("data") > 0 && !front) {
    s.dataEmitted = true;
    self.emit("data", chunk);
  } else {
    s.length += size;
    if (front) s.buffer.unshift(chunk); else s.buffer.push(chunk);
    if (s.needReadable) emitReadable(self);
  }
  maybeReadMore(self);
  return s.length < s.highWaterMark || s.length === 0;
}

function howMuch(n: number | undefined, s: RState): number {
  if (n !== undefined && n <= 0) return 0;
  if (s.length === 0 && s.ended) return 0;
  if (s.objectMode) return 1;
  if (n === undefined) return s.flowing && s.length ? sizeOf(s.buffer[0], false) : s.length;
  if (n <= s.length) return n;
  return s.ended ? s.length : 0;
}
function take(n: number, s: RState): unknown {
  if (s.length === 0) return null;
  if (s.objectMode) return s.buffer.shift();
  if (n >= s.length) {
    const all = s.decoder ? (s.buffer as string[]).join("") : s.buffer.length === 1 ? s.buffer[0] : Buffer.concat(s.buffer as Uint8Array[]);
    s.buffer = [];
    return all;
  }
  if (s.decoder) {
    let out = "";
    while (out.length < n) {
      const c = s.buffer[0] as string;
      if (c.length <= n - out.length) { out += c; s.buffer.shift(); } else { out += c.slice(0, n - out.length); s.buffer[0] = c.slice(n - (out.length - (n - out.length))); }
    }
    return out;
  }
  const parts: Uint8Array[] = [];
  let got = 0;
  while (got < n) {
    const c = s.buffer[0] as Buffer;
    if (c.length <= n - got) { parts.push(c); got += c.length; s.buffer.shift(); }
    else { parts.push(c.subarray(0, n - got)); s.buffer[0] = c.subarray(n - got); got = n; }
  }
  return parts.length === 1 ? parts[0] : Buffer.concat(parts);
}
function emitReadable(self: Readable): void {
  const s = self._readableState;
  s.needReadable = false;
  if (!s.emittedReadable) { s.emittedReadable = true; tick(() => emitReadable_(self)); }
}
function emitReadable_(self: Readable): void {
  const s = self._readableState;
  if (!s.destroyed && !s.errored && (s.length || s.ended)) { self.emit("readable"); s.emittedReadable = false; }
  s.needReadable = !s.flowing && !s.ended && s.length <= s.highWaterMark;
  flow(self);
}
function flow(self: Readable): void {
  const s = self._readableState;
  while (s.flowing && self.read() !== null);
}
function maybeReadMore(self: Readable): void {
  const s = self._readableState;
  if (s.readingMore || !s.constructed) return;
  s.readingMore = true;
  tick(() => {
    while (!s.reading && !s.ended && (s.length < s.highWaterMark || (s.flowing && s.length === 0))) {
      const len = s.length;
      self.read(0);
      if (len === s.length) break;
    }
    s.readingMore = false;
  });
}
function endReadable(self: Readable): void {
  const s = self._readableState;
  if (!s.endEmitted) {
    s.ended = true;
    tick(() => {
      if (!s.errored && !s.closeEmitted && !s.endEmitted && s.length === 0) {
        s.endEmitted = true;
        self.emit("end");
        const w = (self as unknown as Any)[kW] as WState | undefined;
        if (w && !(self as unknown as Duplex).allowHalfOpen && !w.ending && !w.destroyed) (self as unknown as Duplex).end();
        if (s.autoDestroy && (!w || (w.autoDestroy && (w.finished || w.writable === false)))) self.destroy();
      }
    });
  }
}

function iterate(self: Readable): AsyncIterableIterator<unknown> {
  let error: unknown = null, done = false, wake: (() => void) | null = null;
  const next = () => { const w = wake; wake = null; w?.(); };
  self.on("readable", next);
  const cleanup = finished(self, { writable: false }, (err) => { error = err && (err as { code?: string }).code !== "ERR_STREAM_PREMATURE_CLOSE" ? err : error; done = true; next(); });
  const it: AsyncIterableIterator<unknown> = {
    async next() {
      for (;;) {
        const chunk = self.destroyed ? null : self.read();
        if (chunk !== null) return { value: chunk, done: false };
        if (error) { const e = error; error = null; throw e; }
        if (done) return { value: undefined, done: true };
        await new Promise<void>((r) => { wake = r; });
      }
    },
    async return() {
      cleanup();
      self.removeListener("readable", next);
      if (!self._readableState.endEmitted || !done) self.destroy();
      return { value: undefined, done: true };
    },
    [Symbol.asyncIterator]() { return this; },
  };
  return it;
}

function from(iterable: unknown, opts: ReadableOptions = {}): Readable {
  if (typeof iterable === "string" || iterable instanceof Uint8Array) {
    return new Readable({ objectMode: true, ...opts, read() { this.push(iterable); this.push(null); } });
  }
  const it = (iterable as AsyncIterable<unknown>)[Symbol.asyncIterator]?.() ?? (iterable as Iterable<unknown>)[Symbol.iterator]?.();
  if (!it) throw nodeError("ERR_INVALID_ARG_TYPE", 'The "iterable" argument must be an instance of Iterable.', TypeError);
  let reading = false;
  const r: Readable = new Readable({
    objectMode: true, highWaterMark: 1, ...opts,
    read() {
      if (reading) return;
      reading = true;
      void (async () => {
        try {
          for (;;) {
            const { value, done } = await (it as AsyncIterator<unknown>).next();
            if (done) { r.push(null); break; }
            const v = await value;
            if (v === null) throw nodeError("ERR_STREAM_NULL_VALUES", "May not write null values to stream", TypeError);
            if (!r.push(v)) break;
          }
        } catch (e) { r.destroy(e as Error); }
        reading = false;
      })();
    },
    destroy(err, cb) { void (it as AsyncIterator<unknown>).return?.(); cb(err); },
  });
  return r;
}

// ---- Writable ----
function initWritable(self: Writable, opts: WritableOptions = {}, duplex = false): void {
  const objectMode = !!(opts.objectMode || (duplex && opts.writableObjectMode));
  (self as unknown as Any)[kW] = {
    objectMode, highWaterMark: opts.writableHighWaterMark ?? opts.highWaterMark ?? getDefaultHighWaterMark(objectMode), decodeStrings: opts.decodeStrings !== false,
    defaultEncoding: opts.defaultEncoding ?? "utf8", length: 0, writing: false, corked: 0, buffered: [], ending: false, ended: false,
    finished: false, needDrain: false, destroyed: false, errored: null, closed: false, closeEmitted: false, emitClose: opts.emitClose !== false,
    autoDestroy: opts.autoDestroy !== false, finalCalled: false, prefinished: false, pendingcb: 0, constructed: true, sync: true, writecb: null, writelen: 0,
  } satisfies WState;
  if (typeof opts.write === "function") self._write = opts.write;
  if (typeof opts.writev === "function") self._writev = opts.writev;
  if (typeof opts.final === "function") self._final = opts.final;
  if (typeof opts.destroy === "function") self._destroy = opts.destroy as Writable["_destroy"];
  if (typeof opts.construct === "function") self._construct = opts.construct as Writable["_construct"];
  if (opts.signal) addAbortSignal(opts.signal, self);
  if (!duplex && typeof self._construct === "function") construct(self);
}

const writableMethods = {
  write(this: Writable, chunk: unknown, encoding?: string | Cb, cb?: Cb): boolean {
    const s = this._writableState;
    if (typeof encoding === "function") { cb = encoding; encoding = undefined; }
    const enc = encoding ?? s.defaultEncoding;
    const done: Cb = typeof cb === "function" ? cb : () => {};
    if (chunk === null) throw nodeError("ERR_STREAM_NULL_VALUES", "May not write null values to stream", TypeError);
    if (!s.objectMode) {
      if (typeof chunk === "string") { if (s.decodeStrings !== false) chunk = Buffer.from(chunk, enc); }
      else if (chunk instanceof Uint8Array) { if (!(chunk instanceof Buffer)) chunk = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength); }
      else throw nodeError("ERR_INVALID_ARG_TYPE", `The "chunk" argument must be of type string or an instance of Buffer or Uint8Array. Received ${chunk === undefined ? "undefined" : typeof chunk}`, TypeError);
    }
    let err: Error | null = null;
    if (s.ending) err = nodeError("ERR_STREAM_WRITE_AFTER_END", "write after end");
    else if (s.destroyed) err = nodeError("ERR_STREAM_DESTROYED", "Cannot call write after a stream was destroyed");
    if (err) { tick(done, err); errorOrDestroy(this, err, true); return false; }
    s.pendingcb++;
    const len = sizeOf(chunk, s.objectMode);
    s.length += len;
    const ret = s.length < s.highWaterMark || s.length === 0;
    if (!ret) s.needDrain = true;
    const encOut = typeof chunk === "string" ? enc : "buffer";
    if (s.writing || s.corked || s.errored || !s.constructed) s.buffered.push({ chunk, encoding: encOut, cb: done });
    else doWrite(this, s, len, chunk, encOut, done);
    return ret && !s.errored && !s.destroyed;
  },
  cork(this: Writable): void { this._writableState.corked++; },
  uncork(this: Writable): void {
    const s = this._writableState;
    if (s.corked) { s.corked--; if (!s.writing) clearBuffer(this, s); }
  },
  setDefaultEncoding(this: Writable, enc: string): Writable { this._writableState.defaultEncoding = enc; return this; },
  end(this: Writable, chunk?: unknown, encoding?: string | Cb, cb?: Cb): Writable {
    const s = this._writableState;
    if (typeof chunk === "function") { cb = chunk as Cb; chunk = null; encoding = undefined; }
    else if (typeof encoding === "function") { cb = encoding; encoding = undefined; }
    if (chunk !== null && chunk !== undefined) this.write(chunk, encoding as string | undefined);
    if (s.corked) { s.corked = 1; this.uncork(); }
    let err: Error | null = null;
    if (s.errored) err = s.errored;
    else if (s.destroyed) err = nodeError("ERR_STREAM_DESTROYED", "Cannot call end after a stream was destroyed");
    if (!s.errored && !s.ending) {
      s.ending = true;
      finishMaybe(this, s, true);
      s.ended = true;
    } else if (s.finished && !err) err = nodeError("ERR_STREAM_ALREADY_FINISHED", "Cannot call end after a stream was finished");
    if (typeof cb === "function") {
      if (err || s.finished) tick(cb, err);
      else this.once("finish", () => cb!(null));
    }
    return this;
  },
  destroy(this: Writable, err?: Error | null, cb?: Cb): Writable { return destroy(this, err, cb); },
  _write(this: Writable, chunk: unknown, enc: string, cb: Cb): void {
    if (this._writev) this._writev([{ chunk, encoding: enc }], cb);
    else throw nodeError("ERR_METHOD_NOT_IMPLEMENTED", "The _write() method is not implemented");
  },
  _destroy(this: Writable, err: Error | null, cb: Cb): void { cb(err); },
};
const writableGetters: Record<string, (this: Writable) => unknown> = {
  writable(this: Writable) { const s = this._writableState; return !!s && s.writable !== false && !s.destroyed && !s.errored && !s.ending && !s.ended; },
  writableEnded() { return this._writableState.ending; },
  writableFinished() { return this._writableState.finished; },
  writableLength() { return this._writableState.length; },
  writableHighWaterMark() { return this._writableState.highWaterMark; },
  writableObjectMode() { return this._writableState.objectMode; },
  writableCorked() { return this._writableState.corked; },
  writableNeedDrain() { const s = this._writableState; return !s.destroyed && !s.ending && s.needDrain; },
  writableAborted() { const s = this._writableState; return (s.destroyed || !!s.errored) && !s.finished; },
};

function doWrite(self: Writable, s: WState, len: number, chunk: unknown, encoding: string, cb: Cb): void {
  s.writelen = len;
  s.writecb = cb;
  s.writing = true;
  s.sync = true;
  if (s.destroyed) onwrite(self, nodeError("ERR_STREAM_DESTROYED", "Cannot call write after a stream was destroyed"));
  else self._write(chunk, encoding, (err) => onwrite(self, err));
  s.sync = false;
}
function onwrite(self: Writable, err?: Error | null): void {
  const s = self._writableState;
  const cb = s.writecb;
  if (typeof cb !== "function") { errorOrDestroy(self, nodeError("ERR_MULTIPLE_CALLBACK", "Callback called multiple times")); return; }
  s.writing = false;
  s.writecb = null;
  s.length -= s.writelen;
  s.writelen = 0;
  if (err) {
    s.errored ??= err;
    const r = (self as unknown as Any)[kR] as RState | undefined;
    if (r && !r.errored) r.errored = err;
    if (s.sync) tick(() => { s.pendingcb--; cb(err); errorOrDestroy(self, err); });
    else { s.pendingcb--; cb(err); errorOrDestroy(self, err); }
    return;
  }
  if (s.buffered.length > 0 && !s.corked) clearBuffer(self, s);
  const after = () => {
    if (s.needDrain && s.length === 0 && !s.ending && !s.destroyed) { s.needDrain = false; self.emit("drain"); }
    s.pendingcb--;
    cb(null);
    finishMaybe(self, s);
  };
  if (s.sync) tick(after); else after();
}
function clearBuffer(self: Writable, s: WState): void {
  if (s.corked || s.destroyed || !s.constructed || s.writing) return;
  const buffered = s.buffered;
  if (buffered.length === 0) return;
  if (buffered.length > 1 && self._writev) {
    s.buffered = [];
    const total = buffered.reduce((n, b) => n + sizeOf(b.chunk, s.objectMode), 0);
    s.pendingcb -= buffered.length - 1;
    const cbs = buffered.map((b) => b.cb);
    s.writelen = total;
    s.writecb = (err) => { for (const c of cbs) c(err); };
    s.writing = true;
    s.sync = true;
    self._writev(buffered.map(({ chunk, encoding }) => ({ chunk, encoding })), (err) => onwrite(self, err));
    s.sync = false;
  } else {
    const { chunk, encoding, cb } = buffered.shift()!;
    doWrite(self, s, sizeOf(chunk, s.objectMode), chunk, encoding, cb);
  }
}
function finishMaybe(self: Writable, s: WState, sync = false): void {
  if (!(s.ending && !s.destroyed && s.constructed && s.length === 0 && !s.errored && s.buffered.length === 0 && !s.finished && !s.writing)) return;
  const finish = () => {
    s.pendingcb--;
    if (s.finished || s.errored) return;
    if (!s.prefinished) { s.prefinished = true; self.emit("prefinish"); }
    if (s.pendingcb === 0) {
      s.finished = true;
      self.emit("finish");
      if (s.autoDestroy) {
        const r = (self as unknown as Any)[kR] as RState | undefined;
        if (!r || (r.autoDestroy && (r.endEmitted || r.readable === false))) self.destroy();
      }
    }
  };
  if (!s.finalCalled && typeof self._final === "function" && !s.destroyed) {
    s.finalCalled = true;
    s.pendingcb++;
    tick(() => {
      s.pendingcb++;
      try {
        self._final!((err) => {
          s.pendingcb--;
          if (err) { errorOrDestroy(self, err); return; }
          s.pendingcb++;
          tick(finish);
        });
      } catch (e) { errorOrDestroy(self, e as Error); }
      s.pendingcb--;
    });
    return;
  }
  if (!s.prefinished && !s.finalCalled) { s.prefinished = true; self.emit("prefinish"); }
  s.pendingcb++;
  if (sync) tick(finish); else tick(finish);
}

// ---- destroying ----
function destroy<T extends Readable | Writable>(self: T, err?: Error | null, cb?: Cb): T {
  const r = (self as unknown as Any)[kR] as RState | undefined, w = (self as unknown as Any)[kW] as WState | undefined;
  const s = (w ?? r)!;
  if ((w?.destroyed ?? true) && (r?.destroyed ?? true)) {
    if (typeof cb === "function") cb();
    return self;
  }
  if (err) { if (w && !w.errored) w.errored = err; if (r && !r.errored) r.errored = err; }
  if (w) w.destroyed = true;
  if (r) r.destroyed = true;
  void s;
  const run = () => {
    self._destroy(err ?? null, (er) => {
      if (er) { if (w && !w.errored) w.errored = er; if (r && !r.errored) r.errored = er; }
      if (w) w.closed = true;
      if (r) r.closed = true;
      if (typeof cb === "function") cb(er);
      tick(() => {
        if (er && !((w?.closeEmitted ?? false) || (r?.closeEmitted ?? false))) {
          const emitted = (w as { errorEmitted?: boolean } | undefined)?.errorEmitted || (r as { errorEmitted?: boolean } | undefined)?.errorEmitted;
          if (!emitted) {
            if (w) (w as { errorEmitted?: boolean }).errorEmitted = true;
            if (r) (r as { errorEmitted?: boolean }).errorEmitted = true;
            self.emit("error", er);
          }
        }
        if ((w?.emitClose ?? true) && (r?.emitClose ?? true) && !(w?.closeEmitted || r?.closeEmitted)) {
          if (w) w.closeEmitted = true;
          if (r) r.closeEmitted = true;
          self.emit("close");
        }
      });
    });
  };
  if ((w && !w.constructed) || (r && !r.constructed)) self.once(kConstruct, run);
  else run();
  return self;
}
const kConstruct = Symbol("kConstruct");
function errorOrDestroy(self: Readable | Writable, err: Error, sync = false): void {
  void sync;
  const r = (self as unknown as Any)[kR] as RState | undefined, w = (self as unknown as Any)[kW] as WState | undefined;
  if (w?.destroyed || r?.destroyed) return;
  if (r?.autoDestroy !== false || w?.autoDestroy !== false) self.destroy(err);
  else self.emit("error", err);
}

// ---- the classes ----
interface WritableMembers {
  _writableState: WState;
  _write(chunk: unknown, enc: string, cb: Cb): void;
  _writev?(chunks: { chunk: unknown; encoding: string }[], cb: Cb): void;
  _final?(cb: Cb): void;
  _construct?: (cb: Cb) => void;
  _destroy(err: Error | null, cb: Cb): void;
  write(chunk: unknown, encoding?: string | Cb, cb?: Cb): boolean;
  end(chunk?: unknown, encoding?: string | Cb, cb?: Cb): this;
  cork(): void; uncork(): void; setDefaultEncoding(enc: string): this;
  destroy(err?: Error | null, cb?: Cb): this;
  readonly writable: boolean; readonly writableEnded: boolean; readonly writableFinished: boolean; readonly writableLength: number;
  readonly writableHighWaterMark: number; readonly writableObjectMode: boolean; readonly writableCorked: number; readonly writableNeedDrain: boolean;
  readonly destroyed: boolean;
}
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging -- see the interface below
class WritableClass extends StreamClass {
  constructor(opts?: WritableOptions) { super(opts as never); initWritable(this as unknown as Writable, opts); }
  get _writableState(): WState { return (this as unknown as Any)[kW] as WState; }
  get destroyed(): boolean { return this._writableState.destroyed; }
  set destroyed(v: boolean) { this._writableState.destroyed = v; }
  get closed(): boolean { return this._writableState.closed; }
  get errored(): Error | null { return this._writableState.errored; }
  static [Symbol.hasInstance](obj: unknown): boolean {
    if (this !== (Writable as unknown)) return Function.prototype[Symbol.hasInstance].call(this, obj);
    return Function.prototype[Symbol.hasInstance].call(WritableClass, obj) || (obj instanceof DuplexClass);
  }
}
// eslint-disable-next-line @typescript-eslint/no-empty-object-type, @typescript-eslint/no-unsafe-declaration-merging -- its methods are put on its prototype below
interface WritableClass extends WritableMembers {}
Object.assign(WritableClass.prototype, writableMethods);
for (const [k, get] of Object.entries(writableGetters)) Object.defineProperty(WritableClass.prototype, k, { get, configurable: true, enumerable: false });

// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging -- a duplex has the writable side's methods, put on its prototype below
interface DuplexClass extends WritableMembers { allowHalfOpen: boolean }
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging -- as above
class DuplexClass extends ReadableClass {
  constructor(opts?: DuplexOptions) {
    super(opts);
    initDuplex(this as unknown as Duplex, opts);
  }
  get _writableState(): WState { return (this as unknown as Any)[kW] as WState; }
  get destroyed(): boolean { return this._readableState.destroyed && this._writableState.destroyed; }
  set destroyed(v: boolean) { this._readableState.destroyed = v; this._writableState.destroyed = v; }
}
function initDuplex(self: Duplex, opts: DuplexOptions = {}): void {
  initWritable(self as unknown as Writable, opts, true);
  // (initReadable ran in the Readable constructor, but without the duplex options.)
  const r = self._readableState;
  r.objectMode = !!(opts.objectMode || opts.readableObjectMode);
  r.highWaterMark = opts.readableHighWaterMark ?? opts.highWaterMark ?? getDefaultHighWaterMark(r.objectMode);
  self.allowHalfOpen = opts.allowHalfOpen !== false;
  if (opts.readable === false) { r.readable = false; r.ended = true; r.endEmitted = true; }
  if (opts.writable === false) { self._writableState.writable = false; self._writableState.ending = true; self._writableState.ended = true; self._writableState.finished = true; }
  if (typeof self._construct === "function") construct(self as unknown as Readable);
}
for (const [k, v] of Object.entries(writableMethods)) if (k !== "destroy") (DuplexClass.prototype as unknown as Any)[k] = v;
for (const [k, get] of Object.entries(writableGetters)) Object.defineProperty(DuplexClass.prototype, k, { get, configurable: true, enumerable: false });

interface TransformOptions extends DuplexOptions {
  transform?(this: Transform, chunk: unknown, enc: string, cb: (err?: Error | null, data?: unknown) => void): void;
  flush?(this: Transform, cb: (err?: Error | null, data?: unknown) => void): void;
}
const kCallback = Symbol("kCallback");
class TransformClass extends DuplexClass {
  constructor(opts?: TransformOptions) {
    super(opts);
    initTransform(this as unknown as Transform, opts);
  }
  _transform(chunk: unknown, enc: string, cb: (err?: Error | null, data?: unknown) => void): void {
    void chunk; void enc; void cb;
    throw nodeError("ERR_METHOD_NOT_IMPLEMENTED", "The _transform() method is not implemented");
  }
  _flush?(cb: (err?: Error | null, data?: unknown) => void): void;
}
function initTransform(self: Transform, opts: TransformOptions = {}): void {
  const r = self._readableState;
  if (opts.readableHighWaterMark === undefined && opts.highWaterMark === undefined) r.highWaterMark = r.objectMode ? 16 : 64 * 1024;
  r.sync = false;
  if (typeof opts.transform === "function") self._transform = opts.transform;
  if (typeof opts.flush === "function") self._flush = opts.flush;
  const t = self as unknown as Any;
  t[kCallback] = null;
  self._final = function (this: Transform, cb: Cb) {
    if (typeof this._flush === "function" && !this.destroyed) {
      this._flush((er, data) => {
        if (er) { cb(er); return; }
        if (data !== null && data !== undefined) this.push(data);
        this.push(null);
        cb();
      });
    } else { this.push(null); cb(); }
  };
  self._write = function (this: Transform, chunk: unknown, enc: string, cb: Cb) {
    const rs = this._readableState;
    const len = rs.length;
    this._transform(chunk, enc, (err, val) => {
      if (err) { cb(err); return; }
      if (val !== null && val !== undefined) this.push(val);
      if (this._writableState.ended || len === rs.length || rs.length < rs.highWaterMark) cb();
      else t[kCallback] = cb;
    });
  };
  self._read = function () {
    const cb = t[kCallback] as Cb | null;
    if (cb) { t[kCallback] = null; cb(); }
  };
}
class PassThroughClass extends TransformClass {
  constructor(opts?: TransformOptions) { super(opts); }
  _transform(chunk: unknown, _enc: string, cb: (err?: Error | null, data?: unknown) => void): void { cb(null, chunk); }
}

export const Stream = callable(StreamClass, function (this: object, opts?: unknown) { EventEmitter.call(this, opts as never); });
export type Stream = StreamClass;
export const Readable = callable(ReadableClass, function (this: object, opts?: unknown) { EventEmitter.call(this, opts as never); initReadable(this as Readable, opts as ReadableOptions); });
export type Readable = ReadableClass;
export const Writable = callable(WritableClass, function (this: object, opts?: unknown) { EventEmitter.call(this, opts as never); initWritable(this as Writable, opts as WritableOptions); });
export type Writable = WritableClass;
export const Duplex = callable(DuplexClass, function (this: object, opts?: unknown) {
  EventEmitter.call(this, opts as never);
  initReadable(this as Readable, opts as ReadableOptions, true);
  initDuplex(this as Duplex, opts as DuplexOptions);
});
export type Duplex = DuplexClass;
export const Transform = callable(TransformClass, function (this: object, opts?: unknown) { Duplex.call(this, opts as never); initTransform(this as Transform, opts as TransformOptions); });
export type Transform = TransformClass;
export const PassThrough = callable(PassThroughClass, function (this: object, opts?: unknown) { Transform.call(this, opts as never); });
export type PassThrough = PassThroughClass;
// (A class made from Writable inherits this, and is asked the ordinary way: a stream is not an instance of every one of them.)
Object.defineProperty(Writable, Symbol.hasInstance, { value(this: unknown, obj: unknown): boolean {
  return this === Writable ? obj instanceof WritableClass || obj instanceof DuplexClass : (Function.prototype[Symbol.hasInstance].call(this as () => void, obj) as boolean);
} });
(Stream as unknown as Any).Stream = Stream;

// ---- helpers ----
type Any2 = Readable | Writable | Duplex;
const isReadableStream = (s: unknown): s is Readable => s instanceof ReadableClass;
const isWritableStream = (s: unknown): s is Writable => s instanceof WritableClass || s instanceof DuplexClass;

/** An HTTP message being sent (http.ts's OutgoingMessage): written to, but not a Writable. */
const isOutgoing = (s: unknown): s is Writable => s instanceof StreamClass && !isReadableStream(s) && !isWritableStream(s) && typeof (s as unknown as Any).writableFinished === "boolean";

/**
 * Calls `cb` once the stream has ended, finished, errored or closed early (ERR_STREAM_PREMATURE_CLOSE); a web stream, once
 * it has closed or failed (webfinished.ts). Returns a function that stops listening (which does nothing for a web stream, as Node's).
 */
export function finished(stream: Any2 | ReadableStream | WritableStream, opts: { readable?: boolean; writable?: boolean; error?: boolean; signal?: AbortSignal } | ((e?: Error | null) => void), cb?: (e?: Error | null) => void): () => void {
  if (typeof opts === "function") { cb = opts; opts = {}; }
  opts ??= {};
  if (typeof cb !== "function") throw argType("callback", "of type function", cb);
  let callback = cb;
  const { signal } = opts;
  if (signal) {
    // The first of the stream's end and the signal is the one told of.
    let over = false, stop = () => {};
    const abort = () => { if (over) return; over = true; stop(); cb!.call(stream, abortError(signal)); };
    if (signal.aborted) tick(abort); else signal.addEventListener("abort", abort, { once: true });
    callback = function (this: unknown, err?: Error | null) { if (over) return; over = true; signal.removeEventListener("abort", abort); cb!.call(this, err); };
    stop = watchEnd(stream, opts, callback);
    return () => { over = true; signal.removeEventListener("abort", abort); stop(); };
  }
  return watchEnd(stream, opts, callback);
}
function watchEnd(stream: Any2 | ReadableStream | WritableStream, opts: { readable?: boolean; writable?: boolean; error?: boolean }, callback: (this: unknown, e?: Error | null) => void): () => void {
  if (!(stream instanceof EventEmitter)) {
    if (!isWebReadable(stream) && !isWebWritable(stream)) {
      if (typeof (stream as Readable | null)?.on !== "function") throw argType("stream", "an instance of ReadableStream, WritableStream, or Stream", stream);
    } else {
      whenOver(stream, (err) => tick(() => callback.call(stream, err as Error | undefined)));
      return () => {};
    }
  }
  const outgoing = isOutgoing(stream);
  const readable = opts.readable ?? isReadableStream(stream);
  const writable = opts.writable ?? (outgoing || isWritableStream(stream));
  const r = (stream as unknown as Any)[kR] as RState | undefined, w = (stream as unknown as Any)[kW] as WState | undefined;
  let called = false;
  const done = (err?: Error | null) => { if (called) return; called = true; cleanup(); callback.call(stream, err ?? null); };
  let writableDone = !writable || !!w?.finished || (outgoing && stream.writableFinished), readableDone = !readable || !!r?.endEmitted;
  const onfinish = () => { writableDone = true; if (readableDone) done(); };
  const onend = () => { readableDone = true; if (writableDone) done(); };
  const onerror = (err: Error) => done(err);
  const onclose = () => {
    if ((readable && !readableDone) || (writable && !writableDone)) {
      const err = r?.errored ?? w?.errored;
      done(err ?? nodeError("ERR_STREAM_PREMATURE_CLOSE", "Premature close"));
    } else done();
  };
  stream.on("end", onend);
  stream.on("finish", onfinish);
  if ((opts as { error?: boolean }).error !== false) stream.on("error", onerror);
  stream.on("close", onclose);
  const cleanup = () => {
    stream.removeListener("end", onend);
    stream.removeListener("finish", onfinish);
    stream.removeListener("error", onerror);
    stream.removeListener("close", onclose);
  };
  if ((r?.closed || w?.closed || (outgoing && (stream as unknown as { closed?: boolean }).closed)) && !called) tick(onclose);
  else if (readableDone && writableDone) tick(() => done());
  return cleanup;
}

/** Pipes each stream into the next (a generator function or async iterable may stand for a stage), ending with `cb`. */
export function pipeline(...args: unknown[]): Any2 {
  const cb = typeof args[args.length - 1] === "function" ? (args.pop() as (e?: Error | null, v?: unknown) => void) : null;
  let streams = (args.length === 1 && Array.isArray(args[0]) ? args[0] : args) as unknown[];
  if (streams.length < 2) throw nodeError("ERR_MISSING_ARGS", 'The "streams" argument must be specified', TypeError);
  const lastGiven = streams[streams.length - 1];
  // A stage made by a function reads the stage before it itself, so nothing is piped into it.
  const fed = new Set<number>();
  const made: unknown[] = [];
  streams = streams.map((s, i) => made[i] = (() => {
    if (typeof s === "function") {
      fed.add(i);
      const prev = i === 0 ? undefined : made[i - 1];
      const out = (s as (src: unknown) => unknown)(prev);
      if (i === streams.length - 1 && out && typeof (out as Promise<unknown>).then === "function") return { promise: out };
      return Readable.from(out as AsyncIterable<unknown>);
    }
    // Web streams: by Node streams over them (a ReadableStream is read as any async iterable is, below).
    if (isWebTransform(s)) return duplexify({ readable: readableFromWeb(s.readable, { objectMode: true }), writable: writableFromWeb(s.writable, { objectMode: true }) });
    if (isWebWritable(s)) return writableFromWeb(s, { objectMode: true });
    if (!(s instanceof EventEmitter) && s && (typeof (s as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function" || typeof (s as Iterable<unknown>)[Symbol.iterator] === "function")) return Readable.from(s);
    return s;
  })());
  let error: Error | null = null, remaining = streams.length;
  const destroys: ((e: Error) => void)[] = [];
  const finish = (err?: Error | null) => {
    if (err && (!error || (error as { code?: string }).code === "ERR_STREAM_PREMATURE_CLOSE")) error = err;
    if (err) for (const d of destroys) d(err);
    if (--remaining === 0 || (err && remaining >= 0)) {
      if (err) remaining = -1;
      if (cb) { const e = error; tick(() => cb!(e)); }
    }
  };
  for (let i = 0; i < streams.length; i++) {
    const s = streams[i] as Any2 | { promise: Promise<unknown> };
    if ("promise" in s && !(s instanceof EventEmitter)) {
      (s.promise as Promise<unknown>).then(() => finish(), (e: Error) => finish(e));
      continue;
    }
    const stream = s as Any2;
    const isLast = i === streams.length - 1;
    finished(stream, { readable: !isLast || isReadableStream(stream) && !isWritableStream(stream), writable: i > 0 && (isWritableStream(stream) || isOutgoing(stream)) }, (err) => finish(err));
    destroys.push((e) => { if (!stream.destroyed) stream.destroy(e); });
    if (i > 0 && !fed.has(i)) (streams[i - 1] as Readable).pipe(stream as Writable);
  }
  return (isWebTransform(lastGiven) || isWebWritable(lastGiven) ? lastGiven : streams[streams.length - 1]) as Any2;
}

export function addAbortSignal(signal: AbortSignal, stream: Any2): Any2 {
  const abort = () => stream.destroy(abortError(signal));
  if (signal.aborted) abort(); else signal.addEventListener("abort", abort, { once: true });
  return stream;
}
export function isReadable(s: unknown): boolean { return isReadableStream(s) && s.readable; }
export function isWritable(s: unknown): boolean { return isWritableStream(s) && (s as Writable).writable; }
export function isErrored(s: unknown): boolean { const x = s as Any; return !!(((x[kR] as RState | undefined)?.errored) || ((x[kW] as WState | undefined)?.errored)); }
export function isDisturbed(s: unknown): boolean { return isReadableStream(s) && Readable.isDisturbed(s); }

export const promises = {
  pipeline: (...streams: unknown[]) => new Promise<void>((resolve, reject) => {
    const last = streams[streams.length - 1];
    const opts = last && typeof last === "object" && !(last instanceof EventEmitter) && !isWebWritable(last) && !isWebTransform(last) && !(Symbol.asyncIterator in last) && !(Symbol.iterator in last) ? (streams.pop() as { signal?: AbortSignal }) : null;
    const out = pipeline(...streams, (err?: Error | null) => (err ? reject(err) : resolve()));
    if (opts?.signal) addAbortSignal(opts.signal, out);
  }),
  finished: (stream: Any2 | ReadableStream | WritableStream, opts: { readable?: boolean; writable?: boolean; error?: boolean; signal?: AbortSignal; cleanup?: boolean } = {}) => new Promise<void>((resolve, reject) => {
    const cleanup = finished(stream, opts, (err) => { if (opts?.cleanup) cleanup(); if (err) reject(err); else resolve(); });
  }),
};

export function makeStream(): Record<string, unknown> {
  return Object.assign(Stream, {
    Readable, Writable, Duplex, Transform, PassThrough, Stream, pipeline, finished, addAbortSignal, promises, compose, duplexPair,
    isReadable, isWritable, isErrored, isDisturbed, getDefaultHighWaterMark, setDefaultHighWaterMark,
    _isUint8Array: (v: unknown) => v instanceof Uint8Array, _uint8ArrayToBuffer: (v: Uint8Array) => Buffer.from(v.buffer, v.byteOffset, v.byteLength),
  }) as unknown as Record<string, unknown>;
}

// ---- the newer helpers: Readable's operators, compose, the web stream bridges, Duplex.from, duplexPair ----
interface OpOptions { signal?: AbortSignal; concurrency?: number; highWaterMark?: number }
type MapFn = (chunk: unknown, o: { signal?: AbortSignal }) => unknown;
const abortError = (signal?: AbortSignal) => Object.assign(new Error("The operation was aborted", { cause: signal?.reason }), { name: "AbortError", code: "ABORT_ERR" });
function checkFn(fn: unknown): void {
  if (typeof fn !== "function") throw nodeError("ERR_INVALID_ARG_TYPE", `The "fn" argument must be of type function. Received ${fn === null ? "null" : typeof fn}`, TypeError);
}
const kSkip = Symbol("kSkip");
/** The chunks of `src` through `fn`, up to `concurrency` at once, in their order. */
async function* mapped(src: Readable, fn: MapFn, o: OpOptions = {}): AsyncGenerator<unknown> {
  const conc = Math.max(1, o.concurrency ?? 1), signal = o.signal;
  if (signal?.aborted) throw abortError(signal);
  const queue: Promise<unknown>[] = [];
  for await (const chunk of src) {
    if (signal?.aborted) throw abortError(signal);
    const p = Promise.resolve().then(() => fn(chunk, { signal }));
    p.catch(() => {});
    queue.push(p);
    if (queue.length >= conc) { const v = await queue.shift(); if (v !== kSkip) yield v; }
  }
  while (queue.length) { const v = await queue.shift(); if (v !== kSkip) yield v; }
}
const operator = (gen: AsyncIterable<unknown>, o?: OpOptions) => Readable.from(gen, { objectMode: true, highWaterMark: o?.highWaterMark ?? 1 });
const ops = {
  map(this: Readable, fn: MapFn, o?: OpOptions): Readable { checkFn(fn); return operator(mapped(this, fn, o), o); },
  filter(this: Readable, fn: MapFn, o?: OpOptions): Readable {
    checkFn(fn);
    return operator(mapped(this, async (c, x) => ((await fn(c, x)) ? c : kSkip), o), o);
  },
  flatMap(this: Readable, fn: MapFn, o?: OpOptions): Readable {
    checkFn(fn);
    const src = mapped(this, fn, o);
    return operator((async function* () { for await (const v of src) yield* v as AsyncIterable<unknown>; })(), o);
  },
  drop(this: Readable, n: number, o?: OpOptions): Readable {
    return operator((async function* (src: Readable) { let k = Number(n); for await (const c of src) { if (o?.signal?.aborted) throw abortError(o.signal); if (k-- <= 0) yield c; } })(this), o);
  },
  take(this: Readable, n: number, o?: OpOptions): Readable {
    return operator((async function* (src: Readable) {
      let k = Number(n);
      if (k <= 0) return;
      for await (const c of src) { if (o?.signal?.aborted) throw abortError(o.signal); yield c; if (--k <= 0) return; }
    })(this), o);
  },
  async forEach(this: Readable, fn: MapFn, o?: OpOptions): Promise<void> {
    checkFn(fn);
    for await (const v of mapped(this, async (c, x) => { await fn(c, x); return kSkip; }, o)) void v;
  },
  async toArray(this: Readable, o?: OpOptions): Promise<unknown[]> {
    const out: unknown[] = [];
    for await (const c of this) { if (o?.signal?.aborted) throw abortError(o.signal); out.push(c); }
    return out;
  },
  async some(this: Readable, fn: MapFn, o?: OpOptions): Promise<boolean> {
    checkFn(fn);
    for await (const v of mapped(this, async (c, x) => ((await fn(c, x)) ? true : kSkip), o)) { void v; this.destroy(); return true; }
    return false;
  },
  async every(this: Readable, fn: MapFn, o?: OpOptions): Promise<boolean> {
    checkFn(fn);
    for await (const v of mapped(this, async (c, x) => ((await fn(c, x)) ? kSkip : false), o)) { void v; this.destroy(); return false; }
    return true;
  },
  async find(this: Readable, fn: MapFn, o?: OpOptions): Promise<unknown> {
    checkFn(fn);
    for await (const v of mapped(this, async (c, x) => ((await fn(c, x)) ? c : kSkip), o)) { this.destroy(); return v; }
    return undefined;
  },
  async reduce(this: Readable, fn: (acc: unknown, c: unknown, o: { signal?: AbortSignal }) => unknown, ...rest: unknown[]): Promise<unknown> {
    checkFn(fn);
    const o = rest[1] as OpOptions | undefined;
    let has = rest.length > 0, acc = rest[0];
    for await (const c of this) {
      if (o?.signal?.aborted) throw abortError(o.signal);
      if (!has) { acc = c; has = true; continue; }
      acc = await fn(acc, c, { signal: o?.signal });
    }
    if (!has) throw nodeError("ERR_MISSING_ARGS", "Reduce of an empty stream requires an initial value", TypeError);
    return acc;
  },
  compose(this: Readable, stream: unknown, o?: { signal?: AbortSignal }): Duplex {
    const d = compose(this, stream);
    if (o?.signal) addAbortSignal(o.signal, d);
    return d;
  },
};
for (const [k, v] of Object.entries(ops)) Object.defineProperty(ReadableClass.prototype, k, { value: v, writable: true, configurable: true, enumerable: false });

/** A duplex that writes into `writable` and reads from `readable` (either may be missing). */
function duplexify(pair: { readable?: Readable | null; writable?: Writable | null }, objectMode = true): Duplex {
  const { readable, writable } = pair;
  let onDrain: Cb | null = null;
  const d: Duplex = new Duplex({
    objectMode,
    readable: !!readable, writable: !!writable,
    write(chunk, enc, cb) {
      if (writable!.write(chunk, enc)) cb(); else { onDrain = cb; writable!.once("drain", () => { const c = onDrain; onDrain = null; c?.(); }); }
    },
    final(cb) { writable!.end(); finished(writable!, { readable: false }, (err) => cb(err)); },
    read() { if (readable?.isPaused()) readable.resume(); },
    destroy(err, cb) {
      if (readable && !readable.destroyed) readable.destroy(err ?? undefined);
      if (writable && !writable.destroyed && writable !== (readable as unknown)) writable.destroy(err ?? undefined);
      cb(err);
    },
  } as DuplexOptions);
  if (readable) {
    readable.on("data", (c: unknown) => { if (!d.push(c)) readable.pause(); });
    readable.on("end", () => d.push(null));
    readable.on("error", (e: Error) => d.destroy(e));
  }
  if (writable && writable !== (readable as unknown)) writable.on("error", (e: Error) => d.destroy(e));
  return d;
}
function isNodeStream(s: unknown): s is Readable | Writable { return s instanceof EventEmitter && (isReadableStream(s) || isWritableStream(s) || typeof (s as { pipe?: unknown }).pipe === "function"); }
function duplexFrom(body: unknown): Duplex {
  if (body instanceof DuplexClass) return body as unknown as Duplex;
  if (isNodeStream(body)) return duplexify({ readable: isReadableStream(body) ? body : null, writable: isWritableStream(body) ? (body as Writable) : null });
  if (typeof ReadableStream !== "undefined" && body instanceof ReadableStream) return duplexify({ readable: readableFromWeb(body) });
  if (typeof WritableStream !== "undefined" && body instanceof WritableStream) return duplexify({ writable: writableFromWeb(body) });
  if (typeof Blob !== "undefined" && body instanceof Blob) return duplexify({ readable: readableFromWeb(body.stream() as ReadableStream) });
  if (typeof body === "function") {
    const input = new PassThrough({ objectMode: true });
    const result = (body as (src: AsyncIterable<unknown>, o: { signal?: AbortSignal }) => unknown)(input, {});
    if (result && typeof (result as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function") return duplexify({ writable: input, readable: from(result) });
    if (result && typeof (result as Promise<unknown>).then === "function") {
      const out = new Readable({ objectMode: true, read() {} });
      (result as Promise<unknown>).then((v) => { if (v !== null && v !== undefined) out.push(v); out.push(null); }, (e: Error) => out.destroy(e));
      return duplexify({ writable: input, readable: out });
    }
    throw nodeError("ERR_INVALID_RETURN_VALUE", "Expected an AsyncIterable or Promise to be returned from the \"body\" function", TypeError);
  }
  if (body && typeof (body as Promise<unknown>).then === "function") {
    const out = new Readable({ objectMode: true, read() {} });
    (body as Promise<unknown>).then((v) => { if (v !== null && v !== undefined) out.push(v); out.push(null); }, (e: Error) => out.destroy(e));
    return duplexify({ readable: out });
  }
  if (body && typeof body === "object" && ("readable" in body || "writable" in body)) {
    const o = body as { readable?: unknown; writable?: unknown };
    const r = o.readable === undefined ? null : isNodeStream(o.readable) ? (o.readable as Readable) : readableFromWeb(o.readable as ReadableStream);
    const w = o.writable === undefined ? null : isNodeStream(o.writable) ? (o.writable as Writable) : writableFromWeb(o.writable as WritableStream);
    return duplexify({ readable: r, writable: w });
  }
  if (body && (typeof (body as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function" || typeof (body as Iterable<unknown>)[Symbol.iterator] === "function" || typeof body === "string")) {
    return duplexify({ readable: from(body) });
  }
  throw nodeError("ERR_INVALID_ARG_TYPE", 'The "body" argument must be of type Blob, ReadableStream, WritableStream, Stream, Iterable, AsyncIterable, Function, {readable, writable} pair, or Promise.', TypeError);
}
/** One duplex for streams piped one into the next: written into the first, read from the last. */
export function compose(...streams: unknown[]): Duplex {
  if (streams.length === 0) throw nodeError("ERR_MISSING_ARGS", 'The "streams" argument must be specified', TypeError);
  if (streams.length === 1) return duplexFrom(streams[0]);
  const parts = streams.map((s, i) => (isNodeStream(s) ? s : i === 0 && typeof s !== "function" ? duplexFrom(s) : duplexFrom(s))) as (Readable | Writable)[];
  const first = parts[0]!, last = parts[parts.length - 1]!;
  const d = duplexify({ writable: isWritableStream(first) && (first as Writable).writable !== false ? (first as Writable) : null, readable: isReadableStream(last) ? (last as Readable) : null });
  pipeline(...(parts as unknown[]), (err?: Error | null) => { if (err) d.destroy(err); });
  return d;
}
/** Two connected duplexes: what is written to one is read from the other. */
export function duplexPair(options?: DuplexOptions): [Duplex, Duplex] {
  const make = (): Duplex => new Duplex({
    ...options,
    read() {},
    write(chunk, enc, cb) { (other(this as unknown as Duplex)).push(chunk, enc); cb(); },
    final(cb) { (other(this as unknown as Duplex)).push(null); cb(); },
  } as DuplexOptions);
  const a = make(), b = make();
  const other = (x: Duplex) => (x === a ? b : a);
  return [a, b];
}

function readableFromWeb(rs: ReadableStream, o: ReadableOptions = {}): Readable {
  const reader = rs.getReader();
  let reading = false;
  const r: Readable = new Readable({
    objectMode: o.objectMode, highWaterMark: o.highWaterMark, encoding: o.encoding, signal: o.signal,
    read() {
      if (reading) return;
      reading = true;
      reader.read().then(({ value, done }) => {
        reading = false;
        if (done) { r.push(null); return; }
        const v = !r.readableObjectMode && value instanceof Uint8Array ? Buffer.from(value.buffer as ArrayBuffer, value.byteOffset, value.byteLength) : value;
        if (r.push(v)) r.read(0);
      }, (e: Error) => { reading = false; r.destroy(e); });
    },
    destroy(err, cb) { reader.cancel(err ?? undefined).then(() => cb(err), () => cb(err)); },
  });
  return r;
}
function readableToWeb(r: Readable, o: { strategy?: QueuingStrategy } = {}): ReadableStream {
  let closed = false;
  return new ReadableStream({
    start(c) {
      r.on("data", (chunk: unknown) => {
        if (closed) return;
        c.enqueue(chunk instanceof Uint8Array ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength) : chunk);
        if ((c.desiredSize ?? 1) <= 0) r.pause();
      });
      r.once("end", () => { if (!closed) { closed = true; c.close(); } });
      r.once("error", (e: Error) => { if (!closed) { closed = true; c.error(e); } });
      r.pause();
    },
    pull() { r.resume(); },
    cancel(reason) { closed = true; r.destroy(reason instanceof Error ? reason : undefined); },
  }, o.strategy ?? { highWaterMark: r.readableHighWaterMark ?? 16 });
}
function writableFromWeb(ws: WritableStream, o: WritableOptions = {}): Writable {
  const writer = ws.getWriter();
  return new Writable({
    objectMode: o.objectMode, highWaterMark: o.highWaterMark, decodeStrings: o.decodeStrings, signal: o.signal,
    write(chunk, _enc, cb) { writer.write(chunk).then(() => cb(), (e: Error) => cb(e)); },
    final(cb) { writer.close().then(() => cb(), (e: Error) => cb(e)); },
    destroy(err, cb) { (err ? writer.abort(err) : Promise.resolve()).then(() => cb(err), () => cb(err)); },
  });
}
function writableToWeb(w: Writable): WritableStream {
  return new WritableStream({
    write(chunk) {
      return new Promise<void>((resolve, reject) => {
        const ok = w.write(chunk, (err) => { if (err) reject(err); });
        if (ok) resolve(); else w.once("drain", () => resolve());
      });
    },
    close() { return new Promise<void>((resolve, reject) => { w.end(); finished(w, { readable: false }, (e) => (e ? reject(e) : resolve())); }); },
    abort(reason) { w.destroy(reason instanceof Error ? reason : undefined); },
  });
}
Object.assign(Readable, { fromWeb: readableFromWeb, toWeb: readableToWeb });
Object.assign(Writable, { fromWeb: writableFromWeb, toWeb: writableToWeb });
Object.assign(Duplex, {
  from: duplexFrom,
  fromWeb: (pair: { readable: ReadableStream; writable: WritableStream }, o?: DuplexOptions) => duplexify({ readable: readableFromWeb(pair.readable, o), writable: writableFromWeb(pair.writable, o) }, !!o?.objectMode),
  toWeb: (d: Duplex) => ({ readable: readableToWeb(d as unknown as Readable), writable: writableToWeb(d as unknown as Writable) }),
});
