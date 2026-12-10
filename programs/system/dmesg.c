/* dmesg: prints the kernel's messages: what the kernel and its modules have said
   since it started, from /proc/kmsg, as Linux's dmesg does: "[    1.234567] Net: relay connected".

   dmesg [-r] [-w] [-l level[,level...]]

   -r prints the lines raw, with the level first ("<6>[...]"). -l keeps only those levels (names:
   emerg, alert, crit, err, warn, notice, info, debug; or numbers). -w follows: after what there
   is, it reads /proc/kmsg again every half second and prints what is newer (each message's time is
   later than the one before, so the time says what is new). The ring is the kernel's and is not
   cleared by reading: there is no -c. */
#define _GNU_SOURCE
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <time.h>
#include <unistd.h>

static const char *const LEVELS[] = { "emerg", "alert", "crit", "err", "warn", "notice", "info", "debug" };

static bool raw;
static unsigned wanted = 0xff;
static double seen = -1;

static int level_of(const char *name) {
  char *end;
  long n = strtol(name, &end, 10);
  if (*name && !*end) return n >= 0 && n <= 7 ? (int)n : -1;
  for (int i = 0; i < 8; i++) if (!strcasecmp(name, LEVELS[i])) return i;
  if (!strcasecmp(name, "warning")) return 4;
  if (!strcasecmp(name, "error")) return 3;
  return -1;
}

/* Prints what is newer than the last printed. False if /proc/kmsg cannot be read. */
static bool show(void) {
  FILE *f = fopen("/proc/kmsg", "r");
  if (!f) return false;
  char *line = NULL;
  size_t size = 0;
  ssize_t r;
  while ((r = getline(&line, &size, f)) > 0) {
    int level, used = 0;
    double t;
    if (sscanf(line, "<%d>[%lf]%n", &level, &t, &used) < 2 || !used || t <= seen) continue;
    seen = t;
    if (!(wanted & (1u << (level & 7)))) continue;
    fputs(raw ? line : strchr(line, '>') + 1, stdout);
  }
  free(line);
  fclose(f);
  fflush(stdout);
  return true;
}

int main(int argc, char **argv) {
  bool follow = false;
  int c;
  while ((c = getopt(argc, argv, "rwl:h")) != -1) {
    switch (c) {
      case 'r': raw = true; break;
      case 'w': follow = true; break;
      case 'l': {
        wanted = 0;
        for (char *save = NULL, *word = strtok_r(optarg, ",", &save); word; word = strtok_r(NULL, ",", &save)) {
          int l = level_of(word);
          if (l < 0) { fprintf(stderr, "dmesg: unknown level '%s'\n", word); return 1; }
          wanted |= 1u << l;
        }
        break;
      }
      default:
        fprintf(stderr, "Usage: dmesg [-r] [-w] [-l level[,level...]]\n");
        return c == 'h' ? 0 : 1;
    }
  }
  if (!show()) { perror("dmesg: /proc/kmsg"); return 1; }
  while (follow) {
    struct timespec half = { 0, 500000000 };
    nanosleep(&half, NULL);
    show();
  }
  return 0;
}
