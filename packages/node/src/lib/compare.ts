// Deep equality, as assert.deepStrictEqual (strict) and assert.deepEqual (loose) judge it, and util.isDeepStrictEqual.

export function isDeepEqual(a: unknown, b: unknown, strict: boolean, memo = new Map<object, object>()): boolean {
  if (a === b) return a !== 0 || !strict || Object.is(a, b);
  if (strict) {
    if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return typeof a === "number" && typeof b === "number" && Number.isNaN(a) && Number.isNaN(b);
    if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  } else {
    if (a === null || typeof a !== "object") {
      if (b === null || typeof b !== "object") return a == b || (Number.isNaN(a) && Number.isNaN(b));
      return false;
    }
    if (b === null || typeof b !== "object") return false;
  }
  const oa = a as Record<PropertyKey, unknown>, ob = b as Record<PropertyKey, unknown>;
  const tag = Object.prototype.toString.call(oa);
  if (tag !== Object.prototype.toString.call(ob)) return false;
  if (Array.isArray(oa) !== Array.isArray(ob)) return false;
  if (memo.get(oa) === ob) return true;
  memo.set(oa, ob);
  if (oa instanceof Date) { if (oa.getTime() !== (ob as unknown as Date).getTime()) return false; }
  else if (oa instanceof RegExp) { if (String(oa) !== String(ob) || oa.lastIndex !== (ob as unknown as RegExp).lastIndex) return false; }
  else if (oa instanceof Error) {
    if (oa.message !== (ob as unknown as Error).message || oa.name !== (ob as unknown as Error).name) return false;
  } else if (ArrayBuffer.isView(oa)) {
    const x = new Uint8Array(oa.buffer, oa.byteOffset, oa.byteLength), y = new Uint8Array((ob as unknown as ArrayBufferView).buffer, (ob as unknown as ArrayBufferView).byteOffset, (ob as unknown as ArrayBufferView).byteLength);
    if (x.length !== y.length) return false;
    if (!strict && !(oa instanceof Uint8Array)) {
      const p = oa as unknown as ArrayLike<number>, q = ob as unknown as ArrayLike<number>;
      for (let i = 0; i < p.length; i++) if (p[i] != q[i]) return false;
    } else for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  } else if (oa instanceof Number || oa instanceof String || oa instanceof Boolean || oa instanceof BigInt || oa instanceof Symbol) {
    if (!Object.is(oa.valueOf(), (ob as unknown as { valueOf(): unknown }).valueOf())) return false;
  }
  if (oa instanceof Map) {
    const mb = ob as unknown as Map<unknown, unknown>;
    if (oa.size !== mb.size) return false;
    outer: for (const [k, v] of oa) {
      if (mb.has(k)) { if (!isDeepEqual(v, mb.get(k), strict, memo)) return false; continue; }
      if (typeof k !== "object" || k === null) return false;
      for (const [k2, v2] of mb) if (isDeepEqual(k, k2, strict, memo) && isDeepEqual(v, v2, strict, memo)) continue outer;
      return false;
    }
  } else if (oa instanceof Set) {
    const sb = ob as unknown as Set<unknown>;
    if (oa.size !== sb.size) return false;
    outer: for (const v of oa) {
      if (sb.has(v)) continue;
      if (typeof v !== "object" || v === null) { if (strict) return false; }
      for (const v2 of sb) if (isDeepEqual(v, v2, strict, memo)) continue outer;
      return false;
    }
  }
  const ka = ownKeys(oa, strict), kb = ownKeys(ob, strict);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.prototype.propertyIsEnumerable.call(ob, k)) return false;
    if (!isDeepEqual(oa[k], ob[k], strict, memo)) return false;
  }
  return true;
}
function ownKeys(o: object, strict: boolean): PropertyKey[] {
  const keys: PropertyKey[] = Object.keys(o);
  if (strict) for (const s of Object.getOwnPropertySymbols(o)) if (Object.prototype.propertyIsEnumerable.call(o, s)) keys.push(s);
  return keys;
}
