#!/usr/bin/env bash
# ncurses 6.6, as a static library for other ports to link (Vim's terminal handling; later,
# anything that draws with curses). Unpatched. Nothing of it goes in the image: it is installed
# under .cache/ports/dev, not .cache/ports/out.
#
# There is no terminfo database in the image. The descriptions of the terminals ossys has are
# compiled into the library instead ("fallbacks"): the console and the Terminal are xterm.js,
# and TERM is xterm-256color. The build machine's tic and infocmp turn ncurses' own
# terminfo.src into that table. A database in /usr/share/terminfo would still be read first.
source "$(dirname "$0")/../lib.sh"
up_to_date ncurses && exit 0

src="$(fetch https://ftp.gnu.org/gnu/ncurses/ncurses-6.6.tar.gz 355b4cbbed880b0381a04c46617b7656e362585d52e9cf84a67e2009b749ff11)"
cd "$src"
quietly configure.log ./configure "${host_args[@]}" --prefix="$ports/dev" --with-build-cc=gcc \
  --enable-widec --without-shared --without-debug --without-cxx --without-cxx-binding --without-ada \
  --without-progs --without-tests --without-manpages --disable-db-install --disable-home-terminfo \
  --with-default-terminfo-dir=/usr/share/terminfo --with-terminfo-dirs=/usr/share/terminfo \
  --with-fallbacks=xterm-256color,xterm,xterm-color,vt100,dumb \
  --with-tic-path="$(command -v tic)" --with-infocmp-path="$(command -v infocmp)" \
  CFLAGS="-O2"
quietly build.log make -j"$(nproc)"
quietly install.log make install.libs install.includes
[ -f "$ports/dev/lib/libncursesw.a" ]
mark_built ncurses
echo "port: ncurses 6.6"
