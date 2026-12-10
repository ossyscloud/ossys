#!/usr/bin/env bash
# file 5.48: /usr/bin/file, with its compiled magic database, /usr/share/misc/magic.mgc. Unpatched.
# Licence: file's own (BSD-2-Clause style; /usr/share/doc/file/COPYING).
#
# The database is compiled by a file of the same version (the format must match), built first for
# the build machine with gcc from the same sources, in a directory of its own. Compressed files are
# looked into (-z) by zlib and libbz2 built in; for other formats file would start the decompressor
# and fork a writer, and fork fails here: file says it cannot. Otherwise nothing forks or jumps:
# built without Asyncify.
source "$(dirname "$0")/../lib.sh"
version=5.48
up_to_date file "$(port zlib)/build.sh" "$(port bzip2)/build.sh" && [ -x "$out/usr/bin/file" ] && exit 0
[ -f "$ports/dev/lib/libz.a" ] && [ -f "$ports/dev/lib/libbz2.a" ] || { echo "port: file needs the zlib and bzip2 ports built first" >&2; exit 1; }

src="$(fetch "https://astron.com/pub/file/file-$version.tar.gz" ed14656883b23a364b4057c05595d93252da9bc473d30106519519d0da141283)"
# The build machine's file, to compile the database.
native="$ports/file-host-$version"
rm -rf "$native" && cp -r "$src" "$native"
(cd "$native" && quietly configure.log env CC=gcc AR=ar RANLIB=ranlib ./configure --disable-shared --enable-static \
  --disable-zlib --disable-bzlib --disable-xzlib --disable-zstdlib --disable-lzlib --disable-lrziplib --disable-libseccomp \
  && quietly build.log make -j"$(nproc)" -C src)

cd "$src"
export OSSYS_CC_NOASYNCIFY=1
quietly configure.log ./configure "${host_args[@]}" --prefix=/usr --datadir=/usr/share --disable-shared --enable-static \
  --enable-zlib --enable-bzlib --disable-xzlib --disable-zstdlib --disable-lzlib --disable-lrziplib \
  --disable-libseccomp --disable-landlock CFLAGS="-O2" CPPFLAGS="-I$ports/dev/include" LDFLAGS="-L$ports/dev/lib"
quietly build.log make -j"$(nproc)" FILE_COMPILE="$native/src/file"
install -D -m 755 src/file "$out/usr/bin/file"
install -D -m 644 magic/magic.mgc "$out/usr/share/misc/magic.mgc"
install -D -m 644 COPYING "$out/usr/share/doc/file/COPYING"
mark_built file
echo "port: file $version: $(( $(stat -c %s src/file) / 1024 )) KiB, magic.mgc $(( $(stat -c %s magic/magic.mgc) / 1024 )) KiB"
