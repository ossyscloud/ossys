#!/usr/bin/env bash
# libevent 2.1.13-stable, as a static library for other ports to link (tmux). BSD-3-Clause. Unpatched. Nothing of it
# goes in the image: it is installed under .cache/ports/dev; a program that links it ships its LICENSE.
# The core and extra libraries, unthreaded, without OpenSSL, mbed TLS, the samples or the regression tests; its
# back ends are epoll, poll and select (epoll chosen at run time, as on Linux).
source "$(dirname "$0")/../lib.sh"
up_to_date libevent && [ -f "$ports/dev/lib/libevent.a" ] && exit 0

src="$(fetch https://github.com/libevent/libevent/releases/download/release-2.1.13-stable/libevent-2.1.13-stable.tar.gz f7e9383b8c0baa81b687e5b5eecc01beefaf1b19b64151d95ed61647fe7a315c)"
cd "$src"
export OSSYS_CC_NOASYNCIFY=1
quietly configure.log ./configure "${host_args[@]}" --prefix="$ports/dev" --disable-shared --enable-static \
  --disable-openssl --disable-mbedtls --disable-thread-support --disable-samples --disable-libevent-regress \
  --disable-debug-mode --disable-doxygen-html CFLAGS="-O2"
quietly build.log make -j"$(nproc)"
quietly install.log make install
[ -f "$ports/dev/lib/libevent.a" ]
install -D -m 644 LICENSE "$ports/dev/share/doc/libevent/LICENSE"
mark_built libevent
echo "port: libevent 2.1.13: $(( $(stat -c %s "$ports/dev/lib/libevent.a") / 1024 )) KiB"
