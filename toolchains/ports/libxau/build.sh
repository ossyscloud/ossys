#!/usr/bin/env bash
# libXau 1.0.12: X authority files, a static library for the X server. Unpatched. Installed under
# .cache/ports/dev; nothing of it goes in the image.
source "$(dirname "$0")/../lib.sh"
source "$(port xorgproto)/x11.sh"
x_stamp libxau "$x11/x11.sh" "$x11/build.sh" && exit 0

src="$(fetch https://www.x.org/releases/individual/lib/libXau-1.0.12.tar.gz 2402dd938da4d0a332349ab3d3586606175e19cb32cb9fe013c19f1dc922dcee)"
cd "$src"
quietly configure.log ./configure "${host_args[@]}" --prefix="$xdev" --enable-static --disable-shared --disable-xthreads CFLAGS="-O2"
quietly build.log make -j4
quietly install.log make install
[ -f "$xdev/lib/libXau.a" ]
x_mark_built libxau
echo "port: libXau 1.0.12${xflavour:+ (threads)}"
