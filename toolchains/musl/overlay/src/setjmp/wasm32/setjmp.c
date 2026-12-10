/* ossys: setjmp and longjmp are done with Asyncify, the same mechanism as fork.
   setjmp leaves through an import; the personality unwinds the call stack, keeps a copy of
   it (the WebAssembly locals of every active function) and rewinds, so setjmp returns 0.
   longjmp unwinds whatever is running, puts that saved stack back and rewinds into it, so
   the original setjmp call returns a second time, with longjmp's value.

   As the C standard allows, non-volatile locals of the function that called setjmp have
   their setjmp-time values after a longjmp; anything in memory keeps its current value. */
#include <setjmp.h>
#include <signal.h>

__attribute__((import_module("ossys"), import_name("setjmp")))
int __ossys_setjmp(void *env);

int setjmp(jmp_buf env) { return __ossys_setjmp(env); }
int _setjmp(jmp_buf env) { return __ossys_setjmp(env); }
int __setjmp(jmp_buf env) { return __ossys_setjmp(env); }

int sigsetjmp(sigjmp_buf env, int save)
{
	env->__fl = save;
	if (save) sigprocmask(SIG_SETMASK, 0, (sigset_t *)env->__ss);
	int r = __ossys_setjmp(env);
	/* Arriving here from siglongjmp: put the signal mask back as it was. */
	if (r && env->__fl) sigprocmask(SIG_SETMASK, (sigset_t *)env->__ss, 0);
	return r;
}
int __sigsetjmp(sigjmp_buf env, int save) { return sigsetjmp(env, save); }
