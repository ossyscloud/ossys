/* The multi-call binary that holds the small X programs (build.sh beside this file), as coreutils and
 * Dropbear are built: one copy of Xlib and the toolkit instead of one in each program. Runs the program
 * named by the last part of argv[0] (the image gives it each program's name), or, when called by its own
 * name, the one named by its first argument ("xclients xclock -digital"). */
#include <stdio.h>
#include <string.h>

#define PROGRAMS(X) X(xclock) X(xeyes) X(xev) X(xdpyinfo) X(xwininfo) X(xprop) X(xwd) X(xauth) X(xsetroot)
#define DECLARE(p) int p##_main(int, char **);
PROGRAMS(DECLARE)
#define ENTRY(p) {#p, p##_main},
static const struct {
  const char *name;
  int (*main)(int, char **);
} programs[] = {PROGRAMS(ENTRY)};

int main(int argc, char **argv) {
  for (int shifted = 0; shifted < 2 && argc > 0; shifted++) {
    const char *name = strrchr(argv[0], '/') ? strrchr(argv[0], '/') + 1 : argv[0];
    for (size_t i = 0; i < sizeof programs / sizeof *programs; i++)
      if (!strcmp(name, programs[i].name)) return programs[i].main(argc, argv);
    if (strcmp(name, "xclients")) break;
    argc--, argv++;
  }
  fprintf(stderr, "xclients: run as one of:");
  for (size_t i = 0; i < sizeof programs / sizeof *programs; i++) fprintf(stderr, " %s", programs[i].name);
  fprintf(stderr, "\n");
  return 127;
}
