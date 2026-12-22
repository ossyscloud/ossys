// What dyn.cpp (a C++ program built -dynamic) and libcxxdyn.so (libcxxdyn.cpp, a C++ library)
// share: classes with no key function, whose type_info each defines (vague linkage), so that
// catching one and dynamic_cast across the boundary need the loader to take the program's for
// both, as ELF's does.
#pragma once
#include <ostream>
#include <stdexcept>
#include <string>

struct Shape {
  virtual ~Shape() {}
  virtual std::string name() const = 0;
};

struct Thrown : std::runtime_error {
  int code;
  Thrown(const char *what, int c) : std::runtime_error(what), code(c) {}
};

template <int N> struct Tagged { virtual ~Tagged() {} int n = N; };

// The library's functions, by name (dlsym), as C.
extern "C" {
typedef Shape *(*make_fn)(int sides);
typedef void (*throw_fn)(int code);
typedef int (*call_fn)(void (*)(int));
typedef std::ostream *(*cout_fn)();
typedef const std::type_info *(*type_fn)();
typedef void (*selftest_fn)();
}
