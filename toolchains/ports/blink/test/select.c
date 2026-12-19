// select on the read end of a pipe whose writer, a forked child, has written and exited: the end of the pipe is
// POLLHUP alone from the host's poll, which Linux's select counts as readable (man-db's pipeline waited in
// select for ever, and so would any program that pumps data between pipes). The program is run natively and
// under Blink and must print the same.
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/select.h>
#include <sys/wait.h>
#include <unistd.h>

int main(void) {
  int p[2];
  if (pipe(p)) return 1;
  pid_t c = fork();
  if (c == 0) {
    char b[4096];
    memset(b, 'x', sizeof b);
    close(p[0]);
    for (int i = 0; i < 3; i++) if (write(p[1], b, sizeof b) < 0) _exit(1);
    if (write(p[1], b, 1822) < 0) _exit(1);
    _exit(0);
  }
  close(p[1]);
  fcntl(p[0], F_SETFL, O_NONBLOCK);
  long total = 0;
  int eof = 0;
  for (int spins = 0; !eof && spins < 25; ) {
    fd_set r;
    FD_ZERO(&r);
    FD_SET(p[0], &r);
    struct timeval tv = {0, 200000};
    if (select(p[0] + 1, &r, 0, 0, &tv) <= 0) { spins++; continue; }
    char b[4096];
    ssize_t m = read(p[0], b, sizeof b);
    if (m == 0) eof = 1; else if (m > 0) total += m;
  }
  while (waitpid(-1, 0, WNOHANG) > 0) {}
  printf("select: %s after %ld bytes\n", eof ? "end of file" : "NO END OF FILE", total);
  return 0;
}
