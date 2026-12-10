#!/usr/bin/env bash
# Builds the threaded variant of the ossys POSIX sysroot: the same musl
# and the same wasm32 port, compiled with the atomics and bulk-memory features, with the files in
# overlay-threads/ on top (real atomics, the thread pointer in thread-local storage, clone for
# threads, cancellation). Output: .cache/sysroot-threads/{include,lib}, used by `ossys-cc -pthread`.
# Run by build.sh, after the unthreaded sysroot; its stamp covers only what it adds, so that work
# on threads never rebuilds the unthreaded libc (and with it every port).
set -euo pipefail
cd "$(dirname "$0")/../.."

MUSL_VERSION=1.2.5
cache=.cache/toolchains
build=$cache/musl-build-threads
sysroot=$PWD/.cache/sysroot-threads
stamp=$sysroot/.built-from
want="$(cat .cache/sysroot/.built-from) $(find toolchains/musl/overlay-threads toolchains/musl/build-threads.sh -type f | sort | xargs sha256sum | sha256sum | cut -d' ' -f1)"
if [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$want" ]; then exit 0; fi

rm -rf "$build" "$sysroot"
mkdir -p "$build"
tar -xzf "$cache/musl-$MUSL_VERSION.tar.gz" -C "$build" --strip-components=1
cd "$build"
cp -r arch/riscv32 arch/wasm32
rm arch/wasm32/bits/fenv.h
cp -r "$OLDPWD/toolchains/musl/overlay/." .
cp -r "$OLDPWD/toolchains/musl/overlay-threads/." .
sed -i 's|^riscv32\*) ARCH=riscv32 ;;|riscv32*) ARCH=riscv32 ;;\nwasm32*) ARCH=wasm32 ;;|' configure

export CC="$WASI_SDK_PATH/bin/clang --target=wasm32-unknown-unknown"
export AR="$WASI_SDK_PATH/bin/llvm-ar" RANLIB="$WASI_SDK_PATH/bin/llvm-ranlib"
export CFLAGS="-O2 -fno-trapping-math -Wno-unused-command-line-argument -matomics -mbulk-memory -D_REENTRANT"
./configure --target=wasm32 --prefix="$sysroot" --disable-shared --enable-static >configure.log 2>&1 \
  || { tail -20 configure.log; exit 1; }
make -j"$(nproc)" >build.log 2>&1 || { grep -E "error|Error" build.log | head -40; exit 1; }
make install >>build.log 2>&1

# The builtins compiled for threads (an object without the atomics feature cannot be linked into
# a shared memory).
cp "$(ls "$WASI_SDK_PATH"/lib/clang/*/lib/wasm32-unknown-wasip1-threads/libclang_rt.builtins.a | head -1)" "$sysroot/lib/libclang_rt.builtins.a"

# Named semaphores are in this libc (the sem_*.c
# files of overlay-threads). A program without threads gets them by linking libossys_sem.a, the
# same files compiled against the unthreaded libc's tree (`-lossys_sem`; it takes the place of
# the unthreaded libc's sem_* functions), so that the unthreaded libc, and every port built on
# it, stays as it is. An empty libossys_sem.a stands here, so that the flag works for both.
"$AR" rcs "$sysroot/lib/libossys_sem.a"
cd "$OLDPWD"
plain=$cache/musl-build-sem
rm -rf "$plain"
mkdir -p "$plain"
tar -xzf "$cache/musl-$MUSL_VERSION.tar.gz" -C "$plain" --strip-components=1
cd "$plain"
cp -r arch/riscv32 arch/wasm32
rm arch/wasm32/bits/fenv.h
cp -r "$OLDPWD/toolchains/musl/overlay/." .
cp "$OLDPWD/toolchains/musl/overlay-threads/src/internal/ossys_sem.h" src/internal/
sems=(sem_open sem_unlink sem_timedwait sem_trywait sem_post sem_getvalue)
for f in "${sems[@]}"; do cp "$OLDPWD/toolchains/musl/overlay-threads/src/thread/$f.c" src/thread/; done
sed -i 's|^riscv32\*) ARCH=riscv32 ;;|riscv32*) ARCH=riscv32 ;;\nwasm32*) ARCH=wasm32 ;;|' configure
CFLAGS="-O2 -fno-trapping-math -Wno-unused-command-line-argument" ./configure --target=wasm32 --prefix="$PWD/none" --disable-shared --enable-static >configure.log 2>&1 \
  || { tail -20 configure.log; exit 1; }
objs=("${sems[@]/#/obj/src/thread/}")
make -j"$(nproc)" "${objs[@]/%/.o}" >build.log 2>&1 || { grep -E "error|Error" build.log | head -40; exit 1; }
rm -f "$OLDPWD/.cache/sysroot/lib/libossys_sem.a"
"$AR" rcs "$OLDPWD/.cache/sysroot/lib/libossys_sem.a" "${objs[@]/%/.o}"
cd "$OLDPWD"
echo "$want" > "$stamp"
echo "sysroot: musl $MUSL_VERSION for wasm32 with threads -> $sysroot"
