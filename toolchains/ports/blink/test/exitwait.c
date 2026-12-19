// A thread blocked in an endless epoll_pwait on a descriptor that never becomes ready, and the main thread ending the
// program with status 3: blink must end at once with 3, not by SIGKILL after two seconds with 137.
#define _GNU_SOURCE
#include <pthread.h>
#include <sys/epoll.h>
#include <unistd.h>
#include <stdlib.h>
#include <signal.h>
static void *waiter(void *a) {
  int ep = epoll_create1(0), fd = *(int *)a;
  struct epoll_event ev = {.events = EPOLLIN, .data.fd = fd}, out[4];
  sigset_t none; sigemptyset(&none);
  epoll_ctl(ep, EPOLL_CTL_ADD, fd, &ev);
  for (;;) epoll_pwait(ep, out, 4, -1, &none);
  return 0;
}
int main(void) {
  int p[2];
  if (pipe(p)) return 1;
  pthread_t t; pthread_create(&t, 0, waiter, &p[0]);
  usleep(300000);
  exit(3);
}
