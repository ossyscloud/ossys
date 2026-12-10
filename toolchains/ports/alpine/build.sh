#!/usr/bin/env bash
# Alpine 2.26 (Apache-2.0), the mail reader, as /usr/bin/alpine, with its editor /usr/bin/pico and file browser
# /usr/bin/pilot. A separate program, shipped with its licence in /usr/share/doc/alpine and SOURCE there naming
# what it was built from. Unpatched.
#
#   - IMAP, POP, SMTP, NNTP and local folders through the bundled c-client (UW IMAP's), built as its plain
#     Linux target (lnx: no PAM, no shadow; nothing here logs anyone in). TLS by OpenSSL 3.5.9
#     (toolchains/ports/openssl, unthreaded), certificates in /etc/ssl/certs. IMAP, POP and SMTP over TLS
#     use ports other than 80 and 443, so they need the relay helper (ossys-netd).
#   - XOAUTH2 for Outlook / Microsoft 365 and Gmail is Alpine's own (c-client's oa2 authenticator): for
#     Outlook it uses Alpine's own registered client id (alpine/xoauth2.h) and the device-code flow, so it
#     shows a code to enter at microsoft.com/devicelogin in any browser; no local listener is needed. The
#     refresh token is kept in the password file, ~/.alpine.passfile (--with-passfile), which is in /home and
#     so lost on reload, as is ~/.pinerc.
#   - The screen: ncursesw (the ncurses port's termcap calls). No threads, Kerberos, LDAP, Tcl (Web Alpine),
#     NTLM, S/MIME (which would encrypt the password file with a key of its own), NLS.
#   - Alpine forks (pipes, the alternate editor, filters, printing, background posting): built with Asyncify,
#     as every program that forks is.
source "$(dirname "$0")/../lib.sh"
here="$(port alpine)"
up_to_date alpine "$(port ncurses)/build.sh" "$ports/.openssl.built" && [ -x "$out/usr/bin/alpine" ] && exit 0
[ -f "$ports/dev/lib/libncursesw.a" ] && [ -f "$ports/dev/lib/libssl.a" ] && [ -f "$ports/dev/lib/libz.a" ] \
  || { echo "port: alpine needs the ncurses, openssl and zlib ports built first" >&2; exit 1; }

version=2.26
url=https://alpineapp.email/alpine/release/src/alpine-$version.tar.xz
sha=c0779c2be6c47d30554854a3e14ef5e36539502b331068851329275898a9baba
dev="$ports/dev"
src="$(fetch "$url" "$sha")"
cd "$src"

# (configure looks for the terminal library as -lncurses: the port's wide one under that name.)
mkdir -p _ossys/lib && ln -sf "$dev/lib/libncursesw.a" _ossys/lib/libncurses.a
# (Its own Linux target is chosen by the build machine's distribution: lnx is named, the plain one. LIBS
# would reach the build machine's compiler too, which pith's help generators are built with.)
# (qsort's comparison takes const void *: configure's test of it cannot run here, and guesses char.)
quietly configure.log env ac_cv_func_qsort_argtype=void ./configure "${host_args[@]}" --prefix=/usr --sysconfdir=/etc \
  --disable-nls --disable-debug --without-krb5 --without-ldap --without-tcl --without-ntlm --without-smime \
  --without-pthread --without-local-password-cache --with-passfile=.alpine.passfile \
  --with-c-client-target=lnx --with-ssl-dir="$dev" --with-ssl-certs-dir=/etc/ssl/certs \
  --with-system-pinerc=/etc/pine.conf --with-system-fixed-pinerc=/etc/pine.conf.fixed \
  --with-date-stamp="$version" --with-host-stamp=ossys --with-smtp-msa=/usr/sbin/sendmail \
  CFLAGS="-O2" CPPFLAGS="-I$dev/include -I$dev/include/ncursesw" LDFLAGS="-L$src/_ossys/lib -L$dev/lib"
# pith's help text is made by two small programs run while building: made for the build machine.
quietly gen.log make -C pith help_h_gen help_c_gen CC=gcc CFLAGS="-O2 -w" CPPFLAGS= LDFLAGS= LIBS=
# (c-client's Makefile asks at the terminal whether the plain Linux target and IPv6 are really wanted, unless
# these files say the question was answered.)
touch imap/lnxok imap/ip6
quietly build.log make -j1 </dev/null
grep -q 'signature mismatch' build.log && { grep -A2 'signature mismatch' build.log >&2; echo "port: alpine: a function is called with the wrong type" >&2; exit 1; }
for p in alpine/alpine pico/pico pico/pilot; do install -D -m 755 "$p" "$out/usr/bin/${p#*/}"; done

doc="$out/usr/share/doc/alpine"
rm -rf "$doc" && mkdir -p "$doc"
install -m 644 LICENSE "$doc/LICENSE"
[ -f NOTICE ] && install -m 644 NOTICE "$doc/NOTICE"
cat > "$doc/SOURCE" <<EOT
Alpine $version, as built for OSSys: /usr/bin/alpine, /usr/bin/pico, /usr/bin/pilot.

Alpine is under the Apache License, version 2.0 (LICENSE here). Its complete source, unchanged:

  $url
  SHA-256 $sha

built as OSSys's toolchains/ports/alpine/build.sh says. Linked in: ncurses 6.6 (MIT), OpenSSL 3.5.9
(Apache-2.0), zlib.
EOT
mark_built alpine
echo "port: alpine $version: $(( $(stat -c %s "$out/usr/bin/alpine") / 1024 )) KiB"
