/* !Filer: directory windows. Its Files icon on the icon bar opens the home directory. (Apps, which
   opens /apps, the read-only directory of bundled applications, is an application of its own,
   /apps/Utilities/!Apps, whose !Run runs this program for /apps: see main.) Any icon of the Filer's opens
   the directory the icon bar's layout gives it, which its menu's Set directory... changes, and the
   layout may list more of them (an application's directory dropped on the bar while it is being
   edited adds one, Home): see the icon bar in ops.c.

   As on RISC OS:
   - An application is a directory whose name starts with "!". A double-click runs the !Run.py
     (Python), !Run.js (TypeScript, on /bin/qjs) or !Run (a compiled program, or a script that
     runs the application's !RunImage) inside it; with Shift it is opened as a directory. Before the Filer first shows an application it acts on
     its !Boot file, a shell script of `filer` commands with $APP standing for the application's
     directory (desk.c). That is how an application gives its icon and says which
     file types it opens (the bundled applications' icons, but the games', are in the system's
     icon set instead):
         filer sprites "$APP/!Sprites"
         filer type txt "$APP/!Run"
     When a directory is opened, the !Boot of every application in it is acted on before the
     window appears; those of the applications in /apps, and in its plain directories (Games,
     Internet, Office, Programming, Utilities), when the Filer starts, a directory at a time
     between events: a window asked for meanwhile appears at once, and is shown again when
     they are all set up (setup_next).
   - A double-click on a file runs it by type: the file's extension picks the run action in the
     Filer's own table, a program to run with the file as its argument. A program that
     is already running and has claimed the type is handed the file instead. A Python program
     (.py) is run by Python, and a JavaScript one (.js, .mjs, .cjs) by node, each with a console window that appears if it prints anything. With
     Shift, any file is opened as text.
   - The menu button gives a menu, for the icon under it or for the selection (Ctrl-click adds
     to a selection). Dragging icons to another viewer copies them; with Shift it moves them.
   - Dragging an icon to the backdrop pins it to the pinboard, where a double-click opens it.

   The Filer is a service the system starts once the desktop has been shown
   (/sys/services/filer.json). Its two icons are on the bar from the first
   screen, the system's until this program takes them; a click that comes before then starts it
   there and then. Its manifest grants it the services administration interface: with that it
   starts and stops the icon bar's applets, starts the Terminal for "Open terminal here", and
   does the trusted commands an application's !Boot may hold (filer grant, filer service). Which
   !Boot may hold them is decided here (see `trusted` in ops.c).

   Run by hand (a double-click on !Filer, or `/apps/!Filer/!Run [directory]`, a plain !Run that execs this, !RunImage), it asks the running
   Filer to show the directory (/home if none is given) over the `filer` command's socket ("open"),
   starts the service with the directory if there is none, and leaves.

   filer.h says which file holds what. */
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stddef.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>
#include "filer.h"

static volatile sig_atomic_t child_ended;

/* Directories to show again in a while (a save box's file, once its program has written it). */
static struct { double at; char *path; } later[16];
static int later_len;

void refresh_later(const char *path, int ms) {
  if (later_len == (int)COUNT(later)) return;
  later[later_len].at = now_ms() + ms;
  later[later_len++].path = keep(path);
}

/* One event, handed to whoever owns what it is about. */
static void dispatch(const event_t *got) {
  /* (Its text is kept for as long as it is being dealt with: an operation that takes a while looks for further events meanwhile.) */
  char *words = keep(got->text);
  event_t e = *got;
  e.text = words;
  if (e.kind == EVENT(OPTION_CHANGED)) {
    /* (Every option is watched, for the user's Choices: home.c.) */
    if (!strcmp(e.text, "system.home") || !strcmp(e.text, "system.folders")) view_mounts_changed();
    if (!strcmp(e.text, "system.folders")) pins_look();
    if (!strcmp(e.text, "system.home")) { desk_home_changed(); home_comforts(); }
    /* (A session being suspended: its snapshot, to keep. session.c) */
    else if (!strcmp(e.text, "system.suspend")) session_suspend();
    /* (Checkpoints timed, or not, as Configure's Checkpointing now says.) */
    else if (!strcmp(e.text, "sessions.checkpoint")) session_every();
    /* (A phone's page left, or seen again.) */
    else if (!strcmp(e.text, "system.away")) session_away();
    /* (The page's answer to the sessions it was offered: session.c.) */
    else if (!strcmp(e.text, "system.session-chosen")) session_choice();
    else if (!strcmp(e.text, "iconbar.layout")) keep_bar();
    else if (!strcmp(e.text, PINS)) pins_read();
    home_option_changed(e.text);
    view_option_changed(e.text);
  }
  else if (e.kind == EVENT(QUIT_REQUEST)) {
    /* The session ends: the Choices that wait are written first. */
    home_quitting();
    ossys_desktop_wimp_answer_quit(ossys_wimp(), true);
  }
  else if (e.kind == EVENT(BAR_MENU)) bar_menu();
  else if (e.kind == EVENT(BAR_EDIT)) bar_drop(&e);
  else if (e.kind == EVENT(ICON_CLICK)) bar_click(&e);
  else if (e.kind == EVENT(CLIPBOARD_CHANGED)) view_clipboard_changed();
  else {
    if (e.kind == EVENT(WINDOW_CLOSED)) { view_closed(e.target); desk_closed(e.target); }
    /* Whatever the desktop's own windows and the operations own, then the viewers. */
    if (!chooser_handle(&e) && !desk_handle(&e) && !home_handle(&e) && !ops_handle(&e)) view_handle(&e);
  }
  free(words);
}

/* Waits up to `ms` for an event and handles it, then any others waiting: for an operation that has asked the user something. */
void pump_wait(int32_t ms) {
  event_t e;
  ossys_wimp_poll(ms, &e);
  if (e.kind != EVENT(NONE)) dispatch(&e);
  pump();
}

void pump(void) {
  for (;;) {
    event_t e;
    ossys_wimp_poll(0, &e);
    if (e.kind == EVENT(NONE)) return;
    dispatch(&e);
  }
}

/* Waits for an event (up to `wait` ms; -1: as long as it takes) or for one of some descriptors
   to have something to read. Gives 0 for an event (its kind "none" if it could not be read), the
   descriptor's place among them counted from 1, or -1 if the time ran out or a signal came. */
static int wait_for(const ossys_handle readable[], int n, int32_t wait, event_t *e) {
  ossys_handle wimp = ossys_wimp();
  ossys_release();
  *e = (event_t){ .kind = EVENT(NONE), .index = -1, .text = "" };
  ossys_together_begin();
  ossys_desktop_wimp_poll(wimp, -1, NULL, NULL);
  for (int i = 0; i < n; i++) ossys_fs_descriptor_wait_readable(readable[i], -1, NULL, NULL);
  int which = ossys_first_send(wait);
  if (which == 0 && ossys_desktop_wimp_poll(wimp, -1, e, NULL) != 0) *e = (event_t){ .kind = EVENT(NONE), .index = -1, .text = "" };
  ossys_together_end();
  return which;
}

static void on_child(int signal_) { (void)signal_; child_ended = 1; }

/* Run by hand: asks the running Filer to show a directory, over the socket the `filer` command
   speaks to (desk.c); or, with `menu` (the application whose icon it is), to give that icon's menu for it. True if it did. */
static bool ask_open(const char *dir, const char *menu) {
  static const char SOCKET[] = "ossys-filer";
  struct sockaddr_un name = { .sun_family = AF_UNIX };
  char line[4200], reply[8] = { 0 };
  int len = menu ? snprintf(line, sizeof line, "-\tmenu\t%s\t%s\n", menu, dir) : snprintf(line, sizeof line, "-\topen\t%s\n", dir), fd;
  if (len <= 0 || (size_t)len >= sizeof line || strpbrk(dir, "\t\n") || (menu && strpbrk(menu, "\t\n"))) return false;
  memcpy(name.sun_path + 1, SOCKET, sizeof SOCKET - 1);
  if ((fd = socket(AF_UNIX, SOCK_STREAM, 0)) < 0) return false;
  bool ok = connect(fd, (struct sockaddr *)&name, (socklen_t)(offsetof(struct sockaddr_un, sun_path) + sizeof SOCKET)) == 0 && write(fd, line, (size_t)len) == len
    && read(fd, reply, sizeof reply - 1) > 0;
  close(fd);
  if (ok && strncmp(reply, "ok", 2)) say("'%s' is not a directory", dir);
  return ok;
}

/* The set-up at the start, a step at a time between events (setup_next), so that a viewer asked for meanwhile is shown
   at once; anything that needs the set-up done calls setup_finish. The steps are in the order the set-up was always
   done in: the bundled applications, then the icon bar, the personalities and the user's /home/!Boot. */
static struct entries setup_apps;
static int setup_step, setup_pass, setup_at;
static bool setup_done, setup_busy;

bool setup_pending(void) { return !setup_done; }

/* One step: true if there is more to do. */
static bool setup_next(void) {
  setup_busy = true;
  if (setup_step == 0) {
    /* The bundled applications are set up at the start, as RISC OS booted those in ROM. */
    if (!list_shown(APPS, &setup_apps)) setup_apps = (struct entries){ NULL, 0 };
    else boot_apps_in(APPS, &setup_apps);
    setup_step = 1;
  } else if (setup_step == 1) {
    /* And those in the plain directories of Apps (Games, Internet, Office, Programming, Utilities), so that their
       file types, sprites and services are there from the start too, as if they were in Apps itself. Only one level
       down, a directory a step. Utilities first: it holds the system's own (Apps, the task manager, the applets), which
       were at the top of Apps until 5 Dec 2026. */
    bool did = false;
    while (!did && setup_pass < 2) {
      if (setup_at >= setup_apps.len) { setup_pass++; setup_at = 0; continue; }
      const struct entry *in = &setup_apps.items[setup_at++];
      struct entries inner;
      if (!in->directory || in->name[0] == '!' || (strcmp(in->name, "Utilities") == 0) != (setup_pass == 0)) continue;
      char *sub = keep(join(APPS, in->name));
      if (list_shown(sub, &inner)) { boot_apps_in(sub, &inner); entries_free(&inner); }
      free(sub);
      did = true;
      /* (The bar's applets as soon as their services are declared, which Utilities' are now: the directories still to
         come, more of them with each optional component, do not hold them back. ops.c.) */
      if (setup_pass == 0) start_bar_applets();
    }
    if (!did) { entries_free(&setup_apps); setup_step = 2; }
  } else {
    /* What the icon bar's layout asks of a program, now and whenever the layout changes: the
       applets it lists started, a launcher for each application no service speaks for. (Every option
       is watched: how /home stands is acted on, and any stored option is kept in the user's Choices, home.c.) */
    static const char *watched[] = { "*" };
    ossys_handle layout;
    ossys_desktop_wimp_watch_options(ossys_wimp(), (ossys_string_list_t){ watched, 1 }, &layout, NULL);
    keep_bar();
    /* What each personality does at the desktop's start (RISC OS's file-type sprites), before the user's own !Boot, which may override it. */
    personalities_start();
    desk_home_changed();
    setup_done = true;
    home_comforts();
  }
  setup_busy = false;
  if (setup_done) view_set_up();
  return !setup_done;
}

void setup_finish(void) {
  if (setup_busy) return;
  while (!setup_done && setup_next()) {}
}

int main(int argc, char **argv) {
  ossys_handle_list_t icons = { NULL, 0 };
  /* (Where programs of the system keep scratch too large for /run, confined ones not seeing it: made here so that a !Run of the plain form may name a log in it. ADR 0178.) */
  mkdir("/tmp/.ossys", 0700);
  if (ossys_lookup(OSSYS_SYSTEM_SERVICE_ADMIN, &admin) != 0) { say("not granted the services administration interface (%s)", ossys_error()); return 1; }
  /* The icon, Files, which the system has shown since the first screen and now hands over (the
     answer waits for the handing over, if the system has promised it: icon.promise). Run as
     another application's service (!Apps's !Run is `exec /apps/!Filer/!RunImage /apps`), the icons
     handed to this process are that service's, which it has only to see which button woke it:
     they go back to the service when this ends. Which service this process is, the list of
     services says once the icons have come (they are handed over after its pid is known). */
  const char *menu = NULL;
  bool for_other = false, the_service = false;
  if (ossys_desktop_wimp_take_icons(ossys_wimp(), &icons) != 0) icons.len = 0;
  ossys_system_service_info_list_t declared = { NULL, 0 };
  /* (Asked whatever came: the Filer service is the Filer even if its icon did not come, and is
     never taken for a run by hand, which would ask a Filer to show /home that nobody asked for.) */
  if (ossys_lookup(OSSYS_SYSTEM_SERVICES, &services) == 0 && ossys_system_services_list(services, &declared) == 0) {
    for (uint32_t i = 0; i < declared.len; i++) {
      const ossys_system_service_info_t *s = &declared.items[i];
      if (s->pid != (uint32_t)getpid()) continue;
      if (!strcmp(s->name, "Filer")) { the_service = true; continue; }
      if (icons.len < 1) continue;
      for_other = true;
      /* (The application whose icon it is: the directory of the service's program.) */
      size_t dir = strcspn(s->program, " ");
      while (dir > 0 && s->program[dir - 1] != '/') dir--;
      if (dir > 1) menu = keepf("%.*s", (int)(dir - 1), s->program);
    }
  }
  if (for_other) {
    event_t woke;
    if (ossys_desktop_wimp_poll(ossys_wimp(), 0, &woke, NULL) != 0 || woke.button != 2) menu = NULL;
  }
  if (for_other || (icons.len < 1 && !the_service)) {
    /* Run by hand: a viewer from the Filer that is running (or the menu of the icon that woke
       this); if there is none, the service is started to show it (while it is starting, it is
       asked again until it listens). */
    const char *dir = argc > 1 ? argv[1] : HOME;
    if (ask_open(dir, menu) || ossys_system_service_admin_start_with(admin, "Filer", (ossys_string_list_t){ &dir, 1 }, NULL) == 0) return 0;
    for (int i = 0; i < 60; i++) { usleep(50000); if (ask_open(dir, menu)) return 0; }
    say("the Filer is not running and could not be started");
    return 1;
  }
  /* (The icons are this program's for as long as it runs: their handles are never let go.) */
  uint32_t files_id = 0;
  if (icons.len > 0) ossys_desktop_icon_id(icons.items[0], &files_id);
  else say("its icon was not handed over: running without it");
  bar_places(files_id);
  if (ossys_lookup(OSSYS_FS_FILESWITCH, &fs) || ossys_fs_fileswitch_root(fs, &fs_root, NULL) || ossys_lookup(OSSYS_KERNEL_PROCESS, &procs) || ossys_lookup(OSSYS_KERNEL_MODULES, &modules)
      || ossys_lookup(OSSYS_SYSTEM_ENV, &env) || ossys_lookup(OSSYS_SYSTEM_SERVICES, &services)) { say("%s", ossys_error()); return 1; }
  /* A program that ends interrupts the wait for an event. */
  signal(SIGCHLD, on_child);
  /* (Before the user can start anything: the numbers of what is started from here on are this run's own.) */
  session_pids();
  start_pinboard();
  /* The `filer` command is listened for (desk.c). */
  desk_listen();
  keep_bar_places();
  /* Started by hand for a directory (the service having been asked to start with it): shown at once, as the set-up goes on. */
  if (argc > 1 && *argv[1] == '/') view_open(argv[1]);

  for (;;) {
    event_t e;
    double now = now_ms(), next = view_due(), home = home_due(), kept = session_due(), preview = chooser_due();
    if (home >= 0 && home <= now) { home_tick(); continue; }
    if (kept >= 0 && kept <= now) { session_tick(); continue; }
    if (preview >= 0 && preview <= now) { chooser_tick(); continue; }
    if (preview >= 0 && (next < 0 || preview < next)) next = preview;
    if (home >= 0 && (next < 0 || home < next)) next = home;
    if (kept >= 0 && (next < 0 || kept < next)) next = kept;
    for (int i = 0; i < later_len; i++) {
      if (later[i].at > now) { if (next < 0 || later[i].at < next) next = later[i].at; continue; }
      char *path = later[i].path;
      later[i--] = later[--later_len];
      view_changed(path);
      free(path);
    }
    if (next >= 0 && next <= now) { view_show_due(); continue; }
    if (child_ended) { child_ended = 0; reap(); continue; }
    /* With thumbnails to make, or the set-up not yet done, events are looked for and not waited for. */
    bool work = !setup_done || view_has_work();
    int32_t wait = next < 0 ? -1 : (int32_t)(next - now) + 1;
    /* Beside events: the watcher on what viewers show, and whoever is speaking to the `filer` command's socket. */
    ossys_handle others[12];
    int watching = view_watcher() && !work ? 1 : 0;
    if (watching) others[0] = view_watcher();
    int n = watching + desk_waits(others + watching, (int)COUNT(others) - watching);
    int which = -1;
    if (work) { ossys_wimp_poll(0, &e); desk_serve(); }
    else which = wait_for(others, n, wait, &e);
    if (which == 1 && watching) view_changes();
    else if (which > 0) desk_serve();
    if (e.kind != EVENT(NONE)) dispatch(&e);
    else if (!setup_done) setup_next();
    else if (work) view_work();
  }
}
