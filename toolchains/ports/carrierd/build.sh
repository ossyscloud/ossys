#!/usr/bin/env bash
# carrierd (/bin/carrierd): the service Carrier, which makes programs' HTTP requests over ordinary sockets while a
# WireGuard tunnel is on, so that they go through it (ADR 0143). OSSys's own program (carrierd.c beside this,
# BSD-3-Clause), linked statically with what the curl recipe built: libcurl 8.23.0 (HTTP/1.1, no HTTP/2), Mbed TLS
# and zlib (gzip and deflate; no Brotli or zstd). Its CA bundle is the image's, /etc/ssl/certs/ca-certificates.crt,
# which the curl recipe installs. One thread, no fork: no Asyncify. It is a service started on demand
# (/sys/services/carrier.json), not run by hand. The libraries' licences are with their own recipes'
# (/usr/share/doc/curl, mbedtls, zlib).
source "$(dirname "$0")/../lib.sh"
here="$(port carrierd)"
up_to_date carrierd "$here/carrierd.c" "$(port curl)/build.sh" && [ -x "$out/bin/carrierd" ] && exit 0
[ -f "$ports/dev/lib/libcurl.a" ] || { echo "port: carrierd needs the curl port built first" >&2; exit 1; }

work="$ports/carrierd-build"
rm -rf "$work" && mkdir -p "$work"
export OSSYS_CC_NOASYNCIFY=1
quietly "$work/build.log" "$CC" -Os -Wall -Wextra -ffunction-sections -fdata-sections -Wl,--gc-sections -Wl,--strip-all \
  -I"$ports/dev/include" -o "$work/carrierd" "$here/carrierd.c" \
  "$ports/dev/lib/libcurl.a" -L"$ports/dev/lib" -lmbedtls -lmbedx509 -lmbedcrypto -lz
install -D -m 755 "$work/carrierd" "$out/bin/carrierd"
mark_built carrierd
echo "port: carrierd (libcurl 8.23.0, Mbed TLS, zlib): $(( $(stat -c %s "$work/carrierd") / 1024 )) KiB"
