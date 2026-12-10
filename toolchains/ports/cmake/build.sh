#!/usr/bin/env bash
# CMake 4.5.1 inside OSSys: /usr/bin/cmake, with its data (Modules, Templates) in
# /usr/share/cmake-4.5. BSD-3-Clause (its Copyright.txt and the bundled libraries' licences are
# shipped in /usr/share/doc/cmake).
#
# A cross build by CMake's own CMakeLists with the build machine's cmake and ninja, and a toolchain
# file naming ossys-cc and ossys-c++ (as components/ossys-games/ports/openttd), every library CMake bundles
# being its own (Utilities/cm*: libuv, curl, libarchive, jsoncpp, expat, zlib, zstd, liblzma,
# bzip2, librhash). C++ with exceptions (CMake and jsoncpp catch them) and threads (libuv's pool,
# std::mutex), as LLVM is built: the threaded C library and libc++, OSSYS_CC_NOASYNCIFY=1. CMake
# starts every program (compilers, the build tool, uname) through libuv's uv_spawn, which here is
# posix_spawn (the kernel's): it never forks, so it needs no Asyncify; kwsys's fork-based
# process code is linked but CMake no longer takes it.
#
# What is changed, each checked (the build stops if the source has moved under it):
#   - libuv is built as a generic POSIX system, not as Linux: its event loop is poll (posix-poll.c),
#     since OSSys refuses epoll, and its platform functions are ours (uv-ossys.c). Its sources are
#     compiled with __linux__ undefined, and uv/unix.h chooses the POSIX loop for __ossys__ before
#     it would choose Linux's, so CMake's own sources see the same structures.
#   - libuv spawns by posix_spawn: on Linux it would first try vfork to see whether posix_spawn is
#     safe, and it looks up posix_spawn_file_actions_addchdir_np by dlsym; here it is named directly.
#   - CMAKE_SYSTEM_PROCESSOR is `uname -m` (wasm32) on OSSys, as on Linux.
#   - The default generator is Ninja (/usr/bin/ninja), not Unix Makefiles.
#   - Modules/Platform/ossys.cmake (this directory's ossys.cmake): OSSys as a platform, for
#     `cmake` run inside OSSys with no toolchain file (CMAKE_SYSTEM_NAME is `uname -s`, "ossys").
# Left out: TLS in file(DOWNLOAD) (curl is built without OpenSSL: plain http only), ccmake, the
# debugger (cppdap), ctest and cpack (separate programs of 10 MB and more each; see the report),
# and the documentation (Help: `cmake --help-command` and the like say nothing).
source "$(dirname "$0")/../lib.sh"
here="$(port cmake)"
OSSYS_PORT_THREADS=1 "$(port libcxx)/build.sh"
version=4.5.1 series=4.5
up_to_date cmake "$here/uv-ossys.c" "$here/ossys.cmake" "$repo/.cache/sysroot-threads/.built-from" && [ -x "$out/usr/bin/cmake" ] && exit 0
command -v cmake >/dev/null && command -v ninja >/dev/null || { echo "port: cmake: needs cmake and ninja (scripts/setup-dev.sh installs them)" >&2; exit 1; }
jobs="${CMAKE_JOBS:-4}"

src="$ports/cmake-$version"
if [ -z "${CMAKE_KEEP_SOURCE:-}" ] || [ ! -f "$src/CMakeLists.txt" ]; then
  src="$(fetch "https://github.com/Kitware/CMake/releases/download/v$version/cmake-$version.tar.gz" a79bf33cbe05686fdf79c2bbbcfe5e8e62ad16d3d540fa737cbedfeed41fb69e)"
  python3 -I - "$src" "$here/uv-ossys.c" <<'PY'
import sys
src, uvossys = sys.argv[1], sys.argv[2]
def patch(path, old, new, count=1):
    full = f"{src}/{path}"
    text = open(full).read()
    if text.count(old) != count:
        sys.exit(f"port: cmake: {path} has changed ({old.splitlines()[0]!r})")
    open(full, "w").write(text.replace(old, new))
# libuv: the generic POSIX loop for OSSys, chosen before Linux's.
patch("Utilities/cmlibuv/include/uv/unix.h", '#elif defined(__linux__)\n# include "linux.h"',
      '#elif defined(__ossys__)\n# include "posix.h"\n#elif defined(__linux__)\n# include "linux.h"')
patch("Utilities/cmlibuv/CMakeLists.txt", 'if(CMAKE_SYSTEM_NAME STREQUAL "Linux")\n',
      f'''if(OSSYS)
  list(APPEND uv_headers include/uv/posix.h)
  list(APPEND uv_defines _GNU_SOURCE)
  list(APPEND uv_sources
    src/unix/posix-hrtime.c
    src/unix/posix-poll.c
    src/unix/no-fsevents.c
    src/unix/no-proctitle.c
    src/unix/procfs-exepath.c
    src/unix/random-devurandom.c
    src/unix/sysinfo-loadavg.c
    src/unix/sysinfo-memory.c
    {uvossys}
    )
  set(uv_ossys_options -U__linux__)
endif()
if(CMAKE_SYSTEM_NAME STREQUAL "Linux" AND NOT OSSYS)
''')
patch("Utilities/cmlibuv/CMakeLists.txt", "set_property(TARGET cmlibuv PROPERTY COMPILE_DEFINITIONS ${uv_defines})\n",
      "set_property(TARGET cmlibuv PROPERTY COMPILE_DEFINITIONS ${uv_defines})\ntarget_compile_options(cmlibuv PRIVATE ${uv_ossys_options})\n")
# libuv: posix_spawn without the vfork probe, and its chdir action by name.
patch("Utilities/cmlibuv/src/unix/process.c", '''  posix_spawn_fncs.file_actions.addchdir =
    dlsym(RTLD_DEFAULT, "posix_spawn_file_actions_addchdir");''',
      '''#ifdef __ossys__
  posix_spawn_fncs.file_actions.addchdir = posix_spawn_file_actions_addchdir_np;
#else
  posix_spawn_fncs.file_actions.addchdir =
    dlsym(RTLD_DEFAULT, "posix_spawn_file_actions_addchdir");''')
patch("Utilities/cmlibuv/src/unix/process.c", '''      dlsym(RTLD_DEFAULT, "posix_spawn_file_actions_addchdir_np");
''', '''      dlsym(RTLD_DEFAULT, "posix_spawn_file_actions_addchdir_np");
#endif
''')
# uname -m for the processor (wasm32), as on Linux; other systems ask uname -p, which says "unknown".
patch("Modules/CMakeDetermineSystem.cmake", 'MATCHES "Linux|CYGWIN.*|MSYS.*|^GNU$|Android"', 'MATCHES "Linux|CYGWIN.*|MSYS.*|^GNU$|Android|^ossys$"')
# Ninja is the default generator.
patch("Source/cmake.cxx", '''#else
  return std::unique_ptr<cmGlobalGenerator>(
    cm::make_unique<cmGlobalUnixMakefileGenerator3>(this));
#endif''', '''#elif defined(__ossys__)
  return std::unique_ptr<cmGlobalGenerator>(
    cm::make_unique<cmGlobalNinjaGenerator>(this));
#else
  return std::unique_ptr<cmGlobalGenerator>(
    cm::make_unique<cmGlobalUnixMakefileGenerator3>(this));
#endif''')
PY
  grep -q '"cmGlobalNinjaGenerator.h"' "$src/Source/cmake.cxx" || { echo "port: cmake: cmake.cxx no longer includes the Ninja generator" >&2; exit 1; }
  cp "$here/ossys.cmake" "$src/Modules/Platform/ossys.cmake"
fi

build="$ports/cmake-build"
mkdir -p "$build"
cat > "$build/ossys.cmake" <<EOF
# Written by toolchains/ports/cmake/build.sh: OSSys as the target of CMake's own build.
set(CMAKE_SYSTEM_NAME Linux)
set(CMAKE_SYSTEM_PROCESSOR wasm32)
set(CMAKE_C_COMPILER "$CC")
set(CMAKE_CXX_COMPILER "$repo/toolchains/musl/ossys-c++")
set(CMAKE_AR "$AR")
set(CMAKE_RANLIB "$RANLIB")
set(CMAKE_FIND_ROOT_PATH "$repo/.cache/sysroot-threads")
set(CMAKE_FIND_ROOT_PATH_MODE_PROGRAM NEVER)
set(CMAKE_FIND_ROOT_PATH_MODE_LIBRARY ONLY)
set(CMAKE_FIND_ROOT_PATH_MODE_INCLUDE ONLY)
set(CMAKE_FIND_ROOT_PATH_MODE_PACKAGE ONLY)
set(OSSYS ON)
EOF
# The C library has no kernel headers: cmSystemTools.cxx wants <linux/fs.h> for one ioctl (whether a
# directory folds case), which OSSys answers with ENOTTY, so CMake takes it as case-sensitive.
mkdir -p "$build/stub/linux"
printf '%s\n' '/* toolchains/ports/cmake/build.sh: the one name CMake takes from <linux/fs.h>. */' '#include <sys/ioctl.h>' "#define FS_IOC_GETFLAGS _IOR('f', 1, long)" > "$build/stub/linux/fs.h"
export OSSYS_CC_THREADS=1 OSSYS_CXX_EXCEPTIONS=1 OSSYS_CC_NOASYNCIFY=1
if [ ! -f "$build/build.ninja" ] || [ "$here/build.sh" -nt "$build/build.ninja" ]; then
  rm -rf "$build/CMakeCache.txt" "$build/CMakeFiles"
  quietly "$build/configure.log" cmake -S "$src" -B "$build" -G Ninja -DCMAKE_TOOLCHAIN_FILE="$build/ossys.cmake" \
    -DCMAKE_BUILD_TYPE=Release -DCMAKE_SKIP_RPATH=ON -DBUILD_TESTING=OFF \
    -DCMAKE_C_FLAGS="-pthread -w" -DCMAKE_CXX_FLAGS="-pthread -fexceptions -w -I$build/stub" \
    -DCMAKE_C_FLAGS_RELEASE="-O2 -DNDEBUG" -DCMAKE_CXX_FLAGS_RELEASE="-O2 -DNDEBUG" \
    -DCMAKE_EXE_LINKER_FLAGS="-pthread -fexceptions -Wl,--strip-all" \
    -DCMAKE_USE_SYSTEM_LIBRARIES=OFF -DCMAKE_USE_OPENSSL=OFF -DBUILD_CursesDialog=OFF -DBUILD_QtDialog=OFF \
    -DCMake_ENABLE_DEBUGGER=OFF -DCMake_BUILD_LTO=OFF -DCMAKE_INSTALL_PREFIX=/usr \
    -DCMAKE_DOC_DIR=share/doc/cmake -DCMAKE_DATA_DIR="share/cmake-$series"
fi
rm -f "$build/bin/cmake"
quietly "$build/build.log" nice ninja -C "$build" -j"$jobs" cmake

# --- Stage the program and its data as the image has them. ---
data="$out/usr/share/cmake-$series"
rm -rf "$data" "$out/usr/share/doc/cmake"
# wasm-opt -Os, as the LLVM port's package step does: 13.8 MB to 11.4 (served 3.8 to 3.6), in about a minute.
binaryen="${BINARYEN_PATH:-$repo/.cache/toolchains/binaryen}"
nice "$binaryen/bin/wasm-opt" --enable-bulk-memory --enable-bulk-memory-opt --enable-nontrapping-float-to-int --enable-sign-ext \
  --enable-mutable-globals --enable-multivalue --enable-reference-types --enable-call-indirect-overlong --enable-threads \
  --enable-exception-handling -Os "$build/bin/cmake" -o "$build/cmake.opt"
install -D -m 755 "$build/cmake.opt" "$out/usr/bin/cmake"
mkdir -p "$data"
cp -r "$src/Modules" "$src/Templates" "$data/"
# (The modules' own documentation is only for `cmake --help-module`, which has no Help here: it stays,
# being in the same files.)
mkdir -p "$out/usr/share/doc/cmake"
cp "$src/LICENSE.rst" "$out/usr/share/doc/cmake/"
for lib in "$src"/Utilities/cm{libuv,curl,libarchive,jsoncpp,expat,zlib,zstd,liblzma,bzip2,librhash,nghttp2}; do
  for f in COPYING COPYING.txt LICENSE LICENSE.txt LICENSE.md; do
    [ -f "$lib/$f" ] && { cp "$lib/$f" "$out/usr/share/doc/cmake/$(basename "$lib")-$f"; break; }
  done
done
mark_built cmake
echo "port: cmake $version: program $(( $(stat -c %s "$out/usr/bin/cmake") / 1024 )) KiB, data $(du -sk "$data" | cut -f1) KiB in $(find "$data" -type f | wc -l) files"
