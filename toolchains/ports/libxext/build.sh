#!/usr/bin/env bash
# libXext 1.3.7: the client side of the common small extensions (SHAPE, MIT-SHM's calls, XC-MISC, ...),
# for libXt, libXmu, xeyes, xauth, xdpyinfo and twm. Unpatched.
# Static; installed under .cache/ports/dev; nothing of it goes in the image.
source "$(dirname "$0")/../lib.sh"
source "$(port xorgproto)/x11.sh"
source "$(port x11-clients)/xbuild.sh"
x_up_to_date libxext libx11 && exit 0
x_need libX11.a

src="$(fetch https://www.x.org/releases/individual/lib/libXext-1.3.7.tar.gz 6564608dc3b816b0cfddf0c7ddc62bc579055dd70b2f28113a618df2acb64189)"
cd "$src"
x_library --disable-malloc0returnsnull
[ -f "$xdev/lib/libXext.a" ]
x_mark_built libxext
echo "port: libXext 1.3.7${xflavour:+ (threads)}"
