// The proofs of the LLVM port (toolchains/ports/llvm), on the whole stack in Node, inside the dev
// container after build.sh (and flang-rt.sh for flang). Program paths are relative to
// .cache/ports/llvm-build/wasm/bin/.
//
//   node toolchains/ports/llvm/test/run.ts <clang> <lld>
//       stage 0: clang compiles hello.c to an object; wasm-ld links it; it runs; the driver does both.
//   node toolchains/ports/llvm/test/run.ts <clang> <lld> cc
//       stage 1: clang, clang++ and wasm-ld laid out as in an image, with clang.cfg and
//       clang++.cfg: C and C++ (libc++'s own tests) built and run. Give the multi-call `llvm`
//       as both programs to have the tools as links to it.
//   node toolchains/ports/llvm/test/run.ts <llvm> <llvm> flang <flang>
//       stage 3: flang-rt's intrinsic modules, hello.f90, more.f90 and (if fetched) the reference
//       BLAS DGEMM compiled, linked and run inside OSSys.
//   node toolchains/ports/llvm/test/run.ts <llvm> <llvm> mlir <mlir-opt> <mlir-translate>
//       stage 4: MLIR lowered, translated, compiled and run.
//   node toolchains/ports/llvm/test/run.ts - - staged
//       what package.sh staged for the image (.cache/ports/llvm/root, without flang), installed as the image
//       has it: C, C with threads (-pthread), C++ with threads, C++ exceptions with and without threads,
//       OpenMP in C and C++, and the MLIR test, each built and run.
//   node toolchains/ports/llvm/test/run.ts - - staged openmp
//       the staged tree with flang: OpenMP alone, in C, C++ and Fortran (toolchains/ports/openmp/test), with
//       -fopenmp and no -pthread.
//
// The C library's headers and archives (.cache/sysroot) are copied into the test's tree, clang's
// own headers (the pinned wasi-sdk's, the same release) into its resource directory. Each step
// prints its time and the most memory the Node process held (resident set: the kernel and every
// process's worker together).
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { boot, install, root } from "../../../../packages/personalities/conformance/harness.ts";
import type { Stack } from "../../../../packages/personalities/test/stack.ts";

const wasm = new URL(".cache/ports/llvm-build/wasm/bin/", root);
const clang = new URL(process.argv[2] ?? "clang", wasm);
const lld = new URL(process.argv[3] ?? "lld", wasm);
const sdk = process.env.WASI_SDK_PATH ?? "/opt/wasi-sdk";

let peak = 0;
const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 20);
const mb = (n: number) => `${(n / 1048576).toFixed(0)} MB`;

async function mkdirs(s: Stack, path: string): Promise<void> {
  const parts = path.split("/").filter(Boolean);
  for (let i = 1; i <= parts.length; i++) await s.root.createDirAtAsync(parts.slice(0, i).join("/"), 0o755);
}
/** Copies a directory of the machine into the tree, as it is (files only, links followed). */
async function copyTree(s: Stack, from: string, to: string, skip: (name: string) => boolean = () => false): Promise<number> {
  await mkdirs(s, to);
  let n = 0;
  for (const name of readdirSync(from)) {
    if (skip(name)) continue;
    const st = statSync(`${from}/${name}`);
    if (st.isDirectory()) n += await copyTree(s, `${from}/${name}`, `${to}/${name}`, skip);
    else { await install(s, `${to}/${name}`, readFileSync(`${from}/${name}`), 0o644); n++; }
  }
  return n;
}
async function readBack(s: Stack, path: string): Promise<Uint8Array | null> {
  const f = await s.root.openAtAsync(path, 1 /* FsOpenFlags.read */, 0);
  if (!f.ok) return null;
  const chunks: Uint8Array[] = [];
  for (;;) { const r = await f.value.readAsync(1 << 20); if (!r.ok || r.value.length === 0) break; chunks.push(r.value); }
  await f.value.dropAsync();
  return Buffer.concat(chunks);
}
async function step(s: Stack, what: string, line: string, timeoutMs = 600_000): Promise<{ out: string; ms: number }> {
  peak = process.memoryUsage().rss;
  const t0 = performance.now();
  let out: string;
  try { out = await s.run(line, timeoutMs); } catch (e) { out = `TIMEOUT ${(e as Error).message.slice(-3000)}`; }
  const ms = Math.round(performance.now() - t0);
  console.log(`--- ${what}: ${ms} ms, peak resident ${mb(peak)}\n$ ${line}\n${out.trimEnd()}`);
  return { out, ms };
}

const s = await boot();
if (process.argv[4] === "staged" && process.argv[5] === "openmp") { await asOpenMP(s); clearInterval(sampler); process.exit(0); }
if (process.argv[4] === "staged") { await asStaged(s); clearInterval(sampler); process.exit(0); }
if (process.argv[4] === "cc") { await asCc(s); clearInterval(sampler); process.exit(0); }
if (process.argv[4] === "mlir") { await asMlir(s, process.argv[5] ?? "mlir-opt", process.argv[6] ?? "mlir-translate"); clearInterval(sampler); process.exit(0); }
if (process.argv[4] === "flang") { await asFlang(s, process.argv[5] ?? "../../flang.wasm"); clearInterval(sampler); process.exit(0); }
const before = process.memoryUsage().rss;
console.log(`stack booted; resident ${mb(before)}`);
for (const [name, file] of [["clang", clang], ["wasm-ld", lld]] as const) {
  if (!existsSync(file)) { console.log(`(no ${file.pathname})`); continue; }
  console.log(`${name}: ${statSync(file).size} bytes`);
  await install(s, `bin/${name}`, readFileSync(file));
}
const headers = await copyTree(s, new URL(".cache/sysroot/include", root).pathname, "sysroot/include", (n) => n === "c++");
const libs = await copyTree(s, new URL(".cache/sysroot/lib", root).pathname, "sysroot/lib", (n) => n === "eh" || n.startsWith("libc++"));
const resource = await copyTree(s, `${sdk}/lib/clang/23/include`, "lib/clang/23/include");
await install(s, "tmp/hello.c", readFileSync(new URL("hello.c", import.meta.url)), 0o644);
console.log(`installed ${headers} headers, ${libs} library files, ${resource} resource headers`);

const flags = "-nostdinc -isystem /sysroot/include -isystem /lib/clang/23/include -D__ossys__ -D__unix__ -D__unix -D__linux__";
if (existsSync(clang)) {
  await step(s, "clang --version (first start: compile the module)", "/bin/clang --version");
  await step(s, "clang --version (again)", "/bin/clang --version");
  await step(s, "clang -c hello.c -O2", `/bin/clang ${flags} -O2 -c /tmp/hello.c -o /tmp/hello.o`);
  const obj = await readBack(s, "tmp/hello.o");
  console.log(obj ? `hello.o: ${obj.length} bytes, magic ${Buffer.from(obj.subarray(0, 4)).toString("hex")}` : "no hello.o");
  if (obj) await step(s, "clang -c hello.c -O2 (again)", `/bin/clang ${flags} -O2 -c /tmp/hello.c -o /tmp/hello2.o`);
}
if (existsSync(lld) && (await readBack(s, "tmp/hello.o"))) {
  // ossys-cc's link line, less what follows the link (no loop checks: hello has none worth having).
  await step(s, "wasm-ld", "/bin/wasm-ld /sysroot/lib/crt1.o /tmp/hello.o -L/sysroot/lib -lc -lclang_rt.builtins --export=__stack_pointer --export=__heap_base --export-table -z stack-size=1048576 --stack-first -o /tmp/hello");
  const exe = await readBack(s, "tmp/hello");
  console.log(exe ? `hello: ${exe.length} bytes` : "no hello");
  if (exe) await step(s, "the program", "/tmp/hello OSSys", 60_000);
  // And the whole driver: compile and link in one, as cc would.
  await step(s, "clang hello.c -o hello (driver runs wasm-ld)", `/bin/clang ${flags} -O2 /tmp/hello.c /sysroot/lib/crt1.o -nostdlib -L/sysroot/lib -lc -lclang_rt.builtins -Wl,--export=__stack_pointer -Wl,--export=__heap_base -Wl,--export-table -Wl,--stack-first -fuse-ld=/bin/wasm-ld -o /tmp/hello3`);
  if (await readBack(s, "tmp/hello3")) await step(s, "the program the driver linked", "/tmp/hello3 driver", 60_000);
}
clearInterval(sampler);
process.exit(0);

/**
 * Stage 1: clang and lld laid out as they would be in the image, with clang.cfg and clang++.cfg
 * beside them saying what ossys-cc and ossys-c++ say, so that plain `clang hello.c -o hello` and
 * `clang++ prog.cpp -o prog` work. libc++'s tests (toolchains/ports/libcxx/test) are compiled,
 * linked and run inside OSSys and their output compared; then a larger C file is timed.
 */
async function asCc(s: Stack): Promise<void> {
  const here = new URL("../", import.meta.url);
  await mkdirs(s, "usr/bin");
  const clangBytes = readFileSync(clang);
  if (clang.href === lld.href) {
    // One multi-call program (LLVM_TOOL_LLVM_DRIVER_BUILD): /usr/bin/llvm, the tools links to it, as
    // LLVM lays it out (the driver tells the tools apart by the name they were run by, and finds
    // itself by /proc/self/exe).
    await install(s, "usr/bin/llvm", clangBytes);
    for (const name of ["clang", "clang++", "wasm-ld", "llvm-ar", "llvm-nm", "llvm-objdump"]) {
      const r = await s.root.symlinkAtAsync("llvm", `usr/bin/${name}`);
      if (!r.ok) throw new Error(`symlink ${name}: ${r.error}`);
    }
  } else {
    for (const name of ["clang", "clang++"]) await install(s, `usr/bin/${name}`, clangBytes);
    await install(s, "usr/bin/wasm-ld", readFileSync(lld));
  }
  for (const cfg of ["clang.cfg", "clang++.cfg"]) await install(s, `usr/bin/${cfg}`, readFileSync(new URL(cfg, here)), 0o644);
  await installLd(s);
  const n = await copyTree(s, new URL(".cache/sysroot", root).pathname, "usr/lib/ossys-sysroot", (f) => f === "eh");
  const r = await copyTree(s, `${sdk}/lib/clang/23/include`, "usr/lib/clang/23/include");
  await mkdirs(s, "usr/lib/clang/23/lib/wasm32-unknown-unknown");
  await install(s, "usr/lib/clang/23/lib/wasm32-unknown-unknown/libclang_rt.builtins.a", readFileSync(new URL(".cache/sysroot/lib/libclang_rt.builtins.a", root)), 0o644);
  console.log(`clang ${clangBytes.length} bytes, lld ${statSync(lld).size}; sysroot ${n} files, resource headers ${r}`);
  await install(s, "tmp/hello.c", readFileSync(new URL("hello.c", import.meta.url)), 0o644);
  await step(s, "clang -### (what the driver would run)", "/usr/bin/clang -### /tmp/hello.c -o /tmp/hello");
  await step(s, "clang -O2 hello.c -o hello", "/usr/bin/clang -O2 /tmp/hello.c -o /tmp/hello");
  if (await readBack(s, "tmp/hello")) await step(s, "hello", "/tmp/hello cc", 60_000);
  const tests = new URL("toolchains/ports/libcxx/test/", root);
  for (const t of ["hello", "stl"]) {
    await install(s, `tmp/${t}.cpp`, readFileSync(new URL(`${t}.cpp`, tests)), 0o644);
    await step(s, `clang++ -O2 ${t}.cpp`, `/usr/bin/clang++ -O2 -std=c++20 /tmp/${t}.cpp -o /tmp/${t}`);
    if (!(await readBack(s, `tmp/${t}`))) continue;
    const { out } = await step(s, t, `/tmp/${t}`, 60_000);
    const want = readFileSync(new URL(`${t}.out`, tests), "utf8").trim();
    console.log(out.replaceAll("\r\n", "\n").trim() === want ? `${t}: output as expected` : `${t}: OUTPUT DIFFERS from ${t}.out`);
  }
  // A larger C file: zlib's deflate.c (about 2,200 lines), if the zlib port's source is there.
  const zlib = readdirSync(new URL(".cache/ports/", root)).find((d) => /^zlib-[0-9.]+$/.test(d));
  if (zlib) {
    const dir = new URL(`.cache/ports/${zlib}/`, root);
    for (const f of readdirSync(dir)) if (f.endsWith(".h") || f === "deflate.c") await install(s, `tmp/z/${f}`, readFileSync(new URL(f, dir)), 0o644).catch(async () => { await mkdirs(s, "tmp/z"); await install(s, `tmp/z/${f}`, readFileSync(new URL(f, dir)), 0o644); });
    await step(s, `clang -O2 -c ${zlib}/deflate.c`, "/usr/bin/clang -O2 -c /tmp/z/deflate.c -o /tmp/z/deflate.o");
    await step(s, `clang -O0 -c ${zlib}/deflate.c`, "/usr/bin/clang -O0 -c /tmp/z/deflate.c -o /tmp/z/deflate0.o");
  }
}

/**
 * Stage 3: flang inside OSSys. The intrinsic modules are compiled from flang-rt's sources by this
 * flang, in OSSys (their objects are linked with the program); then test/hello.f90 is compiled,
 * linked against flang-rt (flang-rt.sh) and the C library, and run.
 *   node toolchains/ports/llvm/test/run.ts <clang> <lld> flang [<flang>]
 */
async function asFlang(s: Stack, flangPath: string): Promise<void> {
  const here = new URL("../", import.meta.url);
  const flang = new URL(flangPath, wasm);
  await mkdirs(s, "usr/bin");
  const flangBytes = readFileSync(flang);
  await install(s, "usr/bin/flang", flangBytes);
  await install(s, "usr/bin/wasm-ld", readFileSync(lld));
  await install(s, "usr/bin/flang.cfg", readFileSync(new URL("flang.cfg", here)), 0o644);
  const n = await copyTree(s, new URL(".cache/sysroot", root).pathname, "usr/lib/ossys-sysroot", (f) => f === "eh" || f === "c++" || f.startsWith("libc++"));
  await mkdirs(s, "usr/lib/clang/23/lib/wasm32-unknown-unknown");
  await install(s, "usr/lib/clang/23/lib/wasm32-unknown-unknown/libclang_rt.builtins.a", readFileSync(new URL(".cache/sysroot/lib/libclang_rt.builtins.a", root)), 0o644);
  await mkdirs(s, "usr/lib/flang");
  await install(s, "usr/lib/flang/libflang_rt.runtime.a", readFileSync(new URL(".cache/ports/llvm-build/flang-rt/libflang_rt.runtime.a", root)), 0o644);
  await mkdirs(s, "usr/include/flang");
  // (The module sources include ../../../flang/include/flang/Runtime/magic-numbers.h: they are
  // placed as they lie in the source tree.)
  await mkdirs(s, "tmp/mods");
  await mkdirs(s, "tmp/flang/include/flang/Runtime");
  await install(s, "tmp/flang/include/flang/Runtime/magic-numbers.h", readFileSync(new URL(".cache/ports/llvm-build/src/flang/include/flang/Runtime/magic-numbers.h", root)), 0o644);
  await mkdirs(s, "tmp/flang-rt/lib/runtime");
  console.log(`flang ${flangBytes.length} bytes; sysroot ${n} files`);
  await step(s, "flang --version (first start)", "/usr/bin/flang --version");
  await step(s, "flang --version (again)", "/usr/bin/flang --version");
  // flang-rt's intrinsic modules, in an order that satisfies their USE statements.
  const rt = new URL(".cache/ports/llvm-build/src/flang-rt/lib/runtime/", root);
  const mods = ["__fortran_builtins", "iso_fortran_env_impl", "ieee_features", "__fortran_ieee_exceptions", "__fortran_type_info",
    "flang_debug", "iso_c_binding", "iso_fortran_env", "ieee_exceptions", "ieee_arithmetic"];
  const objs: string[] = [];
  for (const m of mods) {
    await install(s, `tmp/flang-rt/lib/runtime/${m}.f90`, readFileSync(new URL(`${m}.f90`, rt)), 0o644);
    const { out } = await step(s, `module ${m}`, `/usr/bin/flang -cpp -O2 -c -module-dir /usr/include/flang -mmlir -ignore-missing-type-desc /tmp/flang-rt/lib/runtime/${m}.f90 -o /tmp/mods/${m}.o`);
    if (!/Return code/.test(out)) objs.push(`/tmp/mods/${m}.o`);
  }
  for (const t of ["hello", "more"]) {
    await install(s, `tmp/${t}.f90`, readFileSync(new URL(`${t}.f90`, import.meta.url)), 0o644);
    await step(s, `flang -O2 -c ${t}.f90`, `/usr/bin/flang -O2 -c /tmp/${t}.f90 -o /tmp/${t}f.o`);
    if (t === "hello") await step(s, "flang -O2 -c hello.f90 (again)", "/usr/bin/flang -O2 -c /tmp/hello.f90 -o /tmp/hellof2.o");
    await step(s, `flang ${t}.o -o ${t} (link)`, `/usr/bin/flang /tmp/${t}f.o ${objs.join(" ")} -o /tmp/${t}f`);
    if (!(await readBack(s, `tmp/${t}f`))) continue;
    const { out } = await step(s, `${t} (Fortran)`, `/tmp/${t}f`, 60_000);
    const want = readFileSync(new URL(`${t}-f90.out`, import.meta.url), "utf8").trimEnd();
    console.log(out.replaceAll("\\r\\n", "\\n").trimEnd() === want ? `${t}.f90: output as expected` : `${t}.f90: OUTPUT DIFFERS from ${t}-f90.out`);
  }
  // Reference BLAS DGEMM, if the sources were fetched (.cache/ports/llvm-build/blas: dgemm.f,
  // lsame.f, xerbla.f from Reference-LAPACK v3.12.1's BLAS/SRC).
  const blas = new URL(".cache/ports/llvm-build/blas/", root);
  if (existsSync(new URL("dgemm.f", blas))) {
    for (const f of ["dgemm.f", "lsame.f", "xerbla.f"]) await install(s, `tmp/${f}`, readFileSync(new URL(f, blas)), 0o644);
    await install(s, "tmp/gemm.f90", readFileSync(new URL("gemm.f90", import.meta.url)), 0o644);
    await step(s, "flang -O2 -c dgemm.f (380 lines of fixed form)", "/usr/bin/flang -O2 -c /tmp/dgemm.f -o /tmp/dgemm.o");
    await step(s, "flang -O2 lsame.f, xerbla.f, gemm.f90 and link", `/usr/bin/flang -O2 /tmp/gemm.f90 /tmp/lsame.f /tmp/xerbla.f /tmp/dgemm.o ${objs.join(" ")} -o /tmp/gemm`);
    if (await readBack(s, "tmp/gemm")) await step(s, "gemm", "/tmp/gemm", 120_000);
  }
}

/**
 * Stage 4: MLIR's tools inside OSSys. test/add.mlir is lowered to the LLVM dialect by mlir-opt,
 * turned into LLVM IR by mlir-translate, compiled by clang, linked with test/add-main.c and run.
 *   node toolchains/ports/llvm/test/run.ts <llvm> <llvm> mlir [<mlir-opt>] [<mlir-translate>]
 */
async function asMlir(s: Stack, optPath: string, translatePath: string): Promise<void> {
  const here = new URL("../", import.meta.url);
  await mkdirs(s, "usr/bin");
  const opt = readFileSync(new URL(optPath, wasm));
  const translate = readFileSync(new URL(translatePath, wasm));
  await install(s, "usr/bin/mlir-opt", opt);
  await install(s, "usr/bin/mlir-translate", translate);
  await install(s, "usr/bin/llvm", readFileSync(clang));
  for (const name of ["clang", "wasm-ld"]) await s.root.symlinkAtAsync("llvm", `usr/bin/${name}`);
  await install(s, "usr/bin/clang.cfg", readFileSync(new URL("clang.cfg", here)), 0o644);
  await installLd(s);
  await copyTree(s, new URL(".cache/sysroot", root).pathname, "usr/lib/ossys-sysroot", (f) => f === "eh" || f === "c++" || f.startsWith("libc++"));
  await copyTree(s, `${sdk}/lib/clang/23/include`, "usr/lib/clang/23/include");
  await mkdirs(s, "usr/lib/clang/23/lib/wasm32-unknown-unknown");
  await install(s, "usr/lib/clang/23/lib/wasm32-unknown-unknown/libclang_rt.builtins.a", readFileSync(new URL(".cache/sysroot/lib/libclang_rt.builtins.a", root)), 0o644);
  for (const f of ["add.mlir", "add-main.c"]) await install(s, `tmp/${f}`, readFileSync(new URL(f, import.meta.url)), 0o644);
  console.log(`mlir-opt ${opt.length} bytes, mlir-translate ${translate.length} bytes`);
  await step(s, "mlir-opt --version", "/usr/bin/mlir-opt --version");
  await step(s, "mlir-opt: to the LLVM dialect", "/usr/bin/mlir-opt --convert-arith-to-llvm --convert-func-to-llvm --reconcile-unrealized-casts /tmp/add.mlir -o /tmp/add.llvm.mlir");
  await step(s, "mlir-translate: to LLVM IR", "/usr/bin/mlir-translate --mlir-to-llvmir /tmp/add.llvm.mlir -o /tmp/add.ll");
  const ll = await readBack(s, "tmp/add.ll");
  if (ll) console.log(Buffer.from(ll).toString().split("\n").filter((l) => /define|add|mul|ret/.test(l)).join("\n"));
  await step(s, "clang: LLVM IR and C to a program", "/usr/bin/clang -O2 -Wno-override-module /tmp/add.ll /tmp/add-main.c -o /tmp/add");
  if (await readBack(s, "tmp/add")) {
    const { out } = await step(s, "the program", "/tmp/add", 60_000);
    console.log(out.includes("mlir_add(2, 3) = 25") ? "add.mlir: output as expected" : "add.mlir: OUTPUT DIFFERS (want mlir_add(2, 3) = 25)");
  }
}

/** The linker clang.cfg names (ossys-ld.c), as package.sh built it. */
async function installLd(s: Stack): Promise<void> {
  await mkdirs(s, "usr/libexec");
  await install(s, "usr/libexec/ossys-ld", readFileSync(new URL(".cache/ports/llvm/ossys-ld", root)));
}

/** Copies a staged tree into OSSys as it is, its symbolic links as links. */
async function copyStaged(s: Stack, from: string, to: string, skip: (name: string) => boolean): Promise<number> {
  await mkdirs(s, to);
  let n = 0;
  for (const name of readdirSync(from)) {
    if (skip(name)) continue;
    const full = `${from}/${name}`;
    const path = to ? `${to}/${name}` : name;
    const st = lstatSync(full);
    if (st.isSymbolicLink()) {
      const r = await s.root.symlinkAtAsync(readlinkSync(full, "utf8"), path);
      if (!r.ok) throw new Error(`symlink ${path}: ${r.error}`);
    } else if (st.isDirectory()) n += await copyStaged(s, full, path, skip);
    else { await install(s, path, readFileSync(full), st.mode & 0o111 ? 0o755 : 0o644); n++; }
  }
  return n;
}

/**
 * What the image has (package.sh's staged tree, without flang): C, threads in C and C++ (`-pthread`: ossys-ld
 * links the threaded flavour and adds the memory section), C++ exceptions with and without threads, and the MLIR
 * test, built and run inside OSSys.
 *   node toolchains/ports/llvm/test/run.ts - - staged
 */
async function asStaged(s: Stack): Promise<void> {
  const staged = new URL(".cache/ports/llvm/root/", root).pathname;
  const n = await copyStaged(s, staged, "", (f) => f === "flang" || f === "flang.cfg");
  console.log(`installed ${n} files of ${staged}`);
  const tests = new URL("toolchains/ports/libcxx/test/", root);
  const expect = (what: string, out: string, ok: boolean) => console.log(ok ? `${what}: output as expected` : `${what}: OUTPUT DIFFERS\n${out}`);
  const clean = (out: string) => out.replaceAll("\r\n", "\n").trim();
  for (const f of ["hello.c", "threads.c", "eh.cpp", "add.mlir", "add-main.c"]) await install(s, `tmp/${f}`, readFileSync(new URL(f, import.meta.url)), 0o644);
  for (const f of ["threads.cpp", "threads-eh.cpp"]) await install(s, `tmp/${f}`, readFileSync(new URL(f, tests)), 0o644);

  await step(s, "clang -O2 hello.c (first start)", "/usr/bin/clang -O2 /tmp/hello.c -o /tmp/hello");
  const hello = await readBack(s, "tmp/hello");
  if (hello) {
    // (Compiled with atomics, as clang.cfg says for every object, and still linked without threads.)
    expect("hello without threads", "", !Buffer.from(hello).includes("ossys.memory"));
    await step(s, "hello", "/tmp/hello staged", 60_000);
    // (strings: llvm-strings in the multi-call program, by the link's name.)
    const { out } = await step(s, "strings", "/usr/bin/strings -n 12 /tmp/hello", 60_000);
    expect("strings", out, out.includes("hello, %s, from a program compiled inside OSSys"));
  }
  await step(s, "clang -O2 hello.c (again)", "/usr/bin/clang -O2 /tmp/hello.c -o /tmp/hello");

  await step(s, "clang -pthread threads.c", "/usr/bin/clang -O2 -pthread /tmp/threads.c -o /tmp/threads");
  if (await readBack(s, "tmp/threads")) {
    const { out } = await step(s, "threads (C)", "/tmp/threads", 60_000);
    expect("threads.c", out, out.includes("counted 40000, ticks 40000, returned 40006, main's own 0"));
  }
  for (const [t, flags] of [["threads", "-pthread"], ["threads-eh", "-pthread -fexceptions -fwasm-exceptions"]] as const) {
    await step(s, `clang++ ${flags} ${t}.cpp`, `/usr/bin/clang++ -O2 -std=c++20 ${flags} /tmp/${t}.cpp -o /tmp/${t}`);
    if (!(await readBack(s, `tmp/${t}`))) continue;
    const { out } = await step(s, t, `/tmp/${t}`, 60_000);
    expect(`${t}.cpp`, out, clean(out) === readFileSync(new URL(`${t}.out`, tests), "utf8").trim());
  }
  await openmp(s, false);
  await step(s, "clang++ -fexceptions -fwasm-exceptions eh.cpp", "/usr/bin/clang++ -O2 -fexceptions -fwasm-exceptions /tmp/eh.cpp -o /tmp/eh");
  if (await readBack(s, "tmp/eh")) {
    const { out } = await step(s, "eh", "/tmp/eh", 60_000);
    expect("eh.cpp", out, clean(out) === "destroyed deep\ncaught: too deep: 3\ncaught 42, rethrowing\ncaught 42 again\nthe library threw out_of_range");
  }

  if (!existsSync(`${staged}/usr/bin/mlir-opt`)) { console.log("(no mlir-opt staged)"); return; }
  await step(s, "mlir-opt --version (first start)", "/usr/bin/mlir-opt --version");
  await step(s, "mlir-opt: to the LLVM dialect", "/usr/bin/mlir-opt --convert-arith-to-llvm --convert-func-to-llvm --reconcile-unrealized-casts /tmp/add.mlir -o /tmp/add.llvm.mlir");
  await step(s, "mlir-translate: to LLVM IR", "/usr/bin/mlir-translate --mlir-to-llvmir /tmp/add.llvm.mlir -o /tmp/add.ll");
  await step(s, "clang: LLVM IR and C to a program", "/usr/bin/clang -O2 -Wno-override-module /tmp/add.ll /tmp/add-main.c -o /tmp/add");
  if (await readBack(s, "tmp/add")) {
    const { out } = await step(s, "the program", "/tmp/add", 60_000);
    expect("add.mlir", out, out.includes("mlir_add(2, 3) = 25"));
  }
}

/**
 * OpenMP (toolchains/ports/openmp/test): a C program (reductions, the team, critical, atomic, barrier, single,
 * tasks), a C++ one, and with flang a Fortran one through omp_lib, built inside OSSys with -fopenmp alone, no
 * -pthread (every object is compiled with atomics; ossys-ld links libomp and threads) and run; each checks its own
 * results and that more than one thread ran.
 */
async function openmp(s: Stack, fortran: boolean): Promise<void> {
  const tests = new URL("toolchains/ports/openmp/test/", root);
  for (const f of ["omp.c", "omp.cpp", "omp.f90"]) await install(s, `tmp/${f}`, readFileSync(new URL(f, tests)), 0o644);
  const cases: [string, string, string][] = [
    ["C", "/usr/bin/clang -O2 -fopenmp /tmp/omp.c -o /tmp/ompc", "/tmp/ompc"],
    ["C++", "/usr/bin/clang++ -O2 -fopenmp /tmp/omp.cpp -o /tmp/ompcxx", "/tmp/ompcxx"],
  ];
  if (fortran) cases.push(["Fortran", "/usr/bin/flang -O2 -fopenmp /tmp/omp.f90 -o /tmp/ompf", "/tmp/ompf"]);
  for (const [what, build, run] of cases) {
    await step(s, `OpenMP in ${what}: build`, build);
    if (!(await readBack(s, run.slice(1)))) { console.log(`OpenMP in ${what}: NOT BUILT`); continue; }
    // (A program that ends with a status other than 0 has the Supervisor say "Return code".)
    const { out } = await step(s, `OpenMP in ${what}`, run, 120_000);
    console.log(!/Return code|TIMEOUT/.test(out) ? `OpenMP in ${what}: as expected` : `OpenMP in ${what}: FAILED`);
  }
  for (const threads of [1, 4]) await step(s, `OpenMP: a parallel loop on ${threads} threads`, `/tmp/ompc ${threads}`, 120_000);
}

/** The staged tree with flang, and the OpenMP tests alone.  node toolchains/ports/llvm/test/run.ts - - staged openmp */
async function asOpenMP(s: Stack): Promise<void> {
  const staged = new URL(".cache/ports/llvm/root/", root).pathname;
  const n = await copyStaged(s, staged, "", (f) => f === "mlir-opt" || f === "mlir-translate");
  console.log(`installed ${n} files of ${staged}`);
  await openmp(s, true);
  // flang.cfg's linker is ossys-ld: a Fortran program without OpenMP still links unthreaded (its objects compiled
  // with atomics, as flang.cfg says), and an OpenMP object made without atomics (as one made elsewhere may be) is
  // refused saying what to add.
  await install(s, "tmp/hello.f90", readFileSync(new URL("hello.f90", import.meta.url)), 0o644);
  await step(s, "flang -O2 hello.f90 (no OpenMP)", "/usr/bin/flang -O2 /tmp/hello.f90 -o /tmp/hellof");
  const hellof = await readBack(s, "tmp/hellof");
  console.log(hellof && !Buffer.from(hellof).includes("ossys.memory") ? "hello.f90: linked without threads" : "hello.f90: NOT LINKED WITHOUT THREADS");
  const { out } = await step(s, "hello (Fortran)", "/tmp/hellof", 60_000);
  console.log(out.trimEnd() === readFileSync(new URL("hello-f90.out", import.meta.url), "utf8").trimEnd() ? "hello.f90: output as expected" : "hello.f90: OUTPUT DIFFERS");
  // An atomic construct, with flang -fopenmp alone.
  await install(s, "tmp/atomic.f90", new TextEncoder().encode("program a\n  use omp_lib\n  integer :: n\n  n = 0\n  !$omp parallel\n  !$omp atomic\n  n = n + 1\n  !$omp end parallel\n  print '(a, l1)', 'atomic ', n == omp_get_max_threads()\nend program\n"), 0o644);
  await step(s, "clang -fopenmp -mno-atomics -c omp.c", "/usr/bin/clang -O2 -fopenmp -mno-atomics -mno-bulk-memory -c /tmp/omp.c -o /tmp/ompna.o");
  const said = await step(s, "clang -fopenmp: link it", "/usr/bin/clang -fopenmp /tmp/ompna.o -o /tmp/ompna");
  console.log(said.out.includes("ossys-ld: an OpenMP program is a program with threads") ? "OpenMP without atomics: refused, saying so" : "OpenMP without atomics: NOT AS EXPECTED");
  await step(s, "flang -fopenmp, an atomic", "/usr/bin/flang -O2 -fopenmp /tmp/atomic.f90 -o /tmp/atomic");
  const ran = await step(s, "atomic (Fortran)", "/tmp/atomic", 60_000);
  console.log(ran.out.includes("atomic T") ? "OpenMP atomic in Fortran: as expected" : "OpenMP atomic in Fortran: FAILED");
}
