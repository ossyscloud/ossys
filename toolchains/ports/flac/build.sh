#!/usr/bin/env bash
# libFLAC 1.5.0, the decoder (and encoder) of the Free Lossless Audio Codec, as a static library for programs that
# play FLAC sound: ScummVM (components/ossys-games) is the first. Unpatched. Licence: BSD-3-Clause, Xiph.Org's
# (COPYING.Xiph); the release's command line programs and its plugins, which are under the GPL, are not built.
#
# Threads only, as SDL is: built with ossys-cc -pthread into .cache/ports/dev-threads. The C library alone: no
# libFLAC++, no programs, no examples, no documentation, and no Ogg FLAC (native FLAC streams only: nothing here
# asks for more, and libogg need not be linked for it). Nothing of it goes in the image unless a program links it.
# No recipe list names it: the recipe of a program that links it runs it.
source "$(dirname "$0")/../lib.sh"
export OSSYS_CC_THREADS=1
dev="$ports/dev-threads" version=1.5.0
up_to_date flac "$repo/.cache/sysroot-threads/.built-from" && [ -f "$dev/lib/libFLAC.a" ] && exit 0

src="$(fetch "https://github.com/xiph/flac/releases/download/$version/flac-$version.tar.xz" f2c1c76592a82ffff8413ba3c4a1299b6c7ab06c734dee03fd88630485c2b920)"
cd "$src"
quietly configure.log ./configure "${host_args[@]}" --prefix="$dev" --enable-static --disable-shared --disable-ogg --disable-cpplibs --disable-programs \
  --disable-examples --disable-doxygen-docs --disable-thorough-tests --disable-asm-optimizations --disable-stack-smash-protection --disable-fortify-source CFLAGS="-O2 -pthread"
quietly build.log nice make -j4 -C src/libFLAC libFLAC.la
quietly install.log make -C src/libFLAC install-libLTLIBRARIES install-pkgconfigDATA
quietly install-headers.log make -C include/FLAC install
mark_built flac
echo "port: flac $version (libFLAC, threads) -> $(( $(stat -c %s "$dev/lib/libFLAC.a") / 1024 )) KiB"
