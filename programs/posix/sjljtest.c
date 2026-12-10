// build: -ossys-sjlj
/* sjljtest: setjmp and longjmp on WebAssembly's exceptions (`ossys-cc -ossys-sjlj`, toolchains/musl/dl/sjlj.c):
   nested, across functions, through a function with a setjmp of its own, out of signal handlers
   (one interrupting a blocking call among them), many times over, in threads (sjljtest-threads.c),
   and posix_spawn, which such a program may still use. */
#include <errno.h>
#include <setjmp.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <string.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <unistd.h>
#ifdef THREADS
#include <pthread.h>
#endif

extern char **environ;
static int failures;
#define CHECK(what, cond) do { if (cond) printf("ok   %s\n", what); else { printf("FAIL %s (errno %d: %s)\n", what, errno, strerror(errno)); failures++; } fflush(stdout); } while (0)

static jmp_buf outer, inner, top;
static volatile sig_atomic_t entered;

static __attribute__((noinline)) void dive(int depth, jmp_buf to, int value) {
    volatile char pad[64];
    pad[0] = (char)depth;
    if (depth == 0) longjmp(to, value);
    dive(depth - 1, to, value + pad[0] * 0);
}

/* A function with a setjmp of its own, which a longjmp to someone else's must pass through. */
static __attribute__((noinline)) int middle(jmp_buf to) {
    jmp_buf mine;
    if (setjmp(mine)) return -1;
    dive(5, to, 9);
    return 0;
}

/* An error handling chain as MuPDF's fz_try has it: a stack of jmp_bufs. */
static jmp_buf chain[4];
static int depth;
static __attribute__((noinline)) void fail(int code) { longjmp(chain[--depth], code); }
static __attribute__((noinline)) int attempt(int level) {
    int code = setjmp(chain[depth++]);
    if (code) return code * 10 + level;
    if (level == 0) fail(1);
    fail(attempt(level - 1));
    return 0;
}

static __attribute__((noinline)) unsigned long here(void) { return (unsigned long)__builtin_frame_address(0); }

static void jump_top(int sig) { entered++; longjmp(top, sig); }
static void jump_info(int sig, siginfo_t *info, void *ctx) { (void)ctx; entered++; longjmp(top, info->si_signo == sig ? 100 + sig : 1); }

static int blocked(int sig) {
    sigset_t now;
    sigprocmask(SIG_BLOCK, 0, &now);
    return sigismember(&now, sig);
}

#ifdef THREADS
static void *thread_body(void *arg) {
    jmp_buf mine;
    volatile int n = 0;
    if (setjmp(mine) < 3) { n++; dive(3, mine, n); }
    *(int *)arg = n;
    return 0;
}
#endif

int main(int argc, char **argv) {
    if (argc > 1 && !strcmp(argv[1], "child")) { printf("child ran\n"); return 7; }

    volatile int n = 0;
    int r = setjmp(outer);
    if (r == 0) longjmp(outer, 5);
    CHECK("setjmp returns again with longjmp's value", r == 5);
    r = setjmp(outer);
    if (r == 0) longjmp(outer, 0);
    CHECK("longjmp with 0 gives 1", r == 1);

    r = setjmp(outer);
    if (r == 0) { n = 42; dive(20, outer, 3); }
    CHECK("longjmp across twenty frames, a volatile local kept", r == 3 && n == 42);

    if ((r = setjmp(inner)) == 0) {
        if ((r = setjmp(outer)) == 0) longjmp(inner, 4);
        r = -1;
    }
    CHECK("nested setjmps, the outer one jumped to", r == 4);

    r = setjmp(outer);
    if (r == 0) r = middle(outer);
    CHECK("through a function with a setjmp of its own", r == 9);

    depth = 0;
    CHECK("a chain of handlers, each passing the error on", attempt(3) == 10123 && depth == 0);

    unsigned long before = here();
    for (int i = 0; i < 1000; i++) if (setjmp(outer) == 0) dive(i % 7, outer, 1);
    CHECK("a thousand jumps leave the stack where it was", here() == before);

    struct sigaction sa = { .sa_handler = jump_top };
    sigaction(SIGUSR1, &sa, 0);
    entered = 0;
    if ((r = setjmp(top)) == 0) { raise(SIGUSR1); r = -1; }
    CHECK("longjmp out of a signal handler", r == SIGUSR1 && entered == 1);
    printf("     after it, SIGUSR1 is %s\n", blocked(SIGUSR1) ? "blocked" : "not blocked");
    sigset_t none;
    sigemptyset(&none);
    sigprocmask(SIG_SETMASK, &none, 0);
    if ((r = setjmp(top)) == 0) { raise(SIGUSR1); r = -1; }
    CHECK("and again", r == SIGUSR1 && entered == 2);

    for (int i = 0; i < 200; i++) {
        sigprocmask(SIG_SETMASK, &none, 0);
        if (setjmp(top) == 0) raise(SIGUSR1);
    }
    CHECK("two hundred times, the stack where it was", entered == 202 && here() == before);

    sa.sa_handler = jump_top;
    sigaction(SIGALRM, &sa, 0);
    sigprocmask(SIG_SETMASK, &none, 0);
    struct itimerval t = { .it_value = { .tv_usec = 20000 } };
    if ((r = setjmp(top)) == 0) { setitimer(ITIMER_REAL, &t, 0); for (;;) pause(); }
    CHECK("out of a handler that interrupted pause", r == SIGALRM);

    sa.sa_handler = 0;
    sa.sa_sigaction = jump_info;
    sa.sa_flags = SA_SIGINFO;
    sigaction(SIGUSR2, &sa, 0);
    sigprocmask(SIG_SETMASK, &none, 0);
    if ((r = setjmp(top)) == 0) { kill(getpid(), SIGUSR2); r = -1; }
    CHECK("out of an SA_SIGINFO handler", r == 100 + SIGUSR2);

    pid_t pid;
    char *args[] = { argv[0], "child", 0 };
    int status = 0;
    fflush(stdout);
    r = posix_spawn(&pid, argv[0], 0, 0, args, environ);
    CHECK("posix_spawn starts a child", r == 0 && waitpid(pid, &status, 0) == pid && WIFEXITED(status) && WEXITSTATUS(status) == 7);

#ifdef THREADS
    pthread_t th[3];
    int got[3] = { 0 };
    for (int i = 0; i < 3; i++) pthread_create(&th[i], 0, thread_body, &got[i]);
    for (int i = 0; i < 3; i++) pthread_join(th[i], 0);
    CHECK("in three threads at once", got[0] == 3 && got[1] == 3 && got[2] == 3);
#endif

    printf("%d failures\n", failures);
    return failures != 0;
}
