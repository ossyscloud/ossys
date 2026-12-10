#!/usr/bin/env bash
# libXcursor 1.2.3: cursor themes and image cursors. Only xsetroot links it (xsetroot -cursor_name
# falls back to the core cursor font when no theme is installed, and none is). Unpatched.
# Static; installed under .cache/ports/dev; nothing of it goes in the image.
source "$(dirname "$0")/../lib.sh"
source "$(port xorgproto)/x11.sh"
source "$(port x11-clients)/xbuild.sh"
x_up_to_date libxcursor libxrender libxfixes && exit 0
x_need libXrender.a libXfixes.a

src="$(fetch https://www.x.org/releases/individual/lib/libXcursor-1.2.3.tar.gz 74e72da27e61cc2cfd2e267c14f500ea47775850048ee0b00362a55c9b60ee9b)"
cd "$src"
x_library --with-icondir=/usr/share/icons --with-cursorpath=~/.icons:/usr/share/icons
[ -f "$xdev/lib/libXcursor.a" ]
x_mark_built libxcursor
echo "port: libXcursor 1.2.3${xflavour:+ (threads)}"
