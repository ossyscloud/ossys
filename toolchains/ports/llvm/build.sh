#!/usr/bin/env bash
# LLVM 23.1.0 (the release the pinned wasi-sdk's clang is) built as programs for OSSys, for the
# WebAssembly target only: `llvm`, one multi-call program holding clang, lld (wasm-ld) and the
# binutils-like tools (ar, nm, objdump, objcopy, ...), each reached by a link of its name; and,
# with LLVM_PROJECTS naming them, MLIR's libraries and `flang` (a program of its own: flang has no
# multi-call entry). Not part of `pnpm ports` (hours): package.sh, which is, puts what this built
# into the image. flang's runtime is flang-rt.sh. See NOTES.md beside this file. Apache-2.0 with LLVM exceptions.
#
# Run in the build environment (its cmake, ninja and g++). Needs:
#   - The table generators built for the machine doing the build (llvm-tblgen, clang-tblgen,
#     llvm-min-tblgen; for MLIR and flang mlir-tblgen, mlir-pdll, mlir-src-sharder,
#     mlir-irdl-to-cpp, mlir-linalg-ods-yaml-gen), in LLVM_NATIVE_BIN
#     (.cache/ports/llvm-build/native-bin if unset). If they are not there, `native.sh` beside this
#     file builds them with the container's g++ (about 3.5 minutes at four jobs) and they are copied in.
#   - The libcxx port (ossys-c++), built, in its threaded flavour (see ossys.cmake for why).
#
# Steps: unpack the parts of the source wanted (no tests or docs) into .cache/ports/llvm-build/src,
# configure with ossys.cmake into .cache/ports/llvm-build/wasm, build the targets in LLVM_TARGETS
# ("llvm-driver", plus "flang" when flang is a project, if unset) with LLVM_JOBS jobs (4 if
# unset) under nice, linking one at a time. The programs are wasm/bin/llvm and wasm/bin/flang-23.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
: "${WASI_SDK_PATH:?WASI_SDK_PATH is not set: source the env.sh scripts/setup-dev.sh wrote}"
work="${LLVM_WORK:-$repo/.cache/ports/llvm-build}"
native="${LLVM_NATIVE_BIN:-$work/native-bin}"
jobs="${LLVM_JOBS:-4}"
# LLVM_PROJECTS: "clang;lld" if unset; "clang;lld;mlir;flang" for flang (whose Fortran runtime,
# flang-rt, is a library for programs, built separately: FLANG_ENABLE_FLANG_RT=OFF here).
projects="${LLVM_PROJECTS:-clang;lld}"
default_targets="llvm-driver"
case "$projects" in *mlir*) default_targets="$default_targets mlir-opt mlir-translate" ;; esac
case "$projects" in *flang*) default_targets="$default_targets flang" ;; esac
targets="${LLVM_TARGETS:-$default_targets}"
version=23.1.0
sha256=ab1f0e3ec52448c33e8782eaf0422504b87c7b016b22514653ee0d8fcee479ff
tarball="$repo/.cache/ports/llvm-project-$version.src.tar.xz"
cmake=cmake ninja=ninja
# A tree already configured is driven by the cmake and ninja it was configured with, if they are still
# there: another ninja reads its log as all out of date (ninja 1.13 hashes command lines differently from
# the container's 1.11), and the build would start again from nothing. (The tree of the stage-0 work was
# configured with CMake 4.4.5 and Ninja 1.13.2 from a Python environment in .cache/llvm-tools.)
if [ -f "$work/wasm/CMakeCache.txt" ]; then
  was_cmake="$(sed -n 's/^CMAKE_COMMAND:INTERNAL=//p' "$work/wasm/CMakeCache.txt")"
  was_ninja="$(sed -n 's/^CMAKE_MAKE_PROGRAM:FILEPATH=//p' "$work/wasm/CMakeCache.txt")"
  [ -x "$was_cmake" ] && cmake="$was_cmake"
  [ -x "$was_ninja" ] && ninja="$was_ninja"
fi
command -v "$cmake" >/dev/null && command -v "$ninja" >/dev/null || { echo "llvm: needs cmake and ninja" >&2; exit 1; }
tblgens="llvm-tblgen clang-tblgen llvm-min-tblgen"
case "$projects" in *mlir*) tblgens="$tblgens mlir-tblgen mlir-pdll mlir-src-sharder mlir-irdl-to-cpp mlir-linalg-ods-yaml-gen" ;; esac
mkdir -p "$work"
if [ ! -d "$work/src/llvm" ]; then
  [ -f "$tarball" ] || curl -fsSL -o "$tarball" "https://github.com/llvm/llvm-project/releases/download/llvmorg-$version/llvm-project-$version.src.tar.xz"
  echo "$sha256  $tarball" | sha256sum -c - >/dev/null
  # (Tests, unit tests, docs and benchmarks are left out, a third of the tree: extract.py chooses.)
  python3 -I "$here/extract.py" "$tarball" "$work"
  mv "$work/llvm-project-$version.src" "$work/src"
  # (lld adds its docs directory whatever LLVM_INCLUDE_DOCS says.)
  mkdir -p "$work/src/lld/docs" && : > "$work/src/lld/docs/CMakeLists.txt"
fi
# Our patches, each applied once: also to a tree unpacked before the patch was written (one that would
# reverse cleanly is in already). A change to a tool's CMakeLists makes ninja configure again by itself.
for p in "$here"/patches/*.patch; do
  [ -f "$p" ] || continue
  patch -s -f -R --dry-run -d "$work/src" -p1 < "$p" >/dev/null 2>&1 || patch -s -d "$work/src" -p1 < "$p"
done

# The table generators, for the build machine, from the same sources.
for t in $tblgens; do
  if [ ! -x "$native/$t" ]; then
    "$here/native.sh" "$work/src" "$work/native"
    mkdir -p "$native"
    for g in $tblgens; do cp "$work/native/bin/$g" "$native/"; done
    break
  fi
done

# LLVM_CXX_PREFIX: a threaded libc++ installed elsewhere than the sysroot (the libcxx recipe with
# OSSYS_PORT_THREADS=1 LIBCXX_PREFIX=...), for when the sysroot's is being rebuilt.
[ -n "${LLVM_CXX_PREFIX:-}" ] && export OSSYS_CXX_PREFIX="$LLVM_CXX_PREFIX"
build="$work/wasm"
mkdir -p "$build"
# No Asyncify: LLVM names fork (musl's posix_spawn, when the kernel's says "not this way") and setjmp
# (CrashRecoveryContext, around an in-process cc1) only on paths that need neither to work, and Asyncify
# over a program this size is slow to build and costs size and speed. So fork fails with ENOSYS,
# setjmp returns 0, and a longjmp (only after a crash in cc1) ends the program, saying so.
export OSSYS_CC_NOASYNCIFY=1
linkflags="-Wl,--strip-all"

# (LLVM_APPEND_VC_REV=OFF: the source lies inside this repository's tree, so LLVM's version would
# otherwise carry this repository's remote and commit, which have nothing to do with it.)
if [ ! -f "$build/build.ninja" ]; then
  # (OSSYS_CC_NOPOLL while configuring: each check links a program, and the loop pass is not wanted there.)
  (cd "$build" && OSSYS_CC_NOPOLL=1 OSSYS_REPO="$repo" nice -n 19 "$cmake" -G Ninja "$work/src/llvm" \
    -DCMAKE_TOOLCHAIN_FILE="$here/ossys.cmake" -DOSSYS_REPO="$repo" \
    -DCMAKE_BUILD_TYPE=MinSizeRel \
    -DLLVM_ENABLE_PROJECTS="$projects" \
    -DLLVM_TARGETS_TO_BUILD=WebAssembly \
    -DLLVM_HOST_TRIPLE=wasm32-unknown-unknown \
    -DLLVM_DEFAULT_TARGET_TRIPLE=wasm32-unknown-unknown \
    -DLLVM_NATIVE_TOOL_DIR="$native" \
    -DLLVM_TABLEGEN="$native/llvm-tblgen" -DCLANG_TABLEGEN="$native/clang-tblgen" \
    -DLLVM_TOOL_LLVM_DRIVER_BUILD=ON -DLLVM_ENABLE_THREADS=OFF -DLLVM_ENABLE_PIC=OFF -DLLVM_ENABLE_PLUGINS=OFF \
    -DLLVM_ENABLE_BACKTRACES=OFF -DLLVM_ENABLE_CRASH_OVERRIDES=OFF -DLLVM_ENABLE_CRASH_DUMPS=OFF \
    -DLLVM_ENABLE_UNWIND_TABLES=OFF -DLLVM_ENABLE_ASSERTIONS=OFF \
    -DLLVM_ENABLE_ZLIB=OFF -DLLVM_ENABLE_ZSTD=OFF -DLLVM_ENABLE_LIBXML2=OFF -DLLVM_ENABLE_TERMINFO=OFF \
    -DLLVM_ENABLE_LIBEDIT=OFF -DLLVM_ENABLE_LIBPFM=OFF -DLLVM_ENABLE_CURL=OFF -DLLVM_ENABLE_HTTPLIB=OFF \
    -DLLVM_INCLUDE_TESTS=OFF -DLLVM_INCLUDE_BENCHMARKS=OFF -DLLVM_INCLUDE_EXAMPLES=OFF -DLLVM_INCLUDE_DOCS=OFF \
    -DLLVM_BUILD_LLVM_DYLIB=OFF -DLLVM_LINK_LLVM_DYLIB=OFF \
    -DCLANG_ENABLE_STATIC_ANALYZER=OFF -DCLANG_ENABLE_ARCMT=OFF -DCLANG_PLUGIN_SUPPORT=OFF \
    -DCLANG_INCLUDE_TESTS=OFF -DCLANG_INCLUDE_DOCS=OFF \
    -DMLIR_TABLEGEN="$native/mlir-tblgen" -DMLIR_PDLL_TABLEGEN="$native/mlir-pdll" \
    -DMLIR_SRC_SHARDER_TABLEGEN="$native/mlir-src-sharder" -DMLIR_IRDL_TO_CPP="$native/mlir-irdl-to-cpp" \
    -DMLIR_LINALG_ODS_YAML_GEN="$native/mlir-linalg-ods-yaml-gen" -DMLIR_INCLUDE_TESTS=OFF -DMLIR_INCLUDE_DOCS=OFF \
    -DMLIR_ENABLE_EXECUTION_ENGINE=OFF -DMLIR_ENABLE_BINDINGS_PYTHON=OFF \
    -DFLANG_INCLUDE_TESTS=OFF -DFLANG_INCLUDE_DOCS=OFF -DFLANG_ENABLE_FLANG_RT=OFF \
    -DLLVM_APPEND_VC_REV=OFF -DCLANG_REPOSITORY_STRING= \
    -DLLVM_PARALLEL_LINK_JOBS=1 -DCMAKE_SKIP_RPATH=ON -DCMAKE_BUILD_WITH_INSTALL_RPATH=ON \
    -DCMAKE_EXE_LINKER_FLAGS="$linkflags" \
    > "$build/configure.log" 2>&1) || { tail -40 "$build/configure.log" >&2; exit 1; }
elif ! grep -qxF "CMAKE_EXE_LINKER_FLAGS:STRING=$linkflags" "$build/CMakeCache.txt"; then
  # A tree configured with other link flags (before 1 Dec 2026: shim.c's stubs) takes the new ones and
  # keeps everything else it was configured with; only the programs are linked again.
  (cd "$build" && OSSYS_CC_NOPOLL=1 nice -n 19 "$cmake" -DCMAKE_EXE_LINKER_FLAGS="$linkflags" . \
    > "$build/reconfigure.log" 2>&1) || { tail -40 "$build/reconfigure.log" >&2; exit 1; }
fi

[ "$targets" = none ] && exit 0
# One link at a time (a link of clang takes gigabytes); compiles LLVM_JOBS at once.
cd "$build"
nice -n 19 "$ninja" -j"$jobs" $targets
