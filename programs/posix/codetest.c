// build: -ossys-jit -Ipackages/c/include
/* codetest: WebAssembly the program generates and loads into itself (ossys/code.h, `ossys-cc -ossys-jit`).
   Builds small modules by hand: one calls a function of the program and reads its memory, one is passed
   through by a longjmp (it leaves when __asyncify_state says so), and ones that are refused. Loaded code is
   called through function pointers, in the program and in a forked child, and its slots are used again. */
#include <ossys/code.h>
#include <setjmp.h>
#include <stdio.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

static unsigned char buf[512];
static size_t len;
static void put(const void *p, size_t n) { memcpy(buf + len, p, n); len += n; }
static void byte(unsigned b) { buf[len++] = (unsigned char)b; }
static void name(const char *s) { byte((unsigned)strlen(s)); put(s, strlen(s)); }
/** A section: its id, then its body (written by `body`) with its size in front (one byte: they are small). */
static void section(unsigned id, void (*body)(void)) {
  byte(id);
  size_t at = len++;
  body();
  buf[at] = (unsigned char)(len - at - 1);
}
static void header(void) { len = 0; put("\0asm\1\0\0\0", 8); }

/* Module A: imports env.memory and fn.0 = add(i32, i32) -> i32; exports f(p) = add(*p, 1) and g() = 7. */
static void a_types(void) { put((unsigned char[]){3, 0x60, 2, 0x7f, 0x7f, 1, 0x7f, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 0, 1, 0x7f}, 16); }
static void a_imports(void) { byte(2); name("env"); name("memory"); byte(2); byte(0); byte(0); name("fn"); name("0"); byte(0); byte(0); }
static void a_funcs(void) { put((unsigned char[]){2, 1, 2}, 3); }
static void a_exports(void) { byte(2); name("f"); byte(0); byte(1); name("g"); byte(0); byte(2); }
static void a_code(void) {
  put((unsigned char[]){2, 11, 0, 0x20, 0, 0x28, 2, 0, 0x41, 1, 0x10, 0, 0x0b, 4, 0, 0x41, 7, 0x0b}, 18);
}
static void module_a(void) { header(); section(1, a_types); section(2, a_imports); section(3, a_funcs); section(7, a_exports); section(10, a_code); }

/* Module B: imports env.__asyncify_state and fn.0 = jumper(i32); exports h(x): jumper(x), then 0 if a longjmp is
   passing (the state is not 0), else 99. */
static void b_types(void) { put((unsigned char[]){2, 0x60, 1, 0x7f, 0, 0x60, 1, 0x7f, 1, 0x7f}, 10); }
static void b_imports(void) { byte(2); name("env"); name("__asyncify_state"); byte(3); byte(0x7f); byte(1); name("fn"); name("0"); byte(0); byte(0); }
static void b_funcs(void) { put((unsigned char[]){1, 1}, 2); }
static void b_exports(void) { byte(1); name("h"); byte(0); byte(1); }
static void b_code(void) {
  put((unsigned char[]){1, 17, 0, 0x20, 0, 0x10, 0, 0x23, 0, 0x04, 0x40, 0x41, 0, 0x0f, 0x0b, 0x41, 0xe3, 0, 0x0b}, 19);
}
static void module_b(void) { header(); section(1, b_types); section(2, b_imports); section(3, b_funcs); section(7, b_exports); section(10, b_code); }

/* Module C: imports what it may not (a WASI call). */
static void c_types(void) { put((unsigned char[]){1, 0x60, 0, 0}, 4); }
static void c_imports(void) { byte(1); name("wasi_snapshot_preview1"); name("sched_yield"); byte(0); byte(0); }
static void module_c(void) { header(); section(1, c_types); section(2, c_imports); }

static int add(int a, int b) { return a + b; }
static jmp_buf back;
static void jumper(int x) { if (x) longjmp(back, 5); }

int main(void) {
  char why[200];
  uint32_t funcs[] = {(uint32_t)(uintptr_t)add};
  module_a();
  int first = ossys_code_load(buf, len, funcs, 1);
  if (first < 0) { ossys_code_error(why, sizeof why); printf("load failed: %s\n", why); return 1; }
  int (*f)(int *) = (int (*)(int *))(uintptr_t)first;
  int (*g)(void) = (int (*)(void))(uintptr_t)(first + 1);
  static int forty = 40;
  printf("f=%d g=%d\n", f(&forty), g());

  fflush(stdout);
  pid_t child = fork();
  if (child == 0) { forty = 1; printf("child f=%d g=%d\n", f(&forty), g()); fflush(stdout); _exit(0); }
  int status;
  waitpid(child, &status, 0);
  printf("child ended %d\n", WEXITSTATUS(status));

  printf("unload=%d again=%d", ossys_code_unload(first), ossys_code_unload(first));
  printf(" EINVAL=%d", errno == EINVAL);
  printf(" reused=%d\n", ossys_code_load(buf, len, funcs, 1) == first);

  uint32_t jumpers[] = {(uint32_t)(uintptr_t)jumper};
  module_b();
  int hb = ossys_code_load(buf, len, jumpers, 1);
  if (hb < 0) { ossys_code_error(why, sizeof why); printf("load failed: %s\n", why); return 1; }
  int (*h)(int) = (int (*)(int))(uintptr_t)hb;
  int r = setjmp(back);
  if (r == 0) { printf("h=%d\n", h(0)); h(1); printf("not reached\n"); }
  else printf("longjmp through loaded code: %d\n", r);

  module_c();
  printf("bad import=%d", ossys_code_load(buf, len, NULL, 0));
  ossys_code_error(why, sizeof why);
  printf(" %s\n", strstr(why, "imports wasi_snapshot_preview1.sched_yield") ? "said why" : why);
  printf("garbage=%d", ossys_code_load("not wasm", 8, NULL, 0));
  ossys_code_error(why, sizeof why);
  printf(" %s\n", strncmp(why, "not a module", 12) == 0 ? "said why" : why);
  /* fn.0 given loaded code (h), refused. */
  uint32_t loaded[] = {(uint32_t)hb};
  module_a();
  printf("loaded as fn=%d\n", ossys_code_load(buf, len, loaded, 1));
  return 0;
}
