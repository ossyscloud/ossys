/* The library programs/posix/dltest.c loads: built by
   scripts/build-programs.sh with `ossys-cc -dynamic -fPIC -shared ... -ldlbase`, once without threads and
   once with (-pthread). It uses the program's C library and data, and the library it needs. */
#include <stdio.h>
#include <stdlib.h>
#include <sys/wait.h>
#include <unistd.h>

extern int dltest_value;          /* the program's */
int base_triple(int x);           /* libdlbase.so's */

int lib_constructed;
int lib_counter = 10;

/* (A call the compiler cannot work out beforehand, so that the constructor really runs at load.) */
__attribute__((constructor)) static void made(void) { lib_constructed += getpid() > 0; }

int lib_add(int a, int b) { return a + b; }
void *lib_pointer(void) { return (void *)lib_add; }
int lib_program_value(void) { return dltest_value; }
int lib_call(int (*f)(int), int x) { return f(x) + 1; }
void lib_call_void(void (*f)(int), int x) { f(x); lib_counter = -1; }
int lib_base(int x) { return base_triple(x); }
int lib_bump(void) { return ++lib_counter; }

char *lib_describe(int n) {
    char *s = malloc(32);
    snprintf(s, 32, "%d is %s", n, n % 2 ? "odd" : "even");
    return s;
}

/* fork inside the library: both sides come back through its frames (Asyncify, shared with the program). */
int lib_fork(void) {
    pid_t pid = fork();
    if (pid < 0) return -1;
    if (pid == 0) _exit(lib_bump());
    int status;
    waitpid(pid, &status, 0);
    return WIFEXITED(status) ? WEXITSTATUS(status) : -2;
}

#ifdef _REENTRANT
_Thread_local int lib_tls = 7;
int lib_tls_bump(void) { return ++lib_tls; }
#endif
