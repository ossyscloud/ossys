#!/usr/bin/env bash
# json-c 0.18, a JSON reader and writer in C, as a static library for libmypaint (whose recipe runs this; not
# listed in ports.json). Unpatched. Licence: MIT (COPYING).
#
# Threads, as the programs it is linked into are: a cross build by its own CMake with ossys-cc -pthread, installed
# under .cache/ports/dev-threads (libjson-c.a, include/json-c, json-c.pc). No tests, documents or apps. Nothing of
# it goes in the image but its licence.
source "$(dirname "$0")/../lib.sh"
export OSSYS_CC_THREADS=1
dev="$ports/dev-threads" version=0.18
up_to_date json-c "$repo/.cache/sysroot-threads/.built-from" && [ -f "$dev/lib/libjson-c.a" ] && exit 0
command -v cmake >/dev/null && command -v ninja >/dev/null || { echo "port: json-c: needs cmake and ninja (scripts/setup-dev.sh installs them)" >&2; exit 1; }

src="$(fetch "https://s3.amazonaws.com/json-c_releases/releases/json-c-$version.tar.gz" 876ab046479166b869afc6896d288183bbc0e5843f141200c677b3e8dfb11724)"
cd "$src"
cat > ossys.cmake <<EOT
# Written by toolchains/ports/json-c/build.sh: OSSys as CMake's target.
set(CMAKE_SYSTEM_NAME Linux)
set(CMAKE_SYSTEM_PROCESSOR wasm32)
set(CMAKE_C_COMPILER "$CC")
set(CMAKE_AR "$AR")
set(CMAKE_RANLIB "$RANLIB")
set(CMAKE_FIND_ROOT_PATH "$dev")
set(CMAKE_FIND_ROOT_PATH_MODE_PROGRAM NEVER)
set(CMAKE_FIND_ROOT_PATH_MODE_LIBRARY ONLY)
set(CMAKE_FIND_ROOT_PATH_MODE_INCLUDE ONLY)
EOT
# Built twice: JSON-GLib, which GIMP is also linked with, has globals of json-c's names (json_object_equal,
# json_object_get_type), so every global of json-c is renamed with a prefix (json_object_new to jsonc_json_object_new)
# by a header written from what a first build defines and given to every file of the second; it is installed as
# json-c/ossys-rename.h, and json-c.pc's Cflags give it to whatever is compiled against the library.
: > ossys-rename.h
for pass in learn rename; do
  rm -rf _ossys
  OSSYS_CC_NOPOLL=1 quietly configure.log cmake -S . -B _ossys -G Ninja -DCMAKE_TOOLCHAIN_FILE="$PWD/ossys.cmake" -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_C_FLAGS="-pthread -w -include $PWD/ossys-rename.h" -DCMAKE_INSTALL_PREFIX="$dev" -DCMAKE_INSTALL_LIBDIR=lib -DBUILD_SHARED_LIBS=OFF -DBUILD_STATIC_LIBS=ON \
    -DBUILD_TESTING=OFF -DBUILD_APPS=OFF -DDISABLE_WERROR=ON -DENABLE_THREADING=ON -DDISABLE_EXTRA_LIBS=ON
  quietly build.log nice ninja -C _ossys -j 4 json-c
  [ "$pass" = rename ] || {
    echo "/* Written by OSSys's recipe for json-c (toolchains/ports/json-c): json-c's globals, renamed apart from JSON-GLib's. */"
    "$WASI_SDK_PATH/bin/llvm-nm" --defined-only --extern-only _ossys/libjson-c.a | awk 'NF == 3 { print $3 }' | sort -u | sed 's/^\(.*\)$/#define \1 jsonc_\1/'
  } > ossys-rename.h
done
grep -q '^#define json_object_equal jsonc_json_object_equal$' ossys-rename.h || { echo "port: json-c: its globals are not as expected" >&2; exit 1; }
quietly install.log cmake --install _ossys
[ -f "$dev/lib/libjson-c.a" ] && [ -f "$dev/lib/pkgconfig/json-c.pc" ] || { echo "port: json-c: was not installed" >&2; exit 1; }
install -m 644 ossys-rename.h "$dev/include/json-c/ossys-rename.h"
sed -i "s|^Cflags: \(.*\)$|Cflags: \1 -include $dev/include/json-c/ossys-rename.h|" "$dev/lib/pkgconfig/json-c.pc"
mark_built json-c
echo "port: json-c $version (threads) -> $(( $(stat -c %s "$dev/lib/libjson-c.a") / 1024 )) KiB"
