/* !Storage: how the user's storage stands, as an applet on the icon bar (and its note of 5 Dec 2026).

   Where /home is kept is chosen in Configure's Storage section (Memory only, Dropbox, a host folder),
   which connects and disconnects it; the files are CloudFS's. This program only shows how it stands: the provider,
   and whether it is connected, offline, being connected, waiting to be allowed again (Reconnect), or saving (with
   how many changes wait). It reads that from the read-only option system.home, which CloudFS keeps up to date
   ("<provider> <state> <pending>") and the Wimp tells its watchers of, so it asks nothing and wakes only when that
   or the theme changes. A click opens Configure's Storage section; the menu has Info, Configure... and Quit.

   It is in neither style's default bar. Its service, Storage (/sys/services/storage.json, "applet:Storage", start
   manual), is started by the Filer while the bar's layout lists /apps/Utilities/!Storage (the user adds it in Configure's
   Icon bar section). Double-clicked while one runs, it hands that one the request (the pseudo-type
   "storage-applet"), which opens Configure's section, and ends; otherwise it is the applet itself, on the right
   among running tasks unless the layout lists it. Its applet, menu and Info are Toolbox objects in Res. */
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <ossys/toolbox.h>

#define HOME_OPTION "system.home"
#define SECTION "/apps/!Configure/Sections/Storage.json"
#define PYTHON "/bin/python"
#define CONFIGURE "/apps/!Configure/!RunImage.py"
#define REQUEST_TYPE "storage-applet"
#define REQUEST "/apps/Utilities/!Storage"
#define UNSEEN "rgba(0,0,0,0)"

static ossys_toolbox *tb;
static ossys_handle applet;
static uint32_t applet_id;
static int applet_w, applet_h, width_set;
static char drawn[2048];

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

/* ---- Options and the theme (copied: what a call returns lasts until the next poll) -------------- */

static char font[96], ink[32];
static int font_size = 12, icon_size = 34;
static char provider[32], state[32];
static unsigned pending;

static void option(const char *name, char *into, size_t room, const char *otherwise) {
  const char *v = NULL;
  ossys_desktop_wimp_get_option(ossys_wimp(), name, &v);
  snprintf(into, room, "%s", v && *v ? v : otherwise);
}

static void read_theme(void) {
  char size[16];
  option("theme.font", font, sizeof font, "sans-serif");
  option("theme.bar-text", ink, sizeof ink, "#000000");
  option("theme.font-size", size, sizeof size, "12");
  font_size = atoi(size) > 6 ? atoi(size) : 12;
  option("theme.bar-icon-size", size, sizeof size, "34");
  icon_size = atoi(size) >= 16 ? atoi(size) : 34;
}

/* How /home stands, from CloudFS's option: before CloudFS has said anything (it is loaded after the first screen), memory. */
static void read_home(void) {
  char line[128];
  option(HOME_OPTION, line, sizeof line, "memory starting 0");
  provider[0] = state[0] = 0;
  pending = 0;
  if (sscanf(line, "%31s %31s %u", provider, state, &pending) < 2) snprintf(state, sizeof state, "starting");
}

/* The state in a word, under the sprite. */
static const char *word(void) {
  static char saving[32];
  if (!strcmp(state, "connecting")) return "Connecting";
  if (!strcmp(state, "reconnect")) return "Reconnect";
  if (!strcmp(state, "offline")) return "Offline";
  if (!strcmp(state, "online") && pending) { snprintf(saving, sizeof saving, "Saving %u", pending); return saving; }
  if (!strcmp(state, "online")) return !strcmp(provider, "folder") ? "Folder" : !strcmp(provider, "dropbox") ? "Dropbox" : "Storage";
  return "Memory";
}

/* The state in a sentence (unseen: for screen readers and tests). */
static const char *sentence(void) {
  static char text[160];
  const char *who = !strcmp(provider, "folder") ? "a host folder" : !strcmp(provider, "dropbox") ? "Dropbox" : "memory";
  if (!strcmp(state, "online")) snprintf(text, sizeof text, "/home is in %s: connected, %u waiting to be saved", who, pending);
  else if (!strcmp(state, "offline")) snprintf(text, sizeof text, "/home is in %s: offline, read-only", who);
  else if (!strcmp(state, "reconnect")) snprintf(text, sizeof text, "/home is in memory: %s must be connected again", who);
  else if (!strcmp(state, "connecting")) snprintf(text, sizeof text, "/home: connecting %s", who);
  else snprintf(text, sizeof text, "/home is in memory, lost on reload");
  return text;
}

/* ---- The applet --------------------------------------------------------------------------------- */

/* The width the widest word needs (measured once a theme, so that the area does not change with the state). */
static int wanted_width(void) {
  uint32_t w = 0;
  if (ossys_desktop_wimp_measure_text(ossys_wimp(), "Connecting", (uint32_t)font_size, font, &w) != 0 || !w) w = (uint32_t)(10 * font_size * 6 / 10);
  int need = (int)w + 8;
  return need > icon_size + 8 ? need : icon_size + 8;
}

static void fit(void) {
  int w = wanted_width();
  if (w == width_set) return;
  width_set = w;
  ossys_desktop_icon_set_width(applet, (uint32_t)w);
}

static void draw(void) {
  if (!applet || applet_w <= 0 || applet_h <= 0) return;
  int size = icon_size < applet_h - font_size - 6 ? icon_size : applet_h - font_size - 6;
  if (size < 12) size = 12;
  pic.len = 0;
  if (pic.text) pic.text[0] = 0;
  /* (Set out as the bar's icons are: the sprite, and the word under it.) */
  int top = (applet_h - size - font_size - 4) / 2 + 2;
  if (top < 0) top = 0;
  add("sprite !storage %d %d %d %d", (applet_w - size) / 2, top, size, size);
  add("font %d %s", font_size, font);
  add("colour %s", ink);
  add("align centre");
  add("text %d %d %s", applet_w / 2, top + size + font_size - 3, word());
  add("font 9 sans-serif");
  add("colour %s", UNSEEN);
  add("align left");
  add("text 0 10 %s", sentence());
  if (!strcmp(drawn, pic.text)) return;
  snprintf(drawn, sizeof drawn, "%s", pic.text);
  ossys_desktop_icon_draw(applet, pic.text);
}

/* ---- What it does ------------------------------------------------------------------------------- */

/* Configure's Storage section (Configure is started for it if it is not running). */
static void configure(void) {
  bool taken = false;
  const char *argv[] = { PYTHON, CONFIGURE, SECTION, NULL };
  if (ossys_desktop_wimp_offer_file(ossys_wimp(), SECTION, "configure", &taken) == 0 && taken) return;
  if (ossys_start(argv, "/home", true, NULL) != 0) fprintf(stderr, "Storage: could not start Configure: %s\n", ossys_error());
}

/* A Configure this program started that has ended is collected. */
static void reap(void) {
  static ossys_handle procs;
  ossys_kernel_wait_status_t ended;
  if (!procs && ossys_lookup(OSSYS_KERNEL_PROCESS, &procs) != 0) { procs = 0; return; }
  while (ossys_kernel_process_wait_for(procs, -1, OSSYS_KERNEL_WAIT_OPTIONS_NOHANG | OSSYS_KERNEL_WAIT_OPTIONS_EXITED, &ended, NULL) == 0 && ended.pid) {}
}

static void handle(const ossys_desktop_event_t *e) {
  if (e->kind == OSSYS_DESKTOP_EVENT_KIND_WINDOW_RESIZED && e->target == applet_id) { applet_w = e->x; applet_h = e->y; drawn[0] = 0; }
  else if (e->kind == OSSYS_DESKTOP_EVENT_KIND_FILE_OFFERED && !strcmp(e->text, REQUEST)) configure();
  else if (e->kind == OSSYS_DESKTOP_EVENT_KIND_OPTION_CHANGED) {
    if (!strncmp(e->text, "theme.", 6)) { read_theme(); fit(); drawn[0] = 0; }
    else read_home();
  }
}

int main(void) {
  const char *why = getenv("OSSYS_STARTED_AS");
  bool as_applet = why && !strcmp(why, "applet"), taken = false;
  static const char *types[] = { REQUEST_TYPE };
  static const char *watched[] = { "theme.", HOME_OPTION };
  ossys_handle claim, watch;
  if (!(tb = ossys_toolbox_load(NULL)) && !(tb = ossys_toolbox_load("/apps/Utilities/!Storage/Res"))) {
    fprintf(stderr, "Storage: Res: %s\n", ossys_templates_error());
    return 1;
  }
  /* Double-clicked while one runs: that one opens the section. */
  if (!as_applet && ossys_desktop_wimp_offer_file(ossys_wimp(), REQUEST, REQUEST_TYPE, &taken) == 0 && taken) return 0;
  if (ossys_desktop_wimp_claim_files(ossys_wimp(), (ossys_string_list_t){ types, 1 }, &claim, NULL) != 0) claim = 0;
  if (ossys_desktop_wimp_watch_options(ossys_wimp(), (ossys_string_list_t){ watched, 2 }, &watch, NULL) != 0) watch = 0;
  read_theme();
  read_home();
  width_set = wanted_width();
  char width[16];
  snprintf(width, sizeof width, "%d", width_set);
  ossys_toolbox_set(tb, "applet", "width", width);
  ossys_toolbox_create(tb, "applet", NULL, NULL);
  if (!(applet = ossys_toolbox_icon(tb, "applet", &applet_id))) {
    fprintf(stderr, "Storage: the applet: %s\n", ossys_templates_error());
    return 1;
  }
  for (;;) {
    ossys_toolbox_event_t e;
    ossys_toolbox_poll(tb, -1, &e);
    if (!strcmp(e.name, "configure")) configure();
    else if (!strcmp(e.name, "quit")) return 0;
    else if (e.wimp.kind != OSSYS_DESKTOP_EVENT_KIND_NONE) handle(&e.wimp);
    reap();
    draw();
  }
}
