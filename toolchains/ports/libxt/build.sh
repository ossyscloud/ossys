#!/usr/bin/env bash
# libXt 1.3.1, the X Toolkit Intrinsics, under libXaw and libXmu, xclock, xeyes and twm. Unpatched.
# makestrs, a build tool, is compiled for the build machine by the release's own CC_FOR_BUILD rule.
# Application defaults are looked for in /usr/share/X11/app-defaults. Built without threads (libX11 has
# none), which 1.3.1 does not compile without wait-for-something.patch (an argument declared only under
# XTHREADS but always passed; the patch says more).
# Static; installed under .cache/ports/dev; nothing of it goes in the image.
source "$(dirname "$0")/../lib.sh"
source "$(port xorgproto)/x11.sh"
source "$(port x11-clients)/xbuild.sh"
x_up_to_date libxt libsm libx11 "$(dirname "$0")/wait-for-something.patch" && exit 0
x_need libSM.a libX11.a

src="$(fetch https://www.x.org/releases/individual/lib/libXt-1.3.1.tar.gz cf2212189869adb94ffd58c7d9a545a369b83d2274930bfbe148da354030b355)"
apply_patches "$src" "$(port libxt)/wait-for-something.patch"
cd "$src"
x_library --disable-malloc0returnsnull --disable-unit-tests --without-glib --without-perl --with-appdefaultdir=/usr/share/X11/app-defaults
[ -f "$ports/dev/lib/libXt.a" ]
mark_built libxt
echo "port: libXt 1.3.1"
