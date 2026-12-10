#!/usr/bin/env bash
# The flavours, for programs built with ossys-cc -ossys-sjlj, of the libraries that call setjmp or longjmp:
# libpng 1.6.59 (its error handling, png.c and pngerror.c) and FreeType 2.15.0 (ftbase's gzip and sfnt's
# PNG glyphs, through libpng). A program built with the option has no Asyncify, so every object in it that
# calls them must be compiled with the option too; the ordinary libraries are not, and stay as they are for
# the programs that fork or keep Asyncify (OpenTTD, nxproxy, ...).
#
#   .cache/ports/dev-sjlj          libpng, unthreaded (the X programs: LinCity under X)
#   .cache/ports/dev-threads-sjlj  libpng and FreeType, threaded (SDL's games: LinCity-NG)
#
# Only the libraries are here (and their headers, which are the ordinary ones'); a program puts the flavour's
# lib directory before the ordinary one (-L.cache/ports/dev-threads-sjlj/lib -L.cache/ports/dev-threads/lib)
# and takes zlib and the rest from the ordinary place. The same tarballs and the same configuration as
# toolchains/ports/libpng and toolchains/ports/freetype (which build zlib and the ordinary flavours first),
# unpacked into a directory of this recipe's own, so a build of those recipes is never disturbed.
source "$(dirname "$0")/../lib.sh"
"$(port libpng)/build.sh"
"$(port freetype)/build.sh"
up_to_date sjlj-libs "$repo/.cache/sysroot-threads/.built-from" "$(port zlib)/build.sh" "$(port libpng)/build.sh" "$(port freetype)/build.sh" \
  && [ -f "$ports/dev-sjlj/lib/libpng16.a" ] && [ -f "$ports/dev-threads-sjlj/lib/libfreetype.a" ] && exit 0
work="$ports/sjlj-libs"

# unpack <url> <sha256> <dir>: as lib.sh's fetch, into a directory named here.
unpack() {
  local file="$ports/$(basename "$1")"
  [ -f "$file" ] || curl -fsSL -o "$file" "$1"
  echo "$2  $file" | sha256sum -c - >/dev/null
  rm -rf "$3" && mkdir -p "$3"
  tar -xf "$file" -C "$3" --strip-components=1
}

# libpng <dev> <flavour dir> [-pthread]: libpng over <dev>'s zlib, into <flavour dir>.
libpng() {
  local dev="$1" to="$2" src="$work/libpng${3:+-threads}"
  unpack https://download.sourceforge.net/libpng/libpng-1.6.59.tar.gz 86a3e4b501f7f50e392c4e456ea158893e9a595b1c63eb88c7bb9f6cf8772dad "$src"
  (cd "$src" && quietly configure.log ./configure "${host_args[@]}" --prefix="$to" --enable-static --disable-shared \
    --disable-hardware-optimizations --disable-tools --without-binconfigs \
    CFLAGS="-O2 -ossys-sjlj ${3:-}" CPPFLAGS="-I$dev/include" LDFLAGS="-L$dev/lib" \
    && quietly build.log nice make -j4 libpng16.la)
  install -D -m 644 "$src/.libs/libpng16.a" "$to/lib/libpng16.a"
  ln -sf libpng16.a "$to/lib/libpng.a"
  install -D -m 644 -t "$to/include" "$src"/png.h "$src"/pngconf.h "$src"/pnglibconf.h
}

rm -rf "$ports/dev-sjlj" "$ports/dev-threads-sjlj"
libpng "$ports/dev" "$ports/dev-sjlj"
OSSYS_CC_THREADS=1 libpng "$ports/dev-threads" "$ports/dev-threads-sjlj" -pthread

# FreeType, threaded, as toolchains/ports/freetype configures it, over the threaded zlib and the libpng above.
dev="$ports/dev-threads" to="$ports/dev-threads-sjlj" src="$work/freetype"
unpack https://download.savannah.gnu.org/releases/freetype/freetype-2.15.0.tar.gz 9186627467a616d9a9e3e574748ac0c45fa77398e6364edef3041a8ba8d92f64 "$src"
(cd "$src" && export OSSYS_CC_THREADS=1 \
  && CC_BUILD=gcc quietly configure.log ./configure "${host_args[@]}" --prefix="$to" --enable-static --disable-shared \
    --with-zlib=yes --with-png=yes --without-bzip2 --without-brotli --without-harfbuzz --without-librsvg \
    ZLIB_CFLAGS="-I$dev/include" ZLIB_LIBS="-L$dev/lib -lz" LIBPNG_CFLAGS="-I$to/include" LIBPNG_LIBS="-L$to/lib -L$dev/lib -lpng16 -lz" \
    CFLAGS="-O2 -pthread -ossys-sjlj" \
  && quietly build.log nice make -j4 \
  && { grep -q "^#define FT_CONFIG_OPTION_USE_PNG" builds/unix/ftoption.h || { echo "port: sjlj-libs: FreeType's configure left out libpng" >&2; exit 1; }; } \
  && quietly install.log make install) || exit 1

# What the flavours are for: no object in them may still call the C library's setjmp or longjmp.
for a in "$ports/dev-sjlj/lib/libpng16.a" "$to/lib/libpng16.a" "$to/lib/libfreetype.a"; do
  if "$WASI_SDK_PATH/bin/llvm-nm" -A "$a" 2>/dev/null | grep -E ' U (_?setjmp|_?longjmp|sigsetjmp|siglongjmp)$'; then
    echo "port: sjlj-libs: $a still calls the C library's setjmp or longjmp" >&2; exit 1
  fi
done
mark_built sjlj-libs
echo "port: sjlj-libs -> libpng $(( $(stat -c %s "$ports/dev-sjlj/lib/libpng16.a") / 1024 )) KiB (unthreaded), $(( $(stat -c %s "$to/lib/libpng16.a") / 1024 )) KiB, FreeType $(( $(stat -c %s "$to/lib/libfreetype.a") / 1024 )) KiB (threads)"
