/* ossys: signal handlers are run by the program itself, after the system call that found them
   due has returned. The personality answers that call __OSSYS_SIGNALLED and keeps
   its result; this asks for the handler (the signal mask and stack set for it, siginfo filled in),
   calls it, and hands the frame back, which puts the mask and stack back and finishes the call:
   its result, or the call made again (SA_RESTART), or the next handler. Since only the program's
   own frames lie under the handler, it may fork (Asyncify saves them all) or longjmp anywhere.
   The frame is in the program's memory, so a child forked in the handler, and a longjmp out of
   it, find it as it was. A handler left by longjmp never hands it back: the mask it ran with
   stays, as on Linux. Programs linked before this ran their handlers inside the personality. */
#include <stdint.h>

struct ossys_sigframe {
	void *handler;
	int sig;
	int kind; /* 1: handler(sig); 3: handler(sig, info, context) */
	uint32_t restore[2]; /* the mask to put back */
	int32_t call[8]; /* the call: number, six arguments, its result */
	int32_t ran; /* what the handlers so far asked of an interrupted call */
	uint32_t sp; /* the stack pointer before an alternate stack, else 0 */
	int32_t pad[3];
	char info[128];
	char context[256];
};

__attribute__((import_module("ossys"), import_name("signal_take")))
int __ossys_signal_take(struct ossys_sigframe *frame);
__attribute__((import_module("ossys"), import_name("signal_return")))
long __ossys_signal_return(struct ossys_sigframe *frame);

/* (Exported: the personality knows by it that the program runs its handlers itself.) */
__attribute__((noinline, cold, export_name("__ossys_signalled")))
long __ossys_signalled(long r)
{
	struct ossys_sigframe f;
	/* (Nothing taken: the call's own result happened to be __OSSYS_SIGNALLED.) */
	while (__ossys_signal_take(&f)) {
		if (f.kind == 3) ((void (*)(int, void *, void *))f.handler)(f.sig, f.info, f.context);
		else ((void (*)(int))f.handler)(f.sig);
		r = __ossys_signal_return(&f);
		if (r != -4096L) break;
	}
	return r;
}
