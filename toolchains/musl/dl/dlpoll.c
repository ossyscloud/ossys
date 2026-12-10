/*
 * Linked into every library `ossys-cc -dynamic -shared` builds: it gives
 * the library the import poll-loops calls from inside its loops (ossys.syscall), so that a library
 * that computes still lets its process hear signals, as a program does.
 */
__attribute__((import_module("ossys"), import_name("syscall")))
long __ossys_dl_syscall(long n, long a, long b, long c, long d, long e, long f);

long __ossys_dl_yield(void)
{
	return __ossys_dl_syscall(1104, 0, 0, 0, 0, 0, 0); /* (OSSys's own loop check: handlers run inside it) */
}
