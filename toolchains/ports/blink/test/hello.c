/* A Linux x86-64 guest for blink's test (built at test time by the build machine's gcc, static or dynamic). */
#include <stdio.h>
int main(int argc, char **argv) {
  printf("hello from x86-64, argc=%d%s%s\n", argc, argc > 1 ? " " : "", argc > 1 ? argv[1] : "");
  return 0;
}
