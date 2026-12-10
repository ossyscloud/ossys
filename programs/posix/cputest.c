/* cputest: processor time, as the POSIX calls report it.
     cputest              runs the checks
     cputest spin <ms>    computes for that long, calling nothing that waits
     cputest sleep <ms>   sleeps for that long
     cputest bench <n>    times n system calls that go to the kernel */
#define _GNU_SOURCE
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sched.h>
#include <sys/resource.h>
#include <sys/sysinfo.h>
#include <sys/times.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static int failures;
static void check(int ok, const char *what) {
  printf("%s %s\n", ok ? "ok  " : "FAIL", what);
  if (!ok) failures++;
}

static double seconds(clockid_t clock) {
  struct timespec ts;
  if (clock_gettime(clock, &ts) != 0) return -1;
  return (double)ts.tv_sec + (double)ts.tv_nsec / 1e9;
}
static double tv(struct timeval t) { return (double)t.tv_sec + (double)t.tv_usec / 1e6; }

/* Computes until `ms` have passed. Reading the clock does not wait for anything. */
static void spin(int ms) {
  double until = seconds(CLOCK_MONOTONIC) + ms / 1000.0;
  volatile unsigned long n = 0;
  while (seconds(CLOCK_MONOTONIC) < until) n++;
}
static void nap(int ms) {
  struct timespec t = { ms / 1000, (long)(ms % 1000) * 1000000L };
  nanosleep(&t, NULL);
}

int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IOLBF, 0);
  if (argc == 3 && strcmp(argv[1], "spin") == 0) { spin(atoi(argv[2])); return 0; }
  if (argc == 3 && strcmp(argv[1], "sleep") == 0) { nap(atoi(argv[2])); return 0; }
  if (argc == 3 && strcmp(argv[1], "bench") == 0) {
    long n = atol(argv[2]);
    double start = seconds(CLOCK_MONOTONIC);
    for (long i = 0; i < n; i++) getpgid(0);
    printf("%.0f ns a call\n", (seconds(CLOCK_MONOTONIC) - start) / (double)n * 1e9);
    return 0;
  }
  if (argc == 3 && strcmp(argv[1], "after-exec") == 0) {
    double before = atof(argv[2]), now = seconds(CLOCK_PROCESS_CPUTIME_ID);
    check(now >= before && now < before + 1.0, "processor time carries on across exec");
    puts(failures ? "cputest: FAILED" : "cputest: all passed");
    return failures ? 1 : 0;
  }

  {
    /* The audit's small fixes: resolution, setting, bad clocks, priorities, processors. */
    struct timespec res, now;
    check(clock_getres(CLOCK_MONOTONIC, &res) == 0 && res.tv_sec == 0 && res.tv_nsec > 0 && res.tv_nsec <= 1000000, "clock_getres gives a resolution");
    check(clock_getres(CLOCK_REALTIME, &res) == 0 && res.tv_nsec > 0, "clock_getres of the time of day too");
    check(clock_gettime((clockid_t)99, &now) == -1 && errno == EINVAL, "a clock that is not one is EINVAL");
    clock_gettime(CLOCK_REALTIME, &now);
    check(clock_settime(CLOCK_REALTIME, &now) == -1 && errno == EPERM, "the time of day cannot be set (EPERM)");
    errno = 0;
    check(getpriority(PRIO_PROCESS, 0) == 0 && errno == 0, "a new process has niceness 0");
    check(setpriority(PRIO_PROCESS, 0, 5) == 0 && getpriority(PRIO_PROCESS, 0) == 5, "setpriority is kept and reported");
    check(setpriority(PRIO_PROCESS, 0, 0) == -1 && errno == EACCES, "lowering the niceness is for a privileged user (EACCES)");
    cpu_set_t set;
    long cpus = sysconf(_SC_NPROCESSORS_ONLN);
    check(sched_getaffinity(0, sizeof set, &set) == 0 && CPU_COUNT(&set) == cpus && cpus >= 1, "sched_getaffinity and sysconf agree on the processor count");
    FILE *info = fopen("/proc/cpuinfo", "r");
    if (info) {
      char line[128];
      long listed = 0;
      while (fgets(line, sizeof line, info)) if (strncmp(line, "processor", 9) == 0) listed++;
      fclose(info);
      check(listed == cpus, "and /proc/cpuinfo lists as many");
    }
  }
  double cpu0 = seconds(CLOCK_PROCESS_CPUTIME_ID), wall0 = seconds(CLOCK_MONOTONIC);
  check(cpu0 >= 0 && cpu0 < 5, "a new process has used little processor time");
  spin(300);
  double cpu1 = seconds(CLOCK_PROCESS_CPUTIME_ID), wall1 = seconds(CLOCK_MONOTONIC);
  check(cpu1 - cpu0 > 0.8 * (wall1 - wall0) && cpu1 - cpu0 <= (wall1 - wall0) + 0.005, "computing uses processor time at the rate of the clock");
  nap(300);
  double cpu2 = seconds(CLOCK_PROCESS_CPUTIME_ID), wall2 = seconds(CLOCK_MONOTONIC);
  check(wall2 - wall1 >= 0.29, "the sleep lasted");
  check(cpu2 - cpu1 < 0.05, "sleeping uses next to none");
  check(seconds(CLOCK_THREAD_CPUTIME_ID) >= cpu2 && seconds(CLOCK_THREAD_CPUTIME_ID) < cpu2 + 0.05, "the thread's clock is the process's");

  /* The three ways of asking agree. */
  struct tms t;
  struct rusage ru;
  clock_t ticks = times(&t);
  double cpu = seconds(CLOCK_PROCESS_CPUTIME_ID);
  check(ticks != (clock_t)-1, "times answers");
  check(getrusage(RUSAGE_SELF, &ru) == 0, "getrusage answers");
  long hz = sysconf(_SC_CLK_TCK);
  check((double)t.tms_utime / (double)hz > cpu - 0.05 && (double)t.tms_utime / (double)hz <= cpu + 0.05, "times agrees with the processor clock");
  check(tv(ru.ru_utime) > cpu - 0.05 && tv(ru.ru_utime) < cpu + 0.05, "getrusage agrees with the processor clock");
  check((double)clock() / CLOCKS_PER_SEC > cpu - 0.05 && (double)clock() / CLOCKS_PER_SEC < cpu + 0.05, "clock agrees with the processor clock");
  check(tv(ru.ru_stime) >= 0 && tv(ru.ru_stime) < 1.0 && ru.ru_stime.tv_usec >= 0 && ru.ru_stime.tv_usec < 1000000, "system time is small and well formed");
  check(ru.ru_maxrss > 0, "getrusage gives a memory size");
  check(t.tms_cutime == 0 && getrusage(RUSAGE_CHILDREN, &ru) == 0 && tv(ru.ru_utime) == 0, "no children have been waited for yet");

  /* A child's time is added to its parent's account when it is waited for. */
  pid_t child = fork();
  if (child == 0) {
    if (seconds(CLOCK_PROCESS_CPUTIME_ID) > 0.25) _exit(3);   /* a child starts from nothing */
    spin(250);
    _exit(0);
  }
  int status = -1;
  check(waitpid(child, &status, 0) == child && WIFEXITED(status) && WEXITSTATUS(status) == 0, "a forked child starts with no processor time");
  times(&t);
  getrusage(RUSAGE_CHILDREN, &ru);
  check(tv(ru.ru_utime) > 0.2 && tv(ru.ru_utime) < 1.5, "getrusage reports the child's time");
  check((double)t.tms_cutime / (double)hz > 0.2 && (double)t.tms_cutime / (double)hz < 1.5, "times reports the child's time");
  check(seconds(CLOCK_PROCESS_CPUTIME_ID) - cpu < 0.2, "which is not the parent's own");

  /* Time since the system started, and the load. */
  struct sysinfo si;
  double up = seconds(CLOCK_BOOTTIME);
  check(sysinfo(&si) == 0, "sysinfo answers");
  check(up > 0.5 && (double)si.uptime > up - 1.5 && (double)si.uptime < up + 1.5, "sysinfo's uptime is the boot-time clock");
  check(seconds(CLOCK_MONOTONIC) - up > -0.05 && seconds(CLOCK_MONOTONIC) - up < 0.05, "the monotonic clock counts from the start of the system");
  check(si.procs >= 1 && si.totalram > 0 && si.freeram <= si.totalram && si.mem_unit == 1, "sysinfo counts processes and memory");
  double avg[3];
  check(getloadavg(avg, 3) == 3 && avg[0] >= 0 && avg[0] < 64 && avg[1] >= 0 && avg[2] >= 0, "there are three load averages");
  printf("up %.2f s, load %.2f %.2f %.2f, %d processes\n", up, avg[0], avg[1], avg[2], (int)si.procs);

  if (failures) { puts("cputest: FAILED"); return 1; }
  char buf[32];
  snprintf(buf, sizeof buf, "%.6f", seconds(CLOCK_PROCESS_CPUTIME_ID));
  execl(argv[0], argv[0], "after-exec", buf, (char *)NULL);
  perror("exec");
  return 1;
}
