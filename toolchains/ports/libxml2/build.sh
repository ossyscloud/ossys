#!/usr/bin/env bash
# libxml2 2.15.4, the XML parser, as a static library (LinCity-NG reads its data and savegames
# with it, through libxml++). Unpatched. Licence: MIT (Copyright).
#
# Minimal: no Python bindings, no ICU, no zlib (lzma is gone from 2.15), no HTTP, no readline,
# no modules (dlopen);
# with threads (the library's own locks), the SAX, reader, writer, XPath and XInclude parts. Built
# with ossys-cc -pthread into .cache/ports/dev-threads, as SDL is; the library and its headers
# only (no xmllint, xmlcatalog), nothing in the image.
#
# The release is only a .tar.xz: the file is checked here (against
# the GNOME mirror's own .sha256sum) and unpacked with Python's tarfile, whose 'data' filter
# refuses links and names that leave the directory.
source "$(dirname "$0")/../lib.sh"
export OSSYS_CC_THREADS=1
dev="$ports/dev-threads" version=2.15.4
up_to_date libxml2 "$repo/.cache/sysroot-threads/.built-from" && [ -f "$dev/lib/libxml2.a" ] && exit 0

url="https://download.gnome.org/sources/libxml2/${version%.*}/libxml2-$version.tar.xz"
file="$ports/$(basename "$url")" src="$ports/libxml2-$version"
[ -f "$file" ] || curl -fsSL -o "$file" "$url"
echo "98087fd181d9070724f3fbc65c7377db03038eb92bd882374daff44940138821  $file" | sha256sum -c - >/dev/null
rm -rf "$src" && mkdir -p "$src"
python3 -I -c "
import tarfile, sys
t = tarfile.open(sys.argv[1])
ms = [m for m in t.getmembers() if '/' in m.name]
for m in ms: m.name = m.name.split('/', 1)[1]
t.extractall(sys.argv[2], members=ms, filter='data')" "$file" "$src"
cd "$src"
# Its configure insists on a pkg-config that answers (lib.sh gives ports one that finds nothing, as if
# absent); with every optional library off it has nothing to ask it, so a stand-in that knows of no package does.
printf '#!/bin/sh\ncase "$1" in --version) echo 0.29.2 ;; --atleast-pkgconfig-version) exit 0 ;; *) exit 1 ;; esac\n' > no-pkg-config
chmod +x no-pkg-config
PKG_CONFIG="$src/no-pkg-config" quietly configure.log ./configure "${host_args[@]}" --prefix="$dev" --enable-static --disable-shared \
  --without-python --without-icu --without-zlib --without-http --without-readline --without-history \
  --without-modules --without-debug --with-threads CFLAGS="-O2 -pthread"
quietly build.log nice make -j4 libxml2.la
quietly install.log make install-libLTLIBRARIES install-pkgconfigDATA
quietly install-headers.log make -C include install
mark_built libxml2
echo "port: libxml2 $version (threads) -> $(( $(stat -c %s "$dev/lib/libxml2.a") / 1024 )) KiB"
