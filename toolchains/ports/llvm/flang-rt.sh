#!/usr/bin/env bash
# flang-rt, the Fortran runtime, built as a library for programs that run in OSSys: every Fortran
# program links it (I/O, intrinsics, descriptors, STOP). Compiled file by file with ossys-c++ (as the
# libcxx recipe does; flang-rt's own CMake insists on a Fortran compiler for its modules, which
# the build machine does not have), the lists taken from the release's
# flang-rt/lib/runtime/CMakeLists.txt (supported_sources and host_sources) and the flags from
# flang-rt/cmake/modules/AddFlangRT.cmake. If the pinned version changes, read those again.
#
# The runtime's own intrinsic modules (iso_c_binding, iso_fortran_env, ieee_arithmetic, ...) are
# .f90 files that flang compiles into .mod files; that needs a flang, so it is done inside OSSys, by
# package.sh (modules.ts) for the image and by the test (test/run.ts flang), not here.
#
# Unthreaded C library, no exceptions or RTTI, as flang-rt is everywhere. REAL(16) is long double:
# 128-bit IEEE on wasm32 (soft float, from compiler-rt's builtins), so no libquadmath is needed.
# FLANG_RT_THREADS=1: the same against the threaded C library (-pthread: its locks are real), for programs
# with threads, which are OpenMP's (ossys-ld links it in place of the other: see ossys-ld.c).
#
#   flang-rt.sh                     -> .cache/ports/llvm-build/flang-rt/libflang_rt.runtime.a
#   FLANG_RT_THREADS=1 flang-rt.sh  -> .cache/ports/llvm-build/flang-rt/threads/libflang_rt.runtime.a
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
work="${LLVM_WORK:-$repo/.cache/ports/llvm-build}"
src="$work/src"
out="$work/flang-rt"
jobs="${LLVM_JOBS:-4}"
cxx="$repo/toolchains/musl/ossys-c++"
cc="$repo/toolchains/musl/ossys-cc"
config="$out"
threads=()
if [ -n "${FLANG_RT_THREADS:-}" ]; then out="$out/threads" threads=(-pthread); fi
mkdir -p "$out/obj"

# config.h, as flang-rt/cmake/config.h.cmake.in would be configured for our C library.
cat > "$config/config.h" <<'EOF'
#ifndef FORTRAN_RUNTIME_CONFIG_H
#define FORTRAN_RUNTIME_CONFIG_H
#define HAVE_STRERROR_R 1
#define HAVE_DECL_STRERROR_S 0
#endif
EOF

rt="$src/flang-rt/lib/runtime"
sources="$src/flang/lib/Decimal/binary-to-decimal.cpp $src/flang/lib/Decimal/decimal-to-binary.cpp"
for f in ISO_Fortran_binding allocator-registry allocatable array-constructor assign buffer character \
  connection copy derived-api derived descriptor-io descriptor dot-product-integer dot-product-real \
  dot-product-complex edit-input edit-output environment exceptions external-unit extrema-maxloc \
  extrema-minloc extrema-maxloc-dim extrema-minloc-dim extrema-value file findloc-total findloc-dim \
  format inquiry internal-unit io-api io-api-minimal io-error io-stmt iostat \
  matmul-transpose-integer matmul-transpose-real matmul-transpose-complex \
  matmul-transpose-extypes-int16 matmul-transpose-extypes-real10 matmul-transpose-extypes-real16 \
  matmul-integer matmul-real matmul-complex matmul-extypes-int16 matmul-extypes-real10 \
  matmul-extypes-real16 memory misc-intrinsic namelist non-tbp-dio numeric pointer product \
  pseudo-unit ragged reduction stat stl-overrides stop sum support terminator tools transformational \
  type-code type-info unit utf work-queue \
  iso_fortran_env_impl command complex-powi execute extensions main random reduce temporary-stack \
  time-intrinsic trampoline unit-map io-api-server; do
  sources="$sources $rt/$f.cpp"
done
flags=(${threads[@]+"${threads[@]}"} -O2 -std=c++17 -fno-exceptions -fno-rtti -include "$rt/stl-overrides.h"
  -I"$src/flang-rt/include" -I"$src/flang/include" -I"$config" -I"$src/libc" -DFLANG_SUPPORT_R16=1 -D_GLIBCXX_NO_ASSERTIONS
  -w)

compile() {
  local s="$1" o="$out/obj/$(basename "$1").o"
  [ "$o" -nt "$s" ] && return 0
  "$cxx" "${flags[@]}" -c "$s" -o "$o" || { echo "flang-rt: $s failed" >&2; return 1; }
}
pids=() failed=0
for s in $sources; do
  compile "$s" & pids+=($!)
  if [ "${#pids[@]}" -ge "$jobs" ]; then wait "${pids[0]}" || failed=1; pids=("${pids[@]:1}"); fi
done
for p in "${pids[@]}"; do wait "$p" || failed=1; done
"$cc" ${threads[@]+"${threads[@]}"} -O2 -I"$src/flang-rt/include" -I"$src/flang/include" -w -c "$rt/complex-reduction.c" -o "$out/obj/complex-reduction.c.o" || failed=1
[ "$failed" = 0 ] || { echo "flang-rt: some files failed" >&2; exit 1; }
rm -f "$out/libflang_rt.runtime.a"
"$WASI_SDK_PATH/bin/llvm-ar" rcs "$out/libflang_rt.runtime.a" "$out"/obj/*.o
ls -l "$out/libflang_rt.runtime.a"
