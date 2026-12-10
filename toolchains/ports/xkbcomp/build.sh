#!/usr/bin/env bash
# xkbcomp 1.5.0, the keymap compiler, so that keymaps other than the X server's prebuilt one can be
# compiled inside OSSys (the server's patch reads /usr/share/X11/xkb/compiled/ossys.xkm; a keymap
# compiled here to an .xkm can replace it). Unpatched. Staged as /usr/bin/xkbcomp in
# .cache/ports/x11/root; the keymap sources it reads (xkeyboard-config) are not ported: the test gives
# it a few files from the build machine's own copy.
#
# xkbcomp needs libxkbfile's library, which the libxkbfile recipe does not build (the server needs only
# its headers, and 1.2.0 ships only a meson build). Its fourteen sources are compiled here, with the
# three-line config.h its meson file would write, into a library kept beside this recipe's build
# (.cache/ports/x11/lib), not in dev. (When the libxkbfile recipe can be changed, this belongs there.)
# The parser (xkbparse.c) is shipped generated, so no yacc is run.
source "$(dirname "$0")/../lib.sh"
source "$(port xorgproto)/x11.sh"
source "$(port x11-clients)/xbuild.sh"
x_up_to_date xkbcomp libx11 libxkbfile && exit 0
x_need libX11.a xkbfile.pc

# libxkbfile's library, from the source the libxkbfile recipe unpacks (fetch_xz unpacks it afresh, into
# .cache/ports/libxkbfile-1.2.0), built in a copy of it.
kf="$ports/x11/libxkbfile-1.2.0"
rm -rf "$kf"
cp -a "$(fetch_xz https://www.x.org/releases/individual/lib/libxkbfile-1.2.0.tar.xz 7f71884e5faf56fb0e823f3848599cf9b5a9afce51c90982baeb64f635233ebf)" "$kf"
printf '#define HAVE_STRNDUP 1\n#define HAVE_UNLOCKED_STDIO 1\n' > "$kf/config.h"
(
  cd "$kf/src"
  for c in *.c; do "$CC" -O2 -DHAVE_CONFIG_H -I.. -I../include -I../include/X11/extensions -I"$ports/dev/include" -c "$c" -o "${c%.c}.o"; done
  rm -f ../libxkbfile.a
  "$AR" rcs ../libxkbfile.a *.o
) > "$kf/build.log" 2>&1 || { tail -30 "$kf/build.log" >&2; exit 1; }
mkdir -p "$ports/x11/lib"
install -m 644 "$kf/libxkbfile.a" "$ports/x11/lib/libxkbfile.a"

src="$(fetch https://www.x.org/releases/individual/app/xkbcomp-1.5.0.tar.gz d070694dd8d94714aa1da3e3590b75084a4b183da3980866aedd68835954b97c)"
cd "$src"
touch xkbparse.c
x_program --with-xkb-config-root=/usr/share/X11/xkb \
  XKBCOMP_CFLAGS="-I$kf/include -I$ports/dev/include" \
  XKBCOMP_LIBS="-L$ports/x11/lib -lxkbfile $("$PKG_CONFIG" --static --libs x11)"
[ -x "$xroot/usr/bin/xkbcomp" ]
mark_built xkbcomp
echo "port: xkbcomp 1.5.0 (with libxkbfile 1.2.0's library)"
