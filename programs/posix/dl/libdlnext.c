/* A library programs/posix/dl/libdllate.c needs, so loaded first by the dlopen of libdllate
   while other threads run (dltest-threads): built by scripts/build-programs.sh. */
int next_value = 5;

int next_twice(int x) { return 2 * x + next_value; }

#ifdef _REENTRANT
_Thread_local int next_tls = 30;
int next_tls_bump(void) { return ++next_tls; }
#endif
