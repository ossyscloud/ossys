#!/usr/bin/env bash
# xorgproto 2026.1: the X protocol headers and their .pc files, for the X server and libraries. Headers
# only, unpatched. Installed under .cache/ports/dev; nothing of it goes in the image.
source "$(dirname "$0")/../lib.sh"
source "$(dirname "$0")/x11.sh"
x_stamp xorgproto "$x11/x11.sh" "$x11/pkg-config" && exit 0

src="$(fetch https://www.x.org/releases/individual/proto/xorgproto-2026.1.tar.gz 7fa90e48cbaca6bc4c99d176e88c5c147ab0ed42358e14a0869ee9c8a610ae7e)"
cd "$src"
quietly configure.log ./configure "${host_args[@]}" --prefix="$xdev" --disable-specs --without-xmlto --without-fop --without-xsltproc
quietly install.log make install
[ -f "$xdev/share/pkgconfig/xproto.pc" ]
x_mark_built xorgproto
echo "port: xorgproto 2026.1${xflavour:+ (threads)}"
