#!/usr/bin/env bash
# twm 1.0.13.1, the window manager for a rooted X screen (title bars, moving, resizing, icons, menus).
# Unpatched. Staged as /usr/bin/twm in .cache/ports/x11/root, with its system.twmrc in /usr/share/X11/twm
# (a copy of the default is also compiled in). twm starts programs from its menus with fork and exec (by
# Asyncify, as every forking program here). It uses RANDR (libXrandr) to follow screen size changes,
# which the on-screen server will make when its window is resized.
#
# The parser and scanner (gram.c, lex.c) ship generated, but twm's configure refuses to go on without a
# yacc on PATH, so the byacc the awk recipe builds (.cache/ports/byacc-host; built here the same way if
# absent) is put on PATH.
source "$(dirname "$0")/../lib.sh"
source "$(port xorgproto)/x11.sh"
source "$(port x11-clients)/xbuild.sh"
x_up_to_date twm libxt libxmu libxrandr && exit 0
x_need libXt.a libXmu.a libXrandr.a libSM.a

src="$(fetch https://www.x.org/releases/individual/app/twm-1.0.13.1.tar.gz e16bdbc82ac57c096d606a90e63c42c73a4a8a6a8a04d97b7dad199f919c8471)"
cd "$src"
touch src/gram.c src/gram.h src/lex.c
if [ ! -x "$ports/byacc-host/yacc" ]; then
  ysrc="$(fetch https://invisible-mirror.net/archives/byacc/byacc-20260126.tgz b618c5fb44c2f5f048843db90f7d1b24f78f47b07913c8c7ba8c942d3eb24b00)"
  (cd "$ysrc" && quietly configure.log env CC=gcc ./configure && quietly build.log make -j4)
  mkdir -p "$ports/byacc-host"
  install -m 755 "$ysrc/yacc" "$ports/byacc-host/yacc"
fi
PATH="$ports/byacc-host:$PATH" x_program YACC=yacc
[ -x "$xroot/usr/bin/twm" ]
mark_built twm
echo "port: twm 1.0.13.1"
