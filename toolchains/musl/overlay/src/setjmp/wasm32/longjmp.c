#include <setjmp.h>

__attribute__((import_module("ossys"), import_name("longjmp")))
_Noreturn void __ossys_longjmp(void *env, int val);

_Noreturn void longjmp(jmp_buf env, int val) { __ossys_longjmp(env, val ? val : 1); }
_Noreturn void _longjmp(jmp_buf env, int val) { __ossys_longjmp(env, val ? val : 1); }
