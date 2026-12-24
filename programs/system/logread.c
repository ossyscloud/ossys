/* logread: prints the system log, as BusyBox's and OpenWrt's do.

   logread [-f] [-k] [-e program] [-p level] [-n lines]

   It asks the Log service (the stream socket @ossys-log) for what it holds and prints each entry
   as a syslog file has it: "Dec  1 12:34:56 ossys daemon.info Fetch[12]: text". -f follows: the
   entries there are, then each new one as it comes. -e keeps only one program's (its tag); -p only
   those of a level or worse (a name, err, or a number, 3); -n only the last so many. -k merges in
   the kernel's messages (/proc/kmsg, what dmesg shows), in time order, as "kern.<level> kernel:". */
#define _GNU_SOURCE
#include <errno.h>
#include <poll.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

static const char *const LEVELS[] = { "emerg", "alert", "crit", "err", "warning", "notice", "info", "debug" };
static const char *const FACILITIES[] = { "kern", "user", "mail", "daemon", "auth", "syslog", "lpr", "news", "uucp", "cron",
                                         "authpriv", "ftp", "12", "13", "14", "15", "local0", "local1", "local2", "local3", "local4", "local5", "local6", "local7" };

static const char *program;
static int worst = 7;
static bool kernel;
static char hostname[64] = "ossys";
/* The real time less the kernel's clock (the monotonic clock, which counts from the system's start but not the time a
   suspended session was away: CLOCK_BOOTTIME does, in a process brought back from one): what a kernel time was in real time. */
static double boot_offset;
/* The last kernel message printed, by its time (strictly increasing), when following. */
static double kernel_seen = -1;

struct line { double at; char *text; };
static struct line *lines;
static size_t nlines, caplines;

static void keep(double at, char *text) {
  if (nlines == caplines) {
    caplines = caplines ? caplines * 2 : 256;
    lines = realloc(lines, caplines * sizeof *lines);
    if (!lines) exit(1);
  }
  lines[nlines++] = (struct line){ at, text };
}

static const char *stamp(double at) {
  static char out[32];
  time_t t = (time_t)at;
  struct tm tm;
  localtime_r(&t, &tm);
  strftime(out, sizeof out, "%b %e %H:%M:%S", &tm);
  return out;
}

/* An entry from the Log service ("seconds.micro\tpri\tpid\ttag\ttext"), as a line to print; NULL if it is filtered out. */
static char *entry(char *raw, double *at) {
  char *f[5], *p = raw;
  for (int i = 0; i < 4; i++) { f[i] = p; p = strchr(p, '\t'); if (!p) return NULL; *p++ = 0; }
  f[4] = p;
  int pri = atoi(f[1]), pid = atoi(f[2]), level = pri & 7, facility = pri >> 3;
  if (level > worst || (program && strcmp(program, f[3]))) return NULL;
  *at = strtod(f[0], NULL);
  char pidtext[24] = "";
  if (pid) snprintf(pidtext, sizeof pidtext, "[%d]", pid);
  char *out;
  if (asprintf(&out, "%s %s %s.%s %s%s: %s", stamp(*at), hostname, facility < 24 ? FACILITIES[facility] : "?", LEVELS[level], f[3], pidtext, f[4]) < 0) return NULL;
  return out;
}

/* The kernel's messages newer than the last printed, kept to be printed in order. */
static void kernel_messages(void) {
  FILE *f = fopen("/proc/kmsg", "r");
  if (!f) return;
  char *raw = NULL;
  size_t size = 0;
  ssize_t r;
  while ((r = getline(&raw, &size, f)) > 0) {
    if (raw[r - 1] == '\n') raw[r - 1] = 0;
    int level;
    double t;
    int used = 0;
    if (sscanf(raw, "<%d>[%lf]%n", &level, &t, &used) < 2 || !used) continue;
    if (t <= kernel_seen || level > worst || (program && strcmp(program, "kernel"))) continue;
    kernel_seen = t;
    char *text = raw + used + (raw[used] == ' ');
    /* (The kernel's own lines say "Kernel: "; a module's, its title.) */
    if (!strncmp(text, "Kernel: ", 8)) text += 8;
    char *out;
    if (asprintf(&out, "%s %s kern.%s kernel: %s", stamp(boot_offset + t), hostname, LEVELS[level & 7], text) >= 0) keep(boot_offset + t, out);
  }
  free(raw);
  fclose(f);
}

/* Lines from the socket, read here (not by stdio, whose buffer poll cannot see). */
static char in[65536];
static size_t in_start, in_end;
static bool buffered(void) { return memchr(in + in_start, '\n', in_end - in_start) != NULL; }
/* The next whole line, without its newline; NULL at the end. */
static char *next_line(int fd) {
  for (;;) {
    char *nl = memchr(in + in_start, '\n', in_end - in_start);
    if (nl) { *nl = 0; char *line = in + in_start; in_start = (size_t)(nl - in) + 1; return line; }
    if (in_start) { memmove(in, in + in_start, in_end - in_start); in_end -= in_start; in_start = 0; }
    if (in_end == sizeof in) in_end = 0; /* (a line too long to keep: dropped) */
    ssize_t r = read(fd, in + in_end, sizeof in - in_end);
    if (r < 0 && errno == EINTR) continue;
    if (r <= 0) return NULL;
    in_end += (size_t)r;
  }
}

static int by_time(const void *a, const void *b) {
  const struct line *x = a, *y = b;
  return (x->at > y->at) - (x->at < y->at);
}

static void print_kept(long last) {
  qsort(lines, nlines, sizeof *lines, by_time);
  size_t from = last >= 0 && (size_t)last < nlines ? nlines - (size_t)last : 0;
  for (size_t i = from; i < nlines; i++) puts(lines[i].text);
  for (size_t i = 0; i < nlines; i++) free(lines[i].text);
  nlines = 0;
  fflush(stdout);
}

int main(int argc, char **argv) {
  bool follow = false;
  long last = -1;
  int c;
  while ((c = getopt(argc, argv, "fke:p:n:h")) != -1) {
    switch (c) {
      case 'f': follow = true; break;
      case 'k': kernel = true; break;
      case 'e': program = optarg; break;
      case 'n': last = atol(optarg); break;
      case 'p': {
        char *end;
        worst = (int)strtol(optarg, &end, 10);
        if (*end || !*optarg) {
          worst = -1;
          for (int i = 0; i < 8; i++) if (!strcasecmp(optarg, LEVELS[i])) worst = i;
          if (!strcasecmp(optarg, "error")) worst = 3;
          if (!strcasecmp(optarg, "warn")) worst = 4;
        }
        if (worst < 0 || worst > 7) { fprintf(stderr, "logread: unknown level '%s'\n", optarg); return 1; }
        break;
      }
      default:
        fprintf(stderr, "Usage: logread [-f] [-k] [-e program] [-p level] [-n lines]\n");
        return c == 'h' ? 0 : 1;
    }
  }
  gethostname(hostname, sizeof hostname - 1);
  struct timespec real, boot;
  clock_gettime(CLOCK_REALTIME, &real);
  clock_gettime(CLOCK_MONOTONIC, &boot);
  boot_offset = (double)real.tv_sec + real.tv_nsec / 1e9 - ((double)boot.tv_sec + boot.tv_nsec / 1e9);

  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  struct sockaddr_un addr = { .sun_family = AF_UNIX };
  const char *name = "ossys-log";
  memcpy(addr.sun_path + 1, name, strlen(name));
  socklen_t len = (socklen_t)(offsetof(struct sockaddr_un, sun_path) + 1 + strlen(name));
  if (fd < 0 || connect(fd, (struct sockaddr *)&addr, len) < 0) {
    fprintf(stderr, "logread: the Log service is not there (@ossys-log: %s)\n", strerror(errno));
    if (!kernel) return 1;
    kernel_messages();
    print_kept(last);
    return 1;
  }
  const char *ask = follow ? "follow\n" : "dump\n";
  if (write(fd, ask, strlen(ask)) < 0) { perror("logread"); return 1; }
  char *raw;
  /* What there is: up to the end (dump), or the empty line that says so (follow). */
  while ((raw = next_line(fd)) && *raw) {
    double at;
    char *out = entry(raw, &at);
    if (out) keep(at, out);
  }
  if (kernel) kernel_messages();
  print_kept(last);
  if (!follow || !raw) return 0;
  /* Then each new entry; and the kernel's, looked at every half second. */
  for (;;) {
    struct pollfd p = { fd, POLLIN, 0 };
    int ready = buffered() ? 1 : poll(&p, 1, kernel ? 500 : -1);
    if (ready < 0 && errno != EINTR) return 1;
    if (ready > 0) {
      if (!(raw = next_line(fd))) return 0;
      double at;
      char *out = entry(raw, &at);
      if (out) keep(at, out);
    }
    if (kernel) kernel_messages();
    print_kept(-1);
  }
}
