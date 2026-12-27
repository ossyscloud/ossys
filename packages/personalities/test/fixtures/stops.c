// The program the stop-point test debugs (stops.test.ts): a loop, a call three deep, and locals and parameters of
// each kind the proof reads. The test names its lines by number.
#include <stdio.h>
#include <stdlib.h>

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

int main(int argc, char **argv) {
  struct point p = { 10, 2.5 };
  const char *label = "hello, stops";
  if (argc > 1) {
    printf("spin %ld\n", spin(atol(argv[1])));
    return 0;
  }
  int got = descend(1, 1.5, &p, label);
  int again = descend(2, 0.5, &p, label);
  printf("got %d, again %d, x %d, total %d\n", got, again, p.x, total);
  return (got + again) & 0x7f;
}
