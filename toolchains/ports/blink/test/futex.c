/* A Linux x86-64 guest for blink's test (built static at test time by the build machine's gcc, with glibc, whose
   pthread_join waits with FUTEX_WAIT_BITSET): absolute timeouts on both clocks expire at about their time, a zero
   bitset is refused, FUTEX_WAKE_BITSET from another thread wakes a waiter, and pthread_join waits. Each line says
   ok or what went wrong. */
#define _GNU_SOURCE
#include <errno.h>
#include <linux/futex.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

static atomic_int word;

static long futex(atomic_int *uaddr, int op, int val, const struct timespec *ts, unsigned bitset) {
  return syscall(SYS_futex, uaddr, op, val, ts, 0, bitset);
}

static double now(clockid_t c) {
  struct timespec t;
  clock_gettime(c, &t);
  return t.tv_sec + t.tv_nsec / 1e9;
}

/* A wait for 0.3 s from now on clock c, on a word nobody changes: ETIMEDOUT, after 0.25 to 2 s. */
static void timeout(const char *name, clockid_t c, int flag) {
  struct timespec at;
  clock_gettime(c, &at);
  at.tv_nsec += 300000000;
  if (at.tv_nsec >= 1000000000) at.tv_sec++, at.tv_nsec -= 1000000000;
  double t0 = now(CLOCK_MONOTONIC);
  long r = futex(&word, FUTEX_WAIT_BITSET | FUTEX_PRIVATE_FLAG | flag, 0, &at, FUTEX_BITSET_MATCH_ANY);
  double took = now(CLOCK_MONOTONIC) - t0;
  int good = r == -1 && errno == ETIMEDOUT && took >= 0.25 && took < 2;
  printf("%s absolute timeout on %s %s\n", good ? "ok" : "FAIL", name, good ? "expired" : "did not expire in time");
  if (!good) printf("  r=%ld errno=%d took=%.3f\n", r, errno, took);
}

static void *waiter(void *arg) {
  (void)arg;
  while (atomic_load(&word) == 0) futex(&word, FUTEX_WAIT_BITSET | FUTEX_PRIVATE_FLAG, 0, 0, FUTEX_BITSET_MATCH_ANY);
  return 0;
}

static void *nap(void *arg) {
  usleep(200000);
  return arg;
}

int main(void) {
  timeout("CLOCK_MONOTONIC", CLOCK_MONOTONIC, 0);
  timeout("CLOCK_REALTIME", CLOCK_REALTIME, FUTEX_CLOCK_REALTIME);
  long r = futex(&word, FUTEX_WAIT_BITSET, 0, 0, 0);
  printf("%s a zero bitset is EINVAL\n", r == -1 && errno == EINVAL ? "ok" : "FAIL");
  pthread_t t;
  pthread_create(&t, 0, waiter, 0);
  usleep(100000);
  atomic_store(&word, 1);
  futex(&word, FUTEX_WAKE_BITSET | FUTEX_PRIVATE_FLAG, 1, 0, FUTEX_BITSET_MATCH_ANY);
  pthread_join(t, 0);
  printf("ok FUTEX_WAKE_BITSET woke a waiter in another thread\n");
  double t0 = now(CLOCK_MONOTONIC);
  pthread_create(&t, 0, nap, 0);
  pthread_join(t, 0);
  double took = now(CLOCK_MONOTONIC) - t0;
  printf("%s pthread_join waited for a thread that slept 0.2 s\n", took >= 0.19 && took < 3 ? "ok" : "FAIL");
  return 0;
}
