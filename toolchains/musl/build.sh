#!/usr/bin/env bash
# Builds the ossys POSIX sysroot: upstream musl plus our wasm32 architecture port.
# Output: .cache/sysroot/{include,lib}. Run in the build environment (pnpm sysroot). Then the
# threaded variant (build-threads.sh) into .cache/sysroot-threads, and
# what dynamic linking adds to both (build-dl.sh).
#
# The port starts from musl's riscv32 (a 32-bit, 64-bit-time_t arch using Linux's generic
# syscall numbers) and replaces what is machine-specific with the files in overlay/.
set -euo pipefail
cd "$(dirname "$0")/../.."

MUSL_VERSION=1.2.5
MUSL_SHA256=a9a118bbe84d8764da0ea0d28b3ab3fae8477fc7e4085d90102b8596fc7c75e4
: "${WASI_SDK_PATH:?WASI_SDK_PATH is not set: source the env.sh scripts/setup-dev.sh wrote}"

cache=.cache/toolchains
src=$cache/musl-$MUSL_VERSION
build=$cache/musl-build
sysroot=$PWD/.cache/sysroot
stamp=$sysroot/.built-from
# (What only the threaded variant, dynamic linking or C++ uses is left out: work on those does not rebuild
# this libc. So are the compiler wrappers and the steps after linking, which the libc's build does not
# use: ports and programs know them by the number in revision.)
want="$MUSL_VERSION $(find toolchains/musl -type f -not -path '*/overlay-threads/*' -not -name build-threads.sh -not -name memory-section.ts -not -path '*/dl/*' -not -name build-dl.sh -not -name 'ossys-c++' -not -name ossys-cc -not -name poll-loops.ts -not -name revision | sort | xargs sha256sum | sha256sum | cut -d' ' -f1)"
if [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$want" ]; then ./toolchains/musl/build-threads.sh; exec ./toolchains/musl/build-dl.sh; fi

mkdir -p "$cache"
./toolchains/binaryen/install.sh "$cache/binaryen"
if [ ! -f "$cache/musl-$MUSL_VERSION.tar.gz" ]; then
  curl -fsSL -o "$cache/musl-$MUSL_VERSION.tar.gz" "https://musl.libc.org/releases/musl-$MUSL_VERSION.tar.gz"
fi
echo "$MUSL_SHA256  $cache/musl-$MUSL_VERSION.tar.gz" | sha256sum -c - >/dev/null

rm -rf "$build" "$sysroot"
mkdir -p "$build"
tar -xzf "$cache/musl-$MUSL_VERSION.tar.gz" -C "$build" --strip-components=1
cd "$build"

# 1. Start the wasm32 arch from riscv32, without its machine-specific parts.
cp -r arch/riscv32 arch/wasm32
rm arch/wasm32/bits/fenv.h                     # use the generic one: no FP exception flags
# 2. Our files replace or add to it. Assembly in other arch directories is never used.
cp -r "$OLDPWD/toolchains/musl/overlay/." .
# 3. Teach configure the new target name.
sed -i 's|^riscv32\*) ARCH=riscv32 ;;|riscv32*) ARCH=riscv32 ;;\nwasm32*) ARCH=wasm32 ;;|' configure

export CC="$WASI_SDK_PATH/bin/clang --target=wasm32-unknown-unknown"
export AR="$WASI_SDK_PATH/bin/llvm-ar" RANLIB="$WASI_SDK_PATH/bin/llvm-ranlib"
export CFLAGS="-O2 -fno-trapping-math -Wno-unused-command-line-argument"
./configure --target=wasm32 --prefix="$sysroot" --disable-shared --enable-static >configure.log 2>&1 \
  || { tail -20 configure.log; exit 1; }
make -j"$(nproc)" >build.log 2>&1 || { grep -E "error|Error" build.log | head -40; exit 1; }
make install >>build.log 2>&1

# Compiler builtins (soft-float long double, 64-bit division) come from wasi-sdk's compiler-rt.
cp "$(ls "$WASI_SDK_PATH"/lib/clang/*/lib/wasm32-unknown-wasip1/libclang_rt.builtins.a | head -1)" "$sysroot/lib/libclang_rt.builtins.a"
echo "$want" > "$stamp"
echo "sysroot: musl $MUSL_VERSION for wasm32 -> $sysroot"
cd "$OLDPWD"
./toolchains/musl/build-threads.sh
exec ./toolchains/musl/build-dl.sh
