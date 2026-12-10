// The smallest program that needs libc++.a itself: iostream.
#include <iostream>
int main() {
  std::cout << "hello from C++ " << 42 << ' ' << 1.5 << std::endl;
  std::cerr << "and on the error stream" << std::endl;
  return 0;
}
