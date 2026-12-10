#!/usr/bin/env bash
# X.Org xserver 21.1.26, the Xvfb server only, for the
# kill test. Xvfb is built with ossys-cc and run headless on the whole stack
# in Node by test/run.ts beside this file. It is not installed in the image: the program goes to
# .cache/ports/dev/bin/Xvfb, with the keymap it reads in .cache/ports/dev/share/X11/xkb/compiled.
# Order: the zlib and openssl ports, then xorgproto, xtrans, libxau, libxkbfile, libfontenc, libxfont2,
# pixman, then this recipe. None of them is in `pnpm ports`.
#
# Built with the release's own autotools configure (the tarball still ships it beside meson). Everything
# not needed is left out: the Xorg, Xnest, Xephyr, XWin and XQuartz servers, GLX, DRI 1/2/3, glamor,
# Xv, XvMC, DGA, Xinerama, XF86VidMode, DPMS, ScreenSaver, XRes, Record, XACE, MIT-SHM, XDMCP,
# XDM-Auth, Secure RPC, IPv6, TCP, the input thread, udev, HAL, systemd, libunwind and dtrace. Kept:
# the core protocol, RENDER, XFIXES, DAMAGE, RANDR, XKB, XInput 2, BIG-REQUESTS, SHAPE, SYNC, XTEST,
# Composite, DBE, XC-MISC, Present (os/utils.c includes present.h whatever configure was told, so
# --disable-present does not build). SHA-1 (for RENDER's glyph sets) comes from the OpenSSL port's libcrypto.
#
# The main loop uses poll: musl declares epoll_create1, which the POSIX layer refuses, so configure is
# told there is none. Fonts: libXfont2's built-ins ("fixed" and "cursor") only.
#
# The server's main (dix/stubmain.c) takes the environment as a third argument, which the C library
# calls as it is, but it is in a static library (libdix), and the C library's reference to such a main
# is weak and so takes nothing out of one: -Wl,-u,main makes the linker take it.
#
# Two patches, neither of them wide:
#
# function-casts.patch: WebAssembly checks the type of every call through a function pointer and traps
# on a mismatch. The server installs the no-op NoopDDA(void) as a pointer-control procedure (twice), a
# resource delete function, two colormap procedures and a screen's block and wakeup handlers, and
# WriteToClient (which returns int) as the swapped-reply function for 8-bit property data (four files).
# Each gets a no-op or wrapper of the right type, in plain C that is correct anywhere. These were found by
# building with clang's -Wcast-function-type-strict; the other casts it lists differ only in the types
# pointers point to, which WebAssembly does not see. So OSSYS_CC_FPCAST=1 is not needed.
#
# xkb-builtin-keymap.patch: the server compiles each keyboard's keymap by running xkbcomp
# through Popen, which forks; a program that can fork is built with Asyncify throughout. Under
# __ossys__ the server instead reads a keymap compiled when it was built (US layout, pc105, evdev
# keycodes) from /usr/share/X11/xkb/compiled/ossys.xkm, needs no rules files, never deletes that file,
# and refuses requests to compile another keymap (XkbGetKbdByName). The keymap is made here with the
# build machine's own xkbcomp and xkeyboard-config.
source "$(dirname "$0")/../lib.sh"
source "$(port xorgproto)/x11.sh"
here="$(port xorg-server)"
deps=(xorgproto xtrans libxau libxkbfile libfontenc libxfont2 pixman)
up_to_date xorg-server "$x11/x11.sh" "$x11/pkg-config" "$here"/*.patch $(for d in "${deps[@]}"; do echo "$(port "$d")/build.sh"; done) && exit 0
for lib in libXau.a libXfont2.a libfontenc.a libpixman-1.a libz.a libcrypto.a; do
  [ -f "$ports/dev/lib/$lib" ] || { echo "port: xorg-server needs $lib: build ${deps[*]}, zlib and openssl first" >&2; exit 1; }
done
command -v xkbcomp >/dev/null && [ -d /usr/share/X11/xkb/symbols ] || { echo "port: xorg-server needs xkbcomp and xkeyboard-config on the build machine, for its keymap" >&2; exit 1; }

src="$(fetch https://www.x.org/releases/individual/xserver/xorg-server-21.1.26.tar.gz 023f05307350a3645084353c81bfb62fe9b9afe2b5e885cabc0892ae87de1f31)"
apply_patches "$src" "$here/xkb-builtin-keymap.patch" "$here/function-casts.patch"
cd "$src"

quietly configure.log env ac_cv_func_epoll_create1=no ./configure "${host_args[@]}" --prefix=/usr \
  --enable-static --disable-shared --disable-docs --disable-devel-docs --disable-unit-tests \
  --without-doxygen --without-xmlto --without-fop --without-xsltproc --without-dtrace \
  --enable-xvfb --disable-xorg --disable-xnest --disable-xquartz --disable-xwin --disable-kdrive --disable-xephyr \
  --disable-glamor --disable-glx --disable-dri --disable-dri2 --disable-dri3 \
  --disable-xv --disable-xvmc --disable-dga --disable-screensaver --disable-xdmcp --disable-xdm-auth-1 \
  --disable-xinerama --disable-xf86vidmode --disable-xace --disable-dpms --disable-record --disable-xres \
  --disable-mitshm --disable-xshmfence --disable-xtrans-send-fds --disable-config-udev --disable-config-udev-kms \
  --disable-config-hal --disable-config-wscons --disable-libdrm --disable-pciaccess --disable-systemd-logind \
  --without-systemd-daemon --disable-linux-acpi --disable-linux-apm --disable-libunwind --disable-input-thread \
  --disable-xfree86-utils --disable-xf86-input-inputtest --disable-secure-rpc --disable-ipv6 \
  --disable-tcp-transport --enable-unix-transport --disable-listen-tcp \
  --with-sha1=libcrypto --with-xkb-path=/usr/share/X11/xkb --with-xkb-output=/tmp \
  --with-xkb-bin-directory=/usr/bin --with-fontrootdir=/usr/share/fonts/X11 --with-default-font-path=built-ins \
  CFLAGS="-O2" CPPFLAGS="-I$ports/dev/include" LDFLAGS="-L$ports/dev/lib -Wl,-u,main"
# (configure links the server with -export-dynamic, for the Xorg server's loadable modules. Here it would
# export every function and keep all of them, among them Popen's fork, which would bring Asyncify.)
quietly build.log make -j4 LD_EXPORT_SYMBOLS_FLAG=
install -D -m 755 hw/vfb/Xvfb "$ports/dev/bin/Xvfb"

# The keymap the patched server reads (see above).
work="$ports/xorg-server-keymap"
rm -rf "$work"; mkdir -p "$work"
cat > "$work/ossys.xkb" <<'XKB'
xkb_keymap {
  xkb_keycodes { include "evdev+aliases(qwerty)" };
  xkb_types { include "complete" };
  xkb_compat { include "complete" };
  xkb_symbols { include "pc+us+inet(evdev)" };
  xkb_geometry { include "pc(pc105)" };
};
XKB
xkbcomp -w 0 -R/usr/share/X11/xkb -xkm "$work/ossys.xkb" "$work/ossys.xkm"
install -D -m 644 "$work/ossys.xkm" "$ports/dev/share/X11/xkb/compiled/ossys.xkm"
mark_built xorg-server
echo "port: xorg-server 21.1.26 (Xvfb)"
