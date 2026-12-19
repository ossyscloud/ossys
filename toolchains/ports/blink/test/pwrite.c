// pwrite on a descriptor two processes share (after fork): each writes its own blocks, whatever the other does, and the
// file then holds both; the position is where it was, and an O_APPEND file takes pwrite at its end (as Linux does).
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>
#define N 4096
#define ROUNDS 2000
static int writer(int fd, int which) {
  char b[64];
  memset(b, 'A' + which, sizeof b);
  for (int i = 0; i < ROUNDS; ++i)
    if (pwrite(fd, b, sizeof b, (off_t)which * N + (i % 60) * 64) != (ssize_t)sizeof b) return 2;
  return 0;
}
int main(void) {
  int fd = open("/tmp/blink-pwrite.dat", O_RDWR | O_CREAT | O_TRUNC, 0600);
  char blk[N];
  if (fd < 0) return 9;
  memset(blk, '.', N);
  for (int w = 0; w < 2; ++w) if (write(fd, blk, N) != N) return 9;
  lseek(fd, 100, SEEK_SET);
  pid_t p = fork();
  if (p == 0) _exit(writer(fd, 1));
  int mine = writer(fd, 0), st;
  waitpid(p, &st, 0);
  int bad = 0;
  for (int w = 0; w < 2; ++w) {
    if (pread(fd, blk, N, (off_t)w * N) != N) return 9;
    for (int k = 0; k < 3840; ++k) if (blk[k] != 'A' + w) ++bad;
    for (int k = 3840; k < N; ++k) if (blk[k] != '.') ++bad;
  }
  printf("parent %d child %d bad %d position %ld\n", mine, WEXITSTATUS(st), bad, (long)lseek(fd, 0, SEEK_CUR));
  int ap = open("/tmp/blink-pwrite.dat", O_RDWR | O_APPEND);
  char x = 'X';
  if (ap < 0 || pwrite(ap, &x, 1, 0) != 1) return 9;
  if (pread(ap, &x, 1, 0) != 1) return 9;
  printf("append: first byte %c, size %ld\n", x, (long)lseek(ap, 0, SEEK_END));
  return 0;
}
