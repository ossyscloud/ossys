#!/usr/bin/env bash
# xbitmaps 1.1.4: bitmap headers (X11/bitmaps/*), compiled into xsetroot (-bitmap gray and the like).
# Unpatched; data only. Installed under .cache/ports/dev; nothing of it goes in the image.
source "$(dirname "$0")/../lib.sh"
source "$(port xorgproto)/x11.sh"
source "$(port x11-clients)/xbuild.sh"
x_up_to_date xbitmaps && exit 0

src="$(fetch https://www.x.org/releases/individual/data/xbitmaps-1.1.4.tar.gz 518ffe82f5206091a3ed9bf3b8ebbc6b3a696e3d5a259e072af4d0760754b47a)"
cd "$src"
quietly configure.log ./configure --prefix="$ports/dev"
quietly install.log make install
[ -f "$ports/dev/include/X11/bitmaps/gray" ]
# (Its .pc goes to share/pkgconfig.)
mark_built xbitmaps
echo "port: xbitmaps 1.1.4"
