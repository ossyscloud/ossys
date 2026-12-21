/* A library dltest-threads loads while other threads run (programs/posix/dltest.c): it needs
   libdlnext.so, which no thread has yet. Built by scripts/build-programs.sh. */
int next_twice(int x);           /* libdlnext.so's */

int late_constructed;
__attribute__((constructor)) static void made(void) { late_constructed++; }

int late_add(int a, int b) { return a + b + next_twice(0); }

#ifdef _REENTRANT
_Thread_local int late_tls = 7;
int late_tls_bump(void) { return ++late_tls; }
#endif
