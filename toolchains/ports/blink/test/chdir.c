// chdir follows the roots as open does: a directory that exists only in a later root can be entered, getcwd
// names it as the guest sees it, and a relative open then finds its files.
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

int main(void) {
  char buf[4096], line[64] = "";
  int fd, n;
  printf("chdir /only2: %d\n", chdir("/only2"));
  printf("getcwd: %s\n", getcwd(buf, sizeof(buf)) ? buf : "(fails)");
  if ((fd = open("file", O_RDONLY)) >= 0) {
    n = read(fd, line, sizeof(line) - 1);
    line[n > 0 ? n : 0] = 0;
    close(fd);
  }
  printf("file: %s", line);
  printf("chdir sub: %d\n", chdir("sub"));
  printf("getcwd: %s\n", getcwd(buf, sizeof(buf)) ? buf : "(fails)");
  printf("chdir ..: %d\n", chdir(".."));
  printf("getcwd: %s\n", getcwd(buf, sizeof(buf)) ? buf : "(fails)");
  printf("chdir /: %d\n", chdir("/"));
  printf("getcwd: %s\n", getcwd(buf, sizeof(buf)) ? buf : "(fails)");
  n = chdir("/nowhere");
  printf("chdir /nowhere: %d %s\n", n, strerror(errno));
  n = chdir("/only2/file");
  printf("chdir /only2/file: %d %s\n", n, strerror(errno));
  return 0;
}
