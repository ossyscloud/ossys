#!/usr/bin/env bash
# curl 8.23.0: the `curl` tool as /bin/curl, and libcurl as a static library in .cache/ports/dev
# (git links it for https). One patch, to an error message (see below).
#
#   - TLS: Mbed TLS (the mbedtls port); compression: zlib. No OpenSSL, no HTTP/2 or HTTP/3, no
#     libpsl, libidn2, brotli, zstd, c-ares or libssh. HTTP/1.1 over http and https, and file.
#   - Off: FTP, LDAP, RTSP, DICT, TELNET, TFTP, POP3, IMAP, SMTP, Gopher, MQTT, SMB, IPFS,
#     WebSockets, NTLM, Kerberos and Negotiate, Unix sockets, DNS over HTTPS, the threaded
#     resolver (names are looked up by musl's getaddrinfo, which asks the Net module through
#     /etc/resolv.conf), the built-in manual and documentation.
#   - IPv6 stays on (the Net module and POSIX layer take AF_INET6).
#   - The wakeup curl keeps to rouse its poll is a pipe: eventfd, which the POSIX layer does not
#     have, is made unavailable to configure.
#   - The default CA bundle is /etc/ssl/certs/ca-certificates.crt, which this recipe installs
#     in the image's tree (under out/etc): Mozilla's bundle as the curl project publishes it at
#     curl.se/ca, the copy dated 2026-11-05 (Mozilla's list as of Thu Nov 5 04:12:01 2026 GMT).
#     There is no CA directory.
source "$(dirname "$0")/../lib.sh"
up_to_date curl "$(port mbedtls)/build.sh" "$(port zlib)/build.sh" && exit 0
[ -f "$ports/dev/lib/libmbedtls.a" ] && [ -f "$ports/dev/lib/libz.a" ] || { echo "port: curl needs the zlib and mbedtls ports built first" >&2; exit 1; }

bundle="$ports/cacert-2026-11-05.pem"
[ -f "$bundle" ] || curl -fsSL -o "$bundle" https://curl.se/ca/cacert-2026-11-05.pem
echo "427c064216761a1e72a8b30f0d954d08cb6e4435a82091fb865afd20c8497285  $bundle" | sha256sum -c - >/dev/null

src="$(fetch https://curl.se/download/curl-8.23.0.tar.gz e3de77cfa6367083c776a26647fc9f633b538c06c3baa73d931a252ac8f72b49)"
cd "$src"
# One patch, to a message only: with no relay the Net module refuses a TLS hello (or anything
# but an HTTP request) on a stream with "not supported" (EOPNOTSUPP), which curl reports as
# "Recv failure: Not supported". Say what is needed instead; the Net module says it in its log.
python3 -I - lib/cf-socket.c <<'PATCH'
import sys
p = sys.argv[1]
s = open(p).read()
old = """      failf(data, "Recv failure: %s",
            curlx_strerror(sockerr, buffer, sizeof(buffer)));"""
new = """      failf(data, "Recv failure: %s%s",
            curlx_strerror(sockerr, buffer, sizeof(buffer)),
            sockerr == EOPNOTSUPP ? " (OSSys: this connection needs the ossys-netd helper;"
                                    " see Configure > Network, or run netstatus)" : "");"""
assert s.count(old) == 1
open(p, "w").write(s.replace(old, new))
PATCH
quietly configure.log env ac_cv_header_sys_eventfd_h=no ac_cv_func_eventfd=no ./configure "${host_args[@]}" \
  --prefix="$ports/dev" --enable-static --disable-shared --disable-docs --disable-manual \
  --with-mbedtls="$ports/dev" --with-zlib="$ports/dev" \
  --with-ca-bundle=/etc/ssl/certs/ca-certificates.crt --without-ca-path --without-ca-fallback \
  --disable-ftp --disable-ldap --disable-ldaps --disable-rtsp --disable-dict --disable-telnet \
  --disable-tftp --disable-pop3 --disable-imap --disable-smtp --disable-gopher --disable-mqtt \
  --disable-ipfs --disable-websockets --disable-ntlm --disable-kerberos-auth --disable-negotiate-auth \
  --disable-unix-sockets --disable-doh --disable-threaded-resolver --disable-ares --disable-sspi \
  --without-libpsl --without-libidn2 --without-brotli --without-zstd --without-nghttp2 \
  --without-ngtcp2 --without-nghttp3 --without-quiche --without-libssh2 --without-libssh \
  --without-libgsasl --without-ldap --without-zsh-functions-dir --without-fish-functions-dir \
  CFLAGS="-O2" CPPFLAGS="-I$ports/dev/include" LDFLAGS="-L$ports/dev/lib"
quietly build.log make -j"$(nproc)"
quietly install.log make install
install -m 755 "$ports/dev/bin/curl" "$out/bin/curl"
install -D -m 644 "$bundle" "$out/etc/ssl/certs/ca-certificates.crt"
# The image has no use for the tool's copy under dev.
rm -f "$ports/dev/bin/curl"
mark_built curl
echo "port: curl 8.23.0 (curl $(( $(stat -c %s "$out/bin/curl") / 1024 )) KiB, libcurl $(( $(stat -c %s "$ports/dev/lib/libcurl.a") / 1024 )) KiB, CA bundle $(( $(stat -c %s "$bundle") / 1024 )) KiB)"
