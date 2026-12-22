// build: -pthread -fexceptions -dynamic
// A C++ program that loads a C++ library (ossys-c++ -dynamic; the library is libcxxdyn.cpp, which
// names libc++.so as what it needs: the loader leaves that alone, since the runtime is this
// program's). Exceptions thrown across the boundary both ways, RTTI and dynamic_cast across it,
// the library's static constructor at dlopen and destructor at exit, its thread_local objects,
// and one std::cout for both.
#include "dyn.h"
#include <cstdio>
#include <cstdlib>
#include <dlfcn.h>
#include <iostream>
#include <typeinfo>

struct Circle : Shape {
  std::string name() const override { return "circle"; }
};

template <typename T> static T sym(void *lib, const char *name) {
  void *p = dlsym(lib, name);
  if (!p) { std::printf("no %s: %s\n", name, dlerror()); std::exit(1); }
  return reinterpret_cast<T>(p);
}

int main(int, char **) {
  std::cout << "program: loading the library" << std::endl;
  void *lib = dlopen("libcxxdyn.so", RTLD_NOW);
  if (!lib) { std::printf("dlopen: %s\n", dlerror()); return 1; }
  sym<selftest_fn>(lib, "cxxdyn_selftest")();

  try {
    sym<throw_fn>(lib, "cxxdyn_throw")(42);
  } catch (const Thrown &t) {
    std::cout << "program: caught the library's Thrown, code " << t.code << ": " << t.what() << std::endl;
  }
  try {
    sym<throw_fn>(lib, "cxxdyn_throw")(43);
  } catch (const std::exception &e) {
    std::cout << "program: caught it as std::exception: " << e.what() << std::endl;
  }
  int code = sym<call_fn>(lib, "cxxdyn_call")([](int x) { throw Thrown("thrown by the program", x * 6); });
  std::cout << "program: the library caught the program's Thrown, code " << code << std::endl;

  Shape *s = sym<make_fn>(lib, "cxxdyn_make")(4);
  Circle c;
  auto is_square = sym<int (*)(Shape *)>(lib, "cxxdyn_is_square");
  std::cout << "program: the library's shape is a " << s->name() << ", a Circle: " << (dynamic_cast<Circle *>(s) != nullptr)
            << "; the library says it is a Square: " << is_square(s) << ", and mine is: " << is_square(&c) << std::endl;
  delete s;
  std::cout << "program: typeid(Tagged<5>) is the same in both: " << (*sym<type_fn>(lib, "cxxdyn_type")() == typeid(Tagged<5>))
            << "; one std::cout: " << (sym<cout_fn>(lib, "cxxdyn_cout")() == &std::cout) << std::endl;
  std::cout << "program: exiting" << std::endl;
  return 0;
}
