# The LLVM port: notes

Clang, lld and (later) MLIR and flang built as programs for OSSys, so that programs can be
compiled inside the system. LLVM 23.1.0, the release the pinned wasi-sdk 34.0's clang is.
Apache-2.0 with LLVM exceptions. `package.sh`, which is part of `pnpm ports` (in its place in the order, after libcxx), makes the build when the
cache has no complete one (it takes hours; see "A fresh clone") and puts it into the image (see "Stage 5").

Files here: `build.sh` (the cross-build), `native.sh` (the table generators for the build
machine), `ossys.cmake` (CMake toolchain file), `extract.py` (unpacks the parts of the tarball wanted), `flang-rt.sh`
(flang's runtime), `package.sh` and `modules.ts` (the image's part: -Os, flang's intrinsic
modules made on the Node stack, the staged tree), `ossys-ld.c` (the linker clang runs inside OSSys: see
"Threads, exceptions and MLIR in the image"), `clang.cfg`, `clang++.cfg` and `flang.cfg`, `test/run.ts` and
the files beside it (the proofs, on the whole stack in Node) and `tests/e2e/llvm.spec.ts` at the top of the
repository (in the browser).

### A fresh clone

`pnpm ports` (so `pnpm image`) runs `package.sh`, which, when `.cache/ports/llvm-build` has no complete build,
makes one first: `LLVM_PROJECTS="clang;lld;mlir;flang" build.sh` (it unpacks the source, builds the table
generators with `native.sh` when `native-bin` lacks them, about 3.5 minutes, then cross-builds with the build
machine's g++, CMake and Ninja, which `scripts/setup-dev.sh` installs: about 2.5 hours at four jobs, 5.8 GB), then
the flang runtime, plain and threaded (`flang-rt.sh`, run by `package.sh` where it is wanted). It needs the libcxx
recipe's threaded flavour and OpenMP's, both earlier in the order. A build is complete when it has the stamp
`.cache/ports/llvm-build/.built` (written when `build.sh` ends well), or, for a tree made by hand before the stamp,
`wasm/bin/llvm`, `flang-23`, `mlir-opt` and `mlir-translate`. Once complete, a run only tests those files: nothing is
rebuilt and no time is spent, so an incremental `pnpm image` is as fast as before. A build stopped part-way goes on
where ninja left it.

Why it was manual: it takes hours and 6 GB, which a developer who does not touch the compilers does not want. It is
in the one command because a clean clone must give the same image the release has, which has the compiler; the way
to leave it out is `OSSYS_LLVM=0` (in the environment or the base's `.env`): the image then has no compiler and the
browser test skips (a build already in the cache is still packed). Changing LLVM's patches or flags after a build is
made is still done by hand (`toolchains/ports/llvm/build.sh`, which goes on from the tree; then `pnpm image`).

A tree configured before 1 Dec 2026 (with CMake 4.4.5 and Ninja 1.13.2 from a Python environment
in `.cache/llvm-tools`) is driven by those, as its `CMakeCache.txt` names them: the build machine's
Ninja 1.11 hashes command lines differently and would take the whole tree as out of date. That
tree was relinked without `shim.c` on 1 Dec (`build.sh` gives an existing tree the new link flags
and links the programs again: 18 s); nothing was recompiled.

(The figures and results sections below are filled in as the stages are done.)

## How it is built

1. CMake and Ninja: the build machine's (Ubuntu's CMake 3.28 and Ninja 1.11). (Until 1 Dec 2026
   they were in a Python environment of the cache, `.cache/llvm-tools`; a tree configured with
   those is still driven by them, see "A fresh clone".)
2. The table generators (`llvm-tblgen`, `llvm-min-tblgen`, `clang-tblgen`, `mlir-tblgen`, ...)
   must run on the build machine: `build.sh` has `native.sh` build them with the build machine's g++
   when `native-bin` lacks them. (In stage 0, before the build environment had g++, `native.sh` was run
   on another machine: 391 steps, 3 min 21 s at 4 jobs.)
3. `build.sh` unpacks llvm, clang, lld, cmake, third-party, libc (LLVM's configure insists on
   it: shared headers), mlir, flang and flang-rt without tests, unit tests, docs or benchmarks
   (373 MB unpacked, a third of the tree), configures with `ossys.cmake` and builds.

### The configuration

    -DCMAKE_TOOLCHAIN_FILE=ossys.cmake  (ossys-cc / ossys-c++, CMAKE_SYSTEM_NAME Linux, wasm32,
                                         the threaded sysroot, -pthread, -DCLANG_BUILD_STATIC)
    -DCMAKE_BUILD_TYPE=MinSizeRel
    -DLLVM_ENABLE_PROJECTS="clang;lld"   -DLLVM_TARGETS_TO_BUILD=WebAssembly
    -DLLVM_HOST_TRIPLE=wasm32-unknown-unknown  -DLLVM_DEFAULT_TARGET_TRIPLE=wasm32-unknown-unknown
    -DLLVM_NATIVE_TOOL_DIR=native-bin -DLLVM_TABLEGEN=... -DCLANG_TABLEGEN=...
    -DLLVM_ENABLE_THREADS=OFF -DLLVM_ENABLE_PIC=OFF -DLLVM_ENABLE_PLUGINS=OFF
    -DLLVM_ENABLE_BACKTRACES=OFF -DLLVM_ENABLE_CRASH_OVERRIDES=OFF -DLLVM_ENABLE_CRASH_DUMPS=OFF
    -DLLVM_ENABLE_UNWIND_TABLES=OFF -DLLVM_ENABLE_ASSERTIONS=OFF
    zlib, zstd, libxml2, terminfo, libedit, libpfm, curl, httplib: OFF
    tests, benchmarks, examples, docs: OFF;  LLVM_BUILD_LLVM_DYLIB=OFF
    -DCLANG_ENABLE_STATIC_ANALYZER=OFF -DCLANG_ENABLE_ARCMT=OFF -DCLANG_PLUGIN_SUPPORT=OFF
    -DLLVM_PARALLEL_LINK_JOBS=1 -DCMAKE_SKIP_RPATH=ON -DCMAKE_BUILD_WITH_INSTALL_RPATH=ON
    -DCMAKE_EXE_LINKER_FLAGS="-Wl,--strip-all", with OSSYS_CC_NOASYNCIFY=1 (no Asyncify)

The default target triple is `wasm32-unknown-unknown`, what `ossys-cc` uses: an OS in the
triple (`wasm32-unknown-linux-musl`) would make clang's driver choose its Linux tool chain.

### What had to be worked around (no patches to LLVM's sources so far)

- **CMake RPATH**: Ninja refuses the install RPATH rewrite on a platform that is neither ELF nor
  XCOFF: `CMAKE_SKIP_RPATH=ON`, `CMAKE_BUILD_WITH_INSTALL_RPATH=ON`.
- **lld's docs directory** is added whatever `LLVM_INCLUDE_DOCS` says: an empty
  `lld/docs/CMakeLists.txt` is made after unpacking.
- **`CLANG_ABI` undefined**: `clang/Support/Compiler.h` chooses its export macros by object
  format and recognises WebAssembly only by `__WASM__`, which no compiler defines (clang defines
  `__wasm__`; LLVM's own `llvm/Support/Compiler.h` has the same test). With neither `__ELF__` nor
  that, clang's headers do not compile. `-DCLANG_BUILD_STATIC` settles it. (An upstream bug worth
  reporting: the test should be `__wasm__`.)
- **Our unthreaded libc++ has no `std::mutex`, `std::recursive_mutex`, `std::shared_mutex`,
  `<future>` or `std::async`** (`_LIBCPP_HAS_THREADS 0`), and LLVM uses them whatever
  `LLVM_ENABLE_THREADS` says (ThreadPool.h's single-thread executor is
  `std::async(std::launch::deferred, ...)`; `std::mutex` is everywhere). So LLVM is built
  against the **threaded** C library and libc++ (`-pthread`): the programs import a shared
  memory, but start no thread. The alternatives are patching LLVM (what the WASI-host patch set
  of others does) or a libc++ flavour with threads' types but no threads.
- **Static constructors**: our crt1 did not call `__wasm_call_ctors` until 30 Nov 2026; a
  `shim.c` linked into every program ran them, and was dropped after the fix.
- **fork and setjmp without Asyncify**: a program that names `ossys.fork`, `ossys.setjmp` or
  `ossys.longjmp` gets Asyncify at link (ossys-cc), which over a module of this size is slow and
  costs size and speed. LLVM reaches fork only through musl's fallback `posix_spawn` (after the
  kernel's own has answered) and through `Program.inc`'s fork path, which
  `HAVE_POSIX_SPAWN` leaves unused; setjmp only in `CrashRecoveryContext`, around an in-process
  cc1. Since 1 Dec 2026 the programs are linked with `OSSYS_CC_NOASYNCIFY=1`, and the personality
  gives such a program what `shim.c`'s stubs gave it (they are gone): fork fails with ENOSYS,
  setjmp returns 0, and a longjmp (only after a crash in cc1) ends the program, saying so. So
  clang's driver still starts the linker by the kernel's `posix_spawn`.

## Stage 0 and stage 1: results (30 Nov 2026)

**clang and lld run inside OSSys** (on the whole stack in Node, `test/run.ts`): clang compiles C
to WebAssembly objects in-process (cc1 in the driver's process, no spawn), lld links them against
our C library, the programs run; the driver runs wasm-ld itself through the kernel's
`posix_spawn`. With `clang.cfg` and `clang++.cfg` beside the programs (what
`ossys-cc` and `ossys-c++` say, in clang's own configuration-file form), plain
`clang -O2 hello.c -o hello` and `clang++ -O2 prog.cpp -o prog` work, against the unthreaded C
library and libc++ placed in `/usr/lib/ossys-sysroot`. libc++'s own tests: `hello.cpp` gives
exactly `hello.out`; `stl.cpp` runs until its `longjmp` test and stops with the personality's
"longjmp in a program built without Asyncify" (until 1 Dec 2026 it stopped at the `setjmp`): the
one thing `ossys-cc` does after linking that the in-system compiler does not (see "A cc inside OSSys").

Figures (Node 26 in a container, a loaded 12-processor machine; times are wall clock as the
Supervisor sees them; "resident" is the whole Node process: kernel, modules and every process's
worker, about 175 MB with the stack idle):

| What | Figure |
| --- | --- |
| clang (MinSizeRel, static, wasm32, threads' libc, no Asyncify) | 64.9 MB (code 57.6 MB, data 7 MB); gzip -9 18.8 MB. As first linked it was 104.7 MB: wasm-ld kept a 40 MB name section (build.sh now links `--strip-all`) |
| clang after `wasm-opt -Os` (Binaryen 133) | 51.7 MB, runs the same tests; wasm-opt took 6 min 38 s and 2.5 GB |
| lld (all its flavours: ELF, COFF, Mach-O, wasm) | 37.3 MB without names (66 MB with); gzip -9 11.0 MB |
| `llvm`: one multi-call program (`LLVM_TOOL_LLVM_DRIVER_BUILD=ON`): clang, clang++, lld/wasm-ld, ar, ranlib, nm, objdump, objcopy, strip, size, readelf, symbolizer, c++filt and more | **76.8 MB; gzip -9 22.2 MB**; the same C and C++ tests pass with the tools as symbolic links to `/usr/bin/llvm` |
| V8 compiling clang's module | 0.25 s (`WebAssembly.compile`; functions compiled lazily) |
| `clang --version` | 0.61 s first start, 0.35 to 0.37 s after |
| `clang -O2 -c hello.c` | 0.79 to 0.93 s first, 0.42 to 0.45 s after |
| `wasm-ld` hello.o + libc | 0.43 s |
| `clang -O2 hello.c -o hello` (compile, spawn wasm-ld, link) | 1.0 to 1.2 s |
| `clang++ -O2 hello.cpp -o hello` | 2.1 s; `stl.cpp` (libc++ containers, streams, files) 3.8 s |
| `clang -O2 -c` zlib's deflate.c (2,200 lines) | 0.8 s; at -O0 0.4 s |
| Peak resident during a compile | about 0.8 to 1.25 GB for the Node process (clang's own memory is a shared memory of 128 pages initially, growing) |
| Cross-build of clang (2,434 steps) | 37 min 42 s at 4 jobs under nice (130 min of processor) |
| Linking clang (wasm-ld + poll-loops) | 3 s, 735 MB |
| Native table generators | 3 min 21 s |

So a hello-world compile inside OSSys costs about half a second once the module is compiled and
cached by the kernel; the compiler is about two to four times slower than the native one, which
is what one expects of WebAssembly without threads.

## A cc inside OSSys: what ossys-cc does that clang alone does not

`ossys-cc` is clang plus three steps after linking: the link line itself (crt1, the C library,
compiler-rt, the exports the personality needs, a 1 MiB stack placed first: all expressible in
`clang.cfg`, done), **`poll-loops.ts`** (a TypeScript pass run by Node on every program: a counter
in every loop that calls `sched_yield` every 131,072 turns, so a program that computes without
system calls still hears signals), and **Binaryen's `wasm-opt --asyncify`**, only for programs
that name fork, setjmp or longjmp (and `--fpcast-emu` on request; threads' memory section).
Options for the in-system compiler, none built yet:

1. **Do without, unless asked** (what exists now): programs compiled inside OSSys have no loop
   checks and cannot fork or setjmp. They run; Ctrl-C reaches them at their next system call;
   fork and setjmp fail clearly at run time (the personality names the missing Asyncify, as seen
   with libc++'s `stl.cpp`). Most small programs and anything that uses `posix_spawn` are fine.
2. **poll-loops as an LLVM pass**: what poll-loops.ts does (find loops, add a counter and a call)
   is an IR pass of a few dozen lines, which could be compiled into this clang
   (`-fpass-plugin` is unavailable without plugins, so it would be built in, enabled by a flag in
   `clang.cfg`), and then also used by `ossys-cc` outside, retiring the TypeScript pass. The
   cleanest answer; it changes the toolchain outside too, so it is a decision for the toolchain as a whole.
3. **poll-loops.ts under `/bin/qjs`**: it is TypeScript working on bytes; with the types stripped
   it would run on QuickJS. Slow on a large program (a QuickJS interpreter walking every
   function), but quick to do. A `cc` wrapper (shell script) would run clang, then qjs.
4. **Binaryen inside OSSys** for Asyncify: Binaryen is C++ with exceptions (its CMake never turns
   them off; Emscripten builds of it enable exception catching) and a thread pool that can be held
   to one thread (`BINARYEN_CORES=1`; it then starts none). With our `ossys-c++ -fexceptions` and
   the threaded flavour it should build with CMake like this port; wasm-opt as WebAssembly is of
   the order of 10 to 15 MB (from memory: binaryen.js). Asyncify over a large program is slow
   and memory-hungry even natively (6.5 minutes and 2.5 GB for `-Os` over clang here); for small
   programs it is seconds. Worth it only if fork/setjmp in self-built programs is required.

## Shipping

The multi-call `llvm` (clang, lld and the tools: 76.8 MB) and flang (106 MB) are each larger
than anything in the image today (about 67 MB in all; Python is 16 MB). What the image path does
with a file that size, read from the code:

- The image builder (`packages/image/src/build.ts`) has no size limit: a blob is a file named by
  its SHA-256. No compression: a server that sends `Content-Encoding: gzip` would bring `llvm`'s
  download to 22 MB and flang's to 25 MB, with no change to OSSys.
- HTTPFS (`packages/abi/src/image.ts`) fetches a blob whole (`arrayBuffer()`), hashes it with
  SHA-256 and keeps it in OPFS; a cached blob is **hashed again on every open** (line 109): about
  0.2 to 0.4 s for 100 MB. The kernel's compiled-program cache (keyed by device, inode, size and
  date on a read-only filing system) avoids the open for a second start in a session, but not
  the first start of each session. Worth changing for large blobs (trust OPFS, or hash once per
  session).
- The kernel (`#loadFile`) reads a program a mebibyte at a time (so the 1 MiB call ring is no
  limit) into one buffer and calls `WebAssembly.compile`: no streaming compile. V8 validates and
  compiles lazily: 0.25 s for clang in Node. `compileStreaming` would need a Response, i.e. the
  bytes straight from the fetch, which the filing-system path does not give.
- The program's memory: a threaded program imports a shared memory with a 4 GiB maximum; clang
  starts at 8 MB (128 pages) and grows.

Options: (a) in the image, fetched only when first used (it is so already: only used files are
fetched), with gzip from the server, and a "first compile downloads 27 MB" note; (b) an optional
add-on image mounted on demand (a second HTTPFS at `/opt/llvm`), so the base image stays small
and offline caching is per add-on; (c) `-Os` through wasm-opt at build time (halves it, at
6.5 minutes of build). (a) with (c) is the least change.

## flang and MLIR: assessment

What flang adds on top of clang: MLIR (the dialect framework: about 1,180 source files, 576,000
lines in mlir/lib, of which flang uses the core, the LLVM, func, arith, SCF, CF, OpenMP, OpenACC,
DLTI, complex, math, index and a few more dialects and their conversions to LLVM IR), flang's
own frontend (335 files, 270,000 lines: parser, semantics, the expression evaluator, lowering to
FIR/HLFIR, the FIR optimiser and code generation; these files are among the heaviest C++ there
is: templates over every Fortran type kind), and the `flang` driver, which is clang's driver in
Fortran mode with `-fc1` in-process like cc1. The **runtime**, flang-rt (about 150 files), is a
C++ library linked into every Fortran program: it must be built *for* OSSys as a target library
(`flang-rt.sh`, with ossys-c++), and its intrinsic modules (iso_c_binding, iso_fortran_env,
ieee_arithmetic, ...) are Fortran sources that flang itself compiles into `.mod` files.

**Can flang run on wasm32 and target it?**

- *As a host*: flang has carried 64-bit-host assumptions, but those bite when a 64-bit compiler
  targets a 32-bit machine. Here host and target are both wasm32: `RTBuilder.h` types the runtime's
  `long`/`size_t` arguments with the **host's** `sizeof`, which on a wasm32 host is right for a
  wasm32 target, so the hack others needed when cross-compiling from x86-64 (forcing 4-byte
  `long`) is not needed. Others report a wasm32-hosted flang (a fork of 23.1 with about 14 fixes
  for 32-bit hosts: C_LONG/C_SIZE_T, descriptor field widths, module file checksums truncated to
  32 bits): those are the risks to watch.
- *As a target*: upstream flang 23.1 has **no wasm32 code-generation specifics**
  (`flang/lib/Optimizer/CodeGen/Target.cpp` stops with "target not implemented"). Our patch
  `patches/flang-wasm32-target.patch` (written for this port, 40 lines) adds them, following
  clang's wasm32 C ABI: complex arguments byval, complex results sret.
- `REAL(16)`: wasm32's `long double` is IEEE binary128 (soft float from compiler-rt), so
  flang-rt takes REAL(16) as `long double` (`HAS_LDBL128`) with musl's long double maths: no
  libquadmath needed. `REAL(10)` does not exist on wasm32 (as on most non-x86).
- Memory: the 4 GiB address space is ample for compiling ordinary Fortran (clang peaks at a few
  hundred megabytes on C); large files with heavy OpenMP or many modules are the risk.

**Build cost**, measured: with LLVM and clang already built, `ninja flang` is 1,455 steps (the MLIR
libraries flang needs, flang itself). The heaviest file seen so far takes 1.5 GB to compile
(`Fortran-parsers.cpp`), so four at once fit easily in this machine's memory.

## The staged plan

Each stage says what it proves, its rough size, and its kill test. Done stages are marked.

0. **Feasibility** (done, 30 Nov). clang cross-built for OSSys with CMake and our compilers; inside
   OSSys it compiles hello.c to an object. *Kill test*: that compile. Passed: 0.45 s warm.
1. **clang and lld solid** (done, 30 Nov). lld links inside OSSys; the driver spawns it; config files
   give plain `clang`/`clang++` the ossys-cc and ossys-c++ settings; C and C++ (libc++) programs
   are built and run inside OSSys. *Kill test*: libc++'s hello.cpp output exact. Passed; stl.cpp
   stops at setjmp (no Asyncify), as expected.
2. **Size and shape for shipping** (done, 1 Dec). One multi-call program, `llvm` (clang, lld and
   the binutils-like tools, as links), 76.8 MB, 22.2 MB gzipped; `wasm-opt -Os` takes about a
   fifth more off (clang: 64.9 to 51.7 MB). Not done: an lld without its ELF, COFF and Mach-O
   parts (no CMake switch; a patch to lld's tool would do it). *Kill test*: the C and C++ tests
   through the multi-call program. Passed.
3. **flang** (done, 1 Dec). MLIR's libraries and flang cross-built in the same tree (1,455 more
   steps, 2 hours), two patches, flang-rt built for OSSys (`flang-rt.sh`), the intrinsic modules
   compiled inside OSSys by flang, `test/hello.f90` and `test/more.f90` compiled, linked and run.
   *Kill test*: their output exact. Passed. Next within this stage: real numerical code (the
   reference BLAS and a LAPACK routine or two) for speed, memory and correctness, and the
   intrinsic modules built once and shipped rather than in each session.
4. **MLIR as a deliverable** (done, 1 Dec). With flang's MLIR libraries built, `mlir-opt` and
   `mlir-translate` were 67 more steps and 1.5 minutes. Inside OSSys: a function in the func and
   arith dialects lowered by mlir-opt, translated to LLVM IR by mlir-translate, compiled by clang
   with a C main, run (`test/add.mlir`, `test/add-main.c`). *Kill test*: its output. Passed.
5. **In the image** (done, 1 Dec; see "Stage 5"). `/usr/bin/llvm` with `clang`, `clang++`,
   `wasm-ld`, `llvm-ar`, `llvm-nm`, `llvm-objdump`, `llvm-objcopy`, `llvm-strip` as links (no
   `cc`: nothing in /bin is shadowed), and `flang`, with their config files, flang-rt and the
   intrinsic modules, `/usr/lib/ossys-sysroot`, clang's resource headers, compiler-rt. Still
   open: an answer for the loop checks (see "A cc inside OSSys"). *Kill test*: in the browser,
   C, C++ and Fortran built and run. Passed in Chromium and Firefox.
6. **Self-hosting checks** (first part done, 1 Dec): zlib 1.4 built inside OSSys by its own
   `configure` and Makefile with clang, llvm-ar and GNU make, and its `make test` (example, minigzip,
   and their 64-bit-offset builds) passing: `toolchains/ports/cmake/test/run.ts` (30 s on the Node
   stack). Still to try: dash, with its autoconf configure.

## Gaps found in OSSys and its toolchain (what closing each would take)

Nothing existing was changed by this port; these are recorded for whoever decides.

1. **The build environment had no C++ standard library headers, CMake or Ninja** (nor patch, xz or
   pkg-config). *Fixed 1 Dec 2026*: `scripts/setup-dev.sh` installs g++, cmake, ninja-build,
   patch, xz-utils and pkg-config; `native.sh` runs there.
2. **Our unthreaded libc++ has no mutex, future or async** (`_LIBCPP_HAS_THREADS 0`), which much
   C++ (LLVM among it) uses even single-threaded. LLVM was built against the threaded flavour.
   *Fix, if wanted*: nothing, or a flavour with threads' types and no threads.
3. **Static constructors** (fixed on 30 Nov: crt1 now calls
   `__wasm_call_ctors`); the workaround was dropped from `shim.c` after the fix, and clang with its
   hundreds of `cl::opt` constructors runs correctly on the new sysroot. Note: a program that
   keeps the old `--wrap=__main_void` workaround without a guard (nx-libs' `ctors.c`) now runs
   every constructor twice.
4. **`ossys-cc` gave every program a 1 MiB stack** and put its own `-z stack-size` last. *Fixed
   1 Dec 2026*: `OSSYS_CC_STACK=<bytes>`, and a caller's own `-Wl,-z,stack-size=<bytes>` wins.
   clang and lld still have 1 MiB, which has been enough on everything tried.
5. **Asyncify was decided by the program's imports alone** (`ossys.fork`, `ossys.setjmp`).
   *Fixed 1 Dec 2026*: `OSSYS_CC_NOASYNCIFY=1` leaves it out (fork then fails with ENOSYS, setjmp
   returns 0, a longjmp ends the program saying so); `shim.c`'s stubs are gone.
6. **HTTPFS hashed a kept blob at its first open in each session** (see Shipping): 0.2 to 0.4 s
   per 100 MB. Fixed in stage 5 for blobs of 1 MiB or more (see there).
7. **No `make`** in the image: building anything bigger than a few files inside OSSys wants it.
8. In clang itself (upstream): `clang/Support/Compiler.h` and `llvm/Support/Compiler.h` test
   `__WASM__`, which no compiler defines; worked around with `-DCLANG_BUILD_STATIC`.

## Stage 3: flang inside OSSys (1 Dec 2026)

**flang 23.1.0 runs inside OSSys and compiles Fortran to programs that run there.** On the
whole stack in Node (`test/run.ts ... flang`): flang-rt's ten intrinsic modules (iso_c_binding,
iso_fortran_env, ieee_arithmetic, ...) are compiled inside OSSys by this flang into `.mod` files
and objects; `test/hello.f90` and `test/more.f90` are compiled, linked (flang's driver runs
wasm-ld) against flang-rt and the C library, and their output is exactly as expected. `more.f90`
covers assumed-shape and allocatable arrays (descriptors), MATMUL, DOT_PRODUCT, MAXLOC, RESHAPE,
a complex-valued function (the wasm32 ABI patch), REAL(16) (113 digits: long double),
ISO_C_BINDING, an internal WRITE, a type-bound procedure, and a Gaussian elimination. And the
**reference BLAS DGEMM** (Reference-LAPACK 3.12.1's `dgemm.f`, `lsame.f`, `xerbla.f`, fixed-form
FORTRAN 77, fetched by the test into `.cache`, not kept here) compiles in 0.8 s and multiplies two
200 by 200 matrices in 7.9 ms, about 2.0 Gflop/s on one thread in Node, its result identical to
MATMUL's (`test/gemm.f90`).

What it took, beyond the clang build:

- MLIR and flang in the same build tree (`LLVM_PROJECTS="clang;lld;mlir;flang"`,
  `FLANG_ENABLE_FLANG_RT=OFF`): 1,455 more steps, **2 h 5 min at 4 jobs** (5 h 39 min of
  processor); the heaviest compiles reach 2.3 GB (flang's MIFCommon.cpp, MLIR's ROCDL and LLVM
  dialects), so four at once need about 10 GB. MLIR needs four more programs for the build
  machine (`mlir-pdll`, `mlir-src-sharder`, `mlir-irdl-to-cpp`, `mlir-linalg-ods-yaml-gen`; named
  to CMake explicitly, or it tries to build them with a C++ compiler the build machine lacks).
- Two patches, written for this port: `patches/flang-wasm32-target.patch` (code generation
  specifics for wasm32) and `patches/flang-wasm32-host.patch` (five fixes for a 32-bit host and
  target: a narrowing that does not compile, the rounding modes and flags our fenv.h lacks,
  **module-file checksums kept in a size_t**, which broke every chained USE, **descriptor
  dimension fields read at the wrong width**, which made flang's own runtime modules fail to
  lower, and **assumed-size extents made at FIR's 64-bit index type** where the target's index is
  32 bits, which failed every assumed-size array). Both are candidates for upstream. FIR's code
  generation mixes its fixed 64-bit "index type" with MLIR's target-sized index in 15 places;
  the ones above are those the tests met, and others may surface with more Fortran.
- flang-rt (`flang-rt.sh`): 105 files, 1.5 minutes at 4 jobs, a 10 MB `libflang_rt.runtime.a`
  (unthreaded C library, no exceptions). Its `io-api-server.cpp` needs `-I libc` (LLVM's
  `libc/shared/rpc.h`).
- flang's `main` is the three-argument one (argc, argv, envp) under the name `main`: our musl
  overlay's `__main_void` already calls exactly that, so nothing was needed there (wasi-libc
  would have needed one).

Figures (as for clang):

| What | Figure |
| --- | --- |
| flang (static, MLIR and all its dialects that flang links) | 106 MB without its name section (667 MB with: the build keeps names unless linked `--strip-all`, which build.sh now does) |
| flang gzip -9 | about 24.6 MB |
| flang-rt | 10 MB archive |
| `flang --version` | 0.5 s first start, 0.28 s after |
| An intrinsic module | 0.6 to 1.0 s each |
| `flang -O2 -c hello.f90` | 0.62 to 0.69 s |
| `flang -O2 -c more.f90` (70 lines, a module, a derived type) | 1.0 s |
| Linking a Fortran program (flang driver, wasm-ld) | 0.5 to 0.7 s |
| Peak resident while compiling | about 1.1 to 1.2 GB for the whole Node process |
| Linking flang | 76 s, 3.3 GB |

**Pitfall found**: `llvm-strip` on a program with threads (as all of these are) removes the
`ossys.memory` section that `ossys-cc` adds after linking, and the program then dies at once with
SIGABRT and no message. Strip only the name section (`llvm-objcopy --remove-section=name`), or link
with `-Wl,--strip-all` (before ossys-cc adds the section). Worth a line in the ports conventions,
and perhaps a clear message from the personality when a module imports shared memory but has no
`ossys.memory` section.

**Another gap found**: when flang crashed (an LLVM fatal error), LLVM's crash handling asked for
system call 240 (`rt_tgsigqueueinfo`), which the personality does not implement ("system call
240 is not implemented"); the driver's crash reproducer was still written.

## Stage 4: MLIR inside OSSys, and final sizes (1 Dec 2026)

| Program | Linked (no name section) | After `wasm-opt -Os` | gzip -9 of the linked one |
| --- | --- | --- | --- |
| `llvm` (clang, lld, ar, nm, objdump, objcopy, ... as links) | 76.8 MB | 60.7 MB (2 min 26 s) | 22.2 MB |
| `flang` | 106.1 MB | 75.3 MB (4 min 23 s) | 24.6 MB |
| `mlir-opt` (every dialect, every pass) | 74.7 MB | not measured | not measured |
| `mlir-translate` | 28.7 MB | not measured | not measured |
| flang-rt (`libflang_rt.runtime.a`, a library) | 10.2 MB | | |

The `-Os` programs pass the same tests (C, C++, Fortran); their timings in that run were up to
1.6 times slower on the C++ compiles, on a loaded machine, so whether `-Os` costs speed is not
settled. mlir-opt: 0.5 s to start, 0.4 s to lower the test function; mlir-translate 0.4 s; clang
compiling the resulting IR with a C file and linking, 1.7 s.

What shipping the intrinsic modules needs: the `.mod` files and their objects are made by flang
itself, so either the image build runs this flang on the Node stack (as `test/run.ts` does, about
8 s for all ten), or a native flang of the same release makes them (they are target-dependent:
they must be made for wasm32; a native flang can do that with `--target=wasm32-unknown-unknown`
and the target patch). The objects would go into flang-rt's archive, as flang-rt's own CMake
does.

### Disk and memory used by this work

`.cache/ports/llvm-build` holds the sources (413 MB), the build tree (5.2 GB: objects and
archives for LLVM, clang, lld, MLIR and flang), the programs and test copies (about 600 MB),
the table generators and flang-rt; `.cache/llvm-tools` (CMake and Ninja, 103 MB, which drive the
tree configured with them; a tree configured afresh uses the build machine's). The build tree
can be deleted once the programs are kept (a rebuild from nothing is about 3 hours at 4 jobs).
Memory: compiles up to 2.3 GB each, links up to 3.3 GB (flang), wasm-opt up to 2.5 GB.

## Stage 5: in the image, and in the browser (1 Dec 2026)

**clang, lld and flang run in Chromium and Firefox** (`tests/e2e/llvm.spec.ts`, run only by the
full check, `OSSYS_FULL=1`): in bash on the console, `clang -O2 hello.c -o hello && ./hello`,
`clang -c` with `llvm-nm` and `llvm-ar` on the object, `clang++ -O2 hello.cpp` (iostream, vector,
numeric) and `flang -O2 hello.f90`, each program run and its output checked. Nothing had to be
changed for the size: the kernel reading a 60 MB program a mebibyte at a time, the compiled-program
cache, OPFS and Firefox all took it.

`package.sh` (in `pnpm ports`; it compiles nothing of LLVM) stages `.cache/ports/llvm/root`, which
the image builder takes whole:

| In the image | Size | Served (gzip, see below) |
| --- | --- | --- |
| `/usr/bin/llvm` (wasm-opt -Os) and eight links: clang, clang++, wasm-ld, llvm-ar, llvm-nm, llvm-objdump, llvm-objcopy, llvm-strip | 60.7 MB | 20.4 MB |
| `/usr/bin/flang` (wasm-opt -Os) | 75.3 MB | 22.1 MB |
| `/usr/bin/{clang,clang++,flang}.cfg` | 2 KB | |
| `/usr/lib/ossys-sysroot`: the unthreaded C library and libc++ without exceptions, headers and archives | 16 MB (headers 11, archives 5) | about a third |
| `/usr/lib/clang/23`: clang's own headers (the wasi-sdk's, the same release) and compiler-rt's builtins | 7.9 MB | |
| `/usr/lib/flang/libflang_rt.runtime.a` (with the ten intrinsic modules' objects) and `/usr/include/flang/*.mod` | 9.8 MB and 69 KB | 1.1 MB |
| In all | 164 MB | |

The intrinsic modules are made by the shipped flang on the Node stack (`modules.ts`: 5.8 s for
the ten), and their objects put into flang-rt's archive, as flang-rt's own build does; so flang.cfg
needs no extra objects. wasm-opt -Os (llvm 2.5 minutes, flang 4.5) and the modules are kept in
`.cache/ports/llvm` and redone only when their input changes. Note: `flang-Os.wasm` beside the
build tree was made before the last host fix (the assumed-size extents) and is stale; package.sh
makes its own. The threaded sysroot, libc++ with exceptions and MLIR's tools were shipped later the same day (see
"Threads, exceptions and MLIR in the image").

Figures (dev server in a container, a loaded 12-processor machine; seconds by bash's `time`):

| What | Chromium | Firefox |
| --- | --- | --- |
| `clang --version`, first start (20 MB fetched and unpacked, kept, compiled) | 0.8 to 1.0 | 1.3 to 1.6 |
| the same, again | 0.14 to 0.21 | 0.14 to 0.17 |
| the same in a new session (read from OPFS, compiled) | 0.34 to 0.4 | 0.73 to 1.08 |
| `clang -O2 hello.c -o hello` (first, then warm) | 0.8 to 1.15, 0.42 to 0.6 | 0.68 to 0.8, 0.53 to 0.61 |
| `clang++ -O2 hello.cpp` (first, then warm) | 5.7 to 7.5, 1.5 to 2.0 | 7.6 to 12.5, 2.2 to 2.5 |
| `flang -O2 hello.f90 -o hellof` (first start, then warm) | 1.7 to 2.3, 0.53 to 0.88 | 1.9 to 2.7, 0.64 to 1.23 |
| the largest process's memory while compiling hello.cpp (sampled from /proc) | 36 MB | 37 MB |

The first C++ compile is slow because libc++'s headers (a few hundred files) are each fetched from
the image, one request each, the first time; the second compile reads them from memory. The
driver starts the compiler proper (`llvm -cc1`) as a process of its own here (the 36 MB is that
process), so a compile is two or three process starts. The page's memory as a whole could not be
read: `performance.measureUserAgentSpecificMemory` is refused in Chromium here, Firefox has none.

What was changed in the system for this:

- **The image is served compressed** (image format 3). A blob of 64 KiB or more that gzip makes a
  tenth smaller is written as `blobs/<hash>.gzip`, its manifest entry saying `packed` (its size so);
  the hash is still of the contents. HTTPFS (and the page's own reader of the look) fetches it,
  unpacks it with `DecompressionStream` as it arrives, checks the hash, and keeps it unpacked in
  OPFS, so later sessions and offline use are as before. It works with any static server (no
  Content-Encoding needed), and keeps every file under 25 MiB, a limit some hosts set on a file's size (flang:
  22.1 MB). The whole image went from 380 MB to 173 MB served (Python 16.4 to 4.5 MB). The builder
  now keeps the blobs of the last build (a blob is only ever written under its hash, whole, by a
  rename), so gzip runs once per new blob: the first build took 12 s, later ones under a second.
- **HTTPFS trusts a large kept blob**: one of 1 MiB or more found in OPFS with the right size is
  not hashed again (see the comment in `packages/abi/src/image.ts` for what is trusted and why).
- **HTTPFS does not hold large blobs**: one over 4 MiB is held by the open file that read it, not
  by the image for the session (the compilers would otherwise stay in the kernel's worker, 136 MB).
- The POSIX personality has `rt_tgsigqueueinfo` (240), and a threaded program whose `ossys.memory`
  section was stripped is refused with a message saying so.

Since changed (1 Dec 2026): `ossys-cc` has a stack-size option and `OSSYS_CC_NOASYNCIFY`, and is
no longer part of any stamp: ports and programs are rebuilt by the number in
`toolchains/musl/revision`, bumped when a toolchain change alters what is built. `shim.c` is gone.
The first C++ compile's headers come in one request (image format 4: bundles); see the figures
under "Headers fetched together".

### Headers fetched together (1 Dec 2026)

The first C++ compile of a session was slow because each of libc++'s headers was a request of its
own. The image builder now writes a **bundle** for each of `usr/lib/ossys-sysroot/include` (1,907
files, 12.4 MB, 1.7 MB served), `usr/lib/clang` (280 files, 4.2 MB, 0.4 MB served) and
`usr/include/flang` (10 files): one blob holding every file of 256 KiB or less under the directory,
each distinct content once, in path order (image format 4; each such file names its bundle and
keeps its own hash and blob). The first file opened there brings the bundle; HTTPFS keeps it whole
in OPFS (one entry) and its parts in memory for the session; nothing is fetched for a directory
nobody opens. One run of `tests/e2e/llvm.spec.ts` (OSSYS_FULL=1) before and after, a first visit:

| What | Chromium before, after | Firefox before, after |
| --- | --- | --- |
| `clang -O2 hello.c` (first) | 1.54, 0.98 | 0.56, 0.73 |
| `clang++ -O2 hello.cpp` (first) | 5.52, 3.06 | 6.63, 2.11 |
| `clang++ -O2 hello.cpp` (again) | 1.48, 1.96 | 1.68, 2.06 |

(Single runs on a machine also doing other work: the "again" figures are within their noise.)

## Threads, exceptions and MLIR in the image (1 Dec 2026)

**`clang -pthread` and `clang++ -pthread` inside OSSys build programs that run threads there**, and
`clang++ -fexceptions -fwasm-exceptions` builds programs with C++ exceptions, with or without threads.

What ossys-cc does for `-pthread` and a configuration file cannot (it has no "only with -pthread"):
the threaded C library, libc++ and compiler-rt; `--import-memory --max-memory=4294967296
--export=__tls_base`; and the custom section `ossys.memory`, which `memory-section.ts` writes after
linking and which there is no node to run inside OSSys. Ways considered:

- *wasm-ld writing the section*: a custom section in an input object is copied into the program, but its
  contents are fixed bytes, and the initial size of the memory is known only once the program is laid
  out (`--initial-memory` fixed in advance fails to link a program with more data).
- *the kernel or personality reading the import's limits from the binary when the section is missing*:
  the personality gets a compiled module, whose imports JavaScript cannot see the limits of; the kernel
  has the bytes, but that is kernel lines for something the toolchain can do.
- *a clang patch* choosing the sysroot by `-pthread` (its WebAssembly tool chain has no multiarch
  directories for an unknown OS): a rebuild, and still no section.
- **the linker** (chosen): `clang.cfg` says `-fuse-ld=<CFGDIR>/../libexec/ossys-ld`, a small C program
  (`ossys-ld.c`, 84 KB, built by `package.sh` with ossys-cc). clang's driver gives the linker
  `--shared-memory` for `-pthread` (and itself adds `-matomics -mbulk-memory`, defines `_REENTRANT`
  and adds `-lpthread`). ossys-ld, seeing it, links against `lib/threads` (crt1.o, the libraries, and
  compiler-rt's threaded builtins: every object of a program with shared memory must have atomics),
  adds the three options, runs wasm-ld by posix_spawn and writes the section, as memory-section.ts does.
  Without `--shared-memory` and without exceptions it execs wasm-ld unchanged. No kernel or personality
  change; the cost is one more process start per link.

The headers are one set: the two flavours' headers differ only in libc++'s `__config_site`
(`_LIBCPP_HAS_THREADS`, `_LIBCPP_HAS_THREAD_API_PTHREAD`), which package.sh makes choose by `_REENTRANT`
(defined by `-pthread`; package.sh checks that nothing else differs). So the header bundle stays one.

Exceptions: clang's driver for an unknown OS has no `eh` directories either, and nothing on the link
line says the program was compiled with exceptions; but an object that throws or catches names the tag
`__cpp_exception`. ossys-ld looks for that name in the objects it is given (`.o`, not archives), and
then takes libc++ and libc++abi from `lib/eh` (or `lib/threads/eh`), adds `-lunwind` and exports the
tag, as ossys-c++ does. `-fexceptions` alone on WebAssembly compiles no handlers, and `clang++.cfg`
says `-fno-exceptions` (a `throw` is an error, as with ossys-c++), so both flags are needed:
`-fexceptions -fwasm-exceptions`. LLVM 23 emits the legacy instructions by default, what the shipped
libc++abi has. Programs built inside OSSys still have no Asyncify, so fork and setjmp fail as before
(see "A cc inside OSSys"); with exceptions that changes nothing.

MLIR: `mlir-opt` and `mlir-translate` are their own programs (MLIR's tools are not among LLVM's
multi-call driver's), relinked in the tree with the current link flags (no shim.c), then `wasm-opt -Os`
by package.sh with the same stamps as llvm and flang.

| In the image (new) | Size | Served |
| --- | --- | --- |
| `/usr/bin/mlir-opt` (wasm-opt -Os: 74.7 to 47.4 MB, 2 min) | 47.4 MB | 14.0 MB |
| `/usr/bin/mlir-translate` (28.7 to 17.1 MB, 1.5 min) | 17.1 MB | 4.4 MB |
| `/usr/lib/ossys-sysroot/lib/threads` (C library, libc++ with `eh/`) and the threaded builtins | 5.5 MB | 1.6 MB |
| `/usr/lib/ossys-sysroot/lib/eh` (libc++ with exceptions, unthreaded) | 1.8 MB | 0.45 MB |
| `/usr/libexec/ossys-ld` | 84 KB | 30 KB |
| In all | 71.8 MB | 20.5 MB |

(The whole image is now 556 MB, 227 MB served.)

Tests: `node toolchains/ports/llvm/test/run.ts - - staged` installs package.sh's staged tree (without
flang) as the image has it and builds and runs: hello.c; `test/threads.c` (`clang -pthread`: four
threads, a mutex, a condition variable, an atomic, `_Thread_local`); libc++'s `threads.cpp` and
`threads-eh.cpp` (`clang++ -pthread`, the second with exceptions) against their `.out` files;
`test/eh.cpp` (`-fexceptions -fwasm-exceptions`, no threads); and the MLIR test from the shipped
mlir-opt and mlir-translate. All passed at the first run. On the Node stack: `clang -pthread
threads.c` 1.1 s, `clang++ -pthread threads.cpp` 6.8 s, mlir-opt 0.44 s to start, 0.3 s to lower,
mlir-translate 0.23 s. `toolchains/ports/cmake/test/run.ts` (CMake's compiler checks link through
ossys-ld) passed whole, with the zlib self-hosting step added. `tests/e2e/llvm.spec.ts` has a test of
`-pthread` (C, three threads and a mutex), exceptions carried out of a thread by `std::async` (C++), and
MLIR, in the browser: it passed in Chromium and Firefox (its first run failed on a warning in the test's
own source, `f.get()` unused, since fixed). In a fresh profile, on a machine doing other work: `clang -O2
-pthread th.c` 6.9 s in Chromium and 6.2 s in Firefox (the compiler fetched and compiled in that time),
the C++ one 9.9 and 7.4 s, mlir-opt's first start 1.5 and 2.1 s, mlir-translate's 0.66 and 0.58 s.

### What ossys-ld costs a link (1 Dec 2026)

A link through ossys-ld was reported as about a second slower in Chromium (warm `clang -O2 hello.c`
1.9 s against 0.9 s, `clang++ -O2 hello.cpp` again 4.1 against 3.3). Measured again on a quiet machine
(load average under 2), in one session each, against the same image: ossys-ld left in, or bypassed by
adding `-fuse-ld=/usr/bin/wasm-ld` to the command line (which overrides clang.cfg's), alternately:

| What (seconds, warm) | Chromium: ossys-ld, wasm-ld | Firefox: ossys-ld, wasm-ld |
| --- | --- | --- |
| `clang -O2 hello.c -o hello` | 0.43 to 0.53, 0.40 to 0.45 | 0.56 to 0.66, 0.52 to 0.70 |
| `clang++ -O2 h.cpp -o hc` (iostream) | 1.39 to 1.44, 1.36 to 1.46 | 1.81 to 2.56, 1.76 to 2.36 |
| the link alone (`clang++ h.o -o hc`) | 0.31 to 0.35, 0.29 to 0.30 | 0.38 to 0.39, 0.35 to 0.37 |
| `/usr/libexec/ossys-ld --version`, `wasm-ld --version` | 0.14, 0.12 to 0.13 | |

So ossys-ld costs 20 to 55 ms a link (the means of the runs above: its own start; the exec of wasm-ld
afterwards finds the 60 MB program in the kernel's compiled-program cache by its file, so nothing is read or compiled again): the
process start that was accepted. The second was not ossys-ld's: the machine was loaded when it was measured
(load averages of 8 to 10 over 5 and 15 minutes, the machine busy with other builds and tests), and the figures with
and without ossys-ld were taken at different times. The same holds for the "general slowdown": on the quiet
machine `tests/e2e/llvm.spec.ts` gives what the table above ("Figures") recorded before ossys-ld:

| `tests/e2e/llvm.spec.ts`, quiet machine | Chromium (two runs) | Firefox |
| --- | --- | --- |
| `clang --version`, first start; then | 0.87 to 1.6; 0.15 | 1.4; 0.15 |
| `clang -O2 hello.c -o hello`, first; warm | 0.92 to 0.93; 0.48 to 0.49 | 0.74; 0.55 |
| `clang++ -O2 hello.cpp`, first; again | 2.8 to 3.6; 1.61 to 1.63 | 2.4; 2.9 |
| `flang -O2 hello.f90`, first start; warm | 1.76 to 1.83; 0.56 to 0.66 | 2.1; 0.66 |
| `clang --version` in a new session | 0.36 to 0.38 | 0.77 |
| `clang -O2 -pthread th.c` (fresh profile) | 2.2 | 2.6 |
| `clang++ -O2 -pthread -fexceptions -fwasm-exceptions thx.cpp` | 3.1 | 4.3 |
| mlir-opt, mlir-translate (first start) | 0.66, 0.31 | 1.38, 0.53 |

(Firefox's C++ "again" figures vary from 1.8 to 2.9 s between runs within a session.) Building ossys-ld
without Asyncify (`OSSYS_CC_NOASYNCIFY=1`) was tried: 80 KB against 84 KB (only its fork fallback is
instrumented), nothing to gain, so it is built as before.

## OpenMP (2 Dec 2026)

**`clang -fopenmp`, `clang++ -fopenmp` and `flang -fopenmp` inside OSSys build OpenMP programs
whose threads run in parallel**, with no rebuild of LLVM: clang and flang already lower OpenMP; what was missing was
the runtime. `toolchains/ports/openmp/build.sh` (in `pnpm ports` after libcxx; two seconds) builds LLVM 23.1.0's
libomp from the same tarball, without CMake, with `ossys-c++ -pthread` into `.cache/sysroot-threads` (`libomp.a`,
804 KiB; `omp.h`, `ompx.h`), and makes Fortran's `omp_lib.F90` and `omp_lib.h`. One patch of ours
(`patches/ossys.patch`): wasm32 is treated as upstream treats Emscripten, no processor affinity and no dlsym, and the
default `KMP_BLOCKTIME` is 1 ms (below). Upstream's Linux code does the rest: pthreads, and futexes, which the personality makes `Atomics.wait`.

What the image has (package.sh): `libomp.a` in `/usr/lib/ossys-sysroot/lib/threads`, `omp.h` in its include,
`omp_lib.mod` and `omp_lib_kinds.mod` (made by modules.ts with the intrinsic modules) and `omp_lib.h` in
`/usr/include/flang`, and flang-rt's threaded flavour (`FLANG_RT_THREADS=1 flang-rt.sh`, its locks real) in
`/usr/lib/flang/threads`. About 11.1 MB, 1.3 MB served, seven more entries.

The link: clang's WebAssembly tool chain adds neither `-lomp` nor threads for `-fopenmp`. ossys-ld does: an object
naming `__kmpc_*` makes the link threaded (shared memory, the threaded libraries, flang-rt's threaded flavour for
`-L.../lib/flang`), and every threaded link is given `-lomp` (an archive: nothing is taken unless called). flang.cfg
now names ossys-ld too (a flang link costs its start, 20 to 55 ms, as clang's does). What no linker can do is compile
with atomics, so **every object is compiled with atomics and bulk memory, `-pthread` or not** (2 Dec 2026): clang.cfg
says `-matomics -mbulk-memory`, flang.cfg `-Xflang -target-feature -Xflang +atomics` and the same for
`+bulk-memory` (flang takes no `-m` form; no warning on a link). Both are valid on memory that is not shared, so a
program without threads still links with the unthreaded C library (`staged` checks hello has no `ossys.memory`
section), and an OpenMP object can always join the threaded link. `-pthread` is not needed for `-fopenmp`.

One consequence had to be met: with both features clang keeps thread-local variables thread-local (without them it
makes them plain globals), and that includes `__wasm_lpad_context`, libunwind's, which every catch writes. An
unthreaded `clang++ -fexceptions -fwasm-exceptions` program compiled so, linked against libraries compiled without
atomics (a plain global of that name), wrote to the wrong place and crashed in its first catch. So the libcxx recipe
builds a third unthreaded flavour, `eh-atomics` (`.cache/sysroot/lib/eh-atomics`: the eh flavour compiled with
`-matomics -mbulk-memory`; about 30 s more in `pnpm ports`), which package.sh ships as the image's `lib/eh`. ossys-c++
outside keeps `lib/eh`. Thread-local variables in a program without threads work: wasm-ld puts them in ordinary data
(a `_Thread_local` and C's `#pragma omp threadprivate` were tried). The unthreaded libc, libc++ without exceptions,
compiler-rt and flang-rt have no thread-local variable a program's code names, so they stay as they were.

An object made elsewhere without atomics (ossys-cc without `-pthread`) in an OpenMP program is refused by wasm-ld, and
ossys-ld then says it needs `-matomics -mbulk-memory` (ossys-cc: `-pthread`).

C++: libc++'s `__config_site` in the image chooses threads by `_REENTRANT` or `_OPENMP`, so `clang++ -fopenmp` sees
the threaded libc++ it is linked against.

From the cross toolchain: `ossys-cc -pthread -fopenmp prog.c -lomp` (ossys-c++ the same; outside, `-pthread` is
still needed).

Tests: `node toolchains/ports/llvm/test/run.ts - - staged openmp` (C, C++ and Fortran from
`toolchains/ports/openmp/test` with `-fopenmp` alone, each checking its result and that more than one thread ran; a
Fortran atomic with `-fopenmp` alone; an object compiled `-mno-atomics` refused with ossys-ld's message; plain Fortran
still linked unthreaded), and the C and C++ cases in `staged` (with hello checked unthreaded, and the unthreaded
exceptions test); `tests/e2e/llvm.spec.ts` (`-pthread` test) builds an OpenMP loop with `clang -fopenmp` and runs it
on one and four threads.

| A parallel loop (4,000,000 iterations), 1 thread and 4 | Node stack | Chromium | Firefox |
| --- | --- | --- | --- |
| loop | 1,083 and 296 ms (3.7 times) | 1,066 and 275 ms (3.9) | 1,069 and 267 ms (4.0) |
| the first parallel region on 4 threads (starting three threads) | about 1 ms | 65 ms | 187 ms |

(Load average 0.3 to 1.6; one run each. The default team is `sysconf(_SC_NPROCESSORS_ONLN)`, the browser's
`hardwareConcurrency`; nested parallelism is off, as upstream. `sched_yield` in a spinning thread is answered in the process's own worker.)

### How long an idle thread spins (KMP_BLOCKTIME)

A thread that has finished its part of a region spins for the blocktime waiting for the next, then sleeps on a futex.
Upstream's 200 ms means a program that runs a region and then waits for the user keeps three processors busy for 0.6 s
after it. Measured with a program (four threads) running 1,000 regions of a few microseconds back to back, a
parallel loop of 4,000,000 iterations, the processor time spent in the 0.5 s after one region (the process's
`CLOCK_PROCESS_CPUTIME_ID`, every thread's), and 100 regions 2 ms apart (wall and processor time), by
`KMP_BLOCKTIME`:

| KMP_BLOCKTIME | Chromium: 1,000 regions / loop / idle CPU / 100 regions 2 ms apart (wall, CPU) | Firefox: the same | Node stack |
| --- | --- | --- | --- |
| 0 | 83-84 ms / 267-270 ms / 0.3-0.5 ms / 264-268 ms, 14 ms | 110-111 ms / 261-263 ms / 0.3-0.4 ms / 267-269 ms, 27-31 ms | 92 ms / 260 / 0.7 / 271, 18 |
| 1 ms | 9.9-10.5 ms / 265-267 ms / 0.4-0.5 ms / 276-281 ms, 196-197 ms | 7.9-10.0 ms / 268-269 ms / 0.5 ms / 264-265 ms, 187-189 ms | 9.0 ms / 264 / 0.4 / 277, 206 |
| 10 ms | 9.1-12.8 ms / 266-273 ms / 26-27 ms / 252-256 ms, 758-772 ms | 6.5-6.6 ms / 265-272 ms / 23-26 ms / 246-252 ms, 740-759 ms | 6.3 ms / 265 / 26 / 255, 769 |
| 200 ms (upstream) | 5.6-9.5 ms / 266-267 ms / 581-598 ms / 251-264 ms, 756-803 ms | 6.7-6.8 ms / 266-270 ms / 594-596 ms / 251 ms, 755-756 ms | 5.6 ms / 265 / 595 / 253, 765 |

(Two runs each in the browsers, one on the Node stack; 5-minute load 1.7 to 1.8, the machine otherwise quiet.)
0 makes back-to-back regions 10 to 16 times slower (every region wakes three sleeping threads through
`Atomics.wait`); 1 ms keeps them within 1.5 to 2 times of 200 ms (about 4 µs more a region), costs nothing while
idle, and spends a quarter of the processor time of 10 or 200 ms on regions a little further apart. A long loop does
not care. So `patches/ossys.patch` makes 1 ms the default for wasm32 (`KMP_DEFAULT_BLOCKTIME`); `KMP_BLOCKTIME` in the
environment still sets it (checked: the "default" runs match 1 ms). The recipe unpacks the source again when its
patches change (`.unpacked` holds their hash).

## Fortran's loops on the graphics card (31 Dec 2026)

`offload/` holds the pass (`flang-offload.cpp`), its runtime (`ossys_offload.c`) and the arithmetic in WGSL; the design is ADR 0195
and the description `docs/ref/ports.md`. For whoever takes it to LLVM 24:

- flang's FIR for an assumed-shape array's map does not read back in its ordinary form. In MLIR's generic form
  (`-mmlir --mlir-print-op-generic -mmlir --mlir-print-debuginfo`) every form tried does, with the lines kept. The pass takes it at `-emit-fir`,
  before flang lowers the directives.
- Only the dialects the pass meets are registered: all of flang's made the program 24 MB before `wasm-opt`, against 17 MB.
- `OSSYS_OFFLOAD_KEEP=1` leaves the FIR before and after beside the object; `flang-offload --pass in.mlir out.mlir [single]` runs the pass alone.
- `libm`'s tables (`__exp_data`, `__log_data`, `__pow_log_data`) are musl's hidden symbols: a new musl that changes their layout needs `exp.wgsl`,
  `log.wgsl` and `pow.wgsl` looked at, which `test/offload.f90` shows.
- `lastprivate` on a target loop is refused by flang itself ("not yet implemented").
