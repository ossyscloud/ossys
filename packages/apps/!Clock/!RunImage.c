/* !Clock: a clock, in a window or on the icon bar.

   It has two roles, told apart by why it was started (OSSYS_STARTED_AS). Double-clicked (its !Run,
   nothing set), it is a clock in a window: an analogue face with hour, minute and second hands, the
   time in its title, and it ends when the window is closed. Started as the applet (by the service
   Clock, Clock.json, which the Filer starts while the icon bar's layout lists /apps/!Clock;
   the Services module sets OSSYS_STARTED_AS=applet), it draws the time in an area of
   its own on the bar, and a click there opens the same window in the same process. A double-click
   while a Clock runs hands the request to it (the pseudo-type "clock-window", which every Clock
   claims, as !Usage does with "usage-window"): that one opens its window, and no second clock starts.

   On the bar the clock is digital (the time as text in the bar's font and colours) or analogue (a
   small face drawn in the bar's colours), with or without seconds, in 24 or 12 hours: the stored
   options clock.style (digital | analogue), clock.seconds (on | off) and clock.hours (24 | 12),
   digital, off and 24 unless chosen otherwise. They are set from the applet's menu and from
   Configure's Clock section (ClockSection.json, given to the Filer by !Boot), and watched, so a
   change shows at once; so are the theme's values. The time is the desktop's zone: TZ as the
   program was started with it, and read again from the system variables when time.zone changes.

   Its applet, its menu (Info, Style, Seconds, 12-hour clock, Configure..., Quit) and Info are Toolbox
   objects in the file Res beside it: an Iconbar (made only in the applet's role), Menus
   whose entries are reported by name ("seconds", "analogue"...), and a ProgInfo. The menu button on the
   applet, or on the window while the applet runs, shows the menu by itself.

   It wakes only when the picture may change: at each whole second while seconds are shown or the
   window is open, otherwise at each whole minute. It sends a picture only when it differs from the
   last one sent. */
#include <math.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>
#include <time.h>
#include <ossys/toolbox.h>

#define STYLE_OPTION "clock.style"
#define SECONDS_OPTION "clock.seconds"
#define HOURS_OPTION "clock.hours"
#define ZONE_OPTION "time.zone"
#define SECTION "/apps/!Clock/ClockSection.json"
#define PYTHON "/bin/python"
#define CONFIGURE "/apps/!Configure/!RunImage.py"
#define UNSEEN "rgba(0,0,0,0)"
#define WIN 200
/* What a double-click offers a Clock that is running: its window, please. */
#define WINDOW_TYPE "clock-window"
#define WINDOW_REQUEST "/apps/!Clock"

static bool analogue, seconds, twelve;
static ossys_toolbox *tb;

/* ---- Pictures ----------------------------------------------------------------------------------- */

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

/* ---- Options and the theme (copied: what a call returns lasts until the next poll) -------------- */

static char font[96], ink[32], face[32], hand2[32];
static int font_size = 13;

static void option(const char *name, char *into, size_t room, const char *otherwise) {
  const char *v = NULL;
  ossys_desktop_wimp_get_option(ossys_wimp(), name, &v);
  snprintf(into, room, "%s", v && *v ? v : otherwise);
}

static void read_theme(void) {
  char size[16];
  option("theme.font", font, sizeof font, "sans-serif");
  option("theme.bar-text", ink, sizeof ink, "#000000");
  option("theme.button-bg", face, sizeof face, "#ffffff");
  option("theme.focus", hand2, sizeof hand2, "#c00000");
  option("theme.font-size", size, sizeof size, "13");
  font_size = atoi(size) > 6 ? atoi(size) : 13;
}

static void read_options(void) {
  char v[16];
  option(STYLE_OPTION, v, sizeof v, "digital");
  analogue = !strcmp(v, "analogue");
  option(SECONDS_OPTION, v, sizeof v, "off");
  seconds = !strcmp(v, "on");
  option(HOURS_OPTION, v, sizeof v, "24");
  twelve = !strcmp(v, "12");
  /* The menu's ticks follow the options. */
  ossys_toolbox_entry(tb, "style", "digital", "ticked", analogue ? "off" : "on");
  ossys_toolbox_entry(tb, "style", "analogue", "ticked", analogue ? "on" : "off");
  ossys_toolbox_entry(tb, "menu", "seconds", "ticked", seconds ? "on" : "off");
  ossys_toolbox_entry(tb, "menu", "twelve", "ticked", twelve ? "on" : "off");
}

/* The zone the desktop has now: the rule the Wimp put in TZ when time.zone changed. */
static void read_zone(void) {
  ossys_handle env;
  ossys_string_option_t tz = { false, NULL };
  if (ossys_lookup(OSSYS_SYSTEM_ENV, &env) != 0) return;
  if (ossys_system_env_get(env, "TZ", &tz) == 0 && tz.some && tz.value) setenv("TZ", tz.value, 1);
  ossys_drop(env);
  tzset();
}

/* ---- The time ----------------------------------------------------------------------------------- */

static struct tm now(void) {
  time_t t = time(NULL);
  struct tm tm;
  localtime_r(&t, &tm);
  return tm;
}

/* The time as the options have it: "14:05", "14:05:09", "2:05 pm", "2:05:09 pm". */
static void words(const struct tm *t, bool secs, bool twelve_hour, char *out, size_t room) {
  int h = t->tm_hour;
  char s[8] = "";
  if (secs) snprintf(s, sizeof s, ":%02d", t->tm_sec);
  if (twelve_hour) snprintf(out, room, "%d:%02d%s %s", h % 12 ? h % 12 : 12, t->tm_min, s, h < 12 ? "am" : "pm");
  else snprintf(out, room, "%02d:%02d%s", h, t->tm_min, s);
}

/* An analogue face: centre, radius, hands of the given colours, a second hand if wanted. */
static void dial(double c, double cy, double r, const char *fill, const char *edge, const char *second, double thick, const struct tm *t, bool secs) {
  add("colour %s", fill);
  add("circle %.1f %.1f %.1f", c, cy, r);
  add("colour %s", edge);
  add("width %.1f", thick);
  add("ring %.1f %.1f %.1f", c, cy, r);
  add("width %.1f", thick * 2 / 3 > 1 ? thick * 2 / 3 : 1);
  for (int i = 0; i < 12; i++) {
    double a = i * M_PI / 6, in = r * (i % 3 ? 0.84 : 0.74), out = r * 0.95;
    add("line %.1f %.1f %.1f %.1f", c + in * sin(a), cy - in * cos(a), c + out * sin(a), cy - out * cos(a));
  }
  double hour = ((t->tm_hour % 12) + t->tm_min / 60.0) / 12, minute = (t->tm_min + (secs ? t->tm_sec / 60.0 : 0)) / 60;
  struct { double turn, length, width; const char *colour; } hands[3] = {
    { hour, r * 0.5, thick * 1.7, edge }, { minute, r * 0.78, thick * 1.1, edge }, { t->tm_sec / 60.0, r * 0.86, thick * 0.5, second },
  };
  for (int i = 0; i < (secs ? 3 : 2); i++) {
    double a = hands[i].turn * 2 * M_PI;
    add("colour %s", hands[i].colour);
    add("width %.1f", hands[i].width < 1 ? 1 : hands[i].width);
    add("line %.1f %.1f %.1f %.1f", c, cy, c + hands[i].length * sin(a), cy - hands[i].length * cos(a));
  }
  add("colour %s", edge);
  add("circle %.1f %.1f %.1f", c, cy, thick * 1.2);
}

/* ---- The applet --------------------------------------------------------------------------------- */

static ossys_handle applet, win;
static uint32_t applet_id, win_id;
static int applet_w, applet_h, width_set;
static bool refit = true;   /* the width is measured again (options, theme or bar changed) */
static char applet_drawn[4096], win_drawn[4096];

/* The width what is shown needs: a face as high as the bar allows, or the widest time of the
   form chosen (measured with eights for digits, so the area does not change as the time does). */
static int wanted_width(void) {
  if (analogue) {
    int d = applet_h > 0 ? applet_h - 10 : 34;
    if (d > 44) d = 44;
    if (d < 16) d = 16;
    return d + 8;
  }
  uint32_t w = 0;
  const char *sample = twelve ? (seconds ? "88:88:88 pm" : "88:88 pm") : (seconds ? "88:88:88" : "88:88");
  if (ossys_desktop_wimp_measure_text(ossys_wimp(), sample, (uint32_t)(font_size + 2), font, &w) != 0 || !w) w = (uint32_t)((int)strlen(sample) * (font_size + 2) * 6 / 10);
  return (int)w + 12;
}

static void fit(void) {
  if (!refit) return;
  refit = false;
  int w = wanted_width();
  if (w == width_set) return;
  width_set = w;
  ossys_desktop_icon_set_width(applet, (uint32_t)w);
}

static void draw_applet(const struct tm *t) {
  if (!applet || applet_w <= 0 || applet_h <= 0) return;
  char text[32], day[64];
  static int told = -1;
  words(t, seconds, twelve, text, sizeof text);
  /* (The bar has the time; the line above it has the date.) */
  if (told != t->tm_yday && strftime(day, sizeof day, "%A %e %B %Y", t)) { told = t->tm_yday; ossys_desktop_icon_set_status(applet, day); }
  begin();
  if (analogue) {
    double r = (width_set - 8) / 2.0;
    dial(applet_w / 2.0, applet_h / 2.0, r, face, ink, hand2, r > 15 ? 1.5 : 1.2, t, seconds);
    /* (In words nobody sees, for screen readers and tests: the time.) */
    add("font 9 sans-serif");
    add("colour %s", UNSEEN);
    add("align left");
    add("text 0 10 %s", text);
  } else {
    add("font %d %s", font_size + 2, font);
    add("colour %s", ink);
    add("align centre");
    add("text %d %d %s", applet_w / 2, applet_h / 2 + (font_size + 2) * 35 / 100, text);
  }
  if (!strcmp(applet_drawn, pic.text)) return;
  snprintf(applet_drawn, sizeof applet_drawn, "%s", pic.text);
  ossys_desktop_icon_draw(applet, pic.text);
}

/* ---- The window --------------------------------------------------------------------------------- */

static void draw_window(const struct tm *t) {
  if (!win) return;
  begin();
  add("clear #ffffee");
  dial(WIN / 2.0, WIN / 2.0, WIN / 2.0 - 8, "#ffffee", "black", "#c00000", 3, t, true);
  if (!strcmp(win_drawn, pic.text)) return;
  snprintf(win_drawn, sizeof win_drawn, "%s", pic.text);
  ossys_desktop_window_draw(win, pic.text);
  char title[48], text[32];
  words(t, true, false, text, sizeof text);
  snprintf(title, sizeof title, "Clock %s", text);
  ossys_desktop_window_set_title(win, title);
}

static void open_window(void) {
  if (win) { ossys_desktop_window_raise(win); return; }
  if (ossys_desktop_wimp_create_canvas(ossys_wimp(), "Clock", WIN, WIN, &win, NULL) != 0 || ossys_desktop_window_id(win, &win_id) != 0) {
    fprintf(stderr, "Clock: the window: %s\n", ossys_error());
    win = 0;
    return;
  }
  ossys_desktop_window_set_fixed(win, true);
  /* (While the applet runs, the menu button on the window gives its menu too.) */
  if (applet) ossys_toolbox_attach_menu(tb, win_id, "menu");
  win_drawn[0] = 0;
  struct tm t = now();
  draw_window(&t);
}

/* ---- The menu (the Res file's: its entries come back by name) ------------------------------------ */

/* Configure..., on this program's section alone (Configure is started if it is not running). */
static void configure(void) {
  bool taken = false;
  const char *argv[] = { PYTHON, CONFIGURE, SECTION, NULL };
  if (ossys_desktop_wimp_offer_file(ossys_wimp(), SECTION, "configure", &taken) == 0 && taken) return;
  if (ossys_start(argv, "/home", true, NULL) != 0) fprintf(stderr, "Clock: could not start Configure: %s\n", ossys_error());
}

/* What the applet or the menu said, by name. (Each option's watch brings a change back here, as it does
   when it is set elsewhere.) */
static void chosen(const char *name) {
  ossys_handle w = ossys_wimp();
  if (!strcmp(name, "digital") || !strcmp(name, "analogue")) ossys_desktop_wimp_set_option(w, STYLE_OPTION, name);
  else if (!strcmp(name, "seconds")) ossys_desktop_wimp_set_option(w, SECONDS_OPTION, seconds ? "off" : "on");
  else if (!strcmp(name, "twelve")) ossys_desktop_wimp_set_option(w, HOURS_OPTION, twelve ? "24" : "12");
  else if (!strcmp(name, "configure")) configure();
  else if (!strcmp(name, "open")) open_window();
  else if (!strcmp(name, "quit")) exit(0);
}

/* A Configure this program started that has ended is collected. */
static void reap(void) {
  static ossys_handle procs;
  ossys_kernel_wait_status_t ended;
  if (!procs && ossys_lookup(OSSYS_KERNEL_PROCESS, &procs) != 0) { procs = 0; return; }
  while (ossys_kernel_process_wait_for(procs, -1, OSSYS_KERNEL_WAIT_OPTIONS_NOHANG | OSSYS_KERNEL_WAIT_OPTIONS_EXITED, &ended, NULL) == 0 && ended.pid) {}
}

/* ---- Events ------------------------------------------------------------------------------------- */

static void redraw(void) {
  struct tm t = now();
  if (applet) fit();
  draw_applet(&t);
  draw_window(&t);
}

static void handle(const ossys_desktop_event_t *e) {
  switch (e->kind) {
    case OSSYS_DESKTOP_EVENT_KIND_WINDOW_RESIZED:
      if (applet && e->target == applet_id) { applet_w = e->x; applet_h = e->y; applet_drawn[0] = 0; refit = true; redraw(); }
      break;
    case OSSYS_DESKTOP_EVENT_KIND_WINDOW_CLOSED:
      if (win && e->target == win_id) {
        ossys_drop(win);
        win = 0;
        win_id = 0;
        if (!applet) exit(0);
      }
      break;
    case OSSYS_DESKTOP_EVENT_KIND_FILE_OFFERED:
      /* (A double-click on !Clock while this one runs.) */
      if (!strcmp(e->text, WINDOW_REQUEST)) open_window();
      break;
    case OSSYS_DESKTOP_EVENT_KIND_OPTION_CHANGED:
      if (!strncmp(e->text, "theme.", 6)) read_theme();
      else if (!strcmp(e->text, ZONE_OPTION)) read_zone();
      else read_options();
      applet_drawn[0] = 0;
      win_drawn[0] = 0;
      refit = true;
      redraw();
      break;
    default:
      break;
  }
}

/* Milliseconds to the next moment the picture can change: the next whole second, or minute. */
static int32_t until_next(void) {
  struct timeval tv;
  gettimeofday(&tv, NULL);
  int ms = (int)(tv.tv_usec / 1000);
  if (seconds || win) return 1000 - ms + 2;
  struct tm t = now();
  return (60 - t.tm_sec) * 1000 - ms + 2;
}

int main(void) {
  const char *why = getenv("OSSYS_STARTED_AS");
  bool as_applet = why && !strcmp(why, "applet"), taken = false;
  static const char *types[] = { WINDOW_TYPE };
  ossys_handle claim;
  if (!(tb = ossys_toolbox_load(NULL)) && !(tb = ossys_toolbox_load("/apps/!Clock/Res"))) {
    fprintf(stderr, "Clock: Res: %s\n", ossys_templates_error());
    return 1;
  }
  if (!as_applet && ossys_desktop_wimp_offer_file(ossys_wimp(), WINDOW_REQUEST, WINDOW_TYPE, &taken) == 0 && taken) return 0;
  if (ossys_desktop_wimp_claim_files(ossys_wimp(), (ossys_string_list_t){ types, 1 }, &claim, NULL) != 0) claim = 0;
  read_theme();
  read_options();
  if (as_applet) {
    static const char *watched[] = { "theme.", "clock.", ZONE_OPTION };
    ossys_handle watch;
    if (ossys_desktop_wimp_watch_options(ossys_wimp(), (ossys_string_list_t){ watched, 3 }, &watch, NULL) != 0) watch = 0;
    width_set = wanted_width();
    refit = false;
    char width[16];
    snprintf(width, sizeof width, "%d", width_set);
    ossys_toolbox_set(tb, "applet", "width", width);
    ossys_toolbox_create(tb, "applet", NULL, NULL);
    if (!(applet = ossys_toolbox_icon(tb, "applet", &applet_id))) {
      fprintf(stderr, "Clock: the applet: %s\n", ossys_templates_error());
      return 1;
    }
  } else open_window();
  for (;;) {
    ossys_toolbox_event_t e;
    ossys_toolbox_poll(tb, until_next(), &e);
    if (*e.name) chosen(e.name);
    else if (e.wimp.kind != OSSYS_DESKTOP_EVENT_KIND_NONE) handle(&e.wimp);
    else if (applet) reap();
    redraw();
  }
}
