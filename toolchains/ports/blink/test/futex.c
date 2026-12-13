/* A Linux x86-64 guest for blink's test (built static at test time by the build machine's gcc, with glibc, whose
   waits use FUTEX_WAIT_BITSET): its output is the same natively and under blink. glibc's waits (pthread_join of a
   sleeping thread, using no processor time while it waits; a timed condition wait that times out and one that is
   signalled; sem_timedwait; pthread_mutex_timedlock; pthread_rwlock_timedwrlock), then the futex calls themselves:
   absolute timeouts on both clocks, a zero bitset refused, bitsets that do and do not match, a wake's count, EAGAIN
   on a changed word, EINTR on a signal, FUTEX_CMP_REQUEUE and FUTEX_WAKE_OP. Each line says ok or what went
   wrong; `futex -v` adds the figures. */
#define _GNU_SOURCE
#include <errno.h>
#include <linux/futex.h>
#include <pthread.h>
#include <semaphore.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

static int verbose;
static atomic_int word, word2, entered, done;

static long futex(atomic_int *uaddr, int op, int val, const struct timespec *ts, atomic_int *uaddr2, unsigned val3) {
  return syscall(SYS_futex, uaddr, op, val, ts, uaddr2, val3);
}

static double now(clockid_t c) {
  struct timespec t;
  clock_gettime(c, &t);
  return t.tv_sec + t.tv_nsec / 1e9;
}

static struct timespec in(clockid_t c, long ms) {
  struct timespec t;
  clock_gettime(c, &t);
  t.tv_sec += ms / 1000;
  t.tv_nsec += ms % 1000 * 1000000;
  if (t.tv_nsec >= 1000000000) t.tv_sec++, t.tv_nsec -= 1000000000;
  return t;
}

static void say(int good, const char *what, const char *how) {
  printf("%s %s%s%s\n", good ? "ok" : "FAIL", what, good ? "" : ": ", good ? "" : how);
  fflush(stdout);
}

/* The process's processor time in seconds, from /proc/self/stat (utime and stime, in clock ticks). */
static double proc_cpu(void) {
  char buf[1024], *p;
  unsigned long ut = 0, st = 0;
  FILE *f = fopen("/proc/self/stat", "r");
  if (!f) return -1;
  size_t n = fread(buf, 1, sizeof buf - 1, f);
  fclose(f);
  buf[n] = 0;
  if (!(p = strrchr(buf, ')'))) return -1;
  if (sscanf(p + 2, "%*c %*d %*d %*d %*d %*d %*u %*u %*u %*u %*u %lu %lu", &ut, &st) != 2) return -1;
  return (double)(ut + st) / sysconf(_SC_CLK_TCK);
}

static void *nap(void *arg) {
  usleep((long)arg * 1000);
  return arg;
}

static void join(void) {
  pthread_t t;
  double c0 = now(CLOCK_PROCESS_CPUTIME_ID), p0 = proc_cpu(), t0 = now(CLOCK_MONOTONIC);
  pthread_create(&t, 0, nap, (void *)2000L);
  pthread_join(t, 0);
  double took = now(CLOCK_MONOTONIC) - t0, cpu = now(CLOCK_PROCESS_CPUTIME_ID) - c0, pcpu = proc_cpu() - p0;
  say(took >= 1.95 && took < 6, "pthread_join waited for a thread that slept 2 s", "not about 2 s");
  say(cpu < 0.25, "and the process used under 0.25 s of processor time meanwhile", "it used more");
  if (verbose) printf("  join took %.3f s, CLOCK_PROCESS_CPUTIME_ID %.3f s, /proc/self/stat %.3f s\n", took, cpu, pcpu);
}

static pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t cv = PTHREAD_COND_INITIALIZER;
static int flag;

static void *signaller(void *arg) {
  usleep(100000);
  pthread_mutex_lock(&mu);
  flag = 1;
  pthread_cond_signal(&cv);
  pthread_mutex_unlock(&mu);
  return arg;
}

static void condition(void) {
  struct timespec at = in(CLOCK_REALTIME, 300);
  double t0 = now(CLOCK_MONOTONIC);
  pthread_mutex_lock(&mu);
  int r = pthread_cond_timedwait(&cv, &mu, &at);
  pthread_mutex_unlock(&mu);
  double took = now(CLOCK_MONOTONIC) - t0;
  say(r == ETIMEDOUT && took >= 0.25 && took < 3, "a timed condition wait nobody signals times out", "wrong");
  if (verbose) printf("  r=%d took %.3f s\n", r, took);
  pthread_t t;
  at = in(CLOCK_REALTIME, 10000);
  t0 = now(CLOCK_MONOTONIC);
  pthread_mutex_lock(&mu);
  pthread_create(&t, 0, signaller, 0);
  r = 0;
  while (!flag && !r) r = pthread_cond_timedwait(&cv, &mu, &at);
  pthread_mutex_unlock(&mu);
  pthread_join(t, 0);
  took = now(CLOCK_MONOTONIC) - t0;
  say(r == 0 && flag && took < 5, "a timed condition wait that is signalled returns at the signal", "wrong");
  if (verbose) printf("  r=%d took %.3f s\n", r, took);
}

static sem_t sem;

static void *poster(void *arg) {
  usleep(100000);
  sem_post(&sem);
  return arg;
}

static void semaphore(void) {
  sem_init(&sem, 0, 0);
  struct timespec at = in(CLOCK_REALTIME, 300);
  double t0 = now(CLOCK_MONOTONIC);
  int r = sem_timedwait(&sem, &at), e = errno;
  double took = now(CLOCK_MONOTONIC) - t0;
  say(r == -1 && e == ETIMEDOUT && took >= 0.25 && took < 3, "sem_timedwait on an empty semaphore times out", "wrong");
  pthread_t t;
  pthread_create(&t, 0, poster, 0);
  at = in(CLOCK_REALTIME, 10000);
  t0 = now(CLOCK_MONOTONIC);
  while ((r = sem_timedwait(&sem, &at)) == -1 && errno == EINTR) {}
  took = now(CLOCK_MONOTONIC) - t0;
  pthread_join(t, 0);
  say(r == 0 && took < 5, "sem_timedwait returns when another thread posts", "wrong");
}

static pthread_mutex_t held = PTHREAD_MUTEX_INITIALIZER;
static pthread_rwlock_t rw = PTHREAD_RWLOCK_INITIALIZER;

static void *locker(void *arg) {
  struct timespec at = in(CLOCK_REALTIME, 300);
  long r = pthread_mutex_timedlock(&held, &at);
  if (!r) pthread_mutex_unlock(&held);
  at = in(CLOCK_REALTIME, 300);
  long r2 = pthread_rwlock_timedwrlock(&rw, &at);
  if (!r2) pthread_rwlock_unlock(&rw);
  return (void *)(r == ETIMEDOUT && r2 == ETIMEDOUT ? 1L : 0L);
}

static void locks(void) {
  pthread_t t;
  void *res;
  pthread_mutex_lock(&held);
  pthread_rwlock_rdlock(&rw);
  pthread_create(&t, 0, locker, 0);
  pthread_join(t, &res);
  pthread_rwlock_unlock(&rw);
  pthread_mutex_unlock(&held);
  say(res != 0, "pthread_mutex_timedlock and pthread_rwlock_timedwrlock on held locks time out", "wrong");
}

/* A wait for 0.3 s from now on clock c, on a word nobody changes: ETIMEDOUT, after 0.25 to 3 s. */
static void timeout(const char *name, clockid_t c, int flag) {
  struct timespec at = in(c, 300);
  double t0 = now(CLOCK_MONOTONIC);
  long r = futex(&word, FUTEX_WAIT_BITSET | FUTEX_PRIVATE_FLAG | flag, 0, &at, 0, FUTEX_BITSET_MATCH_ANY);
  int e = errno;
  double took = now(CLOCK_MONOTONIC) - t0;
  char what[80];
  snprintf(what, sizeof what, "FUTEX_WAIT_BITSET's absolute timeout on %s expired", name);
  say(r == -1 && e == ETIMEDOUT && took >= 0.25 && took < 3, what, "did not expire in time");
  if (verbose) printf("  r=%ld errno=%d took=%.3f\n", r, e, took);
}

/* waits on word with the bitset given, counting itself in entered before and in done after */
static void *bitwaiter(void *arg) {
  atomic_fetch_add(&entered, 1);
  long r = futex(&word, FUTEX_WAIT_BITSET | FUTEX_PRIVATE_FLAG, 0, 0, 0, (unsigned)(long)arg);
  atomic_fetch_add(&done, 1);
  return (void *)r;
}

static void settle(int n) {
  while (atomic_load(&entered) < n) usleep(10000);
  usleep(300000);
}

/* wakes on word with the bitset until count have been woken (a waiter counted in entered may not sleep yet) */
static int wake_until(int op, int count, unsigned bitset) {
  int woken = 0;
  for (int tries = 0; woken < count && tries < 100; tries++) {
    long r = futex(&word, op | FUTEX_PRIVATE_FLAG, count - woken, 0, 0, bitset);
    if (r > 0) woken += r;
    else usleep(20000);
  }
  return woken;
}

static void bitsets(void) {
  pthread_t t;
  atomic_store(&word, 0), atomic_store(&entered, 0), atomic_store(&done, 0);
  pthread_create(&t, 0, bitwaiter, (void *)1L);
  settle(1);
  long r = futex(&word, FUTEX_WAKE_BITSET | FUTEX_PRIVATE_FLAG, 1, 0, 0, 2);
  usleep(200000);
  say(r == 0 && atomic_load(&done) == 0, "FUTEX_WAKE_BITSET of bitset 2 leaves a waiter on bitset 1 asleep", "it woke");
  int woken = wake_until(FUTEX_WAKE_BITSET, 1, 3);
  void *res;
  pthread_join(t, &res);
  say(woken == 1 && res == 0, "FUTEX_WAKE_BITSET of bitset 3 wakes it", "it did not");
}

static void counts(void) {
  pthread_t t[3];
  atomic_store(&word, 0), atomic_store(&entered, 0), atomic_store(&done, 0);
  for (int i = 0; i < 3; i++) pthread_create(&t[i], 0, bitwaiter, (void *)-1L);
  settle(3);
  int woken = wake_until(FUTEX_WAKE, 2, 0);
  usleep(300000);
  say(woken == 2 && atomic_load(&done) == 2, "FUTEX_WAKE of 2 wakes exactly 2 of 3 waiters", "a different number");
  if (verbose) printf("  woken=%d done=%d\n", woken, atomic_load(&done));
  woken = wake_until(FUTEX_WAKE, 1, 0);
  for (int i = 0; i < 3; i++) pthread_join(t[i], 0);
  say(woken == 1, "and FUTEX_WAKE wakes the third", "it did not");
}

static void onusr1(int sig) { (void)sig; }

static void *intwaiter(void *arg) {
  atomic_fetch_add(&entered, 1);
  long r = futex(&word, FUTEX_WAIT | FUTEX_PRIVATE_FLAG, 0, 0, 0, 0);
  return (void *)(long)(r == -1 ? errno : 0);
}

static void interrupt(void) {
  struct sigaction sa = {.sa_handler = onusr1};
  sigaction(SIGUSR1, &sa, 0);
  pthread_t t;
  void *res;
  atomic_store(&word, 0), atomic_store(&entered, 0);
  pthread_create(&t, 0, intwaiter, 0);
  settle(1);
  pthread_kill(t, SIGUSR1);
  pthread_join(t, &res);
  say((long)res == EINTR, "a signal ends a FUTEX_WAIT with EINTR", strerror((int)(long)res));
}

static void *wordwaiter(void *arg) {
  atomic_int *w = arg;
  atomic_fetch_add(&entered, 1);
  futex(w, FUTEX_WAIT | FUTEX_PRIVATE_FLAG, 0, 0, 0, 0);
  atomic_fetch_add(&done, 1);
  return 0;
}

static void requeue(void) {
  pthread_t t[2];
  atomic_store(&word, 0), atomic_store(&word2, 0), atomic_store(&entered, 0), atomic_store(&done, 0);
  for (int i = 0; i < 2; i++) pthread_create(&t[i], 0, wordwaiter, &word);
  settle(2);
  long r = futex(&word, FUTEX_CMP_REQUEUE | FUTEX_PRIVATE_FLAG, 1, (void *)1L, &word2, 7);
  int e = errno;
  say(r == -1 && e == EAGAIN, "FUTEX_CMP_REQUEUE with the word changed is EAGAIN", "it was not");
  r = futex(&word, FUTEX_CMP_REQUEUE | FUTEX_PRIVATE_FLAG, 1, (void *)1L, &word2, 0);
  usleep(200000);
  say(r == 2 && atomic_load(&done) == 1, "FUTEX_CMP_REQUEUE wakes one waiter and moves the other", "it did not");
  long r2 = futex(&word, FUTEX_WAKE | FUTEX_PRIVATE_FLAG, 1, 0, 0, 0);
  long r3 = futex(&word2, FUTEX_WAKE | FUTEX_PRIVATE_FLAG, 1, 0, 0, 0);
  for (int i = 0; i < 2; i++) pthread_join(t[i], 0);
  say(r2 == 0 && r3 == 1, "and the one moved is woken on the other word", "it was not");
  if (verbose) printf("  requeue %ld, wake word %ld, wake word2 %ld\n", r, r2, r3);
}

static void wakeop(void) {
  pthread_t t;
  atomic_store(&word, 0), atomic_store(&word2, 0), atomic_store(&entered, 0), atomic_store(&done, 0);
  pthread_create(&t, 0, wordwaiter, &word2);
  settle(1);
  long r = futex(&word, FUTEX_WAKE_OP | FUTEX_PRIVATE_FLAG, 1, (void *)1L, &word2,
                 FUTEX_OP(FUTEX_OP_ADD, 5, FUTEX_OP_CMP_EQ, 0));
  pthread_join(t, 0);
  say(r == 1 && atomic_load(&word2) == 5, "FUTEX_WAKE_OP adds to the second word and wakes its waiter", "it did not");
}

int main(int argc, char **argv) {
  verbose = argc > 1 && !strcmp(argv[1], "-v");
  join();
  condition();
  semaphore();
  locks();
  timeout("CLOCK_MONOTONIC", CLOCK_MONOTONIC, 0);
  timeout("CLOCK_REALTIME", CLOCK_REALTIME, FUTEX_CLOCK_REALTIME);
  long r = futex(&word, FUTEX_WAIT_BITSET, 0, 0, 0, 0);
  say(r == -1 && errno == EINVAL, "a zero bitset is EINVAL", "it was not");
  atomic_store(&word, 1);
  r = futex(&word, FUTEX_WAIT_BITSET | FUTEX_PRIVATE_FLAG, 0, 0, 0, FUTEX_BITSET_MATCH_ANY);
  say(r == -1 && errno == EAGAIN, "a wait on a word that has changed is EAGAIN", "it was not");
  bitsets();
  counts();
  interrupt();
  requeue();
  wakeop();
  return 0;
}
