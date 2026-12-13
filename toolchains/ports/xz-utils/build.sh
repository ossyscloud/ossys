#!/usr/bin/env bash
# The xz program from XZ Utils 5.8.4: /bin/xz, with unxz, xzcat, lzma, unlzma and lzcat (the same
# program, which goes by its name). tar's -J runs it. Unpatched. Licence: 0BSD for xz and liblzma
# (/usr/share/doc/xz/COPYING*). The xz port beside this one builds liblzma alone, threaded, for the
# games; this recipe unpacks the same release into a directory of its own and builds the program
# without threads (no -T: one thread compresses), with its own liblzma linked in. xzdec, lzmainfo
# and the xzgrep/xzdiff/xzless scripts are left out. Nothing forks or jumps: no Asyncify. Its liblzma, built so,
# is also installed into .cache/ports/dev for libarchive.
source "$(dirname "$0")/../lib.sh"
version=5.8.4
up_to_date xz-utils && [ -x "$out/bin/xz" ] && [ -f "$ports/dev/lib/liblzma.a" ] && exit 0

tarball="$ports/xz-$version.tar.gz"
[ -f "$tarball" ] || curl -fsSL -o "$tarball" "https://github.com/tukaani-project/xz/releases/download/v$version/xz-$version.tar.gz"
echo "0014c7886930454fe8bd4228665b51af55eeae560ea135c9c4cd33f55b2591d9  $tarball" | sha256sum -c - >/dev/null
src="$ports/xz-utils-$version"
rm -rf "$src" && mkdir -p "$src" && tar -xf "$tarball" -C "$src" --strip-components=1
cd "$src"
# (mythread.h takes every WebAssembly target but Emscripten's to have no signals, as WASI has none;
# OSSys has them, and xz's handlers restore the terminal and remove a half-written file.)
sed -i 's/(!defined(__wasm__) || defined(__EMSCRIPTEN__))/1/' src/common/mythread.h
grep -q '^		&& 1$' src/common/mythread.h
export OSSYS_CC_NOASYNCIFY=1
quietly configure.log ./configure "${host_args[@]}" --enable-static --disable-shared \
  --disable-xzdec --disable-lzmadec --disable-lzmainfo --disable-scripts --disable-doc --disable-nls \
  --enable-threads=no --disable-sandbox CFLAGS="-O2"
quietly build.log make -j"$(nproc)" -C src/liblzma
quietly build.log make -j"$(nproc)" -C src/xz
for n in xz unxz xzcat lzma unlzma lzcat; do install -m 755 src/xz/xz "$out/bin/$n"; done
# (Its liblzma, unthreaded, for the ports that link it: libarchive.)
install -D -m 644 src/liblzma/.libs/liblzma.a "$ports/dev/lib/liblzma.a"
install -D -m 644 src/liblzma/api/lzma.h "$ports/dev/include/lzma.h"
mkdir -p "$ports/dev/include/lzma" && install -m 644 src/liblzma/api/lzma/*.h "$ports/dev/include/lzma/"
install -D -m 644 COPYING "$out/usr/share/doc/xz/COPYING"
install -D -m 644 COPYING.0BSD "$out/usr/share/doc/xz/COPYING.0BSD"
mark_built xz-utils
echo "port: xz $version: $(( $(stat -c %s src/xz/xz) / 1024 )) KiB"
