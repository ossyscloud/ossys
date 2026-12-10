#!/usr/bin/env bash
# libXfixes 6.0.2: the XFIXES extension's client side, for libXi and libXcursor. Unpatched.
# Static; installed under .cache/ports/dev; nothing of it goes in the image.
source "$(dirname "$0")/../lib.sh"
source "$(port xorgproto)/x11.sh"
source "$(port x11-clients)/xbuild.sh"
x_up_to_date libxfixes libx11 && exit 0
x_need libX11.a

src="$(fetch https://www.x.org/releases/individual/lib/libXfixes-6.0.2.tar.gz 041331b8e6e36038b3bf836785b6b175ec8515f964c9e4e3316b3bfed0f53ac7)"
cd "$src"
x_library
[ -f "$xdev/lib/libXfixes.a" ]
x_mark_built libxfixes
echo "port: libXfixes 6.0.2${xflavour:+ (threads)}"
