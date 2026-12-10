// build: -pthread
/* threadfreeze: a process with three threads, frozen as a group and thawed in another system.
   One thread waits in read, one on a condition variable, one computes and reaches a system call
   late; the first waits to join them. Each keeps a thread-local value and its id. A line typed after the thaw goes
   to the reader, which wakes the waiter; the computer prints what it computed; the first prints "done".
   (It names fork, unused, so that it is built with Asyncify, which a freeze needs.) */
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <unistd.h>

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t ready = PTHREAD_COND_INITIALIZER;
static int have_line;
static char line[64];
static __thread int mine;

static long tid(void) { return syscall(SYS_gettid); }

static void *reader(void *arg) {
  (void)arg;
  mine = 1;
  printf("started %ld\n", tid());
  char buf[64];
  ssize_t n = read(0, buf, sizeof buf - 1);
  if (n < 0) n = 0;
  while (n > 0 && (buf[n - 1] == '\n' || buf[n - 1] == '\r')) n--;
  buf[n] = 0;
  pthread_mutex_lock(&lock);
  strcpy(line, buf);
  have_line = 1;
  pthread_cond_signal(&ready);
  pthread_mutex_unlock(&lock);
  printf("reader %ld read [%s] (its own %d)\n", tid(), buf, mine);
  return 0;
}

static void *waiter(void *arg) {
  (void)arg;
  mine = 2;
  printf("started %ld\n", tid());
  pthread_mutex_lock(&lock);
  while (!have_line) pthread_cond_wait(&ready, &lock);
  pthread_mutex_unlock(&lock);
  printf("waiter %ld woke to [%s] (its own %d)\n", tid(), line, mine);
  return 0;
}

static void *computer(void *arg) {
  mine = 3;
  printf("started %ld\n", tid());
  volatile unsigned long sum = 0;
  for (unsigned long i = 0; i < (unsigned long)(size_t)arg; i++) sum += i & 7;
  /* (Its first system call after the computing: the freeze is taken here, late.) */
  long me = tid();
  printf("computer %ld summed %lu (its own %d)\n", me, (unsigned long)sum, mine);
  return 0;
}

int main(int argc, char **argv) {
  pthread_t t[3];
  unsigned long work = argc > 1 ? strtoul(argv[1], 0, 10) : 200000000UL;
  pthread_create(&t[0], 0, reader, 0);
  pthread_create(&t[1], 0, waiter, 0);
  pthread_create(&t[2], 0, computer, (void *)(size_t)work);
  printf("ready %ld\n", tid());
  for (int i = 0; i < 3; i++) pthread_join(t[i], 0);
  printf("done %ld\n", tid());
  if (argc > 9) fork();
  return 0;
}
