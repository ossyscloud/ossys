/* !Volume: the master volume on the icon bar.

   An applet: the service Volume (Volume.json), which the Filer starts while the icon
   bar's layout lists /apps/Utilities/!Volume; both default layouts end with it, so it sits at the
   right of the bar, just before the OSSys icon. It draws a loudspeaker and a level beside it, in the
   bar's colours, standing upright beside the loudspeaker so it takes little of the bar. A click on the
   loudspeaker mutes or unmutes; a press on the level sets the volume where it is, and a drag moves it;
   the wheel over it turns it up or down by 5% a notch (icon.set-wheel, desktop 0.26.0). The menu (Info, Mute, Volume ▸ a few levels, Sound settings...,
   Quit) is the Toolbox's, from the Res file beside it.

   The volume and mute are the stored options the Audio module reads, sound.volume (a percentage) and
   sound.mute (on | off): setting them is all it does, and it watches them, so a change made in
   Configure's Sound section (or by anyone) shows at once. Double-clicked it is the same applet; a
   second copy ends at once. */
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <ossys/toolbox.h>

#define VOLUME_OPTION "sound.volume"
#define MUTE_OPTION "sound.mute"
#define SECTION "/apps/!Configure/Sections/Sound.json"
#define PYTHON "/bin/python"
#define CONFIGURE "/apps/!Configure/!RunImage.py"
#define UNSEEN "rgba(0,0,0,0)"
/* What a second copy offers the one running: nothing to do but stay one. */
#define RUNNING_TYPE "volume-running"
#define RUNNING_REQUEST "/apps/Utilities/!Volume"

/* The parts of the applet, in its pixels: the loudspeaker, a gap, the level (upright, as high as the bar
   allows less MARGIN above and below). */
#define SPEAKER 22
#define GAP 3
#define LEVEL 8
#define MARGIN 6
#define LEVEL_X (4 + SPEAKER + GAP)
#define WIDTH (LEVEL_X + LEVEL + 5)
/* What one notch of the wheel changes, in percent. */
#define STEP 5

static ossys_toolbox *tb;
static int volume = 100;   /* 0 to 100 */
static bool muted;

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

static char ink[32], well[32], edge[32];
/* The level's filling: green in every theme (the theme's highlight was black in some). */
#define FILL "#30a030"

static void option(const char *name, char *into, size_t room, const char *otherwise) {
  const char *v = NULL;
  ossys_desktop_wimp_get_option(ossys_wimp(), name, &v);
  snprintf(into, room, "%s", v && *v ? v : otherwise);
}

static void read_theme(void) {
  option("theme.bar-text", ink, sizeof ink, "#000000");
  option("theme.button-bg", well, sizeof well, "#ffffff");
  option("theme.edge", edge, sizeof edge, "#404040");
}

/* sound.volume as the Audio module reads it (parseVolume): a percentage, the old words, else full. */
static int parse_volume(const char *v) {
  if (!*v) return 100;
  if (!strcmp(v, "quiet")) return 30;
  if (!strcmp(v, "normal")) return 70;
  if (!strcmp(v, "loud")) return 100;
  char *end;
  double n = strtod(v, &end);
  if (end == v) return 100;
  return n < 0 ? 0 : n > 100 ? 100 : (int)(n + 0.5);
}

static void read_options(void) {
  char v[32];
  option(VOLUME_OPTION, v, sizeof v, "");
  volume = parse_volume(v);
  option(MUTE_OPTION, v, sizeof v, "off");
  muted = !strcmp(v, "on");
  ossys_toolbox_entry(tb, "menu", "mute", "ticked", muted ? "on" : "off");
  static const char *levels[] = { "v0", "v25", "v50", "v75", "v100" };
  for (int i = 0; i < 5; i++) ossys_toolbox_entry(tb, "levels", levels[i], "ticked", volume == i * 25 ? "on" : "off");
}

static void set_volume(int v) {
  if (v < 0) v = 0;
  if (v > 100) v = 100;
  char text[8];
  snprintf(text, sizeof text, "%d", v);
  volume = v;
  ossys_desktop_wimp_set_option(ossys_wimp(), VOLUME_OPTION, text);
}

static void set_muted(bool on) {
  muted = on;
  ossys_desktop_wimp_set_option(ossys_wimp(), MUTE_OPTION, on ? "on" : "off");
}

/* ---- The applet --------------------------------------------------------------------------------- */

static ossys_handle applet;
static uint32_t applet_id;
static int applet_w, applet_h;
static char drawn[4096];

static void draw(void) {
  if (!applet || applet_w <= 0 || applet_h <= 0) return;
  pic.len = 0;
  int cy = applet_h / 2, x = 4;
  /* The loudspeaker: a box and its cone. */
  add("colour %s", ink);
  add("rect %d %d 5 8", x + 1, cy - 4);
  add("poly %d %d %d %d %d %d %d %d", x + 6, cy - 4, x + 12, cy - 9, x + 12, cy + 9, x + 6, cy + 4);
  add("width 1.6");
  if (muted) {
    add("colour #c00000");
    add("line %d %d %d %d", x + 15, cy - 4, x + 21, cy + 4);
    add("line %d %d %d %d", x + 15, cy + 4, x + 21, cy - 4);
  } else {
    /* Its sound: one wave, two or three as the volume rises. */
    int waves = volume == 0 ? 0 : volume < 34 ? 1 : volume < 67 ? 2 : 3;
    for (int i = 0; i < waves; i++) {
      int wx = x + 15 + i * 3, h = 3 + i * 3;
      add("line %d %d %d %d", wx, cy - h, wx + 2, cy);
      add("line %d %d %d %d", wx + 2, cy, wx, cy + h);
    }
  }
  /* The level: an upright well, filled from the bottom as far as the volume (greyed while muted). */
  int top = MARGIN, lh = applet_h - 2 * MARGIN, filled = lh * volume / 100;
  if (lh < 8) { top = 1; lh = applet_h - 2; filled = lh * volume / 100; }
  add("colour %s", well);
  add("rect %d %d %d %d", LEVEL_X, top, LEVEL, lh);
  add("colour %s", muted ? "#a0a0a0" : FILL);
  add("rect %d %d %d %d", LEVEL_X, top + lh - filled, LEVEL, filled);
  add("colour %s", edge);
  add("width 1");
  add("box %d %d %d %d", LEVEL_X, top, LEVEL - 1, lh - 1);
  /* (In words nobody sees, for screen readers and tests.) */
  add("font 9 sans-serif");
  add("colour %s", UNSEEN);
  add("align left");
  add("text 0 10 Volume %d%%%s", volume, muted ? ", muted" : "");
  if (!strcmp(drawn, pic.text)) return;
  snprintf(drawn, sizeof drawn, "%s", pic.text);
  ossys_desktop_icon_draw(applet, pic.text);
  char status[32];
  snprintf(status, sizeof status, "Volume %d%%%s", volume, muted ? ", muted" : "");
  ossys_desktop_icon_set_status(applet, status);
}

/* A press or drag at height y: on the level, the volume there (a press on the loudspeaker mutes or unmutes). */
static bool dragging;
static void level_at(int y) {
  int top = MARGIN, lh = applet_h - 2 * MARGIN;
  if (lh < 8) { top = 1; lh = applet_h - 2; }
  if (lh < 1) return;
  set_volume(((top + lh - y) * 100 + lh / 2) / lh);
  if (muted) set_muted(false);
  draw();
}

static void pressed(int x, int y) {
  if (x < LEVEL_X - 1) { set_muted(!muted); draw(); return; }
  dragging = true;
  level_at(y);
}

/* ---- The menu (the Res file's: its entries come back by name) ------------------------------------ */

/* Sound settings..., Configure's Sound section alone (Configure is started if it is not running). */
static void configure(void) {
  bool taken = false;
  const char *argv[] = { PYTHON, CONFIGURE, SECTION, NULL };
  if (ossys_desktop_wimp_offer_file(ossys_wimp(), SECTION, "configure", &taken) == 0 && taken) return;
  if (ossys_start(argv, "/home", true, NULL) != 0) fprintf(stderr, "Volume: could not start Configure: %s\n", ossys_error());
}

static void chosen(const char *name) {
  if (!strcmp(name, "mute")) set_muted(!muted);
  else if (name[0] == 'v' && name[1] >= '0' && name[1] <= '9') { set_volume(atoi(name + 1)); if (muted) set_muted(false); }
  else if (!strcmp(name, "configure")) configure();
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

static void handle(const ossys_desktop_event_t *e) {
  switch (e->kind) {
    case OSSYS_DESKTOP_EVENT_KIND_WINDOW_RESIZED:
      if (e->target == applet_id) { applet_w = e->x; applet_h = e->y; drawn[0] = 0; draw(); }
      break;
    case OSSYS_DESKTOP_EVENT_KIND_POINTER_MOVE:
      if (dragging && e->target == applet_id) level_at(e->y);
      break;
    case OSSYS_DESKTOP_EVENT_KIND_APPLET_WHEEL:
      /* (Whole notches, positive away from the user: up.) Turning it unmutes, as the level does. */
      if (e->target == applet_id && e->index) {
        /* To the next multiple of STEP that way, and on by whole steps: 62 goes up to 65, down to 60. */
        int base = e->index > 0 ? volume / STEP : (volume + STEP - 1) / STEP;
        set_volume((base + e->index) * STEP);
        if (muted) set_muted(false);
        draw();
      }
      break;
    case OSSYS_DESKTOP_EVENT_KIND_POINTER_UP:
      dragging = false;
      break;
    case OSSYS_DESKTOP_EVENT_KIND_OPTION_CHANGED:
      if (!strncmp(e->text, "theme.", 6)) read_theme();
      else read_options();
      drawn[0] = 0;
      draw();
      break;
    default:
      break;
  }
}

int main(void) {
  bool taken = false;
  static const char *types[] = { RUNNING_TYPE };
  ossys_handle claim, watch;
  if (!(tb = ossys_toolbox_load(NULL)) && !(tb = ossys_toolbox_load("/apps/Utilities/!Volume/Res"))) {
    fprintf(stderr, "Volume: Res: %s\n", ossys_templates_error());
    return 1;
  }
  /* One at a time: a copy started while another runs ends. */
  if (ossys_desktop_wimp_offer_file(ossys_wimp(), RUNNING_REQUEST, RUNNING_TYPE, &taken) == 0 && taken) return 0;
  if (ossys_desktop_wimp_claim_files(ossys_wimp(), (ossys_string_list_t){ types, 1 }, &claim, NULL) != 0) claim = 0;
  static const char *watched[] = { "theme.", VOLUME_OPTION, MUTE_OPTION };
  if (ossys_desktop_wimp_watch_options(ossys_wimp(), (ossys_string_list_t){ watched, 3 }, &watch, NULL) != 0) watch = 0;
  read_theme();
  read_options();
  char width[16];
  snprintf(width, sizeof width, "%d", WIDTH);
  ossys_toolbox_set(tb, "applet", "width", width);
  ossys_toolbox_create(tb, "applet", NULL, NULL);
  if (!(applet = ossys_toolbox_icon(tb, "applet", &applet_id))) {
    fprintf(stderr, "Volume: the applet: %s\n", ossys_templates_error());
    return 1;
  }
  ossys_desktop_icon_set_wheel(applet, true);
  for (;;) {
    ossys_toolbox_event_t e;
    ossys_toolbox_poll(tb, 5000, &e);
    if (!strcmp(e.name, "applet.select")) pressed(e.wimp.x, e.wimp.y);
    else if (*e.name) chosen(e.name);
    else if (e.wimp.kind != OSSYS_DESKTOP_EVENT_KIND_NONE) handle(&e.wimp);
    else reap();
  }
}
