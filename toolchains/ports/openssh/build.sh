#!/usr/bin/env bash
# OpenSSH 10.6p2, the client side: ssh, scp, sftp, ssh-keygen, ssh-agent, ssh-add and ssh-keyscan in
# /bin, and ssh-copy-id (OpenSSH's contrib shell script). OpenSSH's own BSD-style licences (LICENCE, and
# SOURCE naming the tarball and our changes, in /usr/share/doc/openssh). No server: no sshd, sftp-server,
# ssh-keysign, PAM, utmp, lastlog or shadow.
#
# Crypto: the openssl port's libcrypto (3.5.9, static, unthreaded), not OpenSSH's internal crypto, as
# ssh without OpenSSL has only ed25519 keys (no RSA, ECDSA or Diffie-Hellman groups), and keys of every
# kind are wanted. Ed25519, chacha20-poly1305, curve25519 and ML-KEM/sntrup are OpenSSH's own either
# way. zlib (the zlib port) for Compression; libedit (the libedit port, over ncursesw) for sftp's prompt.
# No security keys (FIDO) or PKCS#11: no USB and no dynamic loading.
#
# One multi-call program, as FFmpeg's (multi.c chooses by the name it is started as): the seven tools
# share libssh, libcrypto and the C library: 4.8 MiB (1.4 MiB served) where seven programs were 16.2 MiB
# (4.7 MiB served).
# Each tool's main file is compiled with main renamed; what they would define twice is kept once
# (scp and sftp share sftp-client.c's showprogress and interrupted; ssh-keyscan's quiet is renamed;
# cleanup_exit, which ssh, scp and ssh-agent each define, is called through multi.c by the tool
# running). The image stores the file once under its seven names.
#
# Fork: a program started by ssh, scp or sftp is started by posix_spawn (the kernel's), not by
# fork and exec (patch.py: scp's and sftp's ssh, sftp's !command, ProxyCommand and so ProxyJump,
# LocalCommand, Match exec, KnownHostsCommand, ssh-askpass). What really forks is left as it is:
# ssh -f, ControlPersist's master going to the background, the ~& escape and ssh-agent going to the
# background (eval $(ssh-agent)); the program is therefore built with Asyncify.
#
# OSSys's changes besides (patch.py): ssh-agent's socket goes in /tmp, as before OpenSSH 10.1, not in
# ~/.ssh/agent (/home may be Dropbox or a host folder, where there are no sockets); a private key on a
# filing system that keeps no modes from one session to the next (CloudFS's Dropbox, a host folder) is
# not refused for its mode; known_hosts.old is a copy where there are no links; a connection the Net
# module refuses for want of the relay helper says so (-L and -D listen on a TCP port on loopback, reached
# by programs in OSSys alone). /etc/ssh/ssh_config makes -X trusted, as -Y.
source "$(dirname "$0")/../lib.sh"
here="$(port openssh)"
up_to_date openssh "$here/patch.py" "$here/multi.c" "$(port openssl)/build.sh" "$(port zlib)/build.sh" "$(port libedit)/build.sh" && [ -x "$out/bin/sftp" ] && exit 0
[ -f "$ports/dev/lib/libcrypto.a" ] && [ -f "$ports/dev/lib/libz.a" ] && [ -f "$ports/dev/lib/libedit.a" ] || { echo "port: openssh needs the zlib, openssl and libedit ports built first" >&2; exit 1; }

version=10.6p2
url="https://cdn.openbsd.org/pub/OpenBSD/OpenSSH/portable/openssh-$version.tar.gz"
sha=9ae44872090cf2f06b3cf9ff147e7f16f309671340763ed2f99248398ae29d5b
src="$(fetch "$url" "$sha")"
cd "$src"
python3 -I "$here/patch.py" "$src"

# (configure links libedit with -lcurses; ours is ncursesw. malloc(0), realloc(NULL, 0) and calloc(0, n)
# are musl's, which return memory: configure cannot run a test to see it.)
sed -i 's/LIBEDIT="-ledit -lcurses"/LIBEDIT="-ledit -lncursesw"/' configure
quietly configure.log ./configure "${host_args[@]}" --prefix=/usr --bindir=/bin --sysconfdir=/etc/ssh \
  --libexecdir=/usr/libexec --with-ssl-dir="$ports/dev" --with-zlib="$ports/dev" --without-zlib-version-check \
  --with-libedit="$ports/dev" --without-pam --without-selinux --without-kerberos5 --without-shadow \
  --disable-lastlog --disable-utmp --disable-utmpx --disable-wtmp --disable-wtmpx --disable-libutil \
  --disable-pututline --disable-pututxline --with-sandbox=no --disable-security-key --disable-pkcs11 \
  --without-hardening --without-stackprotect --without-rpath --disable-strip \
  --with-xauth=/usr/bin/xauth --with-default-path=/bin:/usr/bin \
  ac_cv_func_malloc_0_nonnull=yes ac_cv_func_realloc_0_nonnull=yes ac_cv_func_calloc_0_nonnull=yes \
  LIBS="-lncursesw" CFLAGS="-O2" CPPFLAGS="-I$ports/dev/include" LDFLAGS="-L$ports/dev/lib"
# (Spectre's retpolines mean nothing to WebAssembly; wasm-ld warns of the -z option.)
sed -i 's/ -mretpoline//; s/ -Wl,-z,retpolineplt//' Makefile openbsd-compat/Makefile

tools="ssh scp sftp ssh-add ssh-agent ssh-keygen ssh-keyscan"
# Everything the tools are made of, built as upstream builds it; then each tool's main file again with
# its main renamed (and the names it would share with another tool), into multi/.
objs="readconf.o clientloop.o sshtty.o sshconnect.o sshconnect2.o mux.o ssh-pkcs11.o ssh-sk-client.o
  progressmeter.o sftp-common.o sftp-client.o sftp-glob.o sftp-usergroup.o sshsig.o"
quietly build.log make -j"$(nproc)" libssh.a openbsd-compat/libopenbsd-compat.a $objs
cflags="$(sed -n 's/^CFLAGS=//p' Makefile)"
rm -rf multi && mkdir multi
for t in $tools clientloop; do
  case $t in
    ssh-keyscan) extra="-Dquiet=ssh_keyscan_quiet" ;;
    scp) extra="-Dcleanup_exit=scp_cleanup_exit" ;;
    ssh-agent) extra="-Dcleanup_exit=ssh_agent_cleanup_exit" ;;
    clientloop) extra="-Dcleanup_exit=ssh_cleanup_exit" ;;
    *) extra="" ;;
  esac
  [ $t = clientloop ] || extra="$extra -Dmain=$(echo $t | tr - _)_main"
  quietly build.log make -B "$t.o" CFLAGS="$cflags $extra"
  mv "$t.o" "multi/$t.o"
done
$CC -O2 -c "$here/multi.c" -o multi/multi.o
quietly link.log $CC -o multi/openssh multi/*.o $(echo $objs | sed 's/clientloop.o//') \
  -L. -Lopenbsd-compat -L"$ports/dev/lib" -lssh -lopenbsd-compat -ledit -lncursesw -lcrypto -lz
for t in $tools; do install -m 755 multi/openssh "$out/bin/$t"; done
install -m 755 contrib/ssh-copy-id "$out/bin/ssh-copy-id"
# The system's ssh_config: OpenSSH's defaults but one, as Debian's: -X is trusted forwarding, as -Y (and as
# Dropbear's -X), since untrusted forwarding needs the X server's SECURITY extension to make a cookie.
mkdir -p "$out/etc/ssh"
cat > "$out/etc/ssh/ssh_config" <<'EOT'
# OpenSSH's settings for every user (ssh_config(5)); ~/.ssh/config comes first.
Include /etc/ssh/ssh_config.d/*.conf

Host *
    ForwardX11Trusted yes
EOT

doc="$out/usr/share/doc/openssh"
rm -rf "$doc" && mkdir -p "$doc"
install -m 644 LICENCE "$doc/"
cat > "$doc/SOURCE" <<EOT
OpenSSH $version (portable), as built for OSSys: the client tools ssh, scp, sftp, ssh-keygen, ssh-agent,
ssh-add, ssh-keyscan (one program under seven names) and ssh-copy-id, in /bin.

OpenSSH is free software under the licences in LICENCE here. Its complete source:

  $url
  SHA-256 $sha

built as OSSys's toolchains/ports/openssh/build.sh says, with the changes made by patch.py beside it:
programs ssh, scp and sftp start are started by posix_spawn rather than fork and exec; ssh-agent's
socket is in /tmp; a private key on a filing system that keeps no file modes (a Dropbox, a folder of
the computer) is not refused for its mode; known_hosts.old is a copy where there are no links; a
connection refused for want of OSSys's network helper says so; the seven tools are one program
(multi.c). The recipe, patch.py and multi.c are in /usr/share/doc/ossys-source/ossys-ports.tar.xz.
EOT
mark_built openssh
echo "port: openssh $version ($(( $(stat -c %s multi/openssh) / 1024 )) KiB, $(( $(gzip -9c multi/openssh | wc -c) / 1024 )) KiB gzipped)"
