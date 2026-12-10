/* Shared by the sweep programs: each probe prints one line, "PROBE <area>/<name> PASS" or
   "PROBE <area>/<name> FAIL <detail>". The runner reads them; the program itself exits 0, so one
   failing probe does not hide the others. */
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>
#include <unistd.h>
#include <fcntl.h>
#include <signal.h>
#include <time.h>
#include <sys/types.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <sys/syscall.h>

static const char *area_ = "x";
#define AREA(a) (area_ = (a))
/* One write per line, so output from a forked child or the system never splits a line. */
#include <stdarg.h>
static void say_(const char *verdict, const char *name, const char *fmt, ...) __attribute__((format(printf, 3, 4)));
static void say_(const char *verdict, const char *name, const char *fmt, ...) {
  char line[700]; int n = snprintf(line, sizeof line, "PROBE %s/%s %s ", area_, name, verdict);
  va_list ap; va_start(ap, fmt); n += vsnprintf(line + n, sizeof line - n - 2, fmt, ap); va_end(ap);
  if (n > (int)sizeof line - 2) n = sizeof line - 2; line[n++] = '\n'; write(1, line, n);
}
#define PROBE(name, cond, ...) do { if (cond) say_("PASS", name, "%s", ""); else say_("FAIL", name, __VA_ARGS__); } while (0)
/* A probe where the answer is "what does it do": always passes, and says what it saw. */
#define NOTE(name, ...) say_("INFO", name, __VA_ARGS__)

/* Runs fn in a child and returns its wait status (-1 if it could not be run). */
static int in_child(void (*fn)(void)) {
  pid_t p = fork();
  if (p == 0) { fn(); _exit(0); }
  if (p < 0) return -1;
  int st = 0;
  if (waitpid(p, &st, 0) < 0) return -1;
  return st;
}

/* Runs fn in a child that the parent kills after `secs` (an alarm cannot cut short every wait here):
   0 if fn returned 0, 1 if it returned anything else, -1 if it was still running (blocked). */
static int guarded(int secs, int (*fn)(void)) {
  pid_t p = fork();
  if (p == 0) _exit(fn() ? 1 : 0);
  int st = 0;
  for (int i = 0; i < secs * 20; i++) {
    pid_t w = waitpid(p, &st, WNOHANG);
    if (w == p) return WIFEXITED(st) ? WEXITSTATUS(st) : -2;
    usleep(50000);
  }
  kill(p, SIGKILL); waitpid(p, &st, 0);
  return -1;
}
