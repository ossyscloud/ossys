#!/usr/bin/env bash
# libXaw 1.0.16, the Athena widgets, version 7 only (xclock's widgets). Unpatched.
# Static; installed under .cache/ports/dev; nothing of it goes in the image.
source "$(dirname "$0")/../lib.sh"
source "$(port xorgproto)/x11.sh"
source "$(port x11-clients)/xbuild.sh"
x_up_to_date libxaw libxmu libxpm && exit 0
x_need libXmu.a libXpm.a

src="$(fetch https://www.x.org/releases/individual/lib/libXaw-1.0.16.tar.gz 012f90adf8739f2f023d63a5fee1528949cf2aba92ef7ac1abcfc2ae9cf28798)"
cd "$src"
x_library --disable-xaw6 --disable-unit-tests
[ -f "$ports/dev/lib/libXaw7.a" ]
mark_built libxaw
echo "port: libXaw 1.0.16"
