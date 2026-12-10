#!/usr/bin/env bash
# SDL2_image 2.8.12, image files to SDL surfaces, as a static library. Unpatched. Licence: zlib
# (LICENSE.txt).
#
# Over the SDL port (toolchains/ports/sdl2), threads only as it is: built with ossys-cc -pthread
# into .cache/ports/dev-threads, its header beside SDL's (include/SDL2). Nothing in the image.
#
# Only what is built in: PNG and JPEG by stb_image (and saving them by miniz and tiny_jpeg), BMP,
# ICO and CUR, GIF, LBM, PCX, PNM, QOI, SVG (nanosvg), TGA, XCF, XPM and XV. Nothing is loaded at
# run time (no shared libraries here). Left out: AVIF, JPEG XL, TIFF and WebP, which need libraries
# of their own. A program links -lSDL2_image -lSDL2 -lm.
source "$(dirname "$0")/../lib.sh"
export OSSYS_CC_THREADS=1
dev="$ports/dev-threads" version=2.8.12
up_to_date sdl2-image "$repo/.cache/sysroot-threads/.built-from" "$(port sdl2)/build.sh" && [ -f "$dev/lib/libSDL2_image.a" ] && exit 0
[ -f "$dev/lib/libSDL2.a" ] || { echo "port: sdl2-image needs the sdl2 port built first" >&2; exit 1; }

src="$(fetch "https://github.com/libsdl-org/SDL_image/releases/download/release-$version/SDL2_image-$version.tar.gz" 393f5efb50536ec13ca4f4affb69cc9966d3c3f969e6c5e701faddf9f9785381)"
cd "$src"
# (No pkg-config for OSSys's libraries: SDL_CFLAGS and SDL_LIBS stand for what it would say.)
quietly configure.log ./configure "${host_args[@]}" --prefix="$dev" --enable-static --disable-shared \
  --enable-stb-image --enable-bmp --enable-gif --enable-jpg --disable-jpg-shared --enable-save-jpg --enable-lbm --enable-pcx \
  --enable-png --disable-png-shared --enable-save-png --enable-pnm --enable-svg --enable-tga --enable-xcf --enable-xpm --enable-xv --enable-qoi \
  --disable-avif --disable-jxl --disable-tif --disable-webp --disable-tests --disable-installed-tests \
  --with-sdl-prefix="$dev" SDL_CFLAGS="-I$dev/include/SDL2 -D_REENTRANT" SDL_LIBS="-L$dev/lib -lSDL2 -lm" \
  CFLAGS="-O2 -pthread" LDFLAGS="-pthread"
grep -q -- "-DUSE_STBIMAGE" Makefile || { echo "port: sdl2-image: configure did not choose stb_image" >&2; exit 1; }
# (Without SDL in the archive: configure wrote its libSDL2.a into the link, and libtool would copy it in.)
quietly build.log nice make -j4 SDL_LIBS= LIBS= libSDL2_image.la
quietly install.log make install-libLTLIBRARIES install-libSDL2_imageincludeHEADERS install-pkgconfigDATA
mark_built sdl2-image
echo "port: SDL2_image $version (threads) -> $(( $(stat -c %s "$dev/lib/libSDL2_image.a") / 1024 )) KiB"
