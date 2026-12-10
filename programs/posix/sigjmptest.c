/* sigjmptest: a signal handler that leaves by longjmp or siglongjmp. */
#include <errno.h>
#include <setjmp.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static int failures;
#define CHECK(what, cond) do { if (cond) printf("ok   %s\n", what); else { printf("FAIL %s (errno %d: %s)\n", what, errno, strerror(errno)); failures++; } fflush(stdout); } while (0)

static sigjmp_buf top, inner;
static jmp_buf plain;
static volatile sig_atomic_t entered, seen;

static void jump_top(int sig) { entered++; siglongjmp(top, sig); }
static void jump_plain(int sig) { entered++; longjmp(plain, sig); }
static void jump_info(int sig, siginfo_t *info, void *ctx) { (void)ctx; entered++; siglongjmp(top, info->si_signo == sig ? 100 + sig : 1); }
static void jump_inner(int sig) { (void)sig; siglongjmp(inner, 7); }
static void count(int sig) { (void)sig; seen++; }

/* A handler that saves a stack of its own and jumps to it, then returns. */
static void self_jump(int sig) {
    (void)sig;
    jmp_buf here;
    volatile int n = 0;
    if (setjmp(here) < 3) { n++; longjmp(here, n); }
    seen = n;
}

/* A handler that raises another (left unblocked) whose handler jumps back into this one. */
static void outer(int sig) {
    (void)sig;
    volatile int r = sigsetjmp(inner, 1);
    if (r == 0) { raise(SIGUSR2); seen = -1; return; }
    seen = r;
}

static int blocked(int sig) {
    sigset_t now;
    sigprocmask(SIG_SETMASK, NULL, &now);
    return sigismember(&now, sig);
}

static void on(int sig, void (*fn)(int), int flags) {
    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = fn;
    sa.sa_flags = flags;
    sigaction(sig, &sa, NULL);
}

int main(void) {
    volatile int r, round;
    int fds[2];
    char c;

    /* The classic pattern: SIGINT's handler siglongjmps back to main, again and again. */
    on(SIGINT, jump_top, 0);
    round = 0;
    r = sigsetjmp(top, 1);
    if (r == 0 || round < 5) { round++; raise(SIGINT); }
    CHECK("a handler siglongjmps back to main five times", r == SIGINT && round == 5 && entered == 5);
    CHECK("sigsetjmp(env, 1): the mask is put back, so SIGINT is not left blocked", !blocked(SIGINT));

    /* setjmp and longjmp: musl's longjmp leaves the handler's mask in place. */
    on(SIGUSR1, jump_plain, 0);
    entered = 0;
    if ((r = setjmp(plain)) == 0) raise(SIGUSR1);
    CHECK("a handler longjmps back", r == SIGUSR1 && entered == 1);
    CHECK("longjmp leaves the signal blocked, as the handler had it", blocked(SIGUSR1));
    sigset_t set;
    sigemptyset(&set);
    sigaddset(&set, SIGUSR1);
    sigprocmask(SIG_UNBLOCK, &set, NULL);

    /* A timeout: SIGALRM interrupts a read nothing will answer (SA_RESTART would make it again). */
    on(SIGALRM, jump_top, SA_RESTART);
    pipe(fds);
    struct itimerval it = { { 0, 0 }, { 0, 50000 } };
    struct timespec t0, t1;
    clock_gettime(CLOCK_MONOTONIC, &t0);
    entered = 0;
    if ((r = sigsetjmp(top, 1)) == 0) {
        setitimer(ITIMER_REAL, &it, NULL);
        read(fds[0], &c, 1);
        r = -1;
    }
    clock_gettime(CLOCK_MONOTONIC, &t1);
    double ms = (t1.tv_sec - t0.tv_sec) * 1e3 + (t1.tv_nsec - t0.tv_nsec) / 1e6;
    CHECK("an alarm's handler jumps out of a blocked read", r == SIGALRM && entered == 1 && ms < 2000);
    CHECK("and SIGALRM is not left blocked", !blocked(SIGALRM));

    /* A timeout of a computation that makes no system call (the loop checks deliver it). */
    entered = 0;
    volatile unsigned long spins = 0;
    if ((r = sigsetjmp(top, 1)) == 0) {
        setitimer(ITIMER_REAL, &it, NULL);
        for (;;) spins++;
    }
    CHECK("an alarm's handler jumps out of a loop with no system calls", r == SIGALRM && entered == 1 && spins > 0);

    /* The pipe still works, and a handler that returns still returns. */
    on(SIGUSR2, count, 0);
    seen = 0;
    raise(SIGUSR2);
    CHECK("a handler that returns still returns afterwards", seen == 1);
    write(fds[1], "x", 1);
    CHECK("the read end still reads", read(fds[0], &c, 1) == 1 && c == 'x');

    /* A three-argument handler. */
    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_sigaction = jump_info;
    sa.sa_flags = SA_SIGINFO;
    sigaction(SIGUSR1, &sa, NULL);
    if ((r = sigsetjmp(top, 1)) == 0) raise(SIGUSR1);
    CHECK("a three-argument handler siglongjmps with its siginfo", r == 100 + SIGUSR1);

    /* Nested: a handler interrupted by another, which jumps to main past both. */
    on(SIGUSR1, outer, 0);
    on(SIGUSR2, jump_top, 0);
    if ((r = sigsetjmp(top, 1)) == 0) raise(SIGUSR1);
    CHECK("a nested handler jumps out of both", r == SIGUSR2 && !blocked(SIGUSR1) && !blocked(SIGUSR2));

    /* Nested: the inner handler jumps to a sigsetjmp the outer one made; the outer returns. */
    on(SIGUSR2, jump_inner, 0);
    seen = 0;
    raise(SIGUSR1);
    CHECK("an inner handler jumps into the handler it interrupted", seen == 7 && !blocked(SIGUSR1) && !blocked(SIGUSR2));

    /* setjmp and longjmp within a handler. */
    on(SIGUSR1, self_jump, 0);
    seen = 0;
    raise(SIGUSR1);
    CHECK("setjmp and longjmp within a handler", seen == 3);

    /* On the alternate stack. */
    stack_t ss = { .ss_sp = malloc(65536), .ss_size = 65536, .ss_flags = 0 };
    sigaltstack(&ss, NULL);
    on(SIGUSR1, jump_top, SA_ONSTACK);
    for (round = 0; round < 2; round++) {
        if ((r = sigsetjmp(top, 1)) == 0) raise(SIGUSR1);
    }
    stack_t now;
    sigaltstack(NULL, &now);
    CHECK("a handler on the alternate stack jumps out, twice", r == SIGUSR1 && !(now.ss_flags & SS_ONSTACK));

    /* A child forked after all this still jumps. */
    on(SIGUSR1, jump_top, 0);
    pid_t pid = fork();
    if (pid == 0) {
        if ((r = sigsetjmp(top, 1)) == 0) raise(SIGUSR1);
        _exit(r == SIGUSR1 ? 0 : 1);
    }
    int status;
    waitpid(pid, &status, 0);
    CHECK("a forked child's handler jumps too", WIFEXITED(status) && WEXITSTATUS(status) == 0);

    printf(failures ? "sigjmptest: %d failed\n" : "sigjmptest: all passed\n", failures);
    return failures != 0;
}
