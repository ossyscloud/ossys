// build: -fexceptions -ossys-sjlj
// setjmp and longjmp on WebAssembly's exceptions beside C++'s (ossys-c++ -fexceptions -ossys-sjlj:
// toolchains/musl/dl/sjlj.c and sjlj-cleanups.ts). A longjmp runs the destructors of the frames it
// passes through, as an exception does, but not those of the frame whose setjmp it goes back to,
// where what was live is still in use; no catch, catch (...) included, sees it. Every object counts
// its constructions and destructions, and one destroyed twice says so.
#include <setjmp.h>
#include <stdexcept>
#include <stdio.h>
#include <string>
#ifdef THREADS
#include <thread>
#endif

static int made, destroyed, twice;

struct Obj {
  const char *name;
  volatile unsigned magic = 0x0b1ec7;
  explicit Obj(const char *n) : name(n) { made++; }
  ~Obj() {
    if (magic != 0x0b1ec7) { twice++; printf("     %s destroyed twice\n", name); }
    magic = 0xdead;
    destroyed++;
  }
};

static int failures;
static void check(const char *what, bool ok) {
  printf("%s %s\n", ok ? "ok  " : "FAIL", what);
  if (!ok) failures++;
}

static jmp_buf env;

__attribute__((noinline)) static void jump(int value) {
  Obj passed("passed");
  longjmp(env, value);
}

// 1. An object live across the setjmp: kept when the longjmp comes back, destroyed once at its end.
__attribute__((noinline)) static int kept() {
  Obj outer("outer");
  volatile int back = 0;
  if (setjmp(env) == 0) jump(7);
  else back = 1;
  return back + (outer.magic == 0x0b1ec7 ? 10 : 0) + destroyed * 100;
}

// 2. Through a frame with a setjmp of its own: that frame is passed through, so its object goes.
static jmp_buf other;
__attribute__((noinline)) static void middle() {
  Obj between("between");
  if (setjmp(other) == 0) jump(3);
  printf("FAIL middle's setjmp returned again\n");
}
__attribute__((noinline)) static int through() {
  Obj top("top");
  int v = setjmp(env);
  if (v == 0) middle();
  return v;
}

// 3. Recursion: each level has a setjmp and an object; a longjmp from the deepest to the first.
static jmp_buf levels[6];
__attribute__((noinline)) static int recurse(int n) {
  Obj level("level");
  if (setjmp(levels[n]) != 0) return n;
  if (n == 5) longjmp(levels[0], 1);
  return recurse(n + 1);
}

// 4. A C++ exception through a frame with a setjmp still runs its destructors.
__attribute__((noinline)) static void throws() { throw std::runtime_error("thrown"); }
__attribute__((noinline)) static void setjmp_then_throw() {
  Obj held("held");
  jmp_buf here;
  if (setjmp(here) == 0) throws();
}

// 5. catch (...) between the longjmp and its setjmp does not see it.
static int seen;
__attribute__((noinline)) static void catches_all() {
  try { jump(5); } catch (...) { seen++; }
}

// 6. After the longjmp came back, an exception from the same frame destroys its object once.
__attribute__((noinline)) static void back_then_throw() {
  Obj frame("frame");
  if (setjmp(env) == 0) jump(1);
  throws();
}

// 7. Several objects in nested scopes, and the longjmp from inside a try in the setjmp's own frame
// (as qpdf's Pl_DCT has it): those live at the setjmp are kept, each destroyed once at its own end.
// d, made after the setjmp and left by the longjmp, is not destroyed at all: the frame of the setjmp
// runs none of its destructors, as a longjmp runs none on other systems (C++ leaves it undefined).
__attribute__((noinline)) static int nested() {
  Obj a("a");
  Obj b("b");
  int r = 0;
  {
    Obj c("c");
    if (setjmp(env) == 0) {
      try {
        Obj d("d");
        jump(2);
      } catch (const std::exception &) {
        r = -1;
      }
    } else {
      r = (a.magic == 0x0b1ec7) + (b.magic == 0x0b1ec7) + (c.magic == 0x0b1ec7);
    }
  }
  return r;
}

// 8. As qpdf's Pl_DCT: a clean-up reached from calls before the setjmp and after it, and what was
// worked out before the setjmp used after the longjmp came back (a message the callee left).
struct Holder { Obj obj{"holder"}; jmp_buf buf; std::string msg; };
__attribute__((noinline)) static void may_throw(Holder *h) { if (!h) throw std::runtime_error("no holder"); }
__attribute__((noinline)) static void fail(Holder *h) {
  Obj passed("passed");
  h->msg = "a message long enough to be kept on the heap, as qpdf's is";
  longjmp(h->buf, 1);
}
__attribute__((noinline)) static std::string worked_out(int *where) {
  Holder h;
  may_throw(&h);
  int *at = where + *where;
  bool error = false;
  if (setjmp(h.buf) == 0) {
    try {
      fail(&h);
    } catch (std::exception &e) {
      h.msg = e.what();
      error = true;
    }
  } else {
    error = true;
  }
  may_throw(&h);
  *at = error ? 7 : 0;
  if (error) throw std::runtime_error(h.msg);
  return h.msg;
}

static int body() {
  int r = kept();
  check("an object live across setjmp is kept by the longjmp and destroyed once", r == 1 + 10 + 100 && made == 2 && destroyed == 2 && !twice);

  made = destroyed = 0;
  check("a frame with its own setjmp, passed through, has its destructors run", through() == 3 && made == 3 && destroyed == 3 && !twice);

  made = destroyed = 0;
  check("recursion: the levels passed through are destroyed, the first once at its end", recurse(0) == 0 && made == 6 && destroyed == 6 && !twice);

  made = destroyed = 0;
  bool caught = false;
  try { setjmp_then_throw(); } catch (const std::exception &e) { caught = true; }
  check("a C++ exception through a frame with a setjmp runs its destructors", caught && made == 1 && destroyed == 1 && !twice);

  made = destroyed = 0;
  int v = setjmp(env);
  if (v == 0) catches_all();
  check("catch (...) does not see a longjmp", v == 5 && seen == 0 && made == 1 && destroyed == 1);

  made = destroyed = 0;
  caught = false;
  try { back_then_throw(); } catch (const std::runtime_error &) { caught = true; }
  check("after a longjmp came back, an exception destroys the frame's object once", caught && made == 2 && destroyed == 2 && !twice);

  made = destroyed = 0;
  check("nested scopes and a try in the setjmp's frame: what the longjmp left is kept, and destroyed once", nested() == 3 && made == 5 && destroyed == 4 && !twice);

  made = destroyed = 0;
  int where[3] = {2, 0, 0};
  std::string got;
  try { worked_out(where); } catch (const std::runtime_error &e) { got = e.what(); }
  check("a message left before the longjmp, and a value worked out before the setjmp, are there after it",
        got == "a message long enough to be kept on the heap, as qpdf's is" && where[2] == 7 && made == 2 && destroyed == 2 && !twice);

  made = destroyed = 0;
  for (int i = 0; i < 1000; i++) kept();
  check("a thousand longjmps, each object destroyed once", made == 2000 && destroyed == 2000 && !twice);

  printf("%d failures\n", failures);
  return failures != 0;
}

int main() {
#ifdef THREADS
  // (In a thread of its own: the longjmp's record is each thread's own.)
  int r = 1;
  std::thread t([&] { r = body(); });
  t.join();
  return r;
#else
  return body();
#endif
}
