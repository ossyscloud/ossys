// Arithmetic, flags and branches in loops hot enough to be translated: prints a checksum, which must be the same
// under Blink as when run natively.
#include <stdint.h>
#include <stdio.h>

static uint64_t seed = 88172645463325252ull;
static uint64_t Next(void) {
  seed ^= seed << 13, seed ^= seed >> 7, seed ^= seed << 17;
  return seed;
}

__attribute__((noinline)) static uint64_t Mix(uint64_t a, uint64_t b, int64_t c, uint32_t d, uint32_t e) {
  uint64_t h = 0;
  if (a < b) h += 1;
  if ((int64_t)a < c) h += 2;
  if (a == b) h += 4;
  if ((int64_t)a <= c) h += 8;
  if (d > e) h += 16;
  if ((int32_t)d >= (int32_t)e) h += 32;
  if (a + b < a) h += 64;                    // carry
  if (__builtin_add_overflow((int64_t)a, c, &c)) h += 128;
  if (__builtin_sub_overflow((int32_t)d, (int32_t)e, (int32_t *)&e)) h += 256;
  if ((int32_t)(d - e) < 0) h += 512;        // sign
  if (!((a ^ b) & 0xff00)) h += 1024;        // test
  uint16_t s16 = (uint16_t)a + (uint16_t)b, u16 = (uint16_t)(d >> 3);
  uint8_t q = (uint8_t)(a ^ b);
  if (s16 < (uint16_t)a) h += 2048;          // 16 bits
  if ((int16_t)(s16 - u16) < 0) h += 4096;
  if (q > 0x80 || (int8_t)q < -3) h += 8192; // bytes
  h += (uint64_t)(uint16_t)(s16 * 3 - u16) << 13;
  h ^= (a - b) * 3 + (d | e) - (a & c) + (uint32_t)(d + e);
  h += (uint64_t)(uint32_t)(d - e) << 7;
  return h;
}

// Vectorised by the compiler (SSE2: pxor, paddd, pslld, psrld, pshufd, movdqa and the like).
__attribute__((noinline)) static uint32_t Lanes(uint32_t *v, int n, uint32_t k) {
  uint32_t h = 0;
  int i;
  for (i = 0; i < n; ++i) v[i] = ((v[i] << 7) | (v[i] >> 25)) ^ (v[i] + k) ^ (v[i] >> 3);
  for (i = 0; i < n; ++i) h += v[i] ^ (uint32_t)i;
  return h;
}

int main(void) {
  static uint32_t v[64];
  uint64_t sum = 0;
  int i;
  for (i = 0; i < 300000; ++i) {
    uint64_t a = Next(), b = i & 7 ? Next() : a;
    int64_t c = (int64_t)Next() >> (i & 63);
    uint32_t d = (uint32_t)Next(), e = i & 3 ? (uint32_t)Next() : d;
    sum = sum * 31 + Mix(a, b, c, d, e);
    sum += Mix(a >> 3, b >> 1, -c, d >> 1, e);
    if (!(i & 15)) v[i & 63] ^= (uint32_t)a, sum += Lanes(v, 64, d);
  }
  printf("alu %016llx\n", (unsigned long long)sum);
  return 0;
}
