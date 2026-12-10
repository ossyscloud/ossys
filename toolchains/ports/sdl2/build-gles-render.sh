#!/usr/bin/env bash
# SDL with its OpenGL ES 2 renderer (SDL_VIDEO_RENDER_OGL_ES2), for measuring against the software renderer:
# .cache/ports/sdl2-gles-render/lib/libSDL2.a. Not in `pnpm ports`; the shipped libSDL2.a (build.sh) is unchanged.
#
# The renderer is three files of SDL's tree (render/SDL_render.c, which lists the renderers, and render/opengles2/);
# they are compiled again with the renderer on, as build.sh compiled them, and put in a copy of the shipped archive.
# With it SDL_CreateRenderer chooses "opengles2" first (on our ES contexts, SDL_ossysopengles.c over
# toolchains/ports/gles); SDL_RENDER_DRIVER=software chooses the software one. Link with -lGLESv2 -lEGL after -lSDL2.
source "$(dirname "$0")/../lib.sh"
"$(port sdl2)/build.sh"
export OSSYS_CC_THREADS=1
dev="$ports/dev-threads" prefix="$ports/sdl2-gles-render"
src="$ports/SDL2-2.32.10"
[ -f "$src/Makefile" ] || { echo "port: sdl2-gles-render: no built SDL tree in $src" >&2; exit 1; }
cd "$src"
extra="$(sed -n 's/^EXTRA_CFLAGS *= *//p' Makefile)"
obj="$prefix/obj"
rm -rf "$prefix" && mkdir -p "$obj" "$prefix/lib"
for f in src/render/SDL_render.c src/render/opengles2/SDL_render_gles2.c src/render/opengles2/SDL_shaders_gles2.c; do
  # shellcheck disable=SC2086
  "$CC" -O2 -pthread $extra -DSDL_VIDEO_RENDER_OGL_ES2=1 -I"$src/include" -I"$src/src" -I"$dev/include" -c "$f" -o "$obj/$(basename "$f" .c).o"
done
cp "$dev/lib/libSDL2.a" "$prefix/lib/libSDL2.a"
"$AR" d "$prefix/lib/libSDL2.a" SDL_render.o SDL_render_gles2.o SDL_shaders_gles2.o
"$AR" rcs "$prefix/lib/libSDL2.a" "$obj"/*.o
rm -rf "$obj"
echo "port: sdl2-gles-render -> $prefix/lib/libSDL2.a"
