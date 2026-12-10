#!/usr/bin/env bash
# libXtst 1.2.6: the XTEST and RECORD extensions' client side. Only xdpyinfo needs it (to report XTEST).
# Unpatched.
# Static; installed under .cache/ports/dev; nothing of it goes in the image.
source "$(dirname "$0")/../lib.sh"
source "$(port xorgproto)/x11.sh"
source "$(port x11-clients)/xbuild.sh"
x_up_to_date libxtst libxi && exit 0
x_need libXi.a

src="$(fetch https://www.x.org/releases/individual/lib/libXtst-1.2.6.tar.gz f30f2d4f8370077de9f35220a539bf34c042ca02a55669a4d8f345c661ce7839)"
cd "$src"
x_library
[ -f "$ports/dev/lib/libXtst.a" ]
mark_built libxtst
echo "port: libXtst 1.2.6"
