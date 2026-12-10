#!/usr/bin/env bash
# Info-ZIP Zip 3.0: /usr/bin/zip. Licence: Info-ZIP's (BSD-style; /usr/share/doc/zip/LICENSE). Zip 3.0
# (2008) is the last release; the fixes made since are Debian's patches, from zip_3.0-16.debian.tar.xz,
# applied in the order of their series. Without zipnote, zipsplit and zipcloak, and without bzip2
# compression (deflate and store). zip -T runs unzip by system(), which the kernel starts;
# nothing forks or jumps (the setjmp is the Windows DLL's): built without Asyncify.
source "$(dirname "$0")/../lib.sh"
up_to_date zip && [ -x "$out/usr/bin/zip" ] && exit 0

src="$(fetch https://downloads.sourceforge.net/project/infozip/Zip%203.x%20%28latest%29/3.0/zip30.tar.gz f0e8bb1f9b7eb0b01285495a2699df3a4b766784c1765a8f1aeedf63c0806369)"
deb="$ports/zip_3.0-16.debian.tar.xz"
[ -f "$deb" ] || curl -fsSL -o "$deb" https://deb.debian.org/debian/pool/main/z/zip/zip_3.0-16.debian.tar.xz
echo "fa79a0226f00f487b290489f62e1cd7f4a338df529a1e413fea4d168b8eee8f7  $deb" | sha256sum -c - >/dev/null
cd "$src"
tar -xf "$deb"
while read -r p; do
  case "$p" in ''|'#'*) continue ;; esac
  patch -s -p1 < "debian/patches/$p"
done < debian/patches/series

export OSSYS_CC_NOASYNCIFY=1
# (unix/configure, which "make generic" runs, finds no large-file support when it cannot run its test
# program; the flags it chooses otherwise are given here, with large files.)
quietly build.log make -f unix/Makefile zip CC="$CC" CPP="$CC -E" OCRCU8="crc32_.o" LFLAGS2="" \
  CFLAGS="-O2 -I. -DUNIX -DUIDGID_NOT_16BIT -DUNICODE_SUPPORT -DHAVE_DIRENT_H -DHAVE_TERMIOS_H -DLARGE_FILE_SUPPORT -DZIP64_SUPPORT"
install -D -m 755 zip "$out/usr/bin/zip"
install -D -m 644 LICENSE "$out/usr/share/doc/zip/LICENSE"
mark_built zip
echo "port: zip 3.0 (Debian 3.0-16 patches): $(( $(stat -c %s zip) / 1024 )) KiB"
