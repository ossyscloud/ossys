#!/usr/bin/env bash
# FreeType 2.15.0, the font renderer (TrueType, OpenType, Type 1, ...), as a static library for
# SDL2_ttf and the games that draw text with it. Unpatched. Licence: the FreeType Project License
# (docs/FTL.TXT, BSD-style with credit), chosen over the GPLv2 alternative it offers.
#
# Threads only, as SDL is: built with ossys-cc -pthread into .cache/ports/dev-threads, over the
# threaded zlib (compressed PCF and SVG-in-OpenType's gzip) and libpng (colour PNG bitmaps in
# fonts) flavours, which this recipe builds first (their recipes with OSSYS_PORT_THREADS=1).
# Without bzip2, Brotli (WOFF2), HarfBuzz and librsvg. Nothing in the image.
#
# FreeType's configure is GNU make's front for builds/unix; it compiles one tool for the build
# machine (apinames), with CC_BUILD.
source "$(dirname "$0")/../lib.sh"
OSSYS_PORT_THREADS=1 "$(port zlib)/build.sh"
OSSYS_PORT_THREADS=1 "$(port libpng)/build.sh"
export OSSYS_CC_THREADS=1
dev="$ports/dev-threads" version=2.15.0
up_to_date freetype "$repo/.cache/sysroot-threads/.built-from" "$(port zlib)/build.sh" "$(port libpng)/build.sh" \
  && [ -f "$dev/lib/libfreetype.a" ] && exit 0

src="$(fetch "https://download.savannah.gnu.org/releases/freetype/freetype-$version.tar.gz" 9186627467a616d9a9e3e574748ac0c45fa77398e6364edef3041a8ba8d92f64)"
cd "$src"
# (lib.sh keeps pkg-config from ports: the *_CFLAGS and *_LIBS stand for what it would say.)
CC_BUILD=gcc quietly configure.log ./configure "${host_args[@]}" --prefix="$dev" --enable-static --disable-shared \
  --with-zlib=yes --with-png=yes --without-bzip2 --without-brotli --without-harfbuzz --without-librsvg \
  ZLIB_CFLAGS="-I$dev/include" ZLIB_LIBS="-L$dev/lib -lz" LIBPNG_CFLAGS="-I$dev/include" LIBPNG_LIBS="-L$dev/lib -lpng16 -lz" \
  CFLAGS="-O2 -pthread"
quietly build.log nice make -j4
# (configure writes the options it chose into builds/unix/ftoption.h.)
grep -q "^#define FT_CONFIG_OPTION_USE_PNG" builds/unix/ftoption.h || { echo "port: freetype: configure left out libpng" >&2; exit 1; }
quietly install.log make install
mark_built freetype
echo "port: freetype $version (threads) -> $(( $(stat -c %s "$dev/lib/libfreetype.a") / 1024 )) KiB"
