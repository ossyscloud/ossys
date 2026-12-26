#!/usr/bin/env bash
# iir1 1.11.1, Bernd Porr's library of IIR filters (Butterworth, Chebyshev, RBJ biquads), as a static
# C++ library for DOSBox Staging's mixer (components/ossys-dos). Unpatched. Licence: MIT (COPYING).
#
# Threads and C++ exceptions, as DOSBox is built (the library throws std::invalid_argument on a bad
# filter order): compiled with ossys-c++ -pthread -fexceptions and installed under
# .cache/ports/dev-threads with a CMake package of our own (iir::iir_static, what find_package(iir)
# gives), since iir1's own CMakeLists always builds a shared library too, which ossys-c++ does not make.
# The eight sources are compiled directly. Nothing of it goes in the image. Test: test/iir.cpp, built
# here into .cache/programs/iir1 and run by packages/personalities/test/ports.test.ts.
source "$(dirname "$0")/../lib.sh"
here="$(port iir1)"
OSSYS_PORT_THREADS=1 "$(port libcxx)/build.sh"
export OSSYS_CC_THREADS=1 OSSYS_CXX_EXCEPTIONS=1
dev="$ports/dev-threads" version=1.11.1
tests="$repo/.cache/programs/iir1"
up_to_date iir1 "$repo/.cache/sysroot-threads/.built-from" "$here/test/iir.cpp" && [ -f "$dev/lib/libiir_static.a" ] && [ -f "$tests/iir.wasm" ] && exit 0

src="$(fetch "https://github.com/berndporr/iir1/archive/refs/tags/$version.tar.gz" ee3ffd1c8b7d406cd5610d537a9e033d93e00f5db208ea0341f0dbd0472e486a)"
cd "$src"
cxx="$repo/toolchains/musl/ossys-c++"
mkdir -p obj
for f in Biquad Butterworth Cascade ChebyshevI ChebyshevII Custom PoleFilter RBJ; do
  "$cxx" -pthread -fexceptions -std=c++17 -O2 -I. -Iiir -c "iir/$f.cpp" -o "obj/$f.o"
done
rm -f "$dev/lib/libiir_static.a"
"$AR" rcs "$dev/lib/libiir_static.a" obj/*.o
install -D -m 644 Iir.h "$dev/include/Iir.h"
mkdir -p "$dev/include/iir"
install -m 644 iir/*.h "$dev/include/iir/"
mkdir -p "$dev/lib/cmake/iir"
cat > "$dev/lib/cmake/iir/iirConfig.cmake" <<EOF
# Written by toolchains/ports/iir1/build.sh: iir1 $version as find_package(iir) gives it, the static library only.
if(NOT TARGET iir::iir_static)
  add_library(iir::iir_static STATIC IMPORTED)
  set_target_properties(iir::iir_static PROPERTIES
    IMPORTED_LOCATION "$dev/lib/libiir_static.a"
    INTERFACE_INCLUDE_DIRECTORIES "$dev/include")
endif()
set(iir_FOUND TRUE)
EOF
printf 'set(PACKAGE_VERSION "%s")\nset(PACKAGE_VERSION_COMPATIBLE TRUE)\n' "$version" > "$dev/lib/cmake/iir/iirConfigVersion.cmake"

# The test: a Butterworth low-pass filter run over a tone, its output checked against its input's level.
mkdir -p "$tests"
"$cxx" -pthread -fexceptions -std=c++17 -O2 -I"$dev/include" "$here/test/iir.cpp" -L"$dev/lib" -liir_static -o "$tests/iir.wasm"
mark_built iir1
echo "port: iir1 $version (threads, exceptions) -> $(( $(stat -c %s "$dev/lib/libiir_static.a") / 1024 )) KiB"
