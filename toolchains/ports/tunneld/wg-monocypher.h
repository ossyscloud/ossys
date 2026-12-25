/* OSSys: WireGuard's X25519 and (X)ChaCha20-Poly1305 on Monocypher 4.0.2, for wireguard-lwip's crypto.h (which
   names these in place of its reference code: wireguard-lwip.patch). BSD-3-Clause, as OSSys. */
#ifndef WG_MONOCYPHER_H
#define WG_MONOCYPHER_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "monocypher.h"

/* X25519; -1 for an all-zero result (a low-order point), which WireGuard refuses. */
static inline int wg_x25519(uint8_t out[32], const uint8_t scalar[32], const uint8_t point[32]) {
  crypto_x25519(out, scalar, point);
  uint8_t any = 0;
  for (int i = 0; i < 32; i++) any |= out[i];
  return any ? 0 : -1;
}

/* RFC 8439's AEAD with WireGuard's nonce: 32 bits of zeros, then the counter (64 bits, little-endian). The tag follows
   the cipher text in `dst`; `dst` may be `src`. */
static inline void wg_aead_encrypt(uint8_t *dst, const uint8_t *src, size_t len, const uint8_t *ad, size_t ad_len, uint64_t counter, const uint8_t *key) {
  uint8_t nonce[12] = { 0 };
  for (int i = 0; i < 8; i++) nonce[4 + i] = (uint8_t)(counter >> (8 * i));
  crypto_aead_ctx ctx;
  crypto_aead_init_ietf(&ctx, key, nonce);
  crypto_aead_write(&ctx, dst, dst + len, ad, ad_len, src, len);
  crypto_wipe(&ctx, sizeof ctx);
}

/* `src` is the cipher text and its tag (`len` with the tag); false if the tag is wrong, and nothing is written then. */
static inline bool wg_aead_decrypt(uint8_t *dst, const uint8_t *src, size_t len, const uint8_t *ad, size_t ad_len, uint64_t counter, const uint8_t *key) {
  if (len < 16) return false;
  uint8_t nonce[12] = { 0 };
  for (int i = 0; i < 8; i++) nonce[4 + i] = (uint8_t)(counter >> (8 * i));
  crypto_aead_ctx ctx;
  crypto_aead_init_ietf(&ctx, key, nonce);
  int bad = crypto_aead_read(&ctx, dst, src + len - 16, ad, ad_len, src, len - 16);
  crypto_wipe(&ctx, sizeof ctx);
  return bad == 0;
}

/* XChaCha20-Poly1305 (the cookie reply's), with a 24-byte nonce. */
static inline void wg_xaead_encrypt(uint8_t *dst, const uint8_t *src, size_t len, const uint8_t *ad, size_t ad_len, const uint8_t *nonce, const uint8_t *key) {
  crypto_aead_lock(dst, dst + len, key, nonce, ad, ad_len, src, len);
}

static inline bool wg_xaead_decrypt(uint8_t *dst, const uint8_t *src, size_t len, const uint8_t *ad, size_t ad_len, const uint8_t *nonce, const uint8_t *key) {
  if (len < 16) return false;
  return crypto_aead_unlock(dst, src + len - 16, key, nonce, ad, ad_len, src, len - 16) == 0;
}
#endif
