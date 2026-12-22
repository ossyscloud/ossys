// build: -pthread -fexceptions -dynamic -shared -fPIC
// A C++ library (ossys-c++ -dynamic -shared), loaded by dyn.cpp (a C++ program: the C++ runtime is
// the program's) and by programs/posix/cxxdltest.c (a C program, as Python is: the runtime is
// /usr/lib/libc++.so, which this library names as what it needs). cxxdyn_selftest is what it does
// by itself; the rest is for dyn.cpp, across the boundary.
#include "dyn.h"
#include <atomic>
#include <cstdio>
#include <iostream>
#include <sstream>
#include <thread>
#include <typeinfo>
#include <vector>

// Constructed when the library is loaded, destroyed at exit.
static struct Announce {
  Announce() { std::cout << "library: static constructor ran" << std::endl; }
  ~Announce() { std::printf("library: static destructor ran\n"); std::fflush(stdout); }
} announce;

struct Square : Shape {
  std::string name() const override;
};
std::string Square::name() const { return "square"; }

// thread_local with a constructor and a destructor: each thread its own, destroyed as it ends.
static std::atomic<int> made{0}, destroyed{0};
struct PerThread {
  int id;
  PerThread() : id(++made) {}
  ~PerThread() { ++destroyed; }
};
static thread_local PerThread here;

extern "C" {
Shape *cxxdyn_make(int) { return new Square; }
void cxxdyn_throw(int code) { throw Thrown("thrown by the library", code); }
int cxxdyn_call(void (*cb)(int)) {
  try {
    cb(7);
  } catch (const Thrown &t) {
    return t.code;
  } catch (...) {
    return -1;
  }
  return 0;
}
int cxxdyn_is_square(Shape *s) { return dynamic_cast<Square *>(s) != nullptr; }
std::ostream *cxxdyn_cout() { return &std::cout; }
const std::type_info *cxxdyn_type() { return &typeid(Tagged<5>); }

void cxxdyn_selftest() {
  // Thrown and caught inside the library, by the exact type and by a base; one thrown by the runtime.
  try {
    throw Tagged<3>();
  } catch (const Tagged<3> &t) {
    std::cout << "library: caught its own Tagged<" << t.n << ">" << std::endl;
  }
  try {
    cxxdyn_throw(5);
  } catch (const std::runtime_error &e) {
    std::cout << "library: caught a runtime_error: " << e.what() << std::endl;
  }
  try {
    (void)std::stoi("not a number");
  } catch (const std::invalid_argument &) {
    std::cout << "library: caught the runtime's invalid_argument" << std::endl;
  }
  try {
    std::vector<int> v(2);
    (void)v.at(9);
  } catch (const std::exception &e) {
    std::cout << "library: caught " << (dynamic_cast<const std::out_of_range *>(&e) ? "out_of_range" : "something else") << std::endl;
  }
  // RTTI inside it, and a string stream (the runtime's locale).
  Shape *s = cxxdyn_make(4);
  std::ostringstream text;
  text << s->name() << " " << cxxdyn_is_square(s) << " " << 1.5;
  std::cout << "library: " << text.str() << std::endl;
  delete s;
  // thread_local: the first thread, then three more.
  (void)here.id;
  std::vector<std::thread> ts;
  for (int i = 0; i < 3; i++) ts.emplace_back([] { (void)here.id; });
  for (auto &t : ts) t.join();
  std::cout << "library: thread_local made " << made << ", destroyed " << destroyed << std::endl;
}
}
