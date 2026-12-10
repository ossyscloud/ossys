#!/usr/bin/env bash
# libX11 1.8.14 (Xlib), on libxcb as its transport. Unpatched. Static; installed under .cache/ports/dev.
#
# Built without thread support (--disable-xthreads: the C library is unthreaded, and no X program here
# has threads), without the loadable Xcursor hook (it would dlopen libXcursor), with no TCP or IPv6 (only
# the Unix socket: OSSys listens on nothing else), without XF86BigFont (the server has none) and without
# the compose cache (it writes cache files; the tables are small enough to parse). XKB and the Xlib
# locale code are on. makekeys, a build tool, is compiled for the build machine by the release's own
# CC_FOR_BUILD rule. XlibInt.c calls ioctl(FIONREAD) but includes <sys/ioctl.h> only when built with
# threads (glibc's headers bring it in by another way; musl's do not), so it is included from the
# command line.
#
# What the image needs of it (staged under .cache/ports/x11/root/usr/share/X11): XErrorDB (for error
# messages) and XKeysymDB, and a subset of the locale data: locale.alias, and locale.dir and compose.dir
# cut to the C, en_US.UTF-8, iso8859-1 and iso8859-15 directories. With no LANG the C library's
# locale is C.UTF-8, which locale.alias maps to en_US.UTF-8.
source "$(dirname "$0")/../lib.sh"
source "$(port xorgproto)/x11.sh"
source "$(port x11-clients)/xbuild.sh"
x_up_to_date libx11 libxcb && exit 0
x_need libxcb.a xproto.pc

src="$(fetch https://www.x.org/releases/individual/lib/libX11-1.8.14.tar.gz ebb8a58549ddde50aa2e742b3b256557f451053d173be8dbfc2e8ac078eee1d6)"
cd "$src"
X_CPPFLAGS="-include sys/ioctl.h" x_library --disable-xthreads --disable-thread-safety-constructor --disable-loadable-xcursor --disable-loadable-i18n \
  --enable-unix-transport --disable-tcp-transport --disable-ipv6 \
  --disable-xf86bigfont --disable-composecache --without-launchd --without-perl --disable-lint-library \
  --with-keysymdefdir="$xdev/include/X11"
[ -f "$xdev/lib/libX11.a" ] && [ -f "$xdev/lib/libX11-xcb.a" ]

# The locale data, cut down (see above).
loc="$xroot/usr/share/X11/locale"
keep="C en_US.UTF-8 iso8859-1 iso8859-15"
for d in "$loc"/*/; do
  n="$(basename "$d")"
  case " $keep " in *" $n "*) ;; *) rm -rf "$d" ;; esac
done
for f in locale.dir compose.dir; do
  python3 -I - "$loc/$f" $keep <<'PY'
import sys
path, keep = sys.argv[1], set(sys.argv[2:])
lines = open(path).read().splitlines()
out = [l for l in lines if not l.strip() or l.lstrip().startswith("#") or l.split("/", 1)[0].strip() in keep]
open(path, "w").write("\n".join(out) + "\n")
PY
done
x_mark_built libx11
echo "port: libX11 1.8.14${xflavour:+ (threads)}"
