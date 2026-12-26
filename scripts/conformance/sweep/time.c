#include "probe.h"
#include <sys/time.h>
#include <sys/times.h>
#include <sys/resource.h>
#include <sys/timerfd.h>
#include <sys/eventfd.h>
#include <sys/epoll.h>
#include <sys/inotify.h>
#include <sys/signalfd.h>
#include <sys/timex.h>
#include <sys/select.h>
#include <poll.h>
#include <stdint.h>
#include <pthread.h>

static long long ms(struct timespec a, struct timespec b) { return (b.tv_sec - a.tv_sec) * 1000LL + (b.tv_nsec - a.tv_nsec) / 1000000; }
static volatile int got; static void h1(int s) { got++; }
volatile int hrt_got, hrt_code, hrt_over, hrt_val;
void hrt(int s, siginfo_t *si, void *c) { hrt_got++; hrt_code = si->si_code; hrt_over = si->si_overrun; hrt_val = si->si_value.sival_int; }

int main(void) {
  struct timespec a, b, res; int r;
  AREA("time");
  static const struct { int id; const char *name; } clocks[] = {{CLOCK_REALTIME, "REALTIME"}, {CLOCK_MONOTONIC, "MONOTONIC"}, {CLOCK_PROCESS_CPUTIME_ID, "PROCESS_CPUTIME"}, {CLOCK_THREAD_CPUTIME_ID, "THREAD_CPUTIME"}, {CLOCK_MONOTONIC_RAW, "MONOTONIC_RAW"}, {CLOCK_REALTIME_COARSE, "REALTIME_COARSE"}, {CLOCK_MONOTONIC_COARSE, "MONOTONIC_COARSE"}, {CLOCK_BOOTTIME, "BOOTTIME"}, {CLOCK_REALTIME_ALARM, "REALTIME_ALARM"}, {CLOCK_BOOTTIME_ALARM, "BOOTTIME_ALARM"}, {CLOCK_TAI, "TAI"}};
  for (unsigned i = 0; i < sizeof clocks / sizeof *clocks; i++) { char nm[48]; snprintf(nm, sizeof nm, "clock_gettime-%s", clocks[i].name); r = clock_gettime(clocks[i].id, &a); PROBE(nm, r == 0, "r %d errno %d", r, errno);
    snprintf(nm, sizeof nm, "clock_getres-%s", clocks[i].name); r = clock_getres(clocks[i].id, &res); PROBE(nm, r == 0 && res.tv_sec == 0 && res.tv_nsec > 0, "r %d errno %d res %lld.%09ld", r, errno, (long long)res.tv_sec, res.tv_nsec); }
  r = clock_gettime(99, &a); PROBE("clock_gettime-bad-id-EINVAL", r < 0 && errno == EINVAL, "r %d errno %d", r, errno);
  clock_gettime(CLOCK_REALTIME, &a); PROBE("realtime-is-this-century", a.tv_sec > 1700000000 && a.tv_sec < 2300000000LL, "%lld", (long long)a.tv_sec);
  clock_gettime(CLOCK_REALTIME_ALARM, &b); PROBE("realtime-alarm-is-the-time-of-day", b.tv_sec - a.tv_sec >= 0 && b.tv_sec - a.tv_sec < 2, "%lld against %lld", (long long)b.tv_sec, (long long)a.tv_sec);
  clock_gettime(CLOCK_MONOTONIC, &a); clock_gettime(CLOCK_BOOTTIME, &b); PROBE("boottime-not-behind-monotonic", ms(a, b) >= 0, "boot time %lld ms ahead", ms(a, b));
  clock_gettime(CLOCK_MONOTONIC, &a); usleep(20000); clock_gettime(CLOCK_MONOTONIC, &b); PROBE("monotonic-advances-over-usleep", ms(a, b) >= 19 && ms(a, b) < 200, "%lld ms for 20", ms(a, b));
  long long worst = 0; struct timespec p; clock_gettime(CLOCK_MONOTONIC, &p); for (int i = 0; i < 10000; i++) { clock_gettime(CLOCK_MONOTONIC, &b); long long d = (b.tv_sec - p.tv_sec) * 1000000000LL + (b.tv_nsec - p.tv_nsec); if (d < worst) worst = d; p = b; } PROBE("monotonic-never-goes-back", worst >= 0, "went back %lld ns", worst);
  struct timeval tv; r = gettimeofday(&tv, 0); PROBE("gettimeofday", r == 0 && tv.tv_sec > 1700000000, "r %d", r);
  r = settimeofday(&tv, 0); PROBE("settimeofday-EPERM", r < 0 && errno == EPERM, "r %d errno %d", r, errno);
  r = clock_settime(CLOCK_REALTIME, &a); PROBE("clock_settime-EPERM", r < 0 && errno == EPERM, "r %d errno %d", r, errno);
  struct timex tx; memset(&tx, 0, sizeof tx); r = adjtimex(&tx); NOTE("adjtimex", "returned %d errno %d", r, errno);
  /* sleeping */
  clock_gettime(CLOCK_MONOTONIC, &a); struct timespec rq = {0, 30000000}; r = nanosleep(&rq, 0); clock_gettime(CLOCK_MONOTONIC, &b); PROBE("nanosleep-30ms", r == 0 && ms(a, b) >= 29 && ms(a, b) < 150, "r %d took %lld ms", r, ms(a, b));
  clock_gettime(CLOCK_MONOTONIC, &a); rq = a; rq.tv_nsec += 40000000; if (rq.tv_nsec >= 1000000000) { rq.tv_sec++; rq.tv_nsec -= 1000000000; }
  r = clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &rq, 0); clock_gettime(CLOCK_MONOTONIC, &b); PROBE("clock_nanosleep-ABSTIME-monotonic", r == 0 && ms(a, b) >= 39 && ms(a, b) < 150, "r %d took %lld ms", r, ms(a, b));
  clock_gettime(CLOCK_REALTIME, &a); rq = a; rq.tv_nsec += 40000000; if (rq.tv_nsec >= 1000000000) { rq.tv_sec++; rq.tv_nsec -= 1000000000; }
  r = clock_nanosleep(CLOCK_REALTIME, TIMER_ABSTIME, &rq, 0); clock_gettime(CLOCK_REALTIME, &b); PROBE("clock_nanosleep-ABSTIME-realtime", r == 0 && ms(a, b) >= 39 && ms(a, b) < 150, "r %d took %lld ms", r, ms(a, b));
  rq.tv_sec = 0; rq.tv_nsec = -1; r = nanosleep(&rq, 0); PROBE("nanosleep-negative-EINVAL", r < 0 && errno == EINVAL, "r %d errno %d", r, errno);
  clock_gettime(CLOCK_MONOTONIC, &a); usleep(1000); clock_gettime(CLOCK_MONOTONIC, &b); NOTE("usleep-1ms-took", "%lld ms", ms(a, b));
  clock_gettime(CLOCK_MONOTONIC, &a); sleep(1); clock_gettime(CLOCK_MONOTONIC, &b); PROBE("sleep-1s", ms(a, b) >= 990 && ms(a, b) < 1300, "took %lld ms", ms(a, b));
  /* CPU time */
  { struct timespec c0, c1; clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &c0); volatile double x = 0; for (long i = 0; i < 3000000; i++) x += i * 0.5; clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &c1);
    PROBE("cputime-advances-while-computing", ms(c0, c1) >= 1, "%lld ms", ms(c0, c1)); struct tms t; clock_t c = times(&t); PROBE("times", c != (clock_t)-1 && t.tms_utime > 0, "c %ld utime %ld", (long)c, (long)t.tms_utime);
    struct rusage ru; r = getrusage(RUSAGE_SELF, &ru); PROBE("getrusage-utime", r == 0 && (ru.ru_utime.tv_sec || ru.ru_utime.tv_usec), "r %d", r); PROBE("clock()", clock() > 0, "%ld", (long)clock()); }
  /* timers and descriptors Linux has */
  { timer_t t; struct sigevent se; memset(&se, 0, sizeof se); se.sigev_notify = SIGEV_SIGNAL; se.sigev_signo = SIGUSR1; signal(SIGUSR1, h1); r = timer_create(CLOCK_MONOTONIC, &se, &t);
    PROBE("timer_create-SIGEV_SIGNAL", r == 0, "r %d errno %d", r, errno);
    if (r == 0) { struct itimerspec its = {{0, 0}, {0, 50000000}}; got = 0; r = timer_settime(t, 0, &its, 0); usleep(150000); PROBE("timer_settime-fires", r == 0 && got == 1, "r %d got %d", r, got); timer_delete(t); } }
  { int fd = timerfd_create(CLOCK_MONOTONIC, 0); PROBE("timerfd_create", fd >= 0, "fd %d errno %d", fd, errno); if (fd >= 0) close(fd); }
  { int fd = eventfd(0, 0); PROBE("eventfd", fd >= 0, "fd %d errno %d", fd, errno); if (fd >= 0) { uint64_t v = 5; write(fd, &v, 8); v = 0; read(fd, &v, 8); PROBE("eventfd-roundtrip", v == 5, "v %llu", (unsigned long long)v); close(fd); } }
  { int fd = epoll_create1(0); PROBE("epoll_create1", fd >= 0, "fd %d errno %d", fd, errno); if (fd >= 0) close(fd); }
  { int fd = inotify_init1(0); PROBE("inotify_init1", fd >= 0, "fd %d errno %d", fd, errno); if (fd >= 0) close(fd); }
  { sigset_t m; sigemptyset(&m); sigaddset(&m, SIGUSR2); int fd = signalfd(-1, &m, 0); PROBE("signalfd", fd >= 0, "fd %d errno %d", fd, errno); if (fd >= 0) close(fd); }
  /* eventfd, timerfd and signalfd in use: poll, select, epoll, fork, close-on-exec */
  { int fd = eventfd(0, EFD_NONBLOCK | EFD_SEMAPHORE | EFD_CLOEXEC); uint64_t v = 0; r = read(fd, &v, 8); PROBE("eventfd-nonblock-EAGAIN", r < 0 && errno == EAGAIN, "r %d errno %d", r, errno);
    PROBE("eventfd-cloexec", fd >= 0 && (fcntl(fd, F_GETFD) & FD_CLOEXEC), "fd %d", fd);
    v = 2; write(fd, &v, 8); uint64_t a1 = 0, a2 = 0; read(fd, &a1, 8); read(fd, &a2, 8); r = read(fd, &v, 8); PROBE("eventfd-semaphore", a1 == 1 && a2 == 1 && r < 0 && errno == EAGAIN, "%llu %llu r %d", (unsigned long long)a1, (unsigned long long)a2, r);
    struct pollfd pf = {fd, POLLIN | POLLOUT, 0}; r = poll(&pf, 1, 0); PROBE("eventfd-poll-writable-not-readable", r == 1 && pf.revents == POLLOUT, "r %d revents %x", r, pf.revents);
    char link[64] = "", path[48]; snprintf(path, sizeof path, "/proc/self/fd/%d", fd); readlink(path, link, sizeof link - 1); PROBE("eventfd-proc-fd", strcmp(link, "anon_inode:[eventfd]") == 0, "%s", link);
    v = 0xffffffffffffffffULL; r = write(fd, &v, 8); PROBE("eventfd-write-max-EINVAL", r < 0 && errno == EINVAL, "r %d errno %d", r, errno);
    v = 0xfffffffffffffffeULL; write(fd, &v, 8); v = 1; r = write(fd, &v, 8); PROBE("eventfd-nonblock-overflow-EAGAIN", r < 0 && errno == EAGAIN, "r %d errno %d", r, errno); close(fd); }
  { int fd = eventfd(0, EFD_NONBLOCK); uint64_t two[2] = {3, 4}, v = 0; r = write(fd, two, 16); read(fd, &v, 8); PROBE("eventfd-write-16-adds-one", r == 8 && v == 3, "r %d count %llu", r, (unsigned long long)v); close(fd); }
  { int fd = eventfd(0, 0); pid_t p = fork(); if (p == 0) { usleep(30000); uint64_t v = 7; write(fd, &v, 8); _exit(0); }
    uint64_t v = 0; r = read(fd, &v, 8); waitpid(p, 0, 0); PROBE("eventfd-across-fork", r == 8 && v == 7, "r %d v %llu", r, (unsigned long long)v); close(fd); }
  { int fd = timerfd_create(CLOCK_MONOTONIC, TFD_NONBLOCK); struct itimerspec its = {{0, 20000000}, {0, 20000000}}, cur; uint64_t n = 0;
    r = timerfd_settime(fd, 0, &its, 0); usleep(110000); read(fd, &n, 8); PROBE("timerfd-interval-count", r == 0 && n >= 3 && n <= 7, "r %d count %llu", r, (unsigned long long)n);
    r = timerfd_gettime(fd, &cur); PROBE("timerfd_gettime", r == 0 && cur.it_interval.tv_nsec == 20000000 && cur.it_value.tv_sec == 0 && cur.it_value.tv_nsec > 0 && cur.it_value.tv_nsec <= 20000000, "r %d interval %ld value %ld", r, cur.it_interval.tv_nsec, cur.it_value.tv_nsec);
    struct itimerspec once = {{0, 0}, {0, 30000000}}; timerfd_settime(fd, 0, &once, 0); r = read(fd, &n, 8); int e = errno; int ep = epoll_create1(0); struct epoll_event ev = {EPOLLIN, {.fd = fd}}, out; epoll_ctl(ep, EPOLL_CTL_ADD, fd, &ev);
    clock_gettime(CLOCK_MONOTONIC, &a); int k = epoll_wait(ep, &out, 1, 1000); clock_gettime(CLOCK_MONOTONIC, &b);
    PROBE("timerfd-epoll", r < 0 && e == EAGAIN && k == 1 && out.data.fd == fd && ms(a, b) < 300, "r %d errno %d k %d took %lld ms", r, e, k, ms(a, b));
    struct itimerspec off = {{0, 0}, {0, 0}}; timerfd_settime(fd, 0, &its, 0); timerfd_settime(fd, 0, &off, &cur); struct pollfd pf = {fd, POLLIN, 0}; k = poll(&pf, 1, 60);
    PROBE("timerfd-disarm", k == 0 && cur.it_interval.tv_nsec == 20000000, "poll %d old interval %ld", k, cur.it_interval.tv_nsec); close(ep); close(fd);
    fd = timerfd_create(CLOCK_REALTIME, 0); clock_gettime(CLOCK_REALTIME, &a); its.it_interval.tv_nsec = 0; its.it_value = a; its.it_value.tv_nsec += 30000000; if (its.it_value.tv_nsec >= 1000000000) { its.it_value.tv_sec++; its.it_value.tv_nsec -= 1000000000; }
    r = timerfd_settime(fd, TFD_TIMER_ABSTIME, &its, 0); n = 0; read(fd, &n, 8); clock_gettime(CLOCK_REALTIME, &b); PROBE("timerfd-abstime-realtime", r == 0 && n == 1 && ms(a, b) >= 25 && ms(a, b) < 200, "r %d n %llu took %lld ms", r, (unsigned long long)n, ms(a, b));
    r = write(fd, &n, 8); PROBE("timerfd-write-EINVAL", r < 0 && errno == EINVAL, "r %d errno %d", r, errno); close(fd); }
  { sigset_t m, old; sigemptyset(&m); sigaddset(&m, SIGUSR2); sigprocmask(SIG_BLOCK, &m, &old); int sfd = signalfd(-1, &m, SFD_NONBLOCK); struct signalfd_siginfo si; memset(&si, 0, sizeof si);
    r = read(sfd, &si, sizeof si); PROBE("signalfd-nonblock-EAGAIN", r < 0 && errno == EAGAIN, "r %d errno %d", r, errno);
    pid_t parent = getpid(), p = fork(); if (p == 0) { usleep(30000); kill(parent, SIGUSR2); _exit(0); }
    struct pollfd pf = {sfd, POLLIN, 0}; clock_gettime(CLOCK_MONOTONIC, &a); int k = poll(&pf, 1, 2000); clock_gettime(CLOCK_MONOTONIC, &b); waitpid(p, 0, 0);
    PROBE("signalfd-poll-wakes", k == 1 && (pf.revents & POLLIN) && ms(a, b) < 1000, "k %d revents %x took %lld ms", k, pf.revents, ms(a, b));
    r = read(sfd, &si, sizeof si); PROBE("signalfd-read-siginfo", r == sizeof si && si.ssi_signo == SIGUSR2 && si.ssi_pid == (uint32_t)p && si.ssi_code == SI_USER, "r %d signo %u pid %u code %d", r, si.ssi_signo, si.ssi_pid, si.ssi_code);
    int pp[2]; pipe(pp); p = fork(); if (p == 0) { usleep(30000); kill(parent, SIGUSR2); _exit(0); }
    struct pollfd two[2] = {{pp[0], POLLIN, 0}, {sfd, POLLIN, 0}}; clock_gettime(CLOCK_MONOTONIC, &a); k = poll(two, 2, 2000); clock_gettime(CLOCK_MONOTONIC, &b); waitpid(p, 0, 0);
    PROBE("signalfd-poll-beside-pipe", k == 1 && (two[1].revents & POLLIN) && !two[0].revents && ms(a, b) < 1000, "k %d revents %x %x took %lld ms", k, two[0].revents, two[1].revents, ms(a, b));
    read(sfd, &si, sizeof si); raise(SIGUSR2); fd_set rs; FD_ZERO(&rs); FD_SET(sfd, &rs); struct timeval z = {0, 0}; k = select(sfd + 1, &rs, 0, 0, &z);
    PROBE("signalfd-select", k == 1 && FD_ISSET(sfd, &rs), "k %d", k);
    int ep = epoll_create1(0); struct epoll_event ev = {EPOLLIN, {.fd = sfd}}, out; epoll_ctl(ep, EPOLL_CTL_ADD, sfd, &ev); k = epoll_wait(ep, &out, 1, 0);
    PROBE("signalfd-epoll", k == 1 && out.data.fd == sfd, "k %d", k); read(sfd, &si, sizeof si); k = epoll_wait(ep, &out, 1, 0); PROBE("signalfd-epoll-empty-after-read", k == 0, "k %d", k);
    sigset_t pend; sigpending(&pend); PROBE("signalfd-read-takes-it", !sigismember(&pend, SIGUSR2), "still pending");
    char link[64] = "", path[48]; snprintf(path, sizeof path, "/proc/self/fd/%d", sfd); readlink(path, link, sizeof link - 1); PROBE("signalfd-proc-fd", strcmp(link, "anon_inode:[signalfd]") == 0, "%s", link);
    close(ep); close(pp[0]); close(pp[1]); close(sfd); sigprocmask(SIG_SETMASK, &old, 0); }
  /* TZ */
  { setenv("TZ", "UTC", 1); tzset(); time_t t = 86400 * 365; struct tm tm; localtime_r(&t, &tm); PROBE("TZ-UTC", tm.tm_hour == 0 && tm.tm_year == 71, "hour %d year %d", tm.tm_hour, tm.tm_year);
    setenv("TZ", "EST5EDT", 1); tzset(); localtime_r(&t, &tm); PROBE("TZ-posix-rule", tm.tm_hour == 19, "hour %d", tm.tm_hour);
    setenv("TZ", "Europe/London", 1); tzset(); t = 1720000000; localtime_r(&t, &tm); PROBE("TZ-zoneinfo-name", tm.tm_isdst == 1, "isdst %d (no zoneinfo files: a name is not understood)", tm.tm_isdst); }
  { /* timer_create with a real-time signal: one instance waits while it is blocked, the other expiries are overruns */
    struct sigaction sa; memset(&sa, 0, sizeof sa);
    sa.sa_sigaction = hrt; sa.sa_flags = SA_SIGINFO; sigaction(SIGRTMIN + 2, &sa, 0);
    sigset_t m; sigemptyset(&m); sigaddset(&m, SIGRTMIN + 2); sigprocmask(SIG_BLOCK, &m, 0);
    struct sigevent ev; memset(&ev, 0, sizeof ev); ev.sigev_notify = SIGEV_SIGNAL; ev.sigev_signo = SIGRTMIN + 2; ev.sigev_value.sival_int = 42; timer_t t;
    r = timer_create(CLOCK_MONOTONIC, &ev, &t); PROBE("timer_create-SIGRTMIN", r == 0, "r %d errno %d", r, errno);
    if (r == 0) {
      struct itimerspec its = {{0, 20000000}, {0, 20000000}}; timer_settime(t, 0, &its, 0);
      struct timespec nap = {0, 150000000}; nanosleep(&nap, 0); sigprocmask(SIG_UNBLOCK, &m, 0);
      struct itimerspec off = {{0, 0}, {0, 0}}; timer_settime(t, 0, &off, 0);
      PROBE("timer-real-time-fires-once-SI_TIMER", hrt_got == 1 && hrt_code == SI_TIMER && hrt_val == 42, "got %d code %d value %d", hrt_got, hrt_code, hrt_val);
      PROBE("timer-real-time-overrun", hrt_over >= 3, "overrun %d", hrt_over);
      timer_delete(t);
    }
    signal(SIGRTMIN + 2, SIG_DFL); }
  { /* processor-time clock ids, as musl makes them (negative): the thread's own, the process's, another process's */
    clockid_t id; struct timespec t, own; volatile unsigned long spin = 0; for (unsigned long i = 0; i < 3000000; i++) spin += i;
    r = pthread_getcpuclockid(pthread_self(), &id); int g = clock_gettime(id, &t); clock_gettime(CLOCK_THREAD_CPUTIME_ID, &own);
    PROBE("pthread_getcpuclockid-reads", r == 0 && g == 0 && (t.tv_sec > 0 || t.tv_nsec > 0) && ms(t, own) >= 0, "r %d gettime %d errno %d", r, g, errno);
    r = clock_getcpuclockid(getpid(), &id); g = r ? -1 : clock_gettime(id, &t);
    PROBE("clock_getcpuclockid-self-reads", r == 0 && g == 0 && (t.tv_sec > 0 || t.tv_nsec > 0), "r %d gettime %d errno %d", r, g, errno);
    pid_t k = fork(); if (k == 0) { for (volatile unsigned long i = 0; ; i++) if (i % 1000000 == 0) usleep(1000); }
    usleep(100000); r = clock_getcpuclockid(k, &id); g = r ? -1 : clock_gettime(id, &t); kill(k, SIGKILL); waitpid(k, 0, 0);
    PROBE("clock_getcpuclockid-other-process", r == 0 && g == 0, "r %d gettime %d errno %d", r, g, errno);
    r = clock_getcpuclockid(999999, &id); PROBE("clock_getcpuclockid-no-such-ESRCH", r == ESRCH, "r %d", r); }
  return 0;
}
