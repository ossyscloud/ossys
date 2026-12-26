#!/usr/bin/env bash
# libXinerama 1.1.6: the Xinerama extension's client side, which LibreOffice's configure requires of an X build
# (components/ossys-office; run by its recipe in the threaded flavour, OSSYS_PORT_THREADS=1). Unpatched.
# Static; installed under .cache/ports/dev (or dev-threads); nothing of it goes in the image.
source "$(dirname "$0")/../lib.sh"
source "$(port xorgproto)/x11.sh"
source "$(port x11-clients)/xbuild.sh"
x_up_to_date libxinerama libxext && exit 0
x_need libXext.a

src="$(fetch https://www.x.org/releases/individual/lib/libXinerama-1.1.6.tar.gz c74ee3d05e473671bf86285e2dece345485200bb042bea1540b1e30ff3f74bae)"
cd "$src"
x_library --disable-malloc0returnsnull
[ -f "$xdev/lib/libXinerama.a" ]
x_mark_built libxinerama
echo "port: libXinerama 1.1.6${xflavour:+ (threads)}"
