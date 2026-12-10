/* spintest: a signal reaches a program that is computing and never calls the system.
   The child spins on a flag that only its signal handler sets. */
#include <signal.h>
#include <stdio.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static volatile sig_atomic_t heard;
static void on_signal(int sig) { heard = sig; }

int main(void) {
  signal(SIGUSR1, on_signal);
  pid_t child = fork();
  if (child < 0) { perror("fork"); return 1; }
  if (child == 0) {
    volatile unsigned long spins = 0;
    while (!heard) spins++;   /* no system call in here */
    _exit(heard == SIGUSR1 ? 42 : 1);
  }
  struct timespec pause = { 0, 200 * 1000 * 1000 };
  nanosleep(&pause, NULL);
  if (kill(child, SIGUSR1) != 0) { perror("kill"); return 1; }
  int status = 0;
  if (waitpid(child, &status, 0) != child) { perror("waitpid"); return 1; }
  if (WIFEXITED(status) && WEXITSTATUS(status) == 42) { puts("spintest: the spinning child heard the signal"); return 0; }
  printf("spintest: FAILED, status %d\n", status);
  return 1;
}
