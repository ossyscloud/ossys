#!/usr/bin/env bash
# libICE 1.1.2: the Inter-Client Exchange protocol, under the session management library (libSM), which
# libXt and twm need. Unpatched. Unix sockets only. Nothing here runs a session manager, so it is linked
# but not used: a program finding no SESSION_MANAGER makes no connection.
# Static; installed under .cache/ports/dev; nothing of it goes in the image.
source "$(dirname "$0")/../lib.sh"
source "$(port xorgproto)/x11.sh"
source "$(port x11-clients)/xbuild.sh"
x_up_to_date libice libx11 && exit 0
x_need xproto.pc xtrans.pc

src="$(fetch https://www.x.org/releases/individual/lib/libICE-1.1.2.tar.gz 1da62f732f8679c20045708a29372b82dff9e7eceee543ed488b845002b3b0ff)"
cd "$src"
x_library --disable-docs --disable-ipv6 --disable-tcp-transport --enable-unix-transport
[ -f "$xdev/lib/libICE.a" ]
x_mark_built libice
echo "port: libICE 1.1.2${xflavour:+ (threads)}"
