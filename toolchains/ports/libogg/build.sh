#!/usr/bin/env bash
# libogg 1.3.6, the Ogg container, as a static library for libvorbis and SDL2_mixer (Ogg Vorbis
# music and sounds in games). Unpatched. Licence: BSD-3-Clause (COPYING).
#
# Threads only, as SDL is (toolchains/ports/sdl2): built with ossys-cc -pthread and installed
# under .cache/ports/dev-threads, beside SDL, with the other helper libraries of games
# (toolchains/ports/sdl2-libs). Nothing of it goes in the image.
source "$(dirname "$0")/../lib.sh"
export OSSYS_CC_THREADS=1
dev="$ports/dev-threads" version=1.3.6
up_to_date libogg "$repo/.cache/sysroot-threads/.built-from" && [ -f "$dev/lib/libogg.a" ] && exit 0

src="$(fetch "https://github.com/xiph/ogg/releases/download/v$version/libogg-$version.tar.gz" 83e6704730683d004d20e21b8f7f55dcb3383cdf84c0daedf30bde175f774638)"
cd "$src"
quietly configure.log ./configure "${host_args[@]}" --prefix="$dev" --enable-static --disable-shared CFLAGS="-O2 -pthread"
quietly build.log nice make -j4 -C src libogg.la
quietly install.log make -C src install
quietly install-headers.log make -C include install
install -D -m 644 ogg.pc "$dev/lib/pkgconfig/ogg.pc"
mark_built libogg
echo "port: libogg $version (threads) -> $(( $(stat -c %s "$dev/lib/libogg.a") / 1024 )) KiB"
