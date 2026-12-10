// freeze-build: a wait-path build after the link, for a port's program that ossys-cc will not give a list itself
// (9 Dec 2026): one built with threads, -ossys-sjlj or exceptions. ossys-cc's own wait-path build
// (OSSYS_CC_FREEZE_LIST) refuses those, and changing ossys-cc changes the C library's stamp, which
// rebuilds every port; the same steps run here on the linked program instead, from the port's recipe.
//
//   node packages/cli/src/freeze-build.ts <linked.wasm> <list> <out.wasm>
//
// <linked.wasm> is the program as ossys-cc linked it, keeping its function names (no -Wl,--strip-all; a port whose
// link runs Binaryen anyway, OSSYS_CC_FPCAST, is linked with OSSYS_CC_DEBUG=1). With <list> (one function a line,
// # starts a comment; recorded by packages/cli/src/freeze-list.ts on <linked.wasm>), only those functions are
// instrumented with Asyncify, then Binaryen's -O1, with the features the program uses (threads: a shared memory;
// exceptions: a tag); then freeze-section.ts writes the list's function numbers into the section "ossys.freeze" and
// takes the names out; for a program with exceptions, the section "ossys.caught" says where its calls inside a catch
// body are (below). Without <list> (no file yet) the program is copied with its names taken out, as --strip-all
// would. Nothing is done when <out.wasm> is newer than both inputs and this tool, so a recipe calls it on every run
// and a list recorded again needs no rebuild of the port.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

//   node packages/cli/src/freeze-build.ts <linked.wasm> --record <out.wasm>
//
// makes the copy freeze-list.ts records from: Asyncify on the C library's freeze function alone, names kept and
// nothing else changed, so that a freeze can be tried on it (the kernel tries one only on a program that can unwind)
// and every thread's wait is cut short and seen.
//
//   node packages/cli/src/freeze-build.ts <program.wasm> --caught <out.wasm>
//
// only adds the section "ossys.caught" (below) to a program with exceptions built with Asyncify throughout (ELinks),
// which needs no list, so that a freeze inside an open catch is refused there too. <out.wasm> may be <program.wasm>
// itself: a section it had already is replaced.
const [linked, list, out] = process.argv.slice(2);
if (!linked || !list || !out) throw new Error("usage: freeze-build <linked.wasm> <list | --record | --caught> <out.wasm>");
const record = list === "--record";
const caughtOnly = list === "--caught";
const here = dirname(new URL(import.meta.url).pathname);
const repo = join(here, "../../..");
const mtime = (f: string) => (existsSync(f) ? statSync(f).mtimeMs : 0);
const inputs = [linked, ...(caughtOnly ? [] : [list]), new URL(import.meta.url).pathname, join(here, "freeze-section.ts")];
if (!record && linked !== out && existsSync(out) && inputs.every((f) => mtime(f) <= mtime(out))) process.exit(0);

function leb(buf: Uint8Array, at: number): [number, number] {
  let value = 0, shift = 0;
  for (;;) {
    const b = buf[at++]!;
    value += (b & 0x7f) * 2 ** shift;
    shift += 7;
    if (!(b & 0x80)) return [value, at];
  }
}

/** The program's sections: [id, custom section's name, start, end]. */
function sections(wasm: Uint8Array): [number, string, number, number][] {
  const all: [number, string, number, number][] = [];
  for (let at = 8; at < wasm.length;) {
    const id = wasm[at]!;
    const [size, start] = leb(wasm, at + 1);
    let name = "";
    if (id === 0) { const [len, p] = leb(wasm, start); name = Buffer.from(wasm.subarray(p, p + len)).toString(); }
    all.push([id, name, at, start + size]);
    at = start + size;
  }
  return all;
}

/** The program without the custom sections a stripped link leaves out (names, producers, debugging, features). */
function stripped(wasm: Uint8Array): Buffer {
  const drop = (name: string) => ["name", "producers", "target_features"].includes(name) || name.startsWith(".debug");
  return Buffer.concat([wasm.subarray(0, 8), ...sections(wasm).filter(([id, name]) => id !== 0 || !drop(name)).map(([, , s, e]) => wasm.subarray(s, e))]);
}

/**
 * The section "ossys.caught": where in the program, as byte offsets, each call
 * made inside a C++ catch body is, so that a freeze reached through one is refused rather than ending the program.
 * Such a call is followed by the C++ runtime's guard (ossys-cc's poll-loops.ts: `i32.const 1102`, six `i32.const 0`, a call,
 * a drop), perhaps after a `local.set` or `local.tee` of its result, which Binaryen leaves in place; the call is read
 * back from the guard (`call f` or `call_indirect t u`, each a LEB128 number ending where the next instruction starts).
 * Appended last, so no offset in the code moves. The offsets as LEB128 numbers, each the difference from the one before.
 */
function caughtSection(wasm: Uint8Array): Buffer {
  const code = sections(wasm).find(([id]) => id === 10);
  if (!code) return Buffer.alloc(0);
  const guard = Buffer.from([0x41, 0xce, 0x08, 0x41, 0, 0x41, 0, 0x41, 0, 0x41, 0, 0x41, 0, 0x41, 0, 0x10]);
  const bytes = Buffer.from(wasm.buffer, wasm.byteOffset, code[3]);
  /** Whether LEB128 numbers, `n` of them, start at `p` and end exactly at `end`. */
  const lebs = (p: number, end: number, n: number) => {
    for (; n > 0; n--) { while (p < end && bytes[p]! & 0x80) p++; if (p >= end) return false; p++; }
    return p === end;
  };
  const calls = new Set<number>();
  for (let g = bytes.indexOf(guard, code[2]); g >= 0; g = bytes.indexOf(guard, g + 1)) {
    const ends = [g];
    for (let k = 2; k <= 6; k++) if ((bytes[g - k] === 0x21 || bytes[g - k] === 0x22) && lebs(g - k + 1, g, 1)) ends.push(g - k);
    for (const end of ends) {
      for (let k = 2; k <= 6; k++) if (bytes[end - k] === 0x10 && lebs(end - k + 1, end, 1)) calls.add(end - k);
      for (let k = 3; k <= 11; k++) if (bytes[end - k] === 0x11 && lebs(end - k + 1, end, 2)) calls.add(end - k);
    }
  }
  const body: number[] = [];
  let last = 0;
  for (const at of [...calls].sort((a, b) => a - b)) { body.push(...lebOf(at - last)); last = at; }
  const name = Buffer.from("ossys.caught"), content = [...lebOf(name.length), ...name, ...body];
  return Buffer.from([0, ...lebOf(content.length), ...content]);
}

function lebOf(n: number): number[] {
  const out: number[] = [];
  do { const b = n & 0x7f; n = Math.floor(n / 128); out.push(n ? b | 0x80 : b); } while (n);
  return out;
}

const wasm = readFileSync(linked);
if (wasm.readUInt32LE(0) !== 0x6d736100) throw new Error(`${linked} is not a WebAssembly binary`);
const secs = sections(wasm);
if (caughtOnly) {
  // (In place: nothing to do if it has the section, written since this tool last changed.)
  if (linked === out && secs.some(([id, name]) => id === 0 && name === "ossys.caught") && mtime(out) >= mtime(inputs[1]!)) process.exit(0);
  // (Without a section of that name already; with exceptions, a tag, else as it is.)
  const without = Buffer.concat([wasm.subarray(0, 8), ...secs.filter(([id, name]) => id !== 0 || name !== "ossys.caught").map(([, , s, e]) => wasm.subarray(s, e))]);
  const tags = secs.some(([id]) => id === 13) || WebAssembly.Module.imports(new WebAssembly.Module(without)).some((i) => (i.kind as string) === "tag");
  const caught = tags ? caughtSection(without) : Buffer.alloc(0);
  writeFileSync(out, Buffer.concat([without, caught]), { mode: 0o755 });
  console.log(`freeze-build: ${out}: ${tags ? `the section ossys.caught, ${caught.length} bytes` : "no exceptions, nothing added"}`);
  process.exit(0);
}
if (!secs.some(([id, name]) => id === 0 && name === "name")) throw new Error(`${linked} has no function names: link it without -Wl,--strip-all (with OSSYS_CC_DEBUG=1 if ossys-cc runs Binaryen on it)`);

if (!record && !existsSync(list)) {
  writeFileSync(out, stripped(wasm), { mode: 0o755 });
  console.log(`freeze-build: ${out}: no ${list} yet: built without a wait-path list`);
  process.exit(0);
}

// The features: ossys-cc's (clang's defaults), with threads for a shared memory and exception handling for a tag.
const module = new WebAssembly.Module(wasm);
const imports = WebAssembly.Module.imports(module);
let shared = false;
for (const [id, , s, e] of secs) {
  if (id !== 2) continue;
  // (The import section read as far as the memory: its limits' flags say whether it is shared.)
  let [count, p] = leb(wasm, leb(wasm, s + 1)[1]);
  while (count-- > 0 && p < e) {
    let n: number;
    [n, p] = leb(wasm, p); p += n;
    [n, p] = leb(wasm, p); p += n;
    const kind = wasm[p++]!;
    if (kind === 0) p = leb(wasm, p)[1];
    else if (kind === 1) { p++; const flags = wasm[p++]!; p = leb(wasm, p)[1]; if (flags & 1) p = leb(wasm, p)[1]; }
    else if (kind === 2) { const flags = wasm[p++]!; if (flags & 2) shared = true; p = leb(wasm, p)[1]; if (flags & 1) p = leb(wasm, p)[1]; }
    else if (kind === 3) p += 2;
    else if (kind === 4) { p++; p = leb(wasm, p)[1]; }
  }
}
const exceptions = secs.some(([id]) => id === 13) || imports.some((i) => (i.kind as string) === "tag");
const features = ["--enable-bulk-memory", "--enable-bulk-memory-opt", "--enable-nontrapping-float-to-int", "--enable-sign-ext", "--enable-mutable-globals",
  "--enable-multivalue", "--enable-reference-types", "--enable-call-indirect-overlong", ...(shared ? ["--enable-threads"] : []), ...(exceptions ? ["--enable-exception-handling"] : [])];

const work = mkdtempSync(join(repo, ".cache/freeze-build-"));
try {
  const only = join(work, "only"), opt = join(work, "out.wasm");
  writeFileSync(only, record ? "__ossys_signalled\n" : readFileSync(list, "utf8").split("\n").map((l) => l.replace(/#.*/, "").trim()).filter(Boolean).join("\n") + "\n");
  const binaryen = process.env.BINARYEN_PATH ?? join(repo, ".cache/toolchains/binaryen");
  // (DWARF a library brought in is dropped first: with it there, -g keeps Binaryen from most of its optimisations.)
  const run = spawnSync(join(binaryen, "bin/wasm-opt"), [...features, "-g", linked, ...(record ? [] : ["--strip-dwarf"]), "--asyncify", "--pass-arg=asyncify-imports@ossys.fork", `--pass-arg=asyncify-onlylist@@${only}`, ...(record ? [] : ["-O1"]), "-o", opt], { stdio: "inherit" });
  if (run.status !== 0) throw new Error(`freeze-build: wasm-opt failed on ${linked}`);
  // (With an empty section "ossys.freeze": the personality then treats it as a wait-path build, whose fork, setjmp and
  // longjmp are a program's without Asyncify; less calls setjmp at each key.)
  if (record) { const name = Buffer.from("ossys.freeze"); writeFileSync(out, Buffer.concat([readFileSync(opt), Buffer.from([0, name.length + 1, name.length]), name]), { mode: 0o755 }); process.exit(0); }
  // (OSSYS_CC_DEBUG=1 keeps the function names, as ossys-cc does, so that a trap's stack or a refusal's number can be read.)
  const keep = process.env.OSSYS_CC_DEBUG ? ["--keep-names"] : [];
  const section = spawnSync(process.execPath, [join(here, "freeze-section.ts"), opt, list, ...keep], { stdio: "inherit" });
  if (section.status !== 0) throw new Error(`freeze-build: freeze-section failed on ${linked}`);
  const built = keep.length ? readFileSync(opt) : stripped(readFileSync(opt));
  writeFileSync(out, exceptions ? Buffer.concat([built, caughtSection(built)]) : built, { mode: 0o755 });
  console.log(`freeze-build: ${out}: ${statSync(out).size} bytes (${stripped(wasm).length} without the list)${shared ? ", threads" : ""}${exceptions ? ", exceptions" : ""}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
