// dup3 onto a number another thread may take: Blink's overlay open (open a root directory, open the file in it, dup2
// the file onto the directory's number) done by several threads at once. dup3 must replace the number in one step: a
// thread that took the number while the old file was being closed must keep its own file.
#define _GNU_SOURCE
#include <fcntl.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#define THREADS 6
static int bad[THREADS];
static void *work(void *arg) {
  int id = (int)(long)arg;
  char path[64], want[16], got[16];
  snprintf(path, sizeof path, "/tmp/blink-dup3/f%d", id);
  snprintf(want, sizeof want, "thread-%d-file", id);
  for (int i = 0; i < 300; ++i) {
    int dir = open("/tmp/blink-dup3", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    int f = open(path, O_RDONLY | O_CLOEXEC);
    if (dir < 0 || f < 0) { bad[id]++; if (dir >= 0) close(dir); if (f >= 0) close(f); continue; }
    if (dup3(f, dir, O_CLOEXEC) != dir) bad[id]++;
    close(f);
    memset(got, 0, sizeof got);
    if (pread(dir, got, strlen(want), 0) != (ssize_t)strlen(want) || memcmp(got, want, strlen(want))) bad[id]++;
    close(dir);
  }
  return 0;
}
int main(void) {
  mkdir("/tmp/blink-dup3", 0700);
  for (int i = 0; i < THREADS; ++i) {
    char path[64], text[16];
    snprintf(path, sizeof path, "/tmp/blink-dup3/f%d", i);
    snprintf(text, sizeof text, "thread-%d-file", i);
    int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0600);
    if (fd < 0 || write(fd, text, strlen(text)) < 0) return 9;
    close(fd);
  }
  pthread_t t[THREADS];
  for (long i = 0; i < THREADS; ++i) pthread_create(&t[i], 0, work, (void *)i);
  int total = 0;
  for (int i = 0; i < THREADS; ++i) { pthread_join(t[i], 0); total += bad[i]; }
  printf("%d threads, 300 rounds each, wrong: %d\n", THREADS, total);
  return 0;
}
