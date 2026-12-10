/* ossys: program entry. The personality supplies the arguments and environment, laid out
   the way a Linux kernel leaves them on the stack: argc, argv..., NULL, envp..., NULL, auxv. */
#include <stddef.h>

__attribute__((import_module("ossys"), import_name("startup_size")))
size_t __ossys_startup_size(void);
__attribute__((import_module("ossys"), import_name("startup")))
void __ossys_startup(void *buf);

int __main_void(void);
_Noreturn int __libc_start_main(int (*)(int, char **, char **), int, char **, void (*)(void), void (*)(void), void (*)(void));

int __ossys_argc;
char **__ossys_argv;

/* The program's static constructors (C++'s, and C's __attribute__((constructor))), which wasm-ld
   gathers here. Called once, here, after the C library has been set up and just before main.
   Because it is called, wasm-ld does not put a call to it at the start of every exported function
   (as it does for a program that never calls it): the constructors would then run before the C
   library was ready (no malloc, no environment) and again for every signal handler, every new
   thread and every forked child. A forked child resumes inside main by Asyncify's rewind, which
   passes over calls already made, so it does not run them again. */
void __wasm_call_ctors(void);

static int start_main(int argc, char **argv, char **envp)
{
	(void)envp;
	__ossys_argc = argc;
	__ossys_argv = argv;
	__wasm_call_ctors();
	return __main_void();
}

/* Signal handlers are called by the personality, through these, so that the call is an
   ordinary C call whatever has been done to the program's function table. */
__attribute__((export_name("__ossys_call_handler")))
void __ossys_call_handler(void (*handler)(int), int sig) { handler(sig); }

__attribute__((export_name("__ossys_call_handler3")))
void __ossys_call_handler3(void (*handler)(int, void *, void *), int sig, void *info, void *context) { handler(sig, info, context); }

__attribute__((export_name("_start")))
void _start(void)
{
	long block[(__ossys_startup_size() + sizeof(long) - 1) / sizeof(long)];
	__ossys_startup(block);
	__libc_start_main(start_main, (int)block[0], (char **)(block + 1), 0, 0, 0);
}
