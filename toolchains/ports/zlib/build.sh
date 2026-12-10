#!/usr/bin/env bash
# zlib 1.4, as a static library for other ports to link (Python's zlib module). Unpatched.
# Nothing of it goes in the image: it is installed under .cache/ports/dev, not .cache/ports/out.
#
# OSSYS_PORT_THREADS=1: the flavour for programs with threads, built with
# ossys-cc -pthread into .cache/ports/dev-threads with a stamp of its own (zlib-threads). The
# unthreaded library, which curl, git and dropbear link, is not touched.
source "$(dirname "$0")/../lib.sh"
dev="$ports/dev" name=zlib
if [ -n "${OSSYS_PORT_THREADS:-}" ]; then
  export OSSYS_CC_THREADS=1
  dev="$ports/dev-threads" name=zlib-threads
  # (up_to_date works out the stamp, this recipe's and the threaded libc's; the flavour keeps its own.)
  up_to_date zlib "$repo/.cache/sysroot-threads/.built-from" || true
  [ "$(cat "$ports/.$name.built" 2>/dev/null)" = "$want" ] && exit 0
else
  up_to_date zlib && exit 0
fi

src="$(fetch https://github.com/madler/zlib/releases/download/v1.4/zlib-1.4.tar.gz 02dd159783677a749c04adbdd02b55b8a2bcc7e054f51b76b549199a916ad584)"
cd "$src"
# zlib's configure is its own script, not autoconf's: it takes the compiler from the environment.
CFLAGS="-O2" quietly configure.log ./configure --static --prefix="$dev"
quietly build.log make -j"$(nproc)" libz.a
install -D -m 644 libz.a "$dev/lib/libz.a"
install -D -m 644 -t "$dev/include" zlib.h zconf.h
mark_built "$name"
echo "port: $name 1.4"
