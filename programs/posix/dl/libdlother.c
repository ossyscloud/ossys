/* A library dltest-threads loads from a thread other than the first while another computes
   (programs/posix/dltest.c). Built by scripts/build-programs.sh. */
int other_get(void) { return 77; }

#ifdef _REENTRANT
_Thread_local int other_tls = 50;
int other_tls_bump(void) { return ++other_tls; }
#endif
