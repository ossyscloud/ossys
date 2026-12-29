#!/usr/bin/env bash
# libwebp 1.6.0, the WebP picture format's reader and writer, as static libraries for GIMP (components/ossys-graphics,
# whose recipe runs this; not listed in ports.json). Unpatched. Licence: BSD-3-Clause (COPYING), with the patent
# grant beside it (PATENTS).
#
# All four of its libraries: libwebp (decoder and encoder, with libsharpyuv, which the encoder uses), libwebpdemux and
# libwebpmux (the container: animations, ICC profiles, Exif). Threads. It never calls setjmp, so the ordinary threaded
# flavour, in .cache/ports/dev-threads, serves programs with Asyncify and without. No SIMD (its SSE, AVX and NEON code
# is not for wasm), programs or examples. WebDog builds a decoder of its own from the same release (its recipe says
# how). Nothing of it goes in the image but its licence, with GIMP.
source "$(dirname "$0")/../lib.sh"
export OSSYS_CC_THREADS=1
dev="$ports/dev-threads" version=1.6.0
up_to_date libwebp "$repo/.cache/sysroot-threads/.built-from" && [ -f "$dev/lib/libwebpmux.a" ] && exit 0

src="$(fetch "https://storage.googleapis.com/downloads.webmproject.org/releases/webp/libwebp-$version.tar.gz" e4ab7009bf0629fd11982d4c2aa83964cf244cffba7347ecd39019a9e38c4564)"
cd "$src"
quietly configure.log ./configure "${host_args[@]}" --prefix="$dev" --enable-static --disable-shared \
  --enable-threading --enable-libwebpmux --enable-libwebpdemux --disable-libwebpdecoder --disable-libwebpextras \
  --disable-sse4.1 --disable-sse2 --disable-avx2 --disable-neon --disable-gl --disable-sdl --disable-png --disable-jpeg --disable-tiff \
  --disable-gif --disable-wic CFLAGS="-O2 -pthread"
quietly build.log make -j4 -C sharpyuv
quietly build-webp.log make -j4 -C src
quietly install.log make -C sharpyuv install
quietly install-webp.log make -C src install
rm -f "$dev"/lib/lib{sharpyuv,webp,webpdemux,webpmux}.la
mark_built libwebp
echo "port: libwebp $version (threads) -> $(( ($(stat -c %s "$dev"/lib/lib{sharpyuv,webp,webpdemux,webpmux}.a | paste -sd+)) / 1024 )) KiB"
