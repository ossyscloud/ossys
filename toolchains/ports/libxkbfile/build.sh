#!/usr/bin/env bash
# libxkbfile 1.2.0: only its headers, which the X server includes (X11/extensions/XKM.h and
# XKMformat.h describe the compiled keymap files the server reads). The server links none of the
# library's code, which itself needs libX11, so the library is not built. 1.2.0 is published only
# as .tar.xz with meson; this recipe installs the headers and writes its .pc file itself, with no
# libraries in it. Installed under .cache/ports/dev; nothing of it goes in the image.
source "$(dirname "$0")/../lib.sh"
source "$(port xorgproto)/x11.sh"
up_to_date libxkbfile "$x11/x11.sh" && exit 0

src="$(fetch_xz https://www.x.org/releases/individual/lib/libxkbfile-1.2.0.tar.xz 7f71884e5faf56fb0e823f3848599cf9b5a9afce51c90982baeb64f635233ebf)"
install -D -m 644 -t "$ports/dev/include/X11/extensions" "$src"/include/X11/extensions/*.h
cat > "$ports/dev/lib/pkgconfig/xkbfile.pc" <<PC
prefix=$ports/dev
includedir=\${prefix}/include

Name: xkbfile
Description: The xkbfile Library (headers only)
Version: 1.2.0
Requires: kbproto
Cflags: -I\${includedir}
Libs:
PC
mark_built libxkbfile
echo "port: libxkbfile 1.2.0 (headers)"
