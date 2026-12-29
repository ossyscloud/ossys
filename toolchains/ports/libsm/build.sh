#!/usr/bin/env bash
# libSM 1.2.6: X session management, for libXt and twm. Unpatched. Without libuuid: client ids are made
# from the host name, the time and the process id, as the library does when it has none.
# Static; installed under .cache/ports/dev; nothing of it goes in the image.
source "$(dirname "$0")/../lib.sh"
source "$(port xorgproto)/x11.sh"
source "$(port x11-clients)/xbuild.sh"
x_up_to_date libsm libice && exit 0
x_need libICE.a

src="$(fetch https://www.x.org/releases/individual/lib/libSM-1.2.6.tar.gz 166b4b50d606cdd83f1ddc61b5b9162600034f848b3e32ccbb0e63536b7d6cdd)"
cd "$src"
x_library --disable-docs --disable-ipv6 --disable-tcp-transport --enable-unix-transport --without-libuuid
[ -f "$xdev/lib/libSM.a" ]
x_mark_built libsm
echo "port: libSM 1.2.6${xflavour:+ (threads)}"
