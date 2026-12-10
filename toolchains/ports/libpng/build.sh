#!/usr/bin/env bash
# libpng 1.6.59, as a static library for other ports to link (nxcomp, the X2Go proxy's library:
# components/ossys-gnu/ports/nx-libs), over the zlib port. Unpatched. Nothing of it goes in the image: it is
# installed under .cache/ports/dev, not .cache/ports/out (the library and its three headers only;
# no pngfix or png-fix-itxt). No hardware-specific code (there is none for WebAssembly).
#
# Licence: the PNG Reference Library License version 2 (LICENSE): use, copy, modify and distribute
# for any purpose, the origin not misrepresented, altered versions marked as such, the notice kept.
#
# OSSYS_PORT_THREADS=1: the flavour for programs with threads (SDL's
# games, FreeType), built with ossys-cc -pthread into .cache/ports/dev-threads over the threaded
# zlib, with a stamp of its own (libpng-threads). The unthreaded library is not touched.
source "$(dirname "$0")/../lib.sh"
dev="$ports/dev" name=libpng
if [ -n "${OSSYS_PORT_THREADS:-}" ]; then
  export OSSYS_CC_THREADS=1
  dev="$ports/dev-threads" name=libpng-threads
  # (up_to_date works out the stamp, this recipe's and the threaded libc's; the flavour keeps its own.)
  up_to_date libpng "$(port zlib)/build.sh" "$repo/.cache/sysroot-threads/.built-from" || true
  [ "$(cat "$ports/.$name.built" 2>/dev/null)" = "$want" ] && [ -f "$dev/lib/libpng.a" ] && exit 0
else
  up_to_date libpng "$(port zlib)/build.sh" && [ -f "$dev/lib/libpng.a" ] && exit 0
fi
[ -f "$dev/lib/libz.a" ] || { echo "port: $name needs the zlib port built first" >&2; exit 1; }

src="$(fetch https://download.sourceforge.net/libpng/libpng-1.6.59.tar.gz 86a3e4b501f7f50e392c4e456ea158893e9a595b1c63eb88c7bb9f6cf8772dad)"
cd "$src"
quietly configure.log ./configure "${host_args[@]}" --prefix="$dev" --enable-static --disable-shared \
  --disable-hardware-optimizations --disable-tools --without-binconfigs \
  CFLAGS="-O2" CPPFLAGS="-I$dev/include" LDFLAGS="-L$dev/lib"
quietly build.log make -j4 libpng16.la
install -D -m 644 .libs/libpng16.a "$dev/lib/libpng16.a"
ln -sf libpng16.a "$dev/lib/libpng.a"
install -D -m 644 -t "$dev/include" png.h pngconf.h pnglibconf.h
mark_built "$name"
echo "port: $name 1.6.59 -> $(( $(stat -c %s "$dev/lib/libpng16.a") / 1024 )) KiB"
