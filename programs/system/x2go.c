/* x2go: a small X2Go client. It starts, resumes, suspends, ends and lists sessions on an X2Go server,
 * and shows a session's windows on the local X server (DISPLAY), through nxproxy (the nx-libs port, a
 * separate program this one only runs).
 *
 *   x2go [options] user@host [command]     start a session (by default an xterm, rootless; with -w in a window)
 *   x2go -l user@host                      list the user's sessions on the server
 *   x2go -r <id> user@host                 resume a session
 *   x2go -s <id> user@host                 suspend a session
 *   x2go -t <id> user@host                 end (terminate) a session
 *
 * Options: -d <desktop> (a desktop session: KDE, GNOME, LXDE, XFCE, MATE, ... as the server names
 * them, in place of a command), -g <width>x<height> (the session's screen, 1024x768 unless given),
 * -k <layout> (keyboard layout, us), -L <link> (modem, isdn, adsl, wan or lan; adsl), -P <pack> (the
 * NX pack method, 16m-jpeg-9), -p <port> and -i <key file> (for ssh), -v (nxproxy's and ssh's own
 * messages on standard error; otherwise they go to ~/.x2go/<session>.log), -w (the session in one window:
 * below), -F (with -w: the session's screen follows the window's size), -N name (with -w: the window's title is
 * "X2Go: name", else "X2Go: user@host"), -D n (the screen's density, a whole number: the session is told a
 * resolution of 96 n dots to the inch, so that its desktop sizes its text for a screen of n times the pixels;
 * with -w the X server is told -density n and the session's size, -g's, is in the desktop's pixels, n times as
 * many of the session's each way. 1 unless given: the server is then held to one to one, XOSSYS_DENSITY=1, and
 * everything is as before).
 * No sound, file sharing, printing or clipboard.
 *
 * In one window (-w, for start and resume): a rooted X server of its own (X2GO_XSERVER, or Xossys) on
 * the first free display from :10, its screen -g's size, holds the session; a command is run as a
 * desktop session (type D), so its windows are inside that one too. With -F the X server is told -fill: it
 * keeps the agent's window the size of its screen, as a window manager would a maximised one, and the agent
 * (which x2goserver starts able to be resized) makes the session's screen the size of its window, so the
 * session follows the desktop's window when it is resized, started or resumed; without it the session keeps
 * -g's size. When the connection is
 * up, x2go prints "connected <session>" on standard output and from then on ignores a hang-up (its
 * terminal may go). Closing the window (the X server ends), or SIGINT or SIGTERM, suspends the session
 * on the server (x2gosuspend-session, as -s) and ends nxproxy, ssh and the X server; if the session or
 * its connection ends by itself, the X server is ended, which closes the window.
 *
 * One login: OpenSSH's connection sharing (ControlMaster=auto, ControlPersist 300 s, the socket in
 * /tmp/.x2go-<uid>/) carries every ssh this program runs, so that a password is asked once: by the
 * first, which becomes the master. Not with Dropbear's dbclient, nor when X2GO_SHARE is 0. With -w,
 * the master is told to stop (-O stop) at the end: it then ends once nothing else uses it.
 *
 * How (the order X2Go's own clients follow): every command on the server runs over its own ssh exec
 * channel. x2gostartagent starts the server's agent and prints its display, cookie, process, session
 * name and ports, one to a line, without waiting for the agent to listen. The session's pictures come
 * over a socket pair: one end is ssh -W localhost:<graphics port> (a forwarded connection on standard
 * input and output; Dropbear's dbclient says -B; tried again while the agent is not yet listening), the
 * other is handed to nxproxy as NX_COMMFD, so that it runs as the proxy beside the X server, with the
 * session's options in NX_DISPLAY. Once nxproxy says the remote proxy is connected, x2goruncommand
 * starts the program in the session. Resuming is x2goresume-session, which prints the new graphics
 * port, then the same socket pair. When the connection ends (the window closed, this program
 * interrupted, the network gone) the server's agent keeps the session, suspended.
 *
 * Environment: X2GO_SSH names the ssh program (ssh: OpenSSH's, which reads ~/.ssh/config and uses the
 * user's keys and ssh-agent; dbclient, Dropbear's, may be named instead), X2GO_NXPROXY the proxy (nxproxy),
 * looked for on PATH. */
#define _GNU_SOURCE
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define MAX_WORDS 64
#define CONNECT_TRIES 40     /* ssh -W attempts while the agent is not listening yet, ... */
#define CONNECT_PAUSE_MS 500 /* ... this far apart */
#define CONNECT_LIMIT_S 90   /* and no longer than this for the proxies to meet */

static struct {
  const char *target, *ssh, *nxproxy, *port, *key;
  const char *geometry, *link, *pack, *layout, *desktop, *xserver, *name;
  int verbose, window, follow, share, density;
} opt = {.density = 1, .geometry = "1024x768", .link = "adsl", .pack = "16m-jpeg-9", .layout = "us"};

static volatile sig_atomic_t stopping;
static void on_stop(int sig) { stopping = sig; }

static void die(const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  fputs("x2go: ", stderr);
  vfprintf(stderr, fmt, ap);
  fputc('\n', stderr);
  va_end(ap);
  exit(1);
}

static void note(const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  fputs("x2go: ", stderr);
  vfprintf(stderr, fmt, ap);
  fputc('\n', stderr);
  va_end(ap);
}

static double now(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec + t.tv_nsec / 1e9;
}

static void pause_ms(int ms) {
  struct timespec t = {ms / 1000, (ms % 1000) * 1000000L};
  while (nanosleep(&t, &t) < 0 && errno == EINTR && !stopping) {}
}

/* ---- Children ---- */

static int ended(pid_t *pid, int *status) {
  if (*pid <= 0) return 0;
  int st;
  pid_t r = waitpid(*pid, &st, WNOHANG);
  if (r != *pid) return 0;
  *pid = 0;
  if (status) *status = WIFEXITED(st) ? WEXITSTATUS(st) : 128 + WTERMSIG(st);
  return 1;
}

static void end_child(pid_t *pid) {
  if (*pid <= 0) return;
  kill(*pid, SIGTERM);
  for (int i = 0; i < 40 && !ended(pid, NULL); i++) pause_ms(50);
  if (*pid > 0) { kill(*pid, SIGKILL); waitpid(*pid, NULL, 0); *pid = 0; }
}

/* ---- Words for the server's shell ---- */

static char *xstrdup(const char *s) {
  char *d = strdup(s);
  if (!d) die("out of memory");
  return d;
}

/* One word quoted for a POSIX shell: as it is when it has nothing the shell treats specially. */
static void append_quoted(char **buf, size_t *len, size_t *cap, const char *w) {
  int plain = *w != '\0';
  for (const char *p = w; *p; p++)
    if (!isalnum((unsigned char)*p) && !strchr("_./:=@%+,-", *p)) plain = 0;
  size_t need = *len + strlen(w) * 4 + 4;
  if (need > *cap) {
    *cap = need * 2;
    *buf = realloc(*buf, *cap);
    if (!*buf) die("out of memory");
  }
  char *o = *buf + *len;
  if (*len) *o++ = ' ';
  if (plain) {
    o = stpcpy(o, w);
  } else {
    *o++ = '\'';
    for (const char *p = w; *p; p++) {
      if (*p == '\'') o = stpcpy(o, "'\\''");
      else *o++ = *p;
    }
    *o++ = '\'';
  }
  *o = '\0';
  *len = o - *buf;
}

/* A command for the server, as one string its login shell reads. */
static char *shell_line(const char *const words[]) {
  char *buf = NULL;
  size_t len = 0, cap = 0;
  for (int i = 0; words[i]; i++) append_quoted(&buf, &len, &cap, words[i]);
  return buf ? buf : xstrdup("");
}

/* X2Go carries a command's spaces as X2GO_SPACE_CHAR through x2gostartagent and x2goruncommand. */
static char *x2go_spaces(const char *cmd) {
  size_t n = 1;
  for (const char *p = cmd; *p; p++) n += *p == ' ' ? 15 : 1;
  char *out = malloc(n), *o = out;
  if (!out) die("out of memory");
  for (const char *p = cmd; *p; p++) {
    if (*p == ' ') o = stpcpy(o, "X2GO_SPACE_CHAR");
    else *o++ = *p;
  }
  *o = '\0';
  return out;
}

/* ---- ssh ---- */

static char control_path[96]; /* "ControlPath=/tmp/.x2go-<uid>/%C" when sharing */

/* The ssh command line up to the host: program, port, key, and the shared connection. Returns the number of words. */
static int ssh_words(const char *argv[]) {
  int n = 0;
  argv[n++] = opt.ssh;
  if (opt.port) { argv[n++] = "-p"; argv[n++] = opt.port; }
  if (opt.key) { argv[n++] = "-i"; argv[n++] = opt.key; }
  if (opt.share) {
    argv[n++] = "-o"; argv[n++] = "ControlMaster=auto";
    argv[n++] = "-o"; argv[n++] = control_path;
    argv[n++] = "-o"; argv[n++] = "ControlPersist=300";
  }
  return n;
}

/* Sharing is for OpenSSH's ssh (not dbclient), in a directory of this user's alone on /tmp. */
static void setup_sharing(void) {
  const char *base = strrchr(opt.ssh, '/'), *off = getenv("X2GO_SHARE");
  if (strcmp(base ? base + 1 : opt.ssh, "dbclient") == 0 || (off && strcmp(off, "0") == 0)) return;
  char dir[64];
  struct stat st;
  snprintf(dir, sizeof dir, "/tmp/.x2go-%u", (unsigned)getuid());
  if (mkdir(dir, 0700) < 0 && errno != EEXIST) return;
  if (lstat(dir, &st) < 0 || !S_ISDIR(st.st_mode) || st.st_uid != getuid() || (st.st_mode & 077)) return;
  snprintf(control_path, sizeof control_path, "ControlPath=%s/%%C", dir);
  opt.share = 1;
}

/* Tells a shared connection's master to take no more and to end once nothing uses it. */
static void stop_sharing(void) {
  if (!opt.share) return;
  const char *argv[MAX_WORDS];
  int n = ssh_words(argv);
  argv[n++] = "-O";
  argv[n++] = "stop";
  argv[n++] = opt.target;
  argv[n] = NULL;
  pid_t pid = fork();
  if (pid < 0) return;
  if (pid == 0) {
    int null = open("/dev/null", O_RDWR);
    if (null >= 0) { dup2(null, 0); dup2(null, 1); dup2(null, 2); }
    execvp(argv[0], (char *const *)argv);
    _exit(127);
  }
  while (waitpid(pid, NULL, 0) < 0 && errno == EINTR) {}
}

/* Runs a command on the server over its own exec channel; returns what it printed (and its status). */
static char *remote(const char *const words[], int *status) {
  const char *argv[MAX_WORDS];
  int n = ssh_words(argv);
  argv[n++] = opt.target;
  char *line = shell_line(words);
  argv[n++] = line;
  argv[n] = NULL;
  int out[2];
  if (pipe(out) < 0) die("pipe: %s", strerror(errno));
  pid_t pid = fork();
  if (pid < 0) die("fork: %s", strerror(errno));
  if (pid == 0) {
    int null = open("/dev/null", O_RDONLY);
    if (null >= 0) dup2(null, 0);
    dup2(out[1], 1);
    close(out[0]);
    close(out[1]);
    execvp(argv[0], (char *const *)argv);
    fprintf(stderr, "x2go: cannot run %s: %s\n", argv[0], strerror(errno));
    _exit(127);
  }
  close(out[1]);
  size_t len = 0, cap = 4096;
  char *buf = malloc(cap);
  if (!buf) die("out of memory");
  for (;;) {
    if (len + 1024 > cap && !(buf = realloc(buf, cap *= 2))) die("out of memory");
    ssize_t r = read(out[0], buf + len, cap - len - 1);
    if (r < 0 && errno == EINTR) continue;
    if (r <= 0) break;
    len += r;
  }
  buf[len] = '\0';
  close(out[0]);
  int st;
  while (waitpid(pid, &st, 0) < 0 && errno == EINTR) {}
  *status = WIFEXITED(st) ? WEXITSTATUS(st) : 128 + WTERMSIG(st);
  free(line);
  return buf;
}

/* Splits text into its lines (in place); returns how many. */
static int lines_of(char *text, char *lines[], int max) {
  int n = 0;
  for (char *p = text; *p && n < max;) {
    char *e = strchr(p, '\n');
    if (e) *e = '\0';
    size_t l = strlen(p);
    if (l && p[l - 1] == '\r') p[l - 1] = '\0';
    lines[n++] = p;
    if (!e) break;
    p = e + 1;
  }
  return n;
}

static int all_digits(const char *s) {
  if (!*s) return 0;
  for (; *s; s++) if (!isdigit((unsigned char)*s)) return 0;
  return 1;
}

static int is_cookie(const char *s) {
  size_t n = strlen(s);
  if (n < 16) return 0;
  for (; *s; s++) if (!isxdigit((unsigned char)*s)) return 0;
  return 1;
}

/* ---- A session ---- */

struct session {
  char display[16], cookie[128], agent[16], id[256], gr_port[16], snd_port[16], fs_port[16];
  char type; /* D desktop (also a command with -w), R rootless */
  const char *command;
};

/* x2gostartagent's answer: display, cookie, agent process, session, graphics, sound and file-sharing
 * ports, one to a line (after anything else the server's shell printed first). */
static int parse_start(char *text, struct session *s) {
  char *l[256];
  int n = lines_of(text, l, 256);
  for (int i = 0; i + 7 <= n; i++) {
    if (all_digits(l[i]) && is_cookie(l[i + 1]) && all_digits(l[i + 2]) && *l[i + 3] && !strpbrk(l[i + 3], " \t|") &&
        all_digits(l[i + 4]) && all_digits(l[i + 5]) && all_digits(l[i + 6]) && strlen(l[i + 3]) < sizeof s->id &&
        strlen(l[i]) < sizeof s->display && strlen(l[i + 1]) < sizeof s->cookie && strlen(l[i + 2]) < sizeof s->agent &&
        strlen(l[i + 4]) < sizeof s->gr_port && strlen(l[i + 5]) < sizeof s->snd_port && strlen(l[i + 6]) < sizeof s->fs_port) {
      strcpy(s->display, l[i]);
      strcpy(s->cookie, l[i + 1]);
      strcpy(s->agent, l[i + 2]);
      strcpy(s->id, l[i + 3]);
      strcpy(s->gr_port, l[i + 4]);
      strcpy(s->snd_port, l[i + 5]);
      strcpy(s->fs_port, l[i + 6]);
      return 0;
    }
  }
  return -1;
}

/* One line of x2golistsessions: agent pid|session|display|server|R or S|created|cookie|client|graphics
 * port|sound port|last used|user|seconds|file-sharing port|... */
#define LIST_FIELDS 16
static int split_bars(char *line, char *f[], int max) {
  int n = 0;
  for (char *p = line; n < max;) {
    f[n++] = p;
    char *e = strchr(p, '|');
    if (!e) break;
    *e = '\0';
    p = e + 1;
  }
  return n;
}

static void print_list(char *text) {
  char *l[512];
  int n = lines_of(text, l, 512), shown = 0;
  for (int i = 0; i < n; i++) {
    char *f[LIST_FIELDS];
    if (split_bars(l[i], f, LIST_FIELDS) < 13 || !all_digits(f[0])) continue;
    if (!shown++) printf("%-44s %-7s %-6s %-19s %s\n", "SESSION", "DISPLAY", "STATE", "CREATED", "PORT");
    printf("%-44s %-7s %-6s %-19s %s\n", f[1], f[2], f[4], f[5], f[8]);
  }
  if (!shown) printf("no sessions\n");
}

/* Finds a session in x2golistsessions' answer, for its display and cookie. */
static int find_listed(char *text, struct session *s) {
  char *l[512];
  int n = lines_of(text, l, 512);
  for (int i = 0; i < n; i++) {
    char *f[LIST_FIELDS];
    if (split_bars(l[i], f, LIST_FIELDS) < 13 || strcmp(f[1], s->id) != 0) continue;
    if (strlen(f[2]) >= sizeof s->display || strlen(f[6]) >= sizeof s->cookie || strlen(f[0]) >= sizeof s->agent) return -1;
    strcpy(s->agent, f[0]);
    strcpy(s->display, f[2]);
    strcpy(s->cookie, f[6]);
    /* (Its ports as they stand: x2goresume-session names them only when it had to change one.) */
    if (all_digits(f[8]) && strlen(f[8]) < sizeof s->gr_port) strcpy(s->gr_port, f[8]);
    if (all_digits(f[9]) && strlen(f[9]) < sizeof s->snd_port) strcpy(s->snd_port, f[9]);
    return f[4][0];
  }
  return -1;
}

/* ---- The graphics channel ---- */

static char *home_dir(void) {
  const char *h = getenv("HOME");
  return xstrdup(h && *h ? h : "/tmp");
}

static int log_fd = -1; /* where nxproxy's and ssh's own messages go (standard error with -v) */

static void open_log(const struct session *s) {
  if (opt.verbose) { log_fd = dup(2); return; }
  char *home = home_dir(), path[1024];
  snprintf(path, sizeof path, "%s/.x2go", home);
  mkdir(path, 0700);
  snprintf(path, sizeof path, "%s/.x2go/%s.log", home, s->id);
  log_fd = open(path, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0600);
  if (log_fd < 0) log_fd = open("/dev/null", O_WRONLY | O_CLOEXEC);
  free(home);
}

/* Starts ssh -W localhost:<port> on `end` (its standard input and output): -B for Dropbear's dbclient. */
static pid_t start_tunnel(const struct session *s, int end) {
  const char *argv[MAX_WORDS];
  char to[64];
  snprintf(to, sizeof to, "localhost:%s", s->gr_port);
  int n = ssh_words(argv);
  const char *base = strrchr(opt.ssh, '/');
  argv[n++] = strcmp(base ? base + 1 : opt.ssh, "dbclient") == 0 ? "-B" : "-W";
  argv[n++] = to;
  argv[n++] = opt.target;
  argv[n] = NULL;
  pid_t pid = fork();
  if (pid < 0) die("fork: %s", strerror(errno));
  if (pid == 0) {
    dup2(end, 0);
    dup2(end, 1);
    if (log_fd >= 0) dup2(log_fd, 2);
    execvp(argv[0], (char *const *)argv);
    fprintf(stderr, "x2go: cannot run %s: %s\n", argv[0], strerror(errno));
    _exit(127);
  }
  return pid;
}

/* Starts nxproxy beside the X server: `end` is the session's connection, stderr comes back on `err`. */
static pid_t start_proxy(const struct session *s, int end, int err) {
  char *home = home_dir(), root[1024], options[2048], fd[16];
  snprintf(root, sizeof root, "%s/.x2go", home);
  mkdir(root, 0700);
  /* (Link speed, pack method and caches are the agent's side's to choose, from what x2gostartagent was
   * given: this side's nxproxy ignores them, with a warning each, so they are not repeated here.) */
  snprintf(options, sizeof options, "nx/nx,root=%s,id=%s,cookie=%s:%s", root, s->id, s->cookie, s->display);
  snprintf(fd, sizeof fd, "%d", end);
  free(home);
  pid_t pid = fork();
  if (pid < 0) die("fork: %s", strerror(errno));
  if (pid == 0) {
    int null = open("/dev/null", O_RDONLY);
    if (null >= 0) dup2(null, 0);
    dup2(err, 2);
    fcntl(end, F_SETFD, 0);
    setenv("NX_COMMFD", fd, 1);
    setenv("NX_DISPLAY", options, 1);
    execlp(opt.nxproxy, opt.nxproxy, "-S", (char *)NULL);
    fprintf(stderr, "x2go: cannot run %s: %s\n", opt.nxproxy, strerror(errno));
    _exit(127);
  }
  return pid;
}

/* x2goruncommand, in the background on the server: the program in the session. */
static pid_t start_command(const struct session *s) {
  char *cmd = x2go_spaces(s->command), type[2] = {s->type, 0};
  const char *words[] = {"setsid", "x2goruncommand", s->display, s->agent, s->id, s->snd_port, cmd, "none", type, NULL};
  char *line = shell_line(words);
  size_t n = strlen(line) + 64;
  char *full = malloc(n);
  if (!full) die("out of memory");
  snprintf(full, n, "%s 1>/dev/null 2>/dev/null & exit", line);
  const char *argv[MAX_WORDS];
  int k = ssh_words(argv);
  argv[k++] = opt.target;
  argv[k++] = full;
  argv[k] = NULL;
  pid_t pid = fork();
  if (pid < 0) die("fork: %s", strerror(errno));
  if (pid == 0) {
    int null = open("/dev/null", O_RDWR);
    if (null >= 0) { dup2(null, 0); dup2(null, 1); }
    if (log_fd >= 0) dup2(log_fd, 2);
    execvp(argv[0], (char *const *)argv);
    _exit(127);
  }
  free(cmd); free(line); free(full);
  return pid;
}

/* ---- The session's own window (-w) ---- */

static pid_t xserver;

/* A rooted X server of its own on the first free display from :10, its screen -g's size: one window on the
 * desktop holding the whole session. Waits until it accepts connections (-displayfd); sets DISPLAY to it. */
static int start_xserver(void) {
  int failed = 0;
  for (int n = 10; n < 100 && failed < 3; n++) {
    char sock[64], lock[64], display[16], fd[16];
    snprintf(sock, sizeof sock, "/tmp/.X11-unix/X%d", n);
    snprintf(lock, sizeof lock, "/tmp/.X%d-lock", n);
    if (access(sock, F_OK) == 0 || access(lock, F_OK) == 0) continue;
    int ready[2];
    if (pipe2(ready, O_CLOEXEC) < 0) die("pipe: %s", strerror(errno));
    snprintf(display, sizeof display, ":%d", n);
    snprintf(fd, sizeof fd, "%d", ready[1]);
    pid_t pid = fork();
    if (pid < 0) die("fork: %s", strerror(errno));
    if (pid == 0) {
      int null = open("/dev/null", O_RDWR);
      if (null >= 0) dup2(null, 0);
      if (log_fd >= 0) { dup2(log_fd, 1); dup2(log_fd, 2); }
      fcntl(ready[1], F_SETFD, 0);
      /* (The window's title: "X2Go: " and the connection's name, -N, or user@host.) */
      char title[160];
      snprintf(title, sizeof title, "X2Go: %s", opt.name ? opt.name : opt.target);
      char density[16];
      snprintf(density, sizeof density, "%d", opt.density);
      /* (At 1 the server is held to it, whatever the screen's density: the session's size is then its pixels, as asked.) */
      if (opt.density <= 1) setenv("XOSSYS_DENSITY", "1", 1);
      /* (-F: the server keeps the agent's window the size of its screen, the desktop's window, as a window manager
       * would a maximised one; the agent sizes the session's screen by its window.) */
      char *args[16];
      int n = 0;
      args[n++] = (char *)opt.xserver; args[n++] = display; args[n++] = "-screen"; args[n++] = (char *)opt.geometry;
      args[n++] = "-displayfd"; args[n++] = fd; args[n++] = "-noreset"; args[n++] = "-title"; args[n++] = title;
      if (opt.density > 1) { args[n++] = "-density"; args[n++] = density; }
      if (opt.follow) args[n++] = "-fill";
      args[n] = NULL;
      execvp(opt.xserver, args);
      dprintf(2, "x2go: cannot run %s: %s\n", opt.xserver, strerror(errno));
      _exit(127);
    }
    close(ready[1]);
    char said[16];
    size_t got = 0;
    double began = now();
    int up = 0;
    while (!stopping && now() - began < 30) {
      struct pollfd p = {.fd = ready[0], .events = POLLIN};
      if (poll(&p, 1, 100) > 0) {
        ssize_t r = read(ready[0], said + got, sizeof said - 1 - got);
        if (r <= 0) break;
        got += r;
        said[got] = '\0';
        if (strchr(said, '\n')) { up = 1; break; }
      }
      if (ended(&pid, NULL)) break;
    }
    close(ready[0]);
    if (up) {
      xserver = pid;
      setenv("DISPLAY", display, 1);
      note("the session's window is X display %s", display);
      return 0;
    }
    end_child(&pid);
    if (stopping) return -1;
    failed++;
  }
  note("could not start an X server for the session's window (%s)", opt.xserver);
  return -1;
}

enum { STARTING, CONNECTED, RUNNING };

/* Connects the session's graphics to the X server and stays until the connection ends. */
static int simple(const char *what, const char *id);

static int attach(const struct session *s, int start_program) {
  if (!opt.window && !getenv("DISPLAY")) die("no DISPLAY: start an X server first");
  open_log(s);
  if (opt.window && start_xserver() < 0) {
    /* (The session is there on the server, not yet shown: it is left suspended, as a closed window leaves it.) */
    simple("x2gosuspend-session", s->id);
    stop_sharing();
    return 1;
  }
  int sp[2], err[2];
  if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, sp) < 0) die("socketpair: %s", strerror(errno));
  if (pipe2(err, O_CLOEXEC) < 0) die("pipe: %s", strerror(errno));
  pid_t proxy = start_proxy(s, sp[0], err[1]);
  close(sp[0]);
  close(err[1]);
  /* This program keeps its own copy of the tunnel's end until the proxies have met, so that an ssh
   * that gave up (the agent not yet listening) leaves nxproxy waiting, not at the end of its input:
   * the next ssh takes over the same end. ssh reads nothing from it before its channel opens (OpenSSH's
   * stdio forward, as Dropbear's -B). */
  int tunnel_end = sp[1], tries = 1, state = STARTING, proxy_status = 0;
  pid_t tunnel = start_tunnel(s, tunnel_end), command = 0;
  double began = now(), retry_at = 0;
  char buf[4096];
  size_t have = 0;
  int err_open = 1, closed = 0;
  while (proxy > 0) {
    if (stopping) { note(opt.window ? "stopping: suspending the session" : "stopping (the session stays on the server, suspended)"); break; }
    if (opt.window && ended(&xserver, NULL)) { closed = 1; note("the session's window was closed: suspending the session"); break; }
    struct pollfd p = {.fd = err_open ? err[0] : -1, .events = POLLIN};
    int r = poll(&p, 1, 200);
    if (r > 0 && err_open) {
      ssize_t got = read(err[0], buf + have, sizeof buf - 1 - have);
      if (got <= 0) err_open = 0;
      else {
        have += got;
        buf[have] = '\0';
        char *line = buf, *nl;
        while ((nl = strchr(line, '\n'))) {
          *nl = '\0';
          if (log_fd >= 0) dprintf(log_fd, "%s\n", line);
          if (state == STARTING && (strstr(line, "Connection with remote proxy completed") ||
                                    (strstr(line, "Connection to remote proxy") && strstr(line, "established")))) {
            state = CONNECTED;
            note("connected to session %s (display %s)", s->id, s->display);
            close(tunnel_end);
            tunnel_end = -1;
            if (start_program) command = start_command(s);
            if (opt.window) {
              /* (The terminal x2go was started on may go now: what it hears of that is not a reason to stop.) */
              signal(SIGHUP, SIG_IGN);
              printf("connected %s\n", s->id);
              fflush(stdout);
            }
          } else if (state != RUNNING && strstr(line, "Established X server connection")) {
            state = RUNNING;
            note("running");
          }
          line = nl + 1;
        }
        have = strlen(line);
        memmove(buf, line, have + 1);
        if (have == sizeof buf - 1) have = 0; /* a line too long to keep: dropped */
      }
    }
    int tstatus;
    if (ended(&tunnel, &tstatus)) {
      if (state == STARTING) {
        if (tries >= CONNECT_TRIES) { note("the session's agent never answered on port %s", s->gr_port); break; }
        retry_at = now() + CONNECT_PAUSE_MS / 1000.0;
      } else {
        note("the connection to the server ended");
      }
    }
    if (state == STARTING && tunnel == 0 && retry_at && now() >= retry_at) {
      retry_at = 0;
      tries++;
      tunnel = start_tunnel(s, tunnel_end);
    }
    if (state == STARTING && now() - began > CONNECT_LIMIT_S) { note("timed out connecting to the session"); break; }
    int cstatus;
    if (ended(&command, &cstatus) && cstatus != 0) note("x2goruncommand could not be started (status %d)", cstatus);
    if (ended(&proxy, &proxy_status) && opt.window) {
      /* (Closing the window ends the X server, and nxproxy with it: which went first is a matter of chance.) */
      for (int i = 0; i < 6 && !closed; i++) {
        pause_ms(50);
        if (ended(&xserver, NULL)) closed = 1;
      }
      if (closed) note("the session's window was closed: suspending the session");
    }
  }
  int was_running = proxy == 0, suspend = opt.window && (closed || stopping);
  end_child(&proxy);
  if (tunnel_end >= 0) close(tunnel_end);
  end_child(&tunnel);
  end_child(&command);
  close(err[0]);
  /* (The window goes with its server: closed by the user, or now, as the session's connection has ended.) */
  end_child(&xserver);
  if (suspend && simple("x2gosuspend-session", s->id) == 0) note("session %s suspended", s->id);
  if (opt.window) stop_sharing();
  if (suspend) return 0;
  if (state == STARTING) {
    note("could not connect to the session%s", opt.verbose ? "" : " (nxproxy's messages are in ~/.x2go/<session>.log)");
    return 1;
  }
  if (was_running) note("the session's connection closed (nxproxy ended with status %d)", proxy_status);
  if (opt.window) printf("session %s ended, or its connection did: if it is listed as suspended, resume it with x2go -r %s %s\n", s->id, s->id, opt.target);
  else printf("session %s is suspended on the server unless it ended: resume it with x2go -r %s %s\n", s->id, s->id, opt.target);
  return 0;
}

/* ---- Commands ---- */

static int start(const char *command) {
  struct session s = {0};
  s.type = opt.desktop || opt.window ? 'D' : 'R';
  s.command = opt.desktop ? opt.desktop : command ? command : "xterm";
  char *cmd = x2go_spaces(s.command), type[2] = {s.type, 0}, kbtype[64];
  snprintf(kbtype, sizeof kbtype, "pc105/%s", opt.layout);
  /* (At a density above 1 the agent is given its resolution, as X2Go's own clients do: X2GODPI before the
   * command, which the server's login shell takes as the command's environment.) */
  char dpi[32];
  snprintf(dpi, sizeof dpi, "X2GODPI=%d", 96 * opt.density);
  const char *words[] = {dpi, "x2gostartagent", opt.geometry, opt.link, opt.pack, "unix-kde-depth_24", opt.layout, kbtype, "1",
                         type, cmd, "none", NULL};
  int status;
  char *out = remote(opt.density > 1 ? words : words + 1, &status);
  char *copy = xstrdup(out);
  if (status != 0 || parse_start(out, &s) < 0) {
    fprintf(stderr, "x2go: x2gostartagent did not start a session (status %d)%s\n%s", status, *copy ? ":" : "", copy);
    return 1;
  }
  free(copy); free(out); free(cmd);
  printf("session %s on display %s\n", s.id, s.display);
  fflush(stdout);
  return attach(&s, 1);
}

/* A session whose agent is in its full-screen mode: its size (WxH) in `size`, or 0 if it is not. The agent keeps the
 * mode it started in for the session's whole life (a resume's fullscreen= is ignored), and in it never follows its
 * window: it took it when it started with no window manager on the X server it drew on (OSSys before 1.2.7), or was
 * asked. Its log's last "Info: Screen [0] resized to geometry [WxH] fullscreen [n]." says. */
static int fixed_size(const char *id, char *size, size_t len) {
  const char *words[] = {"sh", "-c", "grep -h 'resized to geometry' \"$HOME/.x2go/C-$0/session.log\" 2>/dev/null | tail -n 1", id, NULL};
  int status;
  char *out = remote(words, &status);
  unsigned w, h;
  int full = 0;
  const char *at = strstr(out, "resized to geometry [");
  if (at && sscanf(at, "resized to geometry [%ux%u] fullscreen [%d]", &w, &h, &full) == 3 && full && w >= 64 && h >= 64 && w <= 16384 && h <= 16384)
    snprintf(size, len, "%ux%u", w, h);
  else
    full = 0;
  free(out);
  return full;
}

static int resume(const char *id) {
  struct session s = {0};
  if (strlen(id) >= sizeof s.id) die("session name too long");
  strcpy(s.id, id);
  int status;
  const char *list[] = {"x2golistsessions", NULL};
  char *out = remote(list, &status);
  int state = find_listed(out, &s);
  free(out);
  if (state < 0) die("no session %s on the server", id);
  if (state == 'R') note("session %s is running elsewhere: resuming it here", id);
  /* (-F: a session in the agent's full-screen mode cannot follow its window, so its window is made the session's own
   * size, on a screen of that size, so that nothing is cut off and there is no margin; the user is told why.) */
  static char size[32];
  if (opt.window && opt.follow && fixed_size(id, size, sizeof size)) {
    note("session %s is in the agent's full-screen mode (it was started so, as by OSSys before 1.2.7), which it keeps: it stays %s and does not follow its window; end it and start a new session for one that does", id, size);
    printf("fixed-size %s %s\n", id, size);
    fflush(stdout);
    opt.geometry = size;
    opt.follow = 0;
  }
  char kbtype[64];
  snprintf(kbtype, sizeof kbtype, "pc105/%s", opt.layout);
  /* ("0", the
   * keyboard not set by the script: told to set it, it ends by running setxkbmap on the agent's display, which waits
   * for the session to be connected, as this program waits for the script before it connects: neither moved until
   * the agent gave up. The agent takes the layout from its options, kbtype, all the same.) */
  const char *words[] = {"x2goresume-session", id, opt.geometry, opt.link, opt.pack, opt.layout, kbtype, "0", "none", NULL};
  out = remote(words, &status);
  if (opt.verbose) fprintf(stderr, "x2go: x2goresume-session answered (status %d):\n%s", status, out);
  char *l[256];
  int n = lines_of(out, l, 256);
  for (int i = 0; i < n; i++) {
    if (strncmp(l[i], "gr_port=", 8) == 0 && all_digits(l[i] + 8) && strlen(l[i] + 8) < sizeof s.gr_port) strcpy(s.gr_port, l[i] + 8);
    else if (strncmp(l[i], "sound_port=", 11) == 0 && strlen(l[i] + 11) < sizeof s.snd_port) strcpy(s.snd_port, l[i] + 11);
  }
  free(out);
  /* (No port named: the session keeps those it was listed with.) */
  if (status != 0 || !*s.gr_port) die("x2goresume-session did not resume the session (status %d)", status);
  printf("session %s on display %s\n", s.id, s.display);
  fflush(stdout);
  return attach(&s, 0);
}

static int simple(const char *what, const char *id) {
  const char *words[] = {what, id, NULL};
  int status;
  char *out = remote(words, &status);
  fputs(out, stdout);
  free(out);
  if (status != 0) note("%s ended with status %d", what, status);
  return status != 0;
}

static void usage(void) {
  fputs("usage: x2go [-w [-F] [-N name]] [-D density] [-d desktop] [-g WxH] [-k layout] [-L link] [-P pack] [-p port] [-i key] [-v] user@host [command]\n"
        "       x2go -l user@host             list sessions\n"
        "       x2go -r|-s|-t id user@host    resume, suspend or end a session\n", stderr);
  exit(2);
}

int main(int argc, char **argv) {
  char action = 0;
  const char *id = NULL;
  int c;
  while ((c = getopt(argc, argv, "+lr:s:t:d:g:k:L:P:p:i:N:D:vwFh")) != -1) {
    switch (c) {
      case 'l': action = 'l'; break;
      case 'r': case 's': case 't': action = c; id = optarg; break;
      case 'd': opt.desktop = optarg; break;
      case 'g': opt.geometry = optarg; break;
      case 'k': opt.layout = optarg; break;
      case 'L': opt.link = optarg; break;
      case 'P': opt.pack = optarg; break;
      case 'p': opt.port = optarg; break;
      case 'i': opt.key = optarg; break;
      case 'v': opt.verbose = 1; break;
      case 'w': opt.window = 1; break;
      case 'N': opt.name = optarg; break;
      case 'F': opt.follow = 1; break;
      case 'D': opt.density = atoi(optarg); break;
      default: usage();
    }
  }
  if (opt.density < 1 || opt.density > 4) die("a density is 1 to 4");
  /* (In a window of its own the session's screen is the X server's, n times -g's size each way.) */
  static char scaled[32];
  unsigned gw, gh;
  if (opt.window && opt.density > 1 && sscanf(opt.geometry, "%ux%u", &gw, &gh) == 2) {
    snprintf(scaled, sizeof scaled, "%ux%u", gw * opt.density, gh * opt.density);
    opt.geometry = scaled;
  }
  if (optind >= argc) usage();
  opt.target = argv[optind++];
  const char *command = NULL;
  char *joined = NULL;
  if (optind < argc) {
    if (action) usage();
    size_t n = 1;
    for (int i = optind; i < argc; i++) n += strlen(argv[i]) + 1;
    joined = calloc(n, 1);
    if (!joined) die("out of memory");
    for (int i = optind; i < argc; i++) { if (i > optind) strcat(joined, " "); strcat(joined, argv[i]); }
    command = joined;
  }
  if (id && (!*id || strpbrk(id, " \t\n'\"|;&$`\\"))) die("not a session name: %s", id);
  opt.ssh = getenv("X2GO_SSH") && *getenv("X2GO_SSH") ? getenv("X2GO_SSH") : "ssh";
  opt.nxproxy = getenv("X2GO_NXPROXY") && *getenv("X2GO_NXPROXY") ? getenv("X2GO_NXPROXY") : "nxproxy";
  opt.xserver = getenv("X2GO_XSERVER") && *getenv("X2GO_XSERVER") ? getenv("X2GO_XSERVER") : "Xossys";
  setup_sharing();
  struct sigaction sa = {.sa_handler = on_stop};
  sigaction(SIGINT, &sa, NULL);
  sigaction(SIGTERM, &sa, NULL);
  sigaction(SIGHUP, &sa, NULL);
  signal(SIGPIPE, SIG_IGN);
  switch (action) {
    case 'l': {
      const char *words[] = {"x2golistsessions", NULL};
      int status;
      char *out = remote(words, &status);
      if (status != 0) { fputs(out, stderr); die("x2golistsessions ended with status %d", status); }
      print_list(out);
      return 0;
    }
    case 'r': return resume(id);
    case 's': return simple("x2gosuspend-session", id);
    case 't': return simple("x2goterminate-session", id);
    default: return start(command);
  }
}
