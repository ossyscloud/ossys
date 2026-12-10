#!/usr/bin/env bash
# liblzma from XZ Utils 5.8.4, as a static library: the .xz and .lzma formats, which OpenTTD's
# savegames and downloaded content use. Unpatched. Licence: liblzma is 0BSD (COPYING).
#
# Threads only, as SDL is: built with ossys-cc -pthread (its own multithreaded coder included)
# into .cache/ports/dev-threads. The library alone: no xz, xzdec or scripts, nothing in the image.
# (The release is also a .tar.gz, so lib.sh's fetch unpacks it.)
source "$(dirname "$0")/../lib.sh"
export OSSYS_CC_THREADS=1
dev="$ports/dev-threads" version=5.8.4
up_to_date xz "$repo/.cache/sysroot-threads/.built-from" && [ -f "$dev/lib/liblzma.a" ] && exit 0

src="$(fetch "https://github.com/tukaani-project/xz/releases/download/v$version/xz-$version.tar.gz" 0014c7886930454fe8bd4228665b51af55eeae560ea135c9c4cd33f55b2591d9)"
cd "$src"
quietly configure.log ./configure "${host_args[@]}" --prefix="$dev" --enable-static --disable-shared \
  --disable-xz --disable-xzdec --disable-lzmadec --disable-lzmainfo --disable-lzma-links --disable-scripts \
  --disable-doc --disable-nls --enable-threads=posix --disable-sandbox CFLAGS="-O2 -pthread"
quietly build.log nice make -j4 -C src/liblzma
quietly install.log make -C src/liblzma install
mark_built xz
echo "port: liblzma (xz) $version (threads) -> $(( $(stat -c %s "$dev/lib/liblzma.a") / 1024 )) KiB"
