#!/usr/bin/env bash
# OpenSSL 3.5.9 (the 3.5 long-term-support line), as static libraries (libcrypto.a, libssl.a)
# and headers in .cache/ports/dev for other ports to link (Python's ssl and hashlib), and the
# `openssl` tool as /bin/openssl. Unpatched. curl and git stay on Mbed TLS.
#
# Configured for a generic 32-bit target with our compiler:
#   - no-asm: C only. Threads are on, as Python's ssl module requires a thread-safe OpenSSL:
#     the locks are musl's pthread ones, which work on one thread, and nothing starts a thread
#     (no-thread-pool, no-default-thread-pool; QUIC's thread assistance is only used when asked
#     for). The target is ours (ossys-wasm32, written below): linux-generic32 without -pthread,
#     which would make clang build for shared memory, and without -ldl. no-shared, no-pic,
#     no-dso, no-engine, no-module: there is no dynamic loading; the default and base
#     providers are built in. no-legacy: MD4, Blowfish, DES-CBC and the rest of the legacy
#     provider are left out (RIPEMD-160 is in the default provider). no-async: it would need
#     makecontext. no-afalgeng, no-secure-memory (mlock'd heap), no-tests, no-docs.
#   - Entropy: getrandom only (--with-rand-seed=getrandom), which the POSIX layer fills from
#     crypto.getRandomValues. OpenSSL reaches it through syscall(__NR_getrandom) when it knows
#     it is on Linux, which it learns from `__linux` (clang defines only `__linux__` for us);
#     otherwise it would look getentropy up with the DSO code, which is not built.
#   - OPENSSLDIR is /etc/ssl, so the default CA file is /etc/ssl/cert.pem, a link in the image
#     (packages/image/root/etc/ssl/cert.pem) to the bundle the curl recipe installs at
#     /etc/ssl/certs/ca-certificates.crt; the default CA directory is /etc/ssl/certs. There is
#     no openssl.cnf in the image: without one the built-in defaults apply.
#
# OSSYS_PORT_THREADS=1: the flavour for programs with threads (a threaded
# Python), built with ossys-cc -pthread (atomics, for a shared memory; the locks are then musl's
# threaded ones) into .cache/ports/dev-threads, libraries and headers only, with a stamp of its own
# (openssl-threads). The unthreaded libraries and /bin/openssl are not touched.
source "$(dirname "$0")/../lib.sh"
dev="$ports/dev" name=openssl
if [ -n "${OSSYS_PORT_THREADS:-}" ]; then
  export OSSYS_CC_THREADS=1
  dev="$ports/dev-threads" name=openssl-threads
  # (up_to_date works out the stamp, this recipe's and the threaded libc's; the flavour keeps its own.)
  up_to_date openssl "$repo/.cache/sysroot-threads/.built-from" || true
  [ "$(cat "$ports/.$name.built" 2>/dev/null)" = "$want" ] && exit 0
else
  up_to_date openssl && exit 0
fi

src="$(fetch https://github.com/openssl/openssl/releases/download/openssl-3.5.9/openssl-3.5.9.tar.gz 603f5602e2eef00d77fbd429d34dcd5822bb301757a1bc9cdb24c670f1eb859a)"
cd "$src"
cat > Configurations/60-ossys.conf <<'CONF'
my %targets = (
    "ossys-wasm32" => {
        inherit_from     => [ "linux-generic32" ],
        cflags           => "",
        cxxflags         => "",
        ex_libs          => "",
        enable           => [],
    },
);
CONF
# (The prefix is /usr so that the paths compiled in, which `openssl version -a` shows, are the
# image's; the libraries and headers are copied to .cache/ports/dev.)
quietly configure.log ./Configure ossys-wasm32 --prefix=/usr --libdir=lib --openssldir=/etc/ssl \
  --with-rand-seed=getrandom no-asm no-thread-pool no-default-thread-pool no-shared no-pic no-dso \
  no-engine no-module no-legacy no-async no-afalgeng no-secure-memory no-tests no-docs \
  no-quic no-dtls no-srp no-srtp no-ct no-ocsp no-cms no-ts no-cmp no-gost no-ec2m no-slh-dsa \
  no-sm2 no-sm3 no-sm4 no-aria no-camellia no-seed no-idea no-rc2 no-rc4 no-rc5 no-bf no-cast \
  no-mdc2 no-whirlpool no-des no-dsa no-ml-dsa no-siphash no-siv no-ocb no-argon2 no-blake2 \
  no-ssl-trace CC="$CC" AR="$AR" RANLIB="$RANLIB" CFLAGS="-Os -D__linux"
! grep -E '^(CNF_CFLAGS|CNF_EX_LIBS|CFLAGS|EX_LIBS)=' Makefile | grep -q -e '-pthread' -e '-ldl'
quietly build.log make -j"$(nproc)"
grep -q '^# *define OPENSSL_THREADS' include/openssl/configuration.h
quietly install.log make install_dev DESTDIR="$src/staged"
rm -rf "$dev/include/openssl"
mkdir -p "$dev/include" "$dev/lib"
cp -r staged/usr/include/openssl "$dev/include/"
install -m 644 staged/usr/lib/libcrypto.a staged/usr/lib/libssl.a "$dev/lib/"
[ -n "${OSSYS_PORT_THREADS:-}" ] || install -m 755 apps/openssl "$out/bin/openssl"
mark_built "$name"
echo "port: $name 3.5.9 (libcrypto $(( $(stat -c %s libcrypto.a) / 1024 )) KiB, libssl $(( $(stat -c %s libssl.a) / 1024 )) KiB, openssl $(( $(stat -c %s apps/openssl) / 1024 )) KiB)"
