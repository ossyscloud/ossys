// The compares of SSE store masks (all ones or none) in the destination, for each predicate, with numbers and a NaN:
// scalar double and single, packed double and single. Blink stored -1.0 and 0.0, and took "not less than" and "not
// less than or equal" as "greater or equal" and "greater".
#include <emmintrin.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#define SD(name, op) for (int i = 0; i < 4; i++) { __m128d r = op(_mm_set_pd(7.5, a[i]), _mm_set_pd(9.5, b[i])); uint64_t w[2]; memcpy(w, &r, 16); printf("%s %d: %016llx %016llx\n", name, i, (unsigned long long)w[0], (unsigned long long)w[1]); }
#define SS(name, op) for (int i = 0; i < 4; i++) { __m128 r = op(_mm_set_ps(3, 2, 1, (float)a[i]), _mm_set_ps(4, 5, 6, (float)b[i])); uint32_t w[4]; memcpy(w, &r, 16); printf("%s %d: %08x %08x %08x %08x\n", name, i, w[0], w[1], w[2], w[3]); }
#define PD(name, op) for (int i = 0; i < 4; i++) { __m128d r = op(_mm_set_pd(a[i], a[3 - i]), _mm_set_pd(b[i], b[3 - i])); uint64_t w[2]; memcpy(w, &r, 16); printf("%s %d: %016llx %016llx\n", name, i, (unsigned long long)w[0], (unsigned long long)w[1]); }
#define PS(name, op) for (int i = 0; i < 4; i++) { __m128 r = op(_mm_set_ps((float)a[i], (float)a[3 - i], (float)a[i], 1), _mm_set_ps((float)b[i], (float)b[3 - i], 2, (float)b[i])); uint32_t w[4]; memcpy(w, &r, 16); printf("%s %d: %08x %08x %08x %08x\n", name, i, w[0], w[1], w[2], w[3]); }

int main(void) {
  volatile double nan = NAN;
  double a[] = {1.0, 2.0, 2.0, nan}, b[] = {2.0, 1.0, 2.0, 1.0};
  SD("cmpeq_sd", _mm_cmpeq_sd) SD("cmplt_sd", _mm_cmplt_sd) SD("cmple_sd", _mm_cmple_sd) SD("cmpunord_sd", _mm_cmpunord_sd)
  SD("cmpneq_sd", _mm_cmpneq_sd) SD("cmpnlt_sd", _mm_cmpnlt_sd) SD("cmpnle_sd", _mm_cmpnle_sd) SD("cmpord_sd", _mm_cmpord_sd)
  SS("cmplt_ss", _mm_cmplt_ss) SS("cmpnlt_ss", _mm_cmpnlt_ss) SS("cmpnle_ss", _mm_cmpnle_ss) SS("cmpunord_ss", _mm_cmpunord_ss)
  PD("cmple_pd", _mm_cmple_pd) PD("cmpnlt_pd", _mm_cmpnlt_pd) PD("cmpneq_pd", _mm_cmpneq_pd)
  PS("cmpeq_ps", _mm_cmpeq_ps) PS("cmpnle_ps", _mm_cmpnle_ps) PS("cmpord_ps", _mm_cmpord_ps)
  return 0;
}
