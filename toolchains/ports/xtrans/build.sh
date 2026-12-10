#!/usr/bin/env bash
# xtrans 1.6.0: the X transport layer, which the X server compiles into itself from these headers and
# sources. Unpatched. Installed under .cache/ports/dev; nothing of it goes in the image.
source "$(dirname "$0")/../lib.sh"
source "$(port xorgproto)/x11.sh"
x_stamp xtrans "$x11/x11.sh" && exit 0

src="$(fetch https://www.x.org/releases/individual/lib/xtrans-1.6.0.tar.gz 936b74c60b19c317c3f3cb1b114575032528dbdaf428740483200ea874c2ca0a)"
cd "$src"
quietly configure.log ./configure "${host_args[@]}" --prefix="$xdev" --disable-docs --without-xmlto --without-fop --without-xsltproc
quietly install.log make install
# (Its .pc goes to share/pkgconfig.)
[ -f "$xdev/share/pkgconfig/xtrans.pc" ] || [ -f "$xdev/lib/pkgconfig/xtrans.pc" ]
x_mark_built xtrans
echo "port: xtrans 1.6.0${xflavour:+ (threads)}"
