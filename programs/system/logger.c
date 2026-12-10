/* logger: writes a line to the system log, through syslog(), as util-linux's does.

   logger [-i] [-s] [-t tag] [-p facility.level] [message ...]

   With no message, each line of standard input is one entry. The tag is the user's name ("user")
   unless -t gives one; -i adds the pid; -s writes the line to standard error as well; -p takes
   a facility and level by name (user.notice if not given) or a number. */
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <syslog.h>
#include <unistd.h>

static const struct { const char *name; int value; } FACILITIES[] = {
  { "kern", LOG_KERN }, { "user", LOG_USER }, { "mail", LOG_MAIL }, { "daemon", LOG_DAEMON }, { "auth", LOG_AUTH },
  { "syslog", LOG_SYSLOG }, { "lpr", LOG_LPR }, { "news", LOG_NEWS }, { "uucp", LOG_UUCP }, { "cron", LOG_CRON },
  { "authpriv", LOG_AUTHPRIV }, { "ftp", LOG_FTP }, { "local0", LOG_LOCAL0 }, { "local1", LOG_LOCAL1 }, { "local2", LOG_LOCAL2 },
  { "local3", LOG_LOCAL3 }, { "local4", LOG_LOCAL4 }, { "local5", LOG_LOCAL5 }, { "local6", LOG_LOCAL6 }, { "local7", LOG_LOCAL7 },
};
static const char *const LEVELS[] = { "emerg", "alert", "crit", "err", "warning", "notice", "info", "debug" };

static int level_of(const char *name) {
  for (int i = 0; i < 8; i++) if (!strcasecmp(name, LEVELS[i])) return i;
  if (!strcasecmp(name, "error")) return LOG_ERR;
  if (!strcasecmp(name, "warn")) return LOG_WARNING;
  if (!strcasecmp(name, "panic")) return LOG_EMERG;
  return -1;
}

/* "facility.level", "level" or a number. -1 if it is none of those. */
static int priority_of(const char *text) {
  char *end;
  long n = strtol(text, &end, 10);
  if (*text && !*end) return n >= 0 && n <= 191 ? (int)n : -1;
  const char *dot = strchr(text, '.');
  if (!dot) { int l = level_of(text); return l < 0 ? -1 : LOG_USER | l; }
  int l = level_of(dot + 1);
  for (size_t i = 0; i < sizeof FACILITIES / sizeof *FACILITIES; i++)
    if (strlen(FACILITIES[i].name) == (size_t)(dot - text) && !strncasecmp(text, FACILITIES[i].name, (size_t)(dot - text))) return l < 0 ? -1 : FACILITIES[i].value | l;
  return -1;
}

int main(int argc, char **argv) {
  const char *tag = NULL;
  int priority = LOG_USER | LOG_NOTICE, options = 0, c;
  while ((c = getopt(argc, argv, "ist:p:h")) != -1) {
    switch (c) {
      case 'i': options |= LOG_PID; break;
      case 's': options |= LOG_PERROR; break;
      case 't': tag = optarg; break;
      case 'p':
        priority = priority_of(optarg);
        if (priority < 0) { fprintf(stderr, "logger: unknown priority '%s'\n", optarg); return 1; }
        break;
      default:
        fprintf(stderr, "Usage: logger [-i] [-s] [-t tag] [-p facility.level] [message ...]\n");
        return c == 'h' ? 0 : 1;
    }
  }
  if (!tag) { const char *user = getlogin(); tag = user && *user ? user : "user"; }
  openlog(tag, options, priority & LOG_FACMASK);
  if (optind < argc) {
    size_t n = 1;
    for (int i = optind; i < argc; i++) n += strlen(argv[i]) + 1;
    char *line = malloc(n);
    if (!line) return 1;
    line[0] = 0;
    for (int i = optind; i < argc; i++) { if (i > optind) strcat(line, " "); strcat(line, argv[i]); }
    syslog(priority, "%s", line);
  } else {
    char *line = NULL;
    size_t size = 0;
    ssize_t r;
    while ((r = getline(&line, &size, stdin)) > 0) {
      if (line[r - 1] == '\n') line[r - 1] = 0;
      if (*line) syslog(priority, "%s", line);
    }
  }
  closelog();
  return 0;
}
