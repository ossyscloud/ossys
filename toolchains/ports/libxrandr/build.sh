#!/usr/bin/env bash
# libXrandr 1.5.5: the RANDR extension's client side, for xev and twm (which follows screen size changes).
# Unpatched.
# Static; installed under .cache/ports/dev; nothing of it goes in the image.
source "$(dirname "$0")/../lib.sh"
source "$(port xorgproto)/x11.sh"
source "$(port x11-clients)/xbuild.sh"
x_up_to_date libxrandr libxrender libxext && exit 0
x_need libXrender.a libXext.a

src="$(fetch https://www.x.org/releases/individual/lib/libXrandr-1.5.5.tar.gz 23faedab4675890ba579b8103399132a139527306b18b500c6fe28e090e2a056)"
cd "$src"
x_library --disable-malloc0returnsnull
[ -f "$xdev/lib/libXrandr.a" ]
x_mark_built libxrandr
echo "port: libXrandr 1.5.5${xflavour:+ (threads)}"
