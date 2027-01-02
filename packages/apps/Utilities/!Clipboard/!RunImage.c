/* !Clipboard: the clipboard's history on the icon bar.

   An applet: the service Clipboard (Clipboard.json), which the Filer starts while the icon bar's
   layout lists /apps/Utilities/!Clipboard (Modern's default layout does). It draws a clipboard in the
   bar's ink. A click, with either button, opens a menu of the texts lately copied, the newest first,
   each on one line (shortened, its white space run together), the one that is the clipboard now
   ticked: choosing one makes it the clipboard again and moves it to the top. Below them, Clear
   history and Pause (a tick: nothing is recorded while it is on); the menu button's menu also has
   Info and Quit.

   It keeps text only: the last KEPT different texts, each of at most LONGEST bytes (a longer one is
   the clipboard as ever, and is not recorded). Copying a text it has moves that one to the top.

   The history is in this program's memory and nowhere else: a clipboard often holds a password, so
   nothing is written to a file, an option or the browser, and it is gone when the applet ends (log
   out, Quit, the layout no longer listing it). For the same reason the program has no wait-path list
   (!RunImage.freeze): it cannot be frozen, so a suspended session never holds it, and it shows no
   copied text in the words drawn for screen readers.

   It learns of a copy from the Wimp's clipboard-changed event (watch-clipboard), and only then
   reads the clipboard: it asks nothing on a timer. Several copies before it next polls are one
   event, so of texts copied faster than it can read, only the last is recorded. Paused, it holds no
   watch and is told nothing. Double-clicked it is the same applet; a second copy ends at once. */
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <ossys/wimp.h>

#define KEPT 20
#define LONGEST (64 * 1024)
/* The most characters of a text shown in the menu. */
#define SHOWN 40
#define WIDTH 30
#define UNSEEN "rgba(0,0,0,0)"
/* What a second copy offers the one running: nothing to do but stay one. */
#define RUNNING_TYPE "clipboard-running"
#define RUNNING_REQUEST "/apps/Utilities/!Clipboard"

static const char *version = "0.1.0";

/* ---- The history: the newest first ----------------------------------------------------------------- */

static char *kept[KEPT];
static int count;
static bool paused;
static ossys_handle watch;

/* (Its own copy is overwritten before the memory is given back.) */
static void forget(char *text) {
  explicit_bzero(text, strlen(text));
  free(text);
}

/* A text that was copied: to the top, from where it was if it is already kept. */
static void record(const char *text) {
  size_t len = strlen(text);
  if (!len || len > LONGEST) return;
  int at = 0;
  while (at < count && strcmp(kept[at], text)) at++;
  char *mine;
  if (at < count) mine = kept[at];
  else {
    if (!(mine = strdup(text))) return;
    if (count == KEPT) forget(kept[--count]);
    at = count++;
  }
  memmove(kept + 1, kept, (size_t)at * sizeof *kept);
  kept[0] = mine;
}

static void clear(void) {
  while (count) forget(kept[--count]);
}

/* Recording stops (the watch is let go, so the Wimp tells this program nothing) or starts again. What
   was copied meanwhile is not read. */
static void set_paused(bool on) {
  paused = on;
  if (watch) ossys_drop(watch);
  watch = 0;
  if (!on && ossys_desktop_wimp_watch_clipboard(ossys_wimp(), &watch, NULL) != 0) watch = 0;
}

/* ---- The applet ------------------------------------------------------------------------------------- */

static struct { char text[1024]; size_t len; } pic;
static void add(const char *format, ...) {
  va_list args;
  va_start(args, format);
  int n = vsnprintf(pic.text + pic.len, sizeof pic.text - pic.len - 1, format, args);
  va_end(args);
  if (n < 0 || pic.len + (size_t)n + 2 > sizeof pic.text) return;
  pic.len += (size_t)n;
  pic.text[pic.len++] = '\n';
  pic.text[pic.len] = 0;
}

static ossys_handle applet;
static uint32_t applet_id;
static int applet_w, applet_h;
static char ink[32], drawn[sizeof pic.text];

static void read_theme(void) {
  const char *v = NULL;
  ossys_desktop_wimp_get_option(ossys_wimp(), "theme.bar-text", &v);
  snprintf(ink, sizeof ink, "%s", v && *v ? v : "#000000");
}

static void draw(void) {
  if (!applet || applet_w <= 0 || applet_h <= 0) return;
  pic.len = 0;
  int cy = applet_h / 2, x = (applet_w - 16) / 2;
  /* The board, its clip, and what is written on it: three lines, or while paused two upright bars. */
  add("colour %s", ink);
  add("width 1.5");
  add("box %d %d 15 19", x, cy - 8);
  add("rect %d %d 8 5", x + 4, cy - 11);
  add("width 1");
  if (paused) {
    add("rect %d %d 2 8", x + 4, cy - 1);
    add("rect %d %d 2 8", x + 9, cy - 1);
  } else {
    for (int i = 0; i < 3; i++) add("line %d %d %d %d", x + 3, cy - 1 + i * 4, x + (i == 2 ? 9 : 12), cy - 1 + i * 4);
  }
  /* (In words nobody sees, for screen readers and tests: how many are kept, never what.) */
  add("font 9 sans-serif");
  add("colour %s", UNSEEN);
  add("align left");
  add("text 0 10 Clipboard history: %d%s", count, paused ? ", paused" : "");
  if (!strcmp(drawn, pic.text)) return;
  snprintf(drawn, sizeof drawn, "%s", pic.text);
  ossys_desktop_icon_draw(applet, pic.text);
  char status[64];
  snprintf(status, sizeof status, "Clipboard history: %d text%s%s", count, count == 1 ? "" : "s", paused ? ", paused" : "");
  ossys_desktop_icon_set_status(applet, status);
}

/* ---- The menu --------------------------------------------------------------------------------------- */

enum { NOTHING = -1, CLEAR = -2, PAUSE = -3, QUIT = -4 };
/* What each entry of the menu that is up does: one of the above, or the kept text to make the clipboard. */
static int does[KEPT + 5], entries;
static bool menu_full;

/* A text as one line of a menu: white space and control characters run together as one space, none at
   the start, at most SHOWN characters and "..." after them if there were more. */
static void label(const char *text, char *into, size_t room) {
  size_t n = 0;
  int shown = 0;
  bool gap = false;
  for (const unsigned char *p = (const unsigned char *)text; *p; p++) {
    if (*p <= ' ' || *p == 0x7f) { gap = n > 0; continue; }
    /* (A whole character at a time: the bytes that continue one follow its first.) */
    if ((*p & 0xc0) != 0x80) {
      if (shown >= SHOWN) { memcpy(into + n, "...", 3); n += 3; break; }
      if (gap) { into[n++] = ' '; shown++; gap = false; }
      shown++;
    }
    if (n + 8 > room) break;
    into[n++] = (char)*p;
  }
  into[n] = 0;
  if (!n) snprintf(into, room, "(white space)");
}

static void show_menu(bool full) {
  static char labels[KEPT][SHOWN * 4 + 16], v[32];
  static const char *about[] = { "About this program", "Name: Clipboard\t!clipboard", "Purpose: The texts lately copied, kept in memory only", "Licence: BSD-3-Clause", v };
  ossys_desktop_menu_entry_t e[KEPT + 5];
  /* The clipboard now (copied here: what a call returns lasts until the next poll), to tick the entry that is it. */
  const char *now = NULL;
  if (ossys_desktop_wimp_get_clipboard(ossys_wimp(), &now) != 0 || !now) now = "";
  int n = 0;
  if (full) {
    snprintf(v, sizeof v, "Version: %s", version);
    e[n] = ossys_menu_entry("Info");
    e[n].info = (ossys_string_list_t){ about, 5 };
    does[n++] = NOTHING;
  }
  for (int i = 0; i < count; i++) {
    label(kept[i], labels[i], sizeof labels[i]);
    e[n] = ossys_menu_entry(labels[i]);
    e[n].ticked = !strcmp(kept[i], now);
    does[n++] = i;
  }
  if (!count) {
    e[n] = ossys_menu_entry("(Nothing copied yet)");
    e[n].disabled = true;
    does[n++] = NOTHING;
  }
  e[n - 1].separator = true;
  e[n] = ossys_menu_entry("Clear history");
  e[n].disabled = !count;
  does[n++] = CLEAR;
  e[n] = ossys_menu_entry("Pause");
  e[n].ticked = paused;
  does[n++] = PAUSE;
  if (full) {
    e[n] = ossys_menu_entry("Quit");
    does[n++] = QUIT;
  }
  entries = n;
  menu_full = full;
  ossys_desktop_wimp_show_menu(ossys_wimp(), "Clipboard", (ossys_desktop_menu_entry_list_t){ e, (size_t)n }, NULL);
}

static void chosen(int index, bool stays) {
  if (index < 0 || index >= entries) return;
  int what = does[index];
  /* (One choice for each showing: the history may have changed since.) */
  entries = 0;
  if (what == CLEAR) clear();
  else if (what == PAUSE) set_paused(!paused);
  else if (what == QUIT) { clear(); exit(0); }
  else if (what >= 0 && what < count) {
    /* The clipboard again, and the newest. (The Wimp does not tell a program of its own setting.) */
    ossys_desktop_wimp_set_clipboard(ossys_wimp(), kept[what]);
    char *text = kept[what];
    memmove(kept + 1, kept, (size_t)what * sizeof *kept);
    kept[0] = text;
  }
  draw();
  /* (Chosen with Ctrl held, the menu stays up: shown again as things now are.) */
  if (stays) show_menu(menu_full);
}

/* ---- Events ----------------------------------------------------------------------------------------- */

static void handle(const ossys_desktop_event_t *e) {
  switch (e->kind) {
    case OSSYS_DESKTOP_EVENT_KIND_WINDOW_RESIZED:
      if (e->target == applet_id) { applet_w = e->x; applet_h = e->y; drawn[0] = 0; draw(); }
      break;
    case OSSYS_DESKTOP_EVENT_KIND_CLIPBOARD_CHANGED: {
      const char *text = NULL;
      if (!paused && ossys_desktop_wimp_get_clipboard(ossys_wimp(), &text) == 0 && text) record(text);
      draw();
      break;
    }
    case OSSYS_DESKTOP_EVENT_KIND_POINTER_DOWN:
      if (e->target == applet_id) show_menu(e->button == 2);
      break;
    case OSSYS_DESKTOP_EVENT_KIND_MENU_CHOICE:
      chosen(e->index, e->x == 1);
      break;
    case OSSYS_DESKTOP_EVENT_KIND_OPTION_CHANGED:
      read_theme();
      drawn[0] = 0;
      draw();
      break;
    default:
      break;
  }
}

int main(void) {
  bool taken = false;
  static const char *types[] = { RUNNING_TYPE }, *watched[] = { "theme." };
  ossys_handle claim, options;
  /* One at a time: a copy started while another runs ends. */
  if (ossys_desktop_wimp_offer_file(ossys_wimp(), RUNNING_REQUEST, RUNNING_TYPE, &taken) == 0 && taken) return 0;
  if (ossys_desktop_wimp_claim_files(ossys_wimp(), (ossys_string_list_t){ types, 1 }, &claim, NULL) != 0) claim = 0;
  if (ossys_desktop_wimp_watch_options(ossys_wimp(), (ossys_string_list_t){ watched, 1 }, &options, NULL) != 0) options = 0;
  read_theme();
  if (ossys_desktop_wimp_create_applet(ossys_wimp(), "the clipboard history", WIDTH, OSSYS_DESKTOP_BAR_SIDE_RIGHT, &applet, NULL) != 0 || ossys_desktop_icon_id(applet, &applet_id) != 0) {
    fprintf(stderr, "Clipboard: the applet: %s\n", ossys_error());
    return 1;
  }
  set_paused(false);
  for (;;) {
    ossys_desktop_event_t e;
    ossys_wimp_poll(-1, &e);
    handle(&e);
  }
}
