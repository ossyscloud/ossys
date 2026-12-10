#!/usr/bin/env bash
# libedit 20260512-3.1 (BSD licensed: NetBSD's line editor, as packaged by thrysoee.dk), as a static
# library for other ports to link: Python's readline module (--with-readline=editline) and the sqlite3
# shell. Chosen over GNU readline, which is GPL-3.0: linked into /bin/python it would make Python a GPL
# program. Unpatched. Nothing of it goes in the image: it is installed under .cache/ports/dev.
#
# It needs a termcap library: ncurses' (toolchains/ports/ncurses, with the terminals' descriptions
# compiled in). OSSYS_PORT_THREADS=1: the flavour for programs with threads, built with ossys-cc -pthread
# into .cache/ports/dev-threads with a stamp of its own (libedit-threads). A threaded program can link
# only libraries built with threads, and the ncurses recipe has no such flavour; so this one builds
# ncurses' library itself for it, with the ncurses recipe's configuration, into dev-threads (the
# unthreaded ncurses, which Vim links, is not touched, and its recipe not changed).
source "$(dirname "$0")/../lib.sh"
dev="$ports/dev" name=libedit
if [ -n "${OSSYS_PORT_THREADS:-}" ] && [ "${OSSYS_PORT_THREADS}" != 0 ]; then
  export OSSYS_CC_THREADS=1
  dev="$ports/dev-threads" name=libedit-threads
  up_to_date libedit "$repo/.cache/sysroot-threads/.built-from" || true
  [ "$(cat "$ports/.$name.built" 2>/dev/null)" = "$want" ] && exit 0
  # ncurses' library, threaded (the same configuration as toolchains/ports/ncurses/build.sh).
  # (Unpacked in a directory of its own, not the ncurses recipe's.)
  tarball="$ports/ncurses-6.6.tar.gz"
  [ -f "$tarball" ] || curl -fsSL -o "$tarball" https://ftp.gnu.org/gnu/ncurses/ncurses-6.6.tar.gz
  echo "355b4cbbed880b0381a04c46617b7656e362585d52e9cf84a67e2009b749ff11  $tarball" | sha256sum -c - >/dev/null
  nc="$ports/ncurses-6.6-threads"
  rm -rf "$nc"; mkdir -p "$nc"; tar -xzf "$tarball" -C "$nc" --strip-components=1
  (cd "$nc" && quietly configure.log ./configure "${host_args[@]}" --prefix="$dev" --with-build-cc=gcc \
    --enable-widec --without-shared --without-debug --without-cxx --without-cxx-binding --without-ada \
    --without-progs --without-tests --without-manpages --disable-db-install --disable-home-terminfo \
    --with-default-terminfo-dir=/usr/share/terminfo --with-terminfo-dirs=/usr/share/terminfo \
    --with-fallbacks=xterm-256color,xterm,xterm-color,vt100,dumb \
    --with-tic-path="$(command -v tic)" --with-infocmp-path="$(command -v infocmp)" \
    CFLAGS="-O2" && quietly build.log make -j"$(nproc)" && quietly install.log make install.libs install.includes)
  rm -rf "$nc"
else
  [ -f "$dev/lib/libncursesw.a" ] || "$(port ncurses)/build.sh"
  up_to_date libedit "$ports/.ncurses.built" && exit 0
fi
[ -f "$dev/lib/libncursesw.a" ] || { echo "port: libedit needs ncurses' library in $dev" >&2; exit 1; }

src="$(fetch https://thrysoee.dk/editline/libedit-20260512-3.1.tar.gz 432d5e7ea8b0116dd39f2eca7bc11d0eed77faa6b77ea526ace89907c23ea4a0)"
cd "$src"
# (musl's wchar_t holds ISO 10646 characters, as it says in <stdc-predef.h>, which clang does not read here.)
# Its configure looks for tgetent in -lncurses (or curses, termcap, tinfo); ours is the wide one, ncursesw.
mkdir -p termlib && ln -sf "$dev/lib/libncursesw.a" termlib/libncurses.a
quietly configure.log ./configure "${host_args[@]}" --prefix="$dev" --disable-shared --enable-static --disable-examples \
  CFLAGS="-O2" CPPFLAGS="-D__STDC_ISO_10646__=201206L -I$dev/include/ncursesw -I$dev/include" LDFLAGS="-L$PWD/termlib"
quietly build.log make -j"$(nproc)"
quietly install.log make install
# Its own wcsdup is compiled whatever configure found (src/wcsdup.c tests HAVE_WCSDUP before it includes
# config.h): a second definition of the C library's, which a program that links the whole C library, as
# Python does, refuses. Taken out.
"$AR" d "$dev/lib/libedit.a" wcsdup.o
[ -f "$dev/lib/libedit.a" ] && [ -f "$dev/include/editline/readline.h" ]
mark_built "$name"
echo "port: $name 20260512-3.1"
