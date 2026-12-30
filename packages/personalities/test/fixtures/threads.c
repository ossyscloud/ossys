// A program with threads to be debugged (ports.test.ts; tests/e2e/llvm.spec.ts has clang in OSSys build it). One thread
// sleeps on a condition, one spins with no call, two take turns at a lock, and one starts and ends meanwhile.
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>

struct job { int id, rounds; long sum; };
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t ready = PTHREAD_COND_INITIALIZER;
static volatile int done, spun;
static int turns;

static void turn(struct job *job, int round) {
  pthread_mutex_lock(&lock);
  job->sum += round * job->id;
  turns++;
  pthread_mutex_unlock(&lock);
}
static void *work(void *arg) {
  struct job *job = arg;
  for (int round = 1; round <= job->rounds; round++)
    turn(job, round);
  return NULL;
}
static void *spin(void *arg) {
  int *count = arg;
  while (!done) (*count)++;
  spun = 1;
  return NULL;
}
static void *sleeper(void *arg) {
  int woken = 0;
  pthread_mutex_lock(&lock);
  while (!done) { pthread_cond_wait(&ready, &lock); woken++; }
  pthread_mutex_unlock(&lock);
  *(int *)arg = woken;
  return NULL;
}
static void *crash(void *arg) {
  int by = *(int *)arg;
  if (by == 0) abort();
  return NULL;
}
int main(int argc, char **argv) {
  struct job jobs[2] = { { 1, 4, 0 }, { 10, 4, 0 } };
  int count = 0, woken = 0, zero = 0;
  pthread_t t[4], last;
  pthread_create(&t[0], NULL, sleeper, &woken);
  pthread_create(&t[1], NULL, spin, &count);
  for (int i = 0; i < 2; i++) pthread_create(&t[2 + i], NULL, work, &jobs[i]);
  for (int i = 0; i < 2; i++) pthread_join(t[2 + i], NULL);
  pthread_mutex_lock(&lock);
  done = 1;
  pthread_cond_broadcast(&ready);
  pthread_mutex_unlock(&lock);
  pthread_join(t[0], NULL);
  pthread_join(t[1], NULL);
  printf("sums %ld %ld, turns %d, spun %d\n", jobs[0].sum, jobs[1].sum, turns, spun);
  fflush(stdout);
  if (argc > 1) { pthread_create(&last, NULL, crash, &zero); pthread_join(last, NULL); }
  return argv[0] == NULL;
}
