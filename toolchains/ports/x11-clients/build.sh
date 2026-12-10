#!/usr/bin/env bash
# The first X programs, linked against the client
# libraries in .cache/ports/dev. Unpatched, all from X.Org's releases:
#
#   xclock 1.2.1     analog and digital clock (Xaw; without Xft, so no -render; without XKB bells)
#   xeyes 1.3.1      eyes following the pointer (XInput 2; RENDER; without Present)
#   xev 1.2.7        prints the events a window receives: the tool for testing input
#   xdpyinfo 1.4.0   describes the server (without DGA, XF86Misc, Xinerama, DMX: not in the server)
#   xwininfo 1.1.7   describes windows; -tree shows a window manager's frames (xcb only)
#   xprop 1.2.8      window and font properties
#   xwd 1.0.10       dumps a window's pixels (without XKB bells)
#   xauth 1.1.5      reads and writes .Xauthority files
#   xsetroot 1.1.4   root window background and cursor
#
# Linked one by one, each carries its own copy of Xlib (and most of them of Xt and Xaw): 1 to 1.6 MB a
# program. So they are also linked together as one multi-call binary, xclients (xclients.c), as coreutils
# and Dropbear are: each program's sources are compiled with rename.h included first, which gives its main
# and the globals the programs share names for (see there) the program's name in front, and the same
# objects make both the program alone (with a two-line main that calls the renamed one: the check that
# each still links and runs by itself; kept in .cache/ports/x11/separate, not staged) and xclients. The
# staging tree has /usr/bin/xclients and a symbolic link to it under each program's name, with any
# application defaults in /usr/share/X11/app-defaults. None of these programs forks, so xclients needs no
# Asyncify (twm, which forks, is its own program, as is xkbcomp).
#
# twm and xkbcomp have recipes of their own. Run the libraries' recipes first (build-all.sh beside this
# file runs everything in order).
#
# xclock and xeyes, which stay open, can be frozen at their waits for a suspended session:
# xclients is linked keeping its function names (.cache/ports/x11/clients/xclients), and
# packages/cli/src/freeze-build.ts makes the staged one with the wait-path list xclients.freeze beside this file
# (Asyncify on those functions only). The list is recorded again with packages/cli/src/freeze-list.ts, as its header
# says, with no rebuild.
source "$(dirname "$0")/../lib.sh"
source "$(port xorgproto)/x11.sh"
source "$(dirname "$0")/xbuild.sh"
here="$(port x11-clients)"
work="$ports/x11/clients"
finish() { node "$repo/packages/cli/src/freeze-build.ts" "$work/xclients" "$here/xclients.freeze" "$xroot/usr/bin/xclients"; }
x_up_to_date x11-clients "$(dirname "$0")/rename.h" "$(dirname "$0")/xclients.c" libxaw libxi libxtst libxrandr libxcursor xbitmaps && [ -f "$work/xclients" ] && { finish; exit 0; }
x_need libXaw7.a libXi.a libXtst.a libXrandr.a libXcursor.a libX11-xcb.a libxcb-shape.a xbitmaps.pc

rm -rf "$work"; mkdir -p "$work/objects" "$ports/x11/separate"
programs=()

# app <tarball name> <sha256> <configure args...>: configures and builds one program as described above.
app() {
  local tar="$1" sha="$2"; shift 2
  local name="${tar%-*}" src
  src="$(fetch "https://www.x.org/releases/individual/app/$tar.tar.gz" "$sha")"
  (
    cd "$src"
    quietly configure.log ./configure "${host_args[@]}" --prefix=/usr "$@" \
      CFLAGS="-O2" CPPFLAGS="-I$ports/dev/include" LDFLAGS="-L$ports/dev/lib"
    printf 'int %s_main(int, char **);\nint main(int argc, char **argv) { return %s_main(argc, argv); }\n' "$name" "$name" > "$work/main-$name.c"
    "$CC" -O2 -c "$work/main-$name.c" -o "$work/main-$name.o"
    local libs
    libs="$(sed -n 's/^LIBS = //p' Makefile)"
    quietly build.log make -j4 CPPFLAGS="-I$ports/dev/include -include $here/rename.h -DX11_APP=$name" LIBS="$work/main-$name.o $libs"
    local stage="$PWD/.stage"
    rm -rf "$stage"
    quietly install.log make install DESTDIR="$stage"
    install -m 755 "$stage/usr/bin/$name" "$ports/x11/separate/$name"
    [ -d "$stage/usr/share/X11" ] && cp -a "$stage/usr/share/X11/." "$xroot/usr/share/X11/"
    mkdir -p "$work/objects/$name"
    find . -name '*.o' ! -path './.stage/*' -exec cp {} "$work/objects/$name/" \;
  )
  programs+=("$name")
  echo "port: $name ${tar##*-}"
}
app xclock-1.2.1 b44845fae9857861a144a1be7418a8f18e745e05a7697804682d247027168460 --without-xft --without-xkb
app xeyes-1.3.1 d223283270488b1a6b408d0e97bd69a7704cf6a9596c0320035d807e63cdc084 --without-present --with-xrender
app xev-1.2.7 e75e35e225acdfe648a73e75aedabccf47f46bdab6590f43428be97b2876b94e
app xdpyinfo-1.4.0 bbbe0b75935285fbb4c795b4f1d3d4f9c91cd4c18f4b6fd7107c648094172f7b --without-dga --without-xf86misc --without-xinerama --without-dmx
app xwininfo-1.1.7 5484f0059a8ffab6f9493cc9f508735ebb4f0ae801fe759dd270ccb4b7f11d29 --without-xcb-icccm --without-xcb-errors
app xprop-1.2.8 a8394338c99775160d733d54d73cdcdc5c9c80a0dc8cffd5be1b7c977254b745
app xwd-1.0.10 27c8f5cf7e3c76badfd5e93c57c347138d9e9e0d63ee7b31c845e7a62aaf45d4 --without-xkb
app xauth-1.1.5 cf94d3ee1fac0b3d9f9fb8ec5f95bd5f82e7958f929f092ec98c00fc2b7aef68 --disable-ipv6 --disable-tcp-transport --enable-unix-transport
app xsetroot-1.1.4 15913c5c86ff10005e53ea46efe57d3ba7f2df2a0c4636d164c3bc6ebe2f5c6b

# xclients, and a link to it under each program's name.
"$CC" -O2 -Wall -o "$work/xclients" "$here/xclients.c" "$work"/objects/*/*.o -L"$ports/dev/lib" \
  $("$PKG_CONFIG" --static --libs xaw7 xmu xmuu xt xi xtst xrandr xcursor xrender xext x11-xcb xcb-shape xau x11) -lm \
  > "$work/link.log" 2>&1 || { tail -30 "$work/link.log" >&2; echo "port: xclients failed to link (a name clash rename.h does not cover?)" >&2; exit 1; }
finish
for p in "${programs[@]}"; do
  grep -q "X($p)" "$here/xclients.c" || { echo "port: xclients.c does not list $p" >&2; exit 1; }
  rm -f "$xroot/usr/bin/$p"
  ln -s xclients "$xroot/usr/bin/$p"
done
mark_built x11-clients
echo "port: xclients ($(stat -c %s "$xroot/usr/bin/xclients") bytes, for ${programs[*]})"
