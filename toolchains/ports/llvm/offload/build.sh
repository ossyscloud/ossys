#!/usr/bin/env bash
# flang -foffload=webgpu (ADR 0195; docs/ref/ports.md, "Fortran's loops on the graphics card"): the program flang-offload,
# which the patched flang hands marked loops to (/usr/libexec/flang-offload), and the library such programs are linked with,
# libossys_offload.a, beside a copy of libwebgpu.a in the threaded part of the compilers' sysroot (ossys-ld names both).
# Part of `pnpm ports`, after webgpu; nothing without a build of flang (OSSYS_LLVM=0).
# Ours, BSD-3-Clause. The arithmetic in exp, log, pow and trig.wgsl follows musl's (MIT; Arm Limited's and Sun
# Microsystems' among it) step by step, for the same bits; flang-offload holds MLIR and flang's libraries (Apache-2.0
# with LLVM exceptions).
source "$(dirname "$0")/../../lib.sh"
here="$repo/toolchains/ports/llvm/offload"
build="${LLVM_WORK:-$ports/llvm-build}/wasm"
lib="$out/usr/lib/ossys-sysroot/lib/threads" to="$out/usr/libexec/flang-offload" stamp="$ports/.llvm-offload.built"
if [ ! -f "$ports/llvm/root/usr/bin/flang" ] || [ ! -f "$build/lib/libFIRDialect.a" ]; then
  rm -f "$to" "$lib/libossys_offload.a" "$lib/libwebgpu.a" "$stamp"
  exit 0
fi
webgpu="$ports/dev-threads"
want="$(cat "$here"/* "$webgpu/lib/libwebgpu.a" "$repo/.cache/sysroot-threads/.built-from" "$build/lib/libFIRDialect.a" "$build/lib/libFIRCodeGen.a" | sha256sum | cut -d' ' -f1) $(grep -v '^#' "$repo/toolchains/musl/revision")"
[ -x "$to" ] && [ -f "$lib/libossys_offload.a" ] && [ "$(cat "$stamp" 2>/dev/null)" = "$want" ] && exit 0
work="$ports/llvm-offload-build"
rm -rf "$work" && mkdir -p "$work" "$lib" "$(dirname "$to")"

"$CC" -pthread -O2 -std=gnu23 -Wall -Wextra -Werror -I"$webgpu/include" -c "$here/ossys_offload.c" -o "$work/ossys_offload.o"
rm -f "$lib/libossys_offload.a"
"$AR" rcs "$lib/libossys_offload.a" "$work/ossys_offload.o"
cp "$webgpu/lib/libwebgpu.a" "$lib/"

# (What fir-opt, flang's own tool over the same libraries, is compiled and linked with.)
of() { sed -n "/^build $1: /,/^\$/s/^  $2 = //p" "$build/build.ninja"; }
object='tools\/flang\/tools\/fir-opt\/CMakeFiles\/fir-opt.dir\/fir-opt.cpp.o'
export OSSYS_CC_NOPOLL=1 OSSYS_CC_NOASYNCIFY=1
cxx="$repo/toolchains/musl/ossys-c++"
# shellcheck disable=SC2046
nice -n 19 "$cxx" -pthread -fexceptions $(of "$object" DEFINES) $(of "$object" INCLUDES) -Os -DNDEBUG -std=c++17 -fno-rtti -ffunction-sections -fdata-sections \
  -c "$here/flang-offload.cpp" -o "$work/flang-offload.o"
# shellcheck disable=SC2046
(cd "$build" && nice -n 19 "$cxx" -pthread -fexceptions -Os -Wl,--strip-all -Wl,--gc-sections "$work/flang-offload.o" $(of 'bin\/fir-opt' LINK_LIBRARIES) -o "$work/flang-offload")
cp "$work/flang-offload" "$to"
chmod 755 "$to"
mkdir -p "$out/usr/share/doc/flang-offload"
{
  echo "flang-offload and libossys_offload.a are OSSys's own (BSD-3-Clause). The shaders' exp, log, pow, sin and cos in"
  echo "libossys_offload.a follow the C library's (musl) step by step:"
  echo
  sed -n '1,$p' "$repo/toolchains/musl/COPYRIGHT"
} > "$out/usr/share/doc/flang-offload/LICENSE"
echo "$want" > "$stamp"
echo "port: llvm/offload -> $to ($(( $(stat -c %s "$to") / 1048576 )) MiB), libossys_offload.a ($(( $(stat -c %s "$lib/libossys_offload.a") / 1024 )) KiB)"
