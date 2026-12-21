// build: -dynamic -pthread
/* dlfreeze: a process with threads that has loaded libraries, frozen and thawed in another system.
   Before its second thread starts it loads libdltest-threads.so (and libdlbase-threads.so, which that needs), and
   loads and closes libdlother-threads.so; while the second thread runs it loads libdllate-threads.so (and
   libdlnext-threads.so), whose bytes are put in the program's memory for the other thread. Each thread takes the
   libraries' thread-local values to its own. Then the second waits on a condition variable and the first in read. A
   line typed after the thaw wakes both: each calls the libraries again through the pointers it had and says what its
   thread-local values have become; the first finds the closed library still loaded. Its argument is the directory
   holding the libraries. (It names fork, unused, so that it is built with Asyncify, which a freeze needs.) */
#include <dlfcn.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t moved = PTHREAD_COND_INITIALIZER;
static int stage;
int dltest_value = 1; /* (libdltest's to read) */
static const char *dir;
static int (*lib_add)(int, int), (*lib_tls_bump)(void), (*late_add)(int, int), (*late_tls_bump)(void);

static void *open_lib(const char *name, int mode) {
  char path[512];
  snprintf(path, sizeof path, "%s/%s", dir, name);
  void *h = dlopen(path, mode);
  if (!h) { printf("FAIL dlopen %s: %s\n", name, dlerror()); exit(1); }
  return h;
}

static void *need(void *h, const char *name) {
  void *p = dlsym(h, name);
  if (!p) { printf("FAIL dlsym %s: %s\n", name, dlerror()); exit(1); }
  return p;
}

static void wait_for(int s) {
  pthread_mutex_lock(&lock);
  while (stage < s) pthread_cond_wait(&moved, &lock);
  pthread_mutex_unlock(&lock);
}

static void go_to(int s) {
  pthread_mutex_lock(&lock);
  stage = s;
  pthread_cond_broadcast(&moved);
  pthread_mutex_unlock(&lock);
}

static void *second(void *arg) {
  (void)arg;
  for (int i = 0; i < 13; i++) lib_tls_bump(); /* 7 to 20 in this thread */
  go_to(1);
  wait_for(2);
  for (int i = 0; i < 3; i++) late_tls_bump(); /* 7 to 10 in this thread */
  go_to(3);
  wait_for(4);
  printf("second: lib_tls %d late_tls %d lib_add %d late_add %d\n", lib_tls_bump(), late_tls_bump(), lib_add(2, 3), late_add(1, 1));
  return 0;
}

int main(int argc, char **argv) {
  dir = argc > 1 ? argv[1] : "/lib";
  void *test = open_lib("libdltest-threads.so", RTLD_NOW);
  lib_add = (int (*)(int, int))need(test, "lib_add");
  lib_tls_bump = (int (*)(void))need(test, "lib_tls_bump");
  void *other = open_lib("libdlother-threads.so", RTLD_NOW);
  if (dlclose(other) != 0) { printf("FAIL dlclose: %s\n", dlerror()); return 1; }
  pthread_t t;
  pthread_create(&t, 0, second, 0);
  wait_for(1);
  void *late = open_lib("libdllate-threads.so", RTLD_NOW);
  late_add = (int (*)(int, int))need(late, "late_add");
  late_tls_bump = (int (*)(void))need(late, "late_tls_bump");
  lib_tls_bump(); /* 7 to 8 in this thread */
  late_tls_bump(); /* 7 to 8 */
  go_to(2);
  wait_for(3);
  printf("ready %d\n", (int)getpid());
  fflush(stdout);
  char line[64];
  if (read(0, line, sizeof line) < 0) return 1;
  go_to(4);
  pthread_join(t, 0);
  void *again = dlopen("libdlother-threads.so", RTLD_NOW | RTLD_NOLOAD);
  int (*other_get)(void) = again ? (int (*)(void))dlsym(again, "other_get") : 0;
  int (*other_tls_bump)(void) = again ? (int (*)(void))dlsym(again, "other_tls_bump") : 0;
  printf("first: lib_tls %d late_tls %d other %d other_tls %d\n", lib_tls_bump(), late_tls_bump(), other_get ? other_get() : -1, other_tls_bump ? other_tls_bump() : -1);
  printf("done\n");
  if (argc > 9) fork();
  return 0;
}
