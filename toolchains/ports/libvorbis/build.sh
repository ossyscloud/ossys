#!/usr/bin/env bash
# libvorbis 1.3.7 (libvorbis, libvorbisfile, libvorbisenc), as static libraries for SDL2_mixer's
# Ogg Vorbis music and sounds. Unpatched. Licence: BSD-3-Clause (COPYING).
#
# Threads only, as SDL is: built with ossys-cc -pthread into .cache/ports/dev-threads, over the
# libogg port. Nothing of it goes in the image; no examples or documentation are built.
source "$(dirname "$0")/../lib.sh"
export OSSYS_CC_THREADS=1
dev="$ports/dev-threads" version=1.3.7
up_to_date libvorbis "$repo/.cache/sysroot-threads/.built-from" "$(port libogg)/build.sh" && [ -f "$dev/lib/libvorbisfile.a" ] && exit 0
[ -f "$dev/lib/libogg.a" ] || { echo "port: libvorbis needs the libogg port built first" >&2; exit 1; }

src="$(fetch "https://github.com/xiph/vorbis/releases/download/v$version/libvorbis-$version.tar.gz" 0e982409a9c3fc82ee06e08205b1355e5c6aa4c36bca58146ef399621b0ce5ab)"
cd "$src"
# (lib.sh keeps pkg-config from ports: OGG_CFLAGS and OGG_LIBS stand for what it would say.)
quietly configure.log ./configure "${host_args[@]}" --prefix="$dev" --enable-static --disable-shared --disable-docs --disable-examples \
  --disable-oggtest OGG_CFLAGS="-I$dev/include" OGG_LIBS="-L$dev/lib -logg" CFLAGS="-O2 -pthread"
quietly build.log nice make -j4 -C lib libvorbis.la libvorbisfile.la libvorbisenc.la
quietly install.log make -C lib install-libLTLIBRARIES
quietly install-headers.log make -C include install
install -D -m 644 -t "$dev/lib/pkgconfig" vorbis.pc vorbisfile.pc vorbisenc.pc
mark_built libvorbis
echo "port: libvorbis $version (threads) -> $(( $(stat -c %s "$dev/lib/libvorbis.a") / 1024 )) KiB, vorbisfile $(( $(stat -c %s "$dev/lib/libvorbisfile.a") / 1024 )) KiB, vorbisenc $(( $(stat -c %s "$dev/lib/libvorbisenc.a") / 1024 )) KiB"
