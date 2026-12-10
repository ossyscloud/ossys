#!/usr/bin/env bash
# Vim 9.2.1417, installed as /bin/vim and /bin/vi (the same file twice: the image stores it
# once), with xxd, and a chosen part of its runtime files in /usr/share/vim/vim92. One patch,
# to a wait that could last for ever (below).
#
# A modified Vim may be distributed under the Vim licence's section II (LICENSE, runtime/doc/uganda.txt) when the
# licence text goes with it (II.1), the changes go with every copy (II.2 c: here a context diff, with this recipe),
# and Vim says it was modified, in :version and the intro screen (II.3: --with-modified-by, below). All three are
# in /usr/share/doc/vim, with a SOURCE note.
#
# A "normal" build for a terminal only: no GUI, X11, script interpreters, translations,
# channels, sockets or terminal windows. The terminal is found through ncurses (the ncurses
# port), which has the xterm descriptions compiled in. `:!cmd` uses fork and exec.
#
# The system vimrc is packages/image/root/usr/share/vim/vimrc.
source "$(dirname "$0")/../lib.sh"
up_to_date vim "$(port ncurses)/build.sh" && exit 0
[ -f "$ports/dev/lib/libncursesw.a" ] || { echo "port: vim needs the ncurses port built first" >&2; exit 1; }

url=https://github.com/vim/vim/archive/v9.2.1417/vim-9.2.1417.tar.gz sha=01ca38dbe63f5e2235949c08779f80ba3c1073cbb1fa51f1789d6e7eb0e94e77
src="$(fetch "$url" "$sha")"
cd "$src/src"

# Waiting for a key, Vim works out how long is left to wait by reading the clock twice. When the
# clock moves on a millisecond between the two readings, a wait of no time at all (a look to
# see whether a key has been typed) comes out as -1, which means for ever: Vim then sits still
# until the next key. Elsewhere the clock counts microseconds and a millisecond rarely passes
# there; the ossys clock counts milliseconds, so it happened every few hundred keys. A time
# that has run out before the first wait is no time, not for ever.
sed -i 's/^\tdid_call_wait_func = TRUE;$/\tif (wait_time < 0 \&\& !(wtime < 0 \&\& did_start_blocking)) wait_time = 0;\n&/' ui.c
grep -qF 'if (wait_time < 0 && !(wtime < 0 && did_start_blocking)) wait_time = 0;' ui.c

# What configure would find out by running test programs, which a cross build cannot do.
answers=(vim_cv_toupper_broken=no vim_cv_terminfo=yes vim_cv_tgetent=zero vim_cv_getcwd_broken=no
  vim_cv_stat_ignores_slash=no vim_cv_memmove_handles_overlap=yes vim_cv_bcopy_handles_overlap=yes
  vim_cv_memcpy_handles_overlap=no vim_cv_tty_group=world vim_cv_tty_mode=0620
  vim_cv_uname_output=Linux vim_cv_uname_r_output=ossys vim_cv_uname_m_output=wasm32 ac_cv_small_wchar_t=no)
# timer_create would need threads. Without it Vim times its pattern matching (so that syntax
# colouring cannot hold the screen up) with setitimer, which the POSIX personality has.
answers+=(vim_cv_timer_create=no vim_cv_timer_create_with_lrt=no)
quietly configure.log env "${answers[@]}" ./configure "${host_args[@]}" --prefix=/usr \
  --with-features=normal --enable-multibyte --with-tlib=ncursesw --with-compiledby=ossys --with-modified-by="the OSSys project" \
  --disable-gui --without-x --disable-nls --disable-channel --disable-terminal --disable-netbeans \
  --disable-gpm --disable-sysmouse --disable-selinux --disable-smack --disable-acl --disable-xattr \
  --disable-libsodium --disable-canberra --disable-xsmp --disable-darwin \
  --disable-icon-cache-update --disable-desktop-database-update \
  CFLAGS="-O2" CPPFLAGS="-I$ports/dev/include" LDFLAGS="-L$ports/dev/lib"
quietly build.log make -j"$(nproc)" vim xxd/xxd
install -m 755 vim "$out/bin/vim"
install -m 755 vim "$out/bin/vi"
install -m 755 xxd/xxd "$out/bin/xxd"

# The runtime files: what starts Vim up, finds a file's type and colours it, for the languages
# listed. The whole runtime directory is 51 MiB (help, every language, spelling, translations).
# There is no help: `:help` says so.
rt="$out/usr/share/vim/vim92"
rm -rf "$out/usr/share/vim"
mkdir -p "$rt"
cd "$src/runtime"
languages="awk bash c cmake conf config cpp css diff dosini dtd git gitcommit gitconfig gitrebase go help
  html java javascript json jsonc lua make markdown python rust sed sh sql text toml typescript vim xml yaml zsh"
# And the ones those include: C's comments, HTML's scripts, SQL's dialect, Vim script's embedded languages.
languages="$languages dot doxygen perl pod python2 ruby scheme sqloracle tcl vb"
files="defaults.vim filetype.vim ftoff.vim ftplugin.vim ftplugof.vim indent.vim indoff.vim scripts.vim optwin.vim
  syntax/syntax.vim syntax/synload.vim syntax/syncolor.vim syntax/nosyntax.vim syntax/manual.vim
  plugin/matchparen.vim colors/lists/default.vim tutor/tutor1 tutor/tutor2 compiler/rustc.vim compiler/cargo.vim"
# Functions the languages' files call, loaded when first used (omni completion, folding, formatting).
autoload="cargo ccomplete csscomplete htmlcomplete htmlfold javaformat javascriptcomplete python rust
  rustfmt spotbugs sqlcomplete syntaxcomplete vimcomplete vimgoto xmlcomplete xmlformat"
for f in $files autoload/dist/*.vim autoload/{cargo,rust,xml}/*.vim syntax/shared/*.vim \
         $(printf 'autoload/%s.vim ' $autoload) \
         colors/{default,blue,darkblue,desert,elflord,evening,habamax,industry,morning,slate}.vim; do
  install -D -m 644 "$f" "$rt/$f"
done
for lang in $languages; do
  found=""
  for dir in syntax ftplugin indent compiler; do
    [ ! -f "$dir/$lang.vim" ] || { install -D -m 644 "$dir/$lang.vim" "$rt/$dir/$lang.vim"; found=1; }
  done
  [ -n "$found" ] || { echo "port: vim has no runtime files for $lang" >&2; exit 1; }
done

# The licence, the changes and a note of the source, in /usr/share/doc/vim (the Vim licence's section II, above).
musl="$(cut -d' ' -f1 "$repo/.cache/sysroot/.built-from")"
doc="$out/usr/share/doc/vim"
rm -rf "$doc" && mkdir -p "$doc/ossys" "$doc/libraries"
install -m 644 "$src/LICENSE" "$src/runtime/doc/uganda.txt" "$doc/"
install -m 644 "$(port vim)/build.sh" "$doc/ossys/build.sh"
tar -xzOf "$ports/$(basename "$url")" vim-9.2.1417/src/ui.c > "$doc/ossys/ui.c.orig"
(cd "$doc/ossys" && { diff -c --label a/src/ui.c --label b/src/ui.c ui.c.orig "$src/src/ui.c" || [ $? = 1 ]; } > changes.diff && rm ui.c.orig)
[ "$(grep -c '^--- ' "$doc/ossys/changes.diff")" -ge 1 ]
tar -xzOf "$repo/.cache/toolchains/musl-$musl.tar.gz" "musl-$musl/COPYRIGHT" > "$doc/libraries/musl.COPYRIGHT"
cat > "$doc/SOURCE" <<EOT
Vim 9.2.1417, as built for OSSys and modified by the OSSys project: /bin/vim and /bin/vi (the same program), /bin/xxd,
and a chosen part of Vim's runtime files, unchanged, in /usr/share/vim/vim92.

Vim is distributed under the Vim licence (LICENSE, here; runtime/doc/uganda.txt, here too, is Vim's own help page
on it). This is a modified Vim, distributed under section II of that licence:
- II.1: the licence text is included, unmodified (LICENSE).
- II.2 c): all the changes, including their source, are provided with every copy: ossys/changes.diff, a context diff
  against the release (patch -p1 in the release's directory applies it), and ossys/build.sh (OSSys's
  toolchains/ports/vim/build.sh, copied here), which makes the change, says why, and gives the configuration. The
  changes are under the Vim licence.
- II.3: Vim says it was modified, in the output of :version and on the intro screen ("Modified by the OSSys
  project"), by configure's --with-modified-by.
For this modified Vim, ask the OSSys project, https://github.com/ossyscloud, not Vim's maintainers; for Vim itself:
https://www.vim.org.

  The release:  $url
                SHA-256 $sha

The one change, in src/ui.c: waiting for a key, a time that has run out before the first wait is taken as no time,
not as for ever (OSSys's clock counts milliseconds, so the two readings Vim takes of it could differ by one and
make a wait of no time come out as -1, which Vim takes as waiting until the next key).

xxd (src/xxd, unchanged) is Juergen Weigert's, under X11-MIT or GPL-2.0 at the user's choice (its source says so).

Compiled for WebAssembly by OSSys's ossys-cc (clang and wasm-ld of wasi-sdk 34.0, then Binaryen passes over the
linked program: a check for signals in its loops, and Asyncify, as it forks), and statically linked with:
  ncurses 6.6 (MIT-style: /usr/share/doc/ncurses/COPYING);
  musl $musl, the C library, with OSSys's port to wasm32 (MIT: libraries/musl.COPYRIGHT);
  compiler-rt's builtins, from LLVM (Apache-2.0 WITH LLVM-exception).
EOT
mark_built vim
echo "port: vim 9.2.1417 (runtime: $(du -sk "$rt" | cut -f1) KiB)"
