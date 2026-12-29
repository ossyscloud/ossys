/* !Welcome: a few words for someone new to OSSys, in a window of its own.

       /apps/Utilities/!Welcome/!Run        (or Welcome... on the OSSys icon's menu)

   The Filer runs it once, at the first start (after the desktop is up, home.c in !Filer), unless the stored option
   welcome.seen is "on", which this sets as soon as its window is shown: so it never comes back unasked, in this browser
   or, once /home is the user's storage (the option is kept in Desktop.json), in any other. It is an ordinary window
   that blocks nothing: close it, or leave it. Storage... opens Configure's Storage section. Run again while it is up,
   it brings its window to the front (the pseudo-type welcome-window, claimed while it runs).

   This is the application's program, its !RunImage: its !Run is the plain script that runs it. */
#include <spawn.h>
#include <stdio.h>
#include <string.h>
#include <ossys/wimp.h>

#define COUNT(a) (sizeof(a) / sizeof((a)[0]))

/* What the window says: a heading, then its words (a heading of NULL: a paragraph with OSSys's mark beside it). */
static const char *const WORDS[][2] = {
  { NULL, "OSSys is a small operating system that runs in this browser tab: a desktop in the manner of RISC OS, with POSIX "
          "programs, a shell and Python underneath. A few things to know:" },
  { "The mouse", "The left button selects, opens (double-click) and drags. The right button (or the middle one) is the menu button: "
                 "press it over anything, a window, an icon, the backdrop, for that thing's menu. There is no third button; "
                 "Ctrl-click adds to a selection." },
  { "With a finger", "A tap selects, a double tap opens, and holding is the menu button. On a phone each window fills the screen: the button "
                     "in its title bar lists the others." },
  { "The icon bar", "Along the foot of the screen. On its left, Files, Apps and Terminal; running applications put their icons on "
                    "its right. The OSSys icon at the far right lists the tasks running; its menu has Configure..., Welcome... "
                    "(this window again), Restart and Shutdown." },
  { "Your files", "Files opens /home in the Filer: double-click a directory to open it, drag icons to copy them (Shift-drag moves). "
                  "Until /home is connected to your own storage it is kept in memory, and a reload of the page empties it: "
                  "choose Dropbox or a folder on this computer in Configure's Storage section (the button below) to keep your files." },
  { "Applications and the Terminal", "Apps holds the applications: Edit, Paint, Draw, the games and more, in its directories. "
                                     "Double-click one to run it. Terminal opens bash, with the usual commands, Python, git and more." },
  { "Help", "Help, in Apps, says what is under the pointer as you move it. This window comes back from Welcome... on the OSSys "
            "icon's menu." },
};

/* Configure's Storage section: offered to a Configure that is running, else Configure started with it. */
static void storage(void) {
  bool taken = false;
  if (ossys_desktop_wimp_offer_file(ossys_wimp(), "Storage", "configure", &taken) == 0 && taken) return;
  extern char **environ;
  char *argv[] = { "/bin/python", "/apps/!Configure/!RunImage.py", "Storage", NULL };
  pid_t pid;
  if (posix_spawn(&pid, argv[0], NULL, NULL, argv, environ) == 0) ossys_desktop_wimp_starting(ossys_wimp(), (uint32_t)pid);
}

int main(void) {
  static const char *types[] = { "welcome-window" };
  bool taken = false;
  /* (One Welcome at a time: run again, the one running comes to the front.) */
  if (ossys_desktop_wimp_offer_file(ossys_wimp(), "", types[0], &taken) == 0 && taken) return 0;
  ossys_handle claim, form;
  ossys_desktop_wimp_claim_files(ossys_wimp(), (ossys_string_list_t){ types, 1 }, &claim, NULL);
  static const char *wrap[] = { "wrap" }, *mark[] = { "wrap", "ossys_logo" }, *none[1];
  ossys_desktop_control_t c[2 * COUNT(WORDS) + 2];
  uint32_t n = 0;
  for (size_t i = 0; i < COUNT(WORDS); i++) {
    if (WORDS[i][0]) c[n++] = (ossys_desktop_control_t){ OSSYS_DESKTOP_CONTROL_KIND_HEADING, "", WORDS[i][0], "", { none, 0 } };
    c[n++] = (ossys_desktop_control_t){ OSSYS_DESKTOP_CONTROL_KIND_LABEL, "", WORDS[i][1], "", WORDS[i][0] ? (ossys_string_list_t){ wrap, 1 } : (ossys_string_list_t){ mark, 2 } };
  }
  c[n++] = (ossys_desktop_control_t){ OSSYS_DESKTOP_CONTROL_KIND_BUTTON, "storage", "Storage...", "", { none, 0 } };
  c[n++] = (ossys_desktop_control_t){ OSSYS_DESKTOP_CONTROL_KIND_BUTTON, "ok", "OK", "", { none, 0 } };
  uint32_t id = 0;
  if (ossys_desktop_wimp_create_form(ossys_wimp(), "Welcome to OSSys", (ossys_desktop_control_list_t){ c, n }, &form, NULL) != 0 || ossys_desktop_window_id(form, &id) != 0) {
    fprintf(stderr, "Welcome: %s\n", ossys_error());
    return 1;
  }
  /* Shown once: from now on it comes only when asked for. */
  ossys_desktop_wimp_set_option(ossys_wimp(), "welcome.seen", "on");
  for (;;) {
    ossys_desktop_event_t e;
    ossys_wimp_poll(-1, &e);
    if (e.kind == OSSYS_DESKTOP_EVENT_KIND_FILE_OFFERED) ossys_desktop_window_raise(form);
    else if (e.kind == OSSYS_DESKTOP_EVENT_KIND_FORM_BUTTON && e.target == id && !strcmp(e.text, "storage")) storage();
    else if ((e.kind == OSSYS_DESKTOP_EVENT_KIND_FORM_BUTTON && e.target == id && !strcmp(e.text, "ok")) || (e.kind == OSSYS_DESKTOP_EVENT_KIND_WINDOW_CLOSED && e.target == id)) return 0;
    else if (e.kind == OSSYS_DESKTOP_EVENT_KIND_QUIT_REQUEST) { ossys_desktop_wimp_answer_quit(ossys_wimp(), true); return 0; }
  }
}
