#!/usr/bin/env bash
# double-conversion 3.4.0, Google's library that converts IEEE doubles to and from their shortest decimal text,
# as a static C++ library for lib2geom, the geometry library Inkscape carries (components/ossys-graphics, whose
# recipe runs this too; listed in ports.json so that its licence is in every image's list). Unpatched. Licence: BSD-3-Clause (LICENSE).
#
# Threads, as the GTK programs it is linked into are; it throws nothing and is built without exceptions. The eight
# sources are compiled directly (its CMake is not needed for so little) and installed under
# .cache/ports/dev-threads: libdouble-conversion.a and include/double-conversion. Nothing of it goes in the image
# but its licence (the licences recipe: /usr/share/doc/double-conversion).
source "$(dirname "$0")/../lib.sh"
OSSYS_PORT_THREADS=1 "$(port libcxx)/build.sh"
export OSSYS_CC_THREADS=1
dev="$ports/dev-threads" version=3.4.0
up_to_date double-conversion "$repo/.cache/sysroot-threads/.built-from" && [ -f "$dev/lib/libdouble-conversion.a" ] && exit 0

src="$(fetch "https://github.com/google/double-conversion/archive/v$version/double-conversion-$version.tar.gz" 42fd4d980ea86426e457b24bdfa835a6f5ad9517ddb01cdb42b99ab9c8dd5dc9)"
cd "$src"
mkdir -p obj "$dev/lib" "$dev/include/double-conversion"
for f in double-conversion/*.cc; do
  "$repo/toolchains/musl/ossys-c++" -pthread -std=c++17 -O2 -DNDEBUG -I. -c "$f" -o "obj/$(basename "$f" .cc).o"
done
rm -f "$dev/lib/libdouble-conversion.a"
"$AR" rcs "$dev/lib/libdouble-conversion.a" obj/*.o
install -m 644 double-conversion/*.h "$dev/include/double-conversion/"
mark_built double-conversion
echo "port: double-conversion $version (threads) -> $(( $(stat -c %s "$dev/lib/libdouble-conversion.a") / 1024 )) KiB"
