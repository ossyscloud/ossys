#!/usr/bin/env bash
# Dropbear 2026.94, client only: the SSH client as /bin/dbclient, dropbearkey (makes keys) and
# dropbearconvert (to and from OpenSSH's key format). /bin/ssh and /bin/scp are OpenSSH's since 5 Dec
# 2026 (toolchains/ports/openssh); dbclient stays for what relies on it: /bin/x2go's -B, and its own
# X forwarding (below). One patch, ours:
# x11-forwarding.patch gives the client -X (and -Y, the same: always trusted), which upstream
# has only for the server (RFC 4254 section 6.3; see cli-x11fwd.c in the patch). The server is
# sent a random fake MIT-MAGIC-COOKIE-1; each x11 channel it opens is connected to
# /tmp/.X11-unix/X<n> for DISPLAY=:n or unix:n (nothing else), and the connection setup is
# checked for the fake cookie and passed on with the real one from $XAUTHORITY or
# ~/.Xauthority (read directly: no xauth program), or with none if the file has none.
#
# One multi-call binary (dropbearmulti) that behaves as whichever name it is started as, as
# coreutils does: the names share the libtomcrypt and libtommath code, so together they
# are about a third of the size of five programs. The image stores the file once.
#
# Client only: no server (so no PAM, utmp, wtmp, lastlog, shadow, syslog or login). Dropbear
# brings libtomcrypt and libtommath, so there is no OpenSSL; zlib (the zlib port) gives
# compression. Password and public-key login, ed25519, ecdsa and rsa keys, curve25519,
# chacha20-poly1305, aes-ctr and aes-gcm. Local forwarding (-L) is left compiled in: it needs
# listen and accept, which ossys does not have, and fails then at run time with an error.
#
# Entropy: dropbear's seed comes from getrandom(), which the POSIX layer fills from
# crypto.getRandomValues.
source "$(dirname "$0")/../lib.sh"
patchfile="$(port dropbear)/x11-forwarding.patch"
up_to_date dropbear "$(port zlib)/build.sh" "$patchfile" && exit 0
[ -f "$ports/dev/lib/libz.a" ] || { echo "port: dropbear needs the zlib port built first" >&2; exit 1; }

# The release is only published as .tar.bz2, and no bzip2 program is assumed on the build machine.
file="$ports/dropbear-2026.94.tar.bz2"
[ -f "$file" ] || curl -fsSL -o "$file" https://matt.ucc.asn.au/dropbear/releases/dropbear-2026.94.tar.bz2
echo "e098034a843699200c8c977a991fff73159735bf795d5f72ef672c41a6b1ae81  $file" | sha256sum -c - >/dev/null
src="$ports/dropbear-2026.94"
rm -rf "$src"; mkdir -p "$src"
python3 -I -c 'import bz2, sys; sys.stdout.buffer.write(bz2.open(sys.argv[1]).read())' "$file" | tar -x -C "$src" --strip-components=1
cd "$src"
patch -s -p1 < "$patchfile"

# Options, in the file dropbear reads after its defaults (src/default_options.h).
cat > localoptions.h <<'OPTIONS'
#define DROPBEAR_ENABLE_GCM_MODE 1
#define DROPBEAR_USE_SSH_CONFIG 1
/* ssh -v: say what is being done, for finding out why a login fails. */
#define DEBUG_TRACE 1
/* (Dropbear's scp is not installed: OpenSSH's is /bin/scp.) */
#define DROPBEAR_PATH_SSH_PROGRAM "/bin/dbclient"
#define DEFAULT_PATH "/bin"
OPTIONS

quietly configure.log ./configure "${host_args[@]}" --prefix=/usr --enable-bundled-libtom \
  --disable-pam --disable-syslog --disable-shadow --disable-lastlog --disable-utmp \
  --disable-utmpx --disable-wtmp --disable-wtmpx --disable-loginfunc --disable-pututline \
  --disable-pututxline --disable-openpty --with-zlib="$ports/dev" \
  CFLAGS="-O2" CPPFLAGS="-I$ports/dev/include" LDFLAGS="-L$ports/dev/lib"
quietly build.log make -j"$(nproc)" PROGRAMS="dbclient dropbearkey dropbearconvert" MULTI=1
for name in dropbearmulti dbclient dropbearkey dropbearconvert; do
  install -m 755 dropbearmulti "$out/bin/$name"
done
mark_built dropbear
echo "port: dropbear 2026.94 ($(( $(stat -c %s dropbearmulti) / 1024 )) KiB)"
