#!/usr/bin/env bash
# xcb-proto 1.17.0: the XML descriptions of the X protocol and its extensions, and xcbgen, the Python
# package libxcb's generator reads them with (run on the build machine). Unpatched. Installed under
# .cache/ports/dev; nothing of it goes in the image.
source "$(dirname "$0")/../lib.sh"
source "$(port xorgproto)/x11.sh"
source "$(port x11-clients)/xbuild.sh"
x_up_to_date xcb-proto && exit 0

src="$(fetch https://www.x.org/releases/individual/proto/xcb-proto-1.17.0.tar.gz 392d3c9690f8c8202a68fdb89c16fd55159ab8d65000a6da213f4a1576e97a16)"
cd "$src"
quietly configure.log ./configure --prefix="$xdev" PYTHON=python3
quietly install.log make install
# (Its .pc goes to share/pkgconfig, with pythondir and xcbincludedir for libxcb's configure.)
[ -f "$xdev/share/pkgconfig/xcb-proto.pc" ]
x_mark_built xcb-proto
echo "port: xcb-proto 1.17.0${xflavour:+ (threads)}"
