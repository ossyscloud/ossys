// C++ exceptions built inside OSSys by `clang++ -fexceptions -fwasm-exceptions` (ossys-ld links libc++ with
// exceptions): thrown and caught by type across frames with destructors run, rethrown, and thrown by the library.
#include <cstdio>
#include <stdexcept>
#include <string>
#include <vector>

struct Noisy {
  const char *name;
  explicit Noisy(const char *n) : name(n) {}
  ~Noisy() { std::printf("destroyed %s\n", name); }
};
[[gnu::noinline]] static int deep(int n) {
  Noisy here("deep");
  if (n > 2) throw std::runtime_error("too deep: " + std::to_string(n));
  return n;
}
int main() {
  try { deep(3); } catch (const std::exception &e) { std::printf("caught: %s\n", e.what()); }
  try {
    try { throw 42; } catch (int i) { std::printf("caught %d, rethrowing\n", i); throw; }
  } catch (int i) { std::printf("caught %d again\n", i); }
  try { (void)std::vector<int>(3).at(7); } catch (const std::out_of_range &) { std::printf("the library threw out_of_range\n"); }
  return 0;
}
