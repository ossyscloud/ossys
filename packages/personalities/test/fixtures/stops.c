// The program the stop-point tests debug (ports.test.ts, "stop points", and tests/e2e/llvm.spec.ts): a loop, a call
// three deep, and locals and parameters of each kind the proof reads; then, asked for more, a call 200 deep, a frame
// that is not of a fixed size, a signal handler and a fork. The tests name its lines by number.
#include <alloca.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

struct point { int x; double y; };

int total = 7;

static int descend(int depth, double scale, struct point *at, const char *label) {
  int squares[4];
  for (int i = 0; i < 4; i++) squares[i] = (depth + i) * (depth + i);
  at->x += depth;
  total += squares[1];
  if (depth < 3) {
    int below = descend(depth + 1, scale * 2, at, label);
    return below + depth;
  }
  return (int)(scale + at->y) + label[0];
}

static long spin(long n) {
  long sum = 0;
  for (long i = 0; i < n; i++) {
    sum += i ^ (sum >> 3);
    if (sum & 1) sum += 3;
  }
  return sum;
}

// Deeper than an engine may show (Firefox: 128 frames).
static int deep(int n) {
  int here = n;
  if (n > 0) return deep(n - 1) + 1;
  return here;
}

static int sum(const int *row, int n) {
  int s = 0;
  for (int i = 0; i < n; i++) s += row[i];
  return s;
}

// A variable-length array and alloca: the stack pointer leaves the frame base, twice.
static int rows(int n, const char *tag) {
  int before = n * 2;
  int row[n];
  for (int i = 0; i < n; i++) row[i] = i + before;
  char *copy = alloca(strlen(tag) + 1);
  strcpy(copy, tag);
  int after = sum(row, n);
  return after + copy[0];
}

static volatile sig_atomic_t signals;

static void caught(int signal) {
  int was = signals;
  signals = was + signal;
}

// The child is not debugged; where there is no fork (a program linked without Asyncify), -1.
static int forked(int seed) {
  int local = seed * 3;
  pid_t child = fork();
  if (child < 0) return -1;
  if (child == 0) {
    int mine = local + 1;
    _exit(mine & 0x7f);
  }
  int status = 0;
  waitpid(child, &status, 0);
  return WEXITSTATUS(status) + local;
}

static void more(void) {
  signal(SIGUSR1, caught);
  int d = deep(200);
  int e = deep(d);
  int r = rows(5, "abc");
  if (getpid() > 1) raise(SIGUSR1);
  int f = forked(d);
  printf("deep %d %d, rows %d, signals %d, forked %d\n", d, e, r, (int)signals, f);
}

int main(int argc, char **argv) {
  struct point p = { 10, 2.5 };
  const char *label = "hello, stops";
  if (argc > 1 && argv[1][0] != 'm') {
    printf("spin %ld\n", spin(atol(argv[1])));
    return 0;
  }
  int got = descend(1, 1.5, &p, label);
  int again = descend(2, 0.5, &p, label);
  printf("got %d, again %d, x %d, total %d\n", got, again, p.x, total);
  if (argc > 1) more();
  return (got + again) & 0x7f;
}
