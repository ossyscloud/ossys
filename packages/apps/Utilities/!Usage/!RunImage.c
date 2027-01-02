/* !Usage: how busy the computer is, as a graph on the icon bar. (!CPU until 1.7.)

   It shows one of two things, and its window says which. While OSSys Helper, the app on the user's own computer, gives
   the figures (ossys:helper/usage, granted to this program alone; ADR 0204), the whole computer, in per cent: the
   processor, the graphics card and the main memory, each if it is ticked and in a colour of its own, one over the other,
   filled see-through with a solid line along the top. Otherwise OSSys's own use of the processors, in CPUs: the time every
   process and the kernel level used in each second, as the load averages count it (docs: kernel.wit, system-stats), on a
   scale from none to every processor the browser has. It goes from one to the other by itself. Each has a history of its
   own, so no line holds figures of both; a second without the helper's is a gap in its lines.

   The applet draws the last span of time (30 seconds unless the menu says otherwise). A click opens a window with two
   views, chosen by the tabs down its left (or the menu's View): Total, a larger graph of the same with a legend (of
   OSSys alone, the kernel level's share too); and Per task, always OSSys's own: a row for each task that was busy in the
   span, the busiest first, with a bar for its use in the last second, a mark at its average over the span, and both in
   figures. The view is the stored option cpumon.view (cpu | tasks). A browser does not say which processor runs what, so
   there is one total across all of them, not a line for each; nor anything of the graphics card, so without the helper
   there is no figure for it.

   Once a second it asks the kernel for its figures (process.stats) and the list of processes (process.list), and the Net
   module for the helper's latest sample (which it has at hand: no waiting), and draws the applet, and the window if it is
   open. The menu, on the applet or the window, has Info, the time span (10 s, 30 s, 1 min, 5 min: the stored option
   cpumon.span), Configure... and Quit; the wheel over the applet or the window steps through the same spans, away
   from the user to a longer one (icon.set-wheel and window.set-wheel, desktop 0.27.0). It is a service (Usage.json) the
   Filer starts while the icon bar's layout lists it. Configure's Usage section (UsageSection.json, given to the Filer by
   !Boot) sets the span, what is shown and the colours, and pairs with the helper; Configure... opens Configure on that
   section alone. Every "cpumon." option is watched; the names are those of !CPU, so that what was chosen stays.

   Started by the Services module for the bar (OSSYS_STARTED_AS=applet), it is the applet. Run any
   other way (a double-click on !Usage), it hands the request to one already running if there is one
   (the pseudo-type "usage-window", which every one claims: that one opens its window), and otherwise
   is both: the window, and the applet while it runs (on the right among running tasks, unless the
   layout lists /apps/Utilities/!Usage). Closing the window leaves the applet; Quit ends the program.

   What a call returns lasts until the next poll (ossys.h): names are copied into this program's
   own tables, and the theme's values with them. */
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>
#include <ossys/wimp.h>

#define HIST 300          /* samples kept: five minutes at one a second */
#define TRACK 128         /* tasks followed at once */
#define BUSY 0.02         /* a task is shown if it used this much of a processor in some second of the span */
#define SPAN_OPTION "cpumon.span"
#define BACKGROUND_OPTION "cpumon.background"
#define LOAD_OPTION "cpumon.load"
#define VIEW_OPTION "cpumon.view"
#define SIDE 84           /* the strip of tabs down the window's left */
/* This program's section of Configure, and Configure (Python with its program, as the Terminal starts it). */
#define SECTION "/apps/Utilities/!Usage/UsageSection.json"
#define PYTHON "/bin/python"
#define CONFIGURE "/apps/!Configure/!RunImage.py"
#define UNSEEN "rgba(0,0,0,0)"
/* What a double-click offers one that is running: its window, please. */
#define WINDOW_TYPE "usage-window"
#define WINDOW_REQUEST "/apps/Utilities/!Usage"
#define NAME 40

static const char *version = "0.4.0";
static int cpus = 1;
static int span = 30;     /* seconds */
static bool per_task;     /* the window's view: Per task, else Total */

/* ---- What has been measured -------------------------------------------------------------------- */

static double total[HIST], kernel[HIST];
static uint64_t ticks;    /* samples taken (the latest is at (ticks - 1) % HIST) */
struct task { uint32_t pid; char name[NAME]; uint64_t used, seen; bool live; double hist[HIST]; };
static struct task tasks[TRACK];
static int ntasks;
static bool primed;
static uint64_t was_uptime, was_all, was_kernel;
static double was_wall;
static ossys_handle procs;

/* The whole computer, as OSSys Helper tells it: each line's figures in a hundred, NONE for a second without one (in the
   places `total` has the same seconds in), and what the legend says of them now. */
enum { PROCESSOR, CARD, MEMORY, LINES };
#define NONE -1.0f
static struct {
  const char *name, *tick, *usual, *option, *colour;  /* in words; the option that shows it, and as shipped; its colour's, and as shipped */
  bool shown;
  char rgb[8];
  float now, hist[HIST];
} lines[LINES] = {
  { "Processor", "cpumon.processor", "on", LOAD_OPTION, "#00c000", true, "", NONE, { 0 } },
  { "Graphics card", "cpumon.card", "on", "cpumon.card-colour", "#e03030", true, "", NONE, { 0 } },
  { "Memory", "cpumon.memory", "off", "cpumon.memory-colour", "#3070ff", false, "", NONE, { 0 } },
};
static bool whole;        /* the helper gives figures now */
static ossys_helper_absence_t absence = OSSYS_HELPER_ABSENCE_NOT_PAIRED;  /* else why not */
static uint32_t threads;
static uint64_t memory, memory_used, card_memory, card_used;
static char card_name[200];

static double now_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return (double)t.tv_sec * 1000.0 + (double)t.tv_nsec / 1e6;
}

static double wall_ms(void) {
  struct timeval t;
  gettimeofday(&t, NULL);
  return (double)t.tv_sec * 1000.0 + (double)t.tv_usec / 1000.0;
}

static double clamp(double v) { return v < 0 ? 0 : v > cpus ? cpus : v; }

/* The value `ago` samples back (0: the latest). */
static double at(const double *h, int ago) { return h[(ticks - 1 - (uint64_t)ago) % HIST]; }
static int valid(void) { return ticks < HIST ? (int)ticks : HIST; }

static struct task *track(uint32_t pid, const char *name) {
  for (int i = 0; i < ntasks; i++) if (tasks[i].pid == pid) return &tasks[i];
  struct task *t = NULL;
  if (ntasks < TRACK) t = &tasks[ntasks++];
  else {
    /* Full: the one gone longest takes its place, or none if every one is running. */
    for (int i = 0; i < ntasks; i++) if (!tasks[i].live && (!t || tasks[i].seen < t->seen)) t = &tasks[i];
    if (!t) return NULL;
  }
  memset(t, 0, sizeof *t);
  t->pid = pid;
  snprintf(t->name, NAME, "%s", name);
  for (char *c = t->name; *c; c++) if (*c == '\n' || *c == '\r') *c = ' ';
  return t;
}

/* Asks for the helper's latest figures. With no pairing it is asked only now and then, as there is nothing to come. */
static void ask_helper(void) {
  static ossys_handle helper;
  static double again;
  ossys_helper_sample_t s;
  whole = false;
  if (now_ms() < again) return;
  if (!helper && ossys_lookup(OSSYS_HELPER_USAGE, &helper) != 0) {
    helper = 0;
    absence = OSSYS_HELPER_ABSENCE_NOT_PAIRED;
    again = now_ms() + 30000;
    return;
  }
  int r = ossys_helper_usage_latest(helper, lines[CARD].shown, &s, &absence);
  if (r < 0) {
    /* (The Net module ended, and is loaded again: looked up afresh next time.) */
    ossys_drop(helper);
    helper = 0;
    absence = OSSYS_HELPER_ABSENCE_WAITING;
  }
  if (r == 1 && absence == OSSYS_HELPER_ABSENCE_NOT_PAIRED) again = now_ms() + 5000;
  if (r != 0) return;
  whole = true;
  threads = s.threads;
  memory = s.memory;
  memory_used = s.used;
  lines[PROCESSOR].now = s.processor;
  lines[MEMORY].now = s.memory ? (float)((double)s.used * 100 / (double)s.memory) : NONE;
  lines[CARD].now = NONE;
  /* (The first card of several.) */
  if (s.cards.len) {
    lines[CARD].now = s.cards.items[0].busy;
    card_memory = s.cards.items[0].memory;
    card_used = s.cards.items[0].used;
    const char *name = s.cards.items[0].name;
    snprintf(card_name, sizeof card_name, "%s", !strncmp(name, "NVIDIA ", 7) ? name + 7 : name);
  }
}

/* One second's figures: the total and the kernel level's from the kernel's counters (which keep
   the time of processes that have ended), each task's from the time it has used. */
static void sample(void) {
  ossys_kernel_system_stats_t st;
  ossys_kernel_process_info_list_t everyone = { NULL, 0 };
  if (ossys_kernel_process_stats(procs, &st) != 0) return;
  if (ossys_kernel_process_list(procs, &everyone) != 0) everyone.len = 0;
  double wall = wall_ms(), passed = primed ? (double)(st.uptime - was_uptime) : 0;
  bool step = primed && passed > 0;
  int slot = (int)(ticks % HIST);
  if (step) {
    total[slot] = clamp((double)(st.user_time + st.kernel_time - was_all) / passed);
    kernel[slot] = clamp((double)(st.kernel_time - was_kernel) / passed);
    for (int i = 0; i < LINES; i++) lines[i].hist[slot] = whole ? lines[i].now : NONE;
  }
  for (int i = 0; i < ntasks; i++) tasks[i].live = false;
  for (uint32_t i = 0; i < everyone.len; i++) {
    const ossys_kernel_process_info_t *p = &everyone.items[i];
    uint64_t used = p->user_time + p->system_time;
    bool known = false;
    for (int k = 0; k < ntasks && !known; k++) known = tasks[k].pid == p->pid;
    struct task *t = track(p->pid, p->name);
    if (!t) continue;
    /* A task that started since the last sample used all its time within this second. */
    double delta = known ? (double)used - (double)t->used : primed && (double)p->started >= was_wall - 50 ? (double)used : 0;
    if (step) t->hist[slot] = clamp(delta / passed);
    t->used = used;
    t->seen = ticks;
    t->live = true;
    if (strcmp(t->name, p->name)) snprintf(t->name, NAME, "%s", p->name);  /* (exec'ed) */
  }
  for (int i = 0; i < ntasks; i++) {
    if (tasks[i].live) continue;
    if (step) tasks[i].hist[slot] = 0;
    /* Gone for longer than any span: forgotten. */
    if (ticks - tasks[i].seen >= HIST) tasks[i--] = tasks[--ntasks];
  }
  was_uptime = st.uptime;
  was_all = st.user_time + st.kernel_time;
  was_kernel = st.kernel_time;
  was_wall = wall;
  primed = true;
  if (step) ticks++;
}

/* ---- Drawing ------------------------------------------------------------------------------------ */

static struct { char *text; size_t len, room; } pic;
static void add(const char *format, ...) {
  va_list args;
  va_start(args, format);
  int n = vsnprintf(NULL, 0, format, args);
  va_end(args);
  if (pic.len + (size_t)n + 2 > pic.room) {
    pic.room = (pic.len + (size_t)n + 2) * 2;
    pic.text = realloc(pic.text, pic.room);
    if (!pic.text) exit(1);
  }
  va_start(args, format);
  vsnprintf(pic.text + pic.len, (size_t)n + 1, format, args);
  va_end(args);
  pic.len += (size_t)n;
  pic.text[pic.len++] = '\n';
  pic.text[pic.len] = 0;
}
static void begin(void) { pic.len = 0; if (pic.text) pic.text[0] = 0; }

/* The theme's font, copied (theme.font). */
static char font[96];
static void read_theme(void) {
  const char *v = NULL;
  ossys_desktop_wimp_get_option(ossys_wimp(), "theme.font", &v);
  snprintf(font, sizeof font, "%s", v && *v ? v : "sans-serif");
}

/* The colours chosen (Configure stores them as "#rrggbb"): the background of the bar's well and of
   the window's plot, and each line's; the processor's is OSSys's own load's too (the bar's fill, the window's total). Anything else stored reads
   as the default. On a dark background the window's other lines are drawn in lighter colours. */
static char background[8] = "#000000";
#define fill (lines[PROCESSOR].rgb)
static bool dark = true;
static void read_colour(const char *name, char *into, const char *otherwise) {
  const char *v = NULL;
  ossys_desktop_wimp_get_option(ossys_wimp(), name, &v);
  bool ok = v && strlen(v) == 7 && v[0] == '#';
  for (int i = 1; ok && i < 7; i++) ok = strchr("0123456789abcdefABCDEF", v[i]) != NULL;
  snprintf(into, 8, "%s", ok ? v : otherwise);
}
static void read_colours(void) {
  read_colour(BACKGROUND_OPTION, background, "#000000");
  bool any = false;
  for (int i = 0; i < LINES; i++) {
    const char *v = NULL;
    read_colour(lines[i].option, lines[i].rgb, lines[i].colour);
    ossys_desktop_wimp_get_option(ossys_wimp(), lines[i].tick, &v);
    any |= lines[i].shown = !strcmp(v && *v ? v : lines[i].usual, "on");
  }
  /* (With nothing ticked, the processor.) */
  if (!any) lines[PROCESSOR].shown = true;
  unsigned long rgb = strtoul(background + 1, NULL, 16);
  dark = 0.299 * (double)(rgb >> 16) + 0.587 * (double)((rgb >> 8) & 255) + 0.114 * (double)(rgb & 255) < 128;
}

static ossys_handle applet, win;
static uint32_t applet_id, win_id;
static int applet_w, applet_h, win_w = 640, win_h = 340;
static char applet_drawn[16384];

static const char *span_words(int s) {
  static char out[32];
  if (s % 60 == 0) snprintf(out, sizeof out, "%d min", s / 60); else snprintf(out, sizeof out, "%d s", s);
  return out;
}

/* One line of the whole computer's over the span, at most one point to `every` seconds: its area, see-through, or its top
   edge. The latest is at `right`. Seconds with no figure are a gap. */
static void plot(int line, double right, double bottom, int w, int ht, int n, int every, bool edge) {
  double xs[HIST], ys[HIST];
  int np = 0, k = 0;
  double sum = 0;
  unsigned long rgb = strtoul(lines[line].rgb + 1, NULL, 16);
  if (edge) add("colour %s", lines[line].rgb);
  else add("colour rgba(%lu,%lu,%lu,0.4)", rgb >> 16, (rgb >> 8) & 255, rgb & 255);
  for (int i = n - 1; i >= -1; i--) {
    float v = i >= 0 ? lines[line].hist[(ticks - 1 - (uint64_t)i) % HIST] : NONE;
    if (v >= 0) { sum += v; k++; }
    /* (The seconds are put together by their own number, so that a point stays what it was as it moves left.) */
    bool gap = v < 0;
    if (k && (gap || i == 0 || (ticks - (uint64_t)i) % (uint64_t)every == 0)) {
      xs[np] = right - (double)(gap ? i + 1 : i) * w / span;
      ys[np++] = bottom - sum / k / 100 * ht;
      sum = k = 0;
    }
    if (!gap || !np) continue;
    if (edge) for (int j = 0; j < np; j++) add("line %.1f %.1f %.1f %.1f", xs[j ? j - 1 : 0], ys[j ? j - 1 : 0], xs[j], ys[j]);
    else if (np > 1) {
      char poly[HIST * 16 + 64];
      size_t len = (size_t)sprintf(poly, "poly %.1f %.1f", xs[0], bottom);
      for (int j = 0; j < np; j++) len += (size_t)sprintf(poly + len, " %.1f %.1f", xs[j], ys[j]);
      sprintf(poly + len, " %.1f %.1f", xs[np - 1], bottom);
      add("%s", poly);
    }
    np = 0;
  }
}

/* The lines that are ticked, one over the other: the areas first, then every top edge, so that none is hidden. */
static void plots(double right, double bottom, int w, int ht, int n, int every) {
  for (int i = 0; i < LINES; i++) if (lines[i].shown) plot(i, right, bottom, w, ht, n, every, false);
  for (int i = 0; i < LINES; i++) if (lines[i].shown) plot(i, right, bottom, w, ht, n, every, true);
}

static void draw_applet(void) {
  if (!applet || applet_w <= 0 || applet_h <= 0) return;
  int gx = 3, gw = applet_w - 6, gh = applet_h - 12 > 40 ? 40 : applet_h - 12, gy = (applet_h - gh) / 2;
  if (gw < 4 || gh < 4) return;
  begin();
  /* A well, as a writable field's, with the total filled in it from the bottom. */
  add("field %d %d %d %d", gx, gy, gw, gh);
  add("colour %s", background);
  add("rect %d %d %d %d", gx + 2, gy + 2, gw - 4, gh - 4);
  int n = valid() < span ? valid() : span;
  if (whole) {
    add("clip %d %d %d %d", gx + 2, gy + 2, gw - 4, gh - 4);
    add("width 1");
    plots(gx + gw - 2, gy + gh - 2, gw - 4, gh - 4, n, (span + gw - 5) / (gw - 4));
    add("unclip");
  } else if (n > 0) {
    /* The total, filled from the bottom: the latest at the right. */
    /* (Inside the well's sunk edge.) */
    double right = gx + gw - 2, bottom = gy + gh - 2, dx = (double)(gw - 4) / span;
    int high = gh - 4;
    char *poly = malloc((size_t)n * 32 + 64);
    size_t len = (size_t)sprintf(poly, "poly %.1f %.1f", right, bottom);
    for (int i = 0; i < n; i++) len += (size_t)sprintf(poly + len, " %.1f %.1f", right - i * dx, bottom - at(total, i) / cpus * high);
    sprintf(poly + len, " %.1f %.1f", right - (n - 1) * dx, bottom);
    add("colour %s", fill);
    add("%s", poly);
    free(poly);
  }
  /* (In words nobody sees, for screen readers and tests: the load now.) */
  add("font 9 sans-serif");
  add("colour %s", UNSEEN);
  char said[128];
  if (whole) {
    int len = 0;
    for (int i = 0; i < LINES; i++) if (lines[i].shown && lines[i].now >= 0) len += snprintf(said + len, sizeof said - (size_t)len, "%s%s %.0f%%", len ? ", " : "", lines[i].name, lines[i].now);
    if (!len) snprintf(said, sizeof said, "No figure");
    add("text %d %d %s", gx, gy + 10, said);
  } else {
    snprintf(said, sizeof said, "OSSys: %.2f of %d CPU%s", n ? at(total, 0) : 0.0, cpus, cpus == 1 ? "" : "s");
    add("text %d %d Load %.2f of %d CPU%s", gx, gy + 10, n ? at(total, 0) : 0.0, cpus, cpus == 1 ? "" : "s");
  }
  if (!strcmp(applet_drawn, pic.text)) return;
  snprintf(applet_drawn, sizeof applet_drawn, "%s", pic.text);
  ossys_desktop_icon_draw(applet, pic.text);
  ossys_desktop_icon_set_status(applet, said);
}

/* The tasks' lines (and last the Kernel's): for a light background, and for a dark one. */
static const char *on_light[] = { "#d03030", "#209040", "#c07000", "#8040c0", "#008890", "#c03090", "#806020", "#5070a0", "#707070" };
static const char *on_dark[] = { "#ff6060", "#60e070", "#ffb040", "#c090ff", "#40d8e8", "#ff70d0", "#e0d060", "#90b0ff", "#b0b0b0" };
#define colours (dark ? on_dark : on_light)

/* A series as lines from the oldest sample in the span to the latest, at most one point to two pixels. */
static void series(const double *h, int x0, int y0, int w, int ht, int n) {
  int every = (n + w / 2 - 1) / (w / 2 > 0 ? w / 2 : 1);
  if (every < 1) every = 1;
  double px = 0, py = 0;
  bool first = true;
  for (int i = n - 1; i >= 0; i -= every) {
    double v = 0;
    int k = 0;
    for (int j = i; j > i - every && j >= 0; j--, k++) v += at(h, j);
    v /= k;
    double x = x0 + w - (double)i * w / span, y = y0 + ht - v / cpus * ht;
    if (!first) add("line %.1f %.1f %.1f %.1f", px, py, x, y);
    px = x, py = y, first = false;
  }
}

static double peak(const double *h, int n) { double m = 0; for (int i = 0; i < n; i++) if (at(h, i) > m) m = at(h, i); return m; }
static double mean(const double *h, int n) { double s = 0; for (int i = 0; i < n; i++) s += at(h, i); return n ? s / n : 0; }

static int by_mean_n;
static int by_mean(const void *a, const void *b) {
  double x = mean((*(struct task *const *)a)->hist, by_mean_n), y = mean((*(struct task *const *)b)->hist, by_mean_n);
  return (x < y) - (x > y);
}

/* The tabs down the window's left: Total and Per task, the one shown pressed in. */
static void draw_tabs(void) {
  add("colour #e4e4e4");
  add("rect 0 0 %d %d", SIDE, win_h);
  add("colour #b0b0b0");
  add("line %d 0 %d %d", SIDE - 1, SIDE - 1, win_h);
  add("font 12 %s", font);
  add("button 8 10 %d 28 %s Total", SIDE - 16, per_task ? "up" : "down");
  add("button 8 44 %d 28 %s Per task", SIDE - 16, per_task ? "down" : "up");
}

/* Which tasks were busy in the span (some second of it at BUSY or more), the busiest first. */
static int busy_tasks(struct task **busy, int n) {
  int nb = 0;
  for (int i = 0; i < ntasks; i++) if (n && peak(tasks[i].hist, n) >= BUSY) busy[nb++] = &tasks[i];
  by_mean_n = n;
  qsort(busy, (size_t)nb, sizeof *busy, by_mean);
  return nb;
}

/* What is said where OSSys Helper is paired with and gives nothing. */
static const char *helper_words(void) {
  switch (absence) {
    case OSSYS_HELPER_ABSENCE_NOT_ALLOWED: return "OSSys Helper does not let this site see the whole computer: allow Usage in it, under Sites.";
    case OSSYS_HELPER_ABSENCE_OFF: return "To see the whole computer, turn Usage on in OSSys Helper (or end its pause).";
    case OSSYS_HELPER_ABSENCE_AWAY: return "To see the whole computer, start OSSys Helper on it.";
    case OSSYS_HELPER_ABSENCE_WAITING: return "Asking OSSys Helper about the whole computer...";
    default: return NULL;
  }
}

/* A line of the legend: a swatch, a name and a figure. (The swatch is on the plot's background, so a light line on a dark one shows as it does there.) */
static void legend_row(int x, int y, const char *colour, const char *name, const char *figure) {
  add("font 11 %s", font);
  add("colour %s", background);
  add("rect %d %d 18 8", x - 2, y - 7);
  add("colour %s", colour);
  add("rect %d %d 14 4", x, y - 5);
  add("colour #000");
  add("align left");
  add("text %d %d %s", x + 20, y, name);
  add("align right");
  add("text %d %d %s", win_w - 10, y, figure);
}

/* Small words under one, in lines of at most 24 letters: where the next goes. */
static int legend_note(int x, int y, const char *words) {
  add("font 10 %s", font);
  add("colour #606060");
  add("align left");
  while (*words) {
    size_t n = strlen(words);
    if (n > 24) for (n = 24; n > 1 && words[n] != ' '; n--) {}
    if (n <= 1) n = 24;
    add("text %d %d %.*s", x + 20, y - 4, (int)n, words);
    words += n;
    while (*words == ' ') words++;
    y += 13;
  }
  return y + 5;
}

static const char *gigabytes(uint64_t used, uint64_t all) {
  static char out[48];
  snprintf(out, sizeof out, "%.1f of %.1f GB", (double)used / 1073741824.0, (double)all / 1073741824.0);
  return out;
}

/* The view Total over the span, with a legend: the whole computer's lines in per cent, or OSSys's own total and the kernel level's share in CPUs. */
static void draw_graph(int n) {
  int legend = win_w - SIDE >= 420 ? 150 : 0;
  const char *why = whole ? NULL : helper_words();
  int x0 = SIDE + 46, y0 = why ? 63 : 50, w = win_w - x0 - 14 - legend, ht = win_h - y0 - 44;
  if (w < 40 || ht < 30) return;
  add("align left");
  add("font 11 %s", font);
  add("colour #000");
  if (whole) {
    add("text %d 14 This whole computer, not OSSys alone: how much of each is in use, in per cent.", SIDE + 8);
    add("text %d 27 The figures are OSSys Helper's.", SIDE + 8);
  } else {
    add("text %d 14 OSSys alone: processor time used each second, in CPUs, of %d. The total is", SIDE + 8, cpus);
    add("text %d 27 across all %d together: a browser does not say which CPU runs what.", SIDE + 8, cpus);
    if (why) add("text %d 40 %s", SIDE + 8, why);
  }
  add("colour %s", background);
  add("rect %d %d %d %d", x0, y0, w, ht);
  const char *grid = dark ? "#404040" : "#dcdcdc";
  /* The scale: a line at each whole CPU (or quarter, with one), or each quarter of a hundred, labelled. */
  double most = whole ? 100 : cpus, step = whole ? 25 : cpus <= 1 ? 0.25 : cpus <= 8 ? 1 : (double)((cpus + 7) / 8);
  add("width 1");
  add("align right");
  for (double v = 0; v <= most + 1e-9; v += step) {
    int y = y0 + ht - (int)(v / most * ht + 0.5);
    add("colour %s", grid);
    add("line %d %d %d %d", x0, y, x0 + w, y);
    add("colour #000");
    add("text %d %d %g", x0 - 5, y + 4, v);
  }
  add("text %d %d %s", x0 - 5, y0 - 8, whole ? "%" : "CPUs");
  /* The time scale: the latest at the right, ticks at round seconds or minutes before it. */
  int tick = span <= 10 ? 2 : span <= 30 ? 5 : span <= 60 ? 10 : 60;
  add("align centre");
  for (int s = 0; s <= span; s += tick) {
    int x = x0 + w - (int)((double)s / span * w + 0.5);
    add("colour %s", grid);
    add("line %d %d %d %d", x, y0, x, y0 + ht);
    add("colour #000");
    if (s == 0) add("text %d %d now", x, y0 + ht + 14);
    else if (s % 60 == 0) add("text %d %d -%d min", x, y0 + ht + 14, s / 60);
    else add("text %d %d -%d s", x, y0 + ht + 14, s);
  }
  add("text %d %d Time: the last %s", x0 + w / 2, y0 + ht + 32, span_words(span));
  add("clip %d %d %d %d", x0, y0, w + 1, ht + 1);
  if (whole) {
    add("width 2");
    plots(x0 + w, y0 + ht, w, ht, n, (span + w / 2 - 1) / (w / 2));
  } else if (n > 0) {
    add("width 1.5");
    add("colour %s", colours[8]);
    series(kernel, x0, y0, w, ht, n);
    add("width 2.5");
    add("colour %s", fill);
    series(total, x0, y0, w, ht, n);
  }
  add("unclip");
  add("colour #888");
  add("box %d %d %d %d", x0, y0, w, ht);
  if (legend) {
    int lx = x0 + w + 14, ly = y0 + 10;
    add("font 11 %s", font);
    add("align left");
    add("colour #000");
    add("text %d %d Now", lx, ly);
    ly += 18;
    char figure[32];
    if (whole) {
      for (int i = 0; i < LINES; i++) {
        if (!lines[i].shown) continue;
        snprintf(figure, sizeof figure, lines[i].now < 0 ? "-" : "%.0f%%", lines[i].now);
        legend_row(lx, ly, lines[i].rgb, lines[i].name, figure);
        ly += 18;
        if (i == PROCESSOR) {
          snprintf(figure, sizeof figure, "%u threads", (unsigned)threads);
          ly = legend_note(lx, ly, figure);
        } else if (i == MEMORY) ly = legend_note(lx, ly, gigabytes(memory_used, memory));
        else if (lines[i].now < 0) ly = legend_note(lx, ly, "No figure: for NVIDIA cards only, on Windows");
        else {
          ly = legend_note(lx, ly, card_name) - 5;
          ly = legend_note(lx, ly, gigabytes(card_used, card_memory));
        }
      }
      return;
    }
    snprintf(figure, sizeof figure, "%.2f", n ? at(total, 0) : 0);
    legend_row(lx, ly, fill, "Total", figure);
    snprintf(figure, sizeof figure, "%.2f", n ? at(kernel, 0) : 0);
    legend_row(lx, ly + 18, colours[8], "Kernel", figure);
  }
}

/* The Per task view: a row for each busy task (and the kernel level), the busiest over the span first:
   its name, a bar of its use in the last second on a scale of one CPU (what one task's thread can use;
   more, for a task with threads, runs off the end), a mark at its average over the span, and both in
   figures. */
static void draw_rows(int n) {
  int x0 = SIDE + 12, top = 44, rh = 22, name_w = 150, fig_w = 110;
  int bx = x0 + name_w, bw = win_w - bx - fig_w - 14;
  if (bw < 40) return;
  add("align left");
  add("font 11 %s", font);
  add("colour #000");
  add("text %d 14 OSSys's own tasks, each one's use of the processors: the bar the last second,", x0);
  add("text %d 27 the mark its average over the last %s; in CPUs. Busiest first.", x0, span_words(span));
  add("font 11 %s", font);
  add("colour #606060");
  add("text %d %d Task", x0, top - 4);
  add("text %d %d 0", bx, top - 4);
  add("align right");
  add("text %d %d 1 CPU", bx + bw, top - 4);
  add("text %d %d Now", win_w - 14 - fig_w / 2 + 8, top - 4);
  add("text %d %d Average", win_w - 14, top - 4);
  struct task *busy[TRACK];
  int nb = busy_tasks(busy, n);
  struct row { const char *name; double now, avg; } rows[TRACK + 1];
  int nr = 0;
  for (int i = 0; i < nb; i++) rows[nr++] = (struct row){ busy[i]->name, at(busy[i]->hist, 0), mean(busy[i]->hist, n) };
  /* The kernel level, in its place by its average. */
  struct row k = { "(Kernel)", n ? at(kernel, 0) : 0, mean(kernel, n) };
  int at_k = 0;
  while (at_k < nr && rows[at_k].avg >= k.avg) at_k++;
  memmove(rows + at_k + 1, rows + at_k, (size_t)(nr - at_k) * sizeof *rows);
  rows[at_k] = k;
  nr++;
  int y = top + 4;
  for (int i = 0; i < nr && y + rh <= win_h - 6; i++, y += rh) {
    if (i % 2 == 0) { add("colour #ebebeb"); add("rect %d %d %d %d", SIDE + 4, y, win_w - SIDE - 8, rh); }
    add("colour #000");
    add("align left");
    add("text %d %d %.22s", x0, y + 15, rows[i].name);
    add("colour %s", background);
    add("rect %d %d %d %d", bx, y + 4, bw, rh - 8);
    double now = rows[i].now > 1 ? 1 : rows[i].now, avg = rows[i].avg > 1 ? 1 : rows[i].avg;
    add("colour %s", fill);
    add("rect %d %d %d %d", bx, y + 4, (int)(now * bw + 0.5), rh - 8);
    add("colour %s", dark ? "#ffffff" : "#000000");
    add("width 2");
    int mx = bx + (int)(avg * bw + 0.5);
    add("line %d %d %d %d", mx, y + 2, mx, y + rh - 2);
    add("colour #888");
    add("width 1");
    add("box %d %d %d %d", bx, y + 4, bw, rh - 8);
    add("colour #000");
    add("align right");
    add("text %d %d %.2f", win_w - 14 - fig_w / 2 + 8, y + 15, rows[i].now);
    add("text %d %d %.2f", win_w - 14, y + 15, rows[i].avg);
  }
  if (nb == 0) {
    add("colour #606060");
    add("align left");
    add("text %d %d No task has been busy in the last %s.", x0, y + rh + 15, span_words(span));
  }
}

static void draw_window(void) {
  if (!win) return;
  int n = valid() < span ? valid() : span;
  begin();
  add("clip 0 0 %d %d", win_w, win_h);
  add("clear #f4f4f4");
  draw_tabs();
  if (per_task) draw_rows(n); else draw_graph(n);
  add("unclip");
  ossys_desktop_window_draw(win, pic.text);
}

static void set_title(void) {
  char title[64];
  snprintf(title, sizeof title, "Usage%s: the last %s", per_task ? " by task" : "", span_words(span));
  if (win) ossys_desktop_window_set_title(win, title);
}

static void open_window(void) {
  if (win) { ossys_desktop_window_raise(win); return; }
  if (ossys_desktop_wimp_create_canvas(ossys_wimp(), "Usage", (uint32_t)win_w, (uint32_t)win_h, &win, NULL) != 0 || ossys_desktop_window_id(win, &win_id) != 0) {
    fprintf(stderr, "Usage: the window: %s\n", ossys_error());
    win = 0;
    return;
  }
  bool on = false;
  ossys_desktop_window_set_wheel(win, true, &on);
  set_title();
  draw_window();
}

/* ---- The menu ----------------------------------------------------------------------------------- */

static const int spans[] = { 10, 30, 60, 300 };
#define VIEW_ENTRY 6
#define CONFIGURE_ENTRY 9
#define QUIT_ENTRY 10

/* Configure..., on this program's section alone (Configure is started if it is not running). */
static void configure(void) {
  bool taken = false;
  const char *argv[] = { PYTHON, CONFIGURE, SECTION, NULL };
  if (ossys_desktop_wimp_offer_file(ossys_wimp(), SECTION, "configure", &taken) == 0 && taken) return;
  if (ossys_start(argv, "/home", true, NULL) != 0) fprintf(stderr, "Usage: could not start Configure: %s\n", ossys_error());
}

/* A Configure this program started that has ended is collected. */
static void reap(void) {
  ossys_kernel_wait_status_t ended;
  while (ossys_kernel_process_wait_for(procs, -1, OSSYS_KERNEL_WAIT_OPTIONS_NOHANG | OSSYS_KERNEL_WAIT_OPTIONS_EXITED, &ended, NULL) == 0 && ended.pid) {}
}

static void read_span(void) {
  const char *v = NULL;
  ossys_desktop_wimp_get_option(ossys_wimp(), SPAN_OPTION, &v);
  int s = v ? atoi(v) : 0;
  span = 30;
  for (size_t i = 0; i < sizeof spans / sizeof *spans; i++) if (spans[i] == s) span = s;
  v = NULL;
  ossys_desktop_wimp_get_option(ossys_wimp(), VIEW_OPTION, &v);
  per_task = v && !strcmp(v, "tasks");
}

static void set_view(bool tasks) {
  if (tasks == per_task) return;
  /* (The option's watch brings the change back here, as it does when it is set elsewhere.) */
  ossys_desktop_wimp_set_option(ossys_wimp(), VIEW_OPTION, tasks ? "tasks" : "cpu");
}

static void show_menu(void) {
  const char *about[] = { "About this program", "Name: Usage\t!usage", "Purpose: How busy the computer is, as a graph", "Licence: BSD-3-Clause", version };
  char v[32];
  snprintf(v, sizeof v, "Version: %s", version);
  about[4] = v;
  static const char *words[] = { "10 seconds", "30 seconds", "1 minute", "5 minutes" };
  ossys_desktop_menu_entry_t e[11];
  e[0] = ossys_menu_entry("Info");
  e[0].info = (ossys_string_list_t){ about, 5 };
  e[1] = ossys_menu_entry("Time span");
  for (int i = 0; i < 4; i++) {
    e[2 + i] = ossys_menu_entry(words[i]);
    e[2 + i].parent = 1;
    e[2 + i].ticked = spans[i] == span;
  }
  e[VIEW_ENTRY] = ossys_menu_entry("View");
  e[VIEW_ENTRY + 1] = ossys_menu_entry("Total");
  e[VIEW_ENTRY + 1].parent = VIEW_ENTRY;
  e[VIEW_ENTRY + 1].ticked = !per_task;
  e[VIEW_ENTRY + 2] = ossys_menu_entry("Per task");
  e[VIEW_ENTRY + 2].parent = VIEW_ENTRY;
  e[VIEW_ENTRY + 2].ticked = per_task;
  e[CONFIGURE_ENTRY] = ossys_menu_entry("Configure...");
  e[QUIT_ENTRY] = ossys_menu_entry("Quit");
  ossys_desktop_wimp_show_menu(ossys_wimp(), "Usage", (ossys_desktop_menu_entry_list_t){ e, 11 }, NULL);
}

static void redraw(void) {
  applet_drawn[0] = 0;
  draw_applet();
  draw_window();
}

static void chosen(int index) {
  if (index >= 2 && index < 6) {
    char s[16];
    snprintf(s, sizeof s, "%d", spans[index - 2]);
    /* (The option's watch brings the change back here, as it does when it is set elsewhere.) */
    ossys_desktop_wimp_set_option(ossys_wimp(), SPAN_OPTION, s);
  } else if (index == VIEW_ENTRY + 1 || index == VIEW_ENTRY + 2) {
    set_view(index == VIEW_ENTRY + 2);
    if (!win) open_window();
  } else if (index == CONFIGURE_ENTRY) configure();
  else if (index == QUIT_ENTRY) exit(0);
}

/* ---- Events ------------------------------------------------------------------------------------- */

static void handle(const ossys_desktop_event_t *e) {
  switch (e->kind) {
    case OSSYS_DESKTOP_EVENT_KIND_WINDOW_RESIZED:
      if (e->target == applet_id) { applet_w = e->x; applet_h = e->y; applet_drawn[0] = 0; draw_applet(); }
      else if (win && e->target == win_id) { win_w = e->x; win_h = e->y; draw_window(); }
      break;
    case OSSYS_DESKTOP_EVENT_KIND_POINTER_DOWN:
      if (e->button == 2) show_menu();
      else if (e->target == applet_id) open_window();
      /* A tab down the window's left. */
      else if (win && e->target == win_id && e->x >= 8 && e->x < SIDE - 8) {
        if (e->y >= 10 && e->y < 38) set_view(false);
        else if (e->y >= 44 && e->y < 72) set_view(true);
      }
      break;
    case OSSYS_DESKTOP_EVENT_KIND_APPLET_WHEEL:
      /* The wheel over the applet or the window: the next span, longer away from the user, shorter towards. */
      if ((e->target == applet_id || (win && e->target == win_id)) && e->index) {
        int i = 0, last = (int)(sizeof spans / sizeof *spans) - 1;
        while (i < last && spans[i] != span) i++;
        i += e->index;
        if (i < 0) i = 0;
        if (i > last) i = last;
        if (spans[i] != span) {
          char s[16];
          snprintf(s, sizeof s, "%d", spans[i]);
          ossys_desktop_wimp_set_option(ossys_wimp(), SPAN_OPTION, s);
        }
      }
      break;
    case OSSYS_DESKTOP_EVENT_KIND_WINDOW_CLOSED:
      if (win && e->target == win_id) { ossys_drop(win); win = 0; win_id = 0; }
      break;
    case OSSYS_DESKTOP_EVENT_KIND_FILE_OFFERED:
      /* (A double-click on !Usage while this one runs.) */
      if (!strcmp(e->text, WINDOW_REQUEST)) open_window();
      break;
    case OSSYS_DESKTOP_EVENT_KIND_MENU_CHOICE:
      chosen(e->index);
      break;
    case OSSYS_DESKTOP_EVENT_KIND_OPTION_CHANGED:
      if (!strncmp(e->text, "theme.", 6)) read_theme();
      else { read_span(); read_colours(); set_title(); }
      redraw();
      break;
    default:
      break;
  }
}

int main(void) {
  static const char *watched[] = { "theme.", "cpumon." };
  ossys_handle watch;
  long n = sysconf(_SC_NPROCESSORS_ONLN);
  cpus = n > 0 ? (int)n : 1;
  if (ossys_lookup(OSSYS_KERNEL_PROCESS, &procs) != 0) { fprintf(stderr, "Usage: %s\n", ossys_error()); return 1; }
  if (ossys_desktop_wimp_watch_options(ossys_wimp(), (ossys_string_list_t){ watched, 2 }, &watch, NULL) != 0) watch = 0;
  read_theme();
  read_span();
  read_colours();
  static const char *types[] = { WINDOW_TYPE };
  ossys_handle claim;
  const char *why = getenv("OSSYS_STARTED_AS");
  bool for_bar = why && !strcmp(why, "applet"), taken = false;
  if (!for_bar && ossys_desktop_wimp_offer_file(ossys_wimp(), WINDOW_REQUEST, WINDOW_TYPE, &taken) == 0 && taken) return 0;
  if (ossys_desktop_wimp_claim_files(ossys_wimp(), (ossys_string_list_t){ types, 1 }, &claim, NULL) != 0) claim = 0;
  if (ossys_desktop_wimp_create_applet(ossys_wimp(), "the usage graph", 52, OSSYS_DESKTOP_BAR_SIDE_RIGHT, &applet, NULL) != 0 || ossys_desktop_icon_id(applet, &applet_id) != 0) {
    fprintf(stderr, "Usage: the applet: %s\n", ossys_error());
    return 1;
  }
  ossys_desktop_icon_set_wheel(applet, true);
  if (!for_bar) open_window();
  ask_helper();
  sample();
  double due = now_ms() + 1000;
  for (;;) {
    ossys_desktop_event_t e;
    double wait = due - now_ms();
    ossys_wimp_poll(wait > 0 ? (int32_t)wait : 0, &e);
    if (e.kind != OSSYS_DESKTOP_EVENT_KIND_NONE) handle(&e);
    if (now_ms() >= due) {
      ask_helper();
      sample();
      reap();
      draw_applet();
      draw_window();
      due += 1000;
      if (due < now_ms()) due = now_ms() + 1000;
    }
  }
}
