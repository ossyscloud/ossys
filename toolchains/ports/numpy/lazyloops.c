// liblazyblas.so's own loops (OSSys, BSD-3-Clause): the calls it answers itself, neither loading nor entering
// OpenBLAS. lazyblas.py puts this file into lazyblas.c; a routine NAME that has an own_NAME here asks it first, and
// goes to OpenBLAS only when own_NAME returns 0.
//
// What is answered here, and why:
//  - the products of vectors (dot, dotu, dotc), axpy, copy and matrix by vector (gemv), at every size: OpenBLAS's
//    kernels for this target (generic C) are slower than a plain loop for the real types in Node, Chromium and
//    Firefox alike, and for the complex ones faster in none but Node;
//  - matrix by matrix (gemm, syrk) while the multiplications are few, and dgesv of a small matrix (the sizes
//    below, each the largest at which the loop is at least as fast as OpenBLAS's call in all three engines):
//    matplotlib multiplies and inverts its 3 by 3 transforms for every figure, and a program that only draws must
//    not load 13 MB for that.
// Each result is, bit for bit, what NumPy's own loops gave when it was built with no BLAS: every element a sum
// begun at zero and added to in the order of the index summed over, complex products as (ar*br - ai*bi, ar*bi +
// ai*br), in the element's own precision (numpy/_core/src/multiarray/arraytypes.c.src and vdot.c, umath/matmul.c.src);
// dgesv is LAPACK's unblocked elimination as NumPy's lapack_lite did it (dgetf2, dlaswp, dtrsm), operation for
// operation. So an answer does not depend on whether OpenBLAS happens to be loaded, nor on the engine. (Where
// NumPy itself does otherwise with a BLAS than without, that is not these loops' to mend: np.dot of an array and a
// scalar adds the products to zeros, so -0.0 becomes 0.0; np.vecdot and np.vecmat of complex64 get sums made in
// single precision, as np.vdot's always were, where NumPy's own loop for those two summed in double.)
// Only the forms NumPy calls are answered: alpha 1 and beta 0 for gemv, gemm and syrk; a conjugated transpose for
// the complex gemm alone. Any other is OpenBLAS's.
//
// The sizes were measured, a call at a time, with the environment variable OSSYS_LAZYBLAS, which is for that alone
// (read at the first call): `loops` answers everything here that can be, `openblas` nothing.
#include <float.h>
#include <stddef.h>
#include <stdint.h>

enum { ROW_MAJOR = 101, COL_MAJOR = 102, NO_TRANS = 111, TRANS = 112, CONJ_TRANS = 113, UPPER = 121, LOWER = 122 };

// The loop here while the multiplications are at most these: m * n * k for gemm (5 by 5 by 5; at 6 OpenBLAS's
// call is level with it, from 10 a fifth faster), n * n * k for syrk, which makes half of them (real: 12 by 12;
// complex: 9 by 9).
#define GEMM_SMALL 125
#define SYRK_SMALL 1728
#define CSYRK_SMALL 729
// dgesv of a matrix of at most this order, with at most as many right-hand sides (at 24 OpenBLAS's is 5% faster).
#define GESV_SMALL 20

static _Atomic int forced; // 0: not read yet; 1: by size; 2: always here; 3: always OpenBLAS
__attribute__((noinline)) static int read_forced(void) {
  const char *e = getenv("OSSYS_LAZYBLAS");
  int m = e && !strcmp(e, "loops") ? 2 : e && !strcmp(e, "openblas") ? 3 : 1;
  atomic_store_explicit(&forced, m, memory_order_relaxed);
  return m;
}
static inline int ours(int small) {
  int m = atomic_load_explicit(&forced, memory_order_relaxed);
  if (!m) m = read_forced();
  return m == 2 || (m == 1 && small);
}
#define AT(T, p) ((T *)(intptr_t)(p))
// Where element 0 of a vector of n is, by BLAS's rule for a negative increment.
#define FIRST(n, inc) ((inc) < 0 ? (ptrdiff_t)(1 - (n)) * (inc) : 0)

// ---- Real: s and d ----------------------------------------------------------------------------------------
#define REAL_LOOPS(T, s) \
static int own_cblas_##s##dot(T *out, int n, int x, int incx, int y, int incy) { \
  if (!ours(1)) return 0; \
  const T *p = AT(const T, x) + FIRST(n, incx), *q = AT(const T, y) + FIRST(n, incy); \
  T sum = 0; \
  for (int i = 0; i < n; i++, p += incx, q += incy) sum += *p * *q; \
  *out = sum; \
  return 1; \
} \
static int own_cblas_##s##axpy(int n, T alpha, int x, int incx, int y, int incy) { \
  if (!ours(1)) return 0; \
  const T *p = AT(const T, x) + FIRST(n, incx); \
  T *q = AT(T, y) + FIRST(n, incy); \
  for (int i = 0; i < n; i++, p += incx, q += incy) *q += *p * alpha; \
  return 1; \
} \
static int own_##s##copy_(int n_, int x, int incx_, int y, int incy_) { \
  if (!ours(1)) return 0; \
  int n = *AT(const int, n_), incx = *AT(const int, incx_), incy = *AT(const int, incy_); \
  if (n <= 0) return 1; \
  const T *p = AT(const T, x) + FIRST(n, incx); \
  T *q = AT(T, y) + FIRST(n, incy); \
  if (incx == 1 && incy == 1) memmove(q, p, (size_t)n * sizeof(T)); \
  else for (int i = 0; i < n; i++, p += incx, q += incy) *q = *p; \
  return 1; \
} \
static int own_cblas_##s##gemv(int order, int trans, int m, int n, T alpha, int a, int lda, int x, int incx, T beta, int y, int incy) { \
  if (alpha != 1 || beta != 0 || (order != ROW_MAJOR && order != COL_MAJOR) || (trans != NO_TRANS && trans != TRANS) || m < 0 || n < 0 || incx == 0 || incy == 0 || !ours(1)) return 0; \
  if (m == 0 || n == 0) return 1; \
  int by_rows = (order == ROW_MAJOR) == (trans == NO_TRANS), leny = trans == NO_TRANS ? m : n, lenx = trans == NO_TRANS ? n : m; \
  ptrdiff_t ai = by_rows ? lda : 1, al = by_rows ? 1 : lda; \
  const T *A = AT(const T, a), *X = AT(const T, x) + FIRST(lenx, incx); \
  T *Y = AT(T, y) + FIRST(leny, incy); \
  if (by_rows) for (int i = 0; i < leny; i++, A += ai, Y += incy) { \
    const T *p = A, *q = X; \
    T sum = 0; \
    for (int l = 0; l < lenx; l++, p += al, q += incx) sum += *p * *q; \
    *Y = sum; \
  } else { \
    /* (The matrix lies the other way: taken a row of the store at a time, each sum still gets its terms in order.) */ \
    T *r = Y; \
    for (int i = 0; i < leny; i++, r += incy) *r = 0; \
    for (int l = 0; l < lenx; l++, A += al, X += incx) { \
      const T *p = A, v = *X; \
      r = Y; \
      for (int i = 0; i < leny; i++, p++, r += incy) *r += *p * v; \
    } \
  } \
  return 1; \
} \
static int own_cblas_##s##gemm(int order, int ta, int tb, int m, int n, int k, T alpha, int a, int lda, int b, int ldb, T beta, int c, int ldc) { \
  if (alpha != 1 || beta != 0 || (order != ROW_MAJOR && order != COL_MAJOR) || (ta != NO_TRANS && ta != TRANS) || (tb != NO_TRANS && tb != TRANS) || m < 0 || n < 0 || k < 0 \
      || !ours((long long)m * n * k <= GEMM_SMALL)) return 0; \
  int a_rows = (order == ROW_MAJOR) == (ta == NO_TRANS), b_rows = (order == ROW_MAJOR) == (tb == NO_TRANS), row = order == ROW_MAJOR; \
  ptrdiff_t ai = a_rows ? lda : 1, al = a_rows ? 1 : lda, bl = b_rows ? ldb : 1, bj = b_rows ? 1 : ldb, ci = row ? ldc : 1, cj = row ? 1 : ldc; \
  const T *A = AT(const T, a), *B = AT(const T, b); \
  T *C = AT(T, c); \
  for (int i = 0; i < m; i++) for (int j = 0; j < n; j++) { \
    const T *p = A + i * ai, *q = B + j * bj; \
    T sum = 0; \
    for (int l = 0; l < k; l++, p += al, q += bl) sum += *p * *q; \
    C[i * ci + j * cj] = sum; \
  } \
  return 1; \
} \
static int own_cblas_##s##syrk(int order, int uplo, int trans, int n, int k, T alpha, int a, int lda, T beta, int c, int ldc) { \
  if (alpha != 1 || beta != 0 || (order != ROW_MAJOR && order != COL_MAJOR) || (uplo != UPPER && uplo != LOWER) || (trans != NO_TRANS && trans != TRANS) || n < 0 || k < 0 \
      || !ours((long long)n * n * k <= SYRK_SMALL)) return 0; \
  int a_rows = (order == ROW_MAJOR) == (trans == NO_TRANS), row = order == ROW_MAJOR; \
  ptrdiff_t ai = a_rows ? lda : 1, al = a_rows ? 1 : lda, ci = row ? ldc : 1, cj = row ? 1 : ldc; \
  const T *A = AT(const T, a); \
  T *C = AT(T, c); \
  for (int i = 0; i < n; i++) for (int j = uplo == UPPER ? i : 0; j < (uplo == UPPER ? n : i + 1); j++) { \
    const T *p = A + i * ai, *q = A + j * ai; \
    T sum = 0; \
    for (int l = 0; l < k; l++, p += al, q += al) sum += *p * *q; \
    C[i * ci + j * cj] = sum; \
  } \
  return 1; \
}
REAL_LOOPS(float, s)
REAL_LOOPS(double, d)

// ---- Complex: c and z (an element is two of T; alpha and beta come by address) ----------------------------------
#define IS(v, re) (AT(const T_, v)[0] == (re) && AT(const T_, v)[1] == 0)
#define COMPLEX_LOOPS(T, s) \
static int own_cblas_##s##dotu_sub(int n, int x, int incx, int y, int incy, int out) { \
  if (!ours(1)) return 0; \
  const T *p = AT(const T, x) + 2 * FIRST(n, incx), *q = AT(const T, y) + 2 * FIRST(n, incy); \
  T re = 0, im = 0; \
  for (int i = 0; i < n; i++, p += 2 * (ptrdiff_t)incx, q += 2 * (ptrdiff_t)incy) { re += p[0] * q[0] - p[1] * q[1]; im += p[0] * q[1] + p[1] * q[0]; } \
  AT(T, out)[0] = re; AT(T, out)[1] = im; \
  return 1; \
} \
static int own_cblas_##s##dotc_sub(int n, int x, int incx, int y, int incy, int out) { \
  if (!ours(1)) return 0; \
  const T *p = AT(const T, x) + 2 * FIRST(n, incx), *q = AT(const T, y) + 2 * FIRST(n, incy); \
  T re = 0, im = 0; \
  for (int i = 0; i < n; i++, p += 2 * (ptrdiff_t)incx, q += 2 * (ptrdiff_t)incy) { re += p[0] * q[0] + p[1] * q[1]; im += p[0] * q[1] - p[1] * q[0]; } \
  AT(T, out)[0] = re; AT(T, out)[1] = im; \
  return 1; \
} \
static int own_cblas_##s##axpy(int n, int alpha, int x, int incx, int y, int incy) { \
  if (!ours(1)) return 0; \
  const T ar = AT(const T, alpha)[0], ai = AT(const T, alpha)[1]; \
  const T *p = AT(const T, x) + 2 * FIRST(n, incx); \
  T *q = AT(T, y) + 2 * FIRST(n, incy); \
  for (int i = 0; i < n; i++, p += 2 * (ptrdiff_t)incx, q += 2 * (ptrdiff_t)incy) { const T re = p[0] * ar - p[1] * ai, im = p[0] * ai + p[1] * ar; q[0] += re; q[1] += im; } \
  return 1; \
} \
static int own_##s##copy_(int n_, int x, int incx_, int y, int incy_) { \
  if (!ours(1)) return 0; \
  int n = *AT(const int, n_), incx = *AT(const int, incx_), incy = *AT(const int, incy_); \
  if (n <= 0) return 1; \
  const T *p = AT(const T, x) + 2 * FIRST(n, incx); \
  T *q = AT(T, y) + 2 * FIRST(n, incy); \
  if (incx == 1 && incy == 1) memmove(q, p, (size_t)n * 2 * sizeof(T)); \
  else for (int i = 0; i < n; i++, p += 2 * (ptrdiff_t)incx, q += 2 * (ptrdiff_t)incy) { q[0] = p[0]; q[1] = p[1]; } \
  return 1; \
} \
static int own_cblas_##s##gemv(int order, int trans, int m, int n, int alpha, int a, int lda, int x, int incx, int beta, int y, int incy) { \
  typedef T T_; \
  if (!IS(alpha, 1) || !IS(beta, 0) || (order != ROW_MAJOR && order != COL_MAJOR) || (trans != NO_TRANS && trans != TRANS) || m < 0 || n < 0 || incx == 0 || incy == 0 || !ours(1)) return 0; \
  if (m == 0 || n == 0) return 1; \
  int by_rows = (order == ROW_MAJOR) == (trans == NO_TRANS), leny = trans == NO_TRANS ? m : n, lenx = trans == NO_TRANS ? n : m; \
  ptrdiff_t ai = 2 * (ptrdiff_t)(by_rows ? lda : 1), al = 2 * (ptrdiff_t)(by_rows ? 1 : lda); \
  const T *A = AT(const T, a), *X = AT(const T, x) + 2 * FIRST(lenx, incx); \
  T *Y = AT(T, y) + 2 * FIRST(leny, incy); \
  if (by_rows) for (int i = 0; i < leny; i++, A += ai, Y += 2 * (ptrdiff_t)incy) { \
    const T *p = A, *q = X; \
    T re = 0, im = 0; \
    for (int l = 0; l < lenx; l++, p += al, q += 2 * (ptrdiff_t)incx) { re += p[0] * q[0] - p[1] * q[1]; im += p[0] * q[1] + p[1] * q[0]; } \
    Y[0] = re; Y[1] = im; \
  } else { \
    T *r = Y; \
    for (int i = 0; i < leny; i++, r += 2 * (ptrdiff_t)incy) r[0] = r[1] = 0; \
    for (int l = 0; l < lenx; l++, A += al, X += 2 * (ptrdiff_t)incx) { \
      const T *p = A, vr = X[0], vi = X[1]; \
      r = Y; \
      for (int i = 0; i < leny; i++, p += 2, r += 2 * (ptrdiff_t)incy) { const T re = p[0] * vr - p[1] * vi, im = p[0] * vi + p[1] * vr; r[0] += re; r[1] += im; } \
    } \
  } \
  return 1; \
} \
static int own_cblas_##s##gemm(int order, int ta, int tb, int m, int n, int k, int alpha, int a, int lda, int b, int ldb, int beta, int c, int ldc) { \
  typedef T T_; \
  if (!IS(alpha, 1) || !IS(beta, 0) || (order != ROW_MAJOR && order != COL_MAJOR) || ta < NO_TRANS || ta > CONJ_TRANS || tb < NO_TRANS || tb > CONJ_TRANS || m < 0 || n < 0 || k < 0 \
      || !ours((long long)m * n * k <= GEMM_SMALL)) return 0; \
  int a_rows = (order == ROW_MAJOR) == (ta == NO_TRANS), b_rows = (order == ROW_MAJOR) == (tb == NO_TRANS), row = order == ROW_MAJOR; \
  /* (A conjugated operand: its imaginary parts negated, which is exact. NumPy's vecmat conjugates its vector so.) */ \
  const T sa = ta == CONJ_TRANS ? -1 : 1, sb = tb == CONJ_TRANS ? -1 : 1; \
  ptrdiff_t ai = 2 * (ptrdiff_t)(a_rows ? lda : 1), al = 2 * (ptrdiff_t)(a_rows ? 1 : lda), bl = 2 * (ptrdiff_t)(b_rows ? ldb : 1), bj = 2 * (ptrdiff_t)(b_rows ? 1 : ldb); \
  ptrdiff_t ci = 2 * (ptrdiff_t)(row ? ldc : 1), cj = 2 * (ptrdiff_t)(row ? 1 : ldc); \
  const T *A = AT(const T, a), *B = AT(const T, b); \
  T *C = AT(T, c); \
  for (int i = 0; i < m; i++) for (int j = 0; j < n; j++) { \
    const T *p = A + i * ai, *q = B + j * bj; \
    T re = 0, im = 0; \
    for (int l = 0; l < k; l++, p += al, q += bl) { const T pi = sa * p[1], qi = sb * q[1]; re += p[0] * q[0] - pi * qi; im += p[0] * qi + pi * q[0]; } \
    C[i * ci + j * cj] = re; C[i * ci + j * cj + 1] = im; \
  } \
  return 1; \
} \
static int own_cblas_##s##syrk(int order, int uplo, int trans, int n, int k, int alpha, int a, int lda, int beta, int c, int ldc) { \
  typedef T T_; \
  if (!IS(alpha, 1) || !IS(beta, 0) || (order != ROW_MAJOR && order != COL_MAJOR) || (uplo != UPPER && uplo != LOWER) || (trans != NO_TRANS && trans != TRANS) || n < 0 || k < 0 \
      || !ours((long long)n * n * k <= CSYRK_SMALL)) return 0; \
  int a_rows = (order == ROW_MAJOR) == (trans == NO_TRANS), row = order == ROW_MAJOR; \
  ptrdiff_t ai = 2 * (ptrdiff_t)(a_rows ? lda : 1), al = 2 * (ptrdiff_t)(a_rows ? 1 : lda), ci = 2 * (ptrdiff_t)(row ? ldc : 1), cj = 2 * (ptrdiff_t)(row ? 1 : ldc); \
  const T *A = AT(const T, a); \
  T *C = AT(T, c); \
  for (int i = 0; i < n; i++) for (int j = uplo == UPPER ? i : 0; j < (uplo == UPPER ? n : i + 1); j++) { \
    const T *p = A + i * ai, *q = A + j * ai; \
    T re = 0, im = 0; \
    for (int l = 0; l < k; l++, p += al, q += al) { re += p[0] * q[0] - p[1] * q[1]; im += p[0] * q[1] + p[1] * q[0]; } \
    C[i * ci + j * cj] = re; C[i * ci + j * cj + 1] = im; \
  } \
  return 1; \
}
COMPLEX_LOOPS(float, c)
COMPLEX_LOOPS(double, z)

// ---- dgesv of a small matrix: LAPACK's dgetf2 (partial pivoting, a column at a time), then dlaswp and the two
// dtrsm of dgetrs, with every test and operation of the reference routines, in their order. A is n by n and B n by
// nrhs, both by columns. Arguments LAPACK would refuse are left to OpenBLAS, which says so.
static int own_dgesv_(int n_, int nrhs_, int a_, int lda_, int ipiv_, int b_, int ldb_, int info_) {
  int n = *AT(const int, n_), nrhs = *AT(const int, nrhs_), lda = *AT(const int, lda_), ldb = *AT(const int, ldb_);
  if (n < 1 || nrhs < 0 || lda < n || ldb < n || !ours(n <= GESV_SMALL && nrhs <= GESV_SMALL)) return 0;
  double *a = AT(double, a_), *b = AT(double, b_);
  int *ipiv = AT(int, ipiv_), info = 0;
#define A(i, j) a[(i) + (ptrdiff_t)(j) * lda]
#define B(i, j) b[(i) + (ptrdiff_t)(j) * ldb]
  for (int j = 0; j < n; j++) {
    // (idamax: the first of the largest.)
    int jp = j;
    double largest = __builtin_fabs(A(j, j));
    for (int i = j + 1; i < n; i++) if (__builtin_fabs(A(i, j)) > largest) { jp = i; largest = __builtin_fabs(A(i, j)); }
    ipiv[j] = jp + 1;
    if (A(jp, j) != 0) {
      if (jp != j) for (int l = 0; l < n; l++) { double t = A(j, l); A(j, l) = A(jp, l); A(jp, l) = t; }
      if (j < n - 1) {
        if (__builtin_fabs(A(j, j)) >= DBL_MIN) { const double r = 1. / A(j, j); for (int i = j + 1; i < n; i++) A(i, j) = r * A(i, j); }
        else for (int i = j + 1; i < n; i++) A(i, j) /= A(j, j);
      }
    } else if (info == 0) info = j + 1;
    // (dger with alpha -1: a column is passed over when its multiplier is zero.)
    if (j < n - 1) for (int l = j + 1; l < n; l++) if (A(j, l) != 0) { const double t = -1. * A(j, l); for (int i = j + 1; i < n; i++) A(i, l) += A(i, j) * t; }
  }
  *AT(int, info_) = info;
  if (info != 0 || nrhs == 0) return 1;
  for (int i = 0; i < n; i++) { int ip = ipiv[i] - 1; if (ip != i) for (int l = 0; l < nrhs; l++) { double t = B(i, l); B(i, l) = B(ip, l); B(ip, l) = t; } }
  for (int j = 0; j < nrhs; j++) {
    for (int k = 0; k < n; k++) if (B(k, j) != 0) for (int i = k + 1; i < n; i++) B(i, j) -= B(k, j) * A(i, k);
    for (int k = n - 1; k >= 0; k--) if (B(k, j) != 0) { B(k, j) /= A(k, k); for (int i = 0; i < k; i++) B(i, j) -= B(k, j) * A(i, k); }
  }
#undef A
#undef B
  return 1;
}
