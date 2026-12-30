/* crontab: the user's crontab, $HOME/.config/cron/crontab (syntax in cron.h).

   crontab [file | -]      installs a crontab from a file or standard input, if every line can be read
   crontab -l              prints it
   crontab -e              edits it with $VISUAL, $EDITOR or vim, checking it before it is installed
   crontab -r [-i]         removes it (-i asks first)
   crontab -T [file | -]   checks a crontab and says what is wrong, installing nothing

   It writes the file whole under another name and renames it into place, then tells the cron service ("reload" on
   the socket @ossys-cron), which reads it again at once. The file lives in /home: it lasts as long as /home is kept
   (Dropbox, a host folder) and is lost with it when /home is in memory. -u is accepted only for the user. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <pwd.h>
#include <stddef.h>
#include <stdlib.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>
#include "cron.h"

static char home[PATH_MAX], dir[PATH_MAX], path[PATH_MAX];

static char *slurp(int fd, size_t *size) {
  size_t cap = 4096, n = 0;
  char *buf = malloc(cap);
  for (;;) {
    if (n + 1 >= cap) buf = realloc(buf, cap *= 2);
    ssize_t r = read(fd, buf + n, cap - n - 1);
    if (r < 0 && errno == EINTR) continue;
    if (r < 0) { free(buf); return NULL; }
    if (r == 0) break;
    n += (size_t)r;
  }
  buf[n] = 0;
  if (size) *size = n;
  return buf;
}

static char *read_path(const char *p) {
  int fd = !strcmp(p, "-") ? 0 : open(p, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return NULL;
  char *text = slurp(fd, NULL);
  if (fd) close(fd);
  return text;
}

/* Every line checked: the number of lines that are wrong, each said on standard error. */
static int check(const char *text, const char *name) {
  int wrong = 0, number = 0;
  for (const char *line = text; *line; ) {
    const char *end = strchr(line, '\n');
    size_t n = end ? (size_t)(end - line) : strlen(line);
    char *copy = strndup(line, n);
    if (n && copy[n - 1] == '\r') copy[n - 1] = 0;
    number++;
    line = end ? end + 1 : line + n;
    const char *p = cron_skip(copy);
    struct cron_when w;
    const char *command, *why;
    char vn[64], vv[256];
    if (*p && *p != '#' && !cron_env(p, vn, sizeof vn, vv, sizeof vv) && cron_parse(p, &w, &command, &why) < 0) {
      fprintf(stderr, "crontab: %s, line %d: %s:\n  %s\n", name, number, why, copy);
      wrong++;
    }
    free(copy);
  }
  return wrong;
}

/* Tells the cron service the crontab changed. Quiet if the service is not running: it reads the file when it starts. */
static void tell_service(void) {
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) return;
  struct sockaddr_un addr = { .sun_family = AF_UNIX };
  memcpy(addr.sun_path + 1, CRON_SOCKET, strlen(CRON_SOCKET));
  socklen_t len = (socklen_t)(offsetof(struct sockaddr_un, sun_path) + 1 + strlen(CRON_SOCKET));
  if (connect(fd, (struct sockaddr *)&addr, len) == 0 && write(fd, "reload\n", 7) == 7) {
    char reply[64];
    struct pollfd p = { fd, POLLIN, 0 };
    if (poll(&p, 1, 3000) > 0) { ssize_t r = read(fd, reply, sizeof reply); (void)r; }
  }
  close(fd);
}

static int install(const char *text) {
  mkdir(home, 0755);
  char up[PATH_MAX];
  snprintf(up, sizeof up, "%s/.config", home);
  mkdir(up, 0755);
  mkdir(dir, 0755);
  char tmp[PATH_MAX + 8];
  snprintf(tmp, sizeof tmp, "%s.new", path);
  int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
  if (fd < 0) { fprintf(stderr, "crontab: %s: %s\n", tmp, strerror(errno)); return 1; }
  size_t n = strlen(text), done = 0;
  while (done < n) {
    ssize_t w = write(fd, text + done, n - done);
    if (w < 0 && errno == EINTR) continue;
    if (w <= 0) { fprintf(stderr, "crontab: %s: %s\n", tmp, strerror(errno)); close(fd); unlink(tmp); return 1; }
    done += (size_t)w;
  }
  /* (A last line without its newline is given one, as cron would otherwise not read it everywhere.) */
  if (n && text[n - 1] != '\n' && write(fd, "\n", 1) != 1) { close(fd); unlink(tmp); return 1; }
  if (close(fd) < 0 || rename(tmp, path) < 0) { fprintf(stderr, "crontab: %s: %s\n", path, strerror(errno)); unlink(tmp); return 1; }
  tell_service();
  return 0;
}

static bool yes(const char *question) {
  fprintf(stderr, "%s (y/n) ", question);
  fflush(stderr);
  char answer[16];
  if (!fgets(answer, sizeof answer, stdin)) return false;
  return answer[0] == 'y' || answer[0] == 'Y';
}

static int edit(void) {
  /* (In /run, which no confined program reaches: what is there when the editor ends is what cron will run. ADR 0178.) */
  char tmp[] = "/run/crontab.XXXXXX";
  int fd = mkstemp(tmp);
  if (fd < 0) { perror("crontab: /run"); return 1; }
  char *was = read_path(path);
  if (was && *was && write(fd, was, strlen(was)) != (ssize_t)strlen(was)) { perror("crontab"); close(fd); unlink(tmp); return 1; }
  close(fd);
  const char *editor = getenv("VISUAL");
  if (!editor || !*editor) editor = getenv("EDITOR");
  if (!editor || !*editor) editor = "vim";
  for (;;) {
    char *command;
    if (asprintf(&command, "%s '%s'", editor, tmp) < 0) return 1;
    int status = system(command);
    free(command);
    if (status != 0) {
      fprintf(stderr, "crontab: \"%s\" ended with status %d: the crontab is as it was\n", editor, WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status));
      unlink(tmp);
      return 1;
    }
    char *now = read_path(tmp);
    if (!now) { perror("crontab"); unlink(tmp); return 1; }
    if (was ? !strcmp(now, was) : !*now) {
      fprintf(stderr, "crontab: no changes made to crontab\n");
      free(now);
      unlink(tmp);
      return 0;
    }
    if (check(now, "the edited crontab")) {
      free(now);
      if (yes("crontab: errors in crontab file. Do you want to retry the same edit?")) continue;
      fprintf(stderr, "crontab: edits left in %s\n", tmp);
      return 1;
    }
    int r = install(now);
    if (!r) fprintf(stderr, "crontab: installing new crontab\n");
    free(now);
    unlink(tmp);
    return r;
  }
}

static void usage(void) {
  fprintf(stderr, "Usage: crontab [file | -]       install a crontab\n"
                  "       crontab -l               list it\n"
                  "       crontab -e               edit it ($VISUAL, $EDITOR or vim)\n"
                  "       crontab -r [-i]          remove it (-i: ask first)\n"
                  "       crontab -T [file | -]    check one\n"
                  "The crontab is %s.\n", path);
}

int main(int argc, char **argv) {
  const char *h = getenv("HOME");
  snprintf(home, sizeof home, "%s", h && *h ? h : "/home");
  snprintf(dir, sizeof dir, "%s/%s", home, CRON_DIR);
  snprintf(path, sizeof path, "%s/%s", dir, CRON_FILE);
  char what = 0;
  bool ask = false;
  int c;
  while ((c = getopt(argc, argv, "lerTiu:h")) != -1) {
    switch (c) {
      case 'l': case 'e': case 'r': case 'T':
        if (what && what != c) { usage(); return 1; }
        what = (char)c;
        break;
      case 'i': ask = true; break;
      case 'u': {
        struct passwd *pw = getpwuid(getuid());
        if (!pw || strcmp(optarg, pw->pw_name)) { fprintf(stderr, "crontab: only your own crontab: %s is not you\n", optarg); return 1; }
        break;
      }
      default: usage(); return c == 'h' ? 0 : 1;
    }
  }
  const char *file = optind < argc ? argv[optind] : NULL;
  if (optind + 1 < argc || (file && what && what != 'T')) { usage(); return 1; }
  if (what == 'l') {
    char *text = read_path(path);
    if (!text) { fprintf(stderr, "no crontab for %s\n", getenv("USER") ? getenv("USER") : "user"); return 1; }
    fputs(text, stdout);
    return 0;
  }
  if (what == 'r') {
    if (access(path, F_OK) < 0) { fprintf(stderr, "no crontab for %s\n", getenv("USER") ? getenv("USER") : "user"); return 1; }
    if (ask && !yes("crontab: really delete your crontab?")) return 0;
    if (unlink(path) < 0) { fprintf(stderr, "crontab: %s: %s\n", path, strerror(errno)); return 1; }
    tell_service();
    return 0;
  }
  if (what == 'e') return edit();
  if (!file && what != 'T') { usage(); return 1; }
  const char *from = file ? file : "-";
  char *text = read_path(from);
  if (!text) { fprintf(stderr, "crontab: %s: %s\n", from, strerror(errno)); return 1; }
  int wrong = check(text, !strcmp(from, "-") ? "standard input" : from);
  if (wrong) {
    fprintf(stderr, "crontab: errors in crontab file, %s\n", what == 'T' ? "see above" : "can't install.");
    return 1;
  }
  if (what == 'T') return 0;
  return install(text);
}
