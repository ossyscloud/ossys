#!/usr/bin/env bash
# libarchive 3.8.11 in the flavour for programs with threads (GIMP, which unpacks its extensions with it:
# components/ossys-graphics, whose recipe runs this; not listed in ports.json). The same release as
# toolchains/ports/libarchive and the same configuration but for bzip2 (there is no threaded libbz2), unpacked into
# a directory of this recipe's own, so a build of that recipe is never disturbed; built with ossys-cc -pthread into
# .cache/ports/dev-threads, with a libarchive.pc. Unpatched. Licence: BSD-2-Clause, as that recipe says. Nothing of
# it goes in the image but its licence.
source "$(dirname "$0")/../lib.sh"
export OSSYS_CC_THREADS=1
version=3.8.11
dev="$ports/dev-threads"
up_to_date libarchive-threads "$repo/.cache/sysroot-threads/.built-from" && [ -f "$dev/lib/libarchive.a" ] && exit 0
for need in libz.a liblzma.a; do
  [ -f "$dev/lib/$need" ] || { echo "port: libarchive-threads needs $dev/lib/$need" >&2; exit 1; }
done

file="$(fetch_file "https://github.com/libarchive/libarchive/releases/download/v$version/libarchive-$version.tar.xz" a3dc0872b1b39da34dc18ef1b944f0f11ffd37425d70ae04be679279f1cf43d2)" || exit 1
src="$ports/libarchive-threads"
rm -rf "$src" && mkdir -p "$src" "$dev/lib/pkgconfig"
tar -xf "$file" -C "$src" --strip-components=1
cd "$src"
export OSSYS_CC_NOASYNCIFY=1
quietly configure.log ./configure "${host_args[@]}" --prefix="$dev" --enable-static --disable-shared \
  --disable-bsdtar --disable-bsdcat --disable-bsdcpio --disable-bsdunzip --disable-acl --disable-xattr \
  --with-zlib --without-bz2lib --with-lzma --without-zstd --without-lz4 --without-lzo2 --without-libb2 \
  --without-cng --without-openssl --without-nettle --without-mbedtls --without-xml2 --without-expat \
  CPPFLAGS="-I$dev/include" LDFLAGS="-L$dev/lib" CFLAGS="-O2 -pthread"
quietly build.log make -j"$(nproc)" libarchive.la
install -D -m 644 .libs/libarchive.a "$dev/lib/libarchive.a"
install -D -m 644 -t "$dev/include" libarchive/archive.h libarchive/archive_entry.h
cat > "$dev/lib/pkgconfig/libarchive.pc" <<EOT
prefix=$dev
libdir=\${prefix}/lib
includedir=\${prefix}/include
Name: libarchive
Description: library that can create and read several streaming archive formats (OSSys, threads; toolchains/ports/libarchive-threads)
Version: $version
Libs: -L\${libdir} -larchive
Libs.private: -llzma -lz
Cflags: -I\${includedir}
EOT
mark_built libarchive-threads
echo "port: libarchive $version (threads) -> $(( $(stat -c %s "$dev/lib/libarchive.a") / 1024 )) KiB"
