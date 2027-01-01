#!/usr/bin/env bash
# Packages the LLVM port for the image from a build of it (build.sh, flang-rt.sh). Part of `pnpm ports`, in its
# place in the order (after libcxx, which the build needs, and openmp): with no complete build in
# .cache/ports/llvm-build it makes one first, clang, lld, MLIR and flang (about 2.5 hours at four jobs, 6 GB, and
# the flang runtime), then stamps it (.cache/ports/llvm-build/.built) so that every later run only tests that the
# build is there: nothing is rebuilt or checked, and nothing is slower. OSSYS_LLVM=0 (in the environment or the
# base's .env) leaves the build out: an existing build is still packaged, and with none the image has no compiler.
# A build that is not complete (stopped part-way) goes on from where ninja left it. A tree made by hand before
# the stamp (clang, lld, MLIR and flang all built) counts as complete. See NOTES.md ("A fresh clone", "Shipping").
#
# Stages .cache/ports/llvm/root as the image has it (packages/image/src/cli.ts takes it whole):
#   usr/bin/llvm            the multi-call program (clang, lld, the binary tools), after wasm-opt -Os
#   usr/bin/clang, clang++, wasm-ld, llvm-ar, llvm-nm, llvm-objdump, llvm-objcopy, llvm-strip, llvm-strings,
#                           strings: links to it
#   usr/bin/flang           flang, after wasm-opt -Os (if it was built)
#   usr/bin/mlir-opt, mlir-translate   MLIR's tools, after wasm-opt -Os (if they were built)
#   usr/bin/cc, c++         launchers for clang and clang++ (what make, CMake and configure look for)
#   usr/bin/*.cfg           what ossys-cc and ossys-c++ say, for clang, clang++ and flang
#   usr/libexec/ossys-ld    the linker clang runs (ossys-ld.c, built here by ossys-cc): wasm-ld, and for -pthread
#                           or C++ exceptions what ossys-cc does after linking
#   usr/lib/ossys-sysroot   the C library and libc++, headers and archives: lib unthreaded, lib/threads threaded,
#                           each with eh/ (libc++ with exceptions); one set of headers, libc++'s __config_site
#                           choosing threads by _REENTRANT (which -pthread defines) or _OPENMP; lib/threads has OpenMP's
#                           libomp.a and include its omp.h (toolchains/ports/openmp)
#   usr/lib/clang/23        clang's own headers (the pinned wasi-sdk's: the same release) and compiler-rt (its
#                           threaded flavour in lib/wasm32-unknown-unknown/threads)
#   usr/lib/flang           flang-rt, with the intrinsic modules' objects added; threads/ its threaded flavour
#                           (FLANG_RT_THREADS=1 flang-rt.sh), which ossys-ld takes for OpenMP's programs
#   usr/include/flang       the intrinsic modules (.mod), made by this flang on the Node stack (modules.ts), with
#                           OpenMP's omp_lib and omp_lib_kinds and omp_lib.h (toolchains/ports/openmp)
#
# The slow parts are kept and redone only when their input changes (a stamp beside each holds the
# input's hash): wasm-opt -Os (llvm 2.5 minutes, flang 4.5, mlir-opt 3.5, 2.5 GB of memory each) and the modules.
# The rest is copied afresh each time (a second; the big programs are hard links).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
: "${WASI_SDK_PATH:?WASI_SDK_PATH is not set: source the env.sh scripts/setup-dev.sh wrote}"
work="${LLVM_WORK:-$repo/.cache/ports/llvm-build}"
stage="$repo/.cache/ports/llvm"
bin="$work/wasm/bin"
# (Only files are tested here, so that a no-op `pnpm image` costs nothing.)
if [ -z "${OSSYS_LLVM+set}" ] && [ -f "$repo/.env" ]; then
  OSSYS_LLVM=$(sed -n 's/^OSSYS_LLVM=//p' "$repo/.env" | tail -n 1)
fi
if [ "${OSSYS_LLVM:-}" != 0 ] && [ ! -f "$work/.built" ] \
    && ! { [ -f "$bin/llvm" ] && [ -f "$bin/flang-23" ] && [ -f "$bin/mlir-opt" ] && [ -f "$bin/mlir-translate" ]; }; then
  echo "llvm: no complete build of LLVM in $work: building clang, lld, MLIR and flang (about 2.5 hours and 6 GB; OSSYS_LLVM=0 leaves it out)"
  LLVM_PROJECTS="${LLVM_PROJECTS:-clang;lld;mlir;flang}" "$here/build.sh"
  # (The flang runtime, plain and threaded, is made below, where it is wanted.)
  mkdir -p "$work" && : > "$work/.built"
fi
# (A build made before flang -foffload=webgpu, 31 Dec 2026: its one patched file and flang's link, some minutes.)
# (Likewise one made before COMMON blocks and calls to C with characters, 1 Jan 2027: patches/flang-common.patch, flang-bind-c.patch.)
if [ "${OSSYS_LLVM:-}" != 0 ] && [ -f "$bin/flang-23" ] && [ -f "$work/wasm/build.ninja" ] \
    && ! { grep -q ossys-offload "$work/src/flang/tools/flang-driver/driver.cpp" && grep -q "OSSys: WebAssembly's objects have no common" "$work/src/flang/lib/Optimizer/CodeGen/CodeGen.cpp" \
      && grep -q hasNoHiddenLengths "$work/src/flang/lib/Optimizer/CodeGen/TargetRewrite.cpp"; }; then
  LLVM_PROJECTS="clang;lld;mlir;flang" LLVM_TARGETS=flang "$here/build.sh"
fi
if [ ! -f "$bin/llvm" ]; then
  echo "llvm: no build of LLVM in $work, and OSSYS_LLVM=0 (or the build made none): the image will have no compiler (toolchains/ports/llvm/NOTES.md)"
  rm -rf "$stage/root"
  exit 0
fi
binaryen="${BINARYEN_PATH:-$repo/.cache/toolchains/binaryen}"
sysroot="$repo/.cache/sysroot"
threads="$repo/.cache/sysroot-threads"
mkdir -p "$stage/opt"

hash() { sha256sum "$@" | sha256sum | cut -d' ' -f1; }
# The features ossys-cc gives wasm-opt, with threads: these programs are linked against the threaded
# C library. (Custom sections, ossys.memory among them, are kept.)
features="--enable-bulk-memory --enable-bulk-memory-opt --enable-nontrapping-float-to-int --enable-sign-ext --enable-mutable-globals --enable-multivalue --enable-reference-types --enable-call-indirect-overlong --enable-threads"
optimise() {
  local from="$1" to="$2" want
  want="$(hash "$from")"
  [ -f "$to" ] && [ "$(cat "$to.from" 2>/dev/null)" = "$want" ] && return 0
  echo "llvm: wasm-opt -Os $(basename "$from") (minutes)"
  # shellcheck disable=SC2086
  nice -n 19 "$binaryen/bin/wasm-opt" $features -Os "$from" -o "$to.tmp"
  chmod 755 "$to.tmp"
  mv "$to.tmp" "$to"
  echo "$want" > "$to.from"
}
optimise "$bin/llvm" "$stage/opt/llvm"
flang=""
if [ -f "$bin/flang-23" ]; then
  optimise "$bin/flang-23" "$stage/opt/flang"
  flang=1
  [ -f "$work/flang-rt/libflang_rt.runtime.a" ] || "$here/flang-rt.sh"
  # (Its threaded flavour, for OpenMP's programs: ossys-ld takes it for a link with threads.)
  [ -f "$work/flang-rt/threads/libflang_rt.runtime.a" ] || FLANG_RT_THREADS=1 "$here/flang-rt.sh"
  # The intrinsic modules, made by the flang that ships (on the Node stack).
  rt="$work/src/flang-rt/lib/runtime"
  # (With OpenMP's omp_lib when the openmp recipe has made its source.)
  omp_lib=()
  [ -f "$repo/.cache/ports/openmp/omp_lib.F90" ] && omp_lib=("$repo/.cache/ports/openmp/omp_lib.F90")
  want="$(hash "$stage/opt/flang" "$bin/llvm" "$work/flang-rt/libflang_rt.runtime.a" "$rt"/*.f90 "$here/modules.ts" "$here/flang.cfg" ${omp_lib[@]+"${omp_lib[@]}"})"
  if [ "$(cat "$stage/mods.from" 2>/dev/null)" != "$want" ]; then
    rm -rf "$stage/mods"
    node "$here/modules.ts" "$stage/opt/flang" "$bin/llvm" "$work/flang-rt/libflang_rt.runtime.a" "$stage/mods"
    echo "$want" > "$stage/mods.from"
  fi
fi

mlir=""
if [ -f "$bin/mlir-opt" ] && [ -f "$bin/mlir-translate" ]; then
  optimise "$bin/mlir-opt" "$stage/opt/mlir-opt"
  optimise "$bin/mlir-translate" "$stage/opt/mlir-translate"
  mlir=1
fi
# The linker clang runs (a second: built every time).
"$repo/toolchains/musl/ossys-cc" -O2 -o "$stage/ossys-ld" "$here/ossys-ld.c"

root="$stage/root"
rm -rf "$root"
mkdir -p "$root/usr/bin" "$root/usr/lib/clang/23/lib/wasm32-unknown-unknown"
ln "$stage/opt/llvm" "$root/usr/bin/llvm"
for name in clang clang++ wasm-ld llvm-ar llvm-nm llvm-objdump llvm-objcopy llvm-strip llvm-strings strings; do ln -s llvm "$root/usr/bin/$name"; done
cp "$here/clang.cfg" "$here/clang++.cfg" "$root/usr/bin/"
# cc and c++, the names make, CMake and configure scripts look for: launchers, not links, as the multi-call program tells
# its tools by the name it was started as, and clang reads its configuration by that name too (neither knows "cc").
# OSSys has no gcc or g++ of its own: in the group linux those are Debian's, after these on PATH.
for pair in cc:clang c++:clang++; do
  printf '#!/bin/sh\nexec /usr/bin/%s "$@"\n' "${pair#*:}" > "$root/usr/bin/${pair%%:*}"
  chmod 755 "$root/usr/bin/${pair%%:*}"
done
mkdir -p "$root/usr/libexec"
cp "$stage/ossys-ld" "$root/usr/libexec/ossys-ld"
chmod 755 "$root/usr/libexec/ossys-ld"
if [ -n "$mlir" ]; then
  ln "$stage/opt/mlir-opt" "$root/usr/bin/mlir-opt"
  ln "$stage/opt/mlir-translate" "$root/usr/bin/mlir-translate"
fi
# The C library and libc++ (lib, with lib/eh: libc++ with exceptions, which ossys-ld takes for a program that
# throws or catches), without stamps; with the threaded flavour in lib/threads where it was built (the libcxx
# recipe with OSSYS_PORT_THREADS=1, which LLVM's own build needs). The headers are the same but for libc++'s
# __config_site, which is made to choose by _REENTRANT (-pthread) or _OPENMP (-fopenmp: ossys-ld links an OpenMP
# program with threads whether or not -pthread was given).
# (The unthreaded libraries with exceptions are the libcxx recipe's eh-atomics flavour: compiled with atomics, as
# clang.cfg compiles everything, so that the thread-local variable every catch writes is thread-local on both sides.)
flavour() {
  mkdir -p "$2/eh"
  find "$1" -maxdepth 1 -type f -exec cp {} "$2/" \;
  if [ -d "$1/eh-atomics" ]; then cp "$1"/eh-atomics/*.a "$2/eh/"; else cp "$1"/eh/*.a "$2/eh/"; fi
}
mkdir -p "$root/usr/lib/ossys-sysroot"
cp -r "$sysroot/include" "$root/usr/lib/ossys-sysroot/"
# (ptrace for a program built here, which is a header and nothing else: packages/c/include/ossys/ptrace.h.)
mkdir -p "$root/usr/lib/ossys-sysroot/include/ossys"
cp "$repo/packages/c/include/ossys/ptrace.h" "$root/usr/lib/ossys-sysroot/include/ossys/"
[ -f "$sysroot/lib/eh-atomics/libc++.a" ] ||
  { echo "llvm: no eh-atomics flavour of libc++ in $sysroot/lib (run toolchains/ports/libcxx/build.sh)" >&2; exit 1; }
flavour "$sysroot/lib" "$root/usr/lib/ossys-sysroot/lib"
cp -r "$WASI_SDK_PATH/lib/clang/23/include" "$root/usr/lib/clang/23/"
cp "$sysroot/lib/libclang_rt.builtins.a" "$root/usr/lib/clang/23/lib/wasm32-unknown-unknown/"
if [ -f "$threads/lib/libc++.a" ] && [ -f "$threads/lib/eh/libc++.a" ]; then
  flavour "$threads/lib" "$root/usr/lib/ossys-sysroot/lib/threads"
  mkdir -p "$root/usr/lib/clang/23/lib/wasm32-unknown-unknown/threads"
  cp "$threads/lib/libclang_rt.builtins.a" "$root/usr/lib/clang/23/lib/wasm32-unknown-unknown/threads/"
  site="$root/usr/lib/ossys-sysroot/include/c++/v1/__config_site"
  for macro in _LIBCPP_HAS_THREADS _LIBCPP_HAS_THREAD_API_PTHREAD; do
    grep -qx "#define $macro 0" "$site" && grep -qx "#define $macro 1" "$threads/include/c++/v1/__config_site" ||
      { echo "llvm: libc++'s __config_site is not as package.sh expects ($macro)" >&2; exit 1; }
    sed -i "s|^#define $macro 0\$|#if defined(_REENTRANT) \|\| defined(_OPENMP)\\n#define $macro 1\\n#else\\n#define $macro 0\\n#endif|" "$site"
  done
  # (Nothing else differs between the two flavours' headers, but OpenMP's, which only the threaded one has:
  # OpenMP's threads are threads. Its libomp.a came with lib/threads.)
  diff -r -q -x __config_site -x omp.h -x ompx.h "$sysroot/include" "$threads/include" >/dev/null ||
    { echo "llvm: the threaded C library's headers differ from the other's: package.sh ships one set" >&2; exit 1; }
  if [ -f "$threads/lib/libomp.a" ] && [ -f "$threads/include/omp.h" ]; then
    cp "$threads/include/omp.h" "$threads/include/ompx.h" "$root/usr/lib/ossys-sysroot/include/"
  else
    echo "llvm: no OpenMP runtime in $threads: clang -fopenmp will not link (run toolchains/ports/openmp/build.sh)"
  fi
else
  echo "llvm: no threaded C library and libc++ in $threads: clang -pthread will not link (run the libcxx recipe with OSSYS_PORT_THREADS=1)"
fi
if [ -n "$flang" ]; then
  ln "$stage/opt/flang" "$root/usr/bin/flang"
  cp "$here/flang.cfg" "$root/usr/bin/"
  mkdir -p "$root/usr/lib/flang" "$root/usr/include/flang"
  cp "$work/flang-rt/libflang_rt.runtime.a" "$root/usr/lib/flang/"
  # (As flang-rt's own build does: the modules' objects are in the runtime's archive.)
  "$WASI_SDK_PATH/bin/llvm-ar" rs "$root/usr/lib/flang/libflang_rt.runtime.a" "$stage"/mods/*.o
  mkdir -p "$root/usr/lib/flang/threads"
  cp "$work/flang-rt/threads/libflang_rt.runtime.a" "$root/usr/lib/flang/threads/"
  "$WASI_SDK_PATH/bin/llvm-ar" rs "$root/usr/lib/flang/threads/libflang_rt.runtime.a" "$stage"/mods/*.o
  cp "$stage"/mods/*.mod "$root/usr/include/flang/"
  # (OpenMP's include file, for `include 'omp_lib.h'`: omp_lib.mod came with the modules.)
  [ -f "$repo/.cache/ports/openmp/omp_lib.h" ] && cp "$repo/.cache/ports/openmp/omp_lib.h" "$root/usr/include/flang/"
fi
echo "llvm: staged $(du -sh --apparent-size "$root" | cut -f1) in $root"
