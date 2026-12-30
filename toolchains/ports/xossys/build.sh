#!/usr/bin/env bash
# Xossys: the X server on the OSSys desktop. A kdrive server
# built from the same X.Org xserver release as Xvfb (toolchains/ports/xorg-server: its tarball and its two
# patches, read from that recipe, and one more of the same kind for kdrive's own input code,
# kdrive-function-casts.patch: its pointer's feedback procedure was NoopDDA cast to another type, which
# WebAssembly traps on), with a DDX of our own (src/ beside this file, BSD-3: xossys.c the X side,
# host.c the OSSys side, shm.c MIT-SHM for Linux clients, ADR 0137) copied into the tree as hw/kdrive/ossys. Configured as the Xvfb recipe configures,
# but with kdrive in place of Xvfb, and with the xfonts port's directory before the built-in fonts.
#
# There is no automake on the build machine, so hw/kdrive/ossys has no Makefile of its own: it is built
# with Xephyr's (which configure writes whether or not Xephyr is built: the kdrive libraries and flags)
# and xossys.mk beside this file. The program is linked with -Wl,--wrap=poll (see host.c); it never
# forks, so it is not built with Asyncify, except on its wait path: Xossys.freeze beside this file lists the
# functions on its stack at its waits (OSSYS_CC_FREEZE_LIST), so that a suspended session can
# freeze it there. To record the list again, link it without the list (its
# function names are then kept) and run packages/cli/src/freeze-list.ts on it as the list's header says.
#
# Staged where the image takes the X programs from (.cache/ports/x11/root, see x11-clients/xbuild.sh):
# /usr/bin/Xossys, /usr/bin/xstart (the script beside this file) and the keymap the patched XKB reads,
# /usr/share/X11/xkb/compiled/ossys.xkm (made by the xorg-server recipe), and the X service's manifest,
# /sys/services/x.json (x.json beside this file). The test clients test/*.c go to .cache/programs/xossys,
# from where the image carries xperf as /bin/posix/xperf (run.ts installs them itself).
#
# Order: what xorg-server needs, xorg-server itself (for the keymap), the client recipes, then this one;
# build-all.sh beside this file runs them all. To run it alone: toolchains/ports/xossys/build.sh
source "$(dirname "$0")/../lib.sh"
source "$(port xorgproto)/x11.sh"
here="$(port xossys)"
server="$(port xorg-server)"
xroot="$ports/x11/root"
keymap="$ports/dev/share/X11/xkb/compiled/ossys.xkm"
deps=(xorgproto xtrans libxau libxkbfile libfontenc libxfont2 pixman xorg-server libx11)
up_to_date xossys "$x11/x11.sh" "$x11/pkg-config" "$server"/*.patch "$here"/*.patch "$here"/src/* "$here/xossys.mk" "$here/Xossys.freeze" "$here/xstart" "$here/x.json" "$here"/test/*.c \
  "$repo/packages/c/ossys.c" "$repo/packages/c/include/ossys.h" "$repo/packages/c/include/ossys/abi.h" "$repo/packages/c/include/ossys/surface.h" \
  $(for d in "${deps[@]}"; do echo "$(port "$d")/build.sh"; done) &&
  [ -f "$xroot/usr/bin/Xossys" ] && [ -f "$xroot/usr/share/X11/xkb/compiled/ossys.xkm" ] && exit 0
for lib in libXau.a libXfont2.a libfontenc.a libpixman-1.a libz.a libcrypto.a libX11.a; do
  [ -f "$ports/dev/lib/$lib" ] || { echo "port: xossys needs $lib: run toolchains/ports/xossys/build-all.sh" >&2; exit 1; }
done
[ -f "$keymap" ] || { echo "port: xossys needs the keymap the xorg-server recipe makes: build it first" >&2; exit 1; }

# The xserver release the Xvfb recipe fetches, unpacked afresh in a directory of this recipe's own.
read -r url sha < <(sed -n 's/^src="$(fetch \(https:[^ ]*xorg-server-[^ ]*\) \([0-9a-f]\{64\}\))"$/\1 \2/p' "$server/build.sh")
[ -n "${url:-}" ] || { echo "port: xossys cannot find the xserver tarball in $server/build.sh" >&2; exit 1; }
file="$ports/$(basename "$url")"
[ -f "$file" ] || curl -fsSL -o "$file" "$url"
echo "$sha  $file" | sha256sum -c - >/dev/null
src="$ports/xossys-src"
rm -rf "$src"; mkdir -p "$src"
tar -xf "$file" -C "$src" --strip-components=1
apply_patches "$src" "$server/xkb-builtin-keymap.patch" "$server/function-casts.patch" "$here/kdrive-function-casts.patch" "$here/xkb-state-events.patch"
mkdir -p "$src/hw/kdrive/ossys"
cp "$here"/src/* "$src/hw/kdrive/ossys/"
cd "$src"

# (XACE: the hooks by which src/xossys.c holds confined clients, ADR 0116; none is set until one connects.)
# (X.Org's MIT-SHM, which maps segments with shmat, is left out: src/shm.c is the extension, ADR 0137.)
quietly configure.log env ac_cv_func_epoll_create1=no ./configure "${host_args[@]}" --prefix=/usr \
  --enable-static --disable-shared --disable-docs --disable-devel-docs --disable-unit-tests \
  --without-doxygen --without-xmlto --without-fop --without-xsltproc --without-dtrace \
  --enable-kdrive --disable-xephyr --disable-xvfb --disable-xorg --disable-xnest --disable-xquartz --disable-xwin \
  --disable-glamor --disable-glx --disable-dri --disable-dri2 --disable-dri3 \
  --disable-xv --disable-xvmc --disable-dga --disable-screensaver --disable-xdmcp --disable-xdm-auth-1 \
  --disable-xinerama --disable-xf86vidmode --enable-xace --disable-dpms --disable-record --disable-xres \
  --disable-mitshm --disable-xshmfence --disable-xtrans-send-fds --disable-config-udev --disable-config-udev-kms \
  --disable-config-hal --disable-config-wscons --disable-libdrm --disable-pciaccess --disable-systemd-logind \
  --without-systemd-daemon --disable-linux-acpi --disable-linux-apm --disable-libunwind --disable-input-thread \
  --disable-xfree86-utils --disable-xf86-input-inputtest --disable-secure-rpc --disable-ipv6 \
  --disable-tcp-transport --enable-unix-transport --disable-listen-tcp \
  --with-sha1=libcrypto --with-xkb-path=/usr/share/X11/xkb --with-xkb-output=/tmp \
  --with-xkb-bin-directory=/usr/bin --with-fontrootdir=/usr/share/fonts/X11 \
  --with-default-font-path=/usr/share/fonts/X11/misc,built-ins \
  CFLAGS="-O2" CPPFLAGS="-I$ports/dev/include" LDFLAGS="-L$ports/dev/lib"
# (As for Xvfb: no -export-dynamic, which would keep every function, fork among them, and bring Asyncify.)
quietly build.log nice make -j4 LD_EXPORT_SYMBOLS_FLAG=
quietly xossys.log env OSSYS_CC_FREEZE_LIST="$here/Xossys.freeze" make -C hw/kdrive/ossys -f ../ephyr/Makefile -f "$here/xossys.mk" Xossys \
  LD_EXPORT_SYMBOLS_FLAG= OSSYS_C="$repo/packages/c"
install -D -m 755 hw/kdrive/ossys/Xossys "$xroot/usr/bin/Xossys"
install -D -m 755 "$here/xstart" "$xroot/usr/bin/xstart"
# The X service: started by the first connection to display :0. Shipped with the X tree, so
# that an image without X declares no such service.
install -D -m 644 "$here/x.json" "$xroot/sys/services/x.json"
install -D -m 644 "$keymap" "$xroot/usr/share/X11/xkb/compiled/ossys.xkm"

# The test clients (round trips and drawing, timed; the rootless test's windows; the clipboard test's selections).
mkdir -p "$repo/.cache/programs/xossys"
for t in xperf xwmtest xcliptest; do
  "$CC" -O2 -Wall -I"$ports/dev/include" -o "$repo/.cache/programs/xossys/$t.wasm" "$here/test/$t.c" \
    -L"$ports/dev/lib" $("$PKG_CONFIG" --static --libs x11)
done
mark_built xossys
echo "port: Xossys ($(stat -c %s "$xroot/usr/bin/Xossys") bytes)"
