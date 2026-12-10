#!/usr/bin/env bash
# SDL2_ttf 2.24.0, TrueType and OpenType text drawn into SDL surfaces, as a static library.
# Unpatched. Licence: zlib (LICENSE.txt).
#
# Over the SDL port (toolchains/ports/sdl2) and the FreeType port, not the copies of FreeType and
# HarfBuzz the release carries; HarfBuzz is off (no complex-script shaping: each character is its
# glyph, as before SDL2_ttf 2.20). Threads only, as SDL is: built with ossys-cc -pthread into
# .cache/ports/dev-threads, its header beside SDL's (include/SDL2). Nothing in the image.
# A program links -lSDL2_ttf -lfreetype -lpng16 -lz -lSDL2 -lm.
source "$(dirname "$0")/../lib.sh"
export OSSYS_CC_THREADS=1
dev="$ports/dev-threads" version=2.24.0
up_to_date sdl2-ttf "$repo/.cache/sysroot-threads/.built-from" "$(port sdl2)/build.sh" "$(port freetype)/build.sh" \
  && [ -f "$dev/lib/libSDL2_ttf.a" ] && exit 0
[ -f "$dev/lib/libSDL2.a" ] || { echo "port: sdl2-ttf needs the sdl2 port built first" >&2; exit 1; }
[ -f "$dev/lib/libfreetype.a" ] || { echo "port: sdl2-ttf needs the freetype port built first" >&2; exit 1; }

src="$(fetch "https://github.com/libsdl-org/SDL_ttf/releases/download/release-$version/SDL2_ttf-$version.tar.gz" 0b2bf1e7b6568adbdbc9bb924643f79d9dedafe061fa1ed687d1d9ac4e453bfd)"
cd "$src"
# (lib.sh keeps pkg-config from ports: the *_CFLAGS and *_LIBS stand for what it would say.)
quietly configure.log ./configure "${host_args[@]}" --prefix="$dev" --enable-static --disable-shared \
  --disable-freetype-builtin --disable-harfbuzz --disable-harfbuzz-builtin \
  --with-sdl-prefix="$dev" SDL_CFLAGS="-I$dev/include/SDL2 -D_REENTRANT" SDL_LIBS="-L$dev/lib -lSDL2 -lm" \
  FT2_CFLAGS="-I$dev/include/freetype2" FT2_LIBS="-L$dev/lib -lfreetype -lpng16 -lz" \
  CFLAGS="-O2 -pthread" LDFLAGS="-pthread"
# (Without SDL in the archive: configure wrote its libSDL2.a into the link, and libtool would copy it in.)
quietly build.log nice make -j4 SDL_LIBS= LIBS= libSDL2_ttf.la
quietly install.log make install-libLTLIBRARIES install-libSDL2_ttfincludeHEADERS install-pkgconfigDATA
mark_built sdl2-ttf
echo "port: SDL2_ttf $version (threads) -> $(( $(stat -c %s "$dev/lib/libSDL2_ttf.a") / 1024 )) KiB"
