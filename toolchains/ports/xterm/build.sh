#!/usr/bin/env bash
# xterm 412 (Thomas E. Dickey's, from invisible-island.net; MIT/X11 licence), the X terminal. Unpatched.
# Staged as /usr/bin/xterm in .cache/ports/x11/root with its application defaults in
# /usr/share/X11/app-defaults. It runs the shell on a pseudo-terminal (/dev/ptmx, openpty) in a forked
# child (so it is built with Asyncify). Its terminal descriptions come from the ncurses port, which has
# the xterm entries compiled in (there is no terminfo database).
#
# Left out: setuid/setgid and utmp (OSSys has no utmp), utempter, FreeType (core fonts only), Xpm icons,
# luit, Tektronix 4014 emulation, the desktop files and icons, the uxterm/koi8rxterm scripts (and their
# application defaults) and resize.
#
# With only the server's built-in fonts, xterm must be run in a locale that is not UTF-8 (LC_ALL=C) and
# with -fn fixed: in UTF-8 it asks for an ISO 10646 font, which the built-ins do not have, and stops.
source "$(dirname "$0")/../lib.sh"
source "$(port xorgproto)/x11.sh"
source "$(port x11-clients)/xbuild.sh"
x_up_to_date xterm libxaw libxt ncurses && exit 0
x_need libXaw7.a libXt.a libncursesw.a

src="$(fetch https://invisible-mirror.net/archives/xterm/xterm-412.tgz b48bc780c1cbc14f6d89269f7e593712af6095876960d650be28b55e5dad65a6)"
cd "$src"
X_CPPFLAGS="-I$ports/dev/include/ncursesw" x_program --with-app-defaults=/usr/share/X11/app-defaults --disable-setuid --disable-setgid --without-utempter \
  --disable-freetype --without-xpm --disable-luit --disable-tek4014 --disable-desktop --disable-full-tgetent \
  --with-pkg-config="$PKG_CONFIG" --without-xinerama
rm -f "$xroot/usr/bin/uxterm" "$xroot/usr/bin/koi8rxterm" "$xroot/usr/bin/resize" "$xroot"/usr/share/X11/app-defaults/{UXTerm,KOI8RXTerm}*
rm -rf "$xroot/usr/share/pixmaps" "$xroot/usr/share/icons" "$xroot/usr/share/applications"
[ -x "$xroot/usr/bin/xterm" ]
mark_built xterm
echo "port: xterm 412"
