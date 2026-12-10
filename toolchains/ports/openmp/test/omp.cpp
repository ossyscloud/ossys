// OpenMP in C++: a parallel loop over a std::vector with a reduction, and threads counted in a std::set under a
// critical section. Built by clang++ -fopenmp -pthread inside OSSys.
#include <omp.h>
#include <cstdio>
#include <numeric>
#include <set>
#include <vector>

int main() {
  std::vector<double> v(100000);
  std::iota(v.begin(), v.end(), 1.0);
  double sum = 0;
  std::set<int> seen;
#pragma omp parallel for reduction(+ : sum)
  for (long i = 0; i < (long)v.size(); i++) {
    sum += v[i] * 2;
    if (i % 1000 == 0) {
#pragma omp critical
      seen.insert(omp_get_thread_num());
    }
  }
  std::printf("sum %.0f, threads seen %zu of %d\n", sum, seen.size(), omp_get_max_threads());
  return sum == 10000100000.0 && seen.size() > 1 ? 0 : 1;
}
