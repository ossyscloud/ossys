// Structured clone into bytes, for messages between threads and over MessagePorts, which travel through
// the kernel (lib/worker_threads.ts): what the HTML structured clone algorithm copies (primitives, plain objects, arrays,
// Date, RegExp, Map, Set, errors, ArrayBuffers and typed arrays, boxed primitives, cycles), with two things it cannot
// put into bytes handed to the caller: a SharedArrayBuffer and a transferred MessagePort, each written as a number the
// caller's `put` gives and read back by its `get`.
import { nodeError } from "../errors.ts";

const T = {
  Undefined: 0, Null: 1, True: 2, False: 3, Number: 4, BigInt: 5, String: 6, Array: 7, Object: 8, Date: 9, RegExp: 10, ArrayBuffer: 11, View: 12, Map: 13, Set: 14, Error: 15,
  Ref: 16, Shared: 17, Port: 18, BoxedNumber: 19, BoxedString: 20, BoxedBoolean: 21, BoxedBigInt: 22, Hole: 23,
} as const;
const VIEWS = ["Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array", "Int32Array", "Uint32Array", "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array", "DataView", "Float16Array"];
const ERRORS: Record<string, ErrorConstructor> = { Error, EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError };

/** What a clone does with what it cannot write as bytes: SharedArrayBuffers and ports to transfer, each as a number. */
export interface Outside {
  shared(sab: SharedArrayBuffer): number;
  /** A port named in the transfer list, or -1 if `v` is not one. */
  port(v: object): number;
}
export interface Inside {
  shared(id: number): SharedArrayBuffer;
  port(id: number): unknown;
}

export function dataCloneError(what: string): Error {
  const e = new Error(`${what} could not be cloned.`);
  e.name = "DataCloneError";
  (e as Error & { code: number }).code = 25;
  return e;
}

class Writer {
  buf = new Uint8Array(256);
  view = new DataView(this.buf.buffer);
  at = 0;
  room(n: number): void {
    if (this.at + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.at + n) size *= 2;
    const b = new Uint8Array(size);
    b.set(this.buf.subarray(0, this.at));
    this.buf = b;
    this.view = new DataView(b.buffer);
  }
  u8(n: number): void { this.room(1); this.buf[this.at++] = n; }
  u32(n: number): void { this.room(4); this.view.setUint32(this.at, n, true); this.at += 4; }
  f64(n: number): void { this.room(8); this.view.setFloat64(this.at, n, true); this.at += 8; }
  bytes(b: Uint8Array): void { this.u32(b.length); this.room(b.length); this.buf.set(b, this.at); this.at += b.length; }
  str(s: string): void { this.bytes(new TextEncoder().encode(s)); }
}

/** `value` as bytes. `transfer` lists what moves rather than is copied (ArrayBuffers are copied here and detached by the caller). */
export function serialize(value: unknown, outside: Outside): Uint8Array {
  const w = new Writer();
  const seen = new Map<object, number>();
  const write = (v: unknown): void => {
    switch (typeof v) {
      case "undefined": w.u8(T.Undefined); return;
      case "boolean": w.u8(v ? T.True : T.False); return;
      case "number": w.u8(T.Number); w.f64(v); return;
      case "bigint": w.u8(T.BigInt); w.str(v.toString()); return;
      case "string": w.u8(T.String); w.str(v); return;
      case "symbol": throw dataCloneError(String(v));
      case "function": throw dataCloneError(`${String(v).slice(0, 60)}`);
    }
    if (v === null) { w.u8(T.Null); return; }
    const o = v as object;
    const ref = seen.get(o);
    if (ref !== undefined) { w.u8(T.Ref); w.u32(ref); return; }
    const port = outside.port(o);
    if (port >= 0) { seen.set(o, seen.size); w.u8(T.Port); w.u32(port); return; }
    seen.set(o, seen.size);
    if (typeof SharedArrayBuffer === "function" && o instanceof SharedArrayBuffer) { w.u8(T.Shared); w.u32(outside.shared(o)); return; }
    if (o instanceof ArrayBuffer) { w.u8(T.ArrayBuffer); w.bytes(new Uint8Array(o)); return; }
    if (ArrayBuffer.isView(o)) {
      const name = Object.prototype.toString.call(o).slice(8, -1);
      const kind = VIEWS.indexOf(name === "Uint8Array" && (o.constructor as { name?: string }).name === "Buffer" ? "Uint8Array" : name);
      if (kind < 0) throw dataCloneError(name);
      // (A view of a SharedArrayBuffer keeps sharing it.)
      if (typeof SharedArrayBuffer === "function" && o.buffer instanceof SharedArrayBuffer) {
        w.u8(T.View); w.u8(kind); w.u8(1); w.u32(outside.shared(o.buffer)); w.u32(o.byteOffset);
        w.u32(o instanceof DataView ? o.byteLength : (o as unknown as { length: number }).length);
        return;
      }
      w.u8(T.View); w.u8(kind); w.u8(0);
      w.bytes(new Uint8Array(o.buffer, o.byteOffset, o.byteLength));
      return;
    }
    if (o instanceof Date) { w.u8(T.Date); w.f64(o.getTime()); return; }
    if (o instanceof RegExp) { w.u8(T.RegExp); w.str(o.source); w.str(o.flags); return; }
    if (o instanceof Map) { w.u8(T.Map); w.u32(o.size); for (const [k, x] of o) { write(k); write(x); } return; }
    if (o instanceof Set) { w.u8(T.Set); w.u32(o.size); for (const x of o) write(x); return; }
    if (o instanceof Error) {
      w.u8(T.Error);
      const name = String((o as { name?: unknown }).name ?? "Error");
      w.str(name in ERRORS ? name : "Error");
      w.str(String(o.message));
      w.str(typeof o.stack === "string" ? o.stack : "");
      const extra: Record<string, unknown> = {};
      for (const k of Object.keys(o)) extra[k] = (o as unknown as Record<string, unknown>)[k];
      if ("cause" in o) extra.cause = o.cause;
      write(extra);
      return;
    }
    if (o instanceof Number) { w.u8(T.BoxedNumber); w.f64(o.valueOf()); return; }
    if (o instanceof String) { w.u8(T.BoxedString); w.str(o.valueOf()); return; }
    if (o instanceof Boolean) { w.u8(T.BoxedBoolean); w.u8(o.valueOf() ? 1 : 0); return; }
    if (typeof BigInt === "function" && Object.prototype.toString.call(o) === "[object BigInt]") { w.u8(T.BoxedBigInt); w.str(o.valueOf().toString()); return; }
    if (Array.isArray(o)) {
      w.u8(T.Array); w.u32(o.length);
      for (let i = 0; i < o.length; i++) { if (i in o) write(o[i]); else w.u8(T.Hole); }
      // (Named properties of an array are kept too.)
      const named = Object.keys(o).filter((k) => !/^\d+$/.test(k));
      w.u32(named.length);
      for (const k of named) { w.str(k); write((o as unknown as Record<string, unknown>)[k]); }
      return;
    }
    if (o instanceof WeakMap || o instanceof WeakSet || o instanceof Promise || (typeof WeakRef === "function" && o instanceof WeakRef)) throw dataCloneError(Object.prototype.toString.call(o));
    if (typeof MessagePort === "function" && o instanceof MessagePort) throw nodeError("ERR_OSSYS_NOT_SUPPORTED", "A MessagePort of the global MessageChannel cannot be sent between threads in OSSys's Node: use the MessageChannel of node:worker_threads");
    const keys = Object.keys(o);
    w.u8(T.Object); w.u32(keys.length);
    for (const k of keys) { w.str(k); write((o as Record<string, unknown>)[k]); }
  };
  write(value);
  return w.buf.slice(0, w.at);
}

/** The value `bytes` hold (serialize's). */
export function deserialize(bytes: Uint8Array, inside: Inside): unknown {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  const objects: unknown[] = [];
  const u8 = () => view.getUint8(at++);
  const u32 = () => { const n = view.getUint32(at, true); at += 4; return n; };
  const f64 = () => { const n = view.getFloat64(at, true); at += 8; return n; };
  const raw = () => { const n = u32(); const b = bytes.slice(at, at + n); at += n; return b; };
  const str = () => { const n = u32(); const s = new TextDecoder().decode(bytes.subarray(at, at + n)); at += n; return s; };
  const keep = <V>(v: V): V => { objects.push(v); return v; };
  const read = (): unknown => {
    const t = u8();
    switch (t) {
      case T.Undefined: return undefined;
      case T.Null: return null;
      case T.True: return true;
      case T.False: return false;
      case T.Number: return f64();
      case T.BigInt: return BigInt(str());
      case T.String: return str();
      case T.Hole: return HOLE;
      case T.Ref: return objects[u32()];
      case T.Port: return keep(inside.port(u32()));
      case T.Shared: return keep(inside.shared(u32()));
      case T.ArrayBuffer: return keep(raw().buffer);
      case T.View: {
        const Ctor = (globalThis as unknown as Record<string, new (b: ArrayBufferLike, o?: number, l?: number) => unknown>)[VIEWS[u8()]!]!;
        if (u8() === 1) { const sab = inside.shared(u32()); const off = u32(); return keep(new Ctor(sab, off, u32())); }
        const b = raw();
        return keep(new Ctor(b.buffer, 0, Ctor === DataView ? b.length : b.length / ((Ctor as unknown as { BYTES_PER_ELEMENT: number }).BYTES_PER_ELEMENT)));
      }
      case T.Date: return keep(new Date(f64()));
      case T.RegExp: { const src = str(); return keep(new RegExp(src, str())); }
      case T.Map: { const m = keep(new Map()); for (let n = u32(); n > 0; n--) { const k = read(); m.set(k, read()); } return m; }
      case T.Set: { const s = keep(new Set()); for (let n = u32(); n > 0; n--) s.add(read()); return s; }
      case T.Error: {
        const Ctor = ERRORS[str()] ?? Error;
        const e = keep(new Ctor(str()));
        const stack = str();
        Object.defineProperty(e, "stack", { value: stack, writable: true, configurable: true, enumerable: false });
        const extra = read() as Record<string, unknown>;
        for (const [k, v] of Object.entries(extra)) Object.defineProperty(e, k, { value: v, writable: true, configurable: true, enumerable: k !== "cause" });
        return e;
      }
      case T.BoxedNumber: return keep(Object(f64()));
      case T.BoxedString: return keep(Object(str()));
      case T.BoxedBoolean: return keep(Object(u8() === 1));
      case T.BoxedBigInt: return keep(Object(BigInt(str())));
      case T.Array: {
        const n = u32();
        const a = keep(new Array(n));
        for (let i = 0; i < n; i++) { const v = read(); if (v !== HOLE) a[i] = v; }
        for (let k = u32(); k > 0; k--) { const name = str(); (a as unknown as Record<string, unknown>)[name] = read(); }
        return a;
      }
      case T.Object: {
        const o = keep({} as Record<string, unknown>);
        for (let n = u32(); n > 0; n--) { const k = str(); const v = read(); Object.defineProperty(o, k, { value: v, writable: true, enumerable: true, configurable: true }); }
        return o;
      }
      default: throw dataCloneError("a message");
    }
  };
  return read();
}
const HOLE = Symbol("hole");
