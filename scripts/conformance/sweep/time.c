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

static long long ms(struct timespec a, struct timespec b) { return (b.tv_sec - a.tv_sec) * 1000LL + (b.tv_nsec - a.tv_nsec) / 1000000; }
static volatile int got; static void h1(int s) { got++; }

int main(void) {
  struct timespec a, b, res; int r;
  AREA("time");
  static const struct { int id; const char *name; } clocks[] = {{CLOCK_REALTIME, "REALTIME"}, {CLOCK_MONOTONIC, "MONOTONIC"}, {CLOCK_PROCESS_CPUTIME_ID, "PROCESS_CPUTIME"}, {CLOCK_THREAD_CPUTIME_ID, "THREAD_CPUTIME"}, {CLOCK_MONOTONIC_RAW, "MONOTONIC_RAW"}, {CLOCK_REALTIME_COARSE, "REALTIME_COARSE"}, {CLOCK_MONOTONIC_COARSE, "MONOTONIC_COARSE"}, {CLOCK_BOOTTIME, "BOOTTIME"}, {CLOCK_REALTIME_ALARM, "REALTIME_ALARM"}, {CLOCK_BOOTTIME_ALARM, "BOOTTIME_ALARM"}, {CLOCK_TAI, "TAI"}};
  for (unsigned i = 0; i < sizeof clocks / sizeof *clocks; i++) { char nm[48]; snprintf(nm, sizeof nm, "clock_gettime-%s", clocks[i].name); r = clock_gettime(clocks[i].id, &a); PROBE(nm, r == 0, "r %d errno %d", r, errno);
    snprintf(nm, sizeof nm, "clock_getres-%s", clocks[i].name); r = clock_getres(clocks[i].id, &res); PROBE(nm, r == 0 && res.tv_sec == 0 && res.tv_nsec > 0, "r %d errno %d res %lld.%09ld", r, errno, (long long)res.tv_sec, res.tv_nsec); }
  r = clock_gettime(99, &a); PROBE("clock_gettime-bad-id-EINVAL", r < 0 && errno == EINVAL, "r %d errno %d", r, errno);
  clock_gettime(CLOCK_REALTIME, &a); PROBE("realtime-is-this-century", a.tv_sec > 1700000000 && a.tv_sec < 2300000000LL, "%lld", (long long)a.tv_sec);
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
  /* TZ */
  { setenv("TZ", "UTC", 1); tzset(); time_t t = 86400 * 365; struct tm tm; localtime_r(&t, &tm); PROBE("TZ-UTC", tm.tm_hour == 0 && tm.tm_year == 71, "hour %d year %d", tm.tm_hour, tm.tm_year);
    setenv("TZ", "EST5EDT", 1); tzset(); localtime_r(&t, &tm); PROBE("TZ-posix-rule", tm.tm_hour == 19, "hour %d", tm.tm_hour);
    setenv("TZ", "Europe/London", 1); tzset(); t = 1720000000; localtime_r(&t, &tm); PROBE("TZ-zoneinfo-name", tm.tm_isdst == 1, "isdst %d (no zoneinfo files: a name is not understood)", tm.tm_isdst); }
  return 0;
}
