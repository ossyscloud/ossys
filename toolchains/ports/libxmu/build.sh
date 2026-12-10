#!/usr/bin/env bash
# libXmu 1.3.1, the miscellaneous utilities (and libXmuu, its part without libXt, for xauth and xsetroot).
# Unpatched.
# Static; installed under .cache/ports/dev; nothing of it goes in the image.
source "$(dirname "$0")/../lib.sh"
source "$(port xorgproto)/x11.sh"
source "$(port x11-clients)/xbuild.sh"
x_up_to_date libxmu libxt libxext && exit 0
x_need libXt.a libXext.a

src="$(fetch https://www.x.org/releases/individual/lib/libXmu-1.3.1.tar.gz 5c8f44e26ccc9b14188599524e67ce788a205b38e297834babdeb12090be835b)"
cd "$src"
x_library --disable-docs --disable-unit-tests --without-glib --disable-ipv6 --disable-tcp-transport --enable-unix-transport
[ -f "$ports/dev/lib/libXmu.a" ]
mark_built libxmu
echo "port: libXmu 1.3.1"
