#!/usr/bin/env bash
# Ninja 1.13.2, installed as /usr/bin/ninja. Apache-2.0 (its COPYING is shipped in
# /usr/share/doc/ninja).
#
# Built by its own CMake as a cross build, with the build machine's cmake and ninja and a toolchain
# file naming ossys-c++ (as components/ossys-games/ports/openttd). C++ without exceptions or threads. Ninja
# starts each command by posix_spawn (with POSIX_SPAWN_SETSIGMASK and SETSIGDEF, and a process group
# of its own unless the pool is "console"), which the kernel does: it never forks, so it is
# built without Asyncify. It waits for its children's pipes with ppoll. -j defaults to the processor
# count plus two (sysconf, then the cgroup limits in /proc/self/cgroup, which OSSys has not: ignored).
source "$(dirname "$0")/../lib.sh"
"$(port libcxx)/build.sh"
version=1.13.2
up_to_date ninja && [ -x "$out/usr/bin/ninja" ] && exit 0
command -v cmake >/dev/null && command -v ninja >/dev/null || { echo "port: ninja: needs cmake and ninja (scripts/setup-dev.sh installs them)" >&2; exit 1; }

file="$ports/ninja-$version.tar.gz"
[ -f "$file" ] || curl -fsSL -o "$file" "https://github.com/ninja-build/ninja/archive/refs/tags/v$version.tar.gz"
src="$(fetch "file://$file" 974d6b2f4eeefa25625d34da3cb36bdcebe7fbce40f4c16ac0835fd1c0cbae17)"
build="$ports/ninja-build"
rm -rf "$build" && mkdir -p "$build"
cat > "$build/ossys.cmake" <<TOOLCHAIN
set(CMAKE_SYSTEM_NAME Linux)
set(CMAKE_SYSTEM_PROCESSOR wasm32)
set(CMAKE_C_COMPILER "$CC")
set(CMAKE_CXX_COMPILER "$repo/toolchains/musl/ossys-c++")
set(CMAKE_AR "$AR")
set(CMAKE_RANLIB "$RANLIB")
set(CMAKE_FIND_ROOT_PATH_MODE_PROGRAM NEVER)
TOOLCHAIN
export OSSYS_CC_NOASYNCIFY=1
quietly "$build/configure.log" cmake -S "$src" -B "$build" -G Ninja -DCMAKE_TOOLCHAIN_FILE="$build/ossys.cmake" \
  -DCMAKE_BUILD_TYPE=Release -DCMAKE_SKIP_RPATH=ON -DBUILD_TESTING=OFF -DNINJA_BUILD_BINARY=ON -DCMAKE_EXE_LINKER_FLAGS="-Wl,--strip-all"
quietly "$build/build.log" nice ninja -C "$build" -j4 ninja
install -D -m 755 "$build/ninja" "$out/usr/bin/ninja"
install -D -m 644 "$src/COPYING" "$out/usr/share/doc/ninja/COPYING"
mark_built ninja
echo "port: ninja $version: $(( $(stat -c %s "$out/usr/bin/ninja") / 1024 )) KiB"
