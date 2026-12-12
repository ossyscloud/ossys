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
 * below), -F (accepted, and the same as -w alone: the session's screen follows the window), -N name (with -w: the window's title is
 * "X2Go: name", else "X2Go: user@host"), -D n (the screen's density, a whole number: the session is told a
 * resolution of 96 n dots to the inch, so that its desktop sizes its text for a screen of n times the pixels;
 * with -w the X server is told -density n and the session's size, -g's, is in the desktop's pixels, n times as
 * many of the session's each way. 1 unless given: the server is then held to one to one, XOSSYS_DENSITY=1, and
 * everything is as before).
 * No sound, file sharing, printing or clipboard.
 *
 * In one window (-w, for start and resume): a rooted X server of its own (X2GO_XSERVER, or Xossys) on
 * the first free display from :10, its screen -g's size, holds the session; a command is run as a
 * desktop session (type D), so its windows are inside that one too. The X server is told -fill: it stands
 * as a window manager (one the agent finds), keeps the agent's window the size of the desktop's window, as a
 * window manager would a maximised one, and the agent (which x2goserver starts able to be resized) makes the
 * session's screen the size of its window, so the session follows the desktop's window when it is resized,
 * started or resumed. An agent in its full-screen mode does not follow its window, and keeps that mode from one
 * connection to the next: it takes it when it connects to an X server with no window manager (as every
 * session OSSys showed before 1.2.7 did, and spoilt it for other clients too), or when asked. So once the
 * session is up x2go reads the agent's log, and if it says full-screen it gives the agent's window its own
 * keystroke for leaving that mode (as the log names it: Ctrl+Shift+Alt+F unless the server changed it), as a
 * user of X2Go's own client would type it, and waits for the log to say the window mode. When the connection is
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
 * Environment: X2GO_REPAIR=0 leaves the agent's modes alone (as x2go did before 12 Dec 2026: for tests that
 * reproduce what that did). X2GO_SSH names the ssh program (ssh: OpenSSH's, which reads ~/.ssh/config and uses the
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
#include <sys/un.h>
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
  int verbose, window, share, density;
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
      /* (-fill: the server stands as a window manager the agent finds, and keeps the agent's window the size of
       * the desktop's window, as a window manager would a maximised one; the agent sizes the session's screen by
       * its window.) */
      char *args[16];
      int n = 0;
      args[n++] = (char *)opt.xserver; args[n++] = display; args[n++] = "-screen"; args[n++] = (char *)opt.geometry;
      args[n++] = "-displayfd"; args[n++] = fd; args[n++] = "-noreset"; args[n++] = "-title"; args[n++] = title;
      if (opt.density > 1) { args[n++] = "-density"; args[n++] = density; }
      args[n++] = "-fill";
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

/* ---- Out of the agent's full-screen mode (-w) ---- */

/* A few requests of the X protocol, on the session's own X server (DISPLAY): enough to find the agent's window and give
 * it a key as a user would type it. Little-endian, no authorisation (the server is this program's, started without). */
static int xfd = -1;
static unsigned char xbuf[1 << 16];

static int x_write(const void *p, size_t n) {
  const unsigned char *b = p;
  while (n) {
    ssize_t w = write(xfd, b, n);
    if (w < 0 && errno == EINTR) continue;
    if (w <= 0) return -1;
    b += w;
    n -= w;
  }
  return 0;
}

static int x_read(void *p, size_t n) {
  unsigned char *b = p;
  while (n) {
    ssize_t r = read(xfd, b, n);
    if (r < 0 && errno == EINTR) continue;
    if (r <= 0) return -1;
    b += r;
    n -= r;
  }
  return 0;
}

static unsigned u16(const unsigned char *p) { return p[0] | p[1] << 8; }
static unsigned u32(const unsigned char *p) { return p[0] | p[1] << 8 | p[2] << 16 | (unsigned)p[3] << 24; }
static void put16(unsigned char *p, unsigned v) { p[0] = v; p[1] = v >> 8; }
static void put32(unsigned char *p, unsigned v) { p[0] = v; p[1] = v >> 8; p[2] = v >> 16; p[3] = v >> 24; }

/* One request (its length in it already) and, with `reply`, its reply into xbuf: returns the reply's whole length, or -1
 * (an error, or no connection). Events, which nothing here asks for, are passed over. */
static int x_call(const unsigned char *req, size_t len, int reply) {
  if (x_write(req, len) < 0) return -1;
  if (!reply) return 0;
  for (;;) {
    if (x_read(xbuf, 32) < 0) return -1;
    if (xbuf[0] == 0) return -1;
    if (xbuf[0] != 1) continue;
    size_t more = (size_t)u32(xbuf + 4) * 4;
    if (32 + more > sizeof xbuf) return -1;
    if (more && x_read(xbuf + 32, more) < 0) return -1;
    return (int)(32 + more);
  }
}

static unsigned x_root, x_min_key, x_max_key;

static int x_open(void) {
  const char *d = getenv("DISPLAY");
  int n;
  if (!d || sscanf(d, ":%d", &n) != 1) return -1;
  struct sockaddr_un a = {.sun_family = AF_UNIX};
  snprintf(a.sun_path, sizeof a.sun_path, "/tmp/.X11-unix/X%d", n);
  if ((xfd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0)) < 0) return -1;
  unsigned char hello[12] = {'l', 0, 11, 0, 0, 0, 0, 0, 0, 0, 0, 0};
  if (connect(xfd, (struct sockaddr *)&a, sizeof a) < 0 || x_write(hello, sizeof hello) < 0 || x_read(xbuf, 8) < 0 || xbuf[0] != 1) return -1;
  size_t more = (size_t)u16(xbuf + 6) * 4;
  if (8 + more > sizeof xbuf || x_read(xbuf + 8, more) < 0) return -1;
  /* (The setup: vendor's length at 24, formats at 29, keycodes at 34 and 35, then the vendor, the formats, the first screen's root.) */
  unsigned vendor = u16(xbuf + 24), formats = xbuf[29];
  x_min_key = xbuf[34];
  x_max_key = xbuf[35];
  size_t at = 40 + ((vendor + 3) & ~3u) + formats * 8;
  if (at + 4 > 8 + more) return -1;
  x_root = u32(xbuf + at);
  return 0;
}

/* A keysym's keycode on the server (as the agent reads it, the first of the key's keysyms), or 0. */
static unsigned x_keycode(unsigned keysym) {
  unsigned char req[8] = {101, 0, 2, 0, x_min_key, x_max_key - x_min_key + 1, 0, 0};
  int len = x_call(req, sizeof req, 1);
  if (len < 32) return 0;
  unsigned per = xbuf[1];
  for (unsigned k = 0; per && 32 + (k + 1) * per * 4 <= (unsigned)len; k++)
    if (u32(xbuf + 32 + k * per * 4) == keysym) return x_min_key + k;
  return 0;
}

/* The modifier mask holding a keycode (Mod1 for Alt on most servers), or 0. */
static unsigned x_modifier_of(unsigned keycode) {
  unsigned char req[4] = {119, 0, 1, 0};
  int len = x_call(req, sizeof req, 1);
  if (len < 32 || !keycode) return 0;
  unsigned per = xbuf[1];
  for (unsigned m = 0; m < 8; m++)
    for (unsigned i = 0; i < per && 32 + m * per + i < (unsigned)len; i++)
      if (xbuf[32 + m * per + i] == keycode) return 1u << m;
  return 0;
}

/* The agent's window: the viewable child of the root named "X2GO-<session>" with the most pixels (its icon has the name too). */
static unsigned x_agent_window(const char *id) {
  unsigned char req[24];
  req[0] = 15; req[1] = 0; put16(req + 2, 2); put32(req + 4, x_root);
  int len = x_call(req, 8, 1);
  if (len < 32) return 0;
  unsigned count = u16(xbuf + 16), kids[512], best = 0;
  long most = 0;
  if (count > 512) count = 512;
  for (unsigned i = 0; i < count && 32 + i * 4 + 4 <= (unsigned)len; i++) kids[i] = u32(xbuf + 32 + i * 4);
  char want[300];
  snprintf(want, sizeof want, "X2GO-%s", id);
  for (unsigned i = 0; i < count; i++) {
    /* (WM_NAME, of any type.) */
    req[0] = 20; req[1] = 0; put16(req + 2, 6); put32(req + 4, kids[i]); put32(req + 8, 39); put32(req + 12, 0); put32(req + 16, 0); put32(req + 20, 75);
    len = x_call(req, 24, 1);
    unsigned vlen = len >= 32 ? u32(xbuf + 16) : 0;
    if (len < 32 || xbuf[1] != 8 || vlen != strlen(want) || 32 + vlen > (unsigned)len || memcmp(xbuf + 32, want, vlen) != 0) continue;
    req[0] = 3; req[1] = 0; put16(req + 2, 2); put32(req + 4, kids[i]);
    if (x_call(req, 8, 1) < 32 || xbuf[26] != 2) continue;
    req[0] = 14; req[1] = 0; put16(req + 2, 2); put32(req + 4, kids[i]);
    if (x_call(req, 8, 1) < 32) continue;
    long px = (long)u16(xbuf + 16) * u16(xbuf + 18);
    if (px > most) { most = px; best = kids[i]; }
  }
  return best;
}

/* A key pressed and released on a window, with modifiers held (as the state says), sent as the server would send it. */
static int x_type(unsigned window, unsigned keycode, unsigned state) {
  for (int release = 0; release < 2; release++) {
    unsigned char req[44] = {25, 0};
    put16(req + 2, 11);
    put32(req + 4, window);
    put32(req + 8, release ? 2 : 1); /* KeyReleaseMask, KeyPressMask */
    unsigned char *e = req + 12;
    e[0] = release ? 3 : 2; /* KeyRelease, KeyPress */
    e[1] = keycode;
    put32(e + 8, x_root);
    put32(e + 12, window);
    put16(e + 28, state);
    e[30] = 1; /* same screen */
    if (x_call(req, sizeof req, 0) < 0) return -1;
  }
  unsigned char sync[4] = {43, 0, 1, 0}; /* GetInputFocus: the events have been sent once it answers */
  return x_call(sync, sizeof sync, 1) < 0 ? -1 : 0;
}

/* The keystroke the agent's log gives for "fullscreen" ("Ctrl+Shift+Alt+f"): its keysym and modifiers. Alt is any
 * modifier holding Alt_L (alt). Returns 0, or -1 for one this program cannot type (a key named other than by one
 * letter or digit, or F1 to F35). */
static int keystroke(const char *text, unsigned *keysym, unsigned *mods, int *alt) {
  char words[8][24];
  int n = 0;
  *mods = 0;
  *alt = 0;
  for (const char *p = text; *p && n < 8;) {
    size_t l = strcspn(p, "+");
    if (l == 0 || l >= sizeof words[0]) return -1;
    memcpy(words[n], p, l);
    words[n++][l] = '\0';
    p += l;
    if (*p == '+') p++;
  }
  if (!n) return -1;
  for (int i = 0; i < n - 1; i++) {
    if (!strcmp(words[i], "Ctrl")) *mods |= 4;
    else if (!strcmp(words[i], "Shift")) *mods |= 1;
    else if (!strcmp(words[i], "Alt")) *alt = 1;
    else if (!strncmp(words[i], "Mod", 3) && words[i][3] >= '1' && words[i][3] <= '5' && !words[i][4]) *mods |= 8u << (words[i][3] - '1');
    else return -1;
  }
  const char *k = words[n - 1];
  unsigned f;
  if (strlen(k) == 1 && isalnum((unsigned char)*k)) *keysym = (unsigned char)tolower((unsigned char)*k);
  else if (k[0] == 'F' && sscanf(k + 1, "%u", &f) == 1 && f >= 1 && f <= 35) *keysym = 0xffbe + f - 1;
  else return -1;
  return 0;
}

/* What the agent's log says now. The mode and size are as it last gave the session's size (it gives them when the
 * size changes, and the full-screen mode lasts from one connection to the next); resizing as it last said it was
 * switched (it turns resizing off without saying so, below). */
struct agent_log {
  int up;             /* the latest connection is complete */
  int sizes;          /* how many sizes it has given */
  int fresh;          /* one since the latest connection began */
  int full;           /* its full-screen mode: 1, 0, or -1 if it never said */
  unsigned w, h;      /* the session's size as it last gave it (0 if never) */
  int resizing;       /* 1 or 0 as its resize keystroke last switched it, -1 if never */
  char full_key[64];  /* its keystrokes for leaving full-screen mode and switching resizing */
  char resize_key[64];
};

static void read_agent_log(const char *id, struct agent_log *a) {
  /* (The session's directory is ~/.x2go/C-<session>, a link to /tmp/.x2go-<user>/C-<session> that x2gostartagent
   * sometimes fails to make, the directory being there already: so either.) */
  const char *words[] = {"sh", "-c",
                         "f=\"$HOME/.x2go/C-$0/session.log\"; [ -r \"$f\" ] || f=\"/tmp/.x2go-$(id -un)/C-$0/session.log\"; "
                         "[ -r \"$f\" ] && grep -aoE 'Session: (Starting|Resuming) session|Session: Session (started|resumed)|"
                         "resized to geometry \\[[0-9]+x[0-9]+\\] fullscreen \\[[01]\\]|(Enabled|Disabled) desktop resize mode|"
                         "^  (fullscreen|resize) +: [A-Za-z0-9_+]+' \"$f\" | tail -n 300",
                         id, NULL};
  int status;
  char *out = remote(words, &status), *l[512];
  int n = lines_of(out, l, 512);
  a->up = a->sizes = a->fresh = 0;
  a->full = a->resizing = -1;
  a->w = a->h = 0;
  for (int i = 0; i < n; i++) {
    const char *p = l[i];
    unsigned w, h;
    int f;
    if (!strncmp(p, "Session: Starting", 17) || !strncmp(p, "Session: Resuming", 17)) a->up = a->fresh = 0;
    else if (!strncmp(p, "Session: Session", 16)) a->up = 1;
    else if (sscanf(p, "resized to geometry [%ux%u] fullscreen [%d]", &w, &h, &f) == 3) {
      a->w = w; a->h = h; a->full = f == 1; a->sizes++; a->fresh = 1;
    }
    else if (!strncmp(p, "Enabled desktop", 15)) a->resizing = 1;
    else if (!strncmp(p, "Disabled desktop", 16)) a->resizing = 0;
    else if (strstr(p, "fullscreen") && (p = strstr(p, ": "))) snprintf(a->full_key, sizeof a->full_key, "%s", p + 2);
    else if (strstr(p, "resize") && (p = strstr(p, ": "))) snprintf(a->resize_key, sizeof a->resize_key, "%s", p + 2);
  }
  free(out);
}

/* Types one of the agent's keystrokes into its window: 0, or why not. */
static const char *type_keystroke(unsigned window, const char *key) {
  unsigned keysym, mods, keycode;
  int alt;
  if (keystroke(key, &keysym, &mods, &alt) < 0) return "its keystroke is not one x2go can type";
  if (!(keycode = x_keycode(keysym))) return "the session's X server has no key for its keystroke";
  if (alt) {
    /* (Alt as the agent reads it: the modifier the server's Alt_L is on.) */
    unsigned m = x_modifier_of(x_keycode(0xffe9));
    mods |= m ? m : 8;
  }
  return x_type(window, keycode, mods) < 0 ? "the session's X server did not take the keystroke" : NULL;
}

/* The agent's window's size on the session's X server (its window's, which -fill keeps it), or 0. */
static int x_size(unsigned window, unsigned *w, unsigned *h) {
  unsigned char req[8] = {14, 0, 2, 0};
  put32(req + 4, window);
  if (x_call(req, sizeof req, 1) < 32) return -1;
  *w = u16(xbuf + 16);
  *h = u16(xbuf + 18);
  return 0;
}

/* Waits a few seconds for the agent to give a size after `base` sizes: returns whether it did. */
static int new_size(const char *id, struct agent_log *a, int base) {
  for (int i = 0; i < 12; i++) {
    pause_ms(500);
    read_agent_log(id, a);
    if (a->sizes > base) return 1;
  }
  return 0;
}

/* Run in a child once the session is up: makes sure the agent fills its window and follows it, as it does in its window
 * mode with resizing on. Two things stop it, both lasting from one connection to the next. Its full-screen mode, which
 * it takes when it connects to an X server with no window manager (as on OSSys before 1.2.7): left by its "fullscreen"
 * keystroke. And resizing turned off, which it does without saying so when a program in the session asks for another
 * screen size while it is in its full-screen mode (XFCE's settings service does): switched by its "resize" keystroke,
 * which says in the log which way it switched it, and then shows a notice of it, which on an X2Go server suspends the
 * session (the agent's notices run x2gosuspend-agent): so this returns RESUME_AGAIN once it has typed it, and the
 * session is resumed into the same window, resizing on, as the agent then keeps it. The log's mode is to be trusted
 * only when it gave it since the connection began or since a keystroke: the agent may change its mode without giving a
 * size (it leaves full-screen mode by itself at a connection when resizing is off and the X server's screen has
 * another size). Each keystroke as its log names it, typed into its window as a user of X2Go's own client would type
 * it. Notes what it did on standard error; prints "full-screen <session> <keystroke>" on standard output if the
 * session still does not fill its window (which should not happen). `resizes` is how many times it has typed the
 * resize keystroke for this session already. */
enum { RESUME_AGAIN = 3 };
static int window_mode(const char *id, int resizes) {
  struct agent_log a = {.full_key = "Ctrl+Shift+Alt+f", .resize_key = "Ctrl+Alt+r"};
  /* (The agent gives the session's size, with its mode, as the connection completes: waited for, a few seconds at most
   * once it is complete, since a connection at the size the session had gives none.) */
  for (int i = 0, settled = 0; i < 60 && settled < 6; i++) {
    read_agent_log(id, &a);
    if (a.up && a.fresh) break;
    if (a.up) settled++;
    pause_ms(500);
  }
  /* (A session that has never given a size has been in its window mode since it started here, with a window manager.) */
  if (!a.up || a.full < 0) return 0;
  unsigned window = 0, w = 0, h = 0;
  const char *why = NULL;
  if (x_open() < 0) why = "the session's X server did not answer";
  else if (!(window = x_agent_window(id)) || x_size(window, &w, &h) < 0) why = "the agent's window was not found";
  /* (Not in full-screen mode, and nothing to compare with: left as it is.) */
  if (why && a.full != 1) return 0;
  int known = a.fresh, typed_full = 0;
  for (int round = 0; !why && round < 3; round++) {
    /* (A size the agent has yet to follow, as when the window is being resized, is given a few seconds.) */
    for (int i = 0; i < 6 && a.full == 0 && !(a.w == w && a.h == h); i++) {
      pause_ms(500);
      read_agent_log(id, &a);
      x_size(window, &w, &h);
    }
    if (a.full == 0 && a.w == w && a.h == h) {
      if (typed_full || resizes) note("the session's agent is in its window mode, at its window's size (%ux%u), and follows it", w, h);
      return 0;
    }
    if (known && a.full == 1 && !typed_full) {
      note("the session's agent is in its full-screen mode (in which it does not follow its window): leaving it, as %s does", a.full_key);
      if ((why = type_keystroke(window, a.full_key))) break;
      typed_full = 1;
      int base = a.sizes;
      known = new_size(id, &a, base);
      x_size(window, &w, &h);
    } else if (resizes < 2) {
      /* (Typed again only if the first switched resizing off, as the log says.) */
      if (resizes && a.resizing != 0) break;
      note("the session's agent does not follow its window (the session %ux%u%s, the window %ux%u): switching its resizing %s, "
           "as %s does, which suspends the session to show a notice of it; it is resumed here", a.w, a.h,
           a.full == 1 ? (known ? ", full-screen" : ", full-screen as it last said") : "", w, h, resizes ? "back on" : "on", a.resize_key);
      if ((why = type_keystroke(window, a.resize_key))) break;
      return RESUME_AGAIN;
    } else break;
  }
  const char *key = a.full == 1 ? a.full_key : a.resize_key;
  note("the session does not fill its window (%s): type %s in its window", why ? why : "its agent did not answer", key);
  printf("full-screen %s %s\n", id, key);
  fflush(stdout);
  return 0;
}

enum { STARTING, CONNECTED, RUNNING };

static int simple(const char *what, const char *id);

/* How many times the agent's resize keystroke has been typed for the session shown, each followed by a resumption. */
static int resizes_typed;

/* Connects the session's graphics to the X server and stays until the connection ends. */
static int attach(const struct session *s, int start_program) {
  if (!opt.window && !getenv("DISPLAY")) die("no DISPLAY: start an X server first");
  open_log(s);
  /* (Resumed again after the agent suspended it: in the window it had.) */
  if (opt.window && !xserver && start_xserver() < 0) {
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
  pid_t tunnel = start_tunnel(s, tunnel_end), command = 0, moder = 0;
  double began = now(), retry_at = 0;
  char buf[4096];
  size_t have = 0;
  int err_open = 1, closed = 0, again = 0;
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
              /* (The agent out of its full-screen mode, if it is in it: in a child, as it waits on the server.) */
              const char *repair = getenv("X2GO_REPAIR");
              fflush(stdout);
              if (!(repair && !strcmp(repair, "0")) && (moder = fork()) == 0) {
                signal(SIGHUP, SIG_IGN);
                signal(SIGINT, SIG_DFL);
                signal(SIGTERM, SIG_DFL);
                _exit(window_mode(s->id, resizes_typed));
              }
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
    int mstatus;
    if (ended(&moder, &mstatus) && mstatus == RESUME_AGAIN) again = 1;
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
  end_child(&moder);
  close(err[0]);
  if (again && !suspend && proxy_status == 0 && xserver > 0) {
    /* (Suspended by the agent, as the resize keystroke has it do: resumed into the same window.) */
    resizes_typed++;
    note("the session was suspended by its agent, as its resize keystroke has it do: resuming it");
    return RESUME_AGAIN;
  }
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

static int resume(const char *id);
static int resume_once(const char *id);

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
  int r = attach(&s, 1);
  return r == RESUME_AGAIN ? resume(s.id) : r;
}

static int resume(const char *id) {
  for (;;) {
    int r = resume_once(id);
    if (r != RESUME_AGAIN) return r;
    /* (The agent suspends the session as it shows its notice: waited for, as x2golistsessions gives it, a few seconds.) */
    for (int i = 0; i < 20; i++) {
      const char *list[] = {"x2golistsessions", NULL};
      int status;
      struct session t = {0};
      snprintf(t.id, sizeof t.id, "%s", id);
      char *out = remote(list, &status);
      int state = find_listed(out, &t);
      free(out);
      if (state != 'R') break;
      pause_ms(500);
    }
  }
}

static int resume_once(const char *id) {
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
      case 'F': break; /* (what -w does now; kept for those who give it) */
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
