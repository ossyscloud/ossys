#!/usr/bin/env bash
# Expat 2.7.3, the XML parser, as a static library for Exiv2's XMP reader (components/ossys-graphics, whose recipe
# `exiv2` runs this; not listed in ports.json). Unpatched. Licence: MIT (COPYING).
#
# Threads, as the programs it is linked into are: built with ossys-cc -pthread into .cache/ports/dev-threads
# (libexpat.a, expat.h, expat_external.h, expat_config.h, expat.pc). No xmlwf, examples, tests or documents. Nothing
# of it goes in the image but its licence.
source "$(dirname "$0")/../lib.sh"
export OSSYS_CC_THREADS=1
dev="$ports/dev-threads" version=2.7.3
up_to_date expat "$repo/.cache/sysroot-threads/.built-from" && [ -f "$dev/lib/libexpat.a" ] && exit 0

src="$(fetch "https://github.com/libexpat/libexpat/releases/download/R_${version//./_}/expat-$version.tar.xz" 71df8f40706a7bb0a80a5367079ea75d91da4f8c65c58ec59bcdfbf7decdab9f)"
cd "$src"
quietly configure.log ./configure "${host_args[@]}" --prefix="$dev" --enable-static --disable-shared \
  --without-xmlwf --without-examples --without-tests --without-docbook CFLAGS="-O2 -pthread"
quietly build.log make -j4 -C lib libexpat.la
install -D -m 644 lib/.libs/libexpat.a "$dev/lib/libexpat.a"
install -D -m 644 -t "$dev/include" lib/expat.h lib/expat_external.h expat_config.h
install -D -m 644 expat.pc "$dev/lib/pkgconfig/expat.pc"
mark_built expat
echo "port: expat $version (threads) -> $(( $(stat -c %s "$dev/lib/libexpat.a") / 1024 )) KiB"
