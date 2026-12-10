#!/usr/bin/env bash
# SDL2_gfx 1.0.4: drawing primitives (lines, circles, polygons, anti-aliased), rotozoom, a frame
# rate manager and image filters on SDL2 surfaces and renderers, as a static library. Unpatched.
# Licence: zlib (COPYING).
#
# Over the SDL port (toolchains/ports/sdl2), threads only as it is: built with ossys-cc -pthread
# into .cache/ports/dev-threads, its header beside SDL's (include/SDL2). Nothing in the image.
#
# Its configure script is from 2013 and does not know wasm32, so the four sources are compiled
# here directly, as its Makefile would, without the MMX code (USE_MMX unset).
source "$(dirname "$0")/../lib.sh"
export OSSYS_CC_THREADS=1
dev="$ports/dev-threads" version=1.0.4
up_to_date sdl2-gfx "$repo/.cache/sysroot-threads/.built-from" "$(port sdl2)/build.sh" && [ -f "$dev/lib/libSDL2_gfx.a" ] && exit 0
[ -f "$dev/lib/libSDL2.a" ] || { echo "port: sdl2-gfx needs the sdl2 port built first" >&2; exit 1; }

src="$(fetch "https://downloads.sourceforge.net/project/sdl2gfx/SDL2_gfx-$version.tar.gz" 63e0e01addedc9df2f85b93a248f06e8a04affa014a835c2ea34bfe34e576262)"
cd "$src"
objects=()
for f in SDL2_framerate SDL2_gfxPrimitives SDL2_imageFilter SDL2_rotozoom; do
  quietly "$f.log" nice "$CC" -O2 -pthread -I"$dev/include/SDL2" -c "$f.c" -o "$f.o"
  objects+=("$f.o")
done
rm -f "$dev/lib/libSDL2_gfx.a"
"$AR" rcs "$dev/lib/libSDL2_gfx.a" "${objects[@]}"
install -D -m 644 -t "$dev/include/SDL2" SDL2_framerate.h SDL2_gfxPrimitives.h SDL2_gfxPrimitives_font.h SDL2_imageFilter.h SDL2_rotozoom.h
mark_built sdl2-gfx
echo "port: SDL2_gfx $version (threads) -> $(( $(stat -c %s "$dev/lib/libSDL2_gfx.a") / 1024 )) KiB"
