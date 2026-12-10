#!/usr/bin/env bash
# The Independent JPEG Group's libjpeg, release 10, as a static library for other ports to link
# (nxcomp, the X2Go proxy's library: components/ossys-gnu/ports/nx-libs). Unpatched. Nothing of it goes in
# the image: it is installed under .cache/ports/dev, not .cache/ports/out (no cjpeg, djpeg and the
# rest). IJG's own release rather than libjpeg-turbo, which is built only with CMake (the dev
# container has none) and whose speed is its SIMD code, which WebAssembly would not have.
#
# Licence: the IJG licence (README, "LEGAL ISSUES"): use for any purpose, with an acknowledgement
# in the documentation of a program that uses it ("this software is based in part on the work of
# the Independent JPEG Group"). The configure script is the release's own (autoconf).
source "$(dirname "$0")/../lib.sh"
dev="$ports/dev" name=libjpeg
up_to_date libjpeg && [ -f "$dev/lib/libjpeg.a" ] && exit 0

src="$(fetch https://www.ijg.org/files/jpegsrc.v10.tar.gz 8b9eaa13242690ebd03e1728ab1edf97a81a78ed6e83624d493655f31ac95ab5)"
cd "$src"
quietly configure.log ./configure "${host_args[@]}" --prefix="$dev" --enable-static --disable-shared CFLAGS="-O2"
quietly build.log make -j4 libjpeg.la
install -D -m 644 .libs/libjpeg.a "$dev/lib/libjpeg.a"
install -D -m 644 -t "$dev/include" jpeglib.h jconfig.h jmorecfg.h jerror.h
mark_built "$name"
echo "port: $name 10 -> $(( $(stat -c %s "$dev/lib/libjpeg.a") / 1024 )) KiB"
