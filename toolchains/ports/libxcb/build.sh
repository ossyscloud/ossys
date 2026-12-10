#!/usr/bin/env bash
# libxcb 1.17.0: the X protocol binding libX11 is built on (its transport), generated at build time from
# xcb-proto's descriptions by its Python generator. Unpatched. Only the extensions the chosen programs
# use are built: RENDER, SHAPE (xwininfo), XFIXES, RANDR and XKB. No XDMCP authorisation (libXdmcp
# is not ported: OSSys runs no display manager). libxcb takes a pthread mutex and condition around its
# connection; the unthreaded C library has them, and with one thread it never waits on the condition.
# Installed under .cache/ports/dev; nothing of it goes in the image.
source "$(dirname "$0")/../lib.sh"
source "$(port xorgproto)/x11.sh"
source "$(port x11-clients)/xbuild.sh"
x_up_to_date libxcb xcb-proto libxau && exit 0
x_need xcb-proto.pc libXau.a

src="$(fetch https://www.x.org/releases/individual/lib/libxcb-1.17.0.tar.gz 2c69287424c9e2128cb47ffe92171e10417041ec2963bceafb65cb3fcf8f0b85)"
cd "$src"
x_library PYTHON=python3 --without-doxygen --disable-devel-docs \
  --disable-composite --disable-damage --disable-dbe --disable-dpms --disable-dri2 --disable-dri3 --disable-ge \
  --disable-glx --disable-present --disable-record --disable-resource --disable-screensaver --disable-shm \
  --disable-sync --disable-xevie --disable-xfree86-dri --disable-xinerama --disable-xinput --disable-xprint \
  --disable-selinux --disable-xtest --disable-xv --disable-xvmc \
  --enable-render --enable-shape --enable-xfixes --enable-randr --enable-xkb
[ -f "$xdev/lib/libxcb.a" ] && [ -f "$xdev/lib/libxcb-shape.a" ]
x_mark_built libxcb
echo "port: libxcb 1.17.0${xflavour:+ (threads)}"
