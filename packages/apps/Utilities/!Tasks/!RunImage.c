/* !Tasks: the task manager, as on RISC OS. Its icon is OSSys, at the far right of the icon bar.

   A click opens the task list: the running programs with the memory each has, services, the
   modules, and the memory modules hold (the RAM filing systems), laid out as the RISC OS Task
   Manager was. A narrow column before the memory says how much of a processor each task used
   since the list was last brought up to date (a second ago): its own time and the kernel's on its
   behalf, as the kernel measures them. The Kernel's line under the modules has the share of the
   time the kernel's thread was busy. A last section has the uptime and the load averages.

   Every service declared is listed under Services with its state (one with an icon is an
   application: its process is a task). Modules killed are listed greyed and struck through,
   unplugged, as RISC OS's *modules called them.

   The menu on a task has Quit (SIGTERM) and Kill (SIGKILL), and Bring to front (its windows brought to the
   user, through the window list, which its manifest grants it: those on the workspace shown, else on the
   workspace of the one in front of the others, restored if iconised, stacked as they were, the frontmost
   with the keyboard; a task's windows are those the window list names by its task); on a service, Stop and Restart, or
   Start; on a module, Details: Interfaces (each one the module exports, described in a window of
   its own from what the kernel knows of it), and RMKill, or RMReinit for one unplugged. The
   icon's menu has Info, System info (with links to What's new, the Source code page and the page's notices), What's new (the release notes, the page's
   changelog.html, in a new tab of the browser, at this version's release), Check for updates (the page looks for a new version now, and a box
   says what it found), Show log, New task, the Supervisor's console, Configure, Profile (which profile this browser uses, where there is one besides Main: asked of the Filer as the menu is opened), Welcome, Notifications (the page's list of this session's),
   Restart (which asks first), Suspend... (the session kept in /home/!Boot/snapshots under a name, to
   be resumed at a later start, wherever /home is connected) and Log out (behind the site's sign-in gate: programs are asked, every one ends, and
   this browser is signed out and forgets the storage's connection, the copy of the files kept here and what waits to be sent; which asks first,
   saying so, with Sync now while changes wait, as does Shift-Ctrl-F12), or Shutdown where there is no gate (the
   development server); and, while a new version of OSSys
   waits for the next start (the option "system.update"), "An update is ready: Restart to use it".

   Show log opens a document window with the system's log: the kernel's messages
   (what dmesg shows, from the kernel's modules interface) and the programs' (the Log service's,
   asked for over its socket @ossys-log) together in time order, each marked as which it is, the
   kernel's tinted and errors red; brought up to date every two seconds while it is open.

   This program is a service (/sys/services/tasks.json): the Services module shows
   its icon from boot and starts it the first time the icon is used, handing it the icon and the
   event that woke it. Its manifest grants it the two powers it has over other programs and the
   machine: the services administration interface (Stop and Restart) and the session (Restart,
   Log out, Shutdown). Run from Apps (a double-click on !Tasks), it hands the running task manager a
   request to open the list (the file type "task-list", which that one claims), or starts the
   service with the argument "--list" if there is none, and leaves.

   It was written three times, in Python, TypeScript and C, to choose a language by measurement;
   this one is the one that ships.

   What a call returns lasts until the next poll (ossys.h), so the strings of a list or a menu
   are made, shown and forgotten within one turn of the loop; what must last longer (which row
   is which task, the times the last list showed) is copied into this program's own tables. */
#include <dirent.h>
#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <ftw.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/time.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>
#include <ossys/wimp.h>
#include "../../../c/json.h"

/* The kinds of program the kernel runs, each with the version of what it speaks. */
/* (Node's version is NODE_VERSION in packages/node/src/lib/process.ts: change both together. Node programs run in a
   browser only where the build has a sandbox.) */
#define PERSONALITIES "POSIX (musl 1.2.5), WASI (preview 1), Node (24.11.1)"
#define REFRESH_MS 1000
#define TITLE "Message from Task Manager"
#define MAX_ROWS 1024
#define NAME 96
#define COUNT(a) (sizeof(a) / sizeof((a)[0]))
#define LIST_TYPE "task-list"

static ossys_handle procs, modules, services, list;
static uint32_t list_id, asked_id;
static ossys_handle asked;
static bool asked_shutdown;          /* whether the box that is up is the shutdown question */
static bool asked_restart;           /* whether it offers Restart (asked, or for an update that is ready) */
static bool asked_logout;            /* whether the box that is up is the log out question */
static bool asked_checking;          /* whether it is the "Checking for updates" box (Cancel forgets the check) */
static bool checking;                /* Check for updates asked, its answer not yet shown */
static char asked_kill[64];          /* the module the box that is up asks about killing, or "" */
static char asked_leaving[48];       /* how the page was being left when the box that is up asked (the page's own word for it), or "" */
static char asked_replace[101];      /* the session the box that is up asks about replacing, or "" */
static double due;
static char version[32] = "?";

/* Which task, service or module each row of the list is (0, "": none). */
static uint32_t row_pid[MAX_ROWS];
static char row_service[MAX_ROWS][NAME];
static char row_module[MAX_ROWS][NAME];
static uint32_t row_count;

/* What each entry of the menu that is up does. */
enum action { NOTHING, BRING_TO_FRONT, WHATS_NEW, CHECK_UPDATES, SHOW_LOG, NEW_TASK, CONSOLE, CONFIGURE, PROFILE, WELCOME, NOTIFICATIONS, RESTART, RESTART_ASKED, SUSPEND, SHUTDOWN, QUIT, KILL, STOP_SERVICE, RESTART_SERVICE, START_SERVICE, DESCRIBE, RMKILL, RMREINIT };
#define MENU 40
static struct { enum action what; uint32_t pid; char name[NAME]; } menu[MENU];

/* The windows describing an interface (Details ▸ Interfaces), let go when closed. */
#define DETAILS 8
static struct { ossys_handle window; uint32_t id; } details[DETAILS];
static uint32_t menu_len;

/* The times a list showed, to work the next list's shares of a processor out from: `seen` is the
   last list's, `now` the one being made. Pid 0 is the kernel. */
struct times { bool any; uint64_t uptime; uint32_t n; struct used { uint32_t pid; uint64_t used; char share[8]; bool shared; } of[MAX_ROWS]; };
static struct times seen, now;
/* Whether the list is being remade a moment after the last (too short to measure over: the last shares again), and the time of day. */
static bool again;
static double wall_ms;

/* ---- Small things -------------------------------------------------------------------------- */

/* Text made for this turn of the loop (let go at the next poll). */
static const char *text(const char *format, ...) {
  va_list args;
  va_start(args, format);
  int n = vsnprintf(NULL, 0, format, args);
  va_end(args);
  char *out = ossys_alloc((size_t)n + 1);
  va_start(args, format);
  vsnprintf(out, (size_t)n + 1, format, args);
  va_end(args);
  return out;
}

static double now_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return (double)t.tv_sec * 1000.0 + (double)t.tv_nsec / 1e6;
}

/* A size as RISC OS wrote them: in K, or M once it is large. */
static const char *size(uint64_t n) {
  return n >= 10 * 1024 * 1024 ? text("%.1fM", (double)n / (1024 * 1024)) : text("%lluK", (unsigned long long)((n + 1023) / 1024));
}

/* A length of time as uptime writes it: "0:07:42", or "3 days 2:07:42". */
static const char *duration(uint64_t s) {
  uint64_t days = s / 86400;
  const char *lead = days ? text("%llu day%s ", (unsigned long long)days, days == 1 ? "" : "s") : "";
  return text("%s%llu:%02llu:%02llu", lead, (unsigned long long)(s % 86400 / 3600), (unsigned long long)(s % 3600 / 60), (unsigned long long)(s % 60));
}

static const char *loads(ossys_u32_u32_u32_tuple_t l) { return text("%.2f %.2f %.2f", l.f0 / 65536.0, l.f1 / 65536.0, l.f2 / 65536.0); }

/* A share of a processor: time used out of time passed (both in microseconds), as "37%". */
static const char *share(double used, double passed) {
  if (passed <= 0) return "";
  double percent = used / passed * 100 + 0.5;
  return text("%d%%", percent < 0 ? 0 : percent > 100 ? 100 : (int)percent);
}

static void complain(const char *what) { fprintf(stderr, "Tasks: %s: %s\n", what, ossys_error()); }

/* ---- The list -------------------------------------------------------------------------------- */

static int by_name(const void *a, const void *b) {
  const ossys_kernel_process_info_t *x = a, *y = b;
  int c = strcasecmp(x->name, y->name);
  if (!c) c = strcmp(x->name, y->name);
  return c ? c : (x->pid > y->pid) - (x->pid < y->pid);
}

static bool has_icon(const ossys_system_service_info_t *s) {
  for (uint32_t i = 0; i < s->provides.len; i++) if (!strncmp(s->provides.items[i], "icon:", 5)) return true;
  return false;
}

static struct { ossys_desktop_row_t rows[MAX_ROWS]; uint32_t n; } out;
static void add(ossys_desktop_row_t row, uint32_t pid, const char *service) {
  if (out.n >= MAX_ROWS) return;
  row_pid[out.n] = pid;
  row_module[out.n][0] = 0;
  snprintf(row_service[out.n], NAME, "%s", service ? service : "");
  out.rows[out.n++] = row;
}

/* A task's share of a processor over the time since the list was last made. A task that has
   started since then is measured over its whole life; the first list has no shares. */
static const char *cpu(uint32_t pid, uint64_t used, uint64_t started, uint64_t uptime) {
  /* Every task's time is noted for the next list, whether or not there is a share to show now. */
  struct used *mine = now.n < MAX_ROWS ? &now.of[now.n++] : NULL;
  if (mine) { mine->pid = pid; mine->used = used; mine->shared = false; mine->share[0] = 0; }
  if (!seen.any) return "";
  const struct used *was = NULL;
  for (uint32_t i = 0; i < seen.n && !was; i++) if (seen.of[i].pid == pid) was = &seen.of[i];
  if (again && (was || pid == 0)) return was && was->shared ? text("%s", was->share) : "";
  double passed = was || pid == 0 ? (double)(uptime - seen.uptime) : (wall_ms - (double)started) * 1000;
  const char *value = share((double)used - (was ? (double)was->used : 0), passed);
  if (mine) { snprintf(mine->share, sizeof mine->share, "%s", value); mine->shared = true; }
  return value;
}

/* The personalities whose manifests (/usr/lib/personalities/<name>.json) give a label (in "desktop"): their program's
   name, as a process running it is named, and the label. Read once, at the first list. */
struct labelled { char *program, *label; };
static struct labelled *labelled;
static int labelled_len = -1;

static void read_labels(void) {
  labelled_len = 0;
  DIR *d = opendir("/usr/lib/personalities");
  for (struct dirent *e; d && (e = readdir(d));) {
    size_t len = strlen(e->d_name);
    if (len <= 5 || strcmp(e->d_name + len - 5, ".json")) continue;
    char *body = jread_file(text("/usr/lib/personalities/%s", e->d_name));
    jnode *m = body ? jparse(body, NULL) : NULL;
    const char *program = jstr(m, "program", NULL), *label = jstr(jget(m, "desktop"), "label", NULL);
    struct labelled *more = program && label && *label ? realloc(labelled, (size_t)(labelled_len + 1) * sizeof *labelled) : NULL;
    if (more) {
      labelled = more;
      const char *slash = strrchr(program, '/');
      labelled[labelled_len++] = (struct labelled){ strdup(slash ? slash + 1 : program), strdup(label) };
    }
    jfree(m);
    free(body);
  }
  if (d) closedir(d);
}

/* What the user lent a personality's task (ADR 0136): ", lent /host/games" (and " read-only" for one that may not be
   changed), one after another; "" for none. Asked only of a personality's task. */
static ossys_handle personas_;
static const char *lent_to(uint32_t pid) {
  ossys_system_loan_list_t loans = { 0 };
  if ((!personas_ && ossys_lookup(OSSYS_SYSTEM_PERSONALITIES, &personas_) != 0) || ossys_system_personalities_loans(personas_, pid, &loans) != 0) return "";
  const char *out = "";
  for (uint32_t i = 0; i < loans.len; i++) out = text("%s, lent %s%s", out, loans.items[i].path, loans.items[i].writable ? "" : " read-only");
  return out;
}

/* A task's name: a personality's task (a process running its program) by the name it gave the Wimp, which the
   personality gives its first thread, with the personality's label, and what the user lent it. */
static const char *task_name(const ossys_kernel_process_info_t *t) {
  ossys_kernel_thread_info_list_t threads;
  if (labelled_len < 0) read_labels();
  for (int i = 0; i < labelled_len; i++) {
    if (strcmp(t->name, labelled[i].program)) continue;
    if (ossys_kernel_process_list_threads(procs, t->pid, &threads) || !threads.len || !*threads.items[0].name) return text("%s%s", t->name, lent_to(t->pid));
    return text("%s (%s)%s", threads.items[0].name, labelled[i].label, lent_to(t->pid));
  }
  return t->name;
}

static void refresh(void) {
  if (!list) return;
  ossys_kernel_process_info_list_t everyone;
  ossys_system_service_info_list_t declared;
  ossys_kernel_system_stats_t stats;
  ossys_kernel_module_info_list_t loaded, unplugged;
  ossys_kernel_area_list_t areas;
  if (ossys_kernel_process_list(procs, &everyone) || ossys_system_services_list(services, &declared) || ossys_kernel_process_stats(procs, &stats)
      || ossys_kernel_modules_enumerate(modules, &loaded) || ossys_kernel_modules_unplugged(modules, &unplugged) || ossys_kernel_modules_areas(modules, &areas)) { complain("list"); return; }
  qsort(everyone.items, everyone.len, sizeof *everyone.items, by_name);
  uint64_t most = 1, total = 0;
  for (uint32_t i = 0; i < everyone.len; i++) { total += everyone.items[i].memory; if (everyone.items[i].memory > most) most = everyone.items[i].memory; }
  for (uint32_t i = 0; i < areas.len; i++) { total += areas.items[i].bytes; if (areas.items[i].bytes > most) most = areas.items[i].bytes; }
#define BAR(n) ((int32_t)((double)(n) / (double)most * 100 + 0.5))

  now.any = true;
  now.uptime = stats.uptime;
  now.n = 0;
  again = seen.any && stats.uptime - seen.uptime < 250000;
  struct timeval wall;
  gettimeofday(&wall, NULL);
  wall_ms = (double)wall.tv_sec * 1000.0 + (double)wall.tv_usec / 1000.0;

  out.n = 0;
  add(ossys_heading("Application tasks", "CPU"), 0, NULL);
  uint32_t shown = 0;
  for (int pass = 0; pass < 2; pass++) {
    /* First the tasks; then, under their own heading, the services that have no icon (one with
       an icon is an application the system starts: its process is a task). */
    bool headed = false;
    if (pass == 0) {
      for (uint32_t i = 0; i < everyone.len; i++) {
        const ossys_kernel_process_info_t *t = &everyone.items[i];
        bool service = false;
        for (uint32_t j = 0; j < declared.len && !service; j++) service = declared.items[j].pid == t->pid && t->pid && !has_icon(&declared.items[j]);
        if (service) continue;
        const char *label = text("%s%s%s", task_name(t), t->threads > 1 ? text(" (%u threads)", t->threads) : "", t->stopped ? " (stopped)" : "");
        add(ossys_row(label, t->memory ? size(t->memory) : "", t->memory ? BAR(t->memory) : -1, cpu(t->pid, t->user_time + t->system_time, t->started, stats.uptime)), t->pid, NULL);
        shown++;
      }
      if (!shown) add(ossys_row("(none)", "", -1, ""), 0, NULL);
      continue;
    }
    for (uint32_t j = 0; j < declared.len; j++) {
      const ossys_system_service_info_t *s = &declared.items[j];
      if (has_icon(s)) continue;
      if (!headed) { add(ossys_heading("Services", ""), 0, NULL); headed = true; }
      const ossys_kernel_process_info_t *t = NULL;
      for (uint32_t i = 0; i < everyone.len && !t; i++) if (s->pid && everyone.items[i].pid == s->pid) t = &everyone.items[i];
      const char *label = strcmp(s->state, "running") ? text("%s (%s)", s->name, s->state) : s->name;
      add(ossys_row(label, t && t->memory ? size(t->memory) : "", t && t->memory ? BAR(t->memory) : -1, t ? cpu(t->pid, t->user_time + t->system_time, t->started, stats.uptime) : ""),
          t ? t->pid : 0, s->name);
    }
  }
  add(ossys_heading("Module tasks", ""), 0, NULL);
  /* (Names only, as RISC OS listed them: *modules has the versions.) */
  for (uint32_t i = 0; i < loaded.len + unplugged.len; i++) {
    const char *title = i < loaded.len ? loaded.items[i].title : unplugged.items[i - loaded.len].title;
    /* (One unplugged has a bar of -2: greyed and struck through.) */
    uint32_t at = out.n;
    add(ossys_row(title, "", i < loaded.len ? -1 : -2, strcmp(title, "Kernel") ? "" : cpu(0, stats.kernel_time, 0, stats.uptime)), 0, NULL);
    if (out.n > at) snprintf(row_module[at], NAME, "%s", title);
  }
  add(ossys_heading("System memory allocation", ""), 0, NULL);
  for (uint32_t i = 0; i < areas.len; i++)
    add(ossys_row(text("%s (%s)", areas.items[i].name, areas.items[i].module), size(areas.items[i].bytes), BAR(areas.items[i].bytes), ""), 0, NULL);
  add(ossys_row("Total", size(total), -1, ""), 0, NULL);
  add(ossys_heading("Processor", ""), 0, NULL);
  add(ossys_row("Up", duration(stats.uptime / 1000000), -1, ""), 0, NULL);
  add(ossys_row("Load averages", loads(stats.load), -1, ""), 0, NULL);
  row_count = out.n;
  if (!again) seen = now;
  if (ossys_desktop_window_set_rows(list, (ossys_desktop_row_list_t){ out.rows, out.n })) complain("set-rows");
  due = now_ms() + REFRESH_MS;
}

static void open_list(void) {
  if (!list) {
    if (ossys_desktop_wimp_create_table(ossys_wimp(), "Tasks", &list, NULL) || ossys_desktop_window_id(list, &list_id)) { complain("the list"); list = 0; return; }
  }
  refresh();
}

static void close_list(void) {
  ossys_drop(list);
  list = 0;
  list_id = 0;
  seen.any = false;
}

/* ---- The log ----------------------------------------------------------------------------------- */

#define LOG_REFRESH_MS 2000
#define LOG_LINES 600
static ossys_handle log_window;
static uint32_t log_id;
static double log_due;
/* What the window last showed: the kernel's last message and the size of the programs' log, to know when it changed. */
static uint64_t log_seen_seq;
static size_t log_seen_size;

/* Escapes text for a document window. */
static const char *esc(const char *s) {
  size_t n = 0;
  for (const char *c = s; *c; c++) n += *c == '<' || *c == '>' ? 4 : *c == '&' ? 5 : 1;
  char *out = ossys_alloc(n + 1), *o = out;
  for (const char *c = s; *c; c++) {
    const char *put = *c == '<' ? "&lt;" : *c == '>' ? "&gt;" : *c == '&' ? "&amp;" : NULL;
    if (put) { strcpy(o, put); o += strlen(put); } else *o++ = *c;
  }
  *o = 0;
  return out;
}

/* The Log service's entries, as it gives them ("seconds.micro\tpri\tpid\ttag\ttext" lines), or "" if it is not there. */
static const char *program_log(size_t *size) {
  *size = 0;
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) return "";
  struct sockaddr_un addr = { .sun_family = AF_UNIX };
  memcpy(addr.sun_path + 1, "ossys-log", 9);
  size_t cap = 65536, n = 0;
  char *got = ossys_alloc(cap);
  if (connect(fd, (struct sockaddr *)&addr, (socklen_t)(offsetof(struct sockaddr_un, sun_path) + 10)) == 0 && write(fd, "dump\n", 5) == 5) {
    for (;;) {
      if (n + 1 >= cap) { char *more = ossys_alloc(cap * 2); memcpy(more, got, n); got = more; cap *= 2; }
      ssize_t r = read(fd, got + n, cap - n - 1);
      if (r < 0 && errno == EINTR) continue;
      if (r <= 0) break;
      n += (size_t)r;
    }
  }
  close(fd);
  got[n] = 0;
  *size = n;
  return got;
}

struct log_line { double at; int level; bool kernel; const char *who, *text; };
static int by_time(const void *a, const void *b) {
  const struct log_line *x = a, *y = b;
  return (x->at > y->at) - (x->at < y->at);
}

/* Remakes the window's document if the log has changed (or `force`). */
static void refresh_log(bool force) {
  log_due = now_ms() + LOG_REFRESH_MS;
  if (!log_window) return;
  ossys_kernel_log_entry_list_t kernel = { NULL, 0 };
  ossys_kernel_system_stats_t stats = { 0 };
  ossys_kernel_modules_messages(modules, 0, &kernel);
  ossys_kernel_process_stats(procs, &stats);
  size_t size;
  char *programs = (char *)program_log(&size);
  uint64_t last = kernel.len ? kernel.items[kernel.len - 1].seq : 0;
  if (!force && last == log_seen_seq && size == log_seen_size) return;
  log_seen_seq = last;
  log_seen_size = size;
  size_t lines = kernel.len;
  for (const char *c = programs; *c; c++) lines += *c == '\n';
  struct log_line *all = ossys_alloc((lines + 1) * sizeof *all);
  size_t n = 0;
  for (uint32_t i = 0; i < kernel.len; i++) {
    const ossys_kernel_log_entry_t *e = &kernel.items[i];
    all[n++] = (struct log_line){ (double)stats.boot_time / 1000.0 + (double)e->time_us / 1e6, e->level, true, e->source, e->text };
  }
  for (char *line = programs, *next; *line; line = next) {
    next = strchr(line, '\n');
    if (!next) break;
    *next++ = 0;
    char *f[5], *p = line;
    int k = 0;
    for (; k < 4 && p; k++) { f[k] = p; p = strchr(p, '\t'); if (p) *p++ = 0; }
    if (k < 4 || !p) continue;
    f[4] = p;
    int pid = atoi(f[2]);
    all[n++] = (struct log_line){ strtod(f[0], NULL), atoi(f[1]) & 7, false, pid ? text("%s[%d]", f[3], pid) : f[3], f[4] };
  }
  qsort(all, n, sizeof *all, by_time);
  size_t from = n > LOG_LINES ? n - LOG_LINES : 0, room = 64;
  const char **made = ossys_alloc((n - from + 1) * sizeof *made);
  for (size_t i = from; i < n; i++) {
    const struct log_line *l = &all[i];
    time_t t = (time_t)l->at;
    struct tm tm;
    char clock[16];
    localtime_r(&t, &tm);
    strftime(clock, sizeof clock, "%H:%M:%S", &tm);
    static const char *const said[] = { "emergency: ", "alert: ", "critical: ", "error: ", "warning: ", "", "", "" };
    const char *tag = l->level <= 3 ? "del" : l->kernel ? "mark" : NULL;
    made[i - from] = text("%s%s  %-8s %s %s%s%s%s", tag ? text("<%s>", tag) : "", clock, l->kernel ? "kernel" : "program",
                          esc(text("%s:", l->who)), said[l->level & 7], esc(l->text), tag ? text("</%s>", tag) : "", tag ? "" : "\n");
    room += strlen(made[i - from]) + 1;
  }
  char *html = ossys_alloc(room + 128), *o = html;
  o += sprintf(o, "<pre>");
  if (n == 0) o += sprintf(o, "Nothing has been logged.\n");
  for (size_t i = from; i < n; i++) o += sprintf(o, "%s", made[i - from]);
  o += sprintf(o, "<a name=\"end\"></a></pre>");
  /* (Where it was scrolled to stays, unless it was the first showing: then the end, the newest.) */
  uint32_t down = 0;
  const char *at = force ? "#end" : (ossys_desktop_window_scroll_position(log_window, &down) == 0 ? text("%u", down) : "#end");
  ossys_desktop_window_set_document(log_window, html, "", at);
}

static void show_log(void) {
  if (!log_window) {
    if (ossys_desktop_wimp_create_document(ossys_wimp(), "System log", &log_window, NULL) || ossys_desktop_window_id(log_window, &log_id)) { complain("the log"); log_window = 0; return; }
  }
  refresh_log(true);
}

/* ---- Boxes, the menu and what they do ------------------------------------------------------- */

static void ask(const char *message, const char **choices, uint32_t n) {
  if (asked) { ossys_drop(asked); asked = 0; }
  ossys_string_list_t buttons = { choices, n };
  if (ossys_desktop_wimp_create_box(ossys_wimp(), TITLE, message, (ossys_string_option_t){ false, NULL }, buttons, &asked, NULL) || ossys_desktop_window_id(asked, &asked_id)) asked = 0;
  asked_shutdown = asked_restart = asked_logout = asked_checking = false;
  asked_kill[0] = asked_replace[0] = asked_leaving[0] = 0;
}

static void box(const char *message, bool shutdown) {
  static const char *ok[] = { "OK" }, *sure[] = { "Cancel", "Shutdown" };
  ask(message, shutdown ? sure : ok, shutdown ? 2 : 1);
  asked_shutdown = asked && shutdown;
}

/* RMKill asks first: killing a module can take the desktop, the files or the network with it. */
static void kill_asked(const char *name) {
  static const char *sure[] = { "Cancel", "Kill" };
  ask(text("Are you sure you want to kill the module %s? Programs using it will lose it until it is loaded again (RMReinit).", name), sure, 2);
  if (asked) snprintf(asked_kill, sizeof asked_kill, "%s", name);
}

/* A privileged interface this program's manifest grants it, looked up when first wanted. */
static ossys_handle granted(const char *name, ossys_handle *kept) {
  if (!*kept && ossys_lookup(name, kept) != 0) complain(name);
  return *kept;
}
static ossys_handle admin_, session_, windows_;
#define ADMIN granted(OSSYS_SYSTEM_SERVICE_ADMIN, &admin_)
#define WINDOWS granted(OSSYS_DESKTOP_WINDOWS, &windows_)

/* A task's windows as the window list has them (a frame of tabs by its tab in front), at most `most`. */
static uint32_t task_windows(const char *task, ossys_desktop_window_info_t **found, uint32_t most) {
  ossys_desktop_window_info_list_t all;
  ossys_handle w = WINDOWS;
  uint32_t n = 0;
  if (!w || ossys_desktop_windows_list(w, &all)) return 0;
  for (uint32_t i = 0; i < all.len && n < most; i++) if (all.items[i].front && !strcmp(all.items[i].task, task)) found[n++] = &all.items[i];
  return n;
}

static int by_z(const void *a, const void *b) {
  const ossys_desktop_window_info_t *x = *(ossys_desktop_window_info_t *const *)a, *y = *(ossys_desktop_window_info_t *const *)b;
  return (x->z > y->z) - (x->z < y->z);
}

/* Bring to front: the task's windows on the workspace shown (or on every one); if it has none there, those
   on the workspace of its window in front of the others. Raised as the window list raises (restored if
   iconised), lowest first, so they keep their order and the frontmost has the keyboard. */
static void bring_to_front(const char *task) {
  ossys_desktop_window_info_t *found[64];
  uint32_t n = task_windows(task, found, COUNT(found)), here = 0;
  if (!n) return;
  ossys_desktop_windows_workspace(WINDOWS, &here);
  int32_t on = -2;
  const ossys_desktop_window_info_t *top = found[0];
  for (uint32_t i = 0; i < n; i++) {
    if (found[i]->workspace == (int32_t)here) on = (int32_t)here;
    if (found[i]->z > top->z) top = found[i];
  }
  if (on == -2) on = top->workspace;
  qsort(found, n, sizeof *found, by_z);
  bool done;
  for (uint32_t i = 0; i < n; i++) if (found[i]->workspace == on || found[i]->workspace == -1) ossys_desktop_windows_raise(WINDOWS, found[i]->id, &done);
}

/* Programs with work to lose are asked first (the session does that); one that objects tells
   the user why, and the session carries on. */
static void power(bool restart) { ossys_desktop_session_power(granted(OSSYS_DESKTOP_SESSION, &session_), restart, NULL, NULL); }

/* Behind the site's sign-in gate (it tells the page whose account this is: the option "system.account"), the session
   ends by logging out, not by shutting down. */
static bool gated(void) {
  const char *account = "";
  return ossys_desktop_wimp_get_option(ossys_wimp(), "system.account", &account) == 0 && account && *account;
}
static void log_out(void) {
  bool out = false;
  if (ossys_desktop_session_log_out(granted(OSSYS_DESKTOP_SESSION, &session_), &out, NULL) != 0) box("Could not log out.", false);
}
/* What Log out has this browser forget (the page does it, as when another account signs in here): the storage's
   connection, the copy of the files kept here and the changes waiting to be sent. Said in the question only when
   there is any; with changes waiting, how many and that they are lost, and Sync now first while the storage can be
   reached. (`said`: what a Sync now just came to, put first.) A WireGuard tunnel kept here is forgotten too, its key
   with it: said when there is one (the Net module's tunnel interface, which tasks.json's `needs` grants this program
   for that alone). */
static ossys_handle cloud_, tunnel_;
static bool tunnel_kept(void) {
  ossys_tunnel_tunnel_status_t t = { 0 };
  return (tunnel_ || ossys_lookup(OSSYS_TUNNEL_TUNNEL, &tunnel_) == 0) && ossys_tunnel_tunnel_status(tunnel_, &t) == 0 && t.state && strcmp(t.state, "none");
}
static bool logout_sync;             /* whether the log out question offers Sync now */
static const char *const PROVIDERS[][2] = { { "dropbox", "Dropbox" }, { "gdrive", "Google Drive" }, { "onedrive", "OneDrive" }, { "s3", "the S3-compatible bucket" } };
static const char *provider_name(const char *id) {
  for (size_t i = 0; i < COUNT(PROVIDERS); i++) if (!strcmp(PROVIDERS[i][0], id)) return PROVIDERS[i][1];
  return !strcmp(id, "folder") ? "the host folder" : "your storage";
}
static void logout_asked(const char *said) {
  static const char *sure[] = { "Cancel", "Log out" }, *sync_first[] = { "Cancel", "Sync now", "Log out" };
  ossys_fs_cloud_status_t st = { 0 };
  bool known = (cloud_ || ossys_lookup(OSSYS_FS_CLOUD, &cloud_) == 0) && ossys_fs_cloud_status(cloud_, &st) == 0;
  bool home = known && *st.provider && strcmp(st.state, "none") && strcmp(st.state, "unavailable") && strcmp(st.state, "guest");
  const char *folders = "";
  ossys_desktop_wimp_get_option(ossys_wimp(), "storage.folders", &folders);
  unsigned waiting = 0;
  const char *to = home ? provider_name(st.provider) : "your storage";
  for (size_t i = 0; known && i < COUNT(PROVIDERS); i++) {
    const char *w = "";
    if (ossys_fs_cloud_waiting(cloud_, PROVIDERS[i][0], &w) != 0 || !w || !*w) continue;
    unsigned n = 0;
    for (const char *c = w; *c; c++) n += *c == '\n';
    if (n && !waiting && !home) to = PROVIDERS[i][1];
    waiting += n;
  }
  logout_sync = waiting && home && !strcmp(st.state, "online");
  const char *message = "Are you sure you want to log out? Every program is ended, and this browser is signed out of OSSys.";
  const char *vpn = tunnel_kept() ? "\n\nIt also forgets every VPN tunnel kept here, with its configuration and private key: import the configuration again to use one." : "";
  if (home || (folders && *folders) || waiting)
    message = text("%s%sAre you sure you want to log out? Every program is ended, this browser is signed out of OSSys, and it forgets your storage: "
                   "its connection to %s, the copy of your files kept here and anything not yet sent. Your files in %s are not touched, and suspended sessions "
                   "stay in your home folder; you connect this browser again the next time you sign in here.%s",
                   said ? said : "", said ? "\n\n" : "", to, to,
                   !waiting ? "" : text("\n\n%u change%s waiting for %s %s not been sent and will be lost.%s", waiting, waiting == 1 ? "" : "s", to,
                                         waiting == 1 ? "has" : "have", logout_sync ? " Sync now tries to send them first." : ""));
  if (*vpn) message = text("%s%s", message, vpn);
  ask(message, logout_sync ? sync_first : sure, logout_sync ? 3 : 2);
  asked_logout = asked != 0;
}
static void logout_sync_now(void) {
  const char *said = "";
  for (size_t i = 0; cloud_ && i < COUNT(PROVIDERS); i++) {
    const char *w = "", *got = "";
    if (ossys_fs_cloud_waiting(cloud_, PROVIDERS[i][0], &w) == 0 && w && *w && ossys_fs_cloud_sync_now(cloud_, PROVIDERS[i][0], &got) == 0 && got)
      said = *said ? text("%s %s", said, got) : got;
  }
  logout_asked(*said ? said : NULL);
}
static void shutdown_asked(void) {
  if (!gated()) { box("Are you sure you want to shut OSSys down?", true); return; }
  logout_asked(NULL);
}
static void restart_asked(void) {
  static const char *sure[] = { "Cancel", "Restart" };
  ask("Are you sure you want to restart OSSys? Every program is ended and started afresh.", sure, 2);
  asked_restart = asked != 0;
}

/* Suspend.... Sessions are kept in /home/!Boot/snapshots, so only while /home is the user's storage,
   connected: otherwise a box says why, before anything is asked. A form naming the session (as it was resumed from,
   else the day and time), saying which programs will be started again and which will not, how much the memory
   volumes' files come to against what /home's storage has free, and what in them is left out (sockets, named pipes,
   devices). A name already kept is asked about before it is replaced. Suspend asks the session to suspend: programs
   that ask before closing are asked first, then the Filer keeps it, and the session ends once it is stored. */
#define SNAPSHOTS "/home/!Boot/snapshots"
static ossys_handle suspend_form;
static uint32_t suspend_id;

/* What the memory volumes hold that a snapshot leaves out (counted by nftw; the Filer keeps the same volumes: session.c). */
static unsigned left_out;
static int count_left(const char *path, const struct stat *st, int kind, struct FTW *at) {
  (void)path; (void)at;
  if (kind == FTW_F && !S_ISREG(st->st_mode)) left_out++;
  return 0;
}
static unsigned memory_left_out(void) {
  FILE *mtab = fopen("/etc/mtab", "r");
  char label[256], at[1024], type[64];
  dev_t seen[16];
  int nseen = 0;
  left_out = 0;
  /* (A volume mounted at two places, as /tmp is at /var/tmp, is counted once, as the Filer keeps it once.) */
  while (mtab && fscanf(mtab, "%255s %1023s %63s %*[^\n]", label, at, type) == 3) {
    if (strcmp(type, "memfs") || (strcmp(label, "ramfs") && strcmp(label, "tmpfs") && strcmp(label, "run"))) continue;
    struct stat st;
    bool again = false;
    if (stat(at, &st) == 0) {
      for (int i = 0; i < nseen; i++) again = again || seen[i] == st.st_dev;
      if (!again && nseen < (int)(sizeof seen / sizeof *seen)) seen[nseen++] = st.st_dev;
    }
    if (!again) nftw(at, count_left, 16, FTW_PHYS | FTW_MOUNT);
  }
  if (mtab) fclose(mtab);
  return left_out;
}

static void suspend_asked(void) {
  if (suspend_form) { ossys_desktop_window_raise(suspend_form); return; }
  const char *home = "";
  char provider[32] = "", state[32] = "";
  ossys_desktop_wimp_get_option(ossys_wimp(), "system.home", &home);
  if (!home || sscanf(home, "%31s %31s", provider, state) < 2 || !strcmp(provider, "memory")) {
    box("A session cannot be suspended while /home is in memory only: suspended sessions are kept in /home (in /home/!Boot/snapshots). Choose Dropbox or a host folder in Configure > Storage first.", false);
    return;
  }
  if (strcmp(state, "online")) { box(text("A session cannot be suspended while /home is not connected (it is %s): suspended sessions are kept in /home. Try again once it is.", state), false); return; }
  const char *was = "";
  /* (The session resumed in this start, if it was: suspended again under its name by default.) */
  char name[101];
  ossys_desktop_wimp_get_option(ossys_wimp(), "system.session-name", &was);
  if (was && *was) snprintf(name, sizeof name, "%s", was);
  else { time_t t = time(NULL); struct tm tm; localtime_r(&t, &tm); strftime(name, sizeof name, "%A %H.%M", &tm); }
  ossys_desktop_suspended_task_list_t tasks = { NULL, 0 };
  ossys_kernel_area_list_t areas = { NULL, 0 };
  ossys_desktop_session_suspend_report(granted(OSSYS_DESKTOP_SESSION, &session_), &tasks, NULL);
  ossys_kernel_modules_areas(modules, &areas);
  uint64_t kept = 0, free_ = 0;
  for (uint32_t i = 0; i < areas.len; i++) if (!strcmp(areas.items[i].module, "MemFS")) kept += areas.items[i].bytes;
  struct statvfs sv;
  if (statvfs("/home", &sv) == 0) free_ = (uint64_t)sv.f_bavail * sv.f_frsize;
  unsigned left = memory_left_out();
  uint32_t n = 0, most = tasks.len + 9;
  ossys_desktop_control_t *c = ossys_alloc(most * sizeof *c);
  static const char *none[1];
#define CONTROL(k, nm, lb, vl) (c[n++] = (ossys_desktop_control_t){ OSSYS_DESKTOP_CONTROL_KIND_##k, nm, lb, vl, { none, 0 } })
  CONTROL(FIELD, "name", "Name", name);
  CONTROL(HEADING, "", "Programs", "");
  if (!tasks.len) CONTROL(LABEL, "", "None to start again.", "");
  for (uint32_t i = 0; i < tasks.len; i++) CONTROL(LABEL, "", text("%s: %s", tasks.items[i].name, tasks.items[i].resumes ? tasks.items[i].why : "will not resume"), "");
  CONTROL(LABEL, "", "Files and windows come back; programs start afresh, without what they held in memory.", "");
  CONTROL(LABEL, "", free_ ? text("Kept in /home/!Boot/snapshots. Files in memory: %s; /home has %s free.", size(kept), size(free_)) : text("Kept in /home/!Boot/snapshots. Files in memory: %s.", size(kept)), "");
  if (left) CONTROL(LABEL, "", text("Left out: %u socket%s, named pipe%s or device%s in memory (what they stood for ends with the session).", left, left == 1 ? "" : "s", left == 1 ? "" : "s", left == 1 ? "" : "s"), "");
  CONTROL(BUTTON, "cancel", "Cancel", "");
  CONTROL(BUTTON, "suspend", "Suspend", "");
#undef CONTROL
  if (ossys_desktop_wimp_create_form(ossys_wimp(), "Suspend session", (ossys_desktop_control_list_t){ c, n }, &suspend_form, NULL) || ossys_desktop_window_id(suspend_form, &suspend_id)) {
    complain("the suspend form");
    suspend_form = 0;
  }
}
static void suspend_closed(void) { ossys_drop(suspend_form); suspend_form = 0; suspend_id = 0; }
static void suspend_now(const char *name) {
  bool done = false;
  if (ossys_desktop_session_suspend(granted(OSSYS_DESKTOP_SESSION, &session_), name, &done, NULL) != 0) box(text("Could not suspend the session: %s.", ossys_error()), false);
}
static void suspend_pressed(const char *button) {
  ossys_string_string_tuple_list_t values = { NULL, 0 };
  const char *name = "";
  if (!strcmp(button, "suspend") && ossys_desktop_window_get_values(suspend_form, &values) == 0)
    for (uint32_t i = 0; i < values.len; i++) if (!strcmp(values.items[i].f0, "name")) name = values.items[i].f1;
  char kept[101];
  name += strspn(name, " ");
  snprintf(kept, sizeof kept, "%s", name);
  for (size_t end = strlen(kept); end > 0 && kept[end - 1] == ' '; end--) kept[end - 1] = 0;
  bool cancel = strcmp(button, "suspend") != 0;
  /* (The name is the snapshot's directory in /home/!Boot/snapshots: a name a directory may have.) */
  bool plain = *kept && *kept != '.' && !strchr(kept, '/');
  for (const char *at = kept; *at; at++) if ((unsigned char)*at < 0x20) plain = false;
  if (!cancel && !plain) { box("Give the session a name, without '/' and not starting with '.'.", false); return; }
  suspend_closed();
  if (cancel) return;
  struct stat st;
  /* (The session resumed in this start, suspended again under its name while resumed sessions are kept: replaced
     without asking, by design. Any other name kept is asked about.) */
  const char *was = "", *keep = "";
  ossys_desktop_wimp_get_option(ossys_wimp(), "system.session-name", &was);
  ossys_desktop_wimp_get_option(ossys_wimp(), "sessions.keep", &keep);
  bool again = was && keep && !strcmp(was, kept) && !strcmp(keep, "on");
  if (!again && stat(text("%s/%s", SNAPSHOTS, kept), &st) == 0) {
    static const char *sure[] = { "Cancel", "Replace" };
    ask(text("A session called '%s' is already kept. Replace it?", kept), sure, 2);
    if (asked) snprintf(asked_replace, sizeof asked_replace, "%s", kept);
    return;
  }
  suspend_now(kept);
}

/* Check for updates: the Wimp asks the page, and "system.update" (watched) reads what it found once it has
   looked: a box says so, with Restart when a new version is ready. */
static void update_checked(void);
static void check_updates(void) {
  static const char *cancel[] = { "Cancel" };
  checking = true;
  /* (Said while the page looks: a version being fetched can take up to a minute. The answer's box takes its place.) */
  ask("Checking for updates…", cancel, 1);
  asked_checking = asked != 0;
  ossys_desktop_wimp_set_option(ossys_wimp(), "system.update", "check");
  update_checked();
}
static void update_checked(void) {
  const char *found = "";
  if (!checking || ossys_desktop_wimp_get_option(ossys_wimp(), "system.update", &found) != 0 || !found || !strcmp(found, "checking")) return;
  checking = false;
  if (!strcmp(found, "ready")) {
    static const char *restart[] = { "Cancel", "Restart" };
    ask("An update is ready: Restart to use it.", restart, 2);
    asked_restart = asked != 0;
  } else if (!strcmp(found, "current")) box(text("OSSys %s is up to date.", version), false);
  else if (!strcmp(found, "offline")) box("Could not check for updates: the server could not be reached (are you offline?).", false);
  else if (!strcmp(found, "none")) box("Could not check for updates: this page has no service worker to update (as under the development server).", false);
  else box("Could not check for updates: a new version was found but could not be fetched whole. Try again later.", false);
}

/* Starts a program from a command line, with nowhere for its output to go. */
static void new_task(const char *line) {
  char *copy = ossys_alloc(strlen(line) + 1), *save = NULL;
  const char *argv[64];
  int argc = 0;
  strcpy(copy, line);
  for (char *word = strtok_r(copy, " \t\n", &save); word && argc < 63; word = strtok_r(NULL, " \t\n", &save)) argv[argc++] = word;
  argv[argc] = NULL;
  ossys_handle child = 0;
  uint32_t pid = 0;
  if (argc == 0) return;
  /* The desktop shows it is loading, from before the program is fetched until something of it appears. */
  ossys_handle soon = 0;
  if (ossys_desktop_wimp_starting_soon(ossys_wimp(), &soon, NULL) != 0) soon = 0;
  int failed = ossys_start(argv, "/home", true, &child);
  const char *why = failed ? text("%s", ossys_error()) : "";
  if (!failed && ossys_kernel_child_pid(child, &pid) == 0) ossys_desktop_wimp_starting(ossys_wimp(), pid);
  if (soon) ossys_drop(soon);
  if (!failed) {
    ossys_drop(child);
    return;
  }
  box(strcmp(why, "not-found") ? text("Could not run '%s': %s.", argv[0], why) : text("Could not run '%s': '%s' not found.", argv[0], argv[0]), false);
}

/* The Ask bar (ADR 0187) is a window of Angus's: of the Angus that runs, else of one started for it, which nothing is until the key is
   first pressed. (Pressed again while that one starts, it is on its way.) */
static void ask_bar(void) {
  static time_t started;
  bool taken = false;
  if (ossys_desktop_wimp_offer_file(ossys_wimp(), "angus:ask", "angus-app", &taken) == 0 && taken) return;
  if (started && time(NULL) - started < 10) return;
  started = time(NULL);
  new_task("/bin/python /apps/Utilities/!Angus/!RunImage.py --ask");
}

static void show_menu(const char *title, ossys_desktop_menu_entry_t *entries, uint32_t n) {
  if (ossys_desktop_wimp_show_menu(ossys_wimp(), title, (ossys_desktop_menu_entry_list_t){ entries, n }, NULL)) complain("menu");
}

/* This version's minor release ("1.3" of "1.3.5_594"), which names its section of What's new. */
static const char *minor(void) {
  int major = 0, minor_ = 0;
  return sscanf(version, "%d.%d", &major, &minor_) == 2 ? text("%d.%d", major, minor_) : "";
}

/* What's new: the page's changelog.html in a new tab, at this version's release. A menu choice is the user's act, so
   the page opens it at once (open-url). The page's origin is the Wimp's option system.origin. */
static void whats_new(void) {
  const char *origin = "";
  ossys_desktop_wimp_get_option(ossys_wimp(), "system.origin", &origin);
  if (!origin || !*origin) { box("What's new cannot be opened here: there is no page to open it from.", false); return; }
  if (ossys_desktop_wimp_open_url(ossys_wimp(), text("%s/changelog.html%s%s", origin, *minor() ? "#" : "", minor()), NULL) != 0) complain("open-url");
}

/* The Filer's answer to a `filer profile` command over its socket ("ok" or "error <why>", then what it prints), or NULL if it
   gives none in the time. */
static const char *filer_profile(const char *words, int ms) {
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) return NULL;
  struct sockaddr_un addr = { .sun_family = AF_UNIX };
  memcpy(addr.sun_path + 1, "ossys-filer", 11);
  const char *line = text("-\tprofile\t%s\n", words);
  size_t cap = 16384, n = 0;
  char *got = ossys_alloc(cap);
  bool ended = false;
  if (connect(fd, (struct sockaddr *)&addr, (socklen_t)(offsetof(struct sockaddr_un, sun_path) + 12)) == 0 && write(fd, line, strlen(line)) == (ssize_t)strlen(line)) {
    double until = now_ms() + ms;
    while (!ended && n + 1 < cap) {
      struct pollfd p = { fd, POLLIN, 0 };
      double left = until - now_ms();
      if (left <= 0 || poll(&p, 1, (int)left + 1) == 0) break;
      ssize_t r = read(fd, got + n, cap - n - 1);
      if (r < 0 && errno == EINTR) continue;
      if (r <= 0) ended = true; else n += (size_t)r;
    }
  }
  close(fd);
  got[n] = 0;
  return ended && n ? got : NULL;
}

/* Profile ▸ : the profiles, the one in use ticked, as entries under `parent`; how many (0: none to choose from). A look at one
   directory where there are none, which is all it costs those who have made none. */
#define PROFILES_MOST 20
static uint32_t profile_entries(ossys_desktop_menu_entry_t *e, uint32_t at, int32_t parent) {
  if (access("/home/!Boot/Profiles", F_OK) != 0) return 0;
  char *list_ = (char *)filer_profile("list", 1500), *rest = NULL;
  uint32_t n = 0;
  if (!list_ || strncmp(list_, "ok\n", 3)) return 0;
  for (char *line = strtok_r(list_ + 3, "\n", &rest); line && n < PROFILES_MOST; line = strtok_r(NULL, "\n", &rest)) {
    /* "<id>\t<name>\t<device>\t<"used" or "">\t..." */
    char *name = strchr(line, '\t'), *device = name ? strchr(name + 1, '\t') : NULL, *used = device ? strchr(device + 1, '\t') : NULL;
    if (!used) continue;
    *name++ = *device++ = *used++ = 0;
    e[at + n] = ossys_menu_entry(name);
    e[at + n].parent = parent;
    e[at + n].ticked = !strncmp(used, "used", 4);
    menu[at + n].what = PROFILE;
    snprintf(menu[at + n++].name, NAME, "%s", line);
  }
  return n > 1 ? n : 0;
}

static void use_profile(const char *id) {
  const char *said = filer_profile(text("use\t%s", id), 20000);
  if (!said) box("The Filer did not answer: the profile was not changed, or is still being changed.", false);
  else if (!strncmp(said, "error ", 6)) box(text("%c%s.", said[6] - (said[6] >= 'a' && said[6] <= 'z' ? 32 : 0), text("%.*s", (int)strcspn(said + 7, "\n"), said + 7)), false);
}

static void icon_menu(void) {
  /* (An info box: its title and perhaps a sprite, then a row to a line, "Label: value"; a value
     followed by a tab and a sprite's name is shown as that picture.) */
  const char *about[] = { "About this program", "Name: OSSys\tossys_logo", "Purpose: A lightweight operating system in the browser", "Licence: BSD-3-Clause",
    /* (Others' work: the page's and the sandbox's code, from their builds' notices files; the image's programs, from their docs.) */
    "Others' notices: /THIRD-PARTY-NOTICES.txt (the page), /usr/share/doc/LICENCES (programs)", text("Version: %s", version) };
  /* What the system is running on and how much it holds, as it is now. */
  ossys_kernel_process_info_list_t tasks = { NULL, 0 };
  ossys_kernel_area_list_t areas = { NULL, 0 };
  ossys_kernel_module_info_list_t loaded = { NULL, 0 };
  ossys_kernel_system_stats_t stats = { 0 };
  ossys_string_option_t zone = { false, NULL };
  ossys_handle env;
  const char *browser = "", *graphics = "", *helper = "";
  ossys_kernel_process_list(procs, &tasks);
  ossys_kernel_modules_areas(modules, &areas);
  ossys_kernel_modules_enumerate(modules, &loaded);
  ossys_kernel_process_stats(procs, &stats);
  if (ossys_lookup(OSSYS_SYSTEM_ENV, &env) == 0) { ossys_system_env_get(env, "TZ", &zone); ossys_drop(env); }
  ossys_desktop_wimp_get_option(ossys_wimp(), "system.browser", &browser);
  /* (OpenGL ES on WebGL 2, or none: the page finds out the first time it is asked.) */
  ossys_desktop_wimp_get_option(ossys_wimp(), "system.graphics", &graphics);
  /* (Which OSSys Helper this browser is paired with, as it last said: nobody is asked.) */
  if (ossys_lookup(OSSYS_HELPER_ABOUT, &env) == 0) { ossys_helper_about_version(env, &helper); ossys_drop(env); }
  uint64_t held = 0;
  for (uint32_t i = 0; i < tasks.len; i++) held += tasks.items[i].memory;
  for (uint32_t i = 0; i < areas.len; i++) held += areas.items[i].bytes;
  long processors = sysconf(_SC_NPROCESSORS_ONLN);
  const char *system[] = {
    "System information", text("System: OSSys %s", version),
    /* (A link the page opens in a new tab, to What's new at this version's release: one of its own files.) */
    text("What's new: in OSSys %s\t/changelog.html#%s\tlink", minor(), minor()),
    /* (And, alike, where the source of every part is (the page's source.html, made from the build's records), and
       the notices of others' work in the page; the programs' licences are in /usr/share/doc/LICENCES.) */
    "Source code: of every part\t/source.html\tlink",
    "Notices: of others' work in the page\t/THIRD-PARTY-NOTICES.txt\tlink",
    text("Browser: %s", browser && *browser ? browser : "unknown"),
    processors > 0 ? text("Processors: %ld", processors) : "Processors: ?", text("Load average: %s", loads(stats.load)),
    text("Tasks: %u", tasks.len), text("Kernel modules: %u", loaded.len), "Personalities: " PERSONALITIES,
    text("Graphics: %s", graphics && *graphics ? graphics : "unknown"),
    text("Memory in use: %s", size(held)), text("Time zone: %s", zone.some && *zone.value ? zone.value : "UTC0"),
    /* (The commits the image was built from, the base's and each component's.) */
    "Components: see /sys/components",
    /* (The last, as it is left out where there is no pairing.) */
    text("OSSys Helper: %s, paired with this browser", helper ? helper : ""),
  };
  /* (A new version of OSSys waiting for the next start: the page says so, and Restart takes it.) */
  const char *update = "";
  ossys_desktop_wimp_get_option(ossys_wimp(), "system.update", &update);
  bool ready = update && !strcmp(update, "ready");
  ossys_desktop_menu_entry_t e[16 + PROFILES_MOST];
  static const enum action does[16] = { NOTHING, NOTHING, WHATS_NEW, CHECK_UPDATES, SHOW_LOG, NOTHING, NEW_TASK, CONSOLE, CONFIGURE, NOTHING, WELCOME, NOTIFICATIONS, RESTART, RESTART_ASKED, SUSPEND, SHUTDOWN };
  e[0] = ossys_menu_entry("Info");
  e[0].info = (ossys_string_list_t){ about, COUNT(about) };
  e[1] = ossys_menu_entry("System info");
  e[1].info = (ossys_string_list_t){ system, COUNT(system) - !(helper && *helper) };
  /* (The release notes, in a new tab of the browser: the page's changelog.html, at this version's release.) */
  e[2] = ossys_menu_entry("What's new...");
  e[3] = ossys_menu_entry("Check for updates");
  e[4] = ossys_menu_entry("Show log");
  e[5] = ossys_menu_entry("New task");
  e[6] = ossys_menu_entry("");
  e[6].parent = 5;
  e[6].field = (ossys_string_option_t){ true, "" };
  e[7] = ossys_menu_entry("Supervisor");
  e[7].keys = "F12";
  e[8] = ossys_menu_entry("Configure...");
  e[8].separator = true;
  e[9] = ossys_menu_entry("Profile");
  /* (The few words for someone new that the first start showed: !Welcome.) */
  e[10] = ossys_menu_entry("Welcome...");
  /* (This session's notifications, which the page keeps and lists: asked for by an option it does not store.) */
  e[11] = ossys_menu_entry("Notifications...");
  e[12] = ossys_menu_entry("An update is ready: Restart to use it");
  e[13] = ossys_menu_entry("Restart");
  e[14] = ossys_menu_entry("Suspend...");
  e[15] = ossys_menu_entry(gated() ? "Log out" : "Shutdown");
  e[15].keys = "^⇑F12";
  /* (Without an update, or without profiles, that entry is not there, and those after it move up.) */
  uint32_t n = 0, profiles = profile_entries(e, 16, 9);
  for (uint32_t i = 0; i < 16; i++) {
    if ((i == 12 && !ready) || (i == 9 && !profiles)) continue;
    e[n] = e[i];
    menu[n++].what = does[i];
  }
  /* (Profile's own entries last, beneath it: it is the tenth whenever it is there.) */
  for (uint32_t i = 0; i < profiles; i++, n++) { e[n] = e[16 + i]; menu[n] = menu[16 + i]; }
  menu_len = n;
  show_menu("OSSys", e, n);
}

/* Details ▸ Interfaces ▸ id: the interface described, in a document window of its own. */
static void describe(const char *id) {
  ossys_string_list_t lines;
  ossys_kernel_error_t why;
  if (ossys_kernel_modules_describe(modules, id, &lines, &why) != 0) { box(text("The kernel knows nothing of %s.", id), false); return; }
  size_t n = 32;
  for (uint32_t i = 0; i < lines.len; i++) n += strlen(esc(lines.items[i])) + 1;
  char *html = ossys_alloc(n), *o = html;
  o += sprintf(o, "<pre>");
  for (uint32_t i = 0; i < lines.len; i++) o += sprintf(o, "%s\n", esc(lines.items[i]));
  sprintf(o, "</pre>");
  uint32_t slot = 0;
  while (slot < DETAILS && details[slot].window) slot++;
  if (slot == DETAILS) { ossys_drop(details[0].window); slot = 0; }
  ossys_handle w;
  if (ossys_desktop_wimp_create_document(ossys_wimp(), id, &w, NULL) || ossys_desktop_window_id(w, &details[slot].id)) { complain("details"); details[slot].window = 0; return; }
  details[slot].window = w;
  ossys_desktop_window_set_document(w, html, "", "");
}

static void row_menu(int32_t index) {
  if (index < 0 || (uint32_t)index >= row_count) return;
  ossys_desktop_menu_entry_t e[MENU];
  if (row_module[index][0]) {
    /* The menu button on a module's row: Details ▸ Interfaces ▸ each it exports, and RMKill (RMReinit once it is unplugged). */
    const char *title = row_module[index];
    ossys_kernel_module_info_list_t loaded, unplugged;
    const ossys_kernel_module_info_t *m = NULL;
    bool gone = false;
    if (ossys_kernel_modules_enumerate(modules, &loaded) || ossys_kernel_modules_unplugged(modules, &unplugged)) return;
    for (uint32_t i = 0; i < loaded.len && !m; i++) if (!strcmp(loaded.items[i].title, title)) m = &loaded.items[i];
    for (uint32_t i = 0; i < unplugged.len && !m; i++) if (!strcmp(unplugged.items[i].title, title)) { m = &unplugged.items[i]; gone = true; }
    if (!m) return;
    uint32_t n = 0;
    e[n] = ossys_menu_entry("Details");
    menu[n++].what = NOTHING;
    e[n] = ossys_menu_entry("Interfaces");
    e[n].parent = 0;
    e[n].disabled = m->exports.len == 0;
    menu[n++].what = NOTHING;
    for (uint32_t i = 0; i < m->exports.len && n < MENU - 1; i++) {
      e[n] = ossys_menu_entry(m->exports.items[i]);
      e[n].parent = 1;
      menu[n].what = DESCRIBE;
      snprintf(menu[n++].name, NAME, "%s", m->exports.items[i]);
    }
    e[n] = ossys_menu_entry(gone ? "RMReinit" : "RMKill");
    e[n].parent = 0;
    e[n].disabled = !strcmp(title, "Kernel");
    menu[n].what = gone ? RMREINIT : RMKILL;
    snprintf(menu[n++].name, NAME, "%s", title);
    menu_len = n;
    show_menu(title, e, n);
    return;
  }
  if (row_service[index][0]) {
    /* The menu button on a service's row: stop or restart it. */
    const char *name = row_service[index];
    ossys_system_service_info_list_t declared;
    const ossys_system_service_info_t *s = NULL;
    if (ossys_system_services_list(services, &declared)) return;
    for (uint32_t i = 0; i < declared.len && !s; i++) if (!strcmp(declared.items[i].name, name)) s = &declared.items[i];
    if (!s) return;
    bool running = !strcmp(s->state, "running") || !strcmp(s->state, "starting");
    e[0] = ossys_menu_entry(text("Service '%s'", name));
    e[1] = ossys_menu_entry("Stop");
    e[1].disabled = !running;
    e[2] = ossys_menu_entry(running ? "Restart" : "Start");
    menu[1].what = STOP_SERVICE;
    menu[2].what = running ? RESTART_SERVICE : START_SERVICE;
    snprintf(menu[1].name, NAME, "%s", name);
    snprintf(menu[2].name, NAME, "%s", name);
  } else {
    /* The menu button on a task's row: Quit asks the task to end (it may tidy up, or refuse); Kill ends it outright. */
    uint32_t pid = row_pid[index];
    ossys_kernel_process_info_list_t tasks;
    const char *name = NULL;
    if (!pid || ossys_kernel_process_list(procs, &tasks)) return;
    for (uint32_t i = 0; i < tasks.len && !name; i++) if (tasks.items[i].pid == pid) name = tasks.items[i].name;
    if (!name) return;
    ossys_desktop_window_info_t *found[1];
    e[0] = ossys_menu_entry(text("Task '%s'", name));
    e[1] = ossys_menu_entry("Quit");
    e[2] = ossys_menu_entry("Kill");
    e[3] = ossys_menu_entry("Bring to front");
    e[3].disabled = task_windows(name, found, 1) == 0;
    menu[1].what = QUIT;
    menu[2].what = KILL;
    menu[3].what = BRING_TO_FRONT;
    menu[1].pid = menu[2].pid = pid;
    snprintf(menu[3].name, NAME, "%s", name);
    menu[0].what = NOTHING;
    menu_len = 4;
    e[1].parent = e[2].parent = 0;
    show_menu("Tasks", e, 4);
    return;
  }
  menu[0].what = NOTHING;
  menu_len = 3;
  e[1].parent = e[2].parent = 0;
  show_menu("Tasks", e, 3);
}

static void act(uint32_t index, const char *typed) {
  if (index >= menu_len) return;
  enum action what = menu[index].what;
  uint32_t pid = menu[index].pid;
  char name[NAME];
  snprintf(name, NAME, "%s", menu[index].name);
  menu_len = 0;
  switch (what) {
    case NOTHING: return;
    case BRING_TO_FRONT: bring_to_front(name); return;
    case SHOW_LOG: show_log(); return;
    case WHATS_NEW: whats_new(); return;
    case CHECK_UPDATES: check_updates(); return;
    case NEW_TASK: new_task(typed); break;
    case CONSOLE: ossys_desktop_wimp_show(ossys_wimp(), false, NULL); break;
    case CONFIGURE: new_task("/bin/python /apps/!Configure/!RunImage.py"); break; /* (what its plain !Run starts, without sh) */
    case PROFILE: use_profile(name); return;
    case WELCOME: new_task("/apps/Utilities/!Welcome/!RunImage"); break;
    case NOTIFICATIONS: ossys_desktop_wimp_set_option(ossys_wimp(), "system.notifications", "show"); break;
    case RESTART: power(true); break;
    case RESTART_ASKED: restart_asked(); break;
    case SUSPEND: suspend_asked(); return;
    case SHUTDOWN: shutdown_asked(); break;
    case QUIT: ossys_kernel_process_kill(procs, (int32_t)pid, SIGTERM, NULL); break;
    case KILL: ossys_kernel_process_kill(procs, (int32_t)pid, SIGKILL, NULL); break;
    case STOP_SERVICE: if (ossys_system_service_admin_stop(ADMIN, name, NULL) < 0) complain("stop"); break;
    case RESTART_SERVICE: if (ossys_system_service_admin_restart(ADMIN, name, NULL) < 0) complain("restart"); break;
    case START_SERVICE: if (ossys_system_service_admin_start(ADMIN, name, NULL) < 0) complain("start"); break;
    case DESCRIBE: describe(name); break;
    /* (Trusted, as *rmkill and *rmreinit are: this program's grant of the services administration interface lets it.) */
    case RMKILL: kill_asked(name); break;
    case RMREINIT: { ossys_kernel_module_info_t info; if (ossys_kernel_modules_reinit(modules, name, &info, NULL) != 0) box(text("Could not reload the module %s.", name), false); break; }
  }
  refresh();
}

/* ---- Events ------------------------------------------------------------------------------------ */

static void handle(const ossys_desktop_event_t *e) {
  switch (e->kind) {
    case OSSYS_DESKTOP_EVENT_KIND_ICON_CLICK:
      if (e->button == 2) icon_menu(); else open_list();
      break;
    case OSSYS_DESKTOP_EVENT_KIND_HOTKEY:
      if (!strcmp(e->text, "shutdown")) shutdown_asked();
      else if (!strcmp(e->text, "ask")) ask_bar();
      /* The user is leaving the page (a reload, Back, or the tab closed and then kept: "leaving <how> <mark>"), with
         Ask before leaving on: Suspend... is offered, and Leave where the page can still go on its way. */
      else if (!strncmp(e->text, "leaving ", 8)) {
        static const char *stay[] = { "Cancel", "Suspend..." }, *go[] = { "Cancel", "Suspend...", "Leave" };
        bool closing = !strncmp(e->text + 8, "close", 5);
        char how[sizeof asked_leaving];
        snprintf(how, sizeof how, "%s", e->text + 8);
        if (closing) ask("OSSys is still running: leaving the page ends every program. Suspend keeps the session, to be resumed at the next visit.", stay, 2);
        else ask("Leave OSSys? Every program is ended. Suspend keeps the session, to be resumed at the next visit.", go, 3);
        if (asked) memcpy(asked_leaving, how, sizeof how);
      }
      break;
    case OSSYS_DESKTOP_EVENT_KIND_BOX_CHOICE:
    case OSSYS_DESKTOP_EVENT_KIND_WINDOW_CLOSED:
      if (asked && e->target == asked_id) {
        ossys_drop(asked);
        asked = 0;
        if (e->kind == OSSYS_DESKTOP_EVENT_KIND_BOX_CHOICE && asked_shutdown && e->index == 1) power(false);
        if (e->kind == OSSYS_DESKTOP_EVENT_KIND_BOX_CHOICE && asked_restart && e->index == 1) power(true);
        if (e->kind == OSSYS_DESKTOP_EVENT_KIND_BOX_CHOICE && asked_logout && logout_sync && e->index == 1) logout_sync_now();
        else if (e->kind == OSSYS_DESKTOP_EVENT_KIND_BOX_CHOICE && asked_logout && e->index == (logout_sync ? 2 : 1)) log_out();
        if (asked_checking) checking = false;
        if (asked_leaving[0]) {
          char how[sizeof asked_leaving];
          memcpy(how, asked_leaving, sizeof how);
          asked_leaving[0] = 0;
          if (e->kind == OSSYS_DESKTOP_EVENT_KIND_BOX_CHOICE && e->index == 1) suspend_asked();
          /* (The page goes on its way when it hears its own word back.) */
          if (e->kind == OSSYS_DESKTOP_EVENT_KIND_BOX_CHOICE && e->index == 2) ossys_desktop_wimp_set_option(ossys_wimp(), "system.leave", how);
          break;
        }
        if (e->kind == OSSYS_DESKTOP_EVENT_KIND_BOX_CHOICE && asked_replace[0] && e->index == 1) {
          char name[101];
          snprintf(name, sizeof name, "%s", asked_replace);
          asked_replace[0] = 0;
          suspend_now(name);
        }
        asked_replace[0] = 0;
        if (e->kind == OSSYS_DESKTOP_EVENT_KIND_BOX_CHOICE && asked_kill[0] && e->index == 1) {
          char name[64];
          snprintf(name, sizeof name, "%s", asked_kill);
          asked_kill[0] = 0;
          if (ossys_kernel_modules_kill(modules, name, NULL) != 0) box(text("Could not kill the module %s.", name), false);
          refresh();
        }
        asked_kill[0] = 0;
      } else if (e->kind == OSSYS_DESKTOP_EVENT_KIND_WINDOW_CLOSED && suspend_form && e->target == suspend_id) suspend_closed();
      else if (e->kind == OSSYS_DESKTOP_EVENT_KIND_WINDOW_CLOSED && list && e->target == list_id) close_list();
      else if (e->kind == OSSYS_DESKTOP_EVENT_KIND_WINDOW_CLOSED && log_window && e->target == log_id) { ossys_drop(log_window); log_window = 0; }
      else if (e->kind == OSSYS_DESKTOP_EVENT_KIND_WINDOW_CLOSED)
        for (uint32_t i = 0; i < DETAILS; i++) if (details[i].window && details[i].id == e->target) { ossys_drop(details[i].window); details[i].window = 0; }
      break;
    case OSSYS_DESKTOP_EVENT_KIND_FORM_BUTTON:
      if (suspend_form && e->target == suspend_id) suspend_pressed(e->text);
      break;
    case OSSYS_DESKTOP_EVENT_KIND_WINDOW_MENU:
      if (list && e->target == list_id) row_menu(e->index);
      break;
    case OSSYS_DESKTOP_EVENT_KIND_MENU_CHOICE:
      act((uint32_t)e->index, e->text);
      break;
    case OSSYS_DESKTOP_EVENT_KIND_OPTION_CHANGED:
      if (e->text && !strcmp(e->text, "system.update")) update_checked();
      break;
    case OSSYS_DESKTOP_EVENT_KIND_FILE_OFFERED:
      /* (A copy run by hand asks for the list.) */
      open_list();
      break;
    default:
      break;
  }
}

int main(int argc, char **argv) {
  static const char *types[] = { LIST_TYPE }, *open_[] = { "--list" };
  ossys_handle_list_t icons;
  ossys_handle claim;
  bool taken = false;
  /* Children (New task) are not waited for. */
  signal(SIGCHLD, SIG_IGN);
  if (ossys_desktop_wimp_take_icons(ossys_wimp(), &icons) != 0 || icons.len == 0) {
    /* Run by hand: the list from the task manager that is running, or from the service started for it. */
    if (ossys_desktop_wimp_offer_file(ossys_wimp(), "/apps/Utilities/!Tasks", LIST_TYPE, &taken) == 0 && taken) return 0;
    if (ossys_system_service_admin_start_with(ADMIN, "Tasks", (ossys_string_list_t){ open_, 1 }, NULL) != 0) complain("start");
    return 0;
  }
  ossys_desktop_wimp_claim_files(ossys_wimp(), (ossys_string_list_t){ types, 1 }, &claim, NULL);
  /* (The icon is this program's for as long as it runs: its handle is never let go.) */
  if (ossys_lookup(OSSYS_KERNEL_PROCESS, &procs) || ossys_lookup(OSSYS_KERNEL_MODULES, &modules) || ossys_lookup(OSSYS_SYSTEM_SERVICES, &services)) { complain("lookup"); return 1; }
  /* The version of OSSys as a whole ("OSSys 1.0.0"), which is not the Kernel module's. */
  FILE *f = fopen("/sys/version", "r");
  if (f) {
    char word[32];
    while (fscanf(f, "%31s", word) == 1) snprintf(version, sizeof version, "%s", word);
    fclose(f);
  }
  /* (What Check for updates found comes as a change of "system.update"; the handle is kept for as long as this runs.) */
  static const char *watched[] = { "system.update" };
  ossys_handle watch = 0;
  ossys_desktop_wimp_watch_options(ossys_wimp(), (ossys_string_list_t){ watched, 1 }, &watch, NULL);
  if (argc > 1 && !strcmp(argv[1], "--list")) open_list();
  for (;;) {
    ossys_desktop_event_t e;
    double next = list && log_window ? (due < log_due ? due : log_due) : list ? due : log_due;
    double wait = next - now_ms();
    ossys_wimp_poll(list || log_window ? (wait > 0 ? (int32_t)wait : 0) : -1, &e);
    if (e.kind != OSSYS_DESKTOP_EVENT_KIND_NONE) handle(&e);
    if (list && now_ms() >= due) refresh();
    if (log_window && now_ms() >= log_due) refresh_log(false);
  }
}
