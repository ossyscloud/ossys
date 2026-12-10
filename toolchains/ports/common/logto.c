// Linked into the GTK programs of the ports (every GTK app: Mousepad, AbiWord, Gnumeric, Geany) so that their !Run can stay of the plain form,
// which has no redirection: when OSSYS_LOG_TO names a file, the program's standard output and
// error go to it from before main, as `>file 2>&1` would have sent them. A GTK program on OSSys says harmless
// things at its start (GModule cannot open the program itself, being static), and the Filer shows a console
// for a program that prints. The variable is taken out of the environment, so the program's own children
// (a terminal, a build command) write where they were given. BSD-3-Clause, OSSys's own.
//
// `OSSYS_LOG_TO=syslog:<tag>` sends them to the system log instead: descriptors 1 and 2 become the
// write end of a pipe, and a thread (every GTK program is threaded) reads lines from it and hands each to
// syslog() under the tag, so `logread -e <tag>` and the task manager's Show log have them. A line that GTK
// marks as a critical or error is logged as LOG_ERR, a warning as LOG_WARNING, the rest as LOG_INFO.
#include <fcntl.h>
#include <pthread.h>
#include <stdlib.h>
#include <string.h>
#include <syslog.h>
#include <unistd.h>

static void *to_syslog(void *arg) {
  int fd = (int)(long)arg;
  char buf[2048];
  size_t n = 0;
  for (;;) {
    ssize_t r = read(fd, buf + n, sizeof buf - 1 - n);
    if (r <= 0) {
      if (r < 0 && n < sizeof buf - 1) continue;
      if (r == 0) break;
    } else n += (size_t)r;
    size_t start = 0;
    for (size_t i = 0; i < n; i++) {
      if (buf[i] != '\n') continue;
      buf[i] = 0;
      const char *line = buf + start;
      if (*line) {
        int level = LOG_INFO;
        if (strstr(line, "-CRITICAL") || strstr(line, "-ERROR")) level = LOG_ERR;
        else if (strstr(line, "-WARNING")) level = LOG_WARNING;
        syslog(level, "%s", line);
      }
      start = i + 1;
    }
    if (start == 0 && n >= sizeof buf - 1) {  // a line too long: send it as it is
      buf[n] = 0;
      syslog(LOG_INFO, "%s", buf);
      n = 0;
    } else {
      memmove(buf, buf + start, n - start);
      n -= start;
    }
  }
  if (n) { buf[n] = 0; syslog(LOG_INFO, "%s", buf); }
  return 0;
}

static void log_syslog(const char *tag) {
  int p[2];
  if (pipe(p) < 0) return;
  openlog(strdup(tag), LOG_PID, LOG_USER);
  pthread_t t;
  pthread_attr_t a;
  pthread_attr_init(&a);
  pthread_attr_setdetachstate(&a, PTHREAD_CREATE_DETACHED);
  if (pthread_create(&t, &a, to_syslog, (void *)(long)p[0]) != 0) { close(p[0]); close(p[1]); return; }
  dup2(p[1], 1);
  dup2(p[1], 2);
  close(p[1]);
}

__attribute__((constructor)) static void ossys_log_to(void) {
  const char *path = getenv("OSSYS_LOG_TO");
  if (!path || !*path) return;
  if (!strncmp(path, "syslog:", 7)) {
    char *tag = strdup(path + 7);
    unsetenv("OSSYS_LOG_TO");
    if (tag && *tag) log_syslog(tag);
    return;
  }
  int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
  unsetenv("OSSYS_LOG_TO");
  if (fd < 0) return;
  dup2(fd, 1);
  dup2(fd, 2);
  close(fd);
}
