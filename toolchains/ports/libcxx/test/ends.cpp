// build: -pthread -fexceptions
// How a program with threads and exceptions ends: `ends exit` calls exit with a
// thread running and objects with destructors on the stack (exit runs no destructors of frames:
// only what atexit holds); `ends throw` lets an exception go uncaught once a thread has run (the
// program ends as std::terminate would: a line on standard error, status 134).
#include <atomic>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <stdexcept>
#include <thread>

struct Loud {
  const char *name;
  ~Loud() { std::printf("destructor of %s ran\n", name); }
};

static std::atomic<bool> stop{false};

int main(int argc, char **argv) {
  const char *how = argc > 1 ? argv[1] : "";
  std::atexit([] { std::printf("atexit ran\n"); std::fflush(stdout); });
  std::thread t([] { while (!stop) std::this_thread::yield(); });
  if (std::strcmp(how, "exit") == 0) {
    Loud a{"main's frame"};
    try {
      Loud b{"a try block's frame"};
      std::printf("exiting\n");
      std::fflush(stdout);
      std::exit(3);
    } catch (...) {
      std::printf("caught the exit\n");
    }
  }
  stop = true;
  t.join();
  if (std::strcmp(how, "throw") == 0) {
    Loud c{"the thrower's frame"};
    std::printf("throwing\n");
    std::fflush(stdout);
    throw std::runtime_error("nobody catches this");
  }
  std::printf("say exit or throw\n");
  return 2;
}
