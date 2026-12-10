#include <numeric>
#include "sum.h"
int sum(const std::vector<int> &v) { return std::accumulate(v.begin(), v.end(), 0); }
