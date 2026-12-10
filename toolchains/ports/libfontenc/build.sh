#!/usr/bin/env bash
# libfontenc 1.1.10: font encodings, a static library for libXfont2 (and so the X server). Unpatched.
# Installed under .cache/ports/dev; nothing of it goes in the image.
source "$(dirname "$0")/../lib.sh"
source "$(port xorgproto)/x11.sh"
up_to_date libfontenc "$x11/x11.sh" "$x11/build.sh" && exit 0
[ -f "$ports/dev/lib/libz.a" ] || { echo "port: libfontenc needs the zlib port built first" >&2; exit 1; }

src="$(fetch https://www.x.org/releases/individual/lib/libfontenc-1.1.10.tar.gz 39ef163e175406a04858a144be1082d5eb9e060345490657f9e393b55be5dfff)"
cd "$src"
quietly configure.log ./configure "${host_args[@]}" --prefix="$ports/dev" --enable-static --disable-shared \
  --with-encodingsdir=/usr/share/fonts/X11/encodings CFLAGS="-O2" CPPFLAGS="-I$ports/dev/include" LDFLAGS="-L$ports/dev/lib"
quietly build.log make -j4
quietly install.log make install
[ -f "$ports/dev/lib/libfontenc.a" ]
mark_built libfontenc
echo "port: libfontenc 1.1.10"
