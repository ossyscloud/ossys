// node:buffer: Buffer is a Uint8Array with Node's methods (encodings utf8, utf16le, latin1, ascii, hex, base64 and
// base64url; reads and writes of integers and floats; slices that share memory). As in Node, `Buffer` is a function
// whose prototype is a Uint8Array subclass's, so that `Buffer(n)` still works and typed array methods that make a
// new array (subarray, map, filter) make Buffers.
import { argType, nodeError, outOfRange } from "../errors.ts";

const utf8Enc = new TextEncoder();
const utf8Dec = new TextDecoder("utf-8");
export const kMaxLength = 2 ** 32;
export const kStringMaxLength = 2 ** 29 - 24;
export const INSPECT_MAX_BYTES = 50;

type Encoding = "utf8" | "utf16le" | "latin1" | "ascii" | "hex" | "base64" | "base64url";
const ENCODINGS: Record<string, Encoding> = {
  utf8: "utf8", "utf-8": "utf8", ucs2: "utf16le", "ucs-2": "utf16le", utf16le: "utf16le", "utf-16le": "utf16le",
  latin1: "latin1", binary: "latin1", ascii: "ascii", hex: "hex", base64: "base64", base64url: "base64url",
};
export function normEncoding(enc: unknown): Encoding | undefined {
  if (enc === undefined || enc === null || enc === "") return "utf8";
  if (typeof enc !== "string") return undefined;
  return ENCODINGS[enc] ?? ENCODINGS[enc.toLowerCase()];
}
function encodingOf(enc: unknown): Encoding {
  const e = normEncoding(enc);
  if (!e) throw nodeError("ERR_UNKNOWN_ENCODING", `Unknown encoding: ${String(enc)}`, TypeError);
  return e;
}

// ---- encodings ----

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64_VALUE = new Int8Array(256).fill(-1);
for (let i = 0; i < 64; i++) { B64_VALUE[B64.charCodeAt(i)] = i; B64_VALUE[B64URL.charCodeAt(i)] = i; }

function base64Encode(b: Uint8Array, url: boolean): string {
  const table = url ? B64URL : B64;
  let out = "";
  let i = 0;
  for (; i + 2 < b.length; i += 3) {
    const n = (b[i]! << 16) | (b[i + 1]! << 8) | b[i + 2]!;
    out += table[n >> 18]! + table[(n >> 12) & 63]! + table[(n >> 6) & 63]! + table[n & 63]!;
  }
  if (i < b.length) {
    const n = (b[i]! << 16) | ((b[i + 1] ?? 0) << 8);
    out += table[n >> 18]! + table[(n >> 12) & 63]!;
    if (i + 1 < b.length) out += table[(n >> 6) & 63]!;
    if (!url) out += i + 1 < b.length ? "=" : "==";
  }
  return out;
}
/** As Node decodes base64 (either alphabet): characters outside it are skipped, and it stops at the first "=". */
function base64Decode(s: string): Uint8Array {
  const out = new Uint8Array(Math.ceil((s.length * 3) / 4));
  let n = 0, bits = 0, acc = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 61) break;
    const v = c < 256 ? B64_VALUE[c]! : -1;
    if (v < 0) continue;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) { bits -= 8; out[n++] = (acc >> bits) & 255; }
  }
  return out.subarray(0, n);
}
function base64Length(s: string): number {
  let n = s.length;
  while (n > 0 && s.charCodeAt(n - 1) === 61) n--;
  return Math.floor((n * 3) / 4);
}
function hexDecode(s: string): Uint8Array {
  const out = new Uint8Array(s.length >>> 1);
  let n = 0;
  for (; n < out.length; n++) {
    const v = parseInt(s.slice(n * 2, n * 2 + 2), 16);
    if (Number.isNaN(v) || !/^[0-9a-fA-F]{2}$/.test(s.slice(n * 2, n * 2 + 2))) break;
    out[n] = v;
  }
  return out.subarray(0, n);
}
const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

export function encodeText(s: string, enc: unknown = "utf8"): Uint8Array {
  switch (encodingOf(enc)) {
    case "utf8": return utf8Enc.encode(s);
    case "utf16le": {
      const out = new Uint8Array(s.length * 2);
      for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); out[i * 2] = c & 255; out[i * 2 + 1] = c >> 8; }
      return out;
    }
    case "latin1": case "ascii": {
      const out = new Uint8Array(s.length);
      for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 255;
      return out;
    }
    case "hex": return hexDecode(s);
    case "base64": case "base64url": return base64Decode(s);
  }
}
export function decodeText(b: Uint8Array, enc: unknown = "utf8"): string {
  switch (encodingOf(enc)) {
    case "utf8": return utf8Dec.decode(b);
    case "utf16le": {
      let out = "";
      for (let i = 0; i + 1 < b.length; i += 2) out += String.fromCharCode(b[i]! | (b[i + 1]! << 8));
      return out;
    }
    case "latin1": return latin1(b, 255);
    case "ascii": return latin1(b, 127);
    case "hex": { let out = ""; for (const x of b) out += HEX[x]; return out; }
    case "base64": return base64Encode(b, false);
    case "base64url": return base64Encode(b, true);
  }
}
function latin1(b: Uint8Array, mask: number): string {
  let out = "";
  for (let i = 0; i < b.length; i += 8192) out += String.fromCharCode(...Array.from(b.subarray(i, i + 8192), (x) => x & mask));
  return out;
}
export function byteLength(s: unknown, enc?: unknown): number {
  if (typeof s !== "string") {
    if (ArrayBuffer.isView(s) || s instanceof ArrayBuffer || s instanceof SharedArrayBuffer) return (s as ArrayBufferLike | ArrayBufferView).byteLength;
    throw argType("string", "of type string or an instance of Buffer or ArrayBuffer", s);
  }
  switch (encodingOf(enc)) {
    case "utf8": {
      let n = 0;
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c < 0x80) n += 1;
        else if (c < 0x800) n += 2;
        else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) { n += 4; i++; }
        else n += 3;
      }
      return n;
    }
    case "utf16le": return s.length * 2;
    case "latin1": case "ascii": return s.length;
    case "hex": return s.length >>> 1;
    case "base64": case "base64url": return base64Length(s);
  }
}

// ---- the class ----

/** What Buffer's prototype is: a Uint8Array subclass. Made only through `Buffer`'s statics and by typed array methods. */
class FastBuffer extends Uint8Array {}
export type Buffer = FastBuffer & BufferMethods;
interface BufferMethods {
  toString(encoding?: string, start?: number, end?: number): string;
  write(s: string, offset?: number | string, length?: number | string, encoding?: string): number;
  equals(other: Uint8Array): boolean;
  compare(target: Uint8Array, targetStart?: number, targetEnd?: number, sourceStart?: number, sourceEnd?: number): number;
  copy(target: Uint8Array, targetStart?: number, sourceStart?: number, sourceEnd?: number): number;
  slice(start?: number, end?: number): Buffer;
  subarray(start?: number, end?: number): Buffer;
  toJSON(): { type: "Buffer"; data: number[] };
  [k: string]: unknown;
}

const asBuffer = (u: Uint8Array): Buffer => new FastBuffer(u.buffer as ArrayBuffer, u.byteOffset, u.length) as Buffer;
function view(buf: ArrayBufferLike, offset = 0, length?: number): Buffer {
  if (offset > buf.byteLength) throw nodeError("ERR_BUFFER_OUT_OF_BOUNDS", '"offset" is outside of buffer bounds', RangeError);
  const len = length === undefined ? buf.byteLength - offset : length;
  if (offset + len > buf.byteLength) throw nodeError("ERR_BUFFER_OUT_OF_BOUNDS", '"length" is outside of buffer bounds', RangeError);
  return new FastBuffer(buf as ArrayBuffer, offset, len) as Buffer;
}
function checkSize(size: unknown): number {
  if (typeof size !== "number") throw argType("size", "of type number", size);
  if (!(size >= 0 && size <= kMaxLength)) throw outOfRange("size", `>= 0 && <= ${kMaxLength}`, size);
  return size;
}

function from(value: unknown, encodingOrOffset?: unknown, length?: unknown): Buffer {
  if (typeof value === "string") return asBuffer(encodeText(value, encodingOrOffset));
  if (value instanceof ArrayBuffer || value instanceof SharedArrayBuffer) return view(value, Number(encodingOrOffset ?? 0) || 0, length === undefined ? undefined : Number(length));
  if (ArrayBuffer.isView(value)) {
    if (value instanceof Uint8Array) return asBuffer(new Uint8Array(value));
    const u = new Uint8Array(value.byteLength);
    // A typed array of wider elements becomes its elements, each cut to a byte, as Node does.
    const src = value as unknown as ArrayLike<number>;
    for (let i = 0; i < src.length; i++) u[i] = Number(src[i]) & 255;
    return asBuffer(u.subarray(0, src.length));
  }
  if (value !== null && typeof value === "object") {
    const prim = (value as { valueOf?(): unknown }).valueOf?.();
    if (prim !== value && prim !== undefined && (typeof prim === "string" || prim instanceof ArrayBuffer)) return from(prim, encodingOrOffset, length);
    const o = value as { type?: string; data?: number[]; length?: number };
    if (o.type === "Buffer" && Array.isArray(o.data)) return asBuffer(Uint8Array.from(o.data));
    if (typeof o.length === "number" || Array.isArray(value)) return asBuffer(Uint8Array.from(value as ArrayLike<number>, (x) => Number(x) & 255));
    if (typeof (value as { [Symbol.toPrimitive]?: unknown })[Symbol.toPrimitive] === "function") return from(String(value), encodingOrOffset, length);
  }
  throw argType("first argument", "of type string or an instance of Buffer, ArrayBuffer, or Array or an Array-like Object", value);
}

/** Buffer(arg, encodingOrOffset, length): deprecated in Node, and kept, as `from` or `alloc`. Also what typed array methods call. */
export const Buffer = function Buffer(arg: unknown, encodingOrOffset?: unknown, length?: unknown): Buffer {
  if (typeof arg === "number") return asBuffer(new Uint8Array(checkSize(arg)));
  return from(arg, encodingOrOffset, length);
} as unknown as BufferConstructor;
interface BufferConstructor {
  new (arg: unknown, encodingOrOffset?: unknown, length?: unknown): Buffer;
  (arg: unknown, encodingOrOffset?: unknown, length?: unknown): Buffer;
  prototype: Buffer;
  from(value: unknown, encodingOrOffset?: unknown, length?: unknown): Buffer;
  alloc(size: number, fill?: unknown, encoding?: string): Buffer;
  allocUnsafe(size: number): Buffer;
  allocUnsafeSlow(size: number): Buffer;
  isBuffer(b: unknown): b is Buffer;
  isEncoding(e: unknown): boolean;
  byteLength(s: unknown, enc?: unknown): number;
  concat(list: readonly Uint8Array[], total?: number): Buffer;
  compare(a: Uint8Array, b: Uint8Array): number;
  copyBytesFrom(view: ArrayBufferView, offset?: number, length?: number): Buffer;
  of(...items: number[]): Buffer;
  poolSize: number;
}
Object.setPrototypeOf(Buffer, Uint8Array);
Object.defineProperty(Buffer, "prototype", { value: FastBuffer.prototype, writable: false });
Object.defineProperty(FastBuffer.prototype, "constructor", { value: Buffer, writable: true, configurable: true });

Object.assign(Buffer, {
  poolSize: 8192,
  from,
  of: (...items: number[]) => asBuffer(Uint8Array.from(items, (x) => x & 255)),
  alloc(size: number, fill?: unknown, encoding?: string): Buffer {
    const b = asBuffer(new Uint8Array(checkSize(size)));
    if (fill !== undefined && fill !== 0 && size > 0) (b as unknown as { fill(v: unknown, o?: unknown, e?: unknown, enc?: unknown): void }).fill(fill, 0, b.length, encoding);
    return b;
  },
  allocUnsafe: (size: number) => asBuffer(new Uint8Array(checkSize(size))),
  allocUnsafeSlow: (size: number) => asBuffer(new Uint8Array(checkSize(size))),
  isBuffer: (b: unknown) => b instanceof FastBuffer,
  isEncoding: (e: unknown) => typeof e === "string" && e !== "" && normEncoding(e) !== undefined,
  byteLength,
  concat(list: readonly Uint8Array[], total?: number): Buffer {
    if (!Array.isArray(list)) throw argType("list", "an instance of Array", list);
    const size = total ?? list.reduce((n, b) => n + b.length, 0);
    const out = asBuffer(new Uint8Array(size));
    let at = 0;
    for (const b of list) {
      if (!(b instanceof Uint8Array)) throw argType("list[0]", "an instance of Buffer or Uint8Array", b);
      if (at >= size) break;
      out.set(b.length > size - at ? b.subarray(0, size - at) : b, at);
      at += b.length;
    }
    return out;
  },
  compare(a: Uint8Array, b: Uint8Array): number { return compareBytes(a, b); },
  copyBytesFrom(v: ArrayBufferView, offset = 0, length?: number): Buffer {
    const bytes = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    const size = (v as unknown as { BYTES_PER_ELEMENT?: number }).BYTES_PER_ELEMENT ?? 1;
    const end = length === undefined ? bytes.length : Math.min(bytes.length, (offset + length) * size);
    return asBuffer(bytes.slice(offset * size, end));
  },
});

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1;
  return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
}
function bounds(len: number, start: unknown, end: unknown): [number, number] {
  let s = start === undefined ? 0 : Math.trunc(Number(start)) || 0;
  let e = end === undefined ? len : Math.trunc(Number(end)) || 0;
  if (s < 0) s = Math.max(len + s, 0); else if (s > len) s = len;
  if (e < 0) e = Math.max(len + e, 0); else if (e > len) e = len;
  return [s, Math.max(s, e)];
}

/** The index of `needle` (bytes) in `hay` from `from`, searching back with `last`. */
function search(hay: Uint8Array, needle: Uint8Array, from: number, last: boolean): number {
  if (needle.length === 0) return last ? Math.min(from, hay.length) : Math.min(from, hay.length);
  if (!last) {
    outer: for (let i = Math.max(from, 0); i <= hay.length - needle.length; i++) {
      for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
      return i;
    }
  } else {
    outer: for (let i = Math.min(from, hay.length - needle.length); i >= 0; i--) {
      for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
      return i;
    }
  }
  return -1;
}
function needleOf(v: unknown, enc: unknown): Uint8Array {
  if (typeof v === "number") return new Uint8Array([v & 255]);
  if (typeof v === "string") return encodeText(v, enc);
  if (v instanceof Uint8Array) return v;
  throw argType("value", "one of type number or string or an instance of Buffer or Uint8Array", v);
}
function indexArgs(len: number, byteOffset: unknown, encoding: unknown, last: boolean): [number, unknown] {
  if (typeof byteOffset === "string") { encoding = byteOffset; byteOffset = undefined; }
  let off = byteOffset === undefined || byteOffset === null ? (last ? len : 0) : Number(byteOffset);
  if (Number.isNaN(off)) off = last ? len : 0;
  if (off < 0) off += len;
  return [Math.trunc(off), encoding];
}

const P = FastBuffer.prototype as unknown as Record<string, unknown>;
Object.assign(P, {
  toString(this: Uint8Array, encoding?: string, start?: number, end?: number): string {
    if (arguments.length === 0) return utf8Dec.decode(this);
    const [s, e] = bounds(this.length, start, end);
    return decodeText(this.subarray(s, e), encoding);
  },
  toLocaleString(this: Buffer, ...a: [string?, number?, number?]) { return this.toString(...a); },
  write(this: Uint8Array, s: string, offset?: number | string, length?: number | string, encoding?: string): number {
    if (typeof s !== "string") throw argType("argument", "of type string", s);
    if (typeof offset === "string") { encoding = offset; offset = 0; length = undefined; }
    else if (typeof length === "string") { encoding = length; length = undefined; }
    const at = offset ?? 0;
    if (at < 0 || at > this.length) throw outOfRange("offset", `>= 0 && <= ${this.length}`, at);
    const room = Math.min(this.length - at, (length as number | undefined) ?? this.length - at);
    let bytes = encodeText(s, encoding);
    if (bytes.length > room) {
      bytes = bytes.subarray(0, room);
      // A utf8 character that does not fit whole is not written.
      if (encodingOf(encoding) === "utf8") {
        let cut = bytes.length;
        while (cut > 0 && (bytes[cut - 1]! & 0xc0) === 0x80) cut--;
        if (cut > 0) {
          const lead = bytes[cut - 1]!;
          const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
          if (bytes.length - (cut - 1) < need) bytes = bytes.subarray(0, cut - 1);
        }
      } else if (encodingOf(encoding) === "utf16le" && bytes.length % 2) bytes = bytes.subarray(0, bytes.length - 1);
    }
    this.set(bytes, at);
    return bytes.length;
  },
  toJSON(this: Uint8Array) { return { type: "Buffer", data: Array.from(this) }; },
  equals(this: Uint8Array, other: Uint8Array): boolean {
    if (!(other instanceof Uint8Array)) throw argType("otherBuffer", "an instance of Buffer or Uint8Array", other);
    return compareBytes(this, other) === 0;
  },
  compare(this: Uint8Array, target: Uint8Array, ts = 0, te = target.length, ss = 0, se = this.length): number {
    if (!(target instanceof Uint8Array)) throw argType("target", "an instance of Buffer or Uint8Array", target);
    return compareBytes(this.subarray(ss, se), target.subarray(ts, te));
  },
  copy(this: Uint8Array, target: Uint8Array, targetStart = 0, sourceStart = 0, sourceEnd = this.length): number {
    if (targetStart < 0) throw outOfRange("targetStart", ">= 0", targetStart);
    if (sourceStart < 0 || sourceStart > this.length) throw outOfRange("sourceStart", `>= 0 && <= ${this.length}`, sourceStart);
    sourceEnd = Math.min(sourceEnd, this.length);
    const n = Math.max(0, Math.min(sourceEnd - sourceStart, target.length - targetStart));
    if (n > 0) target.set(this.subarray(sourceStart, sourceStart + n), targetStart);
    return n;
  },
  slice(this: Uint8Array, start?: number, end?: number) { const [s, e] = bounds(this.length, start, end); return asBuffer(new Uint8Array(this.buffer, this.byteOffset + s, e - s)); },
  subarray(this: Uint8Array, start?: number, end?: number) { const [s, e] = bounds(this.length, start, end); return asBuffer(new Uint8Array(this.buffer, this.byteOffset + s, e - s)); },
  fill(this: Uint8Array, value: unknown, offset?: unknown, end?: unknown, encoding?: unknown): Uint8Array {
    if (typeof offset === "string") { encoding = offset; offset = 0; end = this.length; }
    else if (typeof end === "string") { encoding = end; end = this.length; }
    const s = offset === undefined ? 0 : Number(offset), e = end === undefined ? this.length : Number(end);
    if (s < 0 || s > this.length) throw outOfRange("offset", `>= 0 && <= ${this.length}`, offset);
    if (e < 0 || e > this.length) throw outOfRange("end", `>= 0 && <= ${this.length}`, end);
    if (e <= s) return this;
    if (typeof value === "number") { Uint8Array.prototype.fill.call(this, value & 255, s, e); return this; }
    if (typeof value === "boolean") { Uint8Array.prototype.fill.call(this, value ? 1 : 0, s, e); return this; }
    const pattern = typeof value === "string" ? encodeText(value, encoding) : value instanceof Uint8Array ? value : new Uint8Array([Number(value) & 255]);
    if (pattern.length === 0) {
      if (typeof value === "string" && value.length > 0) throw nodeError("ERR_INVALID_ARG_VALUE", `The argument 'value' is invalid. Received '${value}'`, TypeError);
      Uint8Array.prototype.fill.call(this, 0, s, e);
      return this;
    }
    for (let i = s; i < e; i++) this[i] = pattern[(i - s) % pattern.length]!;
    return this;
  },
  indexOf(this: Uint8Array, value: unknown, byteOffset?: unknown, encoding?: unknown): number {
    const [off, enc] = indexArgs(this.length, byteOffset, encoding, false);
    return search(this, needleOf(value, enc), off, false);
  },
  lastIndexOf(this: Uint8Array, value: unknown, byteOffset?: unknown, encoding?: unknown): number {
    const [off, enc] = indexArgs(this.length, byteOffset, encoding, true);
    return search(this, needleOf(value, enc), off, true);
  },
  includes(this: Buffer, value: unknown, byteOffset?: unknown, encoding?: unknown): boolean {
    return (this.indexOf as (v: unknown, o?: unknown, e?: unknown) => number)(value, byteOffset, encoding) !== -1;
  },
  swap16(this: Uint8Array) { return swap(this, 2); },
  swap32(this: Uint8Array) { return swap(this, 4); },
  swap64(this: Uint8Array) { return swap(this, 8); },
  hexSlice(this: Uint8Array, s?: number, e?: number) { return decodeText(this.subarray(s, e), "hex"); },
  utf8Slice(this: Uint8Array, s?: number, e?: number) { return decodeText(this.subarray(s, e), "utf8"); },
  latin1Slice(this: Uint8Array, s?: number, e?: number) { return decodeText(this.subarray(s, e), "latin1"); },
  asciiSlice(this: Uint8Array, s?: number, e?: number) { return decodeText(this.subarray(s, e), "ascii"); },
  base64Slice(this: Uint8Array, s?: number, e?: number) { return decodeText(this.subarray(s, e), "base64"); },
  ucs2Slice(this: Uint8Array, s?: number, e?: number) { return decodeText(this.subarray(s, e), "utf16le"); },
  utf8Write(this: Buffer, str: string, o?: number, l?: number) { return this.write(str, o, l, "utf8"); },
  latin1Write(this: Buffer, str: string, o?: number, l?: number) { return this.write(str, o, l, "latin1"); },
  asciiWrite(this: Buffer, str: string, o?: number, l?: number) { return this.write(str, o, l, "ascii"); },
  hexWrite(this: Buffer, str: string, o?: number, l?: number) { return this.write(str, o, l, "hex"); },
  base64Write(this: Buffer, str: string, o?: number, l?: number) { return this.write(str, o, l, "base64"); },
});
Object.defineProperty(P, "parent", { get(this: Uint8Array) { return this.buffer; }, enumerable: false, configurable: true });
Object.defineProperty(P, "offset", { get(this: Uint8Array) { return this.byteOffset; }, enumerable: false, configurable: true });
Object.defineProperty(P, Symbol.for("nodejs.util.inspect.custom"), {
  value(this: Uint8Array) {
    let s = Array.from(this.subarray(0, INSPECT_MAX_BYTES), (x) => HEX[x]).join(" ");
    if (this.length > INSPECT_MAX_BYTES) s += ` ... ${this.length - INSPECT_MAX_BYTES} more byte${this.length - INSPECT_MAX_BYTES > 1 ? "s" : ""}`;
    return `<${this.constructor === Buffer ? "Buffer" : "Buffer"}${s ? ` ${s}` : ""}>`;
  },
  enumerable: false, configurable: true, writable: true,
});
for (const name of ["toString", "write", "toJSON", "equals", "compare", "copy", "slice", "subarray", "fill", "indexOf", "lastIndexOf", "includes", "swap16", "swap32", "swap64", "toLocaleString"]) {
  Object.defineProperty(P, name, { enumerable: false });
}

function swap(b: Uint8Array, size: number): Uint8Array {
  if (b.length % size !== 0) throw nodeError("ERR_INVALID_BUFFER_SIZE", `Buffer size must be a multiple of ${size * 8}-bits`, RangeError);
  for (let i = 0; i < b.length; i += size) b.subarray(i, i + size).reverse();
  return b;
}

// Reads and writes of numbers: readUInt8 ... writeBigUInt64BE, through a DataView of the buffer.
const dv = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
function checkAt(b: Uint8Array, at: unknown, size: number): number {
  const o = at === undefined ? 0 : at;
  if (typeof o !== "number") throw argType("offset", "of type number", o);
  if (!Number.isInteger(o)) throw outOfRange("offset", "an integer", o);
  if (o < 0 || o + size > b.length) {
    if (b.length - size < 0) throw nodeError("ERR_BUFFER_OUT_OF_BOUNDS", "Attempt to access memory outside buffer bounds", RangeError);
    throw outOfRange("offset", `>= 0 and <= ${b.length - size}`, o);
  }
  return o;
}
const NUMS: [string, number, keyof DataView, keyof DataView, boolean | null][] = [
  ["UInt8", 1, "getUint8", "setUint8", null], ["Int8", 1, "getInt8", "setInt8", null],
  ["UInt16LE", 2, "getUint16", "setUint16", true], ["UInt16BE", 2, "getUint16", "setUint16", false],
  ["Int16LE", 2, "getInt16", "setInt16", true], ["Int16BE", 2, "getInt16", "setInt16", false],
  ["UInt32LE", 4, "getUint32", "setUint32", true], ["UInt32BE", 4, "getUint32", "setUint32", false],
  ["Int32LE", 4, "getInt32", "setInt32", true], ["Int32BE", 4, "getInt32", "setInt32", false],
  ["FloatLE", 4, "getFloat32", "setFloat32", true], ["FloatBE", 4, "getFloat32", "setFloat32", false],
  ["DoubleLE", 8, "getFloat64", "setFloat64", true], ["DoubleBE", 8, "getFloat64", "setFloat64", false],
  ["BigUInt64LE", 8, "getBigUint64", "setBigUint64", true], ["BigUInt64BE", 8, "getBigUint64", "setBigUint64", false],
  ["BigInt64LE", 8, "getBigInt64", "setBigInt64", true], ["BigInt64BE", 8, "getBigInt64", "setBigInt64", false],
];
const RANGES: Record<string, [number | bigint, number | bigint]> = {
  UInt8: [0, 255], Int8: [-128, 127], UInt16: [0, 65535], Int16: [-32768, 32767], UInt32: [0, 4294967295], Int32: [-2147483648, 2147483647],
  BigUInt64: [0n, 2n ** 64n - 1n], BigInt64: [-(2n ** 63n), 2n ** 63n - 1n],
};
for (const [name, size, get, set, little] of NUMS) {
  const kind = name.replace(/(LE|BE)$/, "");
  const methods: Record<string, unknown> = {
    [`read${name}`](this: Uint8Array, at?: number) {
      const o = checkAt(this, at, size);
      return (dv(this)[get] as (o: number, le?: boolean) => number | bigint)(o, little ?? undefined);
    },
    [`write${name}`](this: Uint8Array, value: number | bigint, at?: number) {
      const o = checkAt(this, at, size);
      const range = RANGES[kind];
      if (range && (value < range[0] || value > range[1])) {
        const n = kind.startsWith("Big") ? "n" : "";
        throw outOfRange("value", `>= ${range[0]}${n} and <= ${range[1]}${n}`, value);
      }
      if (kind.startsWith("Big") && typeof value !== "bigint") throw argType("value", "of type bigint", value);
      (dv(this)[set] as (o: number, v: number | bigint, le?: boolean) => void)(o, kind.startsWith("Big") ? value : Number(value), little ?? undefined);
      return o + size;
    },
  };
  Object.assign(P, methods);
  if (name.includes("UInt")) {
    const alias = name.replace("UInt", "Uint");
    P[`read${alias}`] = methods[`read${name}`];
    P[`write${alias}`] = methods[`write${name}`];
  }
}
// The variable-width ones: readUIntLE(offset, byteLength) and the rest, up to 6 bytes.
function variable(signed: boolean, little: boolean) {
  return {
    read(this: Uint8Array, at: number, n: number): number {
      if (!(n >= 1 && n <= 6)) throw outOfRange("byteLength", ">= 1 and <= 6", n);
      const o = checkAt(this, at, n);
      let v = 0;
      for (let i = 0; i < n; i++) v = v * 256 + this[o + (little ? n - 1 - i : i)]!;
      if (signed && v >= 2 ** (8 * n - 1)) v -= 2 ** (8 * n);
      return v;
    },
    write(this: Uint8Array, value: number, at: number, n: number): number {
      if (!(n >= 1 && n <= 6)) throw outOfRange("byteLength", ">= 1 and <= 6", n);
      const o = checkAt(this, at, n);
      const lo = signed ? -(2 ** (8 * n - 1)) : 0, hi = signed ? 2 ** (8 * n - 1) - 1 : 2 ** (8 * n) - 1;
      if (value < lo || value > hi) throw outOfRange("value", `>= ${lo} and <= ${hi}`, value);
      let v = value < 0 ? value + 2 ** (8 * n) : value;
      for (let i = 0; i < n; i++) { this[o + (little ? i : n - 1 - i)] = v % 256; v = Math.floor(v / 256); }
      return o + n;
    },
  };
}
for (const [name, signed, little] of [["UIntLE", false, true], ["UIntBE", false, false], ["IntLE", true, true], ["IntBE", true, false]] as const) {
  const m = variable(signed, little);
  P[`read${name}`] = m.read;
  P[`write${name}`] = m.write;
  if (name.startsWith("UInt")) { P[`readUint${name.slice(4)}`] = m.read; P[`writeUint${name.slice(4)}`] = m.write; }
}

export const SlowBuffer = function SlowBuffer(size: number) { return Buffer.allocUnsafeSlow(size); };
export const constants = { MAX_LENGTH: kMaxLength, MAX_STRING_LENGTH: kStringMaxLength };

export function isUtf8(b: ArrayBufferView | ArrayBuffer): boolean {
  try { new TextDecoder("utf-8", { fatal: true }).decode(b); return true; } catch { return false; }
}
export function isAscii(b: ArrayBufferView | ArrayBuffer): boolean {
  const u = b instanceof ArrayBuffer ? new Uint8Array(b) : new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  return u.every((x) => x < 128);
}
export function atob(s: string): string { return globalThis.atob(s); }
export function btoa(s: string): string { return globalThis.btoa(s); }
export function transcode(source: Uint8Array, from: string, to: string): Buffer {
  return Buffer.from(encodeText(decodeText(source, from), to));
}

export function makeBuffer(): Record<string, unknown> {
  return {
    Buffer, SlowBuffer, kMaxLength, kStringMaxLength, constants, INSPECT_MAX_BYTES, isUtf8, isAscii, atob, btoa, transcode,
    Blob: globalThis.Blob, File: (globalThis as { File?: unknown }).File, resolveObjectURL: () => undefined,
  };
}
