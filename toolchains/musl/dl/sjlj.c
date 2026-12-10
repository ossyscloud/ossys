/*
 * setjmp and longjmp on WebAssembly's exceptions: the runtime of `ossys-cc -ossys-sjlj` (or
 * OSSYS_CC_SJLJ=1), built into libossys_sjlj.a beside both C libraries by build-dl.sh. Neither C
 * library is changed: only a program built with the option links it.
 *
 * Such a program's C is compiled with -mllvm -wasm-enable-sjlj: LLVM turns each function that calls
 * setjmp (or _setjmp) into one that notes, in the jmp_buf, which call of it this is and which point
 * to come back to (__wasm_setjmp), and that catches the tag __c_longjmp around its calls, asking
 * whether the jmp_buf thrown with is one of its own (__wasm_setjmp_test gives the point, or 0: not
 * mine, throw it on). longjmp (and _longjmp) throw the tag (__wasm_longjmp). The engine unwinds the
 * frames between, so nothing is copied and no call needs Asyncify: OSSys's own setjmp saves and
 * restores the whole stack with Asyncify, which instruments every function that might reach it.
 *
 * The program is linked without Asyncify, so it cannot fork: ossys-cc refuses to link one that
 * calls fork, vfork, daemon or forkpty, or that still has a setjmp of the C library's (sigsetjmp,
 * which LLVM does not lower, or an object compiled without the option). posix_spawn, system and
 * popen work (the kernel starts the child).
 *
 * In C++ with exceptions, a function's clean-ups (destructors) would catch a longjmp back to that
 * function's own setjmp too, and run before it came back: ossys-cc compiles such code through
 * sjlj-cleanups.ts, which puts a catch of its own before each clean-up and throws the longjmp on
 * from there with __ossys_sjlj_rethrow.
 */
#include <stdint.h>

/* The tag is the program's to define; the compiler only refers to it. */
__asm__(".globl __c_longjmp\n.tagtype __c_longjmp i32\n__c_longjmp:\n");

/* LLVM's layout of the first words of a jmp_buf (musl's is larger). */
struct wasm_jmp_buf
{
	void *call;
	uint32_t point;
};

/* What a longjmp carries: read by the catching function, by address, before anything else runs.
   Each thread its own. */
static _Thread_local struct
{
	void *env;
	int value;
} thrown;

void __wasm_setjmp(void *env, uint32_t point, void *call)
{
	struct wasm_jmp_buf *b = env;
	b->call = call;
	b->point = point;
}

uint32_t __wasm_setjmp_test(void *env, void *call)
{
	struct wasm_jmp_buf *b = env;
	return b->call == call ? b->point : 0;
}

_Noreturn void __wasm_longjmp(void *env, int value)
{
	thrown.env = env;
	thrown.value = value ? value : 1;
	__builtin_wasm_throw(1, &thrown);
}

/* A longjmp caught by sjlj-cleanups.ts's catch, thrown on (LLVM's lowering keeps the name
   __wasm_longjmp to itself). The value is already not 0. */
_Noreturn void __ossys_sjlj_rethrow(void *env, int value)
{
	__wasm_longjmp(env, value);
}
