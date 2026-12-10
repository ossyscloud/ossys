// build: -fexceptions
// Exceptions (ossys-c++ -fexceptions: WebAssembly's own): thrown
// and caught across frames with destructors run on the way, by type, rethrown, kept and thrown
// again, thrown by the library; a loop that computes inside a try block still hears a signal;
// setjmp and longjmp, and fork from inside a try block, with each side throwing afterwards.
#include <csetjmp>
#include <csignal>
#include <cstdio>
#include <exception>
#include <iostream>
#include <map>
#include <stdexcept>
#include <string>
#include <vector>
#include <sys/time.h>
#include <sys/wait.h>
#include <unistd.h>

struct Noisy {
  const char *name;
  explicit Noisy(const char *n) : name(n) {}
  ~Noisy() { std::printf("  destroyed: %s\n", name); }
};
struct Problem : std::runtime_error {
  int code;
  Problem(const std::string &what, int code) : std::runtime_error(what), code(code) {}
};

// (It could return, as far as the compiler can tell: see the note on `spin` below.)
static volatile int lowest = 0;
[[gnu::noinline]] static void deep(int n) {
  if (n < lowest) return;
  Noisy local(n % 2 ? "an odd frame" : "an even frame");
  if (n == 0) throw Problem("the bottom was reached", 42);
  deep(n - 1);
  std::puts("never printed");
}

static volatile std::sig_atomic_t rang;
static void on_alarm(int) { rang = 1; }
static std::jmp_buf jump;

// (Each part is a function of its own that can return: what the compiler can see is reached only
// through a handler it puts inside that handler, where fork and setjmp do not work; see `limit`.)
[[gnu::noinline]] static unsigned long spin(bool then_throw) {
  volatile unsigned long turns = 0;
  while (!rang) turns = turns + 1;
  if (then_throw) throw Problem("the alarm rang", 1);
  return turns;
}

[[gnu::noinline]] static int forked(bool child_throws) {
  Noisy here("the frame that forked");
  pid_t pid = fork();
  if (pid == 0) {
    try { deep(2); }
    catch (const Problem &p) { std::cout << "  child: caught code " << p.code << std::endl; }
    if (child_throws) throw 3;
    return 0;
  }
  int status = 0;
  waitpid(pid, &status, 0);
  return WIFEXITED(status) ? WEXITSTATUS(status) : -1;
}

// The limit: fork, setjmp and longjmp where a handler is open end the program,
// which says why. `except limit` shows it.
[[gnu::noinline]] static int limit() {
  try { deep(0); }
  catch (const Problem &) {
    std::cout << "fork in a handler:" << std::endl;
    if (fork() == 0) _exit(0);
  }
  std::cout << "never printed" << std::endl;
  return 0;
}

int main(int argc, char **argv) {
  if (argc > 1 && std::string(argv[1]) == "limit") return limit();

  try { deep(3); }
  catch (const std::exception &e) { std::cout << "caught by its base class: " << e.what() << std::endl; }

  try {
    try { deep(1); }
    catch (Problem &p) { std::cout << "inner handler: code " << p.code << std::endl; p.code++; throw; }
  } catch (const Problem &p) { std::cout << "outer handler: code " << p.code << std::endl; }

  try { if (argc > 0) throw 7; } catch (int n) { std::cout << "an int: " << n << '\n'; }
  try { if (argc > 0) throw std::string("a string"); } catch (...) { std::cout << "something, caught by catch (...)\n"; }

  try { std::vector<int> v(3); v.at(argc + 9) = 1; }
  catch (const std::out_of_range &) { std::cout << "out_of_range from vector::at\n"; }
  try { std::cout << std::stoi("not a number"); }
  catch (const std::invalid_argument &) { std::cout << "invalid_argument from stoi\n"; }
  try { std::map<std::string, int> m; std::cout << m.at("absent"); }
  catch (const std::logic_error &) { std::cout << "a logic_error from map::at\n"; }

  std::exception_ptr kept;
  try { if (argc > 0) throw Problem("kept for later", 5); } catch (...) { kept = std::current_exception(); }
  try { if (kept) std::rethrow_exception(kept); }
  catch (const Problem &p) { std::cout << "thrown again: " << p.what() << ", code " << p.code << '\n'; }

  // (The loop makes no system call: the check the toolchain puts in every loop delivers the signal.)
  std::signal(SIGALRM, on_alarm);
  struct itimerval soon = {{0, 0}, {0, 30000}};
  setitimer(ITIMER_REAL, &soon, nullptr);
  try { spin(argc > 0); }
  catch (const Problem &p) { std::cout << "a computing loop in a try block: " << p.what() << std::endl; }

  // A system call made from a handler, and a program started from one (posix_spawn copies nothing).
  try { deep(argc - 1); }
  catch (const Problem &) { std::cout << "system() in a handler: " << WEXITSTATUS(std::system("exit 4")) << std::endl; }

  if (int back = setjmp(jump)) std::cout << "longjmp: back with " << back << std::endl;
  else {
    try { std::longjmp(jump, 4); } catch (...) { std::cout << "never printed\n"; }
  }

  std::cout << "fork, from inside a try block:" << std::endl;
  try {
    int code = forked(argc > 0);
    std::cout << "  parent: the child returned " << code << std::endl;
  } catch (int code) {
    std::cout << "  child: leaving with " << code << std::endl;
    return code;
  }

  // An exception nobody catches ends the program by abort, as anywhere.
  pid_t pid = fork();
  if (pid == 0) {
    std::fclose(stderr);   // (std::terminate's message is the library's own wording)
    throw std::runtime_error("nobody catches this");
  }
  int status = 0;
  waitpid(pid, &status, 0);
  std::cout << "uncaught in a child: " << (WIFSIGNALED(status) && WTERMSIG(status) == SIGABRT ? "aborted" : "something else") << std::endl;

  // exit is not an exception: no destructor of a frame on the stack runs.
  Noisy last("never destroyed: exit unwinds nothing");
  std::exit(0);
}
