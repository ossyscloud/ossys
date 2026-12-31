/* !Terminal: the Terminal. A click on its icon (on the left of the icon bar, where the things that
   are always there go) opens a window holding a terminal, with a shell running in it. Closing the
   window hangs up on the shell; when the shell exits, its window closes.

   It is a service the system starts for its icon (/sys/services/terminal.json): the
   icon is on the bar from the start with no process behind it, and the first click on it, or the
   Filer's first "Open terminal here", starts this program, which is handed the icon and then
   stays. It is not on the path of what is typed and shown: the window's terminal is the Wimp's,
   the emulator is the page's, and the shell holds the terminal itself. This program opens the
   window, starts the shell in it (a session of its own, the window its controlling terminal),
   and looks after the window's menu, its look and its closing.

   The menu button in a window gives the Terminal menu: what it offers follows LXTerminal, the
   LXDE terminal. A second terminal is a second window (New window), or, where the desktop has
   tabs (the Modern style), a tab of the same window (New tab). The preferences are
   stored options named "terminal.*", set in Configure's Terminal section
   (/sys/configure/Terminal.json): Preferences... opens Configure there, and
   Configure offers that file with the type "terminal-preferences" once it has stored them, for
   the Terminal to tidy them (a colour typed over a scheme's makes it Custom) and put them into
   effect. "Open terminal here" is the same kind of request: a directory's path offered with the
   type "terminal-here" (or given as this program's argument, when it is started for one).

   Run by hand with no icon to be handed (from Apps, or a shell), it passes the request to the
   Terminal that is running; if none is, it opens the one window itself and ends with it.

   A suspended session's frozen processes (/home/!Boot/snapshots/<name>/processes, offered or given as the argument by
   the Filer at a resume) are the windows' shells of that session to make again as they were: the Wimp
   thaws them (resume-terminals) and hands this program their windows, the shells its children as before. */
#include <ctype.h>
#include <signal.h>
#include <unistd.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <ossys/wimp.h>

#define SHELL "/bin/bash"
#define HOME "/home"
/* How long a shell gets to act on a hangup before it is ended outright. */
#define GRACE_MS 1500
/* How much larger or smaller one step of zoom makes the text, in pixels, and the sizes text can be. */
#define ZOOM_STEP 2
#define LEAST_SIZE 6
#define MOST_SIZE 32
#define ZOOMED_SIZE 64
#define MOST_SCROLLBACK 100000
/* The Terminal's section of Configure (also what Configure offers once the options are stored), and Configure. */
#define SECTION "/sys/configure/Terminal.json"
/* (Python with its program, as Configure's plain !Run would start it: the kernel runs a !Run script by sh.) */
#define PYTHON "/bin/python"
#define CONFIGURE "/apps/!Configure/!RunImage.py"
/* The types claimed: Configure's word that the preferences are stored, and a directory to open a window in. */
#define NOTIFY_TYPE "terminal-preferences"
#define HERE_TYPE "terminal-here"
#define CUSTOM "Custom"
/* Where suspended sessions are kept, and the name of the file of a session's frozen processes. */
#define SNAPSHOTS "/home/!Boot/snapshots/"
#define PROCESSES "/processes"
#define COUNT(a) (sizeof(a) / sizeof((a)[0]))

/* ---- Preferences ----------------------------------------------------------------------------- */

/* A colour scheme: the text, the page, and the sixteen colours programs choose by number. */
struct scheme { const char *name, *foreground, *background, *palette[16]; };
#define SOLARIZED { "#073642", "#dc322f", "#859900", "#b58900", "#268bd2", "#d33682", "#2aa198", "#eee8d5", "#002b36", "#cb4b16", "#586e75", "#657b83", "#839496", "#6c71c4", "#93a1a1", "#fdf6e3" }
/* The schemes there are to choose from: the palette presets LXTerminal offers. */
static const struct scheme SCHEMES[] = {
  { "VGA", "#aaaaaa", "#000000", { "#000000", "#aa0000", "#00aa00", "#aa5500", "#0000aa", "#aa00aa", "#00aaaa", "#aaaaaa", "#555555", "#ff5555", "#55ff55", "#ffff55", "#5555ff", "#ff55ff", "#55ffff", "#ffffff" } },
  { "xterm", "#e5e5e5", "#000000", { "#000000", "#cd0000", "#00cd00", "#cdcd00", "#0000ee", "#cd00cd", "#00cdcd", "#e5e5e5", "#7f7f7f", "#ff0000", "#00ff00", "#ffff00", "#5c5cff", "#ff00ff", "#00ffff", "#ffffff" } },
  { "Tango", "#d3d7cf", "#000000", { "#000000", "#cc0000", "#4e9a06", "#c4a000", "#3465a4", "#75507b", "#06989a", "#d3d7cf", "#555753", "#ef2929", "#8ae234", "#fce94f", "#729fcf", "#ad7fa8", "#34e2e2", "#eeeeec" } },
  { "Solarized dark", "#839496", "#002b36", SOLARIZED },
  { "Solarized light", "#657b83", "#fdf6e3", SOLARIZED },
};
#define DEFAULT_SCHEME (&SCHEMES[1])

/* The preferences, as they are stored: each is the option "terminal." and its name. With the
   scheme "Custom", the two colours are the user's, on the palette of the scheme `palette` names. */
enum { FONT_SIZE, COLOURS, FOREGROUND, BACKGROUND, PALETTE, SCROLLBACK, CURSOR, CURSOR_BLINK, BELL, PREFERENCES };
static const char *const NAMES[PREFERENCES] = { "font-size", "colours", "foreground", "background", "palette", "scrollback", "cursor", "cursor-blink", "bell" };
static const char *const DEFAULTS[PREFERENCES] = { "14", "xterm", "", "", "", "5000", "Block", "on", "off" };
struct preferences { char v[PREFERENCES][48]; };

static void set(struct preferences *p, int which, const char *value) { snprintf(p->v[which], sizeof p->v[which], "%s", value); }

static const struct scheme *scheme_named(const char *name) {
  for (size_t i = 0; i < COUNT(SCHEMES); i++) if (!strcmp(SCHEMES[i].name, name)) return &SCHEMES[i];
  return NULL;
}

/* A whole number read as far as it goes ("18px" is 18), kept within bounds; `or` if there is none. */
static long whole(const char *text, long least, long most, long or) {
  char *end;
  long n = strtol(text, &end, 10);
  if (end == text) return or;
  return n < least ? least : n > most ? most : n;
}

/* Whether text is a colour as CSS writes one: #rgb, #rrggbb or a name. */
static bool is_colour(const char *text) {
  size_t n = strlen(text);
  if (text[0] == '#') {
    if (n != 4 && n != 7) return false;
    for (size_t i = 1; i < n; i++) if (!isxdigit((unsigned char)text[i])) return false;
    return true;
  }
  for (size_t i = 0; i < n; i++) if (!isalpha((unsigned char)text[i])) return false;
  return n > 0;
}

/* The colours preferences ask for. */
struct colours { const char *foreground, *background; const char *const *palette; };
static struct colours colours_of(const struct preferences *p) {
  const struct scheme *named = scheme_named(p->v[COLOURS]);
  if (named) return (struct colours){ named->foreground, named->background, named->palette };
  const struct scheme *base = scheme_named(p->v[PALETTE]);
  if (!base) base = DEFAULT_SCHEME;
  return (struct colours){ is_colour(p->v[FOREGROUND]) ? p->v[FOREGROUND] : base->foreground, is_colour(p->v[BACKGROUND]) ? p->v[BACKGROUND] : base->background, base->palette };
}

static long font_size(const struct preferences *p) { return whole(p->v[FONT_SIZE], LEAST_SIZE, MOST_SIZE, 14); }
static long scrollback(const struct preferences *p) { return whole(p->v[SCROLLBACK], 0, MOST_SCROLLBACK, 5000); }

/* What a terminal window is told to look like: the preferences, with the text `zoom` pixels larger. */
static ossys_desktop_terminal_style_t style_of(const struct preferences *p, int zoom) {
  struct colours c = colours_of(p);
  long size = font_size(p) + zoom;
  return (ossys_desktop_terminal_style_t){
    .font_size = (uint32_t)(size < LEAST_SIZE ? LEAST_SIZE : size > ZOOMED_SIZE ? ZOOMED_SIZE : size),
    .foreground = c.foreground, .background = c.background, .palette = { (const char **)c.palette, 16 },
    .scrollback = (uint32_t)scrollback(p),
    .cursor = !strcmp(p->v[CURSOR], "Underline") ? OSSYS_DESKTOP_CURSOR_STYLE_UNDERLINE : !strcmp(p->v[CURSOR], "Bar") ? OSSYS_DESKTOP_CURSOR_STYLE_BAR : OSSYS_DESKTOP_CURSOR_STYLE_BLOCK,
    .blink = strcmp(p->v[CURSOR_BLINK], "off") != 0, .bell = !strcmp(p->v[BELL], "on"),
  };
}

static const char *trimmed(const char *text, char *out, size_t room) {
  while (isspace((unsigned char)*text)) text++;
  size_t n = strlen(text);
  while (n > 0 && isspace((unsigned char)text[n - 1])) n--;
  snprintf(out, room, "%.*s", (int)n, text);
  return out;
}

/* The preferences that `stored` (as Configure stored them) ask for, made tidy: `shown` is what
   was in effect before. A blank colour is the scheme's own; a colour typed over the scheme's
   makes the scheme Custom, on that scheme's palette. */
static struct preferences chosen(const struct preferences *stored, const struct preferences *shown) {
  struct colours was = colours_of(shown);
  char fg[48], bg[48];
  struct preferences next = *stored;
  trimmed(stored->v[FOREGROUND], fg, sizeof fg);
  trimmed(stored->v[BACKGROUND], bg, sizeof bg);
  const char *foreground = *fg ? fg : was.foreground, *background = *bg ? bg : was.background;
  /* A colour typed over a scheme's own makes a scheme of the user's, on that scheme's palette. */
  bool edited = strcmp(foreground, was.foreground) || strcmp(background, was.background);
  if (edited && !strcmp(stored->v[COLOURS], shown->v[COLOURS])) set(&next, COLOURS, CUSTOM);
  bool custom = !strcmp(next.v[COLOURS], CUSTOM);
  char number[16];
  snprintf(number, sizeof number, "%ld", whole(stored->v[FONT_SIZE], LEAST_SIZE, MOST_SIZE, font_size(shown)));
  set(&next, FONT_SIZE, number);
  set(&next, FOREGROUND, !custom ? "" : is_colour(foreground) ? foreground : was.foreground);
  set(&next, BACKGROUND, !custom ? "" : is_colour(background) ? background : was.background);
  set(&next, PALETTE, !custom ? "" : scheme_named(shown->v[COLOURS]) ? shown->v[COLOURS] : shown->v[PALETTE]);
  snprintf(number, sizeof number, "%ld", whole(stored->v[SCROLLBACK], 0, MOST_SCROLLBACK, scrollback(shown)));
  set(&next, SCROLLBACK, number);
  set(&next, CURSOR_BLINK, strcmp(stored->v[CURSOR_BLINK], "off") ? "on" : "off");
  set(&next, BELL, strcmp(stored->v[BELL], "on") ? "off" : "on");
  return next;
}

static const char *option(int which) {
  static char name[32];
  snprintf(name, sizeof name, "terminal.%s", NAMES[which]);
  return name;
}

/* The preferences as stored (an option never set has its default). */
static struct preferences stored(void) {
  struct preferences p;
  for (int i = 0; i < PREFERENCES; i++) {
    const char *value = "";
    ossys_desktop_wimp_get_option(ossys_wimp(), option(i), &value);
    set(&p, i, value && *value ? value : DEFAULTS[i]);
  }
  return p;
}

/* The preferences in effect. */
static struct preferences current;

/* Tidies what is stored, against what was in effect before, keeps the tidied ones (here and in the options), and returns them. */
static const struct preferences *tidy(const struct preferences *shown) {
  struct preferences raw = stored(), next = chosen(&raw, shown);
  for (int i = 0; i < PREFERENCES; i++)
    if (strcmp(next.v[i], raw.v[i])) ossys_desktop_wimp_set_option(ossys_wimp(), option(i), next.v[i]);
  current = next;
  return &current;
}

/* At the start nothing was in effect before, and Configure may have stored the preferences with no
   Terminal running to tidy them. What it was last tidied to is told from what is stored: a palette
   is kept only for a custom scheme, and a named scheme keeps no colours of its own. */
static void first_preferences(void) {
  struct preferences before = stored();
  if (*before.v[PALETTE]) set(&before, COLOURS, CUSTOM);
  else {
    if (!scheme_named(before.v[COLOURS])) set(&before, COLOURS, DEFAULT_SCHEME->name);
    set(&before, FOREGROUND, "");
    set(&before, BACKGROUND, "");
  }
  tidy(&before);
}

/* ---- Windows --------------------------------------------------------------------------------- */

/* One open window: its shell (while it runs), how much its text is zoomed, and when a shell that
   was hung up on is to be ended outright (0: it is not). */
struct session { struct session *next; ossys_handle win, shell; uint32_t id, pid; int zoom; double end_at; };
static struct session *sessions;
static ossys_handle procs;
static volatile sig_atomic_t child_ended;

static double now_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return (double)t.tv_sec * 1000.0 + (double)t.tv_nsec / 1e6;
}

static struct session *session_of(uint32_t id) {
  for (struct session *s = sessions; s; s = s->next) if (s->id == id) return s;
  return NULL;
}

/* Makes one window, or (with NULL) every window, look as the preferences in effect say. */
static void apply(struct session *only) {
  for (struct session *s = only ? only : sessions; s; s = only ? NULL : s->next)
    ossys_desktop_window_set_terminal_style(s->win, style_of(&current, s->zoom));
}

/* The window has gone, or its shell has: forgets it. */
static void forget(struct session *gone) {
  for (struct session **at = &sessions; *at; at = &(*at)->next) {
    if (*at != gone) continue;
    *at = gone->next;
    break;
  }
  ossys_drop(gone->shell);
  ossys_desktop_window_close(gone->win);
  ossys_drop(gone->win);
  free(gone);
}

/* The shell's variables: the system's as they are now (the Env module's), and OSSYS_TERMINAL, by which
   /etc/bash.bashrc has bash tell the window which directory it is in at each prompt (for a suspended
   session). With no Env module, the system's alone (none given). */
static ossys_string_string_tuple_list_option_t shell_env(void) {
  static ossys_handle env;
  ossys_string_string_tuple_list_option_t out = { false, { NULL, 0 } };
  ossys_string_string_tuple_list_t all = { NULL, 0 };
  if ((!env && ossys_lookup(OSSYS_SYSTEM_ENV, &env) != 0) || ossys_system_env_all(env, &all) != 0) return out;
  out.some = true;
  out.value.items = ossys_alloc((size_t)(all.len + 1) * sizeof *out.value.items);
  for (uint32_t i = 0; i < all.len; i++) if (strcmp(all.items[i].f0, "OSSYS_TERMINAL")) out.value.items[out.value.len++] = all.items[i];
  out.value.items[out.value.len++] = (ossys_string_string_tuple_t){ "OSSYS_TERMINAL", "1" };
  return out;
}

/* Opens one window (with `tab_of`, as a new tab of that session's window) with a shell in `dir`,
   or in /home if that is not a directory. */
static void open_window(const struct session *tab_of, const char *dir) {
  struct session *s = calloc(1, sizeof *s);
  ossys_handle tty = 0, stdio[3] = { 0, 0, 0 };
  ossys_kernel_error_t why;
  struct stat st;
  if (!s || ossys_desktop_wimp_create_terminal(ossys_wimp(), "Terminal", 80, 24, &s->win, NULL) != 0) {
    fprintf(stderr, "Terminal: could not open a window (%s)\n", s ? ossys_error() : "no memory");
    free(s);
    return;
  }
  /* (At once, before the shell starts: it takes the frame's size, and the shell is told.) */
  if (tab_of) ossys_desktop_window_group_with(s->win, tab_of->id, NULL);
  ossys_desktop_window_id(s->win, &s->id);
  s->next = sessions;
  sessions = s;
  /* (Before anything is written: a new window is as many characters as was asked for, at whatever size they are.) */
  apply(s);
  /* The terminal four times: the shell's input, output and errors, which move to it, and one to say whose keyboard it is. */
  bool have = ossys_desktop_window_terminal(s->win, &tty, NULL) == 0;
  for (int i = 0; have && i < 3; i++) have = ossys_desktop_window_terminal(s->win, &stdio[i], NULL) == 0;
  const char *argv[] = { SHELL };
  if (!have || ossys_kernel_process_start(procs, SHELL, (ossys_string_list_t){ argv, 1 }, shell_env(),
                                          dir && stat(dir, &st) == 0 && S_ISDIR(st.st_mode) ? dir : HOME, (ossys_handle_list_t){ stdio, 3 },
                                          (ossys_kernel_preopen_list_t){ NULL, 0 }, OSSYS_KERNEL_START_OPTIONS_NEW_SESSION, &s->shell, &why) != 0) {
    fprintf(stderr, "Terminal: could not start %s (%s)\n", SHELL, have ? ossys_kernel_error_name(why) : "no terminal");
    /* (Descriptors that did not move to a program are still this one's.) */
    if (!have) for (int i = 0; i < 3; i++) ossys_drop(stdio[i]);
    ossys_drop(tty);
    s->shell = 0;
    forget(s);
    return;
  }
  /* The shell leads a session of its own, and owns the window's keyboard: Ctrl-C and Ctrl-Z go to its process group. */
  ossys_fs_terminal_state_t state;
  ossys_kernel_child_pid(s->shell, &s->pid);
  if (ossys_fs_descriptor_get_terminal(tty, &state, NULL) == 0) {
    state.foreground = s->pid;
    ossys_fs_descriptor_set_terminal(tty, state, NULL);
  }
  ossys_drop(tty);
}

/* A signal to a window's shell: started by this program (its handle), or thawed (its pid alone). */
static void signal_shell(struct session *s, int sig) {
  if (s->shell) ossys_kernel_child_kill(s->shell, (uint32_t)sig, NULL);
  else if (s->pid) kill((pid_t)s->pid, sig);
}

/* The name of the suspended session whose frozen processes `path` is, or NULL if it is not such a file. */
static const char *frozen_session(const char *path) {
  static char name[128];
  size_t n = strlen(path), at = strlen(SNAPSHOTS), tail = strlen(PROCESSES);
  struct stat st;
  if (strncmp(path, SNAPSHOTS, at) || n <= at + tail || strcmp(path + n - tail, PROCESSES) || n - at - tail >= sizeof name) return NULL;
  snprintf(name, sizeof name, "%.*s", (int)(n - at - tail), path + at);
  return !strchr(name, '/') && stat(path, &st) == 0 && S_ISREG(st.st_mode) ? name : NULL;
}

/* A suspended session's Terminal windows, made again as they were with their shells. The Wimp says to
   the Filer what did not come back, and the Filer starts those again. */
static void resume_windows(const char *name) {
  static ossys_handle session;
  ossys_desktop_resumed_terminal_list_t back = { NULL, 0 };
  if ((!session && ossys_lookup(OSSYS_DESKTOP_SESSION, &session) != 0) || ossys_desktop_session_resume_terminals(session, name, &back, NULL) != 0) {
    fprintf(stderr, "Terminal: the session '%s' could not be carried on (%s)\n", name, ossys_error());
    return;
  }
  for (uint32_t i = 0; i < back.len; i++) {
    struct session *s = calloc(1, sizeof *s);
    if (!s) { ossys_drop(back.items[i].window); continue; }
    s->win = back.items[i].window;
    s->pid = back.items[i].shell;
    ossys_desktop_window_id(s->win, &s->id);
    s->next = sessions;
    sessions = s;
    apply(s);
  }
}

/* A window has gone (or is to go). Its terminal has hung up on whatever was in the foreground;
   make sure the shell itself hears too, even if it was stopped. A shell that is busy and not
   listening (a loop that never calls the system) cannot act on a hangup: closing its window
   must still end it, a little later. */
static void hang_up(struct session *s) {
  if (!s->pid || s->end_at) return;
  signal_shell(s, SIGHUP);
  signal_shell(s, SIGCONT);
  s->end_at = now_ms() + GRACE_MS;
}

/* Shells that have ended: their windows close. (Configure, started for the preferences, is this program's child too.) */
static void reap(void) {
  ossys_kernel_wait_status_t ended;
  child_ended = 0;
  while (ossys_kernel_process_wait_for(procs, -1, OSSYS_KERNEL_WAIT_OPTIONS_NOHANG | OSSYS_KERNEL_WAIT_OPTIONS_EXITED, &ended, NULL) == 0 && ended.pid) {
    for (struct session *s = sessions; s; s = s->next) if (s->pid == ended.pid) { forget(s); break; }
  }
}

/* Makes a window's text larger or smaller by `steps` (0: as the preferences have it). */
static void zoom(struct session *s, int steps) {
  long size = font_size(&current), to = size + s->zoom + steps * ZOOM_STEP;
  s->zoom = steps == 0 ? 0 : (int)((to < LEAST_SIZE ? LEAST_SIZE : to > ZOOMED_SIZE ? ZOOMED_SIZE : to) - size);
  apply(s);
}

/* Preferences...: Configure's Terminal section (Configure is started if it is not running). */
static void show_preferences(void) {
  bool taken = false;
  const char *argv[] = { PYTHON, CONFIGURE, SECTION, NULL };
  if (ossys_desktop_wimp_offer_file(ossys_wimp(), SECTION, "configure", &taken) == 0 && taken) return;
  if (ossys_start(argv, HOME, true, NULL) != 0) fprintf(stderr, "Terminal: could not start Configure: %s\n", ossys_error());
}

/* ---- Menus ------------------------------------------------------------------------------------- */

/* What each entry of the menu that is up does, and the window it was shown for. */
enum action { NOTHING, NEW_WINDOW, NEW_TAB, NAME, COPY, PASTE, SELECT_ALL, CLEAR, ZOOM_IN, ZOOM_OUT, ZOOM_RESET, PREFERENCES_BOX, ASK_ANGUS, CLOSE };
static enum action menu[16];
static uint32_t menu_len, menu_for;
/* What was selected in that window when its menu went up (Copy copies it). */
static char *picked;

static ossys_desktop_menu_entry_t *entry(ossys_desktop_menu_entry_t *e, const char *text, enum action does, const char *keys) {
  e[menu_len] = ossys_menu_entry(text);
  e[menu_len].keys = keys;
  menu[menu_len] = does;
  return &e[menu_len++];
}

/* The menu of a terminal window, as LXTerminal's Edit and pop-up menus have it. */
static void window_menu(struct session *s) {
  ossys_desktop_menu_entry_t e[16];
  const char *selected = "", *tabs = "";
  ossys_desktop_window_selected_text(s->win, &selected);
  free(picked);
  picked = strdup(selected ? selected : "");
  menu_len = 0;
  menu_for = s->id;
  entry(e, "New window", NEW_WINDOW, "");
  /* (A tab only where the desktop has them.) */
  if (ossys_desktop_wimp_get_option(ossys_wimp(), "windows.tabs", &tabs) == 0 && !strcmp(tabs, "on")) entry(e, "New tab", NEW_TAB, "Alt-T");
  int32_t name = (int32_t)menu_len;
  entry(e, "Name window", NOTHING, "")->separator = true;
  ossys_desktop_menu_entry_t *field = entry(e, "", NAME, "");
  field->parent = name;
  field->field = (ossys_string_option_t){ true, "" };
  entry(e, "Copy", COPY, "^⇑C")->disabled = !picked || !*picked;
  entry(e, "Paste", PASTE, "^⇑V");
  entry(e, "Select all", SELECT_ALL, "");
  entry(e, "Clear scrollback", CLEAR, "")->separator = true;
  entry(e, "Zoom in", ZOOM_IN, "^⇑+");
  entry(e, "Zoom out", ZOOM_OUT, "^⇑-");
  entry(e, "Zoom reset", ZOOM_RESET, "^⇑0")->separator = true;
  /* (Only while a model is chosen to answer.) */
  if (ossys_angus_answers()) entry(e, "Ask Angus about this", ASK_ANGUS, "");
  entry(e, "Preferences...", PREFERENCES_BOX, "");
  entry(e, "Close window", CLOSE, "^F2");
  ossys_desktop_wimp_show_menu(ossys_wimp(), "Terminal", (ossys_desktop_menu_entry_list_t){ e, menu_len }, NULL);
}

/* The menu of the icon on the icon bar. */
static void icon_menu(void) {
  ossys_desktop_menu_entry_t e[2];
  menu_len = 0;
  entry(e, "New window", NEW_WINDOW, "");
  entry(e, "Preferences...", PREFERENCES_BOX, "");
  ossys_desktop_wimp_show_menu(ossys_wimp(), "Terminal", (ossys_desktop_menu_entry_list_t){ e, menu_len }, NULL);
}

/* What Angus is given of a window with nothing selected: the end of its text, at most so many characters. */
#define SCREEN_MOST 8000

/* Ask Angus about this: what is selected, else the end of what the window shows. Angus shows it, and sends it when the user says (ADR 0188). */
static void ask_angus(struct session *s) {
  bool some = picked && *picked;
  const char *text = picked;
  if (!some && (ossys_desktop_window_shown_text(s->win, SCREEN_MOST, &text, NULL) != 0 || !text)) return;
  if (!ossys_ask_angus(some ? "selection" : "screen", "", text, strlen(text))) fprintf(stderr, "Terminal: this could not be given to Angus.\n");
}

static void act(uint32_t index, const char *typed) {
  enum action what = index < menu_len ? menu[index] : NOTHING;
  struct session *s = session_of(menu_for);
  const char *clip = "";
  char name[128];
  menu_len = 0;
  if (what == NEW_WINDOW) open_window(NULL, HOME);
  else if (what == PREFERENCES_BOX) show_preferences();
  if (!s) return;
  switch (what) {
    case NEW_TAB: open_window(s, HOME); break;
    case NAME: if (*trimmed(typed, name, sizeof name)) ossys_desktop_window_set_title(s->win, name); break;
    case COPY: ossys_desktop_wimp_set_clipboard(ossys_wimp(), picked ? picked : ""); break;
    case PASTE: if (ossys_desktop_wimp_get_clipboard(ossys_wimp(), &clip) == 0) ossys_desktop_window_paste(s->win, clip); break;
    case SELECT_ALL: ossys_desktop_window_select_all(s->win, true); break;
    case CLEAR: ossys_desktop_window_clear_scrollback(s->win); break;
    case ZOOM_IN: zoom(s, 1); break;
    case ZOOM_OUT: zoom(s, -1); break;
    case ZOOM_RESET: zoom(s, 0); break;
    case ASK_ANGUS: ask_angus(s); break;
    case CLOSE: ossys_desktop_window_close(s->win); hang_up(s); break;
    default: break;
  }
}

/* ---- Events ------------------------------------------------------------------------------------ */

static void handle(const ossys_desktop_event_t *e) {
  struct session *s = session_of(e->target);
  struct stat st;
  switch (e->kind) {
    case OSSYS_DESKTOP_EVENT_KIND_ICON_CLICK:
      if (e->button == 2) icon_menu(); else open_window(NULL, HOME);
      break;
    case OSSYS_DESKTOP_EVENT_KIND_WINDOW_CLOSED:
      if (s) hang_up(s);
      break;
    case OSSYS_DESKTOP_EVENT_KIND_WINDOW_MENU:
      if (s) window_menu(s);
      break;
    case OSSYS_DESKTOP_EVENT_KIND_MENU_CHOICE:
      act((uint32_t)e->index, e->text);
      break;
    case OSSYS_DESKTOP_EVENT_KIND_KEY_PRESS:
      /* The keys a terminal window keeps from the program in it. */
      if (!s) break;
      if (!strcmp(e->text, "Ctrl+Shift++")) zoom(s, 1);
      else if (!strcmp(e->text, "Ctrl+Shift+-")) zoom(s, -1);
      else if (!strcmp(e->text, "Ctrl+Shift+0")) zoom(s, 0);
      else if (!strcmp(e->text, "Alt+t")) open_window(s, HOME);
      break;
    case OSSYS_DESKTOP_EVENT_KIND_FILE_OFFERED:
      /* (The event does not say which type: preferences come as Configure's own file, a directory
         is a request for a window there, and a file is one handed over by a save box: not ours.
         A path that has gone is a directory the Filer showed that has since been deleted.) */
      if (!strcmp(e->text, SECTION)) { struct preferences was = current; tidy(&was); apply(NULL); }
      else if (frozen_session(e->text)) resume_windows(frozen_session(e->text));
      else if (stat(e->text, &st) != 0 || S_ISDIR(st.st_mode)) open_window(NULL, e->text);
      break;
    default:
      break;
  }
}

static void on_child(int signal) { (void)signal; child_ended = 1; }

int main(int argc, char **argv) {
  static const char *types[] = { NOTIFY_TYPE, HERE_TYPE };
  const char *dir = argc > 1 ? argv[1] : NULL;
  ossys_handle_list_t icons;
  ossys_handle claim;
  /* The icon, if the system started this program for it (and it is then this program's for as long as it runs). */
  bool service = ossys_desktop_wimp_take_icons(ossys_wimp(), &icons) == 0 && icons.len > 0;
  if (!service) {
    /* Run by hand: a window from the Terminal that is running, if one is. */
    bool taken = false;
    if (ossys_desktop_wimp_offer_file(ossys_wimp(), dir ? dir : HOME, HERE_TYPE, &taken) == 0 && taken) return 0;
  }
  if (ossys_lookup(OSSYS_KERNEL_PROCESS, &procs) != 0) { fprintf(stderr, "Terminal: %s\n", ossys_error()); return 1; }
  /* A shell that ends interrupts the wait for an event. */
  signal(SIGCHLD, on_child);
  first_preferences();
  ossys_desktop_wimp_claim_files(ossys_wimp(), (ossys_string_list_t){ types, 2 }, &claim, NULL);
  /* (A window for each directory it was started with: a resumed session's Terminal windows.) */
  if (dir && frozen_session(dir)) resume_windows(frozen_session(dir));
  else if (dir || !service) open_window(NULL, dir ? dir : HOME);
  for (int i = 2; i < argc; i++) open_window(NULL, argv[i]);
  while (service || sessions) {
    ossys_desktop_event_t e;
    double wait = -1, now = now_ms();
    for (struct session *s = sessions; s; s = s->next) {
      if (!s->end_at) continue;
      /* (Once: whatever it does with it, there is nothing more to send.) */
      if (s->end_at <= now) { signal_shell(s, SIGKILL); s->end_at = 0; }
      else if (wait < 0 || s->end_at - now < wait) wait = s->end_at - now;
    }
    if (child_ended) { reap(); continue; }
    ossys_wimp_poll(wait < 0 ? -1 : (int32_t)wait + 1, &e);
    if (e.kind != OSSYS_DESKTOP_EVENT_KIND_NONE) handle(&e);
  }
  return 0;
}
