// poll-loops: makes a compiled program look for signals while it computes.
//
// A process is told about a signal when it next calls the system. A program in a loop that
// makes no system calls (`while :; do :; done` in bash, `while True: pass` in Python) would
// never hear Ctrl-C. So every loop in the program is given a counter: once in every
// PERIOD times round any loop, the program makes a system call that does nothing
// (OSSys's own 1104, which the personality answers as sched_yield), and the personality runs
// the handlers of whatever signals have arrived inside the call (not after it, as for the
// program's other calls: the answer here is dropped).
//
// Usage: node poll-loops.ts <file.wasm>   (rewritten in place)
//
// It works on the binary directly. After each `loop` it inserts:
//
//   counter -= 1; if (counter == 0) { counter = PERIOD; ossys.syscall(1104, 0, ...); }
//
// `counter` is a new global, added after the existing ones, so nothing is renumbered.
//
// A program with exceptions (C++ built with them) is given one
// thing more. Asyncify, which fork, setjmp and longjmp stand on, does not instrument the body of
// a `catch`: a stack being unwound for one of those would come back into such code and carry on
// as if the call had returned. So after every call made from inside a catch body the program
// asks the personality whether that is what is happening (OSSys's own system call, which costs
// one call out and answers 0), and the personality ends the program, saying why, if it is.
// "Inside a catch body" is as the compiler laid the code out: a handler, the clean-up that runs
// destructors while an exception passes, and code that can only be reached through a handler.
// Sections it does not read (the tag section of a program with exceptions among them) are
// written back as they were.
// ossys-cc runs this before Asyncify, which then treats the added code like any other.
import { readFileSync, writeFileSync } from "node:fs";

const PERIOD = 1 << 17;
const OSSYS_SYS_POLL = 1104;
const OSSYS_SYS_CAUGHT = 1102;

const file = process.argv[2];
if (!file) throw new Error("usage: poll-loops <file.wasm>");
const wasm = readFileSync(file);
if (wasm.readUInt32LE(0) !== 0x6d736100) throw new Error(`${file} is not a WebAssembly binary`);

/** Reads an unsigned LEB128 number: [value, position after it]. */
function leb(buf: Uint8Array, at: number): [number, number] {
  let value = 0, shift = 0;
  for (;;) {
    const b = buf[at++]!;
    value += (b & 0x7f) * 2 ** shift;
    shift += 7;
    if (!(b & 0x80)) return [value, at];
  }
}
/** The position after a LEB128 number of any kind. */
function skip(buf: Uint8Array, at: number): number {
  while (buf[at++]! & 0x80);
  return at;
}
function unsigned(n: number): number[] {
  const out: number[] = [];
  do {
    const b = n & 0x7f;
    n = Math.floor(n / 128);
    out.push(n ? b | 0x80 : b);
  } while (n);
  return out;
}
function signed(n: number): number[] {
  const out: number[] = [];
  for (;;) {
    const b = n & 0x7f;
    n >>= 7;
    if ((n === 0 && !(b & 0x40)) || (n === -1 && b & 0x40)) { out.push(b); return out; }
    out.push(b | 0x80);
  }
}

// ---- Sections ---------------------------------------------------------------------------------

interface Section { id: number; body: Uint8Array }
const sections: Section[] = [];
for (let at = 8; at < wasm.length;) {
  const id = wasm[at]!;
  const [size, start] = leb(wasm, at + 1);
  sections.push({ id, body: wasm.subarray(start, start + size) });
  at = start + size;
}
const section = (id: number) => sections.find((s) => s.id === id);

// ---- Imports: find ossys.syscall, and count imported globals ------------------------------------

let syscall = -1;
let importedGlobals = 0;
const imports = section(2);
if (imports) {
  const b = imports.body;
  let [count, at] = leb(b, 0);
  let functions = 0;
  const name = (): string => {
    const [len, start] = leb(b, at);
    at = start + len;
    return Buffer.from(b.subarray(start, at)).toString("utf8");
  };
  const limits = () => {
    const flags = b[at++]!;
    at = skip(b, at);
    if (flags & 1) at = skip(b, at);
  };
  while (count-- > 0) {
    const module = name(), field = name();
    const kind = b[at++]!;
    if (kind === 0) {
      if (module === "ossys" && field === "syscall") syscall = functions;
      functions++;
      at = skip(b, at);
    } else if (kind === 1) { at++; limits(); }
    else if (kind === 2) limits();
    else if (kind === 3) { at += 2; importedGlobals++; }
    else if (kind === 4) { at++; at = skip(b, at); }
    else throw new Error(`poll-loops: unknown import kind ${kind}`);
  }
}
const globals = section(6);
const code = section(10);
// Not an ossys POSIX program (or one with no code): nothing to do.
if (syscall < 0 || !globals || !code) process.exit(0);

// ---- The counter: one more global, after the others ---------------------------------------------

const [definedGlobals, globalsStart] = leb(globals.body, 0);
const counter = importedGlobals + definedGlobals;
globals.body = Uint8Array.from([
  ...unsigned(definedGlobals + 1), ...globals.body.subarray(globalsStart),
  0x7f, 0x01, 0x41, ...signed(PERIOD), 0x0b, // (global (mut i32) (i32.const PERIOD))
]);

const G = unsigned(counter);
const check = Uint8Array.from([
  0x23, ...G, 0x41, 0x01, 0x6b, 0x24, ...G, // counter = counter - 1
  0x23, ...G, 0x45, 0x04, 0x40,             // if (counter == 0)
  0x41, ...signed(PERIOD), 0x24, ...G,      //   counter = PERIOD
  0x41, ...signed(OSSYS_SYS_POLL), 0x41, 0, 0x41, 0, 0x41, 0, 0x41, 0, 0x41, 0, 0x41, 0,
  0x10, ...unsigned(syscall), 0x1a,         //   ossys.syscall(1104, 0, 0, 0, 0, 0, 0), result dropped
  0x0b,
]);

/** After a call from inside a catch body: ossys.syscall(caught, 0, 0, 0, 0, 0, 0), result dropped. */
const caught = Uint8Array.from([0x41, ...signed(OSSYS_SYS_CAUGHT), 0x41, 0, 0x41, 0, 0x41, 0, 0x41, 0, 0x41, 0, 0x41, 0, 0x10, ...unsigned(syscall), 0x1a]);

// ---- Code: find every loop ----------------------------------------------------------------------

/** The position after the instruction at `at`. Fails on anything it does not know. */
function next(b: Uint8Array, at: number): number {
  const op = b[at++]!;
  if (op === 0x02 || op === 0x03 || op === 0x04) return skip(b, at);                 // block, loop, if: block type
  if (op <= 0x01 || op === 0x05 || op === 0x0b || op === 0x0f) return at;            // unreachable, nop, else, end, return
  // Exception handling (a C++ program built with exceptions): the legacy instructions, which are
  // what clang is told to emit, and the newer try_table and throw_ref, so that neither form stops this.
  if (op === 0x06) return skip(b, at);                                               // try: block type
  if (op === 0x07 || op === 0x08) return skip(b, at);                                // catch, throw: tag
  if (op === 0x09 || op === 0x18) return skip(b, at);                                // rethrow, delegate: label
  if (op === 0x0a || op === 0x19) return at;                                         // throw_ref, catch_all
  if (op === 0x1f) {                                                                 // try_table: block type, then its catches
    let [n, p] = leb(b, skip(b, at));
    while (n-- > 0) {
      const kind = b[p++]!;
      if (kind > 3) throw new Error(`poll-loops: unknown catch kind ${kind} in a try_table`);
      if (kind < 2) p = skip(b, p);                                                  // catch, catch_ref: tag
      p = skip(b, p);                                                                // label
    }
    return p;
  }
  if (op === 0x0c || op === 0x0d || op === 0x10 || op === 0x12) return skip(b, at);  // br, br_if, call, return_call
  if (op === 0x0e) {                                                                 // br_table
    let [n, p] = leb(b, at);
    while (n-- >= 0) p = skip(b, p);
    return p;
  }
  if (op === 0x11 || op === 0x13) return skip(b, skip(b, at));                       // call_indirect, return_call_indirect
  if (op === 0x1a || op === 0x1b) return at;                                         // drop, select
  if (op === 0x1c) { const [n, p] = leb(b, at); return p + n; }                      // select with types
  if (op >= 0x20 && op <= 0x26) return skip(b, at);                                  // locals, globals, table.get/set
  if (op >= 0x28 && op <= 0x3e) return skip(b, skip(b, at));                         // loads and stores: align, offset
  if (op === 0x3f || op === 0x40) return skip(b, at);                                // memory.size, memory.grow
  if (op === 0x41 || op === 0x42) return skip(b, at);                                // i32.const, i64.const
  if (op === 0x43) return at + 4;                                                    // f32.const
  if (op === 0x44) return at + 8;                                                    // f64.const
  if (op >= 0x45 && op <= 0xc4) return at;                                           // arithmetic and conversions
  if (op === 0xd0 || op === 0xd2) return skip(b, at);                                // ref.null, ref.func
  if (op === 0xd1) return at;                                                        // ref.is_null
  if (op === 0xfc) {
    const [sub, p] = leb(b, at);
    if (sub <= 7) return p;                                                          // saturating truncations
    if (sub === 8 || sub === 10 || sub === 12 || sub === 14) return skip(b, skip(b, p)); // memory.init/copy, table.init/copy
    if (sub === 9 || sub === 11 || sub === 13 || (sub >= 15 && sub <= 17)) return skip(b, p); // data.drop, memory.fill, elem.drop, table.grow/size/fill
    throw new Error(`poll-loops: unknown instruction 0xfc ${sub}`);
  }
  if (op === 0xfd) {                                                                 // SIMD (a program built with -msimd128)
    const [sub, p] = leb(b, at);
    if (sub <= 11 || sub === 92 || sub === 93) return skip(b, skip(b, p));           // v128.load..., v128.store, load32_zero, load64_zero: memarg
    if (sub === 12 || sub === 13) return p + 16;                                     // v128.const, i8x16.shuffle: 16 bytes
    if (sub >= 21 && sub <= 34) return p + 1;                                        // extract_lane, replace_lane: the lane
    if (sub >= 84 && sub <= 91) return skip(b, skip(b, p)) + 1;                      // load_lane, store_lane: memarg, the lane
    if (sub <= 0x113) return p;                                                      // the rest, the relaxed ones (from 0x100) too
    throw new Error(`poll-loops: unknown instruction 0xfd ${sub}`);
  }
  if (op === 0xfe) {                                                                 // atomics (programs with threads)
    const [sub, p] = leb(b, at);
    if (sub === 3) return p + 1;                                                     // atomic.fence: a reserved byte
    if (sub <= 2 || (sub >= 0x10 && sub <= 0x4e)) return skip(b, skip(b, p));        // notify, waits, loads, stores, rmw: memarg
    throw new Error(`poll-loops: unknown instruction 0xfe ${sub}`);
  }
  throw new Error(`poll-loops: unknown instruction 0x${op.toString(16)} at code offset ${at - 1}`);
}

const b = code.body;
const out: Uint8Array[] = [];
let loops = 0, catches = 0;
let [count, at] = leb(b, 0);
out.push(Uint8Array.from(unsigned(count)));
while (count-- > 0) {
  const [size, start] = leb(b, at);
  const end = start + size;
  // Local declarations, then instructions to the end of the body.
  let [groups, p] = leb(b, start);
  while (groups-- > 0) p = skip(b, p) + 1;
  const parts: Uint8Array[] = [];
  let from = start;
  let grown = 0;
  // The blocks open at this point, innermost last: true for a try whose catch body this is.
  const open: boolean[] = [];
  let catching = 0;
  while (p < end) {
    const op = b[p]!;
    p = next(b, p);
    if (op === 0x02 || op === 0x03 || op === 0x04 || op === 0x06 || op === 0x1f) open.push(false);
    else if ((op === 0x07 || op === 0x19) && open.length && !open[open.length - 1]) { open[open.length - 1] = true; catching++; }
    else if ((op === 0x0b || op === 0x18) && open.pop()) catching--;   // end, delegate (the function's own end finds nothing open)
    if (op === 0x03) {
      parts.push(b.subarray(from, p), check);
      from = p;
      grown += check.length;
      loops++;
    } else if (catching > 0 && (op === 0x10 || op === 0x11)) {
      parts.push(b.subarray(from, p), caught);
      from = p;
      grown += caught.length;
      catches++;
    }
  }
  if (p !== end) throw new Error("poll-loops: a function body did not end where its size says");
  parts.push(b.subarray(from, end));
  out.push(Uint8Array.from(unsigned(size + grown)), ...parts);
  at = end;
}
code.body = Buffer.concat(out);

// ---- Write it back --------------------------------------------------------------------------------

const pieces: Uint8Array[] = [wasm.subarray(0, 8)];
for (const s of sections) pieces.push(Uint8Array.from([s.id, ...unsigned(s.body.length)]), s.body);
writeFileSync(file, Buffer.concat(pieces));
if (process.env.OSSYS_CC_VERBOSE) console.error(`poll-loops: ${loops} loops${catches ? `, ${catches} calls in catch bodies` : ""} in ${file}`);
