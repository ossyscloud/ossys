/* ossys/code.h: WebAssembly a program generates while it runs, loaded into the program itself.
   Header only: the work is the POSIX personality's (packages/personalities/src/code.ts).

       #include <ossys/code.h>

       static int add(int a, int b) { return a + b; }
       ...
       uint32_t funcs[] = { (uint32_t)(uintptr_t)add };     // fn.0 in the module is `add`
       int first = ossys_code_load(wasm, wasm_len, funcs, 1);
       if (first < 0) { char why[200]; ossys_code_error(why, sizeof why); ... }
       int (*f)(int) = (int (*)(int))(uintptr_t)first;      // the module's first exported function
       f(41);
       ossys_code_unload(first);

   The module is compiled and instantiated against the program's own memory and function table; each
   function it exports is put in the table, the first at the index returned and the rest after it in
   export order, and is called through a function pointer like any of the program's own. It may import
   only env.memory (the program's memory: shared, with a maximum of 65536 pages, in a program with threads;
   without a maximum otherwise), env.table (the function table), env.<name> for a global the program
   exports (__stack_pointer; __asyncify_state where the program has Asyncify, below), and fn.<i>, the
   function at funcs[i] (one of the program's own, not loaded code), whose type must be the import's; and
   export only functions. Anything else is refused (EINVAL), as is a module that does not compile; more
   than 65536 modules or 512 MiB of them loaded at once is ENOMEM; a program not linked with
   `ossys-cc -ossys-jit` (a table that can grow) gets ENOSYS. ossys_code_error says why, as text.

   Loaded code belongs to the thread that loaded it: every thread has its own table, and an index means
   nothing in another thread. A forked child has the forking thread's code again at the same indices; exec
   ends it; a process holding any is never frozen. Loaded code is not instrumented by Asyncify: it must not
   be on the stack when the program forks or calls setjmp, and in a program with Asyncify, after each call
   into the program it must return at once if __asyncify_state is not 0 (a longjmp, or a signal handler's,
   is passing through it). With `ossys-cc -ossys-jit` such a program exports that global. */
#ifndef OSSYS_CODE_H
#define OSSYS_CODE_H
#include <errno.h>
#include <stddef.h>
#include <stdint.h>

__attribute__((import_module("ossys"), import_name("code_load")))
int __ossys_code_load(const void *wasm, size_t length, const uint32_t *funcs, size_t nfuncs);
__attribute__((import_module("ossys"), import_name("code_unload")))
int __ossys_code_unload(int first);
/** Writes why the last load failed into `buf` (cut short to fit, NUL-terminated); its length. */
__attribute__((import_module("ossys"), import_name("code_error")))
int ossys_code_error(char *buf, size_t length);

/** Loads a module: the table index of its first exported function, or -1 (errno). */
static inline int ossys_code_load(const void *wasm, size_t length, const uint32_t *funcs, size_t nfuncs) {
  int r = __ossys_code_load(wasm, length, funcs, nfuncs);
  return r < 0 ? (errno = -r, -1) : r;
}
/** Empties the slots a load filled (`first`, what it returned), for later loads: 0, or -1 (EINVAL: nothing loaded there). */
static inline int ossys_code_unload(int first) {
  int r = __ossys_code_unload(first);
  return r < 0 ? (errno = -r, -1) : 0;
}
#endif
