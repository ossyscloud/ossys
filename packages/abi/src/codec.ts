// The wire format for calls. Little-endian, packed, driven by the interface descriptions:
//   bool, u8, s8          1 byte          u16/s16 2, u32/s32/f32 4, u64/s64/f64 8
//   char                  u32 code point
//   string                u32 byte length + UTF-8
//   list<T>               u32 count + elements (list<u8> is the raw bytes)
//   option<T>             u8 (0 none, 1 some) + value; at the very end of a message it may be
//                         left out, and reads as none: so a record grown by option fields at its
//                         end (a minor version) still takes the message of a caller built before
//   result<T, E>          u8 (0 ok, 1 err) + payload
//   tuple, record         members in order
//   enum                  u8 case index (u32 if more than 256 cases)
//   flags                 u32 bit mask
//   own<R>, borrow<R>     u32 handle number in the sender's (or receiver's) table
// Arguments are the parameters in order; the reply is the result, if any.
import type { TypeDesc } from "./desc.ts";

/** Turns handles into numbers while encoding. */
export interface HandleSink {
  own(res: string, value: unknown): number;
  borrow(res: string, value: unknown): number;
}
/** Turns numbers back into handles while decoding. */
export interface HandleSource {
  own(res: string, handle: number): unknown;
  borrow(res: string, handle: number): unknown;
}

export class CodecError extends Error {}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export class Writer {
  #buf = new Uint8Array(256);
  #view = new DataView(this.#buf.buffer);
  #len = 0;

  /** Reserves `n` bytes and returns their offset. Call it before touching the buffer: it may replace it. */
  #grow(n: number): number {
    const at = this.#len;
    if (at + n > this.#buf.length) {
      const next = new Uint8Array(Math.max(this.#buf.length * 2, at + n));
      next.set(this.#buf);
      this.#buf = next;
      this.#view = new DataView(next.buffer);
    }
    this.#len += n;
    return at;
  }
  u8(v: number) { const at = this.#grow(1); this.#view.setUint8(at, v); }
  u16(v: number) { const at = this.#grow(2); this.#view.setUint16(at, v, true); }
  u32(v: number) { const at = this.#grow(4); this.#view.setUint32(at, v, true); }
  s8(v: number) { const at = this.#grow(1); this.#view.setInt8(at, v); }
  s16(v: number) { const at = this.#grow(2); this.#view.setInt16(at, v, true); }
  s32(v: number) { const at = this.#grow(4); this.#view.setInt32(at, v, true); }
  u64(v: bigint) { const at = this.#grow(8); this.#view.setBigUint64(at, v, true); }
  s64(v: bigint) { const at = this.#grow(8); this.#view.setBigInt64(at, v, true); }
  f32(v: number) { const at = this.#grow(4); this.#view.setFloat32(at, v, true); }
  f64(v: number) { const at = this.#grow(8); this.#view.setFloat64(at, v, true); }
  bytes(b: Uint8Array) { const at = this.#grow(b.length); this.#buf.set(b, at); }
  string(s: string) {
    const b = encoder.encode(s);
    this.u32(b.length);
    this.bytes(b);
  }
  finish(): Uint8Array { return this.#buf.subarray(0, this.#len); }
}

export class Reader {
  #view: DataView;
  #pos = 0;
  readonly #buf: Uint8Array;
  constructor(buf: Uint8Array) {
    this.#buf = buf;
    this.#view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  #take(n: number): number {
    const at = this.#pos;
    if (at + n > this.#buf.length) throw new CodecError("message is truncated");
    this.#pos += n;
    return at;
  }
  u8() { return this.#view.getUint8(this.#take(1)); }
  u16() { return this.#view.getUint16(this.#take(2), true); }
  u32() { return this.#view.getUint32(this.#take(4), true); }
  s8() { return this.#view.getInt8(this.#take(1)); }
  s16() { return this.#view.getInt16(this.#take(2), true); }
  s32() { return this.#view.getInt32(this.#take(4), true); }
  u64() { return this.#view.getBigUint64(this.#take(8), true); }
  s64() { return this.#view.getBigInt64(this.#take(8), true); }
  f32() { return this.#view.getFloat32(this.#take(4), true); }
  f64() { return this.#view.getFloat64(this.#take(8), true); }
  /** A copy, so it never aliases shared memory. */
  bytes(n: number): Uint8Array { const at = this.#take(n); return this.#buf.slice(at, at + n); }
  string(): string {
    try { return decoder.decode(this.bytes(this.u32())); } catch { throw new CodecError("string is not valid UTF-8"); }
  }
  get done(): boolean { return this.#pos === this.#buf.length; }
}

const int = (v: unknown, lo: number, hi: number, what: string): number => {
  if (typeof v !== "number" || !Number.isInteger(v) || v < lo || v > hi) throw new CodecError(`expected ${what}, got ${String(v)}`);
  return v;
};
const big = (v: unknown, what: string): bigint => {
  if (typeof v === "number" && Number.isSafeInteger(v)) return BigInt(v);
  if (typeof v !== "bigint") throw new CodecError(`expected ${what}, got ${String(v)}`);
  return v;
};

export function encode(t: TypeDesc, v: unknown, w: Writer, handles: HandleSink): void {
  if (typeof t === "string") {
    switch (t) {
      case "bool": return w.u8(v ? 1 : 0);
      case "u8": return w.u8(int(v, 0, 0xff, t));
      case "u16": return w.u16(int(v, 0, 0xffff, t));
      case "u32": return w.u32(int(v, 0, 0xffffffff, t));
      case "s8": return w.s8(int(v, -0x80, 0x7f, t));
      case "s16": return w.s16(int(v, -0x8000, 0x7fff, t));
      case "s32": return w.s32(int(v, -0x80000000, 0x7fffffff, t));
      case "u64": return w.u64(BigInt.asUintN(64, big(v, t)));
      case "s64": return w.s64(BigInt.asIntN(64, big(v, t)));
      case "f32": return w.f32(Number(v));
      case "f64": return w.f64(Number(v));
      case "char": return w.u32(String(v).codePointAt(0) ?? 0);
      case "string":
        if (typeof v !== "string") throw new CodecError(`expected string, got ${typeof v}`);
        return w.string(v);
    }
  }
  switch (t.k) {
    case "list": {
      if (t.t === "u8") {
        if (!(v instanceof Uint8Array)) throw new CodecError("expected Uint8Array");
        w.u32(v.length);
        return w.bytes(v);
      }
      if (!Array.isArray(v)) throw new CodecError("expected an array");
      w.u32(v.length);
      for (const x of v) encode(t.t, x, w, handles);
      return;
    }
    case "option":
      if (v === undefined || v === null) return w.u8(0);
      w.u8(1);
      return encode(t.t, v, w, handles);
    case "result": {
      const r = v as { ok?: unknown; value?: unknown; error?: unknown } | null;
      if (!r || typeof r.ok !== "boolean") throw new CodecError("expected { ok, value } or { ok, error }");
      w.u8(r.ok ? 0 : 1);
      const inner = r.ok ? t.ok : t.err;
      if (inner) encode(inner, r.ok ? r.value : r.error, w, handles);
      return;
    }
    case "tuple": {
      if (!Array.isArray(v) || v.length !== t.ts.length) throw new CodecError(`expected a tuple of ${t.ts.length}`);
      t.ts.forEach((x, i) => encode(x, v[i], w, handles));
      return;
    }
    case "record": {
      if (!v || typeof v !== "object") throw new CodecError("expected an object");
      for (const [name, ft] of t.fields) encode(ft, (v as Record<string, unknown>)[name], w, handles);
      return;
    }
    case "enum": {
      const i = t.cases.indexOf(v as string);
      if (i < 0) throw new CodecError(`'${String(v)}' is not one of ${t.cases.join(", ")}`);
      return t.cases.length > 256 ? w.u32(i) : w.u8(i);
    }
    case "flags": return w.u32(int(v, 0, 2 ** t.n - 1, "flags"));
    case "own": return w.u32(handles.own(t.res, v));
    case "borrow": return w.u32(handles.borrow(t.res, v));
  }
}

export function decode(t: TypeDesc, r: Reader, handles: HandleSource): unknown {
  if (typeof t === "string") {
    switch (t) {
      case "bool": return r.u8() !== 0;
      case "u8": return r.u8();
      case "u16": return r.u16();
      case "u32": return r.u32();
      case "s8": return r.s8();
      case "s16": return r.s16();
      case "s32": return r.s32();
      case "u64": return r.u64();
      case "s64": return r.s64();
      case "f32": return r.f32();
      case "f64": return r.f64();
      case "char": return String.fromCodePoint(r.u32());
      case "string": return r.string();
    }
  }
  switch (t.k) {
    case "list": {
      const n = r.u32();
      if (t.t === "u8") return r.bytes(n);
      const out: unknown[] = [];
      for (let i = 0; i < n; i++) out.push(decode(t.t, r, handles));
      return out;
    }
    case "option": return !r.done && r.u8() ? decode(t.t, r, handles) : undefined;
    case "result": {
      const isOk = r.u8() === 0;
      const inner = isOk ? t.ok : t.err;
      const value = inner ? decode(inner, r, handles) : undefined;
      return isOk ? { ok: true, value } : { ok: false, error: value };
    }
    case "tuple": return t.ts.map((x) => decode(x, r, handles));
    case "record": {
      const out: Record<string, unknown> = {};
      for (const [name, ft] of t.fields) out[name] = decode(ft, r, handles);
      return out;
    }
    case "enum": {
      const i = t.cases.length > 256 ? r.u32() : r.u8();
      const c = t.cases[i];
      if (c === undefined) throw new CodecError(`enum case ${i} is out of range`);
      return c;
    }
    case "flags": return r.u32();
    case "own": return handles.own(t.res, r.u32());
    case "borrow": return handles.borrow(t.res, r.u32());
  }
}

export function encodeAll(types: readonly TypeDesc[], values: readonly unknown[], handles: HandleSink): Uint8Array {
  if (values.length !== types.length) throw new CodecError(`expected ${types.length} arguments, got ${values.length}`);
  const w = new Writer();
  types.forEach((t, i) => encode(t, values[i], w, handles));
  return w.finish();
}

export function decodeAll(types: readonly TypeDesc[], bytes: Uint8Array, handles: HandleSource): unknown[] {
  const r = new Reader(bytes);
  const out = types.map((t) => decode(t, r, handles));
  if (!r.done) throw new CodecError("message has trailing bytes");
  return out;
}
