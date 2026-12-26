// build: -lossys_sem
/* sweeptest: the personality sweep (non-blocking pipes and terminals,
   access(), the descriptor limit and resource limits, wait's WCONTINUED and WNOWAIT, siginfo,
   sigtimedwait and sigqueue, sigaltstack, the timers, terminal ioctls, and the file calls that
   were missing), then the wait on several descriptors and socketpair, then named
   Unix-domain sockets, descriptor passing and pseudo-terminals, then symbolic and hard
   links, then file locks and mapped files, then change events, FIFOs and the
   kernel's leftovers, then named semaphores in a program without threads
   (linked with -lossys_sem, as the first line says), then epoll. Its argument is a scratch directory. */
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pty.h>
#include <sched.h>
#include <semaphore.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/file.h>
#include <sys/inotify.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/random.h>
#include <sys/resource.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <sys/sendfile.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/uio.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>
#include <utmp.h>

static int failures;
#define CHECK(what, cond) do { if (cond) printf("ok   %s\n", what); else { printf("FAIL %s (errno %d: %s)\n", what, errno, strerror(errno)); failures++; } fflush(stdout); } while (0)

static char dir[256];
static const char *at(const char *name) { static char p[2][512]; static int i; i ^= 1; snprintf(p[i], sizeof p[i], "%s/%s", dir, name); return p[i]; }
static void put(const char *name, const char *text, mode_t mode) { int fd = open(at(name), O_WRONLY | O_CREAT | O_TRUNC, 0600); write(fd, text, strlen(text)); close(fd); chmod(at(name), mode); }

static volatile sig_atomic_t hits[65];
static siginfo_t last;
static void on_info(int sig, siginfo_t *info, void *ctx) { (void)ctx; hits[sig]++; last = *info; }
static void on(int sig) { hits[sig]++; }
static char alt[65536];
static volatile uintptr_t handler_frame; static volatile int handler_flags;
static void on_alt(int sig) { int here; (void)sig; handler_frame = (uintptr_t)&here; stack_t now; sigaltstack(0, &now); handler_flags = now.ss_flags; }

static void files(void) {
    struct stat st;
    char buf[256];
    put("plain", "plain text\n", 0644);
    put("prog", "#!/bin/sh\n", 0755);
    put("wonly", "secret\n", 0200);
    put("ronly", "read only\n", 0444);
    CHECK("access: X_OK on a 0644 file is EACCES", access(at("plain"), X_OK) == -1 && errno == EACCES);
    CHECK("access: X_OK on a 0755 file and a directory is allowed", access(at("prog"), X_OK) == 0 && access(dir, X_OK | W_OK | R_OK) == 0);
    CHECK("access: R_OK on a 0200 file is EACCES", access(at("wonly"), R_OK) == -1 && errno == EACCES);
    CHECK("access: W_OK on a 0444 file is EACCES, R_OK allowed", access(at("ronly"), W_OK) == -1 && errno == EACCES && access(at("ronly"), R_OK) == 0);
    CHECK("access: F_OK on nothing is ENOENT", access(at("nothing"), F_OK) == -1 && errno == ENOENT);
    CHECK("faccessat(AT_EACCESS) agrees", faccessat(AT_FDCWD, at("plain"), X_OK, AT_EACCESS) == -1 && errno == EACCES);
    CHECK("open for reading a file with no read bit is EACCES", open(at("wonly"), O_RDONLY) == -1 && errno == EACCES);
    CHECK("open(\"\") is ENOENT", open("", O_RDONLY) == -1 && errno == ENOENT);
    CHECK("open(\"file/\") is ENOTDIR", open(at("plain/"), O_RDONLY) == -1 && errno == ENOTDIR);
    CHECK("stat(\"file/\") is ENOTDIR", stat(at("plain/"), &st) == -1 && errno == ENOTDIR);
    char longname[300]; memset(longname, 'x', 299); longname[299] = 0;
    CHECK("a name of 299 bytes is ENAMETOOLONG", open(at(longname), O_RDONLY) == -1 && errno == ENAMETOOLONG);

    int fd = open(dir, O_RDWR | O_TMPFILE, 0600);
    int ok = fd >= 0 && write(fd, "tmp", 3) == 3 && pread(fd, buf, 3, 0) == 3 && !memcmp(buf, "tmp", 3);
    DIR *d = opendir(dir); int dots = 0; struct dirent *e; while (d && (e = readdir(d))) if (e->d_name[0] == '.' && e->d_name[1] && e->d_name[1] != '.') dots++; if (d) closedir(d);
    CHECK("O_TMPFILE: a file with no name", ok && dots == 0);
    if (fd >= 0) {
        CHECK("futimens on a file with no name keeps a time of 0", futimens(fd, (struct timespec[2]){{0, 0}, {0, 0}}) == 0 && fstat(fd, &st) == 0 && st.st_mtime == 0);
        close(fd);
    }
    fd = memfd_create("sweep", MFD_CLOEXEC);
    CHECK("memfd_create", fd >= 0 && write(fd, "mem", 3) == 3 && lseek(fd, 0, SEEK_SET) == 0 && read(fd, buf, 3) == 3 && (fcntl(fd, F_GETFD) & FD_CLOEXEC));
    close(fd);

    CHECK("truncate(path)", truncate(at("plain"), 5) == 0 && stat(at("plain"), &st) == 0 && st.st_size == 5);
    fd = open(at("plain"), O_RDWR);
    CHECK("fallocate grows a file; posix_fallocate too", fallocate(fd, 0, 0, 100) == 0 && fstat(fd, &st) == 0 && st.st_size == 100 && posix_fallocate(fd, 0, 200) == 0 && fstat(fd, &st) == 0 && st.st_size == 200);
    CHECK("SEEK_DATA and SEEK_HOLE", lseek(fd, 10, SEEK_DATA) == 10 && lseek(fd, 10, SEEK_HOLE) == 200 && lseek(fd, 500, SEEK_DATA) == -1 && errno == ENXIO);
    int n = -1;
    lseek(fd, 150, SEEK_SET);
    CHECK("FIONREAD on a file: what is left", ioctl(fd, FIONREAD, &n) == 0 && n == 50);
    CHECK("FIOCLEX and FIONCLEX", ioctl(fd, FIOCLEX) == 0 && fcntl(fd, F_GETFD) == FD_CLOEXEC && ioctl(fd, FIONCLEX) == 0 && fcntl(fd, F_GETFD) == 0);
    close(fd);
    fd = open(at("sync"), O_WRONLY | O_CREAT | O_SYNC, 0644);
    CHECK("F_GETFL reports O_SYNC", (fcntl(fd, F_GETFL) & O_SYNC) == O_SYNC);
    CHECK("F_SETOWN is kept", fcntl(fd, F_SETOWN, getpid()) == 0 && fcntl(fd, F_GETOWN) == getpid());
    close(fd);

    put("src", "0123456789abcdef", 0644);
    int in = open(at("src"), O_RDONLY), out = open(at("dst"), O_WRONLY | O_CREAT | O_TRUNC, 0644);
    off_t off = 4;
    CHECK("sendfile from an offset, which it moves on", sendfile(out, in, &off, 6) == 6 && off == 10 && lseek(in, 0, SEEK_CUR) == 0);
    off_t from = 10;
    CHECK("copy_file_range", copy_file_range(in, &from, out, NULL, 100, 0) == 6 && from == 16);
    close(out);
    CHECK("... gives what was asked", (fd = open(at("dst"), O_RDONLY)) >= 0 && read(fd, buf, sizeof buf) == 12 && !memcmp(buf, "456789abcdef", 12));
    close(fd); close(in);
    fd = open(at("dst"), O_RDWR);
    char a[3] = "XY", b2[4] = "ZW";
    struct iovec w[2] = {{a, 2}, {b2, 2}}, r[2] = {{buf, 2}, {buf + 2, 2}};
    CHECK("pwritev and preadv at an offset", pwritev(fd, w, 2, 1) == 4 && preadv(fd, r, 2, 0) == 4 && !memcmp(buf, "4XYZ", 4) && lseek(fd, 0, SEEK_CUR) == 0);
    close(fd);
    CHECK("mknod of a regular file and of a FIFO; of a device is EPERM", mknod(at("node"), S_IFREG | 0644, 0) == 0 && stat(at("node"), &st) == 0 && S_ISREG(st.st_mode)
      && mkfifo(at("fifo"), 0644) == 0 && stat(at("fifo"), &st) == 0 && S_ISFIFO(st.st_mode) && mknod(at("dev"), S_IFCHR | 0644, 0) == -1 && errno == EPERM);

    d = opendir(dir);
    long pos = -1; char second[256] = "";
    for (int i = 0; d && (e = readdir(d)); i++) { if (i == 2) pos = telldir(d); if (i == 3) snprintf(second, sizeof second, "%s", e->d_name); }
    if (d) { seekdir(d, pos); e = readdir(d); }
    CHECK("seekdir goes back to where telldir was", d && e && !strcmp(e->d_name, second));
    if (d) closedir(d);

    char link[64] = "";
    ssize_t len = readlink("/dev/stdout", link, sizeof link - 1);
    CHECK("/dev/stdin, /dev/stdout and /dev/fd answer as /proc/self/fd does", len > 0 && stat("/dev/fd/0", &st) == 0 && stat("/dev/stdin", &st) == 0 && opendir("/dev/fd") != NULL);
}

static void pipes(void) {
    int p[2], q[2];
    char c, big[70000];
    CHECK("pipe2(O_NONBLOCK): a read with nothing there is EAGAIN", pipe2(p, O_NONBLOCK) == 0 && read(p[0], &c, 1) == -1 && errno == EAGAIN);
    memset(big, 'x', sizeof big);
    ssize_t first = write(p[1], big, sizeof big);
    CHECK("a write to a pipe that cannot take all of it takes what fits", first == 65536);
    CHECK("then a write to the full pipe is EAGAIN", write(p[1], "y", 1) == -1 && errno == EAGAIN);
    struct pollfd pf = {p[1], POLLOUT, 0};
    CHECK("poll says a full pipe is not writable", poll(&pf, 1, 0) == 0);
    CHECK("... and is after a read", read(p[0], big, 1000) == 1000 && poll(&pf, 1, 0) == 1 && (pf.revents & POLLOUT));
    CHECK("PIPE_BUF or less is all or nothing", write(p[1], big, 1000) == 1000 && write(p[1], big, 10) == -1 && errno == EAGAIN);
    CHECK("F_GETPIPE_SZ", fcntl(p[0], F_GETPIPE_SZ) == 65536);
    close(p[0]); close(p[1]);
    pipe(q);
    int fl = fcntl(q[0], F_GETFL);
    CHECK("F_SETFL O_NONBLOCK on a pipe: EAGAIN", fcntl(q[0], F_SETFL, fl | O_NONBLOCK) == 0 && read(q[0], &c, 1) == -1 && errno == EAGAIN);
    CHECK("... and off again: data is read", fcntl(q[0], F_SETFL, fl) == 0 && write(q[1], "z", 1) == 1 && read(q[0], &c, 1) == 1 && c == 'z');
    close(q[0]); close(q[1]);
    if (isatty(0)) {
        int t = fcntl(0, F_GETFL);
        fcntl(0, F_SETFL, t | O_NONBLOCK);
        errno = 0;
        int r = read(0, &c, 1);
        fcntl(0, F_SETFL, t);
        CHECK("a terminal with O_NONBLOCK and nothing typed: EAGAIN", r == -1 && errno == EAGAIN);
        CHECK("tcdrain, tcflush, tcsendbreak, tcflow on the terminal", tcdrain(1) == 0 && tcflush(0, TCIFLUSH) == 0 && tcsendbreak(1, 0) == 0 && tcflow(1, TCOON) == 0);
        CHECK("tcgetsid is the session", tcgetsid(0) == getsid(0));
    }
}

static void limits(void) {
    struct rlimit rl;
    CHECK("RLIMIT_NOFILE is 1024, hard 4096", getrlimit(RLIMIT_NOFILE, &rl) == 0 && rl.rlim_cur == 1024 && rl.rlim_max == 4096);
    int count = 0, fd;
    while ((fd = dup(1)) >= 0) count++;
    CHECK("dup stops with EMFILE at the limit", errno == EMFILE && count > 1000 && count < 1024);
    for (int i = 3; i < 1024; i++) if (i != 1) close(i);
    CHECK("dup2 to a descriptor past the limit is EBADF", dup2(1, 2000) == -1 && errno == EBADF);
    CHECK("F_DUPFD past the limit is EINVAL", fcntl(1, F_DUPFD, 5000) == -1 && errno == EINVAL);
    rl.rlim_cur = 20;
    CHECK("setrlimit lowers it and getrlimit says so", setrlimit(RLIMIT_NOFILE, &rl) == 0 && getrlimit(RLIMIT_NOFILE, &rl) == 0 && rl.rlim_cur == 20);
    count = 0;
    while ((fd = open("/dev/null", O_RDONLY)) >= 0) count++;
    CHECK("open stops at the lowered limit", errno == EMFILE && fd == -1 && count < 20);
    for (int i = 3; i < 64; i++) close(i);
    pid_t pid = fork();
    if (pid == 0) { struct rlimit c; getrlimit(RLIMIT_NOFILE, &c); _exit(c.rlim_cur == 20 ? 0 : 1); }
    int st;
    waitpid(pid, &st, 0);
    CHECK("a child inherits the limit", WIFEXITED(st) && WEXITSTATUS(st) == 0);
    rl.rlim_max = 8192;
    CHECK("raising the hard limit is EPERM", setrlimit(RLIMIT_NOFILE, &rl) == -1 && errno == EPERM);
    rl.rlim_cur = 1024; rl.rlim_max = 4096;
    setrlimit(RLIMIT_NOFILE, &rl);
    struct rlimit np = {1, RLIM_INFINITY}, back = {RLIM_INFINITY, RLIM_INFINITY};
    setrlimit(RLIMIT_NPROC, &np);
    pid = fork();
    if (pid == 0) _exit(0);
    int e = errno;
    setrlimit(RLIMIT_NPROC, &back);
    if (pid > 0) waitpid(pid, 0, 0);
    errno = e;
    CHECK("RLIMIT_NPROC stops fork with EAGAIN", pid == -1 && errno == EAGAIN);
    CHECK("RLIMIT_STACK is the 1 MiB the program has", getrlimit(RLIMIT_STACK, &rl) == 0 && rl.rlim_cur == 1048576);
}

static void waiting(void) {
    int st;
    /* (The child stays until it is let go: one that exited straight after the continue would be reported as exited.) */
    int go[2];
    pipe(go);
    pid_t pid = fork();
    if (pid == 0) { char c; close(go[1]); raise(SIGSTOP); read(go[0], &c, 1); _exit(3); }
    close(go[0]);
    CHECK("WUNTRACED sees the stop", waitpid(pid, &st, WUNTRACED) == pid && WIFSTOPPED(st));
    kill(pid, SIGCONT);
    CHECK("WCONTINUED sees the continue", waitpid(pid, &st, WCONTINUED) == pid && WIFCONTINUED(st));
    close(go[1]);
    siginfo_t si;
    memset(&si, 0, sizeof si);
    CHECK("waitid(WNOWAIT) reports the exit", waitid(P_PID, pid, &si, WEXITED | WNOWAIT) == 0 && si.si_pid == pid && si.si_code == CLD_EXITED && si.si_status == 3);
    CHECK("... and leaves the child to be reaped", waitpid(pid, &st, 0) == pid && WIFEXITED(st) && WEXITSTATUS(st) == 3);
    {
      struct rusage ru;
      pid = fork();
      if (pid == 0) { volatile unsigned long x = 0; for (unsigned long i = 0; i < 20000000; i++) x += i; _exit(5); }
      memset(&ru, 0xff, sizeof ru);
      CHECK("wait4 reaps the child and fills the rusage (what is not known zero)", wait4(pid, &st, 0, &ru) == pid && WIFEXITED(st) && WEXITSTATUS(st) == 5
            && ru.ru_utime.tv_sec >= 0 && ru.ru_utime.tv_usec >= 0 && ru.ru_utime.tv_usec < 1000000 && ru.ru_stime.tv_usec < 1000000 && ru.ru_maxrss == 0 && ru.ru_nvcsw == 0);
      CHECK("wait3 with no child left says ECHILD", wait3(&st, WNOHANG, &ru) == -1 && errno == ECHILD);
    }

    struct sigaction sa = {0}, old;
    sa.sa_sigaction = on_info; sa.sa_flags = SA_SIGINFO;
    sigaction(SIGCHLD, &sa, &old);
    pid = fork();
    if (pid == 0) _exit(7);
    while (!hits[SIGCHLD]) usleep(1000);
    CHECK("SIGCHLD's siginfo says which child, how, and its status", last.si_pid == pid && last.si_code == CLD_EXITED && last.si_status == 7 && last.si_uid == 1000);
    waitpid(pid, 0, 0);
    sa.sa_flags = SA_SIGINFO | SA_NOCLDSTOP;
    sigaction(SIGCHLD, &sa, 0);
    hits[SIGCHLD] = 0;
    pid = fork();
    if (pid == 0) { raise(SIGSTOP); _exit(0); }
    waitpid(pid, &st, WUNTRACED);
    usleep(50000);
    int stopped_hits = hits[SIGCHLD];
    kill(pid, SIGKILL);
    while (!hits[SIGCHLD]) usleep(1000);
    waitpid(pid, 0, 0);
    CHECK("SA_NOCLDSTOP: no SIGCHLD for a stop, one for the end", stopped_hits == 0 && hits[SIGCHLD] == 1);
    signal(SIGCHLD, SIG_IGN);
    pid = fork();
    if (pid == 0) _exit(0);
    usleep(100000);
    CHECK("with SIGCHLD ignored, children are reaped for the parent (ECHILD)", waitpid(pid, &st, 0) == -1 && errno == ECHILD);
    sigaction(SIGCHLD, &old, 0);
}

static void signals(void) {
    sigset_t set;
    siginfo_t si;
    sigemptyset(&set); sigaddset(&set, SIGUSR1); sigaddset(&set, SIGUSR2);
    sigprocmask(SIG_BLOCK, &set, 0);
    kill(getpid(), SIGUSR1);
    memset(&si, 0, sizeof si);
    CHECK("sigtimedwait takes a blocked signal, with its sender", sigtimedwait(&set, &si, &(struct timespec){1, 0}) == SIGUSR1 && si.si_pid == getpid() && si.si_uid == 1000 && si.si_code == SI_USER);
    struct timespec t0, t1;
    clock_gettime(CLOCK_MONOTONIC, &t0);
    int r = sigtimedwait(&set, &si, &(struct timespec){0, 50000000});
    clock_gettime(CLOCK_MONOTONIC, &t1);
    long ms = (t1.tv_sec - t0.tv_sec) * 1000 + (t1.tv_nsec - t0.tv_nsec) / 1000000;
    CHECK("sigtimedwait times out with EAGAIN", r == -1 && errno == EAGAIN && ms >= 45 && ms < 1000);
    raise(SIGUSR2);
    int sig = 0;
    CHECK("sigwait", sigwait(&set, &sig) == 0 && sig == SIGUSR2);
    CHECK("sigqueue to itself carries the value", sigqueue(getpid(), SIGUSR1, (union sigval){.sival_int = 42}) == 0 && sigwaitinfo(&set, &si) == SIGUSR1 && si.si_code == SI_QUEUE && si.si_value.sival_int == 42);
    sigprocmask(SIG_UNBLOCK, &set, 0);

    struct sigaction sa = {0};
    sa.sa_sigaction = on_info; sa.sa_flags = SA_SIGINFO;
    sigaction(SIGUSR1, &sa, 0);
    kill(getpid(), SIGUSR1);
    CHECK("a handler's siginfo has si_pid and si_uid", hits[SIGUSR1] == 1 && last.si_pid == getpid() && last.si_uid == 1000);

    signal(SIGALRM, on);
    alarm(1);
    struct timespec rem = {0, 0};
    r = nanosleep(&(struct timespec){3, 0}, &rem);
    CHECK("nanosleep cut short says what was left", r == -1 && errno == EINTR && rem.tv_sec >= 1 && rem.tv_sec <= 2);
    CHECK("nanosleep with a negative time is EINVAL", nanosleep(&(struct timespec){-1, 0}, 0) == -1 && errno == EINVAL);

    stack_t ss = {.ss_sp = alt, .ss_size = sizeof alt, .ss_flags = 0}, back;
    CHECK("sigaltstack sets and reports", sigaltstack(&ss, 0) == 0 && sigaltstack(0, &back) == 0 && back.ss_sp == alt && back.ss_size == sizeof alt && back.ss_flags == 0);
    struct sigaction onstack = {0};
    onstack.sa_handler = on_alt; onstack.sa_flags = SA_ONSTACK;
    sigaction(SIGUSR2, &onstack, 0);
    raise(SIGUSR2);
    CHECK("SA_ONSTACK runs the handler on that stack", handler_frame >= (uintptr_t)alt && handler_frame < (uintptr_t)alt + sizeof alt && handler_flags == SS_ONSTACK);
    ss.ss_flags = SS_DISABLE;
    sigaltstack(&ss, 0);

    signal(SIGVTALRM, on);
    struct itimerval it = {{0, 0}, {0, 20000}};
    CHECK("ITIMER_VIRTUAL is set", setitimer(ITIMER_VIRTUAL, &it, 0) == 0);
    volatile unsigned long spin = 0;
    for (long i = 0; i < 2000000000L && !hits[SIGVTALRM]; i++) spin++;
    CHECK("... and SIGVTALRM comes after 20 ms of processor time", hits[SIGVTALRM] == 1);

    timer_t tid;
    struct sigevent ev = {0};
    ev.sigev_notify = SIGEV_SIGNAL; ev.sigev_signo = SIGUSR1; ev.sigev_value.sival_int = 77;
    hits[SIGUSR1] = 0;
    CHECK("timer_create", timer_create(CLOCK_MONOTONIC, &ev, &tid) == 0);
    struct itimerspec its = {{0, 0}, {0, 30000000}}, cur;
    CHECK("timer_settime and timer_gettime", timer_settime(tid, 0, &its, 0) == 0 && timer_gettime(tid, &cur) == 0 && cur.it_value.tv_nsec > 0);
    for (int i = 0; i < 200 && !hits[SIGUSR1]; i++) usleep(5000);
    CHECK("the timer's signal comes, with SI_TIMER and its value", hits[SIGUSR1] == 1 && last.si_code == SI_TIMER && last.si_value.sival_int == 77);
    CHECK("timer_delete", timer_delete(tid) == 0 && timer_gettime(tid, &cur) == -1 && errno == EINVAL);
}

static void identity(void) {
    uid_t r, e, s;
    CHECK("setuid(0) and setgid(0) are EPERM; to one's own ids allowed", setuid(0) == -1 && errno == EPERM && setgid(0) == -1 && setuid(1000) == 0);
    CHECK("getresuid", getresuid(&r, &e, &s) == 0 && r == 1000 && e == 1000 && s == 1000);
    CHECK("seteuid and setegid to one's own ids; to root EPERM", seteuid(1000) == 0 && setegid(1000) == 0 && seteuid(0) == -1 && errno == EPERM);
    char name[16] = "";
    CHECK("prctl PR_SET_NAME and PR_GET_NAME", prctl(PR_SET_NAME, "sweeper") == 0 && prctl(PR_GET_NAME, name) == 0 && !strcmp(name, "sweeper"));
    char rnd[4];
    CHECK("getrandom with unknown flags is EINVAL", getrandom(rnd, 4, 0x100) == -1 && errno == EINVAL);
    CHECK("sched_get_priority_max", sched_get_priority_max(SCHED_FIFO) == 99 && sched_get_priority_min(SCHED_OTHER) == 0);
    CHECK("chroot is EPERM", chroot("/") == -1 && errno == EPERM);
    CHECK("mlock and munlock succeed", mlock(alt, 4096) == 0 && munlock(alt, 4096) == 0);
}

static long long ms_now(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1000LL + t.tv_nsec / 1000000; }
static long long us_now(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1000000LL + t.tv_nsec / 1000; }
static int cmp_ll(const void *a, const void *b) { long long x = *(const long long *)a, y = *(const long long *)b; return x < y ? -1 : x > y; }
/* A child that writes the time to `fd` after `delay` ms, `times` times, each after a byte on `go`. */
static pid_t later(int fd, int go, int delay, int times) {
    pid_t p = fork();
    if (p == 0) { for (int i = 0; i < times; i++) { char c; if (go >= 0 && read(go, &c, 1) != 1) break; usleep(delay * 1000); long long t = us_now(); write(fd, &t, sizeof t); } _exit(0); }
    return p;
}

static void waits(void) {
    int a[2], b[2], g[2];
    pipe(a); pipe(b); pipe(g);
    /* Readiness on one of two is noticed at once (the old re-check took up to 20 ms). */
    long long lat[5];
    pid_t k = later(b[1], g[0], 15, 5);
    for (int i = 0; i < 5; i++) {
        struct pollfd two[2] = {{a[0], POLLIN, 0}, {b[0], POLLIN, 0}};
        write(g[1], "g", 1);
        int r = poll(two, 2, 5000); long long t = us_now(), stamp = 0;
        read(b[0], &stamp, sizeof stamp);
        lat[i] = r == 1 && two[1].revents == POLLIN && two[0].revents == 0 ? t - stamp : 1000000;
    }
    waitpid(k, 0, 0);
    qsort(lat, 5, sizeof *lat, cmp_ll);
    if (lat[2] >= 8000) printf("     (poll on two pipes: median %lld us)\n", lat[2]);
    CHECK("poll on two pipes wakes when the second is written (median under 8 ms)", lat[2] < 8000);
    write(a[1], "x", 1); write(b[1], "yyy", 3);
    struct pollfd two[2] = {{a[0], POLLIN, 0}, {b[0], POLLIN | POLLOUT, 0}};
    CHECK("both ready: poll reports both (level-triggered)", poll(two, 2, 1000) == 2 && two[0].revents == POLLIN && two[1].revents == POLLIN);
    int n = 0;
    CHECK("FIONREAD on a pipe", ioctl(b[0], FIONREAD, &n) == 0 && n == 3);
    char buf[8]; read(a[0], buf, 1); read(b[0], buf, 3);
    long long t0 = ms_now();
    CHECK("a timeout on two idle pipes: 0 after the time, not much later", poll(two, 2, 60) == 0 && ms_now() - t0 >= 60 && ms_now() - t0 < 150);
    fd_set rd; FD_ZERO(&rd); FD_SET(a[0], &rd); FD_SET(b[0], &rd);
    k = later(a[1], -1, 10, 1);
    CHECK("select on two pipes: the written one is set, the other cleared", select(b[0] + 1, &rd, 0, 0, &(struct timeval){5, 0}) == 1 && FD_ISSET(a[0], &rd) && !FD_ISSET(b[0], &rd));
    waitpid(k, 0, 0); read(a[0], buf, 8);
    signal(SIGALRM, on); hits[SIGALRM] = 0;
    struct sigaction sa = {0}; sa.sa_handler = on; sigaction(SIGALRM, &sa, 0); /* (no SA_RESTART) */
    setitimer(ITIMER_REAL, &(struct itimerval){{0, 0}, {0, 30000}}, 0);
    errno = 0;
    CHECK("a signal during a wait on two: EINTR, the handler ran", poll(two, 2, 5000) == -1 && errno == EINTR && hits[SIGALRM] == 1);
    /* ppoll's mask: SIGUSR1 blocked, then let in only while waiting. */
    sigset_t block, empty; sigemptyset(&block); sigaddset(&block, SIGUSR1); sigemptyset(&empty);
    sigprocmask(SIG_BLOCK, &block, 0); signal(SIGUSR1, on); hits[SIGUSR1] = 0;
    pid_t me = getpid(); k = fork();
    if (k == 0) { usleep(20000); kill(me, SIGUSR1); _exit(0); }
    errno = 0;
    int r = ppoll(two, 2, &(struct timespec){5, 0}, &empty);
    CHECK("ppoll with a mask: the blocked signal is let in during the wait (EINTR, handler ran)", r == -1 && errno == EINTR && hits[SIGUSR1] == 1);
    sigset_t now; sigprocmask(SIG_SETMASK, 0, &now);
    CHECK("... and the mask is back afterwards", sigismember(&now, SIGUSR1));
    waitpid(k, 0, 0); sigprocmask(SIG_UNBLOCK, &block, 0);
    close(a[1]);
    struct pollfd hup = {a[0], POLLIN, 0};
    CHECK("POLLHUP on a pipe whose writer has gone", poll(&hup, 1, 0) == 1 && hup.revents == POLLHUP);
    close(a[0]); close(b[0]); close(b[1]);
    /* Many: 64 pipes, then 1024 entries over them. */
    struct pollfd many[1024]; int ends[64][2];
    for (int i = 0; i < 64; i++) pipe(ends[i]);
    for (int i = 0; i < 1024; i++) many[i] = (struct pollfd){ends[i % 64][0], POLLIN, 0};
    k = later(ends[63][1], -1, 20, 1);
    r = poll(many, 64, 5000);
    CHECK("poll on 64 pipes wakes for the last one", r == 1 && many[63].revents == POLLIN && many[0].revents == 0);
    waitpid(k, 0, 0);
    CHECK("poll with 1024 entries (each pipe 16 times) reports all 16 of the ready one", poll(many, 1024, 1000) == 16 && many[1023].revents == POLLIN && many[1022].revents == 0);
    for (int i = 0; i < 64; i++) { close(ends[i][0]); close(ends[i][1]); }
    close(g[0]); close(g[1]);
}

static void sockets(void) {
    int sv[2], dg[2];
    char buf[16];
    CHECK("socketpair(AF_INET) is EOPNOTSUPP", socketpair(AF_INET, SOCK_STREAM, 0, sv) == -1 && errno == EOPNOTSUPP);
    CHECK("socketpair(AF_UNIX, SOCK_STREAM)", socketpair(AF_UNIX, SOCK_STREAM, 0, sv) == 0);
    CHECK("each end reads what the other writes", write(sv[0], "ping", 4) == 4 && read(sv[1], buf, 16) == 4 && !memcmp(buf, "ping", 4)
        && send(sv[1], "pong", 4, 0) == 4 && recv(sv[0], buf, 16, 0) == 4 && !memcmp(buf, "pong", 4));
    struct stat st;
    CHECK("fstat says it is a socket", fstat(sv[0], &st) == 0 && S_ISSOCK(st.st_mode));
    int type = 0, error = 1; socklen_t len = sizeof type, elen = sizeof error;
    CHECK("SO_TYPE and SO_ERROR", getsockopt(sv[0], SOL_SOCKET, SO_TYPE, &type, &len) == 0 && type == SOCK_STREAM && getsockopt(sv[0], SOL_SOCKET, SO_ERROR, &error, &elen) == 0 && error == 0);
    struct sockaddr_storage ss; socklen_t sl = sizeof ss;
    CHECK("getsockname and getpeername: an unnamed AF_UNIX address", getsockname(sv[0], (struct sockaddr *)&ss, &sl) == 0 && sl == 2 && ss.ss_family == AF_UNIX
        && (sl = sizeof ss, getpeername(sv[1], (struct sockaddr *)&ss, &sl)) == 0 && sl == 2);
    CHECK("MSG_DONTWAIT with nothing there: EAGAIN", recv(sv[0], buf, 16, MSG_DONTWAIT) == -1 && errno == EAGAIN);
    int n = 0;
    CHECK("FIONREAD on a socket pair", send(sv[0], "abc", 3, 0) == 3 && ioctl(sv[1], FIONREAD, &n) == 0 && n == 3 && recv(sv[1], buf, 16, 0) == 3);
    pid_t k = fork();
    if (k == 0) { usleep(10000); write(sv[1], "child", 5); _exit(0); }
    int p[2]; pipe(p);
    struct pollfd two[2] = {{p[0], POLLIN, 0}, {sv[0], POLLIN, 0}};
    CHECK("inherited over fork, and waited on with a pipe", poll(two, 2, 5000) == 1 && two[1].revents == POLLIN && read(sv[0], buf, 16) == 5);
    waitpid(k, 0, 0); close(p[0]); close(p[1]);
    CHECK("shutdown(SHUT_WR): the other end reads end of file, and can still write back", shutdown(sv[0], SHUT_WR) == 0 && read(sv[1], buf, 16) == 0
        && write(sv[1], "back", 4) == 4 && read(sv[0], buf, 16) == 4);
    signal(SIGPIPE, SIG_IGN);
    CHECK("... and writing on the shut end is EPIPE", write(sv[0], "x", 1) == -1 && errno == EPIPE);
    close(sv[0]);
    struct pollfd hup = {sv[1], POLLIN, 0};
    CHECK("the other end closed: POLLHUP, end of file, EPIPE", poll(&hup, 1, 0) == 1 && (hup.revents & POLLHUP) && read(sv[1], buf, 16) == 0 && send(sv[1], "x", 1, MSG_NOSIGNAL) == -1 && errno == EPIPE);
    close(sv[1]);
    signal(SIGPIPE, SIG_DFL);
    CHECK("SOCK_DGRAM keeps message boundaries", socketpair(AF_UNIX, SOCK_DGRAM, 0, dg) == 0 && send(dg[0], "ab", 2, 0) == 2 && send(dg[0], "cde", 3, 0) == 3
        && recv(dg[1], buf, 16, 0) == 2 && recv(dg[1], buf, 16, 0) == 3 && !memcmp(buf, "cde", 3));
    close(dg[0]); close(dg[1]);
    CHECK("SOCK_NONBLOCK and SOCK_CLOEXEC", socketpair(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0, sv) == 0 && (fcntl(sv[0], F_GETFL) & O_NONBLOCK)
        && (fcntl(sv[1], F_GETFD) & FD_CLOEXEC) && read(sv[0], buf, 1) == -1 && errno == EAGAIN);
    close(sv[0]); close(sv[1]);
}

static socklen_t unix_addr(struct sockaddr_un *a, const char *path) {
    memset(a, 0, sizeof *a); a->sun_family = AF_UNIX; snprintf(a->sun_path, sizeof a->sun_path, "%s", path);
    return offsetof(struct sockaddr_un, sun_path) + strlen(a->sun_path) + 1;
}

static void unix_sockets(void) {
    struct sockaddr_un a, b; socklen_t al = unix_addr(&a, at("s.sock")), bl; struct stat st; char buf[16];
    int s = socket(AF_UNIX, SOCK_STREAM, 0), s2 = socket(AF_UNIX, SOCK_STREAM, 0);
    CHECK("connect to a path with nothing there: ENOENT", connect(s, (struct sockaddr *)&a, al) == -1 && errno == ENOENT);
    CHECK("bind makes a socket in the file tree", bind(s, (struct sockaddr *)&a, al) == 0 && stat(at("s.sock"), &st) == 0 && S_ISSOCK(st.st_mode));
    CHECK("a second bind: EADDRINUSE; connect before listen: ECONNREFUSED", bind(s2, (struct sockaddr *)&a, al) == -1 && errno == EADDRINUSE
        && connect(s2, (struct sockaddr *)&a, al) == -1 && errno == ECONNREFUSED);
    CHECK("open of a socket's name: ENXIO", open(at("s.sock"), O_RDONLY) == -1 && errno == ENXIO);
    struct sockaddr_un f; socklen_t fl = unix_addr(&f, at("plain"));
    CHECK("connect to a path that is not a socket: ECONNREFUSED", connect(s2, (struct sockaddr *)&f, fl) == -1 && errno == ECONNREFUSED);
    int yes = 0; socklen_t yl = sizeof yes;
    CHECK("listen; SO_ACCEPTCONN", listen(s, 2) == 0 && getsockopt(s, SOL_SOCKET, SO_ACCEPTCONN, &yes, &yl) == 0 && yes == 1);
    fcntl(s, F_SETFL, O_NONBLOCK);
    struct pollfd pf = {s, POLLIN, 0};
    CHECK("non-blocking accept with nothing waiting: EAGAIN, and poll says not ready", accept(s, 0, 0) == -1 && errno == EAGAIN && poll(&pf, 1, 0) == 0);
    pid_t k = fork();
    if (k == 0) {
        int c = socket(AF_UNIX, SOCK_STREAM, 0);
        if (connect(c, (struct sockaddr *)&a, al) != 0) _exit(1);
        bl = sizeof b;
        if (getpeername(c, (struct sockaddr *)&b, &bl) != 0 || strcmp(b.sun_path, a.sun_path)) _exit(2);
        write(c, "hello", 5);
        _exit(read(c, buf, sizeof buf) == 3 ? 0 : 3);
    }
    CHECK("poll on a listener: POLLIN when a connection waits", poll(&pf, 1, 5000) == 1 && pf.revents == POLLIN);
    bl = sizeof b;
    int c = accept4(s, (struct sockaddr *)&b, &bl, SOCK_CLOEXEC);
    CHECK("accept4: the client is unnamed", c >= 0 && bl == 2 && (fcntl(c, F_GETFD) & FD_CLOEXEC));
    struct ucred cr; socklen_t cl = sizeof cr;
    CHECK("read what the client wrote; SO_PEERCRED is the client", read(c, buf, sizeof buf) == 5 && getsockopt(c, SOL_SOCKET, SO_PEERCRED, &cr, &cl) == 0 && cr.pid == k && cr.uid == 1000);
    bl = sizeof b;
    CHECK("getsockname of the accepted socket is the listener's path", getsockname(c, (struct sockaddr *)&b, &bl) == 0 && bl == al && !strcmp(b.sun_path, a.sun_path));
    write(c, "bye", 3);
    int stt; waitpid(k, &stt, 0);
    CHECK("the client connected, saw the path with getpeername, and heard back", WIFEXITED(stt) && WEXITSTATUS(stt) == 0);
    close(c);
    int q[4], made = 0;
    for (int i = 0; i < 4; i++) { q[i] = socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK, 0); if (connect(q[i], (struct sockaddr *)&a, al) == 0) made++; }
    CHECK("a backlog of 2 lets 3 wait, then a non-blocking connect is EAGAIN", made == 3 && errno == EAGAIN);
    close(s);
    CHECK("closing the listener: a waiting connection reads end of file; the name refuses", read(q[0], buf, 1) == 0 && connect(q[3], (struct sockaddr *)&a, al) == -1 && errno == ECONNREFUSED);
    for (int i = 0; i < 4; i++) close(q[i]);
    close(s2);
    CHECK("unlink removes the name", unlink(at("s.sock")) == 0 && stat(at("s.sock"), &st) == -1);
    CHECK("bind where no names can be kept (/dev): EPERM", (s = socket(AF_UNIX, SOCK_STREAM, 0)) >= 0 && (al = unix_addr(&a, "/dev/s.sock"), bind(s, (struct sockaddr *)&a, al) == -1) && errno == EPERM);
    close(s);
    /* An abstract name, and a descriptor passed with SCM_RIGHTS. */
    s = socket(AF_UNIX, SOCK_STREAM, 0);
    memset(&a, 0, sizeof a); a.sun_family = AF_UNIX; memcpy(a.sun_path, "\0sweep", 6); al = offsetof(struct sockaddr_un, sun_path) + 6;
    int t = socket(AF_UNIX, SOCK_STREAM, 0);
    bl = sizeof b;
    CHECK("an abstract name: bind, listen, connect, getpeername", bind(s, (struct sockaddr *)&a, al) == 0 && listen(s, 5) == 0 && connect(t, (struct sockaddr *)&a, al) == 0
        && getpeername(t, (struct sockaddr *)&b, &bl) == 0 && bl == al && !memcmp(b.sun_path, "\0sweep", 6));
    c = accept(s, 0, 0);
    pid_t kid = fork();
    if (kid == 0) { int cc = accept(s, 0, 0); _exit(cc >= 0 && write(cc, "kid", 3) == 3 ? 0 : 1); }
    int t2 = socket(AF_UNIX, SOCK_STREAM, 0);
    CHECK("a listener inherited over fork accepts in the child", connect(t2, (struct sockaddr *)&a, al) == 0 && read(t2, buf, sizeof buf) == 3 && waitpid(kid, &stt, 0) == kid && WIFEXITED(stt) && WEXITSTATUS(stt) == 0);
    close(t2);
    int p[2]; pipe(p);
    char cbuf[CMSG_SPACE(sizeof(int))]; struct iovec io = {"x", 1};
    struct msghdr m = {0}; m.msg_iov = &io; m.msg_iovlen = 1; m.msg_control = cbuf; m.msg_controllen = sizeof cbuf;
    struct cmsghdr *cm = CMSG_FIRSTHDR(&m); cm->cmsg_level = SOL_SOCKET; cm->cmsg_type = SCM_RIGHTS; cm->cmsg_len = CMSG_LEN(sizeof(int)); memcpy(CMSG_DATA(cm), &p[1], sizeof(int));
    CHECK("sendmsg with SCM_RIGHTS", sendmsg(t, &m, 0) == 1);
    close(p[1]);
    char rb[4], rc[CMSG_SPACE(sizeof(int))]; struct iovec ri = {rb, 4};
    struct msghdr r = {0}; r.msg_iov = &ri; r.msg_iovlen = 1; r.msg_control = rc; r.msg_controllen = sizeof rc;
    int got = recvmsg(c, &r, MSG_CMSG_CLOEXEC), fd = -1; struct cmsghdr *rm = CMSG_FIRSTHDR(&r);
    if (rm && rm->cmsg_level == SOL_SOCKET && rm->cmsg_type == SCM_RIGHTS) memcpy(&fd, CMSG_DATA(rm), sizeof fd);
    CHECK("recvmsg gives a descriptor on the same pipe (MSG_CMSG_CLOEXEC)", got == 1 && fd >= 0 && (fcntl(fd, F_GETFD) & FD_CLOEXEC) && write(fd, "via", 3) == 3 && read(p[0], buf, 3) == 3);
    close(fd);
    CHECK("... and once it is closed too, the pipe's reader sees end of file", read(p[0], buf, 1) == 0);
    close(p[0]); close(c); close(t); close(s);
}

static void ptys(void) {
    int mfd, sfd; char name[32], buf[64]; struct winsize ws = {24, 80, 0, 0};
    CHECK("openpty: a master and /dev/pts/N", openpty(&mfd, &sfd, name, 0, &ws) == 0 && !strncmp(name, "/dev/pts/", 9));
    const char *tn = ttyname(sfd);
    CHECK("the slave is a terminal, and ttyname finds its name", isatty(sfd) && tn && !strcmp(tn, name));
    struct winsize w2; int n = -1;
    CHECK("the master reports the slave's size; ptsname, TIOCGPTN", ioctl(mfd, TIOCGWINSZ, &w2) == 0 && w2.ws_row == 24 && w2.ws_col == 80 && !strcmp(ptsname(mfd), name) && ioctl(mfd, TIOCGPTN, &n) == 0 && n == atoi(name + 9));
    CHECK("written to the slave, read from the master, newlines as CR LF", write(sfd, "hi\n", 3) == 3 && read(mfd, buf, sizeof buf) == 4 && !memcmp(buf, "hi\r\n", 4));
    CHECK("typed at the master: a line at the slave, and its echo back", write(mfd, "abc\r", 4) == 4 && read(sfd, buf, sizeof buf) == 4 && !memcmp(buf, "abc\n", 4) && read(mfd, buf, sizeof buf) == 5);
    struct termios t; tcgetattr(sfd, &t); struct termios raw = t; cfmakeraw(&raw); raw.c_cc[VMIN] = 0; raw.c_cc[VTIME] = 0; tcsetattr(sfd, TCSANOW, &raw);
    CHECK("raw, VMIN 0 and VTIME 0: a read with nothing there returns 0 at once", read(sfd, buf, sizeof buf) == 0);
    raw.c_cc[VMIN] = 3; tcsetattr(sfd, TCSANOW, &raw);
    long long t0 = ms_now(); write(mfd, "ab", 2);
    pid_t k = fork();
    if (k == 0) { usleep(50000); write(mfd, "c", 1); _exit(0); }
    CHECK("VMIN 3: a read waits for three bytes", read(sfd, buf, sizeof buf) == 3 && ms_now() - t0 >= 40);
    waitpid(k, 0, 0);
    raw.c_cc[VMIN] = 0; raw.c_cc[VTIME] = 1; tcsetattr(sfd, TCSANOW, &raw);
    t0 = ms_now();
    CHECK("VMIN 0, VTIME 1: a read gives up after a tenth of a second", read(sfd, buf, sizeof buf) == 0 && ms_now() - t0 >= 90);
    tcsetattr(sfd, TCSANOW, &t);
    int pf[2]; pipe(pf);
    k = fork();
    if (k == 0) {
        close(mfd); close(pf[0]);
        if (login_tty(sfd) != 0) _exit(3);
        sigset_t set; sigemptyset(&set); sigaddset(&set, SIGWINCH); sigprocmask(SIG_BLOCK, &set, 0);
        int fd = open("/dev/tty", O_RDWR);
        char ok = getsid(0) == getpid() && tcgetpgrp(0) == getpid() && fd >= 0 && tcgetsid(fd) == getpid();
        write(pf[1], &ok, 1);
        int sig; sigwait(&set, &sig);
        struct winsize w; ioctl(0, TIOCGWINSZ, &w);
        char sized = w.ws_row == 30 && w.ws_col == 100;
        write(pf[1], &sized, 1);
        pause();
        _exit(0);
    }
    close(sfd); close(pf[1]);
    char ok = 0, sized = 0;
    CHECK("login_tty in a child: a session leader in the foreground, /dev/tty is the pty", read(pf[0], &ok, 1) == 1 && ok);
    struct winsize w3 = {30, 100, 0, 0};
    CHECK("TIOCSWINSZ on the master: SIGWINCH for the slave's foreground group, which sees the size", ioctl(mfd, TIOCSWINSZ, &w3) == 0 && read(pf[0], &sized, 1) == 1 && sized);
    close(mfd);
    int stt; waitpid(k, &stt, 0);
    CHECK("closing the master hangs up: SIGHUP for the session", WIFSIGNALED(stt) && WTERMSIG(stt) == SIGHUP);
    close(pf[0]);
    int m2 = posix_openpt(O_RDWR | O_NOCTTY);
    CHECK("posix_openpt: the slave cannot be opened until unlockpt", m2 >= 0 && grantpt(m2) == 0 && open(ptsname(m2), O_RDWR) == -1 && errno == EIO && unlockpt(m2) == 0 && (sfd = open(ptsname(m2), O_RDWR | O_NOCTTY)) >= 0);
    close(sfd);
    CHECK("every slave closed: the master reads EIO", read(m2, buf, 1) == -1 && errno == EIO);
    close(m2);
}

/* Symbolic and hard links. /dev is another filing system. */
static void links(void) {
    struct stat st, st2;
    char buf[512], want[512];
    mkdir(at("sub"), 0755);
    mkdir(at("sub/inner"), 0755);
    put("sub/inner/f", "inner", 0644);
    put("plain2", "hello", 0644);
    CHECK("symlink, and readlink reads what it holds", symlink("plain2", at("ln")) == 0 && readlink(at("ln"), buf, sizeof buf) == 6 && !memcmp(buf, "plain2", 6));
    CHECK("readlink into a short buffer is cut short", readlink(at("ln"), buf, 3) == 3 && !memcmp(buf, "pla", 3));
    CHECK("readlink of a file is EINVAL, of nothing ENOENT", readlink(at("plain2"), buf, sizeof buf) == -1 && errno == EINVAL && readlink(at("none"), buf, sizeof buf) == -1 && errno == ENOENT);
    CHECK("lstat is the link (size: its length), stat what it points to", lstat(at("ln"), &st) == 0 && S_ISLNK(st.st_mode) && st.st_size == 6 && stat(at("ln"), &st2) == 0 && S_ISREG(st2.st_mode) && st2.st_size == 5);
    int fd = open(at("ln"), O_RDONLY);
    CHECK("open follows it", fd >= 0 && read(fd, buf, 5) == 5 && !memcmp(buf, "hello", 5));
    close(fd);
    CHECK("O_NOFOLLOW on a link is ELOOP", open(at("ln"), O_RDONLY | O_NOFOLLOW) == -1 && errno == ELOOP);
    CHECK("symlink over a name that is taken is EEXIST", symlink("x", at("ln")) == -1 && errno == EEXIST);
    symlink("made", at("dangling"));
    CHECK("a dangling link: stat ENOENT, lstat works", stat(at("dangling"), &st) == -1 && errno == ENOENT && lstat(at("dangling"), &st) == 0 && S_ISLNK(st.st_mode));
    CHECK("O_CREAT|O_EXCL on a dangling link is EEXIST", open(at("dangling"), O_WRONLY | O_CREAT | O_EXCL, 0644) == -1 && errno == EEXIST);
    fd = open(at("dangling"), O_WRONLY | O_CREAT, 0644);
    CHECK("O_CREAT through a dangling link makes what it points to", fd >= 0 && close(fd) == 0 && stat(at("made"), &st) == 0 && S_ISREG(st.st_mode));
    symlink("loop2", at("loop1")); symlink("loop1", at("loop2"));
    CHECK("a loop of links is ELOOP", stat(at("loop1"), &st) == -1 && errno == ELOOP && open(at("loop1"), O_RDONLY) == -1 && errno == ELOOP);
    /* 40 links may be followed on one path, not 41 */
    for (int i = 0; i <= 40; i++) { char name[16], to[16]; snprintf(name, sizeof name, "c%d", i); if (i == 40) snprintf(to, sizeof to, "plain2"); else snprintf(to, sizeof to, "c%d", i + 1); symlink(to, at(name)); }
    CHECK("40 links are followed, 41 are ELOOP", stat(at("c1"), &st) == 0 && stat(at("c0"), &st) == -1 && errno == ELOOP);
    CHECK("a link to a directory, as a path component", symlink("sub/inner", at("dl")) == 0 && stat(at("dl/f"), &st) == 0 && st.st_size == 5);
    CHECK("a trailing slash follows a link, lstat or not", lstat(at("dl/"), &st) == 0 && S_ISDIR(st.st_mode) && lstat(at("dl"), &st2) == 0 && S_ISLNK(st2.st_mode));
    CHECK("\"link/..\" is the parent of what it points to", stat(at("dl/.."), &st) == 0 && stat(at("sub"), &st2) == 0 && st.st_ino == st2.st_ino);
    CHECK("a link into another filing system", symlink("/dev/null", at("null")) == 0 && stat(at("null"), &st) == 0 && S_ISCHR(st.st_mode) && (fd = open(at("null"), O_WRONLY)) >= 0 && write(fd, "x", 1) == 1 && close(fd) == 0);
    char rel[600] = "";
    for (const char *c = dir; *c; c++) if (*c == '/' && c[1] && c[1] != '/') strcat(rel, "../");
    strcat(rel, "dev/null");
    CHECK("a relative link whose \"..\" climbs out of its filing system", symlink(rel, at("rnull")) == 0 && stat(at("rnull"), &st) == 0 && S_ISCHR(st.st_mode));
    CHECK("\"..\" out of a mount point: /dev/../", stat("/dev/../dev/null", &st) == 0 && S_ISCHR(st.st_mode));
    snprintf(want, sizeof want, "%s/sub/inner", dir);
    char here[512];
    CHECK("realpath follows links", realpath(at("dl/f"), buf) && !strcmp(buf, strcat(strcpy(here, want), "/f")));
    getcwd(here, sizeof here);
    CHECK("chdir through a link: getcwd says where it really is", chdir(at("dl")) == 0 && getcwd(buf, sizeof buf) && !strcmp(buf, want));
    CHECK("... and \"..\" from there is its real parent", chdir("..") == 0 && getcwd(buf, sizeof buf) && !strcmp(buf, at("sub")));
    int dfd = open(at("dl"), O_RDONLY | O_DIRECTORY);
    CHECK("fchdir to a directory opened through a link: getcwd too", dfd >= 0 && fchdir(dfd) == 0 && getcwd(buf, sizeof buf) && !strcmp(buf, want));
    chdir(here);
    CHECK("openat and fstatat relative to it", symlink("f", at("sub/inner/lf")) == 0 && (fd = openat(dfd, "lf", O_RDONLY)) >= 0 && close(fd) == 0 && fstatat(dfd, "lf", &st, AT_SYMLINK_NOFOLLOW) == 0 && S_ISLNK(st.st_mode));
    close(dfd);
    DIR *d = opendir(dir); struct dirent *e; int type = -1;
    while (d && (e = readdir(d))) if (!strcmp(e->d_name, "ln")) type = e->d_type;
    if (d) closedir(d);
    CHECK("readdir says DT_LNK", type == DT_LNK);
    CHECK("chmod follows a link", chmod(at("ln"), 0600) == 0 && stat(at("plain2"), &st) == 0 && (st.st_mode & 0777) == 0600 && lstat(at("ln"), &st2) == 0 && (st2.st_mode & 0777) == 0777);
    CHECK("fchmodat(AT_SYMLINK_NOFOLLOW) on a link is EOPNOTSUPP", fchmodat(AT_FDCWD, at("ln"), 0644, AT_SYMLINK_NOFOLLOW) == -1 && errno == EOPNOTSUPP);
    chmod(at("plain2"), 0644);
    struct timespec ts[2] = {{0, UTIME_OMIT}, {1000, 0}};
    CHECK("utimensat(AT_SYMLINK_NOFOLLOW) sets the link's own time", utimensat(AT_FDCWD, at("ln"), ts, AT_SYMLINK_NOFOLLOW) == 0 && lstat(at("ln"), &st) == 0 && st.st_mtime == 1000 && stat(at("ln"), &st2) == 0 && st2.st_mtime != 1000);
    CHECK("access goes through a link", access(at("ln"), R_OK) == 0 && access(at("dangling"), F_OK) == 0);
    CHECK("rename and unlink act on the link", rename(at("ln"), at("ln2")) == 0 && lstat(at("ln2"), &st) == 0 && S_ISLNK(st.st_mode) && unlink(at("ln2")) == 0 && stat(at("plain2"), &st) == 0);
    CHECK("rmdir of a link to a directory is ENOTDIR", rmdir(at("dl")) == -1 && errno == ENOTDIR);
    /* hard links */
    CHECK("link: a second name, the same inode, two links", link(at("plain2"), at("hard")) == 0 && stat(at("plain2"), &st) == 0 && stat(at("hard"), &st2) == 0 && st.st_ino == st2.st_ino && st.st_nlink == 2);
    CHECK("rename between two names of one file does nothing", rename(at("hard"), at("plain2")) == 0 && stat(at("hard"), &st) == 0 && stat(at("plain2"), &st) == 0);
    CHECK("unlink one: one link left", unlink(at("hard")) == 0 && stat(at("plain2"), &st) == 0 && st.st_nlink == 1);
    CHECK("link of a directory is EPERM; to another filing system EXDEV", link(at("sub"), at("subl")) == -1 && errno == EPERM && link("/dev/null", at("devl")) == -1 && errno == EXDEV);
    symlink("plain2", at("ln3"));
    CHECK("linkat links a symbolic link itself, or with AT_SYMLINK_FOLLOW what it points to",
          linkat(AT_FDCWD, at("ln3"), AT_FDCWD, at("hl"), 0) == 0 && lstat(at("hl"), &st) == 0 && S_ISLNK(st.st_mode) &&
          linkat(AT_FDCWD, at("ln3"), AT_FDCWD, at("hf"), AT_SYMLINK_FOLLOW) == 0 && lstat(at("hf"), &st) == 0 && S_ISREG(st.st_mode) && stat(at("plain2"), &st2) == 0 && st.st_ino == st2.st_ino);
    fd = open(at("hf"), O_RDONLY);
    unlink(at("hf")); unlink(at("plain2"));
    CHECK("a file whose last name is gone and is still open: st_nlink 0, still readable", fd >= 0 && fstat(fd, &st) == 0 && st.st_nlink == 0 && read(fd, buf, 5) == 5 && !memcmp(buf, "hello", 5));
    close(fd);
}

/* Locks: flock and fcntl's record locks between processes. */
static int setlk(int fd, int cmd, short type, off_t start, off_t len) { struct flock fl = {.l_type = type, .l_whence = SEEK_SET, .l_start = start, .l_len = len}; return fcntl(fd, cmd, &fl); }
static struct flock getlk(int fd, short type, off_t start, off_t len) { struct flock fl = {.l_type = type, .l_whence = SEEK_SET, .l_start = start, .l_len = len}; fcntl(fd, F_GETLK, &fl); return fl; }
/* F_GETLK as another process (a child) sees the file: the lock's type, and its holder and range. */
static int seen(const char *path, off_t start, off_t len, pid_t *who, off_t *at, off_t *n) {
    int p[2]; pipe(p);
    pid_t k = fork();
    if (k == 0) { int fd = open(path, O_RDWR); struct flock fl = getlk(fd, F_WRLCK, start, len); long long out[4] = {fl.l_type, fl.l_pid, fl.l_start, fl.l_len}; write(p[1], out, sizeof out); _exit(0); }
    long long in[4] = {0}; read(p[0], in, sizeof in); waitpid(k, 0, 0); close(p[0]); close(p[1]);
    if (who) *who = in[1];
    if (at) *at = in[2];
    if (n) *n = in[3];
    return (int)in[0];
}
static void locks(void) {
    char path[512]; snprintf(path, sizeof path, "%s", at("lockme"));
    put("lockme", "0123456789", 0644);
    int a = open(path, O_RDWR), b = open(path, O_RDWR);
    CHECK("flock: a second open of the file is kept out (EWOULDBLOCK)", flock(a, LOCK_EX) == 0 && flock(b, LOCK_EX | LOCK_NB) == -1 && errno == EWOULDBLOCK && flock(b, LOCK_SH | LOCK_NB) == -1);
    int c = dup(a);
    CHECK("flock: a dup holds the same lock; closing one keeps it", flock(c, LOCK_EX | LOCK_NB) == 0 && close(c) == 0 && flock(b, LOCK_EX | LOCK_NB) == -1);
    pid_t k = fork();
    if (k == 0) _exit(flock(a, LOCK_EX | LOCK_NB) == 0 && flock(open(path, O_RDONLY), LOCK_SH | LOCK_NB) == -1 ? 0 : 1);
    int st; waitpid(k, &st, 0);
    CHECK("flock: an inherited descriptor shares it", WIFEXITED(st) && WEXITSTATUS(st) == 0 && flock(b, LOCK_EX | LOCK_NB) == -1);
    CHECK("flock: shared locks go together; unlock lets the other in", flock(a, LOCK_SH) == 0 && flock(b, LOCK_SH | LOCK_NB) == 0 && flock(a, LOCK_UN) == 0 && flock(b, LOCK_EX | LOCK_NB) == 0);
    /* a blocking flock waits for the holder, without being polled for */
    int p[2]; pipe(p);
    k = fork();
    if (k == 0) { close(b); int fd = open(path, O_RDONLY); flock(fd, LOCK_EX); write(p[1], "g", 1); _exit(0); }  /* (b's open would keep its lock) */
    usleep(100000);
    struct pollfd pf = {p[0], POLLIN, 0};
    int waited = poll(&pf, 1, 0) == 0;
    close(b);  /* the last descriptor of that open: its lock goes */
    char g = 0; read(p[0], &g, 1); waitpid(k, &st, 0);
    CHECK("flock: a blocking lock waits, and is granted when the last descriptor closes", waited && g == 'g');
    /* a holder that is killed leaves nothing behind */
    k = fork();
    if (k == 0) { int fd = open(path, O_RDWR); flock(fd, LOCK_EX); setlk(fd, F_SETLK, F_WRLCK, 0, 0); write(p[1], "h", 1); pause(); _exit(0); }
    read(p[0], &g, 1);
    CHECK("a lock held by a killed process goes with it", flock(a, LOCK_EX | LOCK_NB) == -1 && kill(k, SIGKILL) == 0 && waitpid(k, &st, 0) == k && flock(a, LOCK_EX | LOCK_NB) == 0 && seen(path, 0, 0, 0, 0, 0) == F_UNLCK);
    flock(a, LOCK_UN);
    /* record locks: ranges, F_GETLK, split and merge */
    pid_t who; off_t s, n;
    CHECK("F_SETLK: a write lock on bytes 10 to 19", setlk(a, F_SETLK, F_WRLCK, 10, 10) == 0);
    CHECK("F_GETLK from another process: the lock, its range and pid", seen(path, 15, 1, &who, &s, &n) == F_WRLCK && who == getpid() && s == 10 && n == 10 && seen(path, 20, 5, 0, 0, 0) == F_UNLCK);
    CHECK("F_GETLK of one's own lock: unlocked", getlk(a, F_WRLCK, 10, 1).l_type == F_UNLCK);
    CHECK("unlocking the middle splits it", setlk(a, F_SETLK, F_UNLCK, 13, 3) == 0 && seen(path, 14, 1, 0, 0, 0) == F_UNLCK && seen(path, 10, 20, 0, &s, &n) == F_WRLCK && s == 10 && n == 3);
    CHECK("locking it again merges it", setlk(a, F_SETLK, F_WRLCK, 13, 3) == 0 && seen(path, 0, 0, 0, &s, &n) == F_WRLCK && s == 10 && n == 10);
    CHECK("l_len 0 runs to the end of the file", setlk(a, F_SETLK, F_RDLCK, 100, 0) == 0 && seen(path, 1000000, 1, 0, &s, &n) == F_RDLCK && s == 100 && n == 0);
    k = fork();
    if (k == 0) { int fd = open(path, O_RDWR); _exit(setlk(fd, F_SETLK, F_WRLCK, 12, 1) == -1 && errno == EAGAIN && setlk(fd, F_SETLK, F_RDLCK, 200, 1) == 0 && setlk(fd, F_SETLK, F_WRLCK, 200, 1) == -1 && setlk(fd, F_SETLK, F_WRLCK, 30, 10) == 0 ? 0 : 1); }
    waitpid(k, &st, 0);
    CHECK("another process: EAGAIN where they meet, shared with shared, free elsewhere", WIFEXITED(st) && WEXITSTATUS(st) == 0);
    int d = open(path, O_RDONLY);
    CHECK("closing any descriptor on the file gives up the process's locks", close(d) == 0 && seen(path, 0, 0, 0, 0, 0) == F_UNLCK);
    CHECK("F_WRLCK on a descriptor not open for writing is EBADF", (d = open(path, O_RDONLY)) >= 0 && setlk(d, F_SETLK, F_WRLCK, 0, 1) == -1 && errno == EBADF && close(d) == 0);
    /* a fork's child has none of its parent's locks; F_SETLKW waits; a cycle is EDEADLK */
    setlk(a, F_SETLK, F_WRLCK, 0, 1);
    k = fork();
    if (k == 0) {
        int fd = open(path, O_RDWR);
        if (setlk(fd, F_SETLK, F_WRLCK, 0, 1) != -1 || setlk(fd, F_SETLK, F_WRLCK, 1, 1) != 0) _exit(1);
        write(p[1], "r", 1);
        _exit(setlk(fd, F_SETLKW, F_WRLCK, 0, 1) == 0 ? 0 : 2);  /* waits for the parent's byte 0 */
    }
    read(p[0], &g, 1); usleep(100000);
    CHECK("F_SETLKW that would close a cycle of waits is EDEADLK", setlk(a, F_SETLKW, F_WRLCK, 1, 1) == -1 && errno == EDEADLK);
    setlk(a, F_SETLK, F_UNLCK, 0, 1); waitpid(k, &st, 0);
    CHECK("... and the waiter is granted the lock when it goes", WIFEXITED(st) && WEXITSTATUS(st) == 0);
    /* F_SETLKW is cut short by a signal; SIGALRM puts a limit on it */
    k = fork();
    if (k == 0) { int fd = open(path, O_RDWR); setlk(fd, F_SETLK, F_WRLCK, 0, 0); write(p[1], "w", 1); pause(); _exit(0); }
    read(p[0], &g, 1);
    struct sigaction sa = {0}; sa.sa_handler = on; sigaction(SIGALRM, &sa, 0);
    alarm(1);
    CHECK("F_SETLKW is interrupted by a handler (EINTR)", setlk(a, F_SETLKW, F_WRLCK, 0, 1) == -1 && errno == EINTR);
    CHECK("lockf: F_TEST and F_TLOCK see the other process", lseek(a, 0, SEEK_SET) == 0 && lockf(a, F_TEST, 1) == -1 && errno == EACCES && lockf(a, F_TLOCK, 1) == -1);
    kill(k, SIGKILL); waitpid(k, 0, 0);
    CHECK("lockf: F_LOCK, then F_ULOCK", lockf(a, F_LOCK, 5) == 0 && seen(path, 0, 1, &who, 0, 0) == F_WRLCK && who == getpid() && lockf(a, F_ULOCK, 5) == 0 && seen(path, 0, 1, 0, 0, 0) == F_UNLCK);
    /* open-file-description locks: per open, not per process */
    b = open(path, O_RDWR);
    struct flock o = {.l_type = F_WRLCK, .l_whence = SEEK_SET, .l_start = 0, .l_len = 4};
    CHECK("F_OFD_SETLK: two opens in one process exclude each other", fcntl(a, F_OFD_SETLK, &o) == 0 && fcntl(b, F_OFD_SETLK, &o) == -1 && errno == EAGAIN);
    CHECK("F_OFD_GETLK says pid -1", fcntl(b, F_OFD_GETLK, &o) == 0 && o.l_type == F_WRLCK && o.l_pid == -1);
    close(a); close(b); close(p[0]); close(p[1]);
    sa.sa_handler = SIG_DFL; sigaction(SIGALRM, &sa, 0);
}

/* File mappings: a copy at mmap; shared ones written back at msync, munmap and exit. */
static void maps(void) {
    long pg = sysconf(_SC_PAGESIZE);
    char path[512]; snprintf(path, sizeof path, "%s", at("mapme"));
    int fd = open(path, O_RDWR | O_CREAT | O_TRUNC, 0644);
    static char big[200000];
    for (int i = 0; i < (int)sizeof big; i++) big[i] = 'a' + i % 26;
    write(fd, big, sizeof big);
    char *m = mmap(0, sizeof big, PROT_READ | PROT_WRITE, MAP_PRIVATE, fd, 0);
    CHECK("MAP_PRIVATE: the file's bytes", m != MAP_FAILED && !memcmp(m, big, sizeof big));
    m[0] = 'Z';
    char c = 0; pread(fd, &c, 1, 0);
    CHECK("MAP_PRIVATE: a write stays in memory", c == 'a' && munmap(m, sizeof big) == 0);
    m = mmap(0, 100, PROT_READ, MAP_PRIVATE, fd, pg);
    CHECK("an offset of a page", m != MAP_FAILED && m[0] == big[pg] && munmap(m, 100) == 0);
    char *s = mmap(0, 3 * pg, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    close(fd);
    CHECK("MAP_SHARED, and the mapping outlives the descriptor", s != MAP_FAILED && s[5] == big[5]);
    fd = open(path, O_RDWR);
    memcpy(s, "hello", 5);
    pwrite(fd, "XY", 2, 1000);  /* written by another route meanwhile, not touched in the mapping */
    char buf[8] = {0};
    CHECK("msync writes back what changed, and only that", msync(s, pg, MS_SYNC) == 0 && pread(fd, buf, 5, 0) == 5 && !memcmp(buf, "hello", 5) && pread(fd, buf, 2, 1000) == 2 && !memcmp(buf, "XY", 2));
    s[2 * pg + 10] = '!';
    s[pg] = '*';
    CHECK("munmap of the middle page writes it back; the rest stays mapped", munmap(s + pg, pg) == 0 && pread(fd, &c, 1, pg) == 1 && c == '*' && s[2 * pg + 10] == '!');
    CHECK("munmap of the rest writes that back", munmap(s, pg) == 0 && munmap(s + 2 * pg, pg) == 0 && pread(fd, &c, 1, 2 * pg + 10) == 1 && c == '!');
    ftruncate(fd, 10);
    s = mmap(0, 2 * pg, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    struct stat st;
    CHECK("past the end of the file: zeros, and writes there never make it longer", s != MAP_FAILED && s[9] == big[9] && s[10] == 0 && s[pg + 1] == 0 && (s[20] = 'q', s[3] = 'Q', munmap(s, 2 * pg) == 0) && fstat(fd, &st) == 0 && st.st_size == 10 && pread(fd, &c, 1, 3) == 1 && c == 'Q');
    /* a child's writes reach the file at its exit; the parent's own are kept */
    s = mmap(0, 10, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    pid_t k = fork();
    if (k == 0) { s[0] = 'C'; _exit(0); }
    int status; waitpid(k, &status, 0);
    s[1] = 'P';
    CHECK("fork: the child's writes at its exit, the parent's at munmap, both kept", munmap(s, 10) == 0 && pread(fd, buf, 2, 0) == 2 && buf[0] == 'C' && buf[1] == 'P');
    /* MAP_FIXED, mremap */
    char *anon = mmap(0, 2 * pg, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    anon[0] = 1;
    char *fx = mmap(anon + pg, 10, PROT_READ, MAP_PRIVATE | MAP_FIXED, fd, 0);
    CHECK("MAP_FIXED over memory already mapped", fx == anon + pg && fx[0] == 'C' && anon[0] == 1);
    CHECK("MAP_FIXED_NOREPLACE over it is EEXIST", mmap(anon, pg, PROT_READ, MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED_NOREPLACE, -1, 0) == MAP_FAILED && errno == EEXIST);
    char *fm = mmap(0, pg, PROT_READ, MAP_PRIVATE, fd, 0), *fg = fm == MAP_FAILED ? MAP_FAILED : mremap(fm, pg, 2 * pg, MREMAP_MAYMOVE);
    CHECK("mremap makes a mapped file larger (past its end zeros), and memory smaller", fg != MAP_FAILED && fg[0] == 'C' && fg[2 * pg - 1] == 0 && munmap(fg, 2 * pg) == 0 && mremap(anon, 2 * pg, pg, 0) == anon);
    char *grown = mremap(anon, pg, 4 * pg, MREMAP_MAYMOVE);
    CHECK("mremap grows anonymous memory, keeping it", grown != MAP_FAILED && grown[0] == 1 && grown[4 * pg - 1] == 0);
    munmap(grown, 4 * pg);
    char *z = mmap(0, pg, PROT_READ | PROT_WRITE, MAP_PRIVATE, open("/dev/zero", O_RDWR), 0);
    CHECK("a private mapping of /dev/zero is anonymous memory", z != MAP_FAILED && z[100] == 0 && munmap(z, pg) == 0);
    /* what cannot be done */
    int ro = open(path, O_RDONLY), wo = open(path, O_WRONLY), p[2]; pipe(p);
    CHECK("bad arguments: no length EINVAL, an offset not a multiple of 4096 EINVAL", mmap(0, 0, PROT_READ, MAP_PRIVATE, fd, 0) == MAP_FAILED && errno == EINVAL && mmap(0, 10, PROT_READ, MAP_PRIVATE, fd, 100) == MAP_FAILED && errno == EINVAL);
    CHECK("EACCES: shared and writable on a read-only descriptor; any mapping of a write-only one", mmap(0, 10, PROT_READ | PROT_WRITE, MAP_SHARED, ro, 0) == MAP_FAILED && errno == EACCES && mmap(0, 10, PROT_READ, MAP_PRIVATE, wo, 0) == MAP_FAILED && errno == EACCES);
    CHECK("ENODEV: a pipe, a directory, shared anonymous memory", mmap(0, 10, PROT_READ, MAP_PRIVATE, p[0], 0) == MAP_FAILED && errno == ENODEV && mmap(0, 10, PROT_READ, MAP_PRIVATE, open(dir, O_RDONLY | O_DIRECTORY), 0) == MAP_FAILED && errno == ENODEV && mmap(0, pg, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0) == MAP_FAILED && errno == ENODEV);
    char *r = mmap(0, 10, PROT_READ, MAP_SHARED, ro, 0);
    CHECK("shared and read-only on a read-only descriptor: a copy", r != MAP_FAILED && r[0] == 'C' && munmap(r, 10) == 0);
    close(ro); close(wo); close(p[0]); close(p[1]); close(fd);
}

/* What an inotify descriptor has for reading, as text: one letter for each kind ("/" a directory), then the name. */
static uint32_t cookies[8];
static int events(int in, char *out, size_t size) {
    char buf[4096] __attribute__((aligned(__alignof__(struct inotify_event))));
    int n = read(in, buf, sizeof buf), count = 0;
    out[0] = 0;
    if (n <= 0) return n;
    for (char *p = buf; p < buf + n; count++) {
        struct inotify_event *e = (void *)p;
        const char *letters = "rmawnOftcdDM";
        char k[20] = "", *q = k;
        for (int b = 0; b < 12; b++) if (e->mask & (1u << b)) *q++ = letters[b];
        if (e->mask & IN_IGNORED) *q++ = 'i';
        if (e->mask & IN_ISDIR) *q++ = '/';
        *q = 0;
        if (count < 8) cookies[count] = e->cookie;
        snprintf(out + strlen(out), size - strlen(out), "%s%d%s:%s", count ? " " : "", e->wd, k, e->len ? e->name : "");
        p += sizeof *e + e->len;
    }
    return count;
}

static void changes(void) {
    char got[512], want[512];
    int in = inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
    CHECK("inotify_init1(IN_NONBLOCK|IN_CLOEXEC)", in >= 0 && (fcntl(in, F_GETFD) & FD_CLOEXEC) && (fcntl(in, F_GETFL) & O_NONBLOCK));
    CHECK("inotify_init1 with a flag it does not know is EINVAL", inotify_init1(1) == -1 && errno == EINVAL);
    mkdir(at("w"), 0755);
    int wd = inotify_add_watch(in, at("w"), IN_CREATE | IN_DELETE | IN_MODIFY | IN_CLOSE_WRITE | IN_MOVED_FROM | IN_MOVED_TO);
    CHECK("inotify_add_watch on a directory; nothing yet: EAGAIN", wd > 0 && read(in, got, sizeof got) == -1 && errno == EAGAIN);
    CHECK("the same directory again is the same watch (IN_MASK_ADD)", inotify_add_watch(in, at("w"), IN_ATTRIB | IN_MASK_ADD) == wd);
    CHECK("IN_ONLYDIR on a file is ENOTDIR; nothing there ENOENT", (put("w0", "", 0644), inotify_add_watch(in, at("w0"), IN_MODIFY | IN_ONLYDIR)) == -1 && errno == ENOTDIR && inotify_add_watch(in, at("none"), IN_MODIFY) == -1 && errno == ENOENT);
    int fd = open(at("w/a"), O_WRONLY | O_CREAT, 0644);
    write(fd, "1", 1); write(fd, "2", 1); close(fd);
    snprintf(want, sizeof want, "%dc:a %dm:a %dw:a", wd, wd, wd);
    CHECK("create, two writes and close: three changes in one read, the second write merged, at once", events(in, got, sizeof got) == 3 && !strcmp(got, want));
    rename(at("w/a"), at("w/b"));
    snprintf(want, sizeof want, "%df:a %dt:b", wd, wd);
    CHECK("rename: IN_MOVED_FROM and IN_MOVED_TO with one cookie", events(in, got, sizeof got) == 2 && !strcmp(got, want) && cookies[0] && cookies[0] == cookies[1]);
    mkdir(at("w/sub"), 0755);
    chmod(at("w/b"), 0600);
    snprintf(want, sizeof want, "%dc/:sub %da:b", wd, wd);
    CHECK("mkdir is IN_CREATE|IN_ISDIR, chmod IN_ATTRIB", events(in, got, sizeof got) == 2 && !strcmp(got, want));
    int n = -1;
    put("w/xy", "", 0644);
    CHECK("FIONREAD: the bytes waiting (16 and the name, padded to 16)", ioctl(in, FIONREAD, &n) == 0 && n == 3 * 32);
    CHECK("a buffer too small for the next change is EINVAL", read(in, got, 20) == -1 && errno == EINVAL && events(in, got, sizeof got) == 3);
    struct pollfd pf = {in, POLLIN, 0};
    CHECK("poll: not ready with nothing waiting", poll(&pf, 1, 0) == 0);
    /* Waiting: poll, select and a blocking read wake when another process makes a change. */
    struct timespec t0, t1;
    clock_gettime(CLOCK_MONOTONIC, &t0);
    pid_t pid = fork();
    if (pid == 0) { usleep(50000); put("w/late", "", 0644); _exit(0); }
    int woke = poll(&pf, 1, 5000);
    clock_gettime(CLOCK_MONOTONIC, &t1);
    double ms = (t1.tv_sec - t0.tv_sec) * 1e3 + (t1.tv_nsec - t0.tv_nsec) / 1e6;
    waitpid(pid, NULL, 0);
    CHECK("poll wakes when another process makes a file", woke == 1 && (pf.revents & POLLIN) && ms >= 40 && ms < 3000 && events(in, got, sizeof got) == 3);
    fd_set r; FD_ZERO(&r); FD_SET(in, &r);
    struct timeval tv = {0, 0};
    put("w/s", "", 0644);
    CHECK("select sees it readable", select(in + 1, &r, NULL, NULL, &tv) == 1 && FD_ISSET(in, &r) && events(in, got, sizeof got) == 3);
    fcntl(in, F_SETFL, 0);
    if ((pid = fork()) == 0) { usleep(30000); rmdir(at("w/sub")); _exit(0); }
    snprintf(want, sizeof want, "%dd/:sub", wd);
    CHECK("a blocking read waits for the change", events(in, got, sizeof got) == 1 && !strcmp(got, want));
    waitpid(pid, NULL, 0);
    fcntl(in, F_SETFL, O_NONBLOCK);
    /* Inherited over fork: one queue, shared, as Linux's open file description. */
    put("w/f", "", 0644);
    if ((pid = fork()) == 0) _exit(events(in, got, sizeof got));
    int st;
    waitpid(pid, &st, 0);
    CHECK("a forked child reads from the same queue as its parent", WIFEXITED(st) && WEXITSTATUS(st) == 3 && read(in, got, sizeof got) == -1 && errno == EAGAIN);
    /* A watch on a file: IN_ONESHOT ends it after one change; inotify_rm_watch; IN_DELETE_SELF after the last close. */
    int one = inotify_add_watch(in, at("w/b"), IN_MODIFY | IN_ONESHOT);
    fd = open(at("w/b"), O_WRONLY);
    write(fd, "x", 1);
    events(in, got, sizeof got);
    write(fd, "y", 1);
    close(fd);
    snprintf(want, sizeof want, "%dm: %di:", one, one);
    CHECK("IN_ONESHOT: one change, then IN_IGNORED", strstr(got, want) != NULL && inotify_rm_watch(in, one) == -1 && errno == EINVAL);
    events(in, got, sizeof got);
    int self = inotify_add_watch(in, at("w/b"), IN_DELETE_SELF);
    int keep = open(at("w/b"), O_RDONLY);
    unlink(at("w/b"));
    events(in, got, sizeof got);
    int early = strstr(got, "D:") != NULL;
    close(keep);
    snprintf(want, sizeof want, "%dD: %di:", self, self);
    CHECK("IN_DELETE_SELF comes when the last name is gone and nothing has it open", !early && events(in, got, sizeof got) == 2 && !strcmp(got, want));
    snprintf(want, sizeof want, "%di:", wd);
    CHECK("inotify_rm_watch ends a watch with IN_IGNORED", inotify_rm_watch(in, wd) == 0 && events(in, got, sizeof got) == 1 && !strcmp(got, want));
    CHECK("a watch where nothing changes (/dev) is made and never reports", inotify_add_watch(in, "/dev", IN_CREATE) > 0 && read(in, got, sizeof got) == -1 && errno == EAGAIN);
    char path[64];
    snprintf(path, sizeof path, "/proc/self/fd/%d", in);
    ssize_t len = readlink(path, got, sizeof got - 1);
    CHECK("/proc/self/fd says anon_inode:inotify", len > 0 && (got[len] = 0, !strcmp(got, "anon_inode:inotify")));
    close(in);
}

/* A directory's own bits, the owner's: w and x to change its names, r to list it, x to go through it. */
static void dirperms(void) {
    struct stat st;
    int fd;
    mkdir(at("p"), 0755); put("p/f", "a", 0644); mkdir(at("p/sub"), 0755); put("p/sub/g", "g", 0644);
    chmod(at("p"), 0555);
    CHECK("access(W_OK) on a directory without w is EACCES; R_OK and X_OK allowed", access(at("p"), W_OK) == -1 && errno == EACCES && access(at("p"), R_OK | X_OK) == 0);
    CHECK("without w: create, mkdir, unlink, rmdir are EACCES", open(at("p/new"), O_WRONLY | O_CREAT, 0644) == -1 && errno == EACCES && mkdir(at("p/d2"), 0755) == -1 && errno == EACCES
        && unlink(at("p/f")) == -1 && errno == EACCES && (rmdir(at("p/sub")) == -1 && errno == EACCES));
    CHECK("without w: rename in, out and within, symlink and link are EACCES", rename(at("p/f"), at("p/g")) == -1 && errno == EACCES && rename(at("p/f"), at("out")) == -1 && errno == EACCES
        && rename(at("w0"), at("p/w0")) == -1 && errno == EACCES && symlink("f", at("p/l")) == -1 && errno == EACCES && link(at("p/f"), at("p/h")) == -1 && errno == EACCES);
    CHECK("without w: what is in it can still be read, written and changed below", (fd = open(at("p/f"), O_RDWR)) >= 0 && write(fd, "b", 1) == 1 && close(fd) == 0 && unlink(at("p/sub/g")) == 0);
    chmod(at("p"), 0300);
    CHECK("without r: listing is EACCES (access R_OK agrees), a name known still opens", opendir(at("p")) == NULL && errno == EACCES && access(at("p"), R_OK) == -1 && stat(at("p/f"), &st) == 0);
    chmod(at("p"), 0600);
    CHECK("without x: stat of the directory works, nothing through it does", stat(at("p"), &st) == 0 && stat(at("p/f"), &st) == -1 && errno == EACCES && open(at("p/f"), O_RDONLY) == -1 && errno == EACCES
        && stat(at("p/sub/x"), &st) == -1 && errno == EACCES && access(at("p/f"), F_OK) == -1 && errno == EACCES && access(at("p"), X_OK) == -1 && errno == EACCES);
    CHECK("without x: chdir and fchdir are EACCES", chdir(at("p")) == -1 && errno == EACCES && (fd = open(at("p"), O_RDONLY | O_DIRECTORY)) >= 0 && fchdir(fd) == -1 && errno == EACCES && close(fd) == 0);
    chmod(at("p"), 0755);
    CHECK("with its bits back, all of it works again", (fd = open(at("p/new"), O_WRONLY | O_CREAT, 0644)) >= 0 && close(fd) == 0 && unlink(at("p/new")) == 0 && rename(at("p/f"), at("p/f2")) == 0 && rmdir(at("p/sub")) == 0);
    /* O_PATH|O_NOFOLLOW on a symbolic link is a descriptor on the link itself (gnulib's lchmod, tar). */
    symlink("f2", at("p/sl"));
    char t[16];
    fd = open(at("p/sl"), O_PATH | O_NOFOLLOW | O_CLOEXEC);
    CHECK("O_PATH|O_NOFOLLOW opens a link itself: fstat is its lstat, readlinkat(fd, \"\") its target, read EBADF", fd >= 0 && fstat(fd, &st) == 0 && S_ISLNK(st.st_mode)
        && readlinkat(fd, "", t, sizeof t) == 2 && !memcmp(t, "f2", 2) && read(fd, t, 1) == -1 && errno == EBADF);
    close(fd);
    fd = open(at("p/f2"), O_PATH | O_NOFOLLOW);
    CHECK("... on a file it is the file, and readlinkat(fd, \"\") is EINVAL", fd >= 0 && fstat(fd, &st) == 0 && S_ISREG(st.st_mode) && readlinkat(fd, "", t, sizeof t) == -1 && errno == EINVAL);
    close(fd);
}

/* The kernel's leftovers: a signal's sender, sigqueue to another process, SA_NOCLDWAIT, background reads and writes at a terminal. */
static void kernel_leftovers(void) {
    struct sigaction sa = {0};
    sa.sa_sigaction = on_info; sa.sa_flags = SA_SIGINFO;
    sigaction(SIGUSR1, &sa, NULL); sigaction(SIGUSR2, &sa, NULL);
    hits[SIGUSR1] = hits[SIGUSR2] = 0;
    pid_t pid = fork();
    if (pid == 0) { kill(getppid(), SIGUSR1); _exit(0); }
    waitpid(pid, NULL, 0);
    CHECK("siginfo of a signal from another process: SI_USER, its pid, uid 1000", hits[SIGUSR1] == 1 && last.si_code == SI_USER && last.si_pid == pid && last.si_uid == 1000);
    if ((pid = fork()) == 0) { sigqueue(getppid(), SIGUSR2, (union sigval){.sival_int = 42}); _exit(0); }
    waitpid(pid, NULL, 0);
    CHECK("sigqueue to another process carries its value: SI_QUEUE", hits[SIGUSR2] == 1 && last.si_code == SI_QUEUE && last.si_pid == pid && last.si_value.sival_int == 42);
    signal(SIGUSR1, SIG_DFL); signal(SIGUSR2, SIG_DFL);
    /* SA_NOCLDWAIT: no zombie, wait is ECHILD once the child has ended, and the handler still runs. */
    struct sigaction ch = {0};
    ch.sa_handler = on; ch.sa_flags = SA_NOCLDWAIT | SA_RESTART;
    sigaction(SIGCHLD, &ch, NULL);
    hits[SIGCHLD] = 0;
    if ((pid = fork()) == 0) _exit(3);
    CHECK("SA_NOCLDWAIT: waitpid gives ECHILD, SIGCHLD's handler still runs", waitpid(pid, NULL, 0) == -1 && errno == ECHILD && (usleep(1000), hits[SIGCHLD] >= 1));
    signal(SIGCHLD, SIG_DFL);
    if ((pid = fork()) == 0) _exit(4);
    int st;
    CHECK("... and without it a child is waited for again", waitpid(pid, &st, 0) == pid && WEXITSTATUS(st) == 4);
    /* Job control on a pseudo-terminal: a session leader with its group in the foreground, and a background group. */
    int m, sl;
    if (openpty(&m, &sl, NULL, NULL, NULL) != 0) { CHECK("openpty for job control", 0); return; }
    if ((pid = fork()) == 0) {
        setsid(); ioctl(sl, TIOCSCTTY, 0); tcsetpgrp(sl, getpid());
        int result = 0;
        for (int n = 0; n < 4; n++) {
            if (n == 2) { struct termios t; tcgetattr(sl, &t); t.c_lflag |= TOSTOP; tcsetattr(sl, TCSANOW, &t); }
            pid_t b = fork();
            if (b == 0) {
                setpgid(0, 0);
                if (n == 1) signal(SIGTTIN, SIG_IGN);
                if (n == 3) signal(SIGTTOU, SIG_IGN);
                char c;
                ssize_t r = n < 2 ? read(sl, &c, 1) : write(sl, "x", 1);
                _exit(r == -1 && errno == EIO ? 10 : r == 1 ? 11 : 12);
            }
            int w;
            usleep(20000);
            pid_t got = waitpid(b, &w, WUNTRACED);
            int stopped = got == b && WIFSTOPPED(w) ? WSTOPSIG(w) : 0;
            if (stopped) { kill(b, SIGKILL); waitpid(b, &w, 0); }
            /* 0: stopped by SIGTTIN; 1: EIO; 2: stopped by SIGTTOU; 3: written */
            int want_ok = n == 0 ? stopped == SIGTTIN : n == 1 ? (!stopped && WEXITSTATUS(w) == 10) : n == 2 ? stopped == SIGTTOU : (!stopped && WEXITSTATUS(w) == 11);
            if (want_ok) result |= 1 << n;
        }
        _exit(result);
    }
    waitpid(pid, &st, 0);
    int r = WIFEXITED(st) ? WEXITSTATUS(st) : 0;
    CHECK("a background read of the terminal stops with SIGTTIN", r & 1);
    CHECK("... is EIO when SIGTTIN is ignored", r & 2);
    CHECK("a background write with TOSTOP stops with SIGTTOU", r & 4);
    CHECK("... and is written when SIGTTOU is ignored", r & 8);
    close(m); close(sl);
}

/* Named semaphores: the system's, so a forked
   child and an exec'ed program reach the same count. */
static const char *self;
static void semaphores(void) {
    int v = -1;
    sem_unlink("/sweep-sem");
    sem_t *s = sem_open("/sweep-sem", O_CREAT | O_EXCL, 0600, 2);
    CHECK("sem_open O_CREAT|O_EXCL makes one, holding its value", s != SEM_FAILED && sem_getvalue(s, &v) == 0 && v == 2);
    CHECK("sem_open O_EXCL of one there is: EEXIST", sem_open("/sweep-sem", O_CREAT | O_EXCL, 0600, 0) == SEM_FAILED && errno == EEXIST);
    CHECK("sem_open of none: ENOENT; a name with a slash in it: EINVAL", sem_open("/no-such-sem", 0) == SEM_FAILED && errno == ENOENT
          && sem_open("/a/b", O_CREAT, 0600, 0) == SEM_FAILED && errno == EINVAL);
    sem_t *again = sem_open("sweep-sem", 0);
    CHECK("a second sem_open of the same one gives the same sem_t", again == s);
    sem_close(again);
    CHECK("sem_trywait takes while there are some, then EAGAIN", sem_trywait(s) == 0 && sem_trywait(s) == 0 && sem_trywait(s) == -1 && errno == EAGAIN);
    struct timespec ts, t0, t1;
    clock_gettime(CLOCK_MONOTONIC, &t0);
    clock_gettime(CLOCK_REALTIME, &ts);
    ts.tv_nsec += 150 * 1000000;
    if (ts.tv_nsec >= 1000000000) { ts.tv_sec++; ts.tv_nsec -= 1000000000; }
    int r = sem_timedwait(s, &ts);
    clock_gettime(CLOCK_MONOTONIC, &t1);
    long ms = (t1.tv_sec - t0.tv_sec) * 1000 + (t1.tv_nsec - t0.tv_nsec) / 1000000;
    CHECK("sem_timedwait waits until its time, then ETIMEDOUT", r == -1 && errno == ETIMEDOUT && ms >= 140 && ms < 2000);
    ts.tv_nsec = 1000000000;
    CHECK("sem_timedwait with a bad time when it would wait: EINVAL", sem_timedwait(s, &ts) == -1 && errno == EINVAL);
    /* A forked child has the same semaphore: it waits, the parent posts, the child takes it and posts back twice. */
    pid_t pid = fork();
    if (pid == 0) {
        if (sem_wait(s) != 0) _exit(1);
        sem_post(s);
        sem_post(s);
        _exit(0);
    }
    usleep(100 * 1000);
    sem_getvalue(s, &v);
    int waited = v == 0;
    sem_post(s);
    int st = -1;
    waitpid(pid, &st, 0);
    CHECK("a forked child shares the count: it waits for the parent's post, and its posts are the parent's", waited && WIFEXITED(st) && WEXITSTATUS(st) == 0
          && sem_getvalue(s, &v) == 0 && v == 2);
    /* An exec'ed program (this one again) reaches it by its name, as Python's spawned children do. */
    pid = fork();
    if (pid == 0) {
        execl(self, self, "--sem-child", (char *)0);
        _exit(127);
    }
    waitpid(pid, &st, 0);
    CHECK("an exec'ed program opens it by name and posts", WIFEXITED(st) && WEXITSTATUS(st) == 0 && sem_getvalue(s, &v) == 0 && v == 3);
    sem_trywait(s);
    /* A signal ends a wait with EINTR, SA_RESTART or not. */
    sem_trywait(s); sem_trywait(s);
    struct sigaction sa = { .sa_handler = on, .sa_flags = SA_RESTART };
    sigaction(SIGALRM, &sa, 0);
    hits[SIGALRM] = 0;
    struct itimerval it = { .it_value = { 0, 100 * 1000 } };
    setitimer(ITIMER_REAL, &it, 0);
    r = sem_wait(s);
    CHECK("a signal ends sem_wait with EINTR, even with SA_RESTART", r == -1 && errno == EINTR && hits[SIGALRM] == 1);
    signal(SIGALRM, SIG_DFL);
    /* Unlinked, it lives on for those who have it, and the name is free for another. */
    CHECK("sem_unlink takes the name; the open one still works", sem_unlink("/sweep-sem") == 0 && sem_post(s) == 0 && sem_getvalue(s, &v) == 0 && v == 1
          && sem_open("/sweep-sem", 0) == SEM_FAILED && errno == ENOENT);
    sem_t *other = sem_open("/sweep-sem", O_CREAT, 0600, 0);
    CHECK("a new one by the same name is another", other != SEM_FAILED && other != s && sem_getvalue(other, &v) == 0 && v == 0);
    CHECK("sem_close; a second unlink: ENOENT", sem_close(s) == 0 && sem_close(other) == 0 && sem_unlink("/sweep-sem") == 0
          && sem_unlink("/sweep-sem") == -1 && errno == ENOENT);
    /* An unnamed semaphore works within the process, as before. */
    sem_t u;
    CHECK("sem_init, post, trywait in the process (pshared or not)", sem_init(&u, 1, 0) == 0 && sem_post(&u) == 0 && sem_trywait(&u) == 0 && sem_trywait(&u) == -1 && errno == EAGAIN);
}

static void epolls(void) {
    int a[2], b[2], sv[2];
    pipe(a); pipe(b); socketpair(AF_UNIX, SOCK_STREAM, 0, sv);
    int ep = epoll_create1(EPOLL_CLOEXEC);
    CHECK("epoll_create1 gives a descriptor, close-on-exec", ep >= 0 && (fcntl(ep, F_GETFD) & FD_CLOEXEC));
    struct epoll_event ev = {.events = EPOLLIN, .data.u64 = 0x1122334455667788ull}, out[8];
    CHECK("epoll_ctl ADD a pipe", epoll_ctl(ep, EPOLL_CTL_ADD, a[0], &ev) == 0);
    errno = 0;
    CHECK("ADD again: EEXIST", epoll_ctl(ep, EPOLL_CTL_ADD, a[0], &ev) == -1 && errno == EEXIST);
    put("epoll-file", "x", 0600);
    int file = open(at("epoll-file"), O_RDONLY);
    errno = 0;
    CHECK("a regular file: EPERM", epoll_ctl(ep, EPOLL_CTL_ADD, file, &ev) == -1 && errno == EPERM);
    close(file);
    errno = 0;
    CHECK("MOD of one not there: ENOENT", epoll_ctl(ep, EPOLL_CTL_MOD, b[0], &ev) == -1 && errno == ENOENT);
    errno = 0;
    CHECK("itself: EINVAL", epoll_ctl(ep, EPOLL_CTL_ADD, ep, &ev) == -1 && errno == EINVAL);
    CHECK("nothing ready: 0 after the timeout", epoll_wait(ep, out, 8, 30) == 0);
    pid_t k = later(a[1], -1, 20, 1);
    int n = epoll_wait(ep, out, 8, 5000);
    CHECK("woken when written, with its data (level-triggered)", n == 1 && out[0].events == EPOLLIN && out[0].data.u64 == 0x1122334455667788ull);
    waitpid(k, 0, 0);
    CHECK("... and again while it stays ready", epoll_wait(ep, out, 8, 0) == 1);
    /* Edge-triggered: once, then not until drained (EAGAIN) and written again. */
    ev = (struct epoll_event){.events = EPOLLIN | EPOLLET, .data.fd = sv[0]};
    epoll_ctl(ep, EPOLL_CTL_ADD, sv[0], &ev);
    epoll_ctl(ep, EPOLL_CTL_DEL, a[0], 0);
    fcntl(sv[0], F_SETFL, O_NONBLOCK);
    write(sv[1], "ab", 2);
    CHECK("EPOLLET: reported once", epoll_wait(ep, out, 8, 1000) == 1 && out[0].data.fd == sv[0]);
    CHECK("EPOLLET: not again while not drained", epoll_wait(ep, out, 8, 30) == 0);
    char buf[16];
    while (read(sv[0], buf, sizeof buf) > 0) {}
    write(sv[1], "c", 1);
    CHECK("EPOLLET: again once drained (EAGAIN) and written", epoll_wait(ep, out, 8, 1000) == 1);
    while (read(sv[0], buf, sizeof buf) > 0) {}
    /* One-shot: once, then not until MOD. */
    ev = (struct epoll_event){.events = EPOLLOUT | EPOLLONESHOT, .data.fd = b[1]};
    epoll_ctl(ep, EPOLL_CTL_ADD, b[1], &ev);
    CHECK("EPOLLONESHOT: a writable pipe reported once", epoll_wait(ep, out, 8, 1000) == 1 && out[0].events == EPOLLOUT && out[0].data.fd == b[1]);
    CHECK("EPOLLONESHOT: not again", epoll_wait(ep, out, 8, 0) == 0);
    epoll_ctl(ep, EPOLL_CTL_MOD, b[1], &ev);
    CHECK("EPOLLONESHOT: again after MOD", epoll_wait(ep, out, 8, 0) == 1);
    epoll_ctl(ep, EPOLL_CTL_DEL, b[1], 0);
    /* An epoll descriptor in poll, and in another epoll. */
    ev = (struct epoll_event){.events = EPOLLIN, .data.fd = b[0]};
    epoll_ctl(ep, EPOLL_CTL_ADD, b[0], &ev);
    struct pollfd pe = {ep, POLLIN, 0};
    CHECK("an idle epoll in poll: not ready", poll(&pe, 1, 0) == 0);
    k = later(b[1], -1, 20, 1);
    CHECK("an epoll in poll wakes when what it watches is written", poll(&pe, 1, 5000) == 1 && pe.revents == POLLIN);
    waitpid(k, 0, 0);
    int outer = epoll_create1(0);
    ev = (struct epoll_event){.events = EPOLLIN, .data.u32 = 77};
    CHECK("an epoll in another", epoll_ctl(outer, EPOLL_CTL_ADD, ep, &ev) == 0 && epoll_wait(outer, out, 8, 1000) == 1 && out[0].data.u32 == 77);
    errno = 0;
    CHECK("... but not the other way round: ELOOP", epoll_ctl(ep, EPOLL_CTL_ADD, outer, &ev) == -1 && errno == ELOOP);
    close(outer);
    read(b[0], buf, sizeof buf);
    /* fork: the child has the same interest list. */
    k = fork();
    if (k == 0) {
        struct epoll_event got[2];
        _exit(epoll_wait(ep, got, 2, 5000) == 1 && got[0].data.fd == b[0] ? 0 : 1);
    }
    usleep(20000); write(b[1], "f", 1);
    int st = -1; waitpid(k, &st, 0);
    CHECK("a forked child waits on the parent's interest list", WIFEXITED(st) && WEXITSTATUS(st) == 0);
    read(b[0], buf, sizeof buf);
    /* A descriptor closed goes from the list; dup shares the instance. */
    int ep2 = dup(ep);
    write(b[1], "g", 1);
    CHECK("a dup of the epoll waits on the same list", epoll_wait(ep2, out, 8, 0) == 1);
    close(b[0]);
    CHECK("a watched descriptor closed is let go", epoll_wait(ep, out, 8, 0) == 0);
    pipe(b);
    errno = 0;
    CHECK("... and its number may be added again", epoll_ctl(ep, EPOLL_CTL_ADD, b[0], &ev) == 0);
    close(ep2);
    /* epoll_pwait: the mask is in force during the wait. */
    sigset_t block, empty; sigemptyset(&block); sigaddset(&block, SIGUSR1); sigemptyset(&empty);
    sigprocmask(SIG_BLOCK, &block, 0); signal(SIGUSR1, on); hits[SIGUSR1] = 0;
    pid_t me = getpid(); k = fork();
    if (k == 0) { usleep(20000); kill(me, SIGUSR1); _exit(0); }
    errno = 0;
    CHECK("epoll_pwait with a mask: the blocked signal is let in (EINTR, handler ran)", epoll_pwait(ep, out, 8, 5000, &empty) == -1 && errno == EINTR && hits[SIGUSR1] == 1);
    waitpid(k, 0, 0); sigprocmask(SIG_UNBLOCK, &block, 0);
    close(ep); close(a[0]); close(a[1]); close(b[0]); close(b[1]); close(sv[0]); close(sv[1]);
}

int main(int argc, char **argv) {
    if (argc < 2) return 2;
    if (!strcmp(argv[1], "--sem-child")) {
        sem_t *s = sem_open("/sweep-sem", 0);
        return s != SEM_FAILED && sem_post(s) == 0 && sem_close(s) == 0 ? 0 : 1;
    }
    self = argv[0];
    snprintf(dir, sizeof dir, "%s", argv[1]);
    files();
    pipes();
    limits();
    waiting();
    signals();
    identity();
    waits();
    sockets();
    unix_sockets();
    ptys();
    links();
    locks();
    maps();
    changes();
    dirperms();
    kernel_leftovers();
    semaphores();
    epolls();
    printf(failures ? "sweeptest: %d failed\n" : "sweeptest: all passed\n", failures);
    return failures ? 1 : 0;
}
