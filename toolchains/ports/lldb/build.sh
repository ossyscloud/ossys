#!/usr/bin/env bash
# lldb 23.1.0, LLVM's debugger, for programs of OSSys's own (ADR 0160): one program, /usr/bin/lldb, a client of
# /bin/debugserver. Apache-2.0 WITH LLVM-exception.
#
# It is built over the llvm recipe's build (.cache/ports/llvm-build), whose sources, headers and libraries are read and
# never written: the recipe's order puts it after llvm/package.sh, and run by itself it runs that first. Its own source
# (lldb's part of the same release), what LLVM libraries that build has not (CMakeLists.txt), and the objects are in
# .cache/ports/lldb-build. About 10 minutes over a finished LLVM build at six jobs (LLVM_JOBS, 4 if unset).
#
# Left out where there is no compiler (OSSYS_LLVM=0), and by OSSYS_LLDB=0, in the environment or the base's .env: the
# image then has nothing of it. Staged in .cache/ports/lldb/root as the image has it.
source "$(dirname "$0")/../lib.sh"
here="$(port lldb)" llvm="$(port llvm)"
work="$ports/lldb-build" stage="$ports/lldb" base="${LLVM_WORK:-$ports/llvm-build}"

chosen() { local v; v="$(printenv "$1")" || { [ -f "$repo/.env" ] && v="$(sed -n "s/^$1=//p" "$repo/.env" | tail -n 1)"; }; printf '%s' "${v:-}"; }
for name in OSSYS_LLVM OSSYS_LLDB; do
  if [ "$(chosen $name)" = 0 ]; then echo "lldb: left out ($name=0)"; rm -rf "$stage/root"; exit 0; fi
done

[ -f "$ports/llvm/opt/llvm.from" ] || "$llvm/package.sh"
OSSYS_PORT_THREADS=1 "$(port libedit)/build.sh"
# (Without it lldb cannot read which module the service says is loaded, and sets no breakpoint. Threaded always.)
"$(port libxml2)/build.sh"
up_to_date lldb "$here/CMakeLists.txt" "$here/lldbinit" "$here"/patches/*.patch "$ports/llvm/opt/llvm.from" "$ports/.libedit-threads.built" "$ports/.libxml2.built" \
  && [ -f "$stage/root/usr/bin/lldb" ] && exit 0

version=23.1.0
tarball="$(fetch_file "https://github.com/llvm/llvm-project/releases/download/llvmorg-$version/llvm-project-$version.src.tar.xz" \
  ab1f0e3ec52448c33e8782eaf0422504b87c7b016b22514653ee0d8fcee479ff)"
# (Begun again only when the patches change, so that a build stopped part-way goes on. The objects go too: the files have
# the release's dates, by which ninja would keep what a patch now gone had changed.)
patched="$(cat "$here"/patches/*.patch | sha256sum)"
if [ "$(cat "$work/src/.patched" 2>/dev/null)" != "$patched" ]; then
  rm -rf "$work/src" "$work/wasm" "$work/lldb-tblgen"; mkdir -p "$work/src"
  tar -xJf "$tarball" -C "$work/src" --strip-components=2 --exclude='*/lldb/test/*' --exclude='*/lldb/unittests/*' "llvm-project-$version.src/lldb"
  for p in "$here"/patches/*.patch; do patch -s -d "$work/src" -p1 < "$p"; done
  echo "$patched" > "$work/src/.patched"
fi

# lldb's own table generator, for the machine doing the build, on LLVM's libraries for it (made again if they are not kept).
native="$base/native"
if [ ! -f "$native/lib/libLLVMTableGen.a" ]; then native="$work/native"; [ -f "$native/lib/libLLVMTableGen.a" ] || quietly "$work/native.log" "$llvm/native.sh" "$base/src" "$native"; fi
if [ ! -x "$work/lldb-tblgen" ]; then
  g++ -std=c++17 -O1 -fno-rtti -fno-exceptions -I"$base/src/llvm/include" -I"$native/include" -I"$work/src/include" "$work"/src/utils/TableGen/*.cpp \
    "$native"/lib/lib{LLVMTableGen,LLVMSupport,LLVMDemangle}.a -lpthread -o "$work/lldb-tblgen"
fi

# As the llvm recipe builds: with threads (which lldb starts, though LLVM's libraries start none), without Asyncify (it
# neither forks, by our patch, nor needs setjmp), one link at a time.
export OSSYS_REPO="$repo" OSSYS_CC_NOASYNCIFY=1
wasm="$base/wasm" bin="${LLVM_NATIVE_BIN:-$base/native-bin}" dev="$ports/dev-threads"
mkdir -p "$work/wasm"
# (Configured again when this file changes: ninja then compiles only what an option changed.)
if [ ! "$work/wasm/build.ninja" -nt "$here/build.sh" ]; then
  OSSYS_CC_NOPOLL=1 quietly "$work/configure.log" cmake -G Ninja -S "$here" -B "$work/wasm" \
    -DCMAKE_TOOLCHAIN_FILE="$llvm/ossys.cmake" -DOSSYS_REPO="$repo" -DCMAKE_BUILD_TYPE=MinSizeRel \
    -DLLDB_SOURCE="$work/src" -DLLVM_COMMON_CMAKE_UTILS="$base/src/cmake" -DLLVM_DIR="$wasm/lib/cmake/llvm" -DClang_DIR="$wasm/lib/cmake/clang" \
    -DLLVM_NATIVE_TOOL_DIR="$bin" -DLLVM_TABLEGEN="$bin/llvm-tblgen" -DCLANG_TABLEGEN="$bin/clang-tblgen" \
    -DLLDB_TABLEGEN="$work/lldb-tblgen" -DLLDB_TABLEGEN_EXE="$work/lldb-tblgen" \
    -DLLDB_ENABLE_LIBEDIT=ON -DLibEdit_INCLUDE_DIRS="$dev/include" -DLibEdit_LIBRARIES="$dev/lib/libedit.a;$dev/lib/libncursesw.a" \
    -DLLDB_ENABLE_PYTHON=OFF -DLLDB_ENABLE_LUA=OFF -DLLDB_ENABLE_SWIG=OFF -DLLDB_ENABLE_CURSES=OFF -DLLDB_ENABLE_LZMA=OFF \
    -DLLDB_ENABLE_LIBXML2=ON -DLIBXML2_INCLUDE_DIR="$dev/include/libxml2" -DLIBXML2_LIBRARY="$dev/lib/libxml2.a" \
    -DLLDB_ENABLE_FBSDVMCORE=OFF -DLLDB_ENABLE_TREESITTER=OFF -DLLDB_ENABLE_PROTOCOL_SERVERS=OFF \
    -DLLDB_INCLUDE_TESTS=OFF -DLLVM_INCLUDE_TESTS=OFF -DLLVM_ENABLE_PIC=OFF -DLLVM_APPEND_VC_REV=OFF \
    -DLLDB_GLOBAL_INIT_DIRECTORY=/etc/lldb -DLLVM_PARALLEL_LINK_JOBS=1 -DCMAKE_SKIP_RPATH=ON \
    -DCMAKE_EXE_LINKER_FLAGS="-pthread -Wl,--strip-all"
fi
quietly "$work/build.log" nice -n 19 ninja -C "$work/wasm" -j"${LLVM_JOBS:-4}" lldb

rm -rf "$stage/root"
mkdir -p "$stage/root/usr/bin" "$stage/root/etc/lldb"
# (The features llvm/package.sh gives it, for a program with threads.)
nice -n 19 "${BINARYEN_PATH:-$repo/.cache/toolchains/binaryen}/bin/wasm-opt" --enable-bulk-memory --enable-bulk-memory-opt \
  --enable-nontrapping-float-to-int --enable-sign-ext --enable-mutable-globals --enable-multivalue --enable-reference-types \
  --enable-call-indirect-overlong --enable-threads -Os "$work/wasm/bin/lldb" -o "$stage/root/usr/bin/lldb"
chmod 755 "$stage/root/usr/bin/lldb"
cp "$here/lldbinit" "$stage/root/etc/lldb/lldbinit"
mark_built lldb
echo "lldb: staged $(du -h --apparent-size "$stage/root/usr/bin/lldb" | cut -f1) in $stage/root"
