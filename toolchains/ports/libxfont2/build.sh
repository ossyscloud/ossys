#!/usr/bin/env bash
# libXfont2 2.0.10: the X server's font library, static. Unpatched. Built without FreeType and bzip2
# and without the font-server client (xfs): it reads PCF and BDF bitmap fonts, gzip-compressed
# through zlib, and has the built-in "fixed" and "cursor" fonts, which the server needs and finds
# when no font files are there. Installed under .cache/ports/dev; nothing of it goes in the image.
source "$(dirname "$0")/../lib.sh"
source "$(port xorgproto)/x11.sh"
up_to_date libxfont2 "$x11/x11.sh" "$x11/build.sh" "$(port libfontenc)/build.sh" && exit 0
[ -f "$ports/dev/lib/libfontenc.a" ] || { echo "port: libXfont2 needs the libfontenc port built first" >&2; exit 1; }

src="$(fetch https://www.x.org/releases/individual/lib/libXfont2-2.0.10.tar.gz f43ccbc4c65f24ee1d5130cf96e0f2146f34c41461d461625804df995809f5e5)"
cd "$src"
quietly configure.log ./configure "${host_args[@]}" --prefix="$ports/dev" --enable-static --disable-shared \
  --disable-freetype --without-bzip2 --disable-fc --disable-tcp-transport --disable-ipv6 --disable-devel-docs \
  CFLAGS="-O2" CPPFLAGS="-I$ports/dev/include" LDFLAGS="-L$ports/dev/lib"
quietly build.log make -j4
quietly install.log make install
[ -f "$ports/dev/lib/libXfont2.a" ]
mark_built libxfont2
echo "port: libXfont2 2.0.10"
