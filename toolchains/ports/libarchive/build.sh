#!/usr/bin/env bash
# libarchive 3.8.11, as a static library for /bin/archivefs (programs/system/archivefs.c), which serves an archive
# as a directory: it reads tar (and pax, ustar, GNU), cpio, 7-Zip, ISO 9660, ar, RAR, LHA, CAB, XAR, WARC and a
# single compressed file, through gzip, bzip2, xz, lzma, lzip and compress, and writes the tars back. Unpatched.
# Licence: BSD-2-Clause, with the files COPYING names under other permissive terms (licences/build.sh stages
# COPYING in /usr/share/doc/libarchive). Nothing of it goes in the image but what archivefs links.
#
# Linked with the ports' own zlib, libbz2 and liblzma (xz-utils installs the unthreaded liblzma into
# .cache/ports/dev); no OpenSSL, Nettle, XML, zstd, lz4 or ACLs: a format or filter they would give is not read.
# The tools (bsdtar, bsdcpio, bsdcat, bsdunzip) are left out. Nothing forks or jumps: no Asyncify.
source "$(dirname "$0")/../lib.sh"
version=3.8.11
dev="$ports/dev"
up_to_date libarchive && [ -f "$dev/lib/libarchive.a" ] && exit 0
for need in libz.a libbz2.a liblzma.a; do
  [ -f "$dev/lib/$need" ] || { echo "port: libarchive needs $dev/lib/$need (pnpm ports zlib bzip2 xz-utils)" >&2; exit 1; }
done

src="$(fetch "https://github.com/libarchive/libarchive/releases/download/v$version/libarchive-$version.tar.xz" a3dc0872b1b39da34dc18ef1b944f0f11ffd37425d70ae04be679279f1cf43d2)"
cd "$src"
export OSSYS_CC_NOASYNCIFY=1
quietly configure.log ./configure "${host_args[@]}" --prefix="$dev" --enable-static --disable-shared \
  --disable-bsdtar --disable-bsdcat --disable-bsdcpio --disable-bsdunzip --disable-acl --disable-xattr \
  --with-zlib --with-bz2lib --with-lzma --without-zstd --without-lz4 --without-lzo2 --without-libb2 \
  --without-cng --without-openssl --without-nettle --without-mbedtls --without-xml2 --without-expat \
  CPPFLAGS="-I$dev/include" LDFLAGS="-L$dev/lib" CFLAGS="-O2"
quietly build.log make -j"$(nproc)" libarchive.la
install -D -m 644 .libs/libarchive.a "$dev/lib/libarchive.a"
install -D -m 644 -t "$dev/include" libarchive/archive.h libarchive/archive_entry.h
mark_built libarchive
echo "port: libarchive $version -> $(( $(stat -c %s "$dev/lib/libarchive.a") / 1024 )) KiB"
