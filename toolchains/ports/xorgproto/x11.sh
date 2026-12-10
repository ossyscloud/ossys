# Shared by the X ports (xorgproto, xtrans, libxau, libxkbfile, libfontenc, libxfont2, pixman,
# xorg-server). Source it after lib.sh. Everything is installed as static libraries and headers
# under .cache/ports/dev; nothing of it goes in the image.
#
# The X ports' configure scripts are given the small pkg-config beside this file, which reads only the
# .pc files the X ports install under dev (never the build machine's).
x11="$(port xorgproto)"
export PKG_CONFIG="$x11/pkg-config"
# OSSYS_PORT_THREADS=1: the flavour for programs with threads (the GTK stack: components/ossys-lgpl/ports/gtk3/NOTES.md),
# built with ossys-cc -pthread into .cache/ports/dev-threads, each with a stamp of its own (<name>-threads), by
# the recipes GTK links (xorgproto, xtrans, xcb-proto, libxau, libxcb, libx11, libxext, libxrender, libxfixes, libxi,
# libxrandr, libxcursor, pixman). WebAssembly cannot link an object built without atomics into a program whose
# memory is shared. The unthreaded libraries are not touched.
xdev="$ports/dev" xflavour=""
if [ -n "${OSSYS_PORT_THREADS:-}" ]; then
  export OSSYS_CC_THREADS=1
  xdev="$ports/dev-threads" xflavour=-threads
fi
export PKG_CONFIG_LIBDIR="$xdev/lib/pkgconfig:$xdev/share/pkgconfig"
unset PKG_CONFIG_PATH
mkdir -p "$xdev/lib/pkgconfig" "$xdev/share/pkgconfig"

# x_stamp <name> [files...]: up_to_date for the flavour being built (the threaded one also by the threaded C
# library); x_mark_built <name> marks it built.
x_stamp() {
  local name="$1"; shift
  if [ -z "$xflavour" ]; then up_to_date "$name" "$@"; return; fi
  up_to_date "$name" "$@" "$repo/.cache/sysroot-threads/.built-from" || true
  [ "$(cat "$ports/.$name$xflavour.built" 2>/dev/null)" = "$want" ]
}
x_mark_built() { mark_built "$1$xflavour"; }

# fetch_xz <url> <sha256>: as lib.sh's fetch, for a .tar.xz (Python's tarfile unpacks it, with the
# 'data' filter, which refuses links and names that leave the directory).
fetch_xz() {
  local file="$ports/$(basename "$1")"
  [ -f "$file" ] || curl -fsSL -o "$file" "$1"
  echo "$2  $file" | sha256sum -c - >/dev/null
  local dir="$ports/$(basename "$1" .tar.xz)"
  rm -rf "$dir"
  mkdir -p "$dir"
  python3 -I -c "
import tarfile, sys
t = tarfile.open(sys.argv[1])
ms = [m for m in t.getmembers() if '/' in m.name]
for m in ms: m.name = m.name.split('/', 1)[1]
t.extractall(sys.argv[2], members=ms, filter='data')" "$file" "$dir"
  echo "$dir"
}

# apply_patches <dir> <patch...>: applies patch files (unified diffs, -p1) to an unpacked source, by git
# apply (stricter than patch(1): no fuzz), kept from treating the repository it sits in as its own.
apply_patches() {
  local dir="$1"; shift
  local p
  for p in "$@"; do
    (cd "$dir" && GIT_CEILING_DIRECTORIES="$(dirname "$dir")" git apply -p1 "$p")
  done
}
