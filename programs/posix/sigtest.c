/* sigtest: exercises signals in the POSIX personality. */
#include <errno.h>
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

static volatile sig_atomic_t got[32];
static void note(int sig) { got[sig]++; }
static void note3(int sig, siginfo_t *info, void *ctx) { (void)ctx; if (info && info->si_signo == sig) got[sig] += 10; }

int main(void) {
    struct sigaction sa, old;
    sigset_t set, pending;
    int status, fds[2];
    char c;

    memset(&sa, 0, sizeof sa);
    sa.sa_handler = note;
    CHECK("sigaction installs a handler", sigaction(SIGUSR1, &sa, NULL) == 0);
    CHECK("sigaction reports the old one", sigaction(SIGUSR1, NULL, &old) == 0 && old.sa_handler == note);
    CHECK("raise runs the handler before returning", raise(SIGUSR1) == 0 && got[SIGUSR1] == 1);
    CHECK("kill(getpid()) does too", kill(getpid(), SIGUSR1) == 0 && got[SIGUSR1] == 2);

    sa.sa_flags = SA_SIGINFO;
    sa.sa_sigaction = note3;
    sigaction(SIGUSR2, &sa, NULL);
    raise(SIGUSR2);
    CHECK("a three-argument handler gets the signal number in siginfo", got[SIGUSR2] == 10);

    sigemptyset(&set);
    sigaddset(&set, SIGUSR1);
    sigprocmask(SIG_BLOCK, &set, NULL);
    raise(SIGUSR1);
    sigpending(&pending);
    CHECK("a blocked signal waits", got[SIGUSR1] == 2 && sigismember(&pending, SIGUSR1));
    sigprocmask(SIG_UNBLOCK, &set, NULL);
    CHECK("and is delivered when unblocked", got[SIGUSR1] == 3);

    signal(SIGUSR1, SIG_IGN);
    raise(SIGUSR1);
    CHECK("an ignored signal does nothing", got[SIGUSR1] == 3);
    CHECK("signal 0 only checks the process exists", kill(getpid(), 0) == 0 && kill(99999, 0) == -1 && errno == ESRCH);

    /* A child killed by a signal it does not handle. */
    pid_t pid = fork();
    if (pid == 0) { for (;;) pause(); }
    CHECK("kill a child", kill(pid, SIGTERM) == 0);
    CHECK("it is reported as killed by that signal", waitpid(pid, &status, 0) == pid && WIFSIGNALED(status) && WTERMSIG(status) == SIGTERM);

    /* A child in a tight loop making no system calls can still be killed. */
    pid = fork();
    if (pid == 0) { volatile unsigned long n = 0; for (;;) n++; }
    struct timespec ts = { 0, 50 * 1000 * 1000 };
    nanosleep(&ts, NULL);
    kill(pid, SIGKILL);
    CHECK("SIGKILL stops a busy loop", waitpid(pid, &status, 0) == pid && WIFSIGNALED(status) && WTERMSIG(status) == SIGKILL);

    /* SIGCHLD arrives when a child exits, and interrupts a blocking read. */
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = note;
    sigaction(SIGCHLD, &sa, NULL);
    pipe(fds);
    pid = fork();
    if (pid == 0) { ts.tv_nsec = 30 * 1000 * 1000; nanosleep(&ts, NULL); _exit(5); }
    errno = 0;
    ssize_t n = read(fds[0], &c, 1);          /* nothing is ever written; the child holds the write end too */
    CHECK("a blocking read is interrupted by SIGCHLD", n == -1 && errno == EINTR && got[SIGCHLD] == 1);
    CHECK("the child is there to be reaped", waitpid(pid, &status, 0) == pid && WEXITSTATUS(status) == 5);
    close(fds[0]); close(fds[1]);
    signal(SIGCHLD, SIG_DFL);

    /* SA_RESTART: the read is made again after the handler, and then succeeds. */
    sa.sa_flags = SA_RESTART;
    sigaction(SIGUSR2, &sa, NULL);
    got[SIGUSR2] = 0;
    pipe(fds);
    pid_t parent = getpid();
    pid = fork();
    if (pid == 0) {
        ts.tv_nsec = 30 * 1000 * 1000;
        nanosleep(&ts, NULL);
        kill(parent, SIGUSR2);
        nanosleep(&ts, NULL);
        write(fds[1], "x", 1);
        _exit(0);
    }
    n = read(fds[0], &c, 1);
    CHECK("with SA_RESTART the read carries on after the handler", n == 1 && c == 'x' && got[SIGUSR2] == 1);
    waitpid(pid, &status, 0);

    /* nanosleep is cut short by a handled signal. */
    sa.sa_flags = 0;
    sigaction(SIGUSR2, &sa, NULL);
    pid = fork();
    if (pid == 0) { ts.tv_nsec = 30 * 1000 * 1000; nanosleep(&ts, NULL); kill(parent, SIGUSR2); _exit(0); }
    struct timespec lng = { 5, 0 };
    CHECK("nanosleep returns EINTR", nanosleep(&lng, NULL) == -1 && errno == EINTR);
    waitpid(pid, &status, 0);

    /* Stop and continue. */
    pipe(fds);
    pid = fork();
    if (pid == 0) { close(fds[1]); read(fds[0], &c, 1); _exit(9); }
    close(fds[0]);
    nanosleep(&ts, NULL);
    kill(pid, SIGSTOP);
    CHECK("a stopped child is reported with WUNTRACED", waitpid(pid, &status, WUNTRACED) == pid && WIFSTOPPED(status) && WSTOPSIG(status) == SIGSTOP);
    CHECK("and is not reported twice", waitpid(pid, &status, WUNTRACED | WNOHANG) == 0);
    kill(pid, SIGCONT);
    write(fds[1], "x", 1);
    CHECK("continued, it finishes its read and exits", waitpid(pid, &status, 0) == pid && WIFEXITED(status) && WEXITSTATUS(status) == 9);

    /* Process groups. */
    pid = fork();
    if (pid == 0) { setpgid(0, 0); for (;;) pause(); }
    setpgid(pid, pid);
    CHECK("setpgid and getpgid", getpgid(pid) == pid && getpgid(0) != pid);
    CHECK("kill a process group", kill(-pid, SIGTERM) == 0 && waitpid(pid, &status, 0) == pid && WTERMSIG(status) == SIGTERM);

    /* The interval timer. */
    struct itimerval it = { { 0, 0 }, { 0, 50 * 1000 } }, was, off = { { 0, 0 }, { 0, 0 } };
    struct timespec before, after;
    sa.sa_handler = note;
    sa.sa_flags = 0;
    sigaction(SIGALRM, &sa, NULL);
    clock_gettime(CLOCK_MONOTONIC, &before);
    CHECK("setitimer", setitimer(ITIMER_REAL, &it, NULL) == 0);
    CHECK("getitimer reports the time left", getitimer(ITIMER_REAL, &was) == 0 && was.it_value.tv_sec == 0 && was.it_value.tv_usec > 0 && was.it_value.tv_usec <= 50 * 1000);
    CHECK("the timer cuts a sleep short", nanosleep(&lng, NULL) == -1 && errno == EINTR && got[SIGALRM] == 1);
    clock_gettime(CLOCK_MONOTONIC, &after);
    long took = (after.tv_sec - before.tv_sec) * 1000 + (after.tv_nsec - before.tv_nsec) / 1000000;
    CHECK("after the time asked for", took >= 45 && took < 2000);
    CHECK("and goes off once", getitimer(ITIMER_REAL, &was) == 0 && was.it_value.tv_sec == 0 && was.it_value.tv_usec == 0);
    setitimer(ITIMER_REAL, &it, NULL);
    while (got[SIGALRM] < 2) getpid();
    CHECK("the timer reaches a program that is busy making system calls", got[SIGALRM] == 2);
    pipe(fds);
    setitimer(ITIMER_REAL, &it, NULL);
    CHECK("the timer cuts a read short", read(fds[0], &c, 1) == -1 && errno == EINTR && got[SIGALRM] == 3);
    it.it_interval = it.it_value;
    setitimer(ITIMER_REAL, &it, NULL);
    while (got[SIGALRM] < 6) pause();
    CHECK("a repeating timer repeats", setitimer(ITIMER_REAL, &off, &was) == 0 && was.it_interval.tv_usec == 50 * 1000 && was.it_value.tv_usec > 0);
    ts.tv_nsec = 120 * 1000 * 1000;
    CHECK("a timer that is turned off stays quiet", nanosleep(&ts, NULL) == 0 && got[SIGALRM] == 6);
    CHECK("alarm", alarm(1) == 0 && alarm(0) == 1);
    /* signal() installs with SA_RESTART; even so pause and select are cut short, as on Linux. */
    got[SIGALRM] = 0;
    signal(SIGALRM, note);
    alarm(1);
    CHECK("pause returns EINTR after a signal() handler ran", pause() == -1 && errno == EINTR && got[SIGALRM] == 1);
    {
        struct timeval tv = { 3, 0 };
        alarm(1);
        CHECK("select returns EINTR after a signal() handler ran", select(0, NULL, NULL, NULL, &tv) == -1 && errno == EINTR && got[SIGALRM] == 2);
    }
    close(fds[0]);
    close(fds[1]);

    printf("%s\n", failures ? "sigtest: FAILED" : "sigtest: all passed");
    return failures ? 1 : 0;
}
