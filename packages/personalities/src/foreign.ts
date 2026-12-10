// Libraries the loader did not see built: Pyodide's wheels, made by Emscripten.
// They follow the same dynamic-linking
// convention as ours (dylink.ts), but are not instrumented by Asyncify, on which fork, setjmp and
// longjmp stand: a stack being unwound for a fork would come back into such a
// library's frame and carry on as if the call had returned. So before such a library is compiled,
// every call in it that may reach the program (an indirect call, or a call to an import the program
// or one of our own libraries provides, other than plain leaf functions) is followed by a call to a
// small function of ours that looks at Asyncify's state and, if the stack is being unwound, ends
// the program saying why. A library built by Emscripten is told from ours by what it exports: ours
// always export __ossys_dl_yield (ossys-cc's dlpoll.o).

const utf8 = new TextDecoder();

function leb(b: Uint8Array, at: number): [number, number] {
  let v = 0, shift = 0;
  for (;;) { const x = b[at++]!; v += (x & 0x7f) * 2 ** shift; shift += 7; if (!(x & 0x80)) return [v, at]; }
}
function skipLeb(b: Uint8Array, at: number): number { while (b[at++]! & 0x80); return at; }
function unsigned(n: number): number[] {
  const out: number[] = [];
  do { const x = n & 0x7f; n = Math.floor(n / 128); out.push(n ? x | 0x80 : x); } while (n);
  return out;
}
function signed(n: number): number[] {
  const out: number[] = [];
  for (;;) {
    const x = n & 0x7f; n >>= 7;
    if ((n === 0 && !(x & 0x40)) || (n === -1 && x & 0x40)) { out.push(x); return out; }
    out.push(x | 0x80);
  }
}

interface Section { id: number; head: number; start: number; end: number }
function sections(b: Uint8Array): Section[] {
  const out: Section[] = [];
  for (let at = 8; at < b.length;) {
    const id = b[at]!;
    const [size, start] = leb(b, at + 1);
    out.push({ id, head: at, start, end: start + size });
    at = start + size;
  }
  return out;
}

/** True if a library was built by ossys-cc (it exports __ossys_dl_yield), false if not. */
export function builtByUs(b: Uint8Array): boolean {
  return exportNames(b, sections(b).find((s) => s.id === 7)).has("__ossys_dl_yield");
}

function exportNames(b: Uint8Array, ex: Section | undefined): Set<string> {
  const out = new Set<string>();
  if (!ex) return out;
  let [n, at] = leb(b, ex.start);
  for (; n > 0; n--) {
    const [len, p] = leb(b, at);
    out.add(utf8.decode(b.subarray(p, p + len)));
    at = skipLeb(b, p + len + 1);
  }
  return out;
}

/** The functions a module exports: name to function index. */
function exportedFunctions(b: Uint8Array, ex: Section | undefined): Map<string, number> {
  const out = new Map<string, number>();
  if (!ex) return out;
  let [n, at] = leb(b, ex.start);
  for (; n > 0; n--) {
    const [len, p] = leb(b, at);
    const [index, next] = leb(b, p + len + 1);
    if (b[p + len] === 0) out.set(utf8.decode(b.subarray(p, p + len)), index);
    at = next;
  }
  return out;
}

/** Function imports by index ([module, name]), and how many there are. */
function functionImports(b: Uint8Array, imp: Section | undefined): [string, string][] {
  const out: [string, string][] = [];
  if (!imp) return out;
  let [n, at] = leb(b, imp.start);
  const str = (): string => { const [len, p] = leb(b, at); at = p + len; return utf8.decode(b.subarray(p, p + len)); };
  for (; n > 0; n--) {
    const m = str(), f = str(), kind = b[at++]!;
    if (kind === 0) { out.push([m, f]); at = skipLeb(b, at); }
    else if (kind === 1) { at = skipReftype(b, at); const fl = b[at++]!; at = skipLeb(b, at); if (fl & 1) at = skipLeb(b, at); }
    else if (kind === 2) { const fl = b[at++]!; at = skipLeb(b, at); if (fl & 1) at = skipLeb(b, at); }
    else if (kind === 3) { at = skipValtype(b, at); at++; }
    else if (kind === 4) { at++; at = skipLeb(b, at); }
    else throw new Error(`unknown import kind ${kind}`);
  }
  return out;
}
function skipReftype(b: Uint8Array, at: number): number { const t = b[at++]!; return t === 0x63 || t === 0x64 ? skipLeb(b, at) : at; }
function skipValtype(b: Uint8Array, at: number): number { return skipReftype(b, at); }
function skipBlocktype(b: Uint8Array, at: number): number {
  const t = b[at]!;
  if (t === 0x40) return at + 1;
  if (t >= 0x6f && t <= 0x7f) return at + 1;
  if (t === 0x63 || t === 0x64) return skipLeb(b, at + 1);
  return skipLeb(b, at); // (a type index, as a signed number)
}
function skipMemarg(b: Uint8Array, at: number): number {
  const [align, p] = leb(b, at);
  let q = p;
  if (align & 0x40) q = skipLeb(b, q);
  return skipLeb(b, q);
}

/** Imports no library ever needs guarding after: functions that cannot call back into the program. */
const LEAF = new RegExp("^(" + [
  "mem(cpy|move|set|cmp|chr)", "str(len|nlen|cmp|ncmp|cpy|ncpy|cat|ncat|chr|rchr|str|spn|cspn|pbrk|dup|ndup|casecmp|ncasecmp|tod|tof|tol|toll|toul|toull|told|told_l|error)",
  "wcslen", "wmemchr", "malloc", "calloc", "realloc", "free", "posix_memalign", "aligned_alloc", "__errno_location",
  "(a?(sin|cos|tan)h?|atan2|exp2?|expm1|log(10|1p|2)?|pow|sqrt|cbrt|hypot|fmod|floor|ceil|round|trunc|fabs|fmin|fmax|fma|ldexp|frexp|modf|nextafter|copysign|erfc?|lgamma|tgamma|rint|lround|llround|nearbyint|remainder|ilogb|logb|scalbn)[fl]?",
  "c(abs|arg|exp|log|pow|sqrt|sinh?|cosh?|tanh?|conj|proj)[fl]?", "__fpclassify[fl]?", "__signbit[fl]?",
  "__(add|sub|mul|div|neg)[tsd]f3", "__(eq|ne|lt|le|gt|ge|unord)tf2", "__(extend|trunc)[a-z]+2", "__(fix|fixuns|float|floatun)[a-z]+",
  "__(mul|div|udiv|mod|umod|ashl|ashr|lshr)ti3", "__(mul|div)[sdt]c3", "__multc3",
  "is(alpha|digit|space|upper|lower|alnum|punct|xdigit|blank)", "to(upper|lower)",
].join("|") + ")$");

/**
 * The library's code with a guard after every call that may reach the program: `i32.const slot;
 * call_indirect (type [] -> [])` on table 0, `slot` holding the check (none if `slot` is null).
 * Calls to imports that are leaf functions (LEAF), or the library's own (it exports them too), are
 * not guarded; calls to its own that nothing `elsewhere` provides are made direct.
 */
export function guardCalls(b: Uint8Array, slot: number | null, elsewhere: (name: string) => boolean = () => false): { bytes: Uint8Array; guards: number; direct: number } {
  const secs = sections(b);
  const imports = functionImports(b, secs.find((s) => s.id === 2));
  // A function it imports and also exports, which nothing else provides, is its own: a call to the
  // import becomes a call to the function itself (and needs no guard).
  const own = exportedFunctions(b, secs.find((s) => s.id === 7));
  const redirect = imports.map(([m, f]) => (m === "env" && own.has(f) && !elsewhere(f) ? own.get(f)! : -1));
  const guardedImport = imports.map(([m, f], i) => slot !== null && m === "env" && !LEAF.test(f) && redirect[i]! < 0 && !own.has(f));
  // The type [] -> [], found or added at the end (so no index changes).
  const typeSec = secs.find((s) => s.id === 1);
  if (!typeSec) throw new Error("no type section");
  const [ntypes, start] = leb(b, typeSec.start);
  let at = start, voidType = -1;
  for (let i = 0; i < ntypes; i++) {
    if (b[at] === 0x4e || b[at] === 0x4f || b[at] === 0x50 || b[at] === 0x5f || b[at] === 0x5e) throw new Error("GC types are not supported");
    if (b[at] !== 0x60) throw new Error(`unknown type form 0x${b[at]!.toString(16)}`);
    const [np, p1] = leb(b, at + 1);
    let q = p1;
    for (let k = 0; k < np; k++) q = skipValtype(b, q);
    const [nr, p2] = leb(b, q);
    q = p2;
    for (let k = 0; k < nr; k++) q = skipValtype(b, q);
    if (np === 0 && nr === 0 && voidType < 0) voidType = i;
    at = q;
  }
  const typeBody = voidType >= 0 ? null : [...unsigned(ntypes + 1), ...b.subarray(skipLeb(b, typeSec.start), typeSec.end), 0x60, 0, 0];
  if (voidType < 0) voidType = ntypes;
  const nimports = imports.length;
  const guard = new Uint8Array([0x41, ...signed(slot ?? 0), 0x11, ...unsigned(voidType), 0x00]);

  // The code, function by function, with the guard inserted.
  const code = secs.find((s) => s.id === 10);
  if (!code) throw new Error("no code section");
  let guards = 0, direct = 0;
  const parts: Uint8Array[] = [];
  let [nfuncs, p] = leb(b, code.start);
  parts.push(new Uint8Array(unsigned(nfuncs)));
  for (; nfuncs > 0; nfuncs--) {
    const [size, bodyStart] = leb(b, p);
    const bodyEnd = bodyStart + size;
    // Locals.
    let [nlocals, q] = leb(b, bodyStart);
    for (; nlocals > 0; nlocals--) { q = skipLeb(b, q); q = skipValtype(b, q); }
    const out: Uint8Array[] = [];
    let copied = bodyStart, added = 0;
    const flush = (to: number) => { out.push(b.subarray(copied, to)); copied = to; };
    while (q < bodyEnd) {
      const op = b[q++]!;
      let guardAfter = false;
      switch (op) {
        case 0x02: case 0x03: case 0x04: case 0x06: q = skipBlocktype(b, q); break;
        case 0x07: case 0x08: case 0x09: case 0x0c: case 0x0d: case 0x18:
        case 0x20: case 0x21: case 0x22: case 0x23: case 0x24: case 0x25: case 0x26: case 0xd2: case 0xd5: case 0xd6:
          q = skipLeb(b, q); break;
        case 0x0e: { let [n, r] = leb(b, q); for (; n >= 0; n--) r = skipLeb(b, r); q = r; break; }
        case 0x10: {
          const at = q;
          let f = 0, shift = 0, x;
          do { x = b[q++]!; f += (x & 0x7f) * 2 ** shift; shift += 7; } while (x & 0x80);
          if (f < nimports && redirect[f]! >= 0) {
            flush(at); const to = new Uint8Array(unsigned(redirect[f]!)); out.push(to); added += to.length - (q - at); copied = q; direct++;
          } else guardAfter = f < nimports && guardedImport[f]!;
          break;
        }
        case 0x11: q = skipLeb(b, skipLeb(b, q)); guardAfter = true; break;
        case 0x12: case 0x13: throw new Error("tail calls are not supported");
        case 0x14: case 0x15: throw new Error("typed function references are not supported");
        case 0x1c: { let [n, r] = leb(b, q); for (; n > 0; n--) r = skipValtype(b, r); q = r; break; }
        case 0x1f: {
          q = skipBlocktype(b, q);
          let [n, r] = leb(b, q);
          for (; n > 0; n--) { const kind = b[r++]!; if (kind === 0 || kind === 1) r = skipLeb(b, r); r = skipLeb(b, r); }
          q = r; break;
        }
        case 0x3f: case 0x40: q = skipLeb(b, q); break;
        case 0x41: case 0x42: q = skipLeb(b, q); break;
        case 0x43: q += 4; break;
        case 0x44: q += 8; break;
        case 0xd0: q = skipLeb(b, q); break;
        case 0xfc: {
          const [sub, r] = leb(b, q); q = r;
          if (sub <= 7) break;
          if (sub === 8 || sub === 10 || sub === 12 || sub === 14) q = skipLeb(b, skipLeb(b, q));
          else if (sub <= 17) q = skipLeb(b, q);
          else throw new Error(`unknown instruction 0xfc ${sub}`);
          break;
        }
        case 0xfd: {
          const [sub, r] = leb(b, q); q = r;
          if (sub <= 11 || sub === 92 || sub === 93) q = skipMemarg(b, q);
          else if (sub === 12 || sub === 13) q += 16;
          else if (sub >= 21 && sub <= 34) q += 1;
          else if (sub >= 84 && sub <= 91) q = skipMemarg(b, q) + 1;
          break;
        }
        case 0xfe: { const [sub, r] = leb(b, q); q = sub === 3 ? r + 1 : skipMemarg(b, r); break; }
        case 0xfb: throw new Error("GC instructions are not supported");
        default:
          if (op >= 0x28 && op <= 0x3e) q = skipMemarg(b, q);
          else if (op > 0xd6 && op < 0xfb) throw new Error(`unknown instruction 0x${op.toString(16)}`);
      }
      if (guardAfter) { flush(q); out.push(guard); added += guard.length; guards++; }
    }
    flush(bodyEnd);
    parts.push(new Uint8Array(unsigned(size + added)), ...out);
    p = bodyEnd;
  }
  const codeBody = concat(parts);

  // The module again, with the two sections replaced.
  const pieces: Uint8Array[] = [b.subarray(0, 8)];
  for (const s of secs) {
    const header = (id: number, len: number) => new Uint8Array([id, ...unsigned(len)]);
    if (s.id === 1 && typeBody) { pieces.push(header(1, typeBody.length), new Uint8Array(typeBody)); continue; }
    if (s.id === 10) { pieces.push(header(10, codeBody.length), codeBody); continue; }
    pieces.push(b.subarray(s.head, s.end));
  }
  return { bytes: concat(pieces), guards, direct };
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
  let at = 0;
  for (const x of parts) { out.set(x, at); at += x.length; }
  return out;
}

/**
 * The check a guard calls: a module importing Asyncify's state (the program's mutable global) and a
 * function to call if a stack is being unwound (state 1), exporting `check`, a function [] -> [].
 */
export function checkModule(): Uint8Array {
  const str = (s: string) => { const e = new TextEncoder().encode(s); return [...unsigned(e.length), ...e]; };
  const section = (id: number, body: number[]) => [id, ...unsigned(body.length), ...body];
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(1, [1, 0x60, 0, 0]),
    ...section(2, [2, ...str("env"), ...str("state"), 0x03, 0x7f, 0x01, ...str("env"), ...str("unwound"), 0x00, 0]),
    ...section(3, [1, 0]),
    ...section(7, [1, ...str("check"), 0x00, 1]),
    // global.get 0; i32.const 1; i32.eq; if; call 0 (unwound); end; end
    ...section(10, [1, ...(() => { const body = [0, 0x23, 0, 0x41, 1, 0x46, 0x04, 0x40, 0x10, 0, 0x0b, 0x0b]; return [...unsigned(body.length), ...body]; })()]),
  ]);
}
