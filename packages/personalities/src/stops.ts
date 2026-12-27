// Stop points: how one of OSSys's own programs is debugged (ADR 0150; stage 0, the proof). A part of the POSIX
// personality loaded only for a program started to be debugged (process-worker.ts): no other program's worker loads
// this file, and no other program's code is changed.
//
// The program's code is rewritten before it is instantiated. Before each statement (each row of its line table that
// begins one, after its function's prologue) goes a check:
//
//   if (table[id]) stop(id, frame base)
//
// `table` is a byte for each stop point, in pages added to the program's memory after what it was linked with, where
// its heap would otherwise have begun; so a breakpoint is set by writing a byte, and the program is never
// instantiated again. `stop` is a function added after the program's last, which makes OSSys's system call STOP,
// answered here and never seen by the personality. The call does not return until the debugger says go on: the
// program's stack stays as it is, in WebAssembly and in its memory, and nothing is unwound (no Asyncify).
//
// What the debugger learns at a stop: which stop point (so the exact place), the function's frame base (the
// WebAssembly local DWARF names, which clang's code for -O0 keeps every variable from), and the call stack, from
// the JavaScript stack: each frame's function and the offset of the call it is in, turned back into the offset the
// unrewritten program has (what DWARF counts in). An outer frame's base is worked out, not read: clang keeps no
// chain of frames on the stack in memory, but each function's prologue takes a fixed number of bytes from the stack
// pointer, so the caller's stack pointer at the call is the callee's frame base plus the callee's frame size, and at
// -O0 a function without variable-length arrays or alloca keeps its frame base equal to its stack pointer. A function
// that does move its stack pointer again (found by reading what it sets the stack pointer to) is given, around each of
// its calls, sixteen bytes of the stack with its frame base in them: the function it calls finds that where its own
// frame ends.
//
// The two meet in a region of the buffer processes share (ossys:sync/regions, keyed by the name the start gave):
// the program writes the stop there, wakes the debugger, and waits on the region's command word; what needs its
// memory it does itself between two waits (a peek copies bytes into the region). As Blink's ptrace does (ADR 0140).
import { FsOpenFlags, type FsDescriptor, type SyncRegions } from "@ossys/abi/process";
import { readInfo, readLines, ROW, type Info, type Lines } from "./dwarf.ts";

/** The variable of the environment that asks for it, in stage 0: its value is the region's key. */
export const STOPS_ENV = "OSSYS_STOPS";
/** OSSys's own system call the inserted code makes (no Linux call has the number; the personality's own end at 1105). */
const SYS_STOP = 1190;
const PAGE = 65536;

/** The region: its words, then the frames (three words each: function, offset in the code section, frame base), then the bytes a peek copies. */
export const REGION = { size: 16384, state: 0, command: 1, a: 2, b: 3, stop: 4, sp: 5, frames: 6, count: 7, debugger: 8, tracee: 9, cut: 10, first: 16, most: 300, bytes: 4096 } as const;
// (`debugger`: the debugger's process, which it writes if it is one: a program stopped looks every WATCH ms whether
// that process still is, and runs on with every breakpoint cleared if not. 0, nobody has said: it waits for ever.
// `tracee`: the process being debugged, written by it: a second program started with the same key, a child's exec
// say, runs undebugged. `cut`: 1 if the engine showed only the innermost frames of the stack, as Firefox does past 128.)
const WATCH = 500;
export const STATE = { running: 0, stopped: 1 } as const;
/** `go` runs on; `step` stops at the next check anywhere, `next` at the next no deeper than now, `finish` at the next shallower; `peek` copies `b` bytes at `a` into the region; `mark` sets (b 1) or clears stop point `a`. */
export const COMMAND = { go: 1, step: 2, next: 3, finish: 4, peek: 5, mark: 6 } as const;
/** A stop point's byte: a breakpoint, or (while stepping) every one. */
const MARKED = 1, STEPPING = 2;

// ---- The program as bytes -------------------------------------------------------------------------

function leb(b: Uint8Array, at: number): [number, number] {
  let value = 0, shift = 0;
  for (;;) {
    const byte = b[at++]!;
    value += (byte & 0x7f) * 2 ** shift;
    shift += 7;
    if (!(byte & 0x80)) return [value, at];
  }
}
function skip(b: Uint8Array, at: number): number {
  while (b[at++]! & 0x80);
  return at;
}
/** The signed number at `at` (an i32.const's). */
function signedAt(b: Uint8Array, at: number): number {
  let value = 0, shift = 0, byte: number;
  do { byte = b[at++]!; value |= (byte & 0x7f) << shift; shift += 7; } while (byte & 0x80);
  return shift < 32 && byte & 0x40 ? value | (-1 << shift) : value;
}
function unsigned(n: number): number[] {
  const out: number[] = [];
  do { const byte = n & 0x7f; n = Math.floor(n / 128); out.push(n ? byte | 0x80 : byte); } while (n);
  return out;
}
function signed(n: number): number[] {
  const out: number[] = [];
  for (;;) {
    const byte = n & 0x7f;
    n >>= 7;
    if ((n === 0 && !(byte & 0x40)) || (n === -1 && byte & 0x40)) { out.push(byte); return out; }
    out.push(byte | 0x80);
  }
}

/** The position after the instruction at `at` (as toolchains/musl/poll-loops.ts reads them). Fails on anything it does not know. */
function next(b: Uint8Array, at: number): number {
  const op = b[at++]!;
  if (op >= 0x45 && op <= 0xc4) return at;                                           // arithmetic and conversions
  if (op >= 0x20 && op <= 0x26) return skip(b, at);                                  // locals, globals, table.get/set
  if (op >= 0x28 && op <= 0x3e) return skip(b, skip(b, at));                         // loads and stores
  if (op === 0x41 || op === 0x42) return skip(b, at);                                // i32.const, i64.const
  if (op === 0x02 || op === 0x03 || op === 0x04 || op === 0x06) return skip(b, at);  // block, loop, if, try
  if (op <= 0x01 || op === 0x05 || op === 0x0b || op === 0x0f || op === 0x0a || op === 0x19 || op === 0x1a || op === 0x1b || op === 0xd1) return at;
  if (op === 0x07 || op === 0x08 || op === 0x09 || op === 0x18 || op === 0x0c || op === 0x0d || op === 0x10 || op === 0x12 || op === 0x3f || op === 0x40 || op === 0xd0 || op === 0xd2) return skip(b, at);
  if (op === 0x11 || op === 0x13) return skip(b, skip(b, at));                       // call_indirect, return_call_indirect
  if (op === 0x43) return at + 4;
  if (op === 0x44) return at + 8;
  if (op === 0x0e) { let [n, p] = leb(b, at); while (n-- >= 0) p = skip(b, p); return p; } // br_table
  if (op === 0x1c) { const [n, p] = leb(b, at); return p + n; }                      // select with types
  if (op === 0x1f) {                                                                 // try_table
    let [n, p] = leb(b, skip(b, at));
    while (n-- > 0) { if (b[p++]! < 2) p = skip(b, p); p = skip(b, p); }
    return p;
  }
  if (op === 0xfc) {
    const [sub, p] = leb(b, at);
    if (sub <= 7) return p;
    if (sub === 8 || sub === 10 || sub === 12 || sub === 14) return skip(b, skip(b, p));
    if (sub <= 17) return skip(b, p);
  } else if (op === 0xfe) {
    const [sub, p] = leb(b, at);
    if (sub === 3) return p + 1;
    if (sub <= 2 || (sub >= 0x10 && sub <= 0x4e)) return skip(b, skip(b, p));
  }
  throw new Error(`instruction 0x${op.toString(16)} at ${at - 1} of the code is not known`);
}

interface Section { id: number; name: string; body: Uint8Array }

function sections(wasm: Uint8Array): Section[] {
  if (wasm.length < 8 || wasm[0] !== 0 || wasm[1] !== 0x61 || wasm[2] !== 0x73 || wasm[3] !== 0x6d) throw new Error("not a WebAssembly program");
  const out: Section[] = [];
  for (let at = 8; at < wasm.length;) {
    const id = wasm[at]!;
    const [size, start] = leb(wasm, at + 1);
    let name = "", from = start;
    if (id === 0) { const [n, p] = leb(wasm, start); name = new TextDecoder().decode(wasm.subarray(p, p + n)); from = p + n; }
    out.push({ id, name, body: wasm.subarray(from, start + size) });
    at = start + size;
  }
  return out;
}

/**
 * What is to be done to a program, and what a debugger needs of it: both sides make it from the program's bytes, and
 * agree on the stop points' numbers so.
 */
export interface Plan {
  /** The stop points, by number: where each is (an offset in the code section, before an instruction), ascending. */
  stops: number[];
  /** The local each passes as its frame base (-1: none known, and 0 is passed). */
  locals: number[];
  /** The program's own functions, in order: where each body begins and ends in the code section, and the bytes its prologue takes from the stack. */
  starts: number[]; ends: number[]; frames: number[];
  /**
   * For each of its functions, -1 if its frame is of a fixed size. One that moves the stack pointer again after its
   * prologue (a variable-length array, alloca) has here the local that holds its frame base, which is spilled around
   * its calls (`calls`: where each call instruction of such a function begins and ends); -2 if no such local was found.
   */
  spills: number[]; calls: number[];
  /** How many functions it imports (its own are numbered after them), which is ossys.syscall, which its entry (-1: none), and which global its stack pointer. */
  imported: number; syscall: number; entry: number; sp: number;
  info: Info; lines: Lines;
}

/** Reads `wasm` and decides its stop points. Throws, saying why, for a program that cannot have them. */
export function plan(wasm: Uint8Array): Plan {
  const all = sections(wasm);
  const by = (id: number) => all.find((s) => s.id === id)?.body;
  const custom = (name: string) => all.find((s) => s.id === 0 && s.name === name)?.body;
  const types = by(1), imports = by(2), functions = by(3), exports = by(7), code = by(10);
  if (!types || !imports || !functions || !code) throw new Error("it has no code");
  if (!by(5)) throw new Error("it imports its memory (a program with threads), which stage 0 does not debug");

  // Each type's parameters.
  const params: Uint8Array[] = [];
  { let [n, at] = leb(types, 0);
    while (n-- > 0) {
      if (types[at++] !== 0x60) throw new Error("a type that is not a function's");
      const [np, p] = leb(types, at);
      params.push(types.subarray(p, p + np));
      const [nr, q] = leb(types, p + np);
      at = q + nr;
    } }
  let imported = 0, syscall = -1;
  { let [n, at] = leb(imports, 0);
    const name = () => { const [len, p] = leb(imports, at); at = p + len; return new TextDecoder().decode(imports.subarray(p, at)); };
    const limits = () => { const flags = imports[at++]!; at = skip(imports, at); if (flags & 1) at = skip(imports, at); };
    while (n-- > 0) {
      const module = name(), field = name(), kind = imports[at++]!;
      if (kind === 0) {
        const [type, p] = leb(imports, at);
        if (module === "ossys" && field === "syscall" && params[type]?.length === 7) syscall = imported;
        imported++; at = p;
      } else if (kind === 1) { at++; limits(); } else if (kind === 2) limits(); else if (kind === 3) at += 2; else at = skip(imports, at + 1);
    } }
  if (syscall < 0) throw new Error("it is not one of OSSys's POSIX programs");
  const typeOf: number[] = [];
  { let [n, at] = leb(functions, 0); while (n-- > 0) { const [t, p] = leb(functions, at); typeOf.push(t); at = p; } }
  // The stack pointer: the global exported as __stack_pointer (the first, where it is not exported).
  let sp = 0, entry = -1;
  if (exports) {
    let [n, at] = leb(exports, 0);
    while (n-- > 0) {
      const [len, p] = leb(exports, at);
      const name = new TextDecoder().decode(exports.subarray(p, p + len)), kind = exports[p + len]!;
      const [index, q] = leb(exports, p + len + 1);
      if (kind === 3 && name === "__stack_pointer") sp = index;
      if (kind === 0 && name === "_start") entry = index;
      at = q;
    }
  }

  const out: Plan = { stops: [], locals: [], starts: [], ends: [], frames: [], spills: [], calls: [], imported, syscall, entry, sp, info: readInfo(custom), lines: readLines(custom) };
  const { info, lines } = out;
  // Each body: where it begins and ends, and where its instructions begin.
  const first: number[] = [], index = new Map<number, number>();
  { let [n, at] = leb(code, 0);
    while (n-- > 0) {
      const [size, start] = leb(code, at);
      let [groups, p] = leb(code, start);
      while (groups-- > 0) p = skip(code, p) + 1;
      index.set(start, out.starts.length);
      out.starts.push(start); out.ends.push(start + size); first.push(p);
      at = start + size;
    } }
  // The rows that begin statements, a sequence at a time: one is a function's if it begins where a body does and
  // ends within it (a function the linker dropped leaves a sequence at an address that means nothing).
  const wanted = new Map<number, number[]>();
  for (let i = 0, from = 0; i < lines.addr.length; i++) {
    if (!(lines.flags[i]! & ROW.end)) continue;
    const f = index.get(lines.addr[from]!);
    if (f !== undefined && lines.addr[i]! <= out.ends[f]!) {
      // From the end of the prologue: before it the frame base is not yet made.
      let begin = from + 1;
      for (let k = from; k < i; k++) if (lines.flags[k]! & ROW.prologueEnd) { begin = k; break; }
      const at = wanted.get(f) ?? [];
      for (let k = begin; k < i; k++) if (lines.flags[k]! & ROW.statement && lines.line[k]! > 0 && lines.addr[k]! >= first[f]!) at.push(lines.addr[k]!);
      wanted.set(f, at);
    }
    from = i + 1;
  }
  const bases = new Map(info.funcs.map((f) => [f.low, f.base]));
  // Every function is read once, an instruction at a time: for its stop points (only where an instruction begins),
  // and for what it does to the stack pointer. Values are followed along the code as written, branches unheeded: a
  // constant (CONST + c), the stack pointer less k (k, from 0), or unknown (NaN). The first `stack pointer - k` made
  // is the frame (the prologue, which after Asyncify is neither first in the body nor three instructions: its values
  // pass through locals); setting the stack pointer to that, or to what it was on entry, is the prologue and a
  // return, and to anything else is a frame that is not fixed.
  const CONST = 2 ** 40;
  const known = new Map<number, number>(), held = new Set<number>(), stack: number[] = [];
  for (let f = 0; f < out.starts.length; f++) {
    const at = wanted.get(f) ?? [];
    at.sort((x, y) => x - y);
    // The frame base's local must be one of the function's, and an i32.
    let local = at.length ? bases.get(out.starts[f]!) ?? -1 : -1;
    if (local >= 0) {
      const own = params[typeOf[f]!] ?? new Uint8Array();
      let type = own[local], seen = own.length;
      for (let [groups, p] = leb(code, out.starts[f]!); type === undefined && groups-- > 0;) {
        const [n, q] = leb(code, p);
        if (local < seen + n) type = code[q];
        seen += n; p = q + 1;
      }
      if (type !== 0x7f) local = -1;
    }
    let k = 0, frame = 0, moved = false;
    const end = out.ends[f]!, calls: number[] = [];
    known.clear(); held.clear(); stack.length = 0;
    for (let p = first[f]!; p < end;) {
      while (k < at.length && at[k]! < p) k++;
      if (at[k] === p) { out.stops.push(p); out.locals.push(local); while (at[k] === p) k++; }
      const q = next(code, p);
      const op = code[p]!;
      if (op === 0x20) stack.push(known.get(leb(code, p + 1)[0]) ?? NaN);
      else if (op === 0x41) stack.push(CONST + signedAt(code, p + 1));
      else if (op === 0x23) stack.push(leb(code, p + 1)[0] === sp ? 0 : NaN);
      else if (op === 0x21 || op === 0x22) {
        const l = leb(code, p + 1)[0], v = (op === 0x21 ? stack.pop() : stack.at(-1)) ?? NaN;
        if (v === v) known.set(l, v); else known.delete(l);
        if (frame > 0 && v === frame) held.add(l); else held.delete(l);
      } else if (op === 0x6b || op === 0x6a) {
        const b = stack.pop() ?? NaN, a = stack.pop() ?? NaN;
        // (stack pointer - k) - c and (stack pointer - k) + c; nothing else is followed.
        const v = a < CONST / 2 && b >= CONST / 2 ? (op === 0x6b ? a + (b - CONST) : a - (b - CONST)) : NaN;
        stack.push(v >= 0 && v < CONST / 2 ? v : NaN);
        if (frame === 0 && op === 0x6b && v > 0 && v < CONST / 2) frame = v;
      } else if (op === 0x24 && leb(code, p + 1)[0] === sp) {
        const v = stack.pop() ?? NaN;
        if (v !== 0 && !(frame > 0 && v === frame)) moved = true;
      } else {
        if (op === 0x10 || op === 0x11) calls.push(p, q);
        stack.length = 0;
      }
      p = q;
    }
    out.frames.push(frame);
    // A frame that is not fixed: the local DWARF names for its base, or one given the frame's address and nothing since.
    const spill = !moved ? -1 : local >= 0 ? local : held.size ? Math.min(...held) : -2;
    out.spills.push(spill);
    if (spill >= 0) out.calls.push(...calls);
  }
  return out;
}

export interface Rewritten {
  wasm: Uint8Array;
  /** Where the stop points' bytes are in the program's memory. */
  table: number;
  /** The function added (the one the checks call). */
  helper: number;
  /** Places in the rewritten program (offsets in the file, ascending) and the code-section offsets they had before: each body's start and each stop point. */
  now: number[]; was: number[];
}

/** The program with its checks. */
export function rewrite(wasm: Uint8Array, p: Plan): Rewritten {
  const all = sections(wasm);
  const body = (id: number) => all.find((s) => s.id === id)!;
  const types = body(1), functions = body(3), memory = body(5), code = body(10);
  // One more type, (i32, i32) -> (), and one more function of it, after the others: nothing is renumbered.
  const [typeCount, typesFrom] = leb(types.body, 0);
  const [functionCount, functionsFrom] = leb(functions.body, 0);
  const helper = p.imported + functionCount;
  // The memory: more pages at first (and at most), the table in them.
  const m = memory.body;
  if (m[0] !== 1 || m[1]! & ~1) throw new Error("its memory is of a kind stage 0 does not debug");
  const [initial, afterInitial] = leb(m, 2);
  const more = Math.max(1, Math.ceil(p.stops.length / PAGE));
  const table = initial * PAGE;
  if (initial + more > 65536) throw new Error("its memory has no room for the stop points");
  const limit = m[1]! & 1 ? unsigned(Math.min(65536, leb(m, afterInitial)[0] + more)) : [];

  const b = code.body;
  const out: Uint8Array[] = [Uint8Array.from(unsigned(functionCount + 1))];
  const now: number[] = [], was: number[] = [];
  // A function whose frame is not fixed: before each call sixteen bytes more of the stack with its frame base in
  // them, given back after it.
  const g = unsigned(p.sp);
  const before = (local: number) => Uint8Array.from([0x23, ...g, 0x41, 16, 0x6b, 0x24, ...g, 0x23, ...g, 0x20, ...unsigned(local), 0x36, 2, 0]);
  const after = Uint8Array.from([0x23, ...g, 0x41, 16, 0x6a, 0x24, ...g]);
  let at = out[0]!.length, k = 0, c = 0;
  for (let f = 0; f < p.starts.length; f++) {
    const start = p.starts[f]!, end = p.ends[f]!;
    // What is put in, and before which instruction: where several go before one, what ends a call, then the check, then what begins a call.
    const added: [number, number, Uint8Array][] = [];
    for (; k < p.stops.length && p.stops[k]! < end; k++) {
      const local = p.locals[k]!;
      added.push([p.stops[k]!, 1, Uint8Array.from([
        0x41, ...signed(table + k), 0x2d, 0, 0, 0x04, 0x40,                 // if (table[k])
        0x41, ...signed(k), ...(local < 0 ? [0x41, 0] : [0x20, ...unsigned(local)]), 0x10, ...unsigned(helper), 0x0b, // stop(k, frame base)
      ])]);
    }
    if (p.spills[f]! >= 0) {
      const spill = before(p.spills[f]!);
      for (; c < p.calls.length && p.calls[c]! < end; c += 2) added.push([p.calls[c]!, 2, spill], [p.calls[c + 1]!, 0, after]);
      added.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
    }
    const grown = added.reduce((n, a) => n + a[2].length, 0);
    const size = Uint8Array.from(unsigned(end - start + grown));
    out.push(size);
    at += size.length;
    now.push(at); was.push(start);
    let from = start, grew = 0;
    for (const [where, , bytes] of added) {
      out.push(b.subarray(from, where), bytes);
      grew += bytes.length;
      now.push(at + (where - start) + grew); was.push(where);
      from = where;
    }
    out.push(b.subarray(from, end));
    at += end - start + grown;
  }
  // stop(id, base): ossys.syscall(STOP, id, base, 0, 0, 0, 0), its answer dropped.
  const stop = [0, 0x41, ...signed(SYS_STOP), 0x20, 0, 0x20, 1, 0x41, 0, 0x41, 0, 0x41, 0, 0x41, 0, 0x10, ...unsigned(p.syscall), 0x1a, 0x0b];
  out.push(Uint8Array.from([...unsigned(stop.length), ...stop]));

  const replaced = new Map<Section, Uint8Array>([
    [types, Uint8Array.from([...unsigned(typeCount + 1), ...types.body.subarray(typesFrom), 0x60, 2, 0x7f, 0x7f, 0])],
    [functions, Uint8Array.from([...unsigned(functionCount + 1), ...functions.body.subarray(functionsFrom), ...unsigned(typeCount)])],
    [memory, Uint8Array.from([1, m[1]!, ...unsigned(initial + more), ...limit])],
    [code, concat(out)],
  ]);
  const pieces: Uint8Array[] = [wasm.subarray(0, 8)];
  let length = 8, codeAt = 0;
  for (const s of all) {
    const name = s.id === 0 ? [...unsigned(new TextEncoder().encode(s.name).length), ...new TextEncoder().encode(s.name)] : [];
    const content = replaced.get(s) ?? s.body;
    const head = Uint8Array.from([s.id, ...unsigned(name.length + content.length), ...name]);
    if (s === code) codeAt = length + head.length;
    pieces.push(head, content);
    length += head.length + content.length;
  }
  return { wasm: concat(pieces), table, helper, now: now.map((n) => n + codeAt), was };
}

function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

// ---- The program stopped --------------------------------------------------------------------------

export interface TraceOptions {
  /** The region's key, the program's path, and the root to read it from. */
  key: string; path: string; root: FsDescriptor;
  regions: SyncRegions | null; shared: SharedArrayBuffer | undefined;
  /** The process this is, and whether a process (the debugger's, which the region names) is still there. */
  pid: number; alive: (pid: number) => boolean;
}

/** The region is another program's: the one debugged started this one (a child's exec), which runs as it is and says nothing. */
export class Taken extends Error { readonly taken = true; }

/** A program being debugged: its rewritten module, and its side of the stops. */
export class Traced {
  readonly module: WebAssembly.Module;
  readonly #plan: Plan;
  readonly #code: Rewritten;
  readonly #alive: (pid: number) => boolean;
  /** The function each stop point is in. */
  readonly #within: Int32Array;
  /** The region's words and bytes, in the shared buffer (views that follow its growth), and where the region is. */
  readonly #words: Int32Array;
  readonly #bytes: Uint8Array;
  readonly #at: number;
  #memory!: WebAssembly.Memory;
  #sp!: WebAssembly.Global;
  /** Asyncify's state, in a program that has it: not 0 while the stack is being unwound or put back (a fork, a longjmp), when code is passed through, not run. */
  #moving: (() => number) | undefined;
  /** How it runs on: COMMAND.go, or a step, begun in function #fn0 at level #level0. */
  #mode: number = COMMAND.go;
  #level0 = -Infinity;
  #fn0 = -1;

  /** Reads the program, rewrites it and compiles that. Throws, saying why, if it cannot be debugged. */
  constructor(o: TraceOptions) {
    if (!o.regions || !o.shared) throw new Error("there is no shared buffer for the debugger to meet it in");
    const region = o.regions.keyed(o.key, REGION.size, false);
    if (!region.ok) throw new Error(`the debugger's region: ${region.error}`);
    this.#at = region.value.place().offset;
    this.#words = new Int32Array(o.shared);
    this.#bytes = new Uint8Array(o.shared);
    this.#alive = o.alive;
    const taken = () => { const now = Atomics.load(this.#words, (this.#at >> 2) + REGION.tracee); return now !== 0 && now !== o.pid; };
    if (taken()) { region.value.drop(); throw new Taken(); }
    const file = o.root.openAt(o.path.replace(/^\/+/, ""), FsOpenFlags.read, 0);
    if (!file.ok) throw new Error(`${o.path}: ${file.error}`);
    const parts: Uint8Array[] = [];
    for (;;) {
      const r = file.value.read(512 * 1024);
      if (!r.ok) throw new Error(`${o.path}: ${r.error}`);
      if (r.value.length === 0) break;
      parts.push(r.value);
    }
    file.value.drop();
    const wasm = concat(parts);
    this.#plan = plan(wasm);
    if (this.#plan.stops.length === 0) throw new Error("it has no line table this reads (build it with -ossys-debug, or by clang -g in OSSys)");
    this.#code = rewrite(wasm, this.#plan);
    this.module = new WebAssembly.Module(this.#code.wasm as Uint8Array<ArrayBuffer>);
    // (It is the one debugged from here: a program that could not be, a shell say, leaves the region to what it starts.)
    Atomics.compareExchange(this.#words, (this.#at >> 2) + REGION.tracee, 0, o.pid);
    if (taken()) { region.value.drop(); throw new Taken(); }
    const { stops, ends } = this.#plan;
    this.#within = new Int32Array(stops.length);
    for (let i = 0, f = 0; i < stops.length; i++) { while (ends[f]! <= stops[i]!) f++; this.#within[i] = f + this.#plan.imported; }
    // (Every frame is wanted: V8 shows ten unless asked. Firefox shows the innermost 128 at most.)
    (Error as unknown as { stackTraceLimit: number }).stackTraceLimit = Infinity;
  }

  /** Puts the stop's answer among the personality's imports. */
  wrap(imports: WebAssembly.Imports): void {
    const ossys = imports.ossys as Record<string, (...a: number[]) => number>;
    const syscall = ossys.syscall!;
    ossys.syscall = (n, a, b, c, d, e, f) => (n === SYS_STOP ? this.#check(a!, b!) : syscall(n, a!, b!, c!, d!, e!, f!));
  }

  /** The program is instantiated and has not begun: it stops here first (stop point -1), for its breakpoints to be set. */
  attach(instance: WebAssembly.Instance): void {
    this.#memory = instance.exports.memory as WebAssembly.Memory;
    this.#sp = instance.exports.__stack_pointer as WebAssembly.Global;
    this.#moving = instance.exports.asyncify_get_state as (() => number) | undefined;
    this.#halt(-1, 0, this.#sp.value as number, -Infinity);
  }

  #table(): Uint8Array { return new Uint8Array(this.#memory.buffer, this.#code.table, this.#plan.stops.length); }

  /** The program's frames on the stack, innermost first, without the function added: function and place in the rewritten file. Both engines write a frame as `wasm-function[N]:0x<offset in the file>`. */
  #stack(): [number, number][] {
    const frames: [number, number][] = [];
    for (const m of (new Error().stack ?? "").matchAll(/wasm-function\[(\d+)\]:0x([0-9a-f]+)/g)) if (Number(m[1]) !== this.#code.helper) frames.push([Number(m[1]), parseInt(m[2]!, 16)]);
    return frames;
  }

  /**
   * A check found its byte set. Where it is among the calls, for a step that passes over calls or leaves one, is told
   * from memory's stack, which grows down, and not by counting the engine's frames (Firefox shows 128 at most, and
   * reading them at every check passed is slow): a function's level is its frame base, and that of one with no frame
   * of its own, or none DWARF names, its stack pointer less a half, so that it lies below the function that called it
   * and above any it calls. Only two functions without frames at one stack pointer need the engine's stack: the one
   * the step began in is then the other's caller or not.
   */
  #check(id: number, base: number): number {
    if (this.#moving?.()) return 0;
    const sp = this.#sp.value as number, level = base ? base >>> 0 : (sp >>> 0) - 0.5;
    if (!(this.#table()[id]! & MARKED)) {
      const mode = this.#mode;
      if (mode === COMMAND.go) return 0;
      if (mode !== COMMAND.step) {
        if (level < this.#level0) return 0;
        const fn = this.#within[id]!;
        const deeper = level === this.#level0 && !base && fn !== this.#fn0 && this.#stack()[1]?.[0] === this.#fn0;
        if (deeper || (mode === COMMAND.finish && level === this.#level0 && (base !== 0 || fn === this.#fn0))) return 0;
      }
    }
    this.#halt(id, base, sp, level);
    return 0;
  }

  /** It runs on undebugged: its debugger has gone. */
  #free(): void {
    this.#table().fill(0);
    this.#mode = COMMAND.go;
    Atomics.store(this.#words, (this.#at >> 2) + REGION.state, STATE.running);
  }

  #halt(id: number, base: number, sp: number, level: number): void {
    const w = this.#words, r = this.#at >> 2, p = this.#plan, c = this.#code;
    const frames = id < 0 ? [] : this.#stack();
    if (this.#mode !== COMMAND.go) { const t = this.#table(); for (let i = 0; i < t.length; i++) t[i] = t[i]! & MARKED; }
    this.#mode = COMMAND.go;
    w[r + REGION.stop] = id; w[r + REGION.sp] = sp; w[r + REGION.count] = p.stops.length;
    // The frames. Each one's base is the one inside it plus that one's frame size: that is its stack pointer at the
    // call, which is its base, or (a frame that is not fixed) where it put its base; 0 where neither is known.
    const memory = new DataView(this.#memory.buffer);
    let n = 0, at = base || sp, lost = false;
    for (const [fn, pc] of frames) {
      if (n >= REGION.most) break;
      const own = fn - p.imported, spill = p.spills[own] ?? -1;
      if (n > 0 && !lost) { if (spill === -2 || at + 4 > memory.byteLength) lost = true; else if (spill >= 0) at = memory.getUint32(at, true); }
      let lo = 0, hi = c.now.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (c.now[mid]! <= pc) lo = mid; else hi = mid - 1; }
      const slot = r + REGION.first + n * 3;
      w[slot] = fn; w[slot + 1] = n === 0 ? p.stops[id]! : c.was[lo]! + (pc - c.now[lo]!); w[slot + 2] = lost ? 0 : at;
      at += p.frames[own] ?? 0;
      n++;
    }
    w[r + REGION.frames] = n;
    w[r + REGION.cut] = frames.length > 0 && p.entry >= 0 && frames.at(-1)![0] !== p.entry ? 1 : 0;
    Atomics.store(w, r + REGION.state, STATE.stopped);
    Atomics.notify(w, r + REGION.state);
    for (;;) {
      if (Atomics.wait(w, r + REGION.command, 0, WATCH) === "timed-out") {
        const debuggerPid = Atomics.load(w, r + REGION.debugger);
        if (debuggerPid > 0 && !this.#alive(debuggerPid)) { this.#free(); return; }
        continue;
      }
      const command = Atomics.load(w, r + REGION.command), a = w[r + REGION.a]!, b = w[r + REGION.b]!;
      let go = false;
      if (command === COMMAND.peek) {
        const memory = new Uint8Array(this.#memory.buffer), from = a >>> 0;
        const length = Math.max(0, Math.min(b, REGION.size - REGION.bytes, memory.length - from));
        this.#bytes.set(memory.subarray(from, from + length), this.#at + REGION.bytes);
        w[r + REGION.b] = length;
      } else if (command === COMMAND.mark) {
        const t = this.#table();
        if (a >= 0 && a < t.length) t[a] = b ? MARKED : 0; else w[r + REGION.b] = -1;
      } else if (command >= COMMAND.go && command <= COMMAND.finish) {
        this.#mode = command; this.#level0 = level; this.#fn0 = id < 0 ? -1 : this.#within[id]!;
        if (command !== COMMAND.go) { const t = this.#table(); for (let i = 0; i < t.length; i++) t[i] = t[i]! | STEPPING; }
        Atomics.store(w, r + REGION.state, STATE.running);
        go = true;
      }
      Atomics.store(w, r + REGION.command, 0);
      Atomics.notify(w, r + REGION.command);
      if (go) return;
    }
  }
}
