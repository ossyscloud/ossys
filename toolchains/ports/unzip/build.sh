#!/usr/bin/env bash
# Info-ZIP UnZip 6.0: /usr/bin/unzip, with zipinfo (the same program, which goes by its name). Licence:
# Info-ZIP's (BSD-style; /usr/share/doc/unzip/LICENSE). UnZip 6.0 (2009) is the last release; the
# fixes made since (the CVEs from 2014 to 2026, zip64 and large-file reports, Unix timestamps and
# owners) are Debian's patches, from unzip_6.0-32.debian.tar.xz, applied in the order of their series.
# Built as Debian builds it (Unicode names, large files, bzip2 by the bzip2 port's libbz2), without
# funzip, unzipsfx and zipgrep. Nothing forks or jumps: built without Asyncify.
source "$(dirname "$0")/../lib.sh"
up_to_date unzip "$(port bzip2)/build.sh" && [ -x "$out/usr/bin/unzip" ] && exit 0
[ -f "$ports/dev/lib/libbz2.a" ] || { echo "port: unzip needs the bzip2 port built first" >&2; exit 1; }

src="$(fetch https://downloads.sourceforge.net/project/infozip/UnZip%206.x%20%28latest%29/UnZip%206.0/unzip60.tar.gz 036d96991646d0449ed0aa952e4fbe21b476ce994abc276e49d30e686708bd37)"
deb="$ports/unzip_6.0-32.debian.tar.xz"
[ -f "$deb" ] || curl -fsSL -o "$deb" https://deb.debian.org/debian/pool/main/u/unzip/unzip_6.0-32.debian.tar.xz
echo "b84bd393d0ff68740a013b9f82d4538cefaa6f293ae2741c143d0feff2a136f4  $deb" | sha256sum -c - >/dev/null
cd "$src"
tar -xf "$deb"
while read -r p; do
  case "$p" in ''|'#'*) continue ;; esac
  patch -s -p1 < "debian/patches/$p"
done < debian/patches/series

export OSSYS_CC_NOASYNCIFY=1
# (unix/configure, which "make generic" runs, takes our compiler for one without fchmod, errno or
# opendir; the flags are given here instead. UnZip knows Linux by "linux", which clang does not define.)
defs="-DUNIX -Dlinux -DLARGE_FILE_SUPPORT -DUNICODE_SUPPORT -DUNICODE_WCHAR -DUTF8_MAYBE_NATIVE -DNO_LCHMOD -DDATE_FORMAT=DF_YMD -DIZ_HAVE_UXUIDGID -DNO_WORKING_ISPRINT -DHAVE_TERMIOS_H -DHAVE_DIRENT_H"
quietly build.log make -f unix/Makefile unzip CC="$CC" LD="$CC" AS="$CC" \
  CF="-O2 -I. -I$ports/dev/include $defs" LF2="-L$ports/dev/lib" D_USE_BZ2=-DUSE_BZIP2 L_BZ2=-lbz2
install -D -m 755 unzip "$out/usr/bin/unzip"
install -m 755 unzip "$out/usr/bin/zipinfo"
install -D -m 644 LICENSE "$out/usr/share/doc/unzip/LICENSE"
mark_built unzip
echo "port: unzip 6.0 (Debian 6.0-32 patches): $(( $(stat -c %s unzip) / 1024 )) KiB"
