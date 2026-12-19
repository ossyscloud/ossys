// pread on a descriptor two processes share (after fork): each must read its own block, whatever the other does.
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>
#define N 4096
static int reader(int fd, int which, int rounds) {
  char b[64];
  for (int i = 0; i < rounds; ++i) {
    if (pread(fd, b, sizeof b, (off_t)which * N) != (ssize_t)sizeof b) return 2;
    for (int k = 0; k < (int)sizeof b; ++k) if (b[k] != 'A' + which) return 1;
  }
  return 0;
}
int main(void) {
  int fd = open("/tmp/blink-pread.dat", O_RDWR | O_CREAT | O_TRUNC, 0600);
  char blk[N];
  if (fd < 0) return 9;
  for (int w = 0; w < 2; ++w) { memset(blk, 'A' + w, N); if (write(fd, blk, N) != N) return 9; }
  pid_t p = fork();
  if (p == 0) _exit(reader(fd, 1, 3000));
  int mine = reader(fd, 0, 3000), st;
  waitpid(p, &st, 0);
  printf("parent %d child %d\n", mine, WEXITSTATUS(st));
  return 0;
}
