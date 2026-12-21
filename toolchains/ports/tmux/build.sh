#!/usr/bin/env bash
# tmux 3.8a: /usr/bin/tmux. Licence: ISC (tmux's own files; the compat/ files it carries are ISC, BSD-2-Clause and
# BSD-3-Clause, each saying so at its head; COPYING), statically linked with the libevent port (BSD-3-Clause) and
# the ncurses port (MIT-style); their texts in /usr/share/doc/tmux. Unpatched.
#
# tmux is a client and a server: the first client forks the server, which outlives it, listens on an AF_UNIX
# socket in /tmp/tmux-<uid>/, takes each client's terminal by SCM_RIGHTS and runs each pane in a pseudo-terminal by
# forkpty; run-shell and #() fork too. So it keeps Asyncify.
#
# Terminal descriptions: the ncurses library has the xterm ones compiled in and reads /usr/share/terminfo first.
# Inside tmux TERM is tmux-256color (--with-TERM; the default "screen" when configure cannot run its probe), so this
# recipe compiles tmux, tmux-256color, screen and screen-256color from ncurses 6.6's own terminfo.src (the ncurses
# port's tarball) with the build machine's tic into /usr/share/terminfo, where the programs run in a pane (vim, less,
# nano, top...) and screen's find them. Nothing else is in that directory.
source "$(dirname "$0")/../lib.sh"
up_to_date tmux "$(port ncurses)/build.sh" "$(port libevent)/build.sh" && [ -x "$out/usr/bin/tmux" ] && exit 0
[ -f "$ports/dev/lib/libncursesw.a" ] || { echo "port: tmux needs the ncurses port built first" >&2; exit 1; }
[ -f "$ports/dev/lib/libevent_core.a" ] || "$(port libevent)/build.sh"

url=https://github.com/tmux/tmux/releases/download/3.8a/tmux-3.8a.tar.gz sha=fabf29af2d69e2760f3d07aed912f281907290a25ec4459e31e4b8cff154d0c9
src="$(fetch "$url" "$sha")"
cd "$src"
quietly configure.log ./configure "${host_args[@]}" --prefix=/usr --with-TERM=tmux-256color \
  LIBEVENT_CORE_CFLAGS="-I$ports/dev/include" LIBEVENT_CORE_LIBS="-L$ports/dev/lib -levent_core" \
  LIBTINFOW_CFLAGS="-I$ports/dev/include -I$ports/dev/include/ncursesw" LIBTINFOW_LIBS="-L$ports/dev/lib -lncursesw" \
  YACC=false CFLAGS="-O2"
quietly build.log make -j"$(nproc)"
install -D -m 755 tmux "$out/usr/bin/tmux"

# The terminal descriptions, from the ncurses port's tarball.
tarball="$ports/ncurses-6.6.tar.gz"
[ -f "$tarball" ] || { echo "port: tmux needs $tarball (the ncurses port fetches it)" >&2; exit 1; }
echo "355b4cbbed880b0381a04c46617b7656e362585d52e9cf84a67e2009b749ff11  $tarball" | sha256sum -c - >/dev/null
tar -xzOf "$tarball" ncurses-6.6/misc/terminfo.src > terminfo.src
rm -rf "$out/usr/share/terminfo" && mkdir -p "$out/usr/share/terminfo"
tic -x -o "$out/usr/share/terminfo" -e tmux,tmux-256color,screen,screen-256color terminfo.src
[ -f "$out/usr/share/terminfo/t/tmux-256color" ] && [ -f "$out/usr/share/terminfo/s/screen" ]

doc="$out/usr/share/doc/tmux"
rm -rf "$doc" && mkdir -p "$doc/libraries"
install -m 644 COPYING "$doc/COPYING"
install -m 644 "$ports/dev/share/doc/libevent/LICENSE" "$doc/libraries/libevent.LICENSE"
tar -xzOf "$tarball" ncurses-6.6/COPYING > "$doc/libraries/ncurses.COPYING"
cat > "$doc/SOURCE" <<EOT
tmux 3.8a (https://github.com/tmux/tmux): /usr/bin/tmux, as built for OSSys.
Source: $url
SHA-256: $sha
Licence: ISC, and the licences at the heads of its compat/ files (COPYING).
Built for OSSys, unchanged, by toolchains/ports/tmux/build.sh in the OSSys source tree (in
/usr/share/doc/ossys-source), with TERM tmux-256color inside it; statically linked with libevent 2.1.13-stable
(BSD-3-Clause: libraries/libevent.LICENSE; toolchains/ports/libevent/build.sh) and ncurses 6.6 (libraries/ncurses.COPYING).
/usr/share/terminfo's tmux, tmux-256color, screen and screen-256color are compiled from ncurses 6.6's misc/terminfo.src.
EOT
mark_built tmux
echo "port: tmux 3.8a: $(( $(stat -c %s tmux) / 1024 )) KiB"
