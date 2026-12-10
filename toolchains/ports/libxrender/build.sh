#!/usr/bin/env bash
# libXrender 0.9.13: the RENDER extension's client side, for xclock -render, xeyes, libXcursor and xdpyinfo.
# Unpatched.
# Static; installed under .cache/ports/dev; nothing of it goes in the image.
source "$(dirname "$0")/../lib.sh"
source "$(port xorgproto)/x11.sh"
source "$(port x11-clients)/xbuild.sh"
x_up_to_date libxrender libx11 && exit 0
x_need libX11.a

src="$(fetch https://www.x.org/releases/individual/lib/libXrender-0.9.13.tar.gz bf264b683d1e49ff9a6bc03af13baa430a556d943731a2b1ac2439dae4fea205)"
cd "$src"
x_library --disable-malloc0returnsnull
[ -f "$xdev/lib/libXrender.a" ]
x_mark_built libxrender
echo "port: libXrender 0.9.13${xflavour:+ (threads)}"
