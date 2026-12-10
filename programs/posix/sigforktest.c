/* sigforktest: fork inside a signal handler. The child returns from the handler
   into the call the signal interrupted, as on Linux. */
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <unistd.h>

static int failures;
#define CHECK(what, cond) do { if (cond) printf("ok   %s\n", what); else { printf("FAIL %s (errno %d: %s)\n", what, errno, strerror(errno)); failures++; } fflush(stdout); } while (0)

static volatile pid_t child;
static volatile sig_atomic_t in_child, signo, on_alt, nested, usr2_blocked;

static void forker(int sig) { signo = sig; pid_t p = fork(); if (p == 0) in_child = 1; else child = p; }
static void forker_info(int sig, siginfo_t *info, void *ctx) { (void)ctx; signo = info->si_signo == sig ? sig : -1; pid_t p = fork(); if (p == 0) in_child = 1; else child = p; }
static void forker_alt(int sig) {
    stack_t now;
    sigaltstack(NULL, &now);
    on_alt = (now.ss_flags & SS_ONSTACK) != 0;
    forker(sig);
}
static void usr2(int sig) { (void)sig; nested++; }
static void forker_masked(int sig) {
    sigset_t now;
    sigprocmask(SIG_BLOCK, NULL, &now);
    usr2_blocked = sigismember(&now, SIGUSR2) && sigismember(&now, sig);
    forker(sig);
}

static void on(int sig, void (*fn)(int), int flags) {
    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = fn;
    sa.sa_flags = flags;
    sigemptyset(&sa.sa_mask);
    sigaction(sig, &sa, NULL);
}

/* The parent's side of each case: the child's exit status, which says what it found. */
static int reap(void) {
    int status = -1;
    if (waitpid(child, &status, 0) != child) return -1;
    child = 0;
    return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
}

static int blocked(int sig) { sigset_t now; sigprocmask(SIG_BLOCK, NULL, &now); return sigismember(&now, sig); }

static void tick(int ms) {
    struct itimerval it = { { 0, 0 }, { ms / 1000, (ms % 1000) * 1000 } };
    setitimer(ITIMER_REAL, &it, NULL);
}

int main(void) {
    /* 1. raise(): the child comes back out of raise with the mask put back. */
    in_child = 0;
    on(SIGUSR1, forker, 0);
    int r = raise(SIGUSR1);
    if (in_child) _exit(r == 0 && !blocked(SIGUSR1) && signo == SIGUSR1 ? 10 : 1);
    CHECK("fork in a handler run after raise: the parent goes on", r == 0 && child > 0 && !blocked(SIGUSR1));
    CHECK("... and the child returned from the handler into raise", reap() == 10);

    /* 2. pause(): interrupted in both, EINTR in both. */
    on(SIGALRM, forker, 0);
    tick(20);
    errno = 0;
    r = pause();
    int e = errno;
    if (in_child) _exit(r == -1 && e == EINTR ? 11 : 1);
    CHECK("fork in the handler of a signal that interrupted pause: EINTR in the parent", r == -1 && e == EINTR);
    CHECK("... and in the child", reap() == 11);

    /* 3. SA_RESTART: a read interrupted, made again in both. */
    int fds[2];
    pipe(fds);
    pid_t writer = fork();
    if (writer == 0) { usleep(300000); write(fds[1], "ab", 2); _exit(0); }
    on(SIGALRM, forker, SA_RESTART);
    tick(50);
    char c = 0;
    r = (int)read(fds[0], &c, 1);
    if (in_child) _exit(r == 1 && (c == 'a' || c == 'b') ? 12 : 1);
    CHECK("SA_RESTART: the read is made again in the parent after the handler forked", r == 1 && (c == 'a' || c == 'b'));
    CHECK("... and in the child", reap() == 12);
    waitpid(writer, NULL, 0);
    close(fds[0]);
    close(fds[1]);

    /* 4. SA_SIGINFO. */
    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_sigaction = forker_info;
    sa.sa_flags = SA_SIGINFO;
    sigaction(SIGUSR2, &sa, NULL);
    signo = 0;
    raise(SIGUSR2);
    if (in_child) _exit(signo == SIGUSR2 ? 13 : 1);
    CHECK("a three-argument handler forks, with its siginfo", signo == SIGUSR2);
    CHECK("... and so does its child", reap() == 13);

    /* 5. On the alternate stack. */
    static char altmem[65536];
    stack_t ss = { .ss_sp = altmem, .ss_size = sizeof altmem, .ss_flags = 0 };
    sigaltstack(&ss, NULL);
    on(SIGUSR1, forker_alt, SA_ONSTACK);
    on_alt = 0;
    raise(SIGUSR1);
    stack_t now;
    sigaltstack(NULL, &now);
    if (in_child) _exit(on_alt && !(now.ss_flags & SS_ONSTACK) ? 14 : 1);
    CHECK("SA_ONSTACK: the handler forks on the alternate stack, and the parent leaves it", on_alt && !(now.ss_flags & SS_ONSTACK));
    CHECK("... and the child leaves it too", reap() == 14);

    /* 6. sa_mask: the handler's mask, and the mask afterwards, in both; a handler inside a handler. */
    on(SIGUSR2, usr2, 0);
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = forker_masked;
    sigemptyset(&sa.sa_mask);
    sigaddset(&sa.sa_mask, SIGUSR2);
    sigaction(SIGUSR1, &sa, NULL);
    usr2_blocked = 0;
    raise(SIGUSR1);
    int unblocked = !blocked(SIGUSR2) && !blocked(SIGUSR1);
    nested = 0;
    raise(SIGUSR2);
    if (in_child) _exit(usr2_blocked && unblocked && nested == 1 ? 15 : 1);
    CHECK("sa_mask holds in the handler and is put back after it", usr2_blocked && unblocked && nested == 1);
    CHECK("... in the child too", reap() == 15);

    /* 7. sigsuspend: the mask after it is the one before it, in both. */
    sigset_t all, none;
    sigemptyset(&all);
    sigaddset(&all, SIGALRM);
    sigprocmask(SIG_BLOCK, &all, NULL);
    on(SIGALRM, forker, 0);
    tick(20);
    sigemptyset(&none);
    r = sigsuspend(&none);
    e = errno;
    int still = blocked(SIGALRM);
    if (in_child) _exit(r == -1 && e == EINTR && still ? 16 : 1);
    CHECK("sigsuspend: EINTR, and SIGALRM blocked again after the handler forked", r == -1 && e == EINTR && still);
    CHECK("... in the child too", reap() == 16);
    sigprocmask(SIG_UNBLOCK, &all, NULL);

    if (failures) { printf("sigforktest: %d failed\n", failures); return 1; }
    printf("sigforktest: all passed\n");
    return 0;
}
