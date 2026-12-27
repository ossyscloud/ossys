#!/usr/bin/env bash
# LibTIFF 4.7.1, the TIFF reader and writer, as a static library for GIMP (components/ossys-graphics, whose recipe
# runs this; not listed in ports.json). Unpatched. Licence: the libtiff licence (LICENSE.md), of the MIT kind.
#
# Threads, and the flavour for programs built with ossys-cc -ossys-sjlj (as GIMP is: no Asyncify): its JPEG coding
# calls setjmp, so every file is compiled with the option, and the library goes beside the other flavoured ones
# (toolchains/ports/sjlj-libs, which this runs first) in .cache/ports/dev-threads-sjlj/lib; its headers and
# libtiff-4.pc are under .cache/ports/dev-threads, as an ordinary flavour's would be, were there one. Over the
# threaded zlib, liblzma and libjpeg (toolchains/ports/libjpeg-threads): so Deflate, LZMA, JPEG, LZW, PackBits and
# the fax codings; no WebP, Zstandard, JBIG, LERC or libdeflate. No C++ interface, tools, tests or documents.
# Nothing of it goes in the image but its licence.
source "$(dirname "$0")/../lib.sh"
"$(port libjpeg-threads)/build.sh"
"$(port sjlj-libs)/build.sh"
export OSSYS_CC_THREADS=1
dev="$ports/dev-threads" to="$ports/dev-threads-sjlj" version=4.7.1
up_to_date libtiff "$repo/.cache/sysroot-threads/.built-from" "$ports/.libjpeg-threads.built" "$ports/.sjlj-libs.built" && [ -f "$to/lib/libtiff.a" ] && exit 0
for need in libz.a liblzma.a libjpeg.a; do
  [ -f "$dev/lib/$need" ] || { echo "port: libtiff needs $dev/lib/$need" >&2; exit 1; }
done

src="$(fetch "https://download.osgeo.org/libtiff/tiff-$version.tar.xz" b92017489bdc1db3a4c97191aa4b75366673cb746de0dce5d7a749d5954681ba)"
cd "$src"
quietly configure.log ./configure "${host_args[@]}" --prefix="$dev" --enable-static --disable-shared \
  --disable-tools --disable-tests --disable-contrib --disable-docs --disable-cxx --disable-webp --disable-zstd --disable-lerc \
  --disable-jbig --disable-libdeflate --disable-opengl --disable-sphinx \
  --with-zlib-include-dir="$dev/include" --with-zlib-lib-dir="$dev/lib" --with-jpeg-include-dir="$dev/include" --with-jpeg-lib-dir="$dev/lib" \
  --with-lzma-include-dir="$dev/include" --with-lzma-lib-dir="$dev/lib" CFLAGS="-O2 -pthread -ossys-sjlj"
grep -q '^#define JPEG_SUPPORT 1' libtiff/tiffconf.h && grep -q '^#define LZMA_SUPPORT 1' libtiff/tif_config.h \
  || { echo "port: libtiff: configure left out JPEG or LZMA" >&2; exit 1; }
quietly build.log make -j4 -C libtiff libtiff.la
install -D -m 644 libtiff/.libs/libtiff.a "$to/lib/libtiff.a"
install -D -m 644 -t "$dev/include" libtiff/tiff.h libtiff/tiffio.h libtiff/tiffvers.h libtiff/tiffconf.h
install -D -m 644 libtiff-4.pc "$dev/lib/pkgconfig/libtiff-4.pc"
mark_built libtiff
echo "port: libtiff $version (threads, -ossys-sjlj) -> $(( $(stat -c %s "$to/lib/libtiff.a") / 1024 )) KiB"
