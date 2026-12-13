/* A Linux x86-64 guest for blink's test (built static at test time by the build machine's gcc): calls blink had
   wrong, its output the same natively and under blink. A thread stopped and restarted by
   signals, as JavaScriptCore's collector does it: the controller sends SIGPWR and waits on a semaphore; the
   target's handler posts it and waits in sigsuspend for a second SIGPWR, whose handler returns at once, then posts
   again; meanwhile the target computes, sits in futex waits with a time, or sits in epoll_wait (where blink's
   sigsuspend once waited for ever). And preadv2 at the current position (an offset of -1, which glibc passes in
   two words), both of which Bun (Claude Code) asks for. And FIONBIO, which sets non-blocking mode or clears it as
   its argument says (OpenSSL's s_client clears it so). Each line says ok or where it stuck. */
#define _GNU_SOURCE
#include <errno.h>
#include <linux/futex.h>
#include <pthread.h>
#include <semaphore.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <fcntl.h>
#include <sys/epoll.h>
#include <sys/ioctl.h>
#include <sys/uio.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

static sem_t sem;
static atomic_int suspended, stop, word;
static int mode;
static pthread_t target;

static void handler(int sig, siginfo_t *si, void *uc) {
  (void)sig, (void)si, (void)uc;
  if (atomic_load(&suspended)) return; /* the resume: sigsuspend returns after it */
  atomic_store(&suspended, 1);
  sigset_t set;
  sigfillset(&set);
  sigdelset(&set, SIGPWR);
  sem_post(&sem);
  sigsuspend(&set);
  sem_post(&sem);
}

static void *run(void *arg) {
  volatile unsigned long x = 0;
  int ep = epoll_create1(0);
  while (!atomic_load(&stop)) {
    if (mode == 0) {
      for (int i = 0; i < 100000; i++) x += i;
    } else if (mode == 1) {
      struct timespec ts = {0, 2000000};
      syscall(SYS_futex, &word, FUTEX_WAIT_PRIVATE, 0, &ts, 0, 0);
    } else {
      struct epoll_event ev;
      epoll_wait(ep, &ev, 1, 2);
    }
  }
  return arg;
}

static int timed_wait(void) {
  struct timespec at;
  clock_gettime(CLOCK_REALTIME, &at);
  at.tv_sec += 10;
  while (sem_timedwait(&sem, &at)) {
    if (errno != EINTR) return -1;
  }
  return 0;
}

static int cycle(int cycles) {
  atomic_store(&stop, 0);
  pthread_create(&target, 0, run, 0);
  for (int i = 0; i < cycles; i++) {
    pthread_kill(target, SIGPWR);
    if (timed_wait()) { printf("FAIL stuck suspending, cycle %d of %d (mode %d)\n", i, cycles, mode); return 1; }
    atomic_store(&suspended, 1); /* as WTF, the controller knows it is suspended */
    pthread_kill(target, SIGPWR);
    if (timed_wait()) { printf("FAIL stuck resuming, cycle %d of %d (mode %d)\n", i, cycles, mode); return 1; }
    atomic_store(&suspended, 0);
  }
  atomic_store(&stop, 1);
  pthread_join(target, 0);
  printf("ok %d stops and restarts by signal of a thread that %s\n", cycles,
         mode == 0 ? "computes" : mode == 1 ? "waits on a futex" : "waits in epoll_wait");
  return 0;
}

int main(int argc, char **argv) {
  int cycles = argc > 1 ? atoi(argv[1]) : 100;
  setvbuf(stdout, 0, _IONBF, 0);
  struct sigaction sa = {.sa_sigaction = handler, .sa_flags = SA_SIGINFO | SA_RESTART};
  sigfillset(&sa.sa_mask);
  sigaction(SIGPWR, &sa, 0);
  sem_init(&sem, 0, 0);
  for (mode = 0; mode < 3; mode++)
    if (cycle(cycles)) return 1;
  int p[2];
  char buf[8] = {0};
  struct iovec iov = {buf, sizeof buf - 1};
  if (pipe(p) || write(p[1], "bun", 3) != 3) return 1;
  long r = preadv2(p[0], &iov, 1, -1, 0);
  printf("%s preadv2 at the current position read %ld bytes '%s'\n", r == 3 ? "ok" : "FAIL", r, r == 3 ? buf : "");
  int on = 1, off = 0;
  int set = !ioctl(p[0], FIONBIO, &on) && (fcntl(p[0], F_GETFL) & O_NONBLOCK);
  int cleared = !ioctl(p[0], FIONBIO, &off) && !(fcntl(p[0], F_GETFL) & O_NONBLOCK);
  printf("%s FIONBIO sets non-blocking mode with 1 and clears it with 0\n", set && cleared ? "ok" : "FAIL");
  return 0;
}
