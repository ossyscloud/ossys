#include "probe.h"
#include <sys/resource.h>
#include <sys/utsname.h>
#include <sys/random.h>
#include <sys/prctl.h>
#include <sys/ioctl.h>
#include <poll.h>
#include <limits.h>
#include <sched.h>
#include <sys/time.h>
#include <spawn.h>
#include <sys/select.h>

static volatile int got, got_code, got_pid, got_uid, handler_depth, max_depth;
static void h1(int s) { got++; }
static void hinfo(int s, siginfo_t *si, void *c) { got++; got_code = si->si_code; got_pid = si->si_pid; got_uid = si->si_uid; }
static volatile int raised_once;
static void hnest(int s) { handler_depth++; if (handler_depth > max_depth) max_depth = handler_depth; if (!raised_once) { raised_once = 1; raise(SIGUSR1); } handler_depth--; }

static int nb_read_pipe2(void) { int pp[2]; char b[8]; pipe2(pp, O_NONBLOCK); int r = read(pp[0], b, 8); return !(r < 0 && errno == EAGAIN); }
static int nb_read_setfl(void) { int pp[2]; char b[8]; pipe(pp); fcntl(pp[0], F_SETFL, O_NONBLOCK); int r = read(pp[0], b, 8); return !(r < 0 && errno == EAGAIN); }
static int nb_write_full(void) { int pp[2]; static char big[8192]; pipe2(pp, O_NONBLOCK); int r = 0, total = 0; for (int i = 0; i < 100 && (r = write(pp[1], big, sizeof big)) > 0; i++) total += r;
  printf("[pipe capacity before EAGAIN: %d]\n", total); return !(r < 0 && errno == EAGAIN); }
static int nb_tty_read(void) { int fd = open("/dev/tty", O_RDONLY | O_NONBLOCK); if (fd < 0) fd = 0; fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK); char b[8]; int r = read(fd, b, 8); return !(r < 0 && errno == EAGAIN); }

static int alarm_pause(void) { signal(SIGALRM, h1); got = 0; alarm(1); int r = pause(); return !(r < 0 && errno == EINTR && got == 1); }
static int alarm_pause_noresart(void) { struct sigaction sa; memset(&sa, 0, sizeof sa); sa.sa_handler = h1; sigaction(SIGALRM, &sa, 0); got = 0; alarm(1); int r = pause(); return !(r < 0 && errno == EINTR && got == 1); }
static int alarm_select(void) { signal(SIGALRM, h1); got = 0; alarm(1); struct timeval tv = {3, 0}; int r = select(0, 0, 0, 0, &tv); return !(r < 0 && errno == EINTR && got == 1); }

static void child_exit3(void) { _exit(3); }
static void child_abort(void) { abort(); }
static void child_segv(void) { volatile int *p = 0; *p = 1; }
static void child_sleep(void) { sleep(30); }

static int sig_status(int sig) {
  pid_t p = fork();
  if (p == 0) { setpgid(0, 0); signal(sig, SIG_DFL); sigset_t s; sigemptyset(&s); sigaddset(&s, sig); sigprocmask(SIG_UNBLOCK, &s, 0); raise(sig); usleep(50000); _exit(77); }
  int st = -1; 
  /* stop signals stop; wait with WUNTRACED then kill */
  pid_t w = waitpid(p, &st, WUNTRACED);
  if (w > 0 && WIFSTOPPED(st)) { kill(p, SIGKILL); int x; waitpid(p, &x, 0); return 1000 + WSTOPSIG(st); }
  return st;
}

int main(int argc, char **argv) {
  int r, st; pid_t p; char buf[256];
  if (argc > 1 && !strcmp(argv[1], "child-fd")) { /* is descriptor 9 closed (close-on-exec) and 8 open? */
    int a = fcntl(9, F_GETFD) < 0 && errno == EBADF, b = fcntl(8, F_GETFD) >= 0; printf("child-fd %d %d env=%s\n", a, b, getenv("SWEEP_ENV") ? getenv("SWEEP_ENV") : "(none)"); return 0; }
  if (argc > 1 && !strcmp(argv[1], "child-args")) { printf("child-args %d len=%d\n", argc, (int)strlen(argv[argc-1])); return 0; }
  if (argc > 1 && !strcmp(argv[1], "child-sigs")) { /* ignored signals survive exec; handled ones reset */
    struct sigaction sa; sigaction(SIGUSR1, 0, &sa); int ign = sa.sa_handler == SIG_IGN; sigaction(SIGUSR2, 0, &sa); int dfl = sa.sa_handler == SIG_DFL;
    sigset_t m; sigprocmask(SIG_BLOCK, 0, &m); printf("child-sigs ign=%d dfl=%d blocked=%d\n", ign, dfl, sigismember(&m, SIGINT)); return 0; }

  if (argc > 1 && !strcmp(argv[1], "child-timers")) { /* what exec kept: alarm, the interval timers, nice, the real-time mask and its pending signal; no alternate stack */
    unsigned left = alarm(0); struct itimerval v; getitimer(ITIMER_VIRTUAL, &v); struct itimerval z = {{0, 0}, {0, 0}}; setitimer(ITIMER_VIRTUAL, &z, 0);
    sigset_t m, pend; sigprocmask(SIG_BLOCK, 0, &m); sigpending(&pend); stack_t ss; sigaltstack(0, &ss); errno = 0; int nice = getpriority(PRIO_PROCESS, 0);
    printf("alarm=%d virtual=%d nice=%d rtblocked=%d rtpending=%d altstack=%d\n", left >= 25 && left <= 30, v.it_value.tv_sec >= 35 && v.it_value.tv_sec <= 40, nice,
      sigismember(&m, SIGRTMIN + 2), sigismember(&pend, SIGRTMIN + 2), !(ss.ss_flags & SS_DISABLE)); return 0; }

  AREA("wait");
  p = fork(); if (p == 0) _exit(3);
  r = waitpid(p, &st, 0);
  PROBE("exit-status", r == p && WIFEXITED(st) && WEXITSTATUS(st) == 3, "r %d st %x", r, st);
  st = in_child(child_abort); PROBE("abort-is-SIGABRT", WIFSIGNALED(st) && WTERMSIG(st) == SIGABRT, "st %x", st);
  st = in_child(child_segv); PROBE("null-write-is-fatal", st != 0 && !(WIFEXITED(st) && WEXITSTATUS(st) == 0), "st %x (a wild write should end the program)", st);
  p = fork(); if (p == 0) { sleep(3); _exit(0); }
  r = waitpid(p, &st, WNOHANG); PROBE("WNOHANG-running-returns-0", r == 0, "r %d", r);
  kill(p, SIGSTOP); r = waitpid(p, &st, WUNTRACED); PROBE("WUNTRACED-stopped", r == p && WIFSTOPPED(st) && WSTOPSIG(st) == SIGSTOP, "r %d st %x", r, st);
  kill(p, SIGCONT); r = waitpid(p, &st, WCONTINUED); PROBE("WCONTINUED", r == p && WIFCONTINUED(st), "r %d st %x errno %d", r, st, errno);
  kill(p, SIGKILL); waitpid(p, &st, 0);
  p = fork(); if (p == 0) { sleep(30); _exit(0); } kill(p, SIGTERM); r = waitpid(p, &st, 0); PROBE("signaled-status", r == p && WIFSIGNALED(st) && WTERMSIG(st) == SIGTERM, "r %d st %x", r, st);
  r = wait(&st); PROBE("wait-no-children-ECHILD", r < 0 && errno == ECHILD, "r %d errno %d", r, errno);
  p = fork(); if (p == 0) _exit(0); usleep(100000);
  siginfo_t si; memset(&si, 0, sizeof si); r = waitid(P_PID, p, &si, WEXITED | WNOWAIT);
  PROBE("waitid-WNOWAIT", r == 0 && si.si_pid == p && si.si_code == CLD_EXITED, "r %d errno %d pid %d code %d", r, errno, si.si_pid, si.si_code);
  r = waitid(P_PID, p, &si, WEXITED); PROBE("waitid-then-reaps", r == 0, "r %d errno %d", r, errno);
  r = waitpid(p, &st, 0); PROBE("reaped-once", r < 0 && errno == ECHILD, "r %d errno %d", r, errno);
  /* many zombies reaped */
  { int n = 0; for (int i = 0; i < 20; i++) { p = fork(); if (p == 0) _exit(i); n++; } int ok = 0; while (wait(&st) > 0) ok++; PROBE("fork-20-wait-20", ok == 20, "reaped %d of %d", ok, n); }
  /* orphan: grandchild's parent exits first */
  { int pp[2]; pipe(pp); p = fork(); if (p == 0) { pid_t g = fork(); if (g == 0) { usleep(200000); char b[16]; snprintf(b, 16, "%d", getppid()); write(pp[1], b, strlen(b) + 1); _exit(0); } _exit(0); }
    waitpid(p, &st, 0); char b[16] = ""; r = read(pp[0], b, 16); NOTE("orphan-ppid", "grandchild's getppid after its parent exited: %s (Linux: 1 or a subreaper)", b); PROBE("orphan-completes", r > 0, "read %d", r); close(pp[0]); close(pp[1]); }

  AREA("exec");
  { int pp[2]; pipe(pp); fcntl(9, F_GETFD); dup2(pp[1], 8); int o = open("/dev/null", O_RDONLY); dup2(o, 9); fcntl(9, F_SETFD, FD_CLOEXEC);
    p = fork(); if (p == 0) { dup2(pp[1], 1); close(pp[0]); setenv("SWEEP_ENV", "yes", 1); execl("/proc/self/exe", "x", "child-fd", (char*)0); _exit(9); }
    close(pp[1]); waitpid(p, &st, 0); r = read(pp[0], buf, 255); buf[r > 0 ? r : 0] = 0;
    PROBE("cloexec-closed-and-env", !strcmp(buf, "child-fd 1 1 env=yes\n"), "child said '%s'", buf); close(pp[0]); }
  { signal(SIGUSR1, SIG_IGN); signal(SIGUSR2, h1); sigset_t m; sigemptyset(&m); sigaddset(&m, SIGINT); sigprocmask(SIG_BLOCK, &m, 0);
    int pp[2]; pipe(pp); p = fork(); if (p == 0) { dup2(pp[1], 1); execl("/proc/self/exe", "x", "child-sigs", (char*)0); _exit(9); }
    close(pp[1]); waitpid(p, &st, 0); r = read(pp[0], buf, 255); buf[r > 0 ? r : 0] = 0;
    PROBE("signal-dispositions-across-exec", !strcmp(buf, "child-sigs ign=1 dfl=1 blocked=1\n"), "child said '%s'", buf); close(pp[0]);
    signal(SIGUSR1, SIG_DFL); signal(SIGUSR2, SIG_DFL); sigprocmask(SIG_UNBLOCK, &m, 0); }
  { int pp[2]; pipe(pp); p = fork(); if (p == 0) { dup2(pp[1], 1); 
      char *a[3000]; a[0] = "x"; a[1] = "child-args"; for (int i = 2; i < 2999; i++) a[i] = "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"; a[2999] = 0; execv("/proc/self/exe", a); printf("exec failed %d\n", errno); _exit(9); }
    close(pp[1]); waitpid(p, &st, 0); r = read(pp[0], buf, 255); buf[r > 0 ? r : 0] = 0;
    PROBE("exec-3000-args", !strncmp(buf, "child-args 2999", 15), "child said '%s'", buf); close(pp[0]); }
  { errno = 0; r = execl("/nonexistent", "x", (char*)0); PROBE("exec-ENOENT", r < 0 && errno == ENOENT, "errno %d", errno);
    int fd = open("/tmp/notexec", O_CREAT|O_WRONLY, 0755); write(fd, "garbage garbage", 15); close(fd); r = execl("/tmp/notexec", "x", (char*)0);
    PROBE("exec-garbage-ENOEXEC", r < 0 && errno == ENOEXEC, "errno %d", errno);
    fd = open("/tmp/script", O_CREAT|O_WRONLY|O_TRUNC, 0755); write(fd, "#!/bin/sh\nexit 7\n", 17); close(fd);
    p = fork(); if (p == 0) { execl("/tmp/script", "script", (char*)0); _exit(99); } waitpid(p, &st, 0);
    PROBE("exec-shebang", WIFEXITED(st) && WEXITSTATUS(st) == 7, "st %x", st);
    p = fork(); if (p == 0) { execlp("sh", "sh", "-c", "exit 5", (char*)0); _exit(99); } waitpid(p, &st, 0);
    PROBE("execlp-PATH-search", WIFEXITED(st) && WEXITSTATUS(st) == 5, "st %x", st); }
  { int pp[2]; pipe(pp); p = fork();
    if (p == 0) {
      dup2(pp[1], 1); alarm(30); struct itimerval it = {{0, 0}, {40, 0}}; setitimer(ITIMER_VIRTUAL, &it, 0); setpriority(PRIO_PROCESS, 0, 5);
      sigset_t m; sigemptyset(&m); sigaddset(&m, SIGRTMIN + 2); sigprocmask(SIG_BLOCK, &m, 0); raise(SIGRTMIN + 2);
      static char stk[65536]; stack_t ss = {.ss_sp = stk, .ss_size = sizeof stk}; sigaltstack(&ss, 0);
      execl("/proc/self/exe", "x", "child-timers", (char*)0); _exit(9); }
    close(pp[1]); waitpid(p, &st, 0); r = read(pp[0], buf, 255); buf[r > 0 ? r : 0] = 0; close(pp[0]);
    PROBE("alarm-survives-exec", strstr(buf, "alarm=1") != 0, "child said '%s' st %x", buf, st);
    PROBE("setitimer-survives-exec", strstr(buf, "virtual=1") != 0, "child said '%s'", buf);
    PROBE("nice-survives-exec", strstr(buf, "nice=5") != 0, "child said '%s'", buf);
    PROBE("realtime-mask-and-pending-survive-exec", strstr(buf, "rtblocked=1 rtpending=1") != 0, "child said '%s' st %x", buf, st);
    PROBE("sigaltstack-cleared-by-exec", strstr(buf, "altstack=0") != 0, "child said '%s'", buf); }
  { static char stk[65536]; stack_t ss = {.ss_sp = stk, .ss_size = sizeof stk}, now; sigaltstack(&ss, 0);
    p = fork(); if (p == 0) { errno = 0; int nice = getpriority(PRIO_PROCESS, 0); sigaltstack(0, &now); _exit(nice == 0 && now.ss_sp == stk && !(now.ss_flags & SS_DISABLE) ? 0 : 1); }
    waitpid(p, &st, 0); PROBE("sigaltstack-survives-fork", WIFEXITED(st) && WEXITSTATUS(st) == 0, "st %x", st);
    ss.ss_flags = SS_DISABLE; sigaltstack(&ss, 0); }
  { /* (in a child: nobody lowers a nice value again) */
    p = fork(); if (p == 0) { setpriority(PRIO_PROCESS, 0, 3); pid_t g = fork(); if (g == 0) _exit(getpriority(PRIO_PROCESS, 0)); int gs; waitpid(g, &gs, 0); _exit(WIFEXITED(gs) ? WEXITSTATUS(gs) : 99); }
    waitpid(p, &st, 0); PROBE("nice-survives-fork", WIFEXITED(st) && WEXITSTATUS(st) == 3, "st %x", st); }
  PROBE("sysconf-ARG_MAX", sysconf(_SC_ARG_MAX) >= 32768, "ARG_MAX %ld", sysconf(_SC_ARG_MAX));
  { pid_t pid = vfork(); if (pid == 0) _exit(4); waitpid(pid, &st, 0); PROBE("vfork", WEXITSTATUS(st) == 4, "st %x", st); }
  { r = 0; pid_t sp; char *av[] = {"sh", "-c", "exit 6", 0};
    r = posix_spawn(&sp, "/bin/sh", 0, 0, av, environ); if (r == 0) { waitpid(sp, &st, 0); } PROBE("posix_spawn", r == 0 && WEXITSTATUS(st) == 6, "r %d", r); }
  { FILE *f = popen("echo popen-works", "r"); PROBE("popen", f != 0, "errno %d", errno); if (f) { fgets(buf, 100, f); pclose(f); } }
  { r = system("exit 2"); PROBE("system", r != -1 && WEXITSTATUS(r) == 2, "r %d errno %d", r, errno); }

  AREA("pipe");
  { int pp[2]; pipe(pp); r = write(pp[1], "abc", 3); close(pp[1]); r = read(pp[0], buf, 10); int r2 = read(pp[0], buf, 10); PROBE("EOF-after-writer-closed", r == 3 && r2 == 0, "%d %d", r, r2); close(pp[0]); }
  { int g;
    g = guarded(3, nb_read_pipe2); PROBE("pipe2-nonblock-read-EAGAIN", g == 0, "%s", g == -1 ? "read blocked: O_NONBLOCK from pipe2 is ignored" : "wrong answer");
    g = guarded(3, nb_read_setfl); PROBE("fcntl-nonblock-pipe-read-EAGAIN", g == 0, "%s", g == -1 ? "read blocked: O_NONBLOCK from F_SETFL is ignored on a pipe" : "wrong answer");
    g = guarded(5, nb_write_full); PROBE("nonblock-write-full-EAGAIN", g == 0, "%s", g == -1 ? "write blocked" : "wrong answer");
    g = guarded(3, nb_tty_read); PROBE("nonblock-tty-read-EAGAIN", g == 0, "%s", g == -1 ? "read blocked: O_NONBLOCK on the terminal is ignored" : "wrong answer");
    int pp[2]; pipe(pp); char big[8192]; memset(big, 'x', sizeof big); r = write(pp[1], big, 5000);
    r = fcntl(pp[0], F_GETPIPE_SZ); PROBE("F_GETPIPE_SZ", r > 0, "r %d errno %d", r, errno);
    int n = -1; r = ioctl(pp[0], FIONREAD, &n); PROBE("FIONREAD-on-pipe", r == 0 && n == 5000, "r %d errno %d n %d", r, errno, n);
    struct pollfd pf = {pp[0], POLLIN, 0}; r = poll(&pf, 1, 0); PROBE("poll-POLLIN-data", r == 1 && (pf.revents & POLLIN), "r %d rev %x", r, pf.revents);
    r = read(pp[0], big, sizeof big); close(pp[1]); pf.revents = 0; r = poll(&pf, 1, 0); PROBE("poll-POLLHUP-writer-closed", r == 1 && (pf.revents & POLLHUP), "r %d rev %x", r, pf.revents); close(pp[0]); }
  { int pp[2]; pipe(pp); signal(SIGPIPE, SIG_IGN); close(pp[0]); r = write(pp[1], "x", 1); PROBE("EPIPE-with-SIGPIPE-ignored", r < 0 && errno == EPIPE, "r %d errno %d", r, errno); close(pp[1]); signal(SIGPIPE, SIG_DFL);
    pipe(pp); close(pp[0]); p = fork(); if (p == 0) { write(pp[1], "x", 1); _exit(0); } waitpid(p, &st, 0); PROBE("SIGPIPE-kills-writer", WIFSIGNALED(st) && WTERMSIG(st) == SIGPIPE, "st %x", st); close(pp[1]); }
  { int pp[2]; pipe(pp); char b[4096]; memset(b, 'a', sizeof b); pid_t w1 = fork(); if (w1 == 0) { for (int i = 0; i < 50; i++) write(pp[1], b, sizeof b); _exit(0); }
    pid_t w2 = fork(); if (w2 == 0) { memset(b, 'b', sizeof b); for (int i = 0; i < 50; i++) write(pp[1], b, sizeof b); _exit(0); }
    close(pp[1]); int mixed = 0, blocks = 0; while ((r = read(pp[0], b, sizeof b)) > 0) { int c0 = b[0]; for (int i = 0; i < r; i++) if (b[i] != c0) { mixed = 1; break; } blocks++; if (r != 4096) mixed = 1; }
    waitpid(w1, 0, 0); waitpid(w2, 0, 0); PROBE("PIPE_BUF-writes-atomic", !mixed && blocks >= 100, "mixed %d blocks %d", mixed, blocks); close(pp[0]); }
  { int pp[2]; pipe(pp); fcntl(pp[0], F_SETFD, FD_CLOEXEC); PROBE("pipe-fds-low", pp[0] >= 3 && pp[1] > pp[0], "%d %d", pp[0], pp[1]); }

  AREA("signal");
  { struct sigaction sa; memset(&sa, 0, sizeof sa); sa.sa_sigaction = hinfo; sa.sa_flags = SA_SIGINFO; sigaction(SIGUSR1, &sa, 0); got = 0; got_code = -99; got_pid = -1;
    kill(getpid(), SIGUSR1); PROBE("handler-runs-after-kill", got == 1, "got %d", got);
    PROBE("siginfo-si_code-SI_USER", got_code == SI_USER, "si_code %d", got_code); PROBE("siginfo-si_pid", got_pid == getpid(), "si_pid %d (pid %d)", got_pid, getpid()); PROBE("siginfo-si_uid", got_uid == getuid(), "si_uid %d", got_uid);
    union sigval v; v.sival_int = 42; got = 0; r = sigqueue(getpid(), SIGUSR1, v); PROBE("sigqueue", r == 0 && got == 1, "r %d errno %d got %d", r, errno, got);
    sa.sa_sigaction = (void*)h1; sa.sa_flags = SA_RESETHAND; sigaction(SIGUSR1, &sa, 0); got = 0; raise(SIGUSR1); struct sigaction old; sigaction(SIGUSR1, 0, &old);
    PROBE("SA_RESETHAND", got == 1 && old.sa_handler == SIG_DFL, "got %d handler %p", got, old.sa_handler);
    sa.sa_handler = hnest; sa.sa_flags = 0; sigaction(SIGUSR1, &sa, 0); handler_depth = max_depth = raised_once = 0; raise(SIGUSR1); PROBE("handler-blocks-own-signal", max_depth == 1, "max nesting %d", max_depth);
    sa.sa_flags = SA_NODEFER; sigaction(SIGUSR1, &sa, 0); handler_depth = max_depth = raised_once = 0; raise(SIGUSR1); PROBE("SA_NODEFER-nests", max_depth == 2, "max nesting %d", max_depth);
    signal(SIGUSR1, SIG_DFL); }
  { sigset_t m, pend; sigemptyset(&m); sigaddset(&m, SIGUSR2); signal(SIGUSR2, h1); sigprocmask(SIG_BLOCK, &m, 0); got = 0; kill(getpid(), SIGUSR2);
    sigpending(&pend); PROBE("blocked-stays-pending", got == 0 && sigismember(&pend, SIGUSR2), "got %d", got); sigprocmask(SIG_UNBLOCK, &m, 0); PROBE("unblock-delivers", got == 1, "got %d", got);
    sigprocmask(SIG_BLOCK, &m, 0); kill(getpid(), SIGUSR2); kill(getpid(), SIGUSR2); got = 0; sigprocmask(SIG_UNBLOCK, &m, 0); PROBE("standard-signals-coalesce", got == 1, "got %d", got);
    sigprocmask(SIG_BLOCK, &m, 0); kill(getpid(), SIGUSR2); siginfo_t si; struct timespec ts = {1, 0}; r = sigtimedwait(&m, &si, &ts); PROBE("sigtimedwait", r == SIGUSR2, "r %d errno %d", r, errno);
    ts.tv_sec = 0; ts.tv_nsec = 20000000; r = sigtimedwait(&m, &si, &ts); PROBE("sigtimedwait-timeout-EAGAIN", r < 0 && errno == EAGAIN, "r %d errno %d", r, errno);
    int sg = 0; kill(getpid(), SIGUSR2); r = sigwait(&m, &sg); PROBE("sigwait", r == 0 && sg == SIGUSR2, "r %d sig %d", r, sg); sigprocmask(SIG_UNBLOCK, &m, 0); signal(SIGUSR2, SIG_DFL); }
  { signal(SIGUSR1, h1); got = 0; p = fork(); if (p == 0) { usleep(100000); kill(getppid(), SIGUSR1); _exit(0); }
    sigset_t none; sigemptyset(&none); sigset_t m; sigemptyset(&m); sigaddset(&m, SIGUSR1); sigprocmask(SIG_BLOCK, &m, 0); r = sigsuspend(&none); PROBE("sigsuspend-EINTR", r < 0 && errno == EINTR && got == 1, "r %d errno %d got %d", r, errno, got); sigprocmask(SIG_UNBLOCK, &m, 0); waitpid(p, 0, 0); signal(SIGUSR1, SIG_DFL); }
  { signal(SIGCHLD, h1); got = 0; p = fork(); if (p == 0) _exit(0); usleep(100000); PROBE("SIGCHLD-on-child-exit", got >= 1, "got %d", got); waitpid(p, 0, 0); signal(SIGCHLD, SIG_DFL); }
  { signal(SIGCHLD, SIG_IGN); p = fork(); if (p == 0) _exit(0); usleep(100000); r = waitpid(p, &st, 0); PROBE("SIGCHLD-ignored-reaps-children-ECHILD", r < 0 && errno == ECHILD, "r %d errno %d (children should be reaped for us)", r, errno); signal(SIGCHLD, SIG_DFL);
    struct sigaction sa; memset(&sa, 0, sizeof sa); sa.sa_handler = h1; sa.sa_flags = SA_NOCLDWAIT; sigaction(SIGCHLD, &sa, 0); p = fork(); if (p == 0) _exit(0); usleep(100000); r = waitpid(p, &st, 0);
    PROBE("SA_NOCLDWAIT-reaps-children", r < 0 && errno == ECHILD, "r %d errno %d", r, errno); signal(SIGCHLD, SIG_DFL);
    memset(&sa, 0, sizeof sa); sa.sa_handler = h1; sa.sa_flags = SA_NOCLDSTOP; sigaction(SIGCHLD, &sa, 0); got = 0; p = fork(); if (p == 0) { sleep(5); _exit(0); } usleep(50000); kill(p, SIGSTOP); usleep(150000);
    PROBE("SA_NOCLDSTOP-no-signal-on-stop", got == 0, "got %d SIGCHLD for a stop", got); kill(p, SIGKILL); waitpid(p, 0, 0); signal(SIGCHLD, SIG_DFL); }
  { /* an ignored signal is discarded, a blocked one is kept; SIGKILL and SIGSTOP cannot be caught */ struct sigaction sa; memset(&sa, 0, sizeof sa); sa.sa_handler = h1; r = sigaction(SIGKILL, &sa, 0); PROBE("sigaction-SIGKILL-EINVAL", r < 0 && errno == EINVAL, "r %d errno %d", r, errno);
    r = sigaction(0, &sa, 0); PROBE("sigaction-0-EINVAL", r < 0 && errno == EINVAL, "r %d errno %d", r, errno); r = sigaction(65, &sa, 0); PROBE("sigaction-65-EINVAL", r < 0 && errno == EINVAL, "r %d errno %d", r, errno);
    r = sigaction(SIGRTMIN, &sa, 0); PROBE("sigaction-real-time", r == 0, "r %d errno %d", r, errno); NOTE("SIGRTMIN-SIGRTMAX", "%d %d", SIGRTMIN, SIGRTMAX); }
  { /* real-time signals from another process are queued, each with its value, and come lowest first */
    struct sigaction sa; memset(&sa, 0, sizeof sa); sa.sa_sigaction = hinfo; sa.sa_flags = SA_SIGINFO; sigaction(SIGRTMIN + 1, &sa, 0);
    sigset_t m, old, pend; sigemptyset(&m); sigaddset(&m, SIGRTMIN); sigaddset(&m, SIGRTMIN + 1); sigprocmask(SIG_BLOCK, &m, &old); pid_t me = getpid();
    p = fork(); if (p == 0) { union sigval v; for (int i = 0; i < 3; i++) { v.sival_int = i; sigqueue(me, SIGRTMIN + 1, v); } v.sival_int = 9; sigqueue(me, SIGRTMIN, v); _exit(0); } waitpid(p, 0, 0);
    sigpending(&pend); PROBE("real-time-pending", sigismember(&pend, SIGRTMIN) && sigismember(&pend, SIGRTMIN + 1), "pending %d %d", sigismember(&pend, SIGRTMIN), sigismember(&pend, SIGRTMIN + 1));
    siginfo_t si; r = sigwaitinfo(&m, &si); PROBE("real-time-lowest-first", r == SIGRTMIN && si.si_value.sival_int == 9 && si.si_code == SI_QUEUE && si.si_pid == p, "r %d value %d code %d", r, si.si_value.sival_int, si.si_code);
    got = 0; sigprocmask(SIG_SETMASK, &old, 0); PROBE("real-time-queued-not-merged", got == 3, "got %d of 3", got); signal(SIGRTMIN + 1, SIG_DFL); }
  { /* raise() blocks every signal around its tkill: a real-time signal the program blocks must stay pending, not end it */
    p = fork(); if (p == 0) { sigset_t m, pend; sigemptyset(&m); sigaddset(&m, SIGRTMIN + 3); sigprocmask(SIG_BLOCK, &m, 0); raise(SIGRTMIN + 3); sigpending(&pend); _exit(sigismember(&pend, SIGRTMIN + 3) ? 0 : 1); }
    waitpid(p, &st, 0); PROBE("real-time-blocked-raise-stays-pending", WIFEXITED(st) && WEXITSTATUS(st) == 0, "st %x", st); }
  { int g = guarded(4, alarm_pause); PROBE("alarm-pause-signal()", g == 0, "%s", g == -1 ? "pause() never returned: signal() handlers are SA_RESTART and ppoll is restarted" : "wrong answer");
    g = guarded(4, alarm_pause_noresart); PROBE("alarm-pause-no-SA_RESTART", g == 0, "%s", g == -1 ? "pause() never returned" : "wrong answer");
    g = guarded(4, alarm_select); PROBE("alarm-select-EINTR", g == 0, "%s", g == -1 ? "select() never returned: restarted after a SA_RESTART handler (Linux: EINTR)" : "wrong answer");
    signal(SIGALRM, h1); got = 0;
    struct itimerval it = {{0, 0}, {0, 50000}}; got = 0; setitimer(ITIMER_REAL, &it, 0); usleep(300000); PROBE("setitimer-REAL", got == 1, "got %d", got);
    struct timespec rq = {2, 0}, rem = {0, 0}; alarm(1); got = 0; r = nanosleep(&rq, &rem); PROBE("nanosleep-EINTR-remaining", r < 0 && errno == EINTR && rem.tv_sec <= 1 && rem.tv_sec >= 0 && rem.tv_nsec != 0, "r %d errno %d rem %lld.%09ld", r, errno, (long long)rem.tv_sec, rem.tv_nsec);
    it = (struct itimerval){{0, 0}, {0, 20000}}; r = setitimer(ITIMER_VIRTUAL, &it, 0); PROBE("setitimer-VIRTUAL", r == 0, "r %d errno %d", r, errno);
    r = setitimer(ITIMER_PROF, &it, 0); PROBE("setitimer-PROF", r == 0, "r %d errno %d", r, errno); signal(SIGALRM, SIG_DFL);
    /* (disarmed again: left running, SIGVTALRM or SIGPROF would end the sweep after 20 ms of processor time, as on Linux) */
    it = (struct itimerval){{0, 0}, {0, 0}}; setitimer(ITIMER_VIRTUAL, &it, 0); setitimer(ITIMER_PROF, &it, 0); }
  { /* SA_RESTART: read on a pipe interrupted by a handler */
    int pp[2]; pipe(pp); struct sigaction sa; memset(&sa, 0, sizeof sa); sa.sa_handler = h1; sa.sa_flags = SA_RESTART; sigaction(SIGUSR1, &sa, 0); got = 0;
    p = fork(); if (p == 0) { usleep(100000); kill(getppid(), SIGUSR1); usleep(100000); write(pp[1], "z", 1); _exit(0); }
    r = read(pp[0], buf, 1); PROBE("SA_RESTART-restarts-read", r == 1 && got == 1, "r %d errno %d got %d", r, errno, got); waitpid(p, 0, 0);
    sa.sa_flags = 0; sigaction(SIGUSR1, &sa, 0); got = 0; p = fork(); if (p == 0) { usleep(100000); kill(getppid(), SIGUSR1); usleep(200000); write(pp[1], "z", 1); _exit(0); }
    r = read(pp[0], buf, 1); PROBE("no-SA_RESTART-EINTR", r < 0 && errno == EINTR && got == 1, "r %d errno %d got %d", r, errno, got); waitpid(p, 0, 0); read(pp[0], buf, 1); signal(SIGUSR1, SIG_DFL); }
  { stack_t ss, os; static char alt[32768]; ss.ss_sp = alt; ss.ss_size = sizeof alt; ss.ss_flags = 0; r = sigaltstack(&ss, 0); PROBE("sigaltstack-set", r == 0, "r %d errno %d", r, errno); r = sigaltstack(0, &os); PROBE("sigaltstack-get-back", r == 0 && os.ss_sp == alt, "sp %p", os.ss_sp); }
  { /* kill semantics */ r = kill(getpid(), 0); PROBE("kill-0-self", r == 0, "r %d", r); r = kill(999999, 0); PROBE("kill-nonexistent-ESRCH", r < 0 && errno == ESRCH, "r %d errno %d", r, errno);
    r = kill(getpid(), 65); PROBE("kill-bad-signal-EINVAL", r < 0 && errno == EINVAL, "r %d errno %d", r, errno);
    /* group kill */ int pp[2]; pipe(pp); p = fork(); if (p == 0) { setpgid(0, 0); pid_t c = fork(); if (c == 0) { sleep(30); _exit(0); } write(pp[1], "r", 1); sleep(30); _exit(0); }
    read(pp[0], buf, 1); r = kill(-p, SIGKILL); waitpid(p, &st, 0); PROBE("kill-negative-pgid", r == 0 && WIFSIGNALED(st), "r %d st %x", r, st); close(pp[0]); close(pp[1]); }
  { /* default actions: which end the process, which do nothing */
    static const struct { int sig; const char *name; int want; } tests[] = { {SIGHUP, "SIGHUP", 0}, {SIGINT, "SIGINT", 0}, {SIGQUIT, "SIGQUIT", 0}, {SIGILL, "SIGILL", 0}, {SIGABRT, "SIGABRT", 0}, {SIGBUS, "SIGBUS", 0}, {SIGFPE, "SIGFPE", 0}, {SIGKILL, "SIGKILL", 0}, {SIGUSR1, "SIGUSR1", 0}, {SIGSEGV, "SIGSEGV", 0}, {SIGUSR2, "SIGUSR2", 0}, {SIGPIPE, "SIGPIPE", 0}, {SIGALRM, "SIGALRM", 0}, {SIGTERM, "SIGTERM", 0}, {SIGSTKFLT, "SIGSTKFLT", 0}, {SIGCHLD, "SIGCHLD", -1}, {SIGCONT, "SIGCONT", -1}, {SIGSTOP, "SIGSTOP", 1000 + SIGSTOP}, {SIGTSTP, "SIGTSTP", 1000 + SIGTSTP}, {SIGTTIN, "SIGTTIN", 1000 + SIGTTIN}, {SIGTTOU, "SIGTTOU", 1000 + SIGTTOU}, {SIGURG, "SIGURG", -1}, {SIGXCPU, "SIGXCPU", 0}, {SIGXFSZ, "SIGXFSZ", 0}, {SIGVTALRM, "SIGVTALRM", 0}, {SIGPROF, "SIGPROF", 0}, {SIGWINCH, "SIGWINCH", -1}, {SIGIO, "SIGIO", 0}, {SIGPWR, "SIGPWR", 0}, {SIGSYS, "SIGSYS", 0}, {34, "SIGRTMIN", 0}, {40, "SIGRT6", 0}, {64, "SIGRTMAX", 0} };
    for (unsigned i = 0; i < sizeof tests / sizeof *tests; i++) { int s = sig_status(tests[i].sig); char nm[40]; snprintf(nm, sizeof nm, "default-%s", tests[i].name); int ok;
      if (tests[i].want == 0) ok = WIFSIGNALED(s) && WTERMSIG(s) == tests[i].sig; else if (tests[i].want == -1) ok = WIFEXITED(s) && WEXITSTATUS(s) == 77; else ok = s == tests[i].want;
      PROBE(nm, ok, "status %x (want %s)", s, tests[i].want == 0 ? "killed by it" : tests[i].want == -1 ? "ignored" : "stopped"); } }

  AREA("process");
  { PROBE("getpid-positive", getpid() > 1, "pid %d", getpid()); PROBE("getppid", getppid() >= 0, "ppid %d", getppid());
    PROBE("uid-gid-same-fixed", getuid() == geteuid() && getgid() == getegid(), "%d %d %d %d", getuid(), geteuid(), getgid(), getegid());
    uid_t ru, eu, su; r = getresuid(&ru, &eu, &su); PROBE("getresuid", r == 0, "r %d errno %d", r, errno);
    gid_t gl[16]; r = getgroups(16, gl); NOTE("getgroups", "%d groups (first %d)", r, r > 0 ? gl[0] : -1);
    r = setuid(getuid()); PROBE("setuid-self", r == 0, "r %d errno %d", r, errno); r = setuid(0); PROBE("setuid-root-EPERM", r < 0 && errno == EPERM, "r %d errno %d (one user: becoming root must fail)", r, errno);
    r = seteuid(getuid()); PROBE("seteuid-self", r == 0, "r %d errno %d", r, errno); r = setgid(0); PROBE("setgid-root-EPERM", r < 0 && errno == EPERM, "r %d errno %d", r, errno);
    r = chroot("/tmp"); PROBE("chroot-EPERM", r < 0 && errno == EPERM, "r %d errno %d", r, errno);
    r = nice(1); NOTE("nice", "returned %d errno %d", r, errno); PROBE("getpriority", getpriority(PRIO_PROCESS, 0) != -1 || errno == 0, "errno %d", errno); r = setpriority(PRIO_PROCESS, 0, 5); PROBE("setpriority", r == 0, "r %d errno %d", r, errno);
    struct rlimit rl; r = getrlimit(RLIMIT_NOFILE, &rl); PROBE("RLIMIT_NOFILE-sane", r == 0 && rl.rlim_cur >= 64 && rl.rlim_cur <= 1048576, "r %d cur %lld max %lld", r, (long long)rl.rlim_cur, (long long)rl.rlim_max);
    r = getrlimit(RLIMIT_STACK, &rl); PROBE("RLIMIT_STACK-sane", r == 0 && rl.rlim_cur >= 65536, "r %d cur %lld", r, (long long)rl.rlim_cur);
    r = getrlimit(RLIMIT_CORE, &rl); NOTE("RLIMIT_CORE", "cur %lld max %lld", (long long)rl.rlim_cur, (long long)rl.rlim_max);
    /* (the hard limit as it is: raising it is EPERM for anyone but root, and for RLIMIT_NOFILE past nr_open for root too) */
    getrlimit(RLIMIT_NOFILE, &rl); rl.rlim_cur = 100; r = setrlimit(RLIMIT_NOFILE, &rl); struct rlimit rl2; getrlimit(RLIMIT_NOFILE, &rl2); PROBE("setrlimit-roundtrip", r == 0 && rl2.rlim_cur == 100, "r %d cur %lld", r, (long long)rl2.rlim_cur);
    int hi = -1; for (int i = 0; i < 200; i++) { int fd = open("/dev/null", O_RDONLY); if (fd < 0) { hi = errno; break; } } PROBE("RLIMIT_NOFILE-enforced-EMFILE", hi == EMFILE, "open past the limit gave errno %d", hi);
    for (int i = 3; i < 400; i++) close(i); rl.rlim_cur = 1024; setrlimit(RLIMIT_NOFILE, &rl);
    struct utsname u; r = uname(&u); PROBE("uname", r == 0 && !strcmp(u.sysname, "ossys") , "sysname '%s' release '%s' machine '%s' nodename '%s'", u.sysname, u.release, u.machine, u.nodename);
    PROBE("uname-sysname-is-Linux-compatible", !strcmp(u.sysname, "Linux"), "'%s' (autoconf scripts and many programs test for Linux)", u.sysname);
    char hn[100]; r = gethostname(hn, 100); PROBE("gethostname", r == 0 && hn[0], "'%s'", hn);
    r = prctl(PR_SET_NAME, "sweep"); PROBE("prctl-PR_SET_NAME", r == 0, "r %d errno %d", r, errno); char nm[20]; r = prctl(PR_GET_NAME, nm); PROBE("prctl-PR_GET_NAME-roundtrip", r == 0 && !strcmp(nm, "sweep"), "r %d got '%s'", r, nm);
    r = getrandom(buf, 16, GRND_NONBLOCK); PROBE("getrandom-NONBLOCK", r == 16, "r %d", r); r = getrandom(buf, 16, 0x80); PROBE("getrandom-bad-flags-EINVAL", r < 0 && errno == EINVAL, "r %d errno %d", r, errno);
    cpu_set_t cs; r = sched_getaffinity(0, sizeof cs, &cs); NOTE("sched_getaffinity", "r %d count %d", r, CPU_COUNT(&cs)); NOTE("sysconf-nprocessors", "onln %ld conf %ld", sysconf(_SC_NPROCESSORS_ONLN), sysconf(_SC_NPROCESSORS_CONF));
    PROBE("sysconf-PAGESIZE", sysconf(_SC_PAGESIZE) == 65536 || sysconf(_SC_PAGESIZE) == 4096, "%ld", sysconf(_SC_PAGESIZE)); NOTE("sysconf-misc", "OPEN_MAX %ld CLK_TCK %ld PHYS_PAGES %ld AVPHYS %ld NGROUPS %ld LINE_MAX %ld", sysconf(_SC_OPEN_MAX), sysconf(_SC_CLK_TCK), sysconf(_SC_PHYS_PAGES), sysconf(_SC_AVPHYS_PAGES), sysconf(_SC_NGROUPS_MAX), sysconf(_SC_LINE_MAX));
    NOTE("pathconf", "NAME_MAX %ld PATH_MAX %ld PIPE_BUF %ld", pathconf("/", _PC_NAME_MAX), pathconf("/", _PC_PATH_MAX), pathconf("/", _PC_PIPE_BUF));
    r = setsid(); PROBE("setsid-leader-EPERM-or-new", r > 0 || errno == EPERM, "r %d errno %d", r, errno);
    p = fork(); if (p == 0) { r = setsid(); _exit(r == getpid() && getsid(0) == getpid() && getpgrp() == getpid() ? 0 : 1); } waitpid(p, &st, 0); PROBE("setsid-in-child", WIFEXITED(st) && WEXITSTATUS(st) == 0, "st %x", st);
    p = fork(); if (p == 0) { r = setpgid(0, 0); _exit(r == 0 && getpgrp() == getpid() ? 0 : 1); } waitpid(p, &st, 0); PROBE("setpgid-self", WIFEXITED(st) && WEXITSTATUS(st) == 0, "st %x", st);
    r = setpgid(getpid(), 1); NOTE("setpgid-other-session", "r %d errno %d", r, errno);
  }
  return 0;
}
