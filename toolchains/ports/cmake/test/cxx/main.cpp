#include <iostream>
#include <numeric>
#include <string>
#include "config.h"
#include "sum.h"
std::string generated();
int main() {
  std::vector<int> v(10);
  std::iota(v.begin(), v.end(), 1);
  std::cout << "hello from C++: " << sum(v) << ", " << generated() << ", version " << HELLO_VERSION << std::endl;
}
