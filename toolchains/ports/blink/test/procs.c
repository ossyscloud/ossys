/* A Linux x86-64 guest for blink's test (built static at test time by the build machine's gcc): a pipe to a forked
   child, an exec of itself, a handler with SA_SIGINFO, threads, anonymous and file mappings. Each line says ok or
   what went wrong; "sleep" waits to be sent a signal. (Under Blink /proc/self/exe is Blink, and a signal a guest
   raises carries no sender's pid: its own path is argv[0], and the handler is checked for its signal alone.) */
#define _GNU_SOURCE
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/wait.h>
#include <unistd.h>

static volatile int got_sig;
static void on_usr1(int sig, siginfo_t *si, void *ctx) { (void)ctx; got_sig = si->si_signo == sig ? sig : -1; }
static atomic_int counter;
static void *count(void *arg) { for (int i = 0; i < 1000; i++) atomic_fetch_add(&counter, 1); return arg; }

int main(int argc, char **argv) {
  if (argc > 1 && strcmp(argv[1], "exec") == 0) { printf("exec'd with %s\n", argv[2]); return 7; }
  if (argc > 1 && strcmp(argv[1], "sleep") == 0) { for (;;) pause(); }
  int fd[2];
  char buf[16] = {0};
  if (pipe(fd)) return 1;
  pid_t child = fork();
  if (child == 0) { _exit(write(fd[1], "ping", 4) == 4 ? 3 : 4); }
  close(fd[1]);
  int n = read(fd[0], buf, sizeof buf - 1), st;
  waitpid(child, &st, 0);
  printf("%s fork and pipe: read %d '%s', child status %d\n", n == 4 && WEXITSTATUS(st) == 3 ? "ok" : "FAIL", n, buf, WEXITSTATUS(st));
  fflush(stdout);
  child = fork();
  if (child == 0) { execl(argv[0], "procs", "exec", "an argument", (char *)0); _exit(99); }
  waitpid(child, &st, 0);
  printf("%s exec, status %d\n", WEXITSTATUS(st) == 7 ? "ok" : "FAIL", WEXITSTATUS(st));
  struct sigaction sa = {0};
  sa.sa_sigaction = on_usr1;
  sa.sa_flags = SA_SIGINFO;
  sigaction(SIGUSR1, &sa, 0);
  raise(SIGUSR1);
  printf("%s SA_SIGINFO handler: signal %d\n", got_sig == SIGUSR1 ? "ok" : "FAIL", got_sig);
  pthread_t t[4];
  for (int i = 0; i < 4; i++) pthread_create(&t[i], 0, count, 0);
  for (int i = 0; i < 4; i++) pthread_join(t[i], 0);
  printf("%s four threads counted %d\n", counter == 4000 ? "ok" : "FAIL", counter);
  size_t len = 64 << 20;
  unsigned char *p = mmap(0, len, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  long sum = 0;
  for (size_t i = 0; i < len; i += 4096) { p[i] = 1; sum += p[i]; }
  printf("%s 64 MiB mapped and touched: %ld pages\n", sum == (long)(len / 4096) ? "ok" : "FAIL", sum);
  int f = open(argv[0], O_RDONLY);
  unsigned char *e = mmap(0, 4096, PROT_READ, MAP_PRIVATE, f, 0);
  printf("%s its own file mapped: %.3s\n", e != MAP_FAILED && memcmp(e + 1, "ELF", 3) == 0 ? "ok" : "FAIL", e + 1);
  return 0;
}
