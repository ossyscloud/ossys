#!/usr/bin/env bash
# clear, tput and tset (with reset, the same program under another name) from ncurses 6.6, installed
# in /usr/bin. Licence: ncurses' own (MIT-X11 style; /usr/share/doc/ncurses/COPYING). A recipe of its
# own beside the ncurses port, so that the library and what links it are not rebuilt for these:
# the same tarball, configured as the ncurses port is (the xterm descriptions compiled in, no
# terminfo database) with the programs on, unpacked into a directory of its own.
#
# None of them forks or jumps: built without Asyncify.
source "$(dirname "$0")/../lib.sh"
up_to_date ncurses-progs "$(port ncurses)/build.sh" && [ -x "$out/usr/bin/tput" ] && exit 0

tarball="$ports/ncurses-6.6.tar.gz"
[ -f "$tarball" ] || curl -fsSL -o "$tarball" https://ftp.gnu.org/gnu/ncurses/ncurses-6.6.tar.gz
echo "355b4cbbed880b0381a04c46617b7656e362585d52e9cf84a67e2009b749ff11  $tarball" | sha256sum -c - >/dev/null
src="$ports/ncurses-progs-6.6"
rm -rf "$src" && mkdir -p "$src" && tar -xf "$tarball" -C "$src" --strip-components=1
cd "$src"
export OSSYS_CC_NOASYNCIFY=1
quietly configure.log ./configure "${host_args[@]}" --prefix=/usr --with-build-cc=gcc \
  --enable-widec --without-shared --without-debug --without-cxx --without-cxx-binding --without-ada \
  --without-tests --without-manpages --disable-db-install --disable-home-terminfo \
  --with-default-terminfo-dir=/usr/share/terminfo --with-terminfo-dirs=/usr/share/terminfo \
  --with-fallbacks=xterm-256color,xterm,xterm-color,vt100,dumb \
  --with-tic-path="$(command -v tic)" --with-infocmp-path="$(command -v infocmp)" \
  CFLAGS="-O2"
quietly build.log make -j"$(nproc)" -C include
quietly build.log make -j"$(nproc)" -C ncurses libs
# (ncurses brackets its library with -static and -dynamic, as for gcc; ossys-cc's -dynamic is something
# else, a program that loads libraries: the library is named plainly.)
quietly progs.log make -j"$(nproc)" -C progs clear tput tset LIBS_TINFO=-lncursesw LIBS_TIC=-lncursesw
for p in clear tput tset; do install -D -m 755 "progs/$p" "$out/usr/bin/$p"; done
ln -sf tset "$out/usr/bin/reset"
install -D -m 644 COPYING "$out/usr/share/doc/ncurses/COPYING"
mark_built ncurses-progs
echo "port: ncurses 6.6 programs (clear $(( $(stat -c %s progs/clear) / 1024 )) KiB, tput $(( $(stat -c %s progs/tput) / 1024 )) KiB, tset $(( $(stat -c %s progs/tset) / 1024 )) KiB)"
