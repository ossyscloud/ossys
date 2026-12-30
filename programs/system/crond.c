// build: -pthread -Ipackages/c/include packages/c/ossys.c
/* crond: the cron service. Our own, written for OSSys: no other cron's code is in it.

   A boot service (/sys/services/cron.json), started after the desktop is shown like the others. It runs the jobs of
   the user's crontab, $HOME/.config/cron/crontab (syntax: cron.h), at their times in the desktop's time zone (TZ,
   read again from the Env module whenever time.zone changes; or the crontab's CRON_TZ, a POSIX rule). Each job is
   run by $SHELL -c (/bin/sh unless the crontab sets SHELL), by posix_spawn, in $HOME, with the crontab's variables,
   its standard input /dev/null (or the text after % in its line) and its output, standard and error, sent to the
   system log one line at a time, tagged cron[<the job's pid>] and the job's first words. Nothing is mailed.

   It sleeps until the next job is due (a poll with that timeout), and wakes at once for:
     - the crontab changed: an inotify watch on its directory (or the nearest directory above that there is), and
       the socket @ossys-cron, on which crontab and Configure say "reload" after writing it (a filing system that
       reports no changes, such as a host folder, is covered so);
     - "run <key>" on that socket: the job run now (Configure's Run now);
     - a job's output or its end (SIGCHLD);
     - time.zone or system.home changed (a thread of its own watches those options on the desktop; with no desktop
       there is none). When /home becomes another filing system (Dropbox or a host folder connected after boot),
       the crontab there is read and the start's rules below are applied to it.

   Missed runs. OSSys runs only while its tab is open. A job whose time came while it was not running (or while the
   tab was asleep, more than five minutes of the clock passing at once) is not run late, except a job marked
   "# run-if-missed" that runs at most once a day (@daily, @weekly, @monthly, @yearly or one minute and one hour):
   at the start (and after such a gap) it is run once if its last due time is after its last run. Its last run is
   kept in $HOME/.config/cron/state ("<key> <last run> <first seen>", seconds), so it lasts as long as /home is kept;
   a job never run counts from when it was first seen. @reboot jobs run when the service first reads the crontab of a
   /home in a session (a restart of the service does not run them again: /run/cron-session says what was done).

   Every job's last start and how it ended are kept for the session in /run/cron-runs ("<key>\t<start>\t<status>"),
   which Configure shows. After each change of either file, and after reading a changed crontab, the service offers
   the pseudo-file "cron-changed:<crontab>" of type cron-changed on the desktop: Configure's Scheduled tasks section,
   while it is open, claims that type and shows the change.

   -x N (for tests only): the service's clock runs N times as fast as the real one from its start, so that a minute
   passes in a second at 60. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <spawn.h>
#include <stddef.h>
#include <stdlib.h>
#include <sys/inotify.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <syslog.h>
#include <unistd.h>
#include <ossys/abi.h>
#include "cron.h"

extern char **environ;

#define MOST_JOBS 512
#define MOST_RUNNING 64
#define MOST_VARS 64
#define GAP (5 * 60)
/* (In /run, which no confined program reaches and a suspended session keeps as it keeps /tmp: ADR 0178.) */
#define SESSION "/run/cron-session"
#define RUNS "/run/cron-runs"

struct job {
  char *text;          /* the job's text, schedule and command (for the key and the log) */
  char key[9];
  struct cron_when when;
  const char *command; /* within text */
  char words[40];      /* the command's first words, for the log */
  bool on, mark;
  time_t next;
};

struct run {           /* what is known of a key: its last start and end this session, and the state's times */
  char key[9];
  time_t start, last, seen;
  char status[48];
  bool told;           /* its failure told to the desktop, and it has not succeeded since */
};

struct running { pid_t pid; int fd; bool ended; char key[9]; char words[40]; char line[1024]; size_t have; };

static char home[PATH_MAX], dir[PATH_MAX], crontab_path[PATH_MAX], state_path[PATH_MAX];
static char *contents;                 /* the crontab as last read (NULL: none) */
static struct job jobs[MOST_JOBS];
static int njobs;
static char vars[MOST_VARS][2][256];
static int nvars;
static struct run runs[MOST_JOBS];
static int nruns;
static struct running running[MOST_RUNNING];
static int nrunning;
static dev_t home_dev;
static bool home_known;
static int wake[2] = { -1, -1 }, inotify_fd = -1, listener = -1;
static double speed = 1, base_real;
static time_t base;
static ossys_handle wimp;

/* --- Time ------------------------------------------------------------------------------------------------- */

static double real_now(void) {
  struct timespec t;
  clock_gettime(CLOCK_REALTIME, &t);
  return (double)t.tv_sec + (double)t.tv_nsec / 1e9;
}

/* The service's clock: the real one, or faster for a test. */
static double now_f(void) { return speed == 1 ? real_now() : (double)base + (real_now() - base_real) * speed; }
static time_t now(void) { return (time_t)now_f(); }

/* The schedule's zone: CRON_TZ while the times are worked out, if the crontab has one. */
static char zone[256];
static void schedule_zone(bool on) {
  const char *cz = NULL;
  for (int i = 0; i < nvars; i++) if (!strcmp(vars[i][0], "CRON_TZ")) cz = vars[i][1];
  if (!cz) return;
  if (on) { const char *tz = getenv("TZ"); snprintf(zone, sizeof zone, "%s", tz ? tz : ""); setenv("TZ", cz, 1); }
  else if (*zone) setenv("TZ", zone, 1);
  else unsetenv("TZ");
  tzset();
}

/* The desktop's zone now: the rule the Wimp put in TZ (the Clock reads it so). */
static void read_zone(void) {
  ossys_handle env;
  ossys_string_option_t tz = { false, NULL };
  if (ossys_lookup(OSSYS_SYSTEM_ENV, &env) != 0) return;
  if (ossys_system_env_get(env, "TZ", &tz) == 0 && tz.some && tz.value) setenv("TZ", tz.value, 1);
  ossys_drop(env);
  ossys_release();
  tzset();
}

/* --- Files ------------------------------------------------------------------------------------------------ */

static char *read_file(const char *path) {
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return NULL;
  size_t cap = 4096, n = 0;
  char *buf = malloc(cap);
  for (;;) {
    if (n + 1 >= cap) buf = realloc(buf, cap *= 2);
    ssize_t r = read(fd, buf + n, cap - n - 1);
    if (r < 0 && errno == EINTR) continue;
    if (r <= 0) break;
    n += (size_t)r;
    if (n > 1024 * 1024) break;
  }
  close(fd);
  buf[n] = 0;
  return buf;
}

/* Written whole under another name, then renamed into place. */
static void write_file(const char *path, const char *text) {
  char tmp[PATH_MAX + 8];
  snprintf(tmp, sizeof tmp, "%s.new", path);
  int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW | O_CLOEXEC, 0644);
  if (fd < 0) return;
  size_t n = strlen(text), done = 0;
  while (done < n) {
    ssize_t w = write(fd, text + done, n - done);
    if (w < 0 && errno == EINTR) continue;
    if (w <= 0) break;
    done += (size_t)w;
  }
  close(fd);
  if (rename(tmp, path) < 0) unlink(tmp);
}

static struct run *run_of(const char *key, bool make) {
  for (int i = 0; i < nruns; i++) if (!strcmp(runs[i].key, key)) return &runs[i];
  if (!make || nruns == MOST_JOBS) return NULL;
  struct run *r = &runs[nruns++];
  memset(r, 0, sizeof *r);
  snprintf(r->key, sizeof r->key, "%s", key);
  return r;
}

static void offer(void) {
  bool taken;
  if (!wimp) return;
  char what[PATH_MAX + 16];
  snprintf(what, sizeof what, "cron-changed:%s", crontab_path);
  ossys_desktop_wimp_offer_file(wimp, what, "cron-changed", &taken);
  ossys_release();
}

/* A job that failed (a status other than 0, or a signal) is told to the desktop as a notification, if there is one: once,
   until it next succeeds (one failing every minute is not told every minute), and by its program's name alone, never its
   command line, which may hold a password or a token, and which a browser's notification would keep beyond the session. */
static void tell_failed(struct run *r, const char *words, const char *how) {
  if (!wimp || (r && r->told)) return;
  if (r) r->told = true;
  /* (The first word that is not a variable's setting, FOO=bar, which may itself be the secret; none known: no name.) */
  char program[40] = "";
  for (const char *w = words; *w && !*program;) {
    size_t n = strcspn(w, " \t");
    if (n && !memchr(w, '=', n)) snprintf(program, sizeof program, "%.*s", (int)n, w);
    w += n;
    w += strspn(w, " \t");
  }
  const char *slash = strrchr(program, '/');
  char body[256];
  if (*program) snprintf(body, sizeof body, "A task running '%s' %s. Its output is in the system log (*services cron).", slash ? slash + 1 : program, how);
  else snprintf(body, sizeof body, "A task %s. Its output is in the system log (*services cron).", how);
  ossys_desktop_wimp_notify(wimp, "A scheduled task failed", body, 1, 0);
  ossys_release();
}

static void save_runs(void) {
  size_t cap = 64 + (size_t)nruns * 80;
  char *text = malloc(cap), *p = text;
  p += sprintf(p, "# The cron service's runs this session: key, start, status.\n");
  for (int i = 0; i < nruns; i++)
    if (runs[i].start) p += snprintf(p, cap - (size_t)(p - text), "%s\t%lld\t%s\n", runs[i].key, (long long)runs[i].start, runs[i].status);
  write_file(RUNS, text);
  free(text);
  offer();
}

/* The state in /home: the marked jobs' last runs. Only they are kept there, so that /home is written seldom. */
static void save_state(void) {
  size_t cap = 128 + (size_t)njobs * 48;
  char *text = malloc(cap), *p = text;
  p += sprintf(p, "# The cron service's last runs of jobs marked run-if-missed: key, last run, first seen.\n");
  for (int i = 0; i < njobs; i++) {
    if (!jobs[i].mark) continue;
    struct run *r = run_of(jobs[i].key, false);
    if (r && strstr(text, jobs[i].key) == NULL) p += snprintf(p, cap - (size_t)(p - text), "%s %lld %lld\n", r->key, (long long)r->last, (long long)r->seen);
  }
  mkdir(dir, 0755);
  write_file(state_path, text);
  free(text);
}

/* This session's runs, as an earlier start of the service left them. */
static void load_runs(void) {
  char *text = read_file(RUNS);
  if (!text) return;
  for (char *line = strtok(text, "\n"); line; line = strtok(NULL, "\n")) {
    char key[16], status[48] = "";
    long long start;
    if (sscanf(line, "%15[^\t]\t%lld\t%47[^\n]", key, &start, status) >= 2 && strlen(key) == 8) {
      struct run *r = run_of(key, true);
      if (r) { r->start = (time_t)start; snprintf(r->status, sizeof r->status, "%s", strcmp(status, "running") ? status : "ended (not known how)"); }
    }
  }
  free(text);
}

static void load_state(void) {
  char *text = read_file(state_path);
  if (!text) return;
  for (char *line = strtok(text, "\n"); line; line = strtok(NULL, "\n")) {
    char key[16];
    long long last, seen;
    if (sscanf(line, "%15s %lld %lld", key, &last, &seen) == 3 && strlen(key) == 8) {
      struct run *r = run_of(key, true);
      if (r) { r->last = (time_t)last; r->seen = (time_t)seen; }
    }
  }
  free(text);
}

/* --- The crontab -------------------------------------------------------------------------------------------- */

static void forget_jobs(void) {
  for (int i = 0; i < njobs; i++) free(jobs[i].text);
  njobs = nvars = 0;
}

static void first_words(const char *command, char *out, size_t size) {
  size_t n = 0;
  int words = 0;
  const char *p = cron_skip(command);
  while (*p && *p != '\n' && *p != '%' && n + 1 < size) {
    if (*p == ' ' || *p == '\t') { if (++words == 2) break; p = cron_skip(p); if (!*p || *p == '%') break; out[n++] = ' '; continue; }
    out[n++] = *p++;
  }
  out[n] = 0;
}

/* The crontab read into jobs and variables. Lines that are none of those are told to the log. */
static void parse(const char *text) {
  forget_jobs();
  bool mark = false;
  int number = 0;
  for (const char *line = text; line && *line; ) {
    const char *end = strchr(line, '\n');
    size_t n = end ? (size_t)(end - line) : strlen(line);
    char *copy = strndup(line, n);
    if (n && copy[n - 1] == '\r') copy[--n] = 0;
    number++;
    line = end ? end + 1 : NULL;
    const char *p = cron_skip(copy);
    struct cron_when w;
    const char *command, *why;
    char name[64], value[256];
    if (!*p) { mark = false; free(copy); continue; }
    if (cron_is_mark(copy)) { mark = true; free(copy); continue; }
    bool on = *p != '#';
    const char *body = on ? p : p + 1;
    if (!on && (*body == ' ' || *body == '\t' || cron_parse(body, &w, &command, &why) < 0)) { mark = false; free(copy); continue; }
    if (on && cron_env(p, name, sizeof name, value, sizeof value)) {
      if (nvars < MOST_VARS) { snprintf(vars[nvars][0], 256, "%s", name); snprintf(vars[nvars][1], 256, "%s", value); nvars++; }
      mark = false;
      free(copy);
      continue;
    }
    if (on && cron_parse(body, &w, &command, &why) < 0) {
      syslog(LOG_WARNING, "%s, line %d: %s: not read", crontab_path, number, why);
      mark = false;
      free(copy);
      continue;
    }
    if (njobs < MOST_JOBS) {
      struct job *j = &jobs[njobs++];
      j->text = strdup(body);
      j->when = w;
      j->command = j->text + (command - body);
      snprintf(j->key, sizeof j->key, "%08x", cron_hash(j->text, strlen(j->text)));
      first_words(j->command, j->words, sizeof j->words);
      j->on = on;
      j->mark = mark && cron_daily(&w);
      j->next = -1;
    }
    mark = false;
    free(copy);
  }
}

/* --- Running a job ---------------------------------------------------------------------------------------- */

static void run_job(struct job *j, const char *why) {
  if (nrunning == MOST_RUNNING) { syslog(LOG_WARNING, "not running '%s': %d jobs are running already", j->words, MOST_RUNNING); return; }
  /* The command, and what follows an unescaped % as its input (each further % a new line). */
  size_t n = strlen(j->command);
  char *command = malloc(n + 1), *input = NULL;
  size_t c = 0;
  for (size_t i = 0; i < n; i++) {
    if (j->command[i] == '\\' && j->command[i + 1] == '%') { command[c++] = '%'; i++; continue; }
    if (j->command[i] == '%' && !input) {
      command[c] = 0;
      input = strdup(j->command + i + 1);
      size_t k = 0;
      for (char *q = input; *q; q++) {
        if (*q == '\\' && q[1] == '%') { input[k++] = '%'; q++; continue; }
        input[k++] = *q == '%' ? '\n' : *q;
      }
      input[k++] = '\n';
      input[k] = 0;
      break;
    }
    command[c++] = j->command[i];
  }
  if (!input) command[c] = 0;

  /* The environment: the service's own, then HOME, SHELL, PATH, LOGNAME, then the crontab's. */
  const char *shell = "/bin/sh";
  char *env[256 + MOST_VARS];
  int e = 0;
  static const char *const MINE[] = { "HOME", "SHELL", "PATH", "LISTEN_FDS", "LISTEN_PID" };
  for (char **v = environ; *v && e < 250; v++) {
    bool skip = false;
    for (size_t k = 0; k < sizeof MINE / sizeof *MINE; k++) {
      size_t l = strlen(MINE[k]);
      if (!strncmp(*v, MINE[k], l) && (*v)[l] == '=') skip = true;
    }
    for (int k = 0; k < nvars && !skip; k++) {
      size_t l = strlen(vars[k][0]);
      if (!strncmp(*v, vars[k][0], l) && (*v)[l] == '=') skip = true;
    }
    if (!skip) env[e++] = strdup(*v);
  }
  bool path = false, sh = false;
  for (int k = 0; k < nvars; k++) {
    if (!strcmp(vars[k][0], "CRON_TZ")) continue;
    if (!strcmp(vars[k][0], "SHELL")) { shell = vars[k][1]; sh = true; }
    if (!strcmp(vars[k][0], "PATH")) path = true;
    if (asprintf(&env[e], "%s=%s", vars[k][0], vars[k][1]) > 0) e++;
  }
  if (asprintf(&env[e], "HOME=%s", home) > 0) e++;
  if (!sh && asprintf(&env[e], "SHELL=%s", shell) > 0) e++;
  if (!path) env[e++] = strdup("PATH=/usr/local/bin:/usr/bin:/bin");
  env[e] = NULL;

  int out[2], in[2] = { -1, -1 };
  pid_t pid = -1;
  int failed = 0;
  if (pipe2(out, O_CLOEXEC) < 0) failed = errno;
  else if (input && pipe2(in, O_CLOEXEC) < 0) { failed = errno; close(out[0]); close(out[1]); }
  if (!failed) {
    posix_spawn_file_actions_t fa;
    posix_spawn_file_actions_init(&fa);
    if (input) posix_spawn_file_actions_adddup2(&fa, in[0], 0);
    else posix_spawn_file_actions_addopen(&fa, 0, "/dev/null", O_RDONLY, 0);
    posix_spawn_file_actions_adddup2(&fa, out[1], 1);
    posix_spawn_file_actions_adddup2(&fa, out[1], 2);
    char *argv[] = { (char *)shell, "-c", command, NULL };
    if (chdir(home) < 0 && chdir("/") < 0) { /* (nowhere better) */ }
    failed = posix_spawn(&pid, shell, &fa, NULL, argv, env);
    posix_spawn_file_actions_destroy(&fa);
    close(out[1]);
    if (input) close(in[0]);
    if (failed) { close(out[0]); if (input) close(in[1]); }
  }
  for (int k = 0; k < e; k++) free(env[k]);

  struct run *r = run_of(j->key, true);
  time_t t = now();
  if (r) r->start = t;
  if (failed) {
    syslog(LOG_ERR, "could not run '%s': %s", j->words, strerror(failed));
    if (r) snprintf(r->status, sizeof r->status, "could not start: %s", strerror(failed));
  } else {
    if (input) {
      /* (Small, as a line of the crontab is: it fits in the pipe.) */
      int fl = fcntl(in[1], F_GETFL);
      fcntl(in[1], F_SETFL, fl | O_NONBLOCK);
      ssize_t w = write(in[1], input, strlen(input));
      (void)w;
      close(in[1]);
    }
    struct running *x = &running[nrunning++];
    memset(x, 0, sizeof *x);
    x->pid = pid;
    x->fd = out[0];
    fcntl(x->fd, F_SETFL, fcntl(x->fd, F_GETFL) | O_NONBLOCK);
    snprintf(x->key, sizeof x->key, "%s", j->key);
    snprintf(x->words, sizeof x->words, "%s", j->words);
    syslog(LOG_INFO, "running '%s'%s (pid %d)", j->words, why, (int)pid);
    if (r) snprintf(r->status, sizeof r->status, "running");
  }
  if (r && j->mark) { r->last = t; if (!r->seen) r->seen = t; save_state(); }
  save_runs();
  free(command);
  free(input);
}

/* One line of a job's output to the log, as cron[<pid>]. */
static void log_line(struct running *x, const char *text, size_t n) {
  static char ident[32];
  snprintf(ident, sizeof ident, "cron[%d]", (int)x->pid);
  openlog(ident, 0, LOG_CRON);
  syslog(LOG_INFO, "%s: %.*s", x->words, (int)n, text);
  openlog("cron", LOG_PID, LOG_CRON);
}

/* What a job has written so far (its output is not blocking). Once it has closed its output, and has ended, it is
   forgotten. */
static void forget(int i) { running[i] = running[--nrunning]; }

static void drain(struct running *x) {
  char buf[4096];
  for (;;) {
    ssize_t n = read(x->fd, buf, sizeof buf);
    if (n < 0 && errno == EINTR) continue;
    if (n < 0 && errno == EAGAIN) return;
    if (n <= 0) {
      if (x->have) log_line(x, x->line, x->have);
      x->have = 0;
      close(x->fd);
      x->fd = -1;
      return;
    }
    for (ssize_t i = 0; i < n; i++) {
      if (buf[i] == '\n') { log_line(x, x->line, x->have); x->have = 0; }
      else if (x->have < sizeof x->line) x->line[x->have++] = buf[i];
    }
  }
}

static void reap(void) {
  int status;
  pid_t pid;
  while ((pid = waitpid(-1, &status, WNOHANG)) > 0) {
    for (int i = 0; i < nrunning; i++) {
      struct running *x = &running[i];
      if (x->pid != pid || x->ended) continue;
      if (x->fd >= 0) drain(x);
      x->ended = true;
      struct run *r = run_of(x->key, true);
      if (WIFEXITED(status)) {
        if (r) snprintf(r->status, sizeof r->status, "exit %d", WEXITSTATUS(status));
        syslog(WEXITSTATUS(status) ? LOG_WARNING : LOG_INFO, "'%s' (pid %d) ended with status %d", x->words, (int)pid, WEXITSTATUS(status));
        if (WEXITSTATUS(status)) {
          char how[32];
          snprintf(how, sizeof how, "ended with status %d", WEXITSTATUS(status));
          tell_failed(r, x->words, how);
        } else if (r) r->told = false;
      } else {
        if (r) snprintf(r->status, sizeof r->status, "signal %d", WTERMSIG(status));
        syslog(LOG_WARNING, "'%s' (pid %d) ended by signal %d", x->words, (int)pid, WTERMSIG(status));
        char how[32];
        snprintf(how, sizeof how, "was ended by signal %d", WTERMSIG(status));
        tell_failed(r, x->words, how);
      }
      save_runs();
      break;
    }
  }
  /* (One whose output a job of its own still holds open goes on being read until that closes.) */
  for (int i = nrunning - 1; i >= 0; i--) if (running[i].ended && running[i].fd < 0) forget(i);
}

/* --- The start's rules, and the clock --------------------------------------------------------------------- */

/* Marked jobs whose time passed since their last run (or since they were first seen) are run now, once. */
static void catch_up(time_t t) {
  bool changed = false;
  schedule_zone(true);
  for (int i = 0; i < njobs; i++) {
    struct job *j = &jobs[i];
    if (!j->mark) continue;
    struct run *r = run_of(j->key, true);
    if (!r) continue;
    if (!r->seen) { r->seen = t; changed = true; continue; }
    time_t since = r->last ? r->last : r->seen;
    time_t due = cron_prev(&j->when, t);
    if (j->on && due > since && due < t) {
      schedule_zone(false);
      char why[64];
      struct tm tm;
      localtime_r(&due, &tm);
      strftime(why, sizeof why, ", missed at %Y-%m-%d %H:%M", &tm);
      run_job(j, why);
      schedule_zone(true);
    }
  }
  schedule_zone(false);
  if (changed) save_state();
}

/* A /home read for the first time this session: its @reboot jobs, and the marked jobs it missed. */
static void started_home(void) {
  char *done = read_file(SESSION);
  char mark[64];
  snprintf(mark, sizeof mark, "home %llu\n", (unsigned long long)home_dev);
  bool first = !done || !strstr(done, mark);
  if (first) {
    for (int i = 0; i < njobs; i++) if (jobs[i].on && jobs[i].when.reboot) run_job(&jobs[i], " at the start");
    size_t n = done ? strlen(done) : 0;
    char *text = malloc(n + sizeof mark);
    memcpy(text, done ? done : "", n);
    strcpy(text + n, mark);
    write_file(SESSION, text);
    free(text);
  }
  free(done);
  catch_up(now());
}

/* --- Watching the crontab --------------------------------------------------------------------------------- */

static int watch_cron = -1;

/* The crontab's directory watched, or the nearest directory above it that there is. */
static void rewatch(void) {
  if (inotify_fd < 0) return;
  close(inotify_fd);
  inotify_fd = inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
  watch_cron = -1;
  if (inotify_fd < 0) return;
  uint32_t what = IN_CLOSE_WRITE | IN_MOVED_TO | IN_MOVED_FROM | IN_DELETE | IN_CREATE | IN_DELETE_SELF | IN_MOVE_SELF;
  if ((watch_cron = inotify_add_watch(inotify_fd, dir, what)) >= 0) return;
  char up[PATH_MAX];
  snprintf(up, sizeof up, "%s/.config", home);
  if (inotify_add_watch(inotify_fd, up, what) >= 0) return;
  inotify_add_watch(inotify_fd, home, what);
}

/* The crontab read again: if it changed, the jobs are made anew (what is known of their runs stays). */
static void reload(void) {
  char *text = read_file(crontab_path);
  if ((!text && !contents) || (text && contents && !strcmp(text, contents))) { free(text); return; }
  free(contents);
  contents = text;
  parse(text ? text : "");
  load_state();
  bool fresh = false;
  for (int i = 0; i < njobs; i++) {
    struct run *r = jobs[i].mark ? run_of(jobs[i].key, true) : NULL;
    if (r && !r->seen) { r->seen = now(); fresh = true; }
  }
  if (fresh) save_state();
  syslog(LOG_INFO, "read %s: %d job%s", crontab_path, njobs, njobs == 1 ? "" : "s");
  offer();
}

static void home_check(void) {
  struct stat st;
  dev_t d = stat(home, &st) == 0 ? st.st_dev : 0;
  if (home_known && d == home_dev) return;
  bool again = home_known;
  home_dev = d;
  home_known = true;
  rewatch();
  free(contents);
  contents = NULL;
  for (int i = 0; i < nruns; i++) runs[i].last = runs[i].seen = 0;
  reload();
  if (again) syslog(LOG_INFO, "%s is another filing system now", home);
  started_home();
}

static void inotified(void) {
  char buf[4096] __attribute__((aligned(__alignof__(struct inotify_event))));
  bool again = false, read_it = false;
  for (;;) {
    ssize_t n = read(inotify_fd, buf, sizeof buf);
    if (n <= 0) break;
    for (char *p = buf; p < buf + n; ) {
      struct inotify_event *ev = (struct inotify_event *)p;
      if (ev->wd != watch_cron || (ev->mask & (IN_DELETE_SELF | IN_MOVE_SELF | IN_IGNORED))) again = true;
      else if (ev->len && !strcmp(ev->name, CRON_FILE)) read_it = true;
      p += sizeof *ev + ev->len;
    }
  }
  if (again) rewatch();
  if (again || read_it) reload();
}

/* --- The socket ------------------------------------------------------------------------------------------- */

static void answer(int fd) {
  char line[256];
  size_t n = 0;
  struct pollfd p = { fd, POLLIN, 0 };
  while (n + 1 < sizeof line && poll(&p, 1, 2000) > 0) {
    ssize_t r = read(fd, line + n, sizeof line - 1 - n);
    if (r <= 0) break;
    n += (size_t)r;
    if (memchr(line, '\n', n)) break;
  }
  line[n] = 0;
  line[strcspn(line, "\r\n")] = 0;
  char reply[128] = "error what?\n";
  if (!strcmp(line, "reload")) {
    reload();
    snprintf(reply, sizeof reply, "ok\n");
  } else if (!strncmp(line, "run ", 4)) {
    snprintf(reply, sizeof reply, "error no such job\n");
    for (int i = 0; i < njobs; i++)
      if (!strcmp(jobs[i].key, line + 4)) {
        int before = nrunning;
        run_job(&jobs[i], ", asked for");
        if (nrunning > before) snprintf(reply, sizeof reply, "ok %d\n", (int)running[nrunning - 1].pid);
        else snprintf(reply, sizeof reply, "error it could not be started\n");
        break;
      }
  }
  ssize_t w = write(fd, reply, strlen(reply));
  (void)w;
}

/* --- The desktop's options, watched by a thread of their own ---------------------------------------------- */

static void *watcher(void *arg) {
  (void)arg;
  static const char *names[] = { "time.zone", "system.home" };
  ossys_handle watch;
  if (ossys_desktop_wimp_watch_options(wimp, (ossys_string_list_t){ names, 2 }, &watch, NULL) != 0) return NULL;
  for (;;) {
    ossys_desktop_event_t e;
    ossys_release();
    if (ossys_desktop_wimp_poll(wimp, -1, &e, NULL) != 0) { sleep(1); continue; }
    if (e.kind != OSSYS_DESKTOP_EVENT_KIND_OPTION_CHANGED) continue;
    char c = !strcmp(e.text, "time.zone") ? 'z' : 'h';
    ssize_t w = write(wake[1], &c, 1);
    (void)w;
  }
  return NULL;
}

static void on_child(int sig) {
  (void)sig;
  int saved = errno;
  char c = 'c';
  ssize_t w = write(wake[1], &c, 1);
  (void)w;
  errno = saved;
}

int main(int argc, char **argv) {
  int c;
  while ((c = getopt(argc, argv, "x:")) != -1) {
    if (c == 'x') speed = atof(optarg);
    else { fprintf(stderr, "Usage: crond [-x speed]\n"); return 1; }
  }
  if (speed <= 0) speed = 1;
  base_real = real_now();
  base = (time_t)base_real;
  openlog("cron", LOG_PID, LOG_CRON);
  const char *h = getenv("HOME");
  snprintf(home, sizeof home, "%s", h && *h ? h : "/home");
  snprintf(dir, sizeof dir, "%s/%s", home, CRON_DIR);
  snprintf(crontab_path, sizeof crontab_path, "%s/%s", dir, CRON_FILE);
  snprintf(state_path, sizeof state_path, "%s/%s", dir, CRON_STATE);
  tzset();

  if (pipe2(wake, O_CLOEXEC | O_NONBLOCK) < 0) { perror("crond: pipe"); return 1; }
  signal(SIGPIPE, SIG_IGN);
  struct sigaction sa = { 0 };
  sa.sa_handler = on_child;
  sa.sa_flags = SA_RESTART | SA_NOCLDSTOP;
  sigaction(SIGCHLD, &sa, NULL);

  listener = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  struct sockaddr_un addr = { .sun_family = AF_UNIX };
  memcpy(addr.sun_path + 1, CRON_SOCKET, strlen(CRON_SOCKET));
  socklen_t len = (socklen_t)(offsetof(struct sockaddr_un, sun_path) + 1 + strlen(CRON_SOCKET));
  if (listener >= 0 && (bind(listener, (struct sockaddr *)&addr, len) < 0 || listen(listener, 8) < 0)) {
    fprintf(stderr, "crond: @%s: %s\n", CRON_SOCKET, strerror(errno));
    close(listener);
    listener = -1;
  }
  inotify_fd = inotify_init1(IN_NONBLOCK | IN_CLOEXEC);

  /* The desktop, if there is one: its options watched (signals kept from the thread), and Configure told. */
  if (ossys_lookup(OSSYS_DESKTOP_WIMP, &wimp) != 0) wimp = 0;
  if (wimp) {
    sigset_t all, old;
    sigfillset(&all);
    pthread_sigmask(SIG_BLOCK, &all, &old);
    pthread_t t;
    if (pthread_create(&t, NULL, watcher, NULL) == 0) pthread_detach(t);
    pthread_sigmask(SIG_SETMASK, &old, NULL);
  }

  load_runs();
  home_check();
  time_t checked = now();
  checked -= checked % 60;
  for (;;) {
    /* The next job due. */
    time_t next = -1;
    schedule_zone(true);
    for (int i = 0; i < njobs; i++) {
      if (!jobs[i].on) continue;
      time_t t = cron_next(&jobs[i].when, checked);
      if (t > 0 && (next < 0 || t < next)) next = t;
    }
    schedule_zone(false);
    int timeout = -1;
    if (next > 0) {
      double ms = ((double)next - now_f()) / speed * 1000.0;
      timeout = ms <= 0 ? 0 : ms > 6 * 3600 * 1000.0 ? 6 * 3600 * 1000 : (int)ms + 1;
    }
    struct pollfd fds[3 + MOST_RUNNING];
    int nf = 0;
    fds[nf++] = (struct pollfd){ wake[0], POLLIN, 0 };
    fds[nf++] = (struct pollfd){ listener, POLLIN, 0 };
    fds[nf++] = (struct pollfd){ inotify_fd, POLLIN, 0 };
    for (int i = 0; i < nrunning; i++) fds[nf++] = (struct pollfd){ running[i].fd, POLLIN, 0 };
    int ready = poll(fds, (nfds_t)nf, timeout);
    if (ready > 0) {
      if (fds[0].revents) {
        char what[64];
        ssize_t n;
        bool zone_changed = false, home_changed = false;
        while ((n = read(wake[0], what, sizeof what)) > 0)
          for (ssize_t i = 0; i < n; i++) { if (what[i] == 'z') zone_changed = true; if (what[i] == 'h') home_changed = true; }
        if (zone_changed) read_zone();
        if (home_changed) home_check();
      }
      if (fds[1].revents & POLLIN) {
        int fd = accept4(listener, NULL, NULL, SOCK_CLOEXEC);
        if (fd >= 0) { answer(fd); close(fd); }
      }
      if (fds[2].revents & POLLIN) inotified();
      for (int i = 3; i < nf; i++) {
        if (!fds[i].revents) continue;
        for (int k = 0; k < nrunning; k++)
          if (running[k].fd == fds[i].fd && running[k].fd >= 0) { drain(&running[k]); break; }
      }
    }
    reap();

    /* The jobs due since the last look. */
    time_t t = now();
    t -= t % 60;
    if (t <= checked) continue;
    if (t - checked > GAP) {
      syslog(LOG_INFO, "the clock moved on %lld minutes at once: only jobs marked run-if-missed are run late", (long long)(t - checked) / 60);
      catch_up(t);
      checked = t - 60;
    }
    for (time_t m = checked + 60; m <= t; m += 60) {
      schedule_zone(true);
      bool due[MOST_JOBS];
      for (int i = 0; i < njobs; i++) due[i] = jobs[i].on && cron_matches(&jobs[i].when, m);
      schedule_zone(false);
      for (int i = 0; i < njobs; i++) if (due[i]) run_job(&jobs[i], "");
    }
    checked = t;
  }
}
