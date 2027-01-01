// flang's intrinsic modules (iso_c_binding, iso_fortran_env, ieee_arithmetic, ...), made for the
// image by package.sh: they are Fortran sources in flang-rt that flang itself compiles into .mod
// files and objects, so this flang is run on the whole stack in Node (about 8 s for all ten).
//
//   node toolchains/ports/llvm/modules.ts <flang> <wasm-ld> <libflang_rt.runtime.a> <out>
//
// Writes <out>/<name>.mod and <out>/<name>.o for each. The C library comes from .cache/sysroot,
// the sources from .cache/ports/llvm-build/src (flang-rt/lib/runtime, and flang's magic-numbers.h,
// which they include by a path relative to themselves).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { boot, install, root } from "../../../packages/personalities/conformance/harness.ts";
import type { Stack } from "../../../packages/personalities/test/stack.ts";

const [flang, lld, runtime, out] = process.argv.slice(2);
if (!flang || !lld || !runtime || !out) throw new Error("usage: modules.ts <flang> <wasm-ld> <libflang_rt.runtime.a> <out>");
const src = new URL(".cache/ports/llvm-build/src/", root);
/** In an order that satisfies their USE statements. */
const MODULES = ["__fortran_builtins", "iso_fortran_env_impl", "ieee_features", "__fortran_ieee_exceptions", "__fortran_type_info",
  "flang_debug", "iso_c_binding", "iso_fortran_env", "ieee_exceptions", "ieee_arithmetic"];

async function mkdirs(s: Stack, path: string): Promise<void> {
  const parts = path.split("/").filter(Boolean);
  for (let i = 1; i <= parts.length; i++) await s.root.createDirAtAsync(parts.slice(0, i).join("/"), 0o755);
}
async function readBack(s: Stack, path: string): Promise<Uint8Array> {
  const f = await s.root.openAtAsync(path, 1 /* FsOpenFlags.read */, 0);
  if (!f.ok) throw new Error(`modules: no ${path} (${f.error})`);
  const chunks: Uint8Array[] = [];
  for (;;) { const r = await f.value.readAsync(1 << 20); if (!r.ok || r.value.length === 0) break; chunks.push(r.value); }
  await f.value.dropAsync();
  return Buffer.concat(chunks);
}

const s = await boot();
await mkdirs(s, "usr/bin");
await install(s, "usr/bin/flang", readFileSync(flang));
await install(s, "usr/bin/wasm-ld", readFileSync(lld));
await install(s, "usr/bin/flang.cfg", readFileSync(new URL("flang.cfg", import.meta.url)), 0o644);
await mkdirs(s, "usr/lib/flang");
await install(s, "usr/lib/flang/libflang_rt.runtime.a", readFileSync(runtime), 0o644);
await mkdirs(s, "usr/include/flang");
await mkdirs(s, "tmp/mods");
await mkdirs(s, "tmp/flang/include/flang/Runtime");
await install(s, "tmp/flang/include/flang/Runtime/magic-numbers.h", readFileSync(new URL("flang/include/flang/Runtime/magic-numbers.h", src)), 0o644);
await mkdirs(s, "tmp/flang-rt/lib/runtime");
mkdirSync(out, { recursive: true });
const t0 = performance.now();
for (const m of MODULES) {
  await install(s, `tmp/flang-rt/lib/runtime/${m}.f90`, readFileSync(new URL(`flang-rt/lib/runtime/${m}.f90`, src)), 0o644);
  const said = await s.run(`/usr/bin/flang -cpp -D__wasm32__ -O2 -c -module-dir /usr/include/flang -mmlir -ignore-missing-type-desc /tmp/flang-rt/lib/runtime/${m}.f90 -o /tmp/mods/${m}.o`, 300_000);
  if (/Return code/.test(said)) throw new Error(`modules: ${m} failed:\n${said}`);
  writeFileSync(`${out}/${m}.o`, await readBack(s, `tmp/mods/${m}.o`));
}
// (Module files are named in lower case, as flang writes them.)
for (const m of MODULES) writeFileSync(`${out}/${m}.mod`, await readBack(s, `usr/include/flang/${m}.mod`));
console.log(`modules: ${MODULES.length} intrinsic modules in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
// OpenMP's omp_lib and omp_lib_kinds (one source, made by the openmp recipe from the release's
// omp_lib.F90.var: interfaces to libomp only, so its object is left out), if that recipe has run.
const omp = new URL(".cache/ports/openmp/omp_lib.F90", root);
if (existsSync(omp)) {
  await install(s, "tmp/omp_lib.F90", readFileSync(omp), 0o644);
  const said = await s.run("/usr/bin/flang -cpp -O2 -fopenmp -c -module-dir /usr/include/flang /tmp/omp_lib.F90 -o /tmp/mods/omp_lib.o", 300_000);
  if (/Return code/.test(said)) throw new Error(`modules: omp_lib failed:\n${said}`);
  for (const m of ["omp_lib", "omp_lib_kinds"]) writeFileSync(`${out}/${m}.mod`, await readBack(s, `usr/include/flang/${m}.mod`));
  console.log("modules: omp_lib and omp_lib_kinds");
}
process.exit(0);
