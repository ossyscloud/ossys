// node:zlib: the deflate, zlib and gzip formats and Brotli on code of our own (zlib/), in Node's
// three forms (synchronous, with a callback, as Transform streams), with Node's flush kinds, its errors, `crc32`, and
// the handle-level `_processChunk` that tar and npm's minizlib use.
import { nodeError, argType, outOfRange } from "../errors.ts";
import { loop } from "../loop.ts";
import { Buffer } from "./buffer.ts";
import { Transform } from "./stream.ts";
import { Deflater, Z_FINISH, Z_FULL_FLUSH, Z_NO_FLUSH, Z_SYNC_FLUSH } from "./zlib/deflate.ts";
import { Inflater, ZlibError } from "./zlib/inflate.ts";
import { BrotliDecoder } from "./zlib/brotli.ts";
import { BrotliEncoder, OP_FINISH, OP_FLUSH, OP_PROCESS } from "./zlib/brotli-encode.ts";

// ---- checksums ----
let CRC: Int32Array | null = null;
export function crc32(data: Uint8Array, value = 0): number {
  if (!CRC) {
    CRC = new Int32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; CRC[n] = c; }
  }
  const T = CRC;
  let c = ~value;
  for (let i = 0; i < data.length; i++) c = T[(c ^ data[i]!) & 255]! ^ (c >>> 8);
  return ~c >>> 0;
}
export function adler32(data: Uint8Array, value = 1): number {
  let a = value & 0xffff, b = value >>> 16;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 3800);
    for (; i < end; i++) { a += data[i]!; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---- constants ----
export const constants = Object.freeze({
  Z_NO_FLUSH: 0, Z_PARTIAL_FLUSH: 1, Z_SYNC_FLUSH: 2, Z_FULL_FLUSH: 3, Z_FINISH: 4, Z_BLOCK: 5,
  Z_OK: 0, Z_STREAM_END: 1, Z_NEED_DICT: 2, Z_ERRNO: -1, Z_STREAM_ERROR: -2, Z_DATA_ERROR: -3, Z_MEM_ERROR: -4, Z_BUF_ERROR: -5, Z_VERSION_ERROR: -6,
  Z_NO_COMPRESSION: 0, Z_BEST_SPEED: 1, Z_BEST_COMPRESSION: 9, Z_DEFAULT_COMPRESSION: -1,
  Z_FILTERED: 1, Z_HUFFMAN_ONLY: 2, Z_RLE: 3, Z_FIXED: 4, Z_DEFAULT_STRATEGY: 0, ZLIB_VERNUM: 4865,
  DEFLATE: 1, INFLATE: 2, GZIP: 3, GUNZIP: 4, DEFLATERAW: 5, INFLATERAW: 6, UNZIP: 7, BROTLI_DECODE: 8, BROTLI_ENCODE: 9,
  Z_MIN_WINDOWBITS: 8, Z_MAX_WINDOWBITS: 15, Z_DEFAULT_WINDOWBITS: 15, Z_MIN_CHUNK: 64, Z_MAX_CHUNK: Infinity, Z_DEFAULT_CHUNK: 16384,
  Z_MIN_MEMLEVEL: 1, Z_MAX_MEMLEVEL: 9, Z_DEFAULT_MEMLEVEL: 8, Z_MIN_LEVEL: -1, Z_MAX_LEVEL: 9, Z_DEFAULT_LEVEL: -1,
  BROTLI_OPERATION_PROCESS: 0, BROTLI_OPERATION_FLUSH: 1, BROTLI_OPERATION_FINISH: 2, BROTLI_OPERATION_EMIT_METADATA: 3,
  BROTLI_PARAM_MODE: 0, BROTLI_MODE_GENERIC: 0, BROTLI_MODE_TEXT: 1, BROTLI_MODE_FONT: 2, BROTLI_DEFAULT_MODE: 0,
  BROTLI_PARAM_QUALITY: 1, BROTLI_MIN_QUALITY: 0, BROTLI_MAX_QUALITY: 11, BROTLI_DEFAULT_QUALITY: 11,
  BROTLI_PARAM_LGWIN: 2, BROTLI_MIN_WINDOW_BITS: 10, BROTLI_MAX_WINDOW_BITS: 24, BROTLI_LARGE_MAX_WINDOW_BITS: 30, BROTLI_DEFAULT_WINDOW: 22,
  BROTLI_PARAM_LGBLOCK: 3, BROTLI_MIN_INPUT_BLOCK_BITS: 16, BROTLI_MAX_INPUT_BLOCK_BITS: 24,
  BROTLI_PARAM_DISABLE_LITERAL_CONTEXT_MODELING: 4, BROTLI_PARAM_SIZE_HINT: 5, BROTLI_PARAM_LARGE_WINDOW: 6, BROTLI_PARAM_NPOSTFIX: 7, BROTLI_PARAM_NDIRECT: 8,
  BROTLI_DECODER_RESULT_ERROR: 0, BROTLI_DECODER_RESULT_SUCCESS: 1, BROTLI_DECODER_RESULT_NEEDS_MORE_INPUT: 2, BROTLI_DECODER_RESULT_NEEDS_MORE_OUTPUT: 3,
  BROTLI_DECODER_PARAM_DISABLE_RING_BUFFER_REALLOCATION: 0, BROTLI_DECODER_PARAM_LARGE_WINDOW: 1,
  BROTLI_DECODER_NO_ERROR: 0, BROTLI_DECODER_SUCCESS: 1, BROTLI_DECODER_NEEDS_MORE_INPUT: 2, BROTLI_DECODER_NEEDS_MORE_OUTPUT: 3,
  BROTLI_DECODER_ERROR_FORMAT_EXUBERANT_NIBBLE: -1, BROTLI_DECODER_ERROR_FORMAT_RESERVED: -2, BROTLI_DECODER_ERROR_FORMAT_EXUBERANT_META_NIBBLE: -3,
  BROTLI_DECODER_ERROR_FORMAT_SIMPLE_HUFFMAN_ALPHABET: -4, BROTLI_DECODER_ERROR_FORMAT_SIMPLE_HUFFMAN_SAME: -5, BROTLI_DECODER_ERROR_FORMAT_CL_SPACE: -6,
  BROTLI_DECODER_ERROR_FORMAT_HUFFMAN_SPACE: -7, BROTLI_DECODER_ERROR_FORMAT_CONTEXT_MAP_REPEAT: -8, BROTLI_DECODER_ERROR_FORMAT_BLOCK_LENGTH_1: -9,
  BROTLI_DECODER_ERROR_FORMAT_BLOCK_LENGTH_2: -10, BROTLI_DECODER_ERROR_FORMAT_TRANSFORM: -11, BROTLI_DECODER_ERROR_FORMAT_DICTIONARY: -12,
  BROTLI_DECODER_ERROR_FORMAT_WINDOW_BITS: -13, BROTLI_DECODER_ERROR_FORMAT_PADDING_1: -14, BROTLI_DECODER_ERROR_FORMAT_PADDING_2: -15,
  BROTLI_DECODER_ERROR_FORMAT_DISTANCE: -16, BROTLI_DECODER_ERROR_DICTIONARY_NOT_SET: -19, BROTLI_DECODER_ERROR_INVALID_ARGUMENTS: -20,
  BROTLI_DECODER_ERROR_ALLOC_CONTEXT_MODES: -21, BROTLI_DECODER_ERROR_ALLOC_TREE_GROUPS: -22, BROTLI_DECODER_ERROR_ALLOC_CONTEXT_MAP: -25,
  BROTLI_DECODER_ERROR_ALLOC_RING_BUFFER_1: -26, BROTLI_DECODER_ERROR_ALLOC_RING_BUFFER_2: -27, BROTLI_DECODER_ERROR_ALLOC_BLOCK_TYPE_TREES: -30,
  BROTLI_DECODER_ERROR_UNREACHABLE: -31,
});
const C = constants;
const CODES: Record<string, string | number> = { Z_OK: 0, Z_STREAM_END: 1, Z_NEED_DICT: 2, Z_ERRNO: -1, Z_STREAM_ERROR: -2, Z_DATA_ERROR: -3, Z_MEM_ERROR: -4, Z_BUF_ERROR: -5, Z_VERSION_ERROR: -6 };
for (const [k, v] of Object.entries({ ...CODES })) CODES[String(v)] = k;

// ---- engines: bytes in, bytes out, with a flush kind ----
interface Engine { push(data: Uint8Array, flush: number): Uint8Array[]; params?(level: number, strategy: number): Uint8Array[] }
interface Options {
  flush?: number; finishFlush?: number; chunkSize?: number; windowBits?: number; level?: number; memLevel?: number; strategy?: number;
  dictionary?: ArrayBufferView | ArrayBuffer; info?: boolean; maxOutputLength?: number; params?: Record<number, number>;
}
type Format = "zlib" | "gzip" | "raw";
const eof = () => new ZlibError("unexpected end of file", -5, "Z_BUF_ERROR");

class DeflateEngine implements Engine {
  readonly #d: Deflater;
  readonly #format: Format;
  #started = false;
  #sum: number;
  #size = 0;
  #dictId: number | null = null;
  readonly #level: number;
  constructor(format: Format, o: Options) {
    const wb = o.windowBits ?? 15;
    this.#level = o.level ?? -1;
    this.#d = new Deflater(o.level ?? -1, format === "gzip" || wb === 0 ? 15 : Math.max(9, Math.abs(wb)), o.strategy ?? 0);
    this.#format = format;
    this.#sum = format === "gzip" ? 0 : 1;
    if (o.dictionary && format !== "gzip") {
      const dict = bytes(o.dictionary);
      this.#d.setDictionary(dict);
      this.#dictId = adler32(dict);
    }
  }
  #head(): Uint8Array {
    this.#started = true;
    if (this.#format === "gzip") return Uint8Array.of(0x1f, 0x8b, 8, 0, 0, 0, 0, 0, this.#level === 9 ? 2 : this.#level === 1 ? 4 : 0, 3);
    if (this.#format === "raw") return new Uint8Array(0);
    const lv = this.#level < 0 ? 6 : this.#level;
    const cmf = 0x78, flevel = lv < 2 ? 0 : lv < 6 ? 1 : lv === 6 ? 2 : 3;
    let flg = (flevel << 6) | (this.#dictId !== null ? 0x20 : 0);
    flg += 31 - ((cmf * 256 + flg) % 31);
    const h = [cmf, flg];
    if (this.#dictId !== null) h.push(this.#dictId >>> 24, (this.#dictId >>> 16) & 255, (this.#dictId >>> 8) & 255, this.#dictId & 255);
    return Uint8Array.from(h);
  }
  push(data: Uint8Array, flush: number): Uint8Array[] {
    const out: Uint8Array[] = [];
    if (this.#d.ended) return out;
    if (!this.#started) out.push(this.#head());
    if (this.#format === "gzip") this.#sum = crc32(data, this.#sum);
    else if (this.#format === "zlib") this.#sum = adler32(data, this.#sum);
    this.#size += data.length;
    out.push(this.#d.push(data, flush === C.Z_PARTIAL_FLUSH ? Z_SYNC_FLUSH : flush));
    if (flush === Z_FINISH) {
      const s = this.#sum;
      if (this.#format === "gzip") { const n = this.#size; out.push(Uint8Array.of(s, s >>> 8, s >>> 16, s >>> 24, n, n >>> 8, n >>> 16, n >>> 24)); }
      else if (this.#format === "zlib") out.push(Uint8Array.of(s >>> 24, s >>> 16, s >>> 8, s));
    }
    return out.filter((b) => b.length > 0);
  }
  params(level: number, strategy: number): Uint8Array[] {
    const out: Uint8Array[] = [];
    if (!this.#started) out.push(this.#head());
    out.push(this.#d.params(level, strategy));
    return out.filter((b) => b.length > 0);
  }
}

class InflateEngine implements Engine {
  #fmt: Format | null;
  #state: "head" | "body" | "trailer" | "between" | "end" = "head";
  #pending = new Uint8Array(0);
  #inf: Inflater | null = null;
  #sum = 0;
  #size = 0;
  readonly #dict: Uint8Array | null;
  readonly #limit: number;
  constructor(format: Format | "auto", o: Options) {
    const wb = o.windowBits ?? 0;
    // windowBits says the format too, as zlib's does: 16 + n gzip, 32 + n either.
    this.#fmt = format === "auto" || wb >= 32 ? null : wb >= 16 ? "gzip" : format;
    this.#dict = o.dictionary ? bytes(o.dictionary) : null;
    this.#limit = Math.max(o.chunkSize ?? 16384, 1 << 16);
    if (this.#fmt === "raw") this.#body();
  }
  #body(): void {
    this.#inf = new Inflater();
    if (this.#dict && this.#fmt === "raw") this.#inf.setDictionary(this.#dict);
    this.#sum = this.#fmt === "gzip" ? 0 : 1;
    this.#size = 0;
    this.#state = "body";
    this.#inf.push(this.#pending);
    this.#pending = new Uint8Array(0);
  }
  #take(n: number): Uint8Array | null {
    if (this.#pending.length < n) return null;
    const b = this.#pending.subarray(0, n);
    this.#pending = this.#pending.subarray(n);
    return b;
  }
  #header(): boolean {
    const p = this.#pending;
    if (this.#fmt === null) {
      if (p.length < 2) return false;
      this.#fmt = p[0] === 0x1f && p[1] === 0x8b ? "gzip" : "zlib";
    }
    if (this.#fmt === "zlib") {
      if (p.length < 2) return false;
      const cmf = p[0]!, flg = p[1]!;
      if ((cmf & 15) !== 8 || ((cmf << 8) | flg) % 31 !== 0) throw new ZlibError("incorrect header check");
      if ((cmf >> 4) > 7) throw new ZlibError("invalid window size");
      if (flg & 0x20) {
        if (p.length < 6) return false;
        const id = ((p[2]! << 24) | (p[3]! << 16) | (p[4]! << 8) | p[5]!) >>> 0;
        if (!this.#dict) throw new ZlibError("Missing dictionary", 2, "Z_NEED_DICT");
        if (adler32(this.#dict) !== id) throw new ZlibError("Bad dictionary", -3, "Z_DATA_ERROR");
        this.#take(6);
        this.#body();
        this.#inf!.setDictionary(this.#dict);
        return true;
      }
      this.#take(2);
      this.#body();
      return true;
    }
    // gzip
    if (p.length < 10) return false;
    if (p[0] !== 0x1f || p[1] !== 0x8b) throw new ZlibError("incorrect header check");
    if (p[2] !== 8) throw new ZlibError("unknown compression method");
    const flags = p[3]!;
    let at = 10;
    if (flags & 4) { if (p.length < at + 2) return false; at += 2 + (p[at]! | (p[at + 1]! << 8)); }
    for (const bit of [8, 16]) if (flags & bit) { while (at < p.length && p[at] !== 0) at++; if (at >= p.length) return false; at++; }
    if (flags & 2) at += 2;
    if (p.length < at) return false;
    this.#take(at);
    this.#body();
    return true;
  }
  push(data: Uint8Array, flush: number): Uint8Array[] {
    const out: Uint8Array[] = [];
    if (data.length) {
      if (this.#state === "body") this.#inf!.push(data);
      else { const n = new Uint8Array(this.#pending.length + data.length); n.set(this.#pending); n.set(data, this.#pending.length); this.#pending = n; }
    }
    for (;;) {
      if (this.#state === "end") break;
      if (this.#state === "between") {
        if (this.#pending.length === 0 || (this.#pending.length === 1 && this.#pending[0] === 0x1f)) break;
        if (this.#pending[0] === 0x1f && this.#pending[1] === 0x8b) { this.#state = "head"; continue; }
        this.#state = "end";
        break;
      }
      if (this.#state === "head") { if (!this.#header()) break; continue; }
      if (this.#state === "body") {
        const inf = this.#inf!;
        const done = inf.run(this.#limit);
        const chunk = inf.take();
        if (chunk.length) {
          out.push(chunk);
          this.#size += chunk.length;
          if (this.#fmt === "gzip") this.#sum = crc32(chunk, this.#sum); else if (this.#fmt === "zlib") this.#sum = adler32(chunk, this.#sum);
        }
        if (!done) {
          // Stopped with as much as a chunk holds: go on; else it wants more input.
          if (chunk.length >= this.#limit) continue;
          break;
        }
        this.#pending = new Uint8Array(inf.rest());
        this.#inf = null;
        this.#state = this.#fmt === "raw" ? "end" : "trailer";
        continue;
      }
      if (this.#state === "trailer") {
        if (this.#fmt === "zlib") {
          const t = this.#take(4);
          if (!t) break;
          if ((((t[0]! << 24) | (t[1]! << 16) | (t[2]! << 8) | t[3]!) >>> 0) !== this.#sum) throw new ZlibError("incorrect data check");
          this.#state = "end";
        } else {
          const t = this.#take(8);
          if (!t) break;
          if (((t[0]! | (t[1]! << 8) | (t[2]! << 16) | (t[3]! << 24)) >>> 0) !== this.#sum) throw new ZlibError("incorrect data check");
          if (((t[4]! | (t[5]! << 8) | (t[6]! << 16) | (t[7]! << 24)) >>> 0) !== (this.#size >>> 0)) throw new ZlibError("incorrect length check");
          this.#state = "between";
        }
      }
    }
    if (flush === Z_FINISH && this.#state !== "end" && this.#state !== "between") throw eof();
    return out;
  }
}

class BrotliEngine implements Engine {
  readonly #dec: BrotliDecoder | null = null;
  readonly #enc: BrotliEncoder | null = null;
  constructor(decode: boolean, o: Options) {
    if (decode) { this.#dec = new BrotliDecoder(); return; }
    const p = o.params ?? {};
    const get = (k: number, lo: number, hi: number, d: number) => {
      const v = p[k];
      if (v === undefined) return d;
      if (typeof v !== "number" || !Number.isInteger(v) || v < lo || v > hi) throw nodeError("ERR_ZLIB_INITIALIZATION_FAILED", "Initialization failed");
      return v;
    };
    for (const k of Object.keys(p)) {
      const n = Number(k);
      if (!(n >= 0 && n <= 8)) throw nodeError("ERR_BROTLI_INVALID_PARAM", `${k} is not a valid Brotli parameter`, RangeError);
    }
    if (p[C.BROTLI_PARAM_LARGE_WINDOW]) throw nodeError("ERR_ZLIB_INITIALIZATION_FAILED", "Initialization failed");
    this.#enc = new BrotliEncoder({
      quality: get(C.BROTLI_PARAM_QUALITY, 0, 11, 11),
      lgwin: get(C.BROTLI_PARAM_LGWIN, 10, 24, 22),
      mode: get(C.BROTLI_PARAM_MODE, 0, 2, 0),
      lgblock: get(C.BROTLI_PARAM_LGBLOCK, 0, 24, 0),
      sizeHint: get(C.BROTLI_PARAM_SIZE_HINT, 0, 2 ** 32 - 1, 0),
      disableLiteralContext: !!get(C.BROTLI_PARAM_DISABLE_LITERAL_CONTEXT_MODELING, 0, 1, 0),
    });
  }
  push(data: Uint8Array, flush: number): Uint8Array[] {
    const dec = this.#dec;
    if (dec) {
      const out = dec.push(data);
      if (flush === Z_FINISH && !dec.done) throw new ZlibError("unexpected end of file", -5, "Z_BUF_ERROR");
      return out;
    }
    return this.#enc!.push(data, flush === Z_FINISH ? OP_FINISH : flush === Z_NO_FLUSH ? OP_PROCESS : OP_FLUSH);
  }
}

const bytes = (v: ArrayBufferView | ArrayBuffer): Uint8Array => (v instanceof ArrayBuffer ? new Uint8Array(v) : new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
function input(v: unknown): Uint8Array {
  if (typeof v === "string") return Buffer.from(v);
  if (ArrayBuffer.isView(v)) return bytes(v);
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  throw argType("buffer", "of type string or an instance of Buffer, TypedArray, DataView, or ArrayBuffer", v);
}
function checkOptions(o: Options): void {
  const range = (k: keyof Options, lo: number, hi: number) => {
    const v = o[k];
    if (v === undefined) return;
    if (typeof v !== "number" || Number.isNaN(v)) throw argType(`options.${k}`, "of type number", v);
    if (v < lo || v > hi) throw outOfRange(`options.${k}`, `>= ${lo} and <= ${hi}`, v);
  };
  range("level", -1, 9); range("memLevel", 1, 9); range("strategy", 0, 4); range("chunkSize", 64, Infinity);
  if (o.windowBits !== undefined && o.windowBits !== 0) range("windowBits", 8, 47);
}

// ---- the streams ----
const kFlushFlag = Symbol("kFlushFlag");
const kEngine = Symbol("engine");
const MODES = ["", "Deflate", "Inflate", "Gzip", "Gunzip", "DeflateRaw", "InflateRaw", "Unzip", "BrotliDecompress", "BrotliCompress"];
function makeEngine(mode: number, o: Options): Engine {
  switch (mode) {
    case C.DEFLATE: return new DeflateEngine("zlib", o);
    case C.GZIP: return new DeflateEngine("gzip", o);
    case C.DEFLATERAW: return new DeflateEngine("raw", o);
    case C.INFLATE: return new InflateEngine("zlib", o);
    case C.GUNZIP: return new InflateEngine("gzip", o);
    case C.INFLATERAW: return new InflateEngine("raw", o);
    case C.UNZIP: return new InflateEngine("auto", o);
    case C.BROTLI_DECODE: return new BrotliEngine(true, o);
    default: return new BrotliEngine(false, o);
  }
}
type Cb = (err?: Error | null) => void;
export class ZlibBase extends Transform {
  readonly _mode: number;
  readonly _opts: Options;
  [kEngine]: Engine;
  bytesWritten = 0;
  _defaultFlushFlag: number;
  _finishFlushFlag: number;
  _defaultFullFlushFlag: number;
  _maxOutputLength: number;
  _handle: { close(): void; reset(): void } | null;
  constructor(mode: number, opts?: Options) {
    const o = opts ?? {};
    checkOptions(o);
    const brotli = mode >= C.BROTLI_DECODE;
    super({ ...o, autoDestroy: true, writableHighWaterMark: o.chunkSize, readableHighWaterMark: o.chunkSize } as never);
    this._mode = mode;
    this._opts = o;
    this._defaultFlushFlag = o.flush ?? (brotli ? C.BROTLI_OPERATION_PROCESS : Z_NO_FLUSH);
    this._finishFlushFlag = o.finishFlush ?? (brotli ? C.BROTLI_OPERATION_FINISH : Z_FINISH);
    this._defaultFullFlushFlag = brotli ? C.BROTLI_OPERATION_FLUSH : Z_FULL_FLUSH;
    this._maxOutputLength = o.maxOutputLength ?? 2 ** 32;
    this[kEngine] = makeEngine(mode, o);
    this._handle = { close: () => {}, reset: () => this.reset() };
  }
  get bytesRead(): number { return this.bytesWritten; }
  get _closed(): boolean { return this._handle === null; }
  /** A brotli flush kind as zlib's, so one engine interface serves both. */
  #flag(f: number): number {
    if (this._mode < C.BROTLI_DECODE) return f;
    return f === C.BROTLI_OPERATION_FINISH ? Z_FINISH : f === C.BROTLI_OPERATION_FLUSH ? Z_SYNC_FLUSH : Z_NO_FLUSH;
  }
  #run(chunk: Uint8Array, flush: number): Uint8Array[] {
    if (!this._handle) throw nodeError("ERR_ZLIB_BINDING_CLOSED", "zlib binding closed");
    const out = this[kEngine].push(chunk, this.#flag(flush));
    this.bytesWritten += chunk.length;
    return out;
  }
  /** Node's handle-level call: the output of one chunk at once (with no callback), as one Buffer. */
  _processChunk(chunk: Uint8Array, flushFlag: number, cb?: Cb): Buffer | undefined {
    if (typeof cb === "function") { this._transform(chunk, "", cb, flushFlag); return undefined; }
    const out = this.#run(input(chunk), flushFlag).map((b) => Buffer.from(b.buffer as ArrayBuffer, b.byteOffset, b.length));
    const n = out.reduce((s, b) => s + b.length, 0);
    if (n > this._maxOutputLength) throw nodeError("ERR_BUFFER_TOO_LARGE", `Cannot create a Buffer larger than ${this._maxOutputLength} bytes`, RangeError);
    // Through Buffer.concat as Node does (minizlib replaces it for the call, to have the pieces).
    return Buffer.concat(out, n) as Buffer;
  }
  _transform(chunk: Uint8Array, _enc: string, cb: Cb, flag?: number): void {
    let f = flag ?? (chunk as { [kFlushFlag]?: number })[kFlushFlag] ?? this._defaultFlushFlag;
    // The last chunk written before end() is finished with it, as Node does.
    if (this.writableEnded && this.writableLength === chunk.length && flag === undefined && (chunk as { [kFlushFlag]?: number })[kFlushFlag] === undefined) f = this._finishFlushFlag;
    let out: Uint8Array[];
    try { out = this.#run(chunk, f); } catch (e) { cb(e as Error); return; }
    for (const b of out) this.push(Buffer.from(b.buffer as ArrayBuffer, b.byteOffset, b.length));
    cb();
  }
  _flush(cb: Cb): void { this._transform(Buffer.alloc(0) as unknown as Uint8Array, "", cb, this._finishFlushFlag); }
  flush(kind?: number | Cb, cb?: Cb): void {
    if (typeof kind === "function" || kind === undefined) { cb = kind as Cb | undefined; kind = this._defaultFullFlushFlag; }
    if (this.writableFinished) { if (cb) loop.nextTick(cb as never, []); return; }
    if (this.writableEnded) { if (cb) this.once("end", cb); return; }
    const marker = Buffer.alloc(0) as unknown as Uint8Array & { [kFlushFlag]?: number };
    marker[kFlushFlag] = kind;
    this.write(marker, "", cb);
  }
  params(level: number, strategy: number, cb?: Cb): void {
    const e = this[kEngine];
    if (!e.params) throw nodeError("ERR_OSSYS_NOT_SUPPORTED", "params() is only for deflate streams");
    for (const b of e.params(level, strategy)) this.push(Buffer.from(b.buffer as ArrayBuffer, b.byteOffset, b.length));
    if (cb) loop.nextTick(cb as never, []);
  }
  reset(): void { this[kEngine] = makeEngine(this._mode, this._opts); }
  close(cb?: Cb): void {
    if (cb) this.once("close", cb);
    this._handle = null;
    this.destroy();
  }
  _destroy(err: Error | null, cb: Cb): void { this._handle = null; cb(err); }
}
function streamClass(mode: number): new (o?: Options) => ZlibBase {
  const name = MODES[mode]!;
  const K = { [name]: class extends ZlibBase { constructor(o?: Options) { super(mode, o); } } }[name]!;
  return K as unknown as new (o?: Options) => ZlibBase;
}

/** The whole of `buffer` through a new stream's engine, as one Buffer (the Sync forms). */
function convert(mode: number, buffer: unknown, opts: Options = {}): Buffer | { buffer: Buffer; engine: ZlibBase } {
  const z = new (streamClass(mode))(opts);
  const out = z._processChunk(input(buffer), z._finishFlushFlag)!;
  z.close();
  return opts.info ? { buffer: out, engine: z } : out;
}

export function makeZlib(): Record<string, unknown> {
  const m: Record<string, unknown> = { constants, codes: Object.freeze(CODES), crc32: (data: unknown, value = 0) => {
    if (typeof value !== "number") throw argType("value", "of type number", value);
    return crc32(input(data), value);
  } };
  for (const mode of [C.DEFLATE, C.INFLATE, C.GZIP, C.GUNZIP, C.DEFLATERAW, C.INFLATERAW, C.UNZIP, C.BROTLI_DECODE, C.BROTLI_ENCODE]) {
    const name = MODES[mode]!;
    const K = streamClass(mode);
    const fn = name[0]!.toLowerCase() + name.slice(1);
    m[name] = K;
    m[`create${name}`] = (o?: Options) => new K(o);
    m[`${fn}Sync`] = (buf: unknown, o?: Options) => convert(mode, buf, o);
    m[fn] = (buf: unknown, o?: Options | ((e: Error | null, r?: Buffer) => void), cb?: (e: Error | null, r?: Buffer) => void) => {
      if (typeof o === "function") { cb = o; o = {}; }
      if (typeof cb !== "function") throw argType("callback", "of type function", cb);
      let r: unknown, err: Error | null = null;
      try { r = convert(mode, buf, o); } catch (e) { err = e as Error; }
      loop.defer(() => (err ? cb!(err) : cb!(null, r as Buffer)));
    };
  }
  // zstd (Node 23.8 and later): not here.
  const noZstd = () => { throw nodeError("ERR_OSSYS_NOT_SUPPORTED", "zstd is not available in OSSys's Node"); };
  Object.assign(m, { zstdCompress: noZstd, zstdCompressSync: noZstd, zstdDecompress: noZstd, zstdDecompressSync: noZstd, createZstdCompress: noZstd, createZstdDecompress: noZstd });
  // The classes as the old names Node still has.
  return m;
}
void Z_SYNC_FLUSH;
