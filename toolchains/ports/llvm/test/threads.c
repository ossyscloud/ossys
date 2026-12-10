// Threads in C, built inside OSSys by `clang -pthread` (ossys-ld links the threaded C library and adds the
// memory section): four threads add to a counter under a mutex and to an atomic one, and a condition
// variable says when each has finished.
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t done = PTHREAD_COND_INITIALIZER;
static long counted;
static atomic_long ticks;
static int finished;
static _Thread_local int mine;

static void *work(void *arg) {
  for (int i = 0; i < 10000; i++) {
    pthread_mutex_lock(&lock);
    counted++;
    pthread_mutex_unlock(&lock);
    atomic_fetch_add(&ticks, 1);
    mine++;
  }
  pthread_mutex_lock(&lock);
  finished++;
  pthread_cond_signal(&done);
  pthread_mutex_unlock(&lock);
  return (void *)(long)(mine + (int)(long)arg);
}

int main(void) {
  pthread_t t[4];
  for (long i = 0; i < 4; i++) pthread_create(&t[i], NULL, work, (void *)i);
  pthread_mutex_lock(&lock);
  while (finished < 4) pthread_cond_wait(&done, &lock);
  pthread_mutex_unlock(&lock);
  long sum = 0;
  for (int i = 0; i < 4; i++) { void *r; pthread_join(t[i], &r); sum += (long)r; }
  printf("threads: counted %ld, ticks %ld, returned %ld, main's own %d\n", counted, (long)atomic_load(&ticks), sum, mine);
  return 0;
}
