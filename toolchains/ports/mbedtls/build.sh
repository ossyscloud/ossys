#!/usr/bin/env bash
# Mbed TLS 3.6.8 (the 3.6 long-term-support line), as static libraries for other ports to link
# (curl, and through it git). Unpatched. Nothing of it goes in the image: it is installed under
# .cache/ports/dev, not .cache/ports/out.
#
# The configuration is upstream's default trimmed with its own scripts/config.py (see the list
# below): a TLS 1.2 and 1.3 client with X.509 verification, and nothing else a client needs
# less than its size.
#   - ECDHE key exchange with ECDSA or RSA certificates, curves secp256r1, secp384r1,
#     secp521r1 and x25519; AES-GCM, AES-CBC and ChaCha20-Poly1305; SHA-1/2 and MD5 (curl's
#     digest authentication and old certificate chains); RSA, ECDSA and EdDSA-free X.509.
#   - Off: threading (ossys has none), assembly, the timing and net_sockets modules (curl does
#     its own sockets), DTLS, static-RSA and finite-field DH key exchange, pre-shared keys,
#     the small curves, brainpool, Camellia, ARIA, DES, self tests.
#   - Kept: FS_IO, for reading the CA file.
# Entropy: the library's platform source calls getrandom() through syscall(SYS_getrandom),
# which the POSIX layer fills from crypto.getRandomValues (and /dev/urandom is the same). Time:
# time(), which is the system clock; certificate validity is checked against it.
source "$(dirname "$0")/../lib.sh"
up_to_date mbedtls && exit 0

file="$ports/mbedtls-3.6.8.tar.bz2"
[ -f "$file" ] || curl -fsSL -o "$file" https://github.com/Mbed-TLS/mbedtls/releases/download/mbedtls-3.6.8/mbedtls-3.6.8.tar.bz2
echo "bc54b818e87f49c0b3281dd85d24adaede0e63b4e822e3fbd49c005a38b9595b  $file" | sha256sum -c - >/dev/null
src="$ports/mbedtls-3.6.8"
rm -rf "$src"; mkdir -p "$src"
# (The release is only published as .tar.bz2, and no bzip2 program is assumed on the build machine.)
python3 -I -c 'import bz2, sys; sys.stdout.buffer.write(bz2.open(sys.argv[1]).read())' "$file" | tar -x -C "$src" --strip-components=1
cd "$src"

cfg=(python3 scripts/config.py)
for opt in MBEDTLS_THREADING_C MBEDTLS_THREADING_PTHREAD MBEDTLS_HAVE_ASM MBEDTLS_AESNI_C MBEDTLS_AESCE_C \
  MBEDTLS_PADLOCK_C MBEDTLS_TIMING_C MBEDTLS_NET_C MBEDTLS_SELF_TEST MBEDTLS_SSL_PROTO_DTLS \
  MBEDTLS_SSL_DTLS_ANTI_REPLAY MBEDTLS_SSL_DTLS_HELLO_VERIFY MBEDTLS_SSL_DTLS_CLIENT_PORT_REUSE \
  MBEDTLS_SSL_DTLS_CONNECTION_ID MBEDTLS_SSL_DTLS_BADMAC_LIMIT MBEDTLS_SSL_COOKIE_C \
  MBEDTLS_SSL_SRV_C MBEDTLS_SSL_CACHE_C MBEDTLS_SSL_TICKET_C \
  MBEDTLS_KEY_EXCHANGE_RSA_ENABLED MBEDTLS_KEY_EXCHANGE_DHE_RSA_ENABLED MBEDTLS_KEY_EXCHANGE_DHE_PSK_ENABLED \
  MBEDTLS_KEY_EXCHANGE_PSK_ENABLED MBEDTLS_KEY_EXCHANGE_RSA_PSK_ENABLED MBEDTLS_KEY_EXCHANGE_ECDHE_PSK_ENABLED \
  MBEDTLS_KEY_EXCHANGE_ECDH_ECDSA_ENABLED MBEDTLS_KEY_EXCHANGE_ECDH_RSA_ENABLED \
  MBEDTLS_KEY_EXCHANGE_ECJPAKE_ENABLED MBEDTLS_ECJPAKE_C MBEDTLS_DHM_C \
  MBEDTLS_ECP_DP_SECP192R1_ENABLED MBEDTLS_ECP_DP_SECP224R1_ENABLED MBEDTLS_ECP_DP_SECP192K1_ENABLED \
  MBEDTLS_ECP_DP_SECP224K1_ENABLED MBEDTLS_ECP_DP_SECP256K1_ENABLED MBEDTLS_ECP_DP_BP256R1_ENABLED \
  MBEDTLS_ECP_DP_BP384R1_ENABLED MBEDTLS_ECP_DP_BP512R1_ENABLED MBEDTLS_ECP_DP_CURVE448_ENABLED \
  MBEDTLS_CAMELLIA_C MBEDTLS_ARIA_C MBEDTLS_DES_C MBEDTLS_CIPHER_MODE_OFB MBEDTLS_CIPHER_MODE_CFB \
  MBEDTLS_CIPHER_PADDING_ONE_AND_ZEROS MBEDTLS_CIPHER_PADDING_ZEROS_AND_LEN MBEDTLS_CIPHER_PADDING_ZEROS \
  MBEDTLS_PKCS12_C MBEDTLS_PSA_CRYPTO_STORAGE_C MBEDTLS_PSA_ITS_FILE_C MBEDTLS_LMS_C MBEDTLS_NIST_KW_C; do
  # (Options a release does not have are ignored.)
  "${cfg[@]}" unset "$opt" 2>/dev/null || true
done
# What a client needs must still be on (upstream's defaults have these; this is a check, since
# config.py quietly ignores names it does not know).
for opt in MBEDTLS_ERROR_C MBEDTLS_FS_IO MBEDTLS_HAVE_TIME MBEDTLS_HAVE_TIME_DATE MBEDTLS_SSL_TLS_C MBEDTLS_SSL_CLI_C \
  MBEDTLS_SSL_PROTO_TLS1_2 MBEDTLS_SSL_PROTO_TLS1_3 MBEDTLS_ECDH_C MBEDTLS_ECDSA_C MBEDTLS_GCM_C \
  MBEDTLS_CHACHA20_C MBEDTLS_CHACHAPOLY_C MBEDTLS_ECP_DP_CURVE25519_ENABLED MBEDTLS_ECP_DP_SECP521R1_ENABLED \
  MBEDTLS_X509_CRT_PARSE_C MBEDTLS_PEM_PARSE_C MBEDTLS_CTR_DRBG_C MBEDTLS_ENTROPY_C MBEDTLS_PSA_CRYPTO_C \
  MBEDTLS_SSL_SESSION_TICKETS MBEDTLS_SSL_ALPN MBEDTLS_SSL_SERVER_NAME_INDICATION \
  MBEDTLS_KEY_EXCHANGE_ECDHE_RSA_ENABLED MBEDTLS_KEY_EXCHANGE_ECDHE_ECDSA_ENABLED; do
  grep -q "^ *#define $opt\b" include/mbedtls/mbedtls_config.h || { echo "port: mbedtls: $opt is off" >&2; exit 1; }
done
# The entropy source must be the platform's, not a replacement.
! grep -q '^#define MBEDTLS_NO_PLATFORM_ENTROPY' include/mbedtls/mbedtls_config.h

quietly build.log make -j"$(nproc)" lib CC="$CC" AR="$AR" RANLIB="$RANLIB" CFLAGS="-O2 -Os" WARNING_CFLAGS="-w"
for l in mbedtls mbedx509 mbedcrypto; do install -D -m 644 "library/lib$l.a" "$ports/dev/lib/lib$l.a"; done
rm -rf "$ports/dev/include/mbedtls" "$ports/dev/include/psa"
mkdir -p "$ports/dev/include"
cp -r include/mbedtls include/psa "$ports/dev/include/"
mark_built mbedtls
echo "port: mbedtls 3.6.8 ($(( $(cat library/libmbedtls.a library/libmbedx509.a library/libmbedcrypto.a | wc -c) / 1024 )) KiB of libraries)"
