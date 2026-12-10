// sjlj-cleanups: compiles C++ for `ossys-cc -ossys-sjlj` with exceptions so that a longjmp back to a
// function's own setjmp does not run that function's clean-ups (toolchains/musl/dl/sjlj.c).
//
// Usage (ossys-cc runs it for such a compile, and for a link given sources):
//   node sjlj-cleanups.ts <clang> <clang's arguments...>
//       compiles as clang would (a C++ source given with -c, as below; anything else as it is)
//   node sjlj-cleanups.ts --objects <dir> <n> <clang> <clang's arguments...>
//       compiles each C++ source of a link into <dir>, and prints the link's arguments, all but the first
//       n (ossys-cc's own), with each such source replaced by its object, each ended by a NUL
//
// LLVM lowers a function that calls setjmp (-mllvm -wasm-enable-sjlj, in the back end) by catching
// longjmp's tag, __c_longjmp, around everything in it, and jumping back to the setjmp when the
// jmp_buf thrown with is the function's own. But a clean-up (the destructors an exception runs as it
// passes, a cleanuppad) catches every exception, a longjmp too, and the lowering sends it on to that
// catch afterwards: so a longjmp to this very frame first ran the destructors of what was live in it,
// then came back to the setjmp, where those objects are still in use, and each was destroyed again
// at the end of its scope (qpdf's Pl_DCT: a std::string freed twice). LLVM's lowering says as much of
// itself. The fix is made here, in the IR the front end and the optimiser produced, before the back
// end lowers it, so that nothing of LLVM's is changed. (It cannot be made in the linked program: a
// clean-up there also moves values the lowering's catch reads.)
//
// The source is compiled to IR (-S -emit-llvm, every flag as given), and in each function that calls
// setjmp and has clean-ups, every unwind edge to a clean-up (from an invoke, a catchswitch or a
// cleanupret) is sent first through a catch of __c_longjmp of its own (one an edge, or one a funclet):
//
//   catchswitch [catchpad: catch __c_longjmp] unwind to the clean-up
//     ours (the jmp_buf was set by a setjmp of this invocation):
//       leave the catchpad, and longjmp again from outside it (__ossys_sjlj_rethrow, sjlj.c): the lowering's own catch takes it,
//       straight back to the setjmp, past the clean-up
//     another frame's: longjmp again from inside the catchpad, which unwinds into the clean-up, as before
//
// "Of this invocation" is known by an address in the function's frame that is written into the
// jmp_buf's third word (LLVM's setjmp uses the first two; musl's jmp_buf has eight) before each
// setjmp, as LLVM itself tells its setjmps apart. Frames between a longjmp and its setjmp still run
// their clean-ups, as an exception does, and a C++ `catch`, `catch (...)` included, catches only C++'s
// tag, so it never sees a longjmp. The IR is then compiled to the object (-Xclang -disable-llvm-optzns:
// optimised once only). A source with nothing to change costs the IR written and read again; its
// object is the same as compiling it in one step (the IR keeps the order of each value's uses).
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

const argv = process.argv.slice(2);
let objects: string | undefined, own = 0;
if (argv[0] === "--objects") { objects = argv[1]; own = Number(argv[2]); argv.splice(0, 3); }
const [clang, ...args] = argv;
if (!clang || (objects !== undefined && !(own >= 0))) throw new Error("usage: sjlj-cleanups [--objects <dir> <n>] <clang> <arguments...>");

function run(argv: string[]): void {
  const r = spawnSync(clang!, argv, { stdio: "inherit" });
  if (r.error) throw r.error;
  if (r.status !== 0) process.exit(r.status ?? 1);
}

// ---- The IR ---------------------------------------------------------------------------------------

/** The value passed as the one argument of a call whose argument list starts at `from` (after its "("). */
function argument(line: string, from: number): string {
  let depth = 0, i = from;
  for (; i < line.length; i++) {
    const c = line[i];
    if (c === "(" || c === "[" || c === "{" || c === "<") depth++;
    else if (c === ")" || c === "]" || c === "}" || c === ">") { if (depth === 0) break; depth--; }
  }
  let arg = line.slice(from, i).trim();
  if (!arg.startsWith("ptr ")) throw new Error(`sjlj-cleanups: a setjmp whose argument it cannot read: ${line.trim()}`);
  arg = arg.slice(4).trim();
  const attribute = /^(noundef|nonnull|noalias|nocapture|readonly|writeonly|readnone|returned|nofree|align \d+|dereferenceable(_or_null)?\(\d+\)|captures\([^)]*\))\s+/;
  for (let m = attribute.exec(arg); m; m = attribute.exec(arg)) arg = arg.slice(m[0].length);
  return arg;
}

const LABEL = /^([-a-zA-Z$._0-9]+):(\s|$)/;
const SETJMP = /\b(call|invoke)\b[^@]*@_?setjmp\(/;

/** The module's text, changed where a function needs it. */
function transform(text: string): string {
  if (!/@_?setjmp\(/.test(text) || !text.includes("cleanuppad within")) return text;
  const lines = text.split("\n");
  const out: string[] = [];
  let changed = false;
  for (let i = 0; i < lines.length;) {
    if (!lines[i]!.startsWith("define ")) { out.push(lines[i++]!); continue; }
    let end = i;
    while (lines[end] !== "}") end++;
    const body = lines.slice(i, end + 1);
    const done = fn(body);
    if (done) changed = true;
    out.push(...(done ?? body));
    i = end + 1;
  }
  if (!changed) return text;
  // (What the use-lists' order was is no longer so where uses were added: those directives go.)
  for (let i = out.length - 1; i >= 0; i--) if (/^\s*uselistorder(_bb)? /.test(out[i]!)) out.splice(i, 1);
  if (!/^declare [^\n]*@llvm\.wasm\.catch\(/m.test(text)) out.push("declare ptr @llvm.wasm.catch(i32 immarg)");
  out.push("declare void @__ossys_sjlj_rethrow(ptr, i32) noreturn");
  return out.join("\n");
}

/** One function (its `define` line to its `}`), changed; or undefined when there is nothing to change. */
function fn(body: string[]): string[] | undefined {
  if (!body.some((l) => SETJMP.test(l)) || !body.some((l) => l.includes("= cleanuppad within "))) return undefined;
  // The clean-up blocks: each one's label, the parent of its pad, and its phis.
  const cleanups = new Map<string, { parent: string; phis: number[] }>();
  for (let i = 1; i < body.length - 1; i++) {
    const m = LABEL.exec(body[i]!);
    if (!m) continue;
    const phis: number[] = [];
    let j = i + 1;
    while (/^\s+%\S+ = phi /.test(body[j]!)) phis.push(j++);
    const pad = /^\s+%\S+ = cleanuppad within (none|%\S+) \[/.exec(body[j]!);
    if (pad) cleanups.set(m[1]!, { parent: pad[1]!, phis });
  }
  // Each pad's parent: a catchpad's is its catchswitch, a catchswitch's or a cleanuppad's what it is within.
  const parentOf = new Map<string, string>();
  for (const line of body) {
    const m = /^\s+(%\S+) = (?:catchpad|cleanuppad|catchswitch) within (%\S+|none) /.exec(line);
    if (m) parentOf.set(m[1]!, m[2]!);
  }
  // Each edge to a clean-up gets a catch of its own, named by the block it leaves: a catchswitch
  // block reached from several places would need phis for what the lowering's catch reads, and the
  // back end loses such a phi when it is used past a catchret (the values reached the setjmp's
  // continuation unset: qpdf's Pl_DCT threw an empty message). But the edges that leave one funclet
  // (a catchswitch with its catchpads, or a cleanuppad, with what is inside them) must keep one
  // destination, so they share one, named by the outermost funclet they leave.
  const entry = LABEL.exec(body[1]!)?.[1] ?? String(Math.max(-1, ...[...body[0]!.matchAll(/%(\d+)\b/g)].map((m) => Number(m[1]))) + 1);
  const groups = new Map<string, { to: string; from: Set<string> }>();
  let block = entry;
  const lines = body.map((line, i) => {
    const label = i > 0 ? LABEL.exec(line) : null;
    if (label) block = label[1]!;
    return line.replace(/unwind label %([-a-zA-Z$._0-9]+)/g, (all, to: string) => {
      if (!cleanups.has(to)) return all;
      let funclet = /^\s+(%\S+) = catchswitch within /.exec(line)?.[1] ?? /^\s+cleanupret from (%\S+) /.exec(line)?.[1];
      if (!funclet) funclet = /"funclet"\(token (%[-a-zA-Z$._0-9]+)\)/.exec(body[i - 1]!)?.[1];
      // The outermost funclet the edge leaves (none: it goes to a pad inside the one it is in).
      const into = cleanups.get(to)!.parent;
      while (funclet && funclet !== into && parentOf.get(funclet) !== into) funclet = parentOf.get(funclet);
      if (funclet === into || funclet === "none") funclet = undefined;
      const key = funclet ? `f.${funclet.slice(1)}` : block;
      const group = groups.get(key) ?? { to, from: new Set<string>() };
      if (group.to !== to) throw new Error(`sjlj-cleanups: a funclet that unwinds to two places: ${line.trim()}`);
      group.from.add(block);
      groups.set(key, group);
      return `unwind label %ossys.lj.${key}`;
    });
  });
  if (!groups.size) return undefined;

  const added: string[] = [];
  for (const [key, { to, from }] of groups) {
    const { parent, phis } = cleanups.get(to)!;
    const p = `%ossys.lj.${key}`;
    // (The clean-up's phis now have this block where they had the edge's.)
    if (phis.length && from.size > 1) throw new Error(`sjlj-cleanups: a clean-up with phis reached from several blocks of one funclet: ${to}`);
    for (const at of phis) for (const b of from) lines[at] = lines[at]!.replaceAll(`, %${b} ]`, `, ${p} ]`);
    // (Inside a funclet, the call that goes back is the parent's: the lowering sends it where the parent unwinds to.)
    const funclet = parent === "none" ? "" : ` [ "funclet"(token ${parent}) ]`;
    added.push(
      `ossys.lj.${key}:`,
      `  ${p}.cs = catchswitch within ${parent} [label ${p}.pad] unwind label %${to}`,
      `ossys.lj.${key}.pad:`,
      `  ${p}.cp = catchpad within ${p}.cs []`,
      `  ${p}.thrown = call ptr @llvm.wasm.catch(i32 1)`,
      `  ${p}.env = load ptr, ptr ${p}.thrown, align 4`,
      `  ${p}.at = getelementptr inbounds i8, ptr ${p}.thrown, i32 4`,
      `  ${p}.val = load i32, ptr ${p}.at, align 4`,
      `  ${p}.word = getelementptr inbounds i8, ptr ${p}.env, i32 8`,
      `  ${p}.whose = load ptr, ptr ${p}.word, align 4`,
      `  ${p}.ours = icmp eq ptr ${p}.whose, %ossys.lj.id`,
      `  br i1 ${p}.ours, label ${p}.leave, label ${p}.on`,
      `ossys.lj.${key}.on:`,
      `  call void @__ossys_sjlj_rethrow(ptr ${p}.env, i32 ${p}.val) [ "funclet"(token ${p}.cp) ]`,
      `  unreachable`,
      `ossys.lj.${key}.leave:`,
      `  catchret from ${p}.cp to label ${p}.back`,
      `ossys.lj.${key}.back:`,
      `  call void @__ossys_sjlj_rethrow(ptr ${p}.env, i32 ${p}.val)${funclet}`,
      `  unreachable`,
    );
  }

  // The invocation's mark (an address in its frame), written into each jmp_buf before setjmp.
  const result: string[] = [lines[0]!];
  let first = 1;
  if (LABEL.test(lines[1]!)) result.push(lines[first++]!);
  result.push("  %ossys.lj.id = alloca i8, align 1");
  let n = 0;
  for (let i = first; i < lines.length - 1; i++) {
    const line = lines[i]!;
    const m = SETJMP.exec(line);
    if (m) {
      const env = argument(line, line.indexOf("setjmp(", m.index) + "setjmp(".length);
      result.push(`  %ossys.lj.w${n} = getelementptr inbounds i8, ptr ${env}, i32 8`, `  store ptr %ossys.lj.id, ptr %ossys.lj.w${n}, align 4`);
      n++;
    }
    result.push(line);
  }
  result.push(...added, "}");
  return result;
}

// ---- The command line ---------------------------------------------------------------------------

// Options whose value is the next argument.
const VALUED = new Set(["-o", "-x", "-I", "-isystem", "-idirafter", "-iquote", "-include", "-imacros", "-MF", "-MT", "-MQ", "-MJ",
  "-Xclang", "-mllvm", "-target", "-D", "-U", "-Xpreprocessor", "-Xassembler", "-Xlinker", "-L", "-isysroot", "-iprefix",
  "-iwithprefix", "-iwithprefixbefore", "-ivfsoverlay", "-arch", "--sysroot", "-include-pch", "-F", "-u", "-z"]);
const SOURCE = /\.(cc|cpp|cxx|c\+\+|C|cp|CPP|ii)$/;   // (C++: C has no clean-ups)

const sources: number[] = [];
let output: string | undefined;
let plain = false;
for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (VALUED.has(a)) {
    if (a === "-o") output = args[i + 1];
    if (a === "-x") plain = true;   // (a language named: compiled as given)
    i++;
    continue;
  }
  if (["-E", "-S", "-M", "-MM", "-fsyntax-only", "-emit-llvm", "-###", "-flto"].includes(a) || a.startsWith("-flto=")) plain = true;
  if (a === "-") plain = true;
  if (!a.startsWith("-") && SOURCE.test(a)) sources.push(i);
  else if (!a.startsWith("-") && objects === undefined && /\.(c|i|s|S)$/.test(a)) plain = true;   // (C or assembly: as given)
}

if (objects !== undefined) {
  // A link: each C++ source compiled into the directory, and the link's arguments printed with its object.
  const link = args.slice(own);
  if (!plain) {
    const linkOnly = new Set(["-o", "-Xlinker", "-L", "-u", "-z"]);
    sources.forEach((at, n) => {
      const object = `${objects}/${n}-${basename(args[at]!).replace(/\.[^.]*$/, "")}.o`;
      const compile: string[] = [];
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (VALUED.has(a)) { if (!linkOnly.has(a)) compile.push(a, args[i + 1]!); i++; continue; }
        if (!a.startsWith("-")) continue;   // this source, and the link's other inputs
        if (/^-(Wl,|l|L|shared$|static$|nostartfiles$|nodefaultlibs$|nostdlib$|rdynamic$|M)/.test(a)) continue;
        compile.push(a);
      }
      compileOne(args[at]!, object, [...compile, "-c"], false);
      link[at - own] = object;
    });
  }
  process.stdout.write(link.map((a) => a + "\0").join(""));
  process.exit(0);
}

if (plain || !args.includes("-c") || sources.length === 0 || (output !== undefined && sources.length > 1)) {
  run(args);
  process.exit(0);
}

const deps = args.some((a) => a === "-MD" || a === "-MMD");

/** What the second step, IR to object, takes of the arguments: what the back end reads. */
function backEnd(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-mllvm" || a === "-target") { out.push(a, args[i + 1]!); i++; continue; }
    if (VALUED.has(a)) { i++; continue; }
    if (/^-(O|g|m|f|w$|pthread$|-target=|target=)/.test(a) && !/^-std=/.test(a)) out.push(a);
  }
  return out;
}

for (const at of sources) {
  const object = output ?? basename(args[at]!).replace(/\.[^.]*$/, "") + ".o";
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-o") { i++; continue; }
    if (!sources.includes(i)) rest.push(args[i]!);
  }
  compileOne(args[at]!, object, rest, deps);
}

/** Compiles one C++ source to an object: `rest` is every other argument, `-c` among them. */
function compileOne(source: string, object: string, rest: string[], deps: boolean): void {
  const ir = `${object}.ossys-sjlj.ll`;
  // 1. Source to IR, every argument as given (a dependency file still names the object).
  // (With the use-lists' order, so that the object is the one a single step makes.)
  const first = [...rest.map((a) => (a === "-c" ? "-S" : a)), source, "-emit-llvm", "-Xclang", "-emit-llvm-uselists", "-o", ir];
  if (deps && !rest.includes("-MT") && !rest.includes("-MQ")) first.push("-MT", object);
  if (deps && !rest.includes("-MF")) first.push("-MF", object.replace(/\.[^./]*$/, "") + ".d");
  run(first);
  try {
    const text = readFileSync(ir, "utf8");
    const changed = transform(text);
    if (changed !== text) writeFileSync(ir, changed);
    // 2. IR to object, optimised once only.
    run([...backEnd(rest), "-Wno-unused-command-line-argument", "-Xclang", "-disable-llvm-optzns", "-c", ir, "-o", object]);
  } finally {
    rmSync(ir, { force: true });
  }
}
