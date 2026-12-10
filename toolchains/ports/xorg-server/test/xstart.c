// build: -Ipackages/c/include packages/c/ossys.c
/* Times the X server's start-up for the Xvfb kill test, without a shell's fork in the figure. Starts a
 * program that does nothing (/bin/true) by its path (ossys_start: no fork) and waits for it, for a
 * baseline; then starts /bin/Xvfb with the arguments given, the same way, and connects to
 * /tmp/.X11-unix/X1 until the server accepts. Prints both times and leaves the server running, its
 * pid in /tmp/xvfb.pid. The server's output goes to /dev/null.
 *
 *   xstart [server arguments...] */
#include <errno.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>
#include <ossys/abi.h>

static double now_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}

int main(int argc, char **argv) {
  ossys_handle child;
  ossys_kernel_exit_status_t st;
  const char *t[] = {"/bin/true", NULL};
  double t0 = now_ms();
  if (ossys_start(t, "/", false, &child) || ossys_kernel_child_wait(child, &st)) {
    printf("FAIL start /bin/true: %s\n", ossys_error());
    return 1;
  }
  printf("time start-and-exit-of-true %.1f ms\n", now_ms() - t0);

  const char *args[64] = {"/bin/Xvfb"};
  int n = 1;
  for (int i = 1; i < argc && n < 63; i++) args[n++] = argv[i];
  args[n] = NULL;
  uint32_t pid;
  t0 = now_ms();
  if (ossys_start(args, "/", true, &child) || ossys_kernel_child_pid(child, &pid)) {
    printf("FAIL start /bin/Xvfb: %s\n", ossys_error());
    return 1;
  }
  double started = now_ms();
  struct sockaddr_un a = {.sun_family = AF_UNIX};
  strcpy(a.sun_path, "/tmp/.X11-unix/X1");
  int tries = 0;
  for (;;) {
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (connect(fd, (struct sockaddr *)&a, sizeof a) == 0) {
      close(fd);
      break;
    }
    close(fd);
    if (++tries > 3000) {
      printf("FAIL the server did not accept a connection (%s)\n", strerror(errno));
      return 1;
    }
    usleep(2000);
  }
  printf("time server-start-to-accept %.1f ms (start call %.1f ms, %d tries)\n", now_ms() - t0, started - t0, tries);
  /* libxcb tries the abstract name first on Linux: does the server listen there too? */
  struct sockaddr_un ab = {.sun_family = AF_UNIX};
  const char *name = "/tmp/.X11-unix/X1";
  memcpy(ab.sun_path + 1, name, strlen(name));
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  int ok = connect(fd, (struct sockaddr *)&ab, (socklen_t)(offsetof(struct sockaddr_un, sun_path) + 1 + strlen(name))) == 0;
  printf("info abstract name @%s: %s\n", name, ok ? "accepts" : strerror(errno));
  close(fd);
  FILE *f = fopen("/tmp/xvfb.pid", "w");
  if (f) fprintf(f, "%u\n", pid), fclose(f);
  return 0;
}
