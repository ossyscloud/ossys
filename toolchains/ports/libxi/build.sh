#!/usr/bin/env bash
# libXi 1.8.4: the X Input extension's client side; xeyes needs it (XInput 2 raw motion), libXtst needs it.
# Unpatched.
# Static; installed under .cache/ports/dev; nothing of it goes in the image.
source "$(dirname "$0")/../lib.sh"
source "$(port xorgproto)/x11.sh"
source "$(port x11-clients)/xbuild.sh"
x_up_to_date libxi libxext libxfixes && exit 0
x_need libXext.a libXfixes.a

src="$(fetch https://www.x.org/releases/individual/lib/libXi-1.8.4.tar.gz 4d52f03b693cf3b32ae21701310cce34344ec8535f50d1667b1510a7083eca4a)"
cd "$src"
x_library --disable-malloc0returnsnull --disable-docs
[ -f "$xdev/lib/libXi.a" ]
x_mark_built libxi
echo "port: libXi 1.8.4${xflavour:+ (threads)}"
