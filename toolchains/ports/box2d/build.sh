#!/usr/bin/env bash
# Box2D 2.4.2, Erin Catto's 2D rigid-body physics library (C++), as a static library. Unpatched.
# Licence: MIT (LICENSE). Used by Mechanism (toolchains/ports/mechanism).
#
# Why 2.4 and not 3.x: the 3.x releases (C, 3.1.1 and 3.2.0) have no pulley joint and no gear joint,
# both of which Mechanism's parts are built on; 2.4.2 is the last release of the C++ line that has them.
#
# Threads only, as SDL is: built with ossys-c++ -pthread into .cache/ports/dev-threads (libbox2d.a and
# include/box2d). Box2D itself starts no threads and throws no exceptions. No SIMD (none is used anywhere
# in OSSys). -ffp-contract=off, as Box2D's own build has, so that results do not depend on fused
# multiply-adds. No CMake: the library is its sources compiled one by one. Nothing of it goes in the image.
source "$(dirname "$0")/../lib.sh"
export OSSYS_CC_THREADS=1
CXX="$repo/toolchains/musl/ossys-c++"
dev="$ports/dev-threads" version=2.4.2
up_to_date box2d "$repo/.cache/sysroot-threads/.built-from" && [ -f "$dev/lib/libbox2d.a" ] && exit 0

# The release is GitHub's archive of the tag, so it is fetched under a name of its own.
url="https://github.com/erincatto/box2d/archive/refs/tags/v$version.tar.gz"
file="$ports/box2d-$version.tar.gz" src="$ports/box2d-$version"
[ -f "$file" ] || curl -fsSL -o "$file" "$url"
echo "85b9b104d256c985e6e244b4227d447897fac429071cc114e5cc819dae848852  $file" | sha256sum -c - >/dev/null
rm -rf "$src" && mkdir -p "$src" && tar -xzf "$file" -C "$src" --strip-components=1
cd "$src/src"

objects=()
for f in $(find collision common dynamics rope -name '*.cpp' | sort); do
  o="${f%.cpp}.o"
  quietly "${f%.cpp}.log" nice "$CXX" -O2 -pthread -std=c++11 -DNDEBUG -ffp-contract=off -I"$src/include" -I"$src/src" -c "$f" -o "$o"
  objects+=("$o")
done
mkdir -p "$dev/lib" "$dev/include"
rm -f "$dev/lib/libbox2d.a"
"$AR" rcs "$dev/lib/libbox2d.a" "${objects[@]}"
rm -rf "$dev/include/box2d" && cp -r "$src/include/box2d" "$dev/include/box2d"
install -D -m 644 "$src/LICENSE" "$dev/share/doc/box2d/LICENSE"
mark_built box2d
echo "port: box2d $version (threads) -> $(( $(stat -c %s "$dev/lib/libbox2d.a") / 1024 )) KiB"
