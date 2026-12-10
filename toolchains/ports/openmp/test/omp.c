// OpenMP in C: a parallel loop with a reduction, the thread numbers seen, a critical section, a barrier, a task
// and a single. Prints what it found; `omp.c` built by clang inside OSSys or by ossys-cc outside. With a number
// as its argument it times a parallel loop on that many threads instead.
#include <omp.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>

static double now(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec + t.tv_nsec / 1e9; }

static double work(int n) {
  double s = 0;
#pragma omp parallel for reduction(+ : s) schedule(static)
  for (int i = 0; i < n; i++) {
    double x = i * 1e-6;
    for (int k = 0; k < 200; k++) x = x * 0.999 + 1e-3;
    s += x;
  }
  return s;
}

int main(int argc, char **argv) {
  if (argc > 1) {
    int threads = atoi(argv[1]);
    double t0 = now();
    omp_set_num_threads(threads);
#pragma omp parallel
    { (void)0; }
    double t1 = now();
#pragma omp parallel
    { (void)0; }
    double t2 = now();
    double s = work(4000000);
    double t3 = now();
    printf("threads %d: start and first region %.1f ms, second %.3f ms, loop %.1f ms (%.6g)\n", threads, (t1 - t0) * 1e3, (t2 - t1) * 1e3, (t3 - t2) * 1e3, s);
    return 0;
  }
  long long sum = 0;
#pragma omp parallel for reduction(+ : sum)
  for (int i = 1; i <= 100000; i++) sum += i;
  int seen = 0, most = 0, critical = 0, tasks = 0;
#pragma omp parallel
  {
#pragma omp atomic
    seen |= 1 << omp_get_thread_num();
#pragma omp critical
    {
      critical++;
      if (omp_get_num_threads() > most) most = omp_get_num_threads();
    }
#pragma omp barrier
#pragma omp single
    {
      for (int t = 0; t < 8; t++) {
#pragma omp task
        {
#pragma omp atomic
          tasks++;
        }
      }
    }
  }
  int threads = 0;
  for (int b = seen; b; b >>= 1) threads += b & 1;
  printf("sum %lld, max threads %d, team %d, threads seen %d, critical %d, tasks %d, in parallel %d\n", sum,
         omp_get_max_threads(), most, threads, critical, tasks, omp_in_parallel());
  return sum == 5000050000LL && threads == most && critical == most && tasks == 8 && most > 1 ? 0 : 1;
}
