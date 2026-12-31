/* ossys/wimp.h: the little a desktop program in C needs beside ossys/abi.h, as ossys.wimp is
   for Python and "ossys/wimp" for TypeScript. Windows, icons and menus are the interface
   ossys:desktop/wimp itself: ossys_desktop_wimp_*(ossys_wimp(), ...) and
   ossys_desktop_window_*(window, ...). In packages/c/wimp.c.

       #include <ossys/wimp.h>

       ossys_handle win;
       ossys_desktop_wimp_create_text(ossys_wimp(), "Notes", &win, NULL);
       for (;;) {
         ossys_desktop_event_t e;
         ossys_wimp_poll(-1, &e);                 // waits for something to happen
         if (e.kind == OSSYS_DESKTOP_EVENT_KIND_WINDOW_CLOSED) break;
       }

   The desktop never waits for a program: a program hears what happened when it next polls. */
#ifndef OSSYS_WIMP_H
#define OSSYS_WIMP_H
#include "abi.h"

/* The Wimp's interface, looked up when first wanted. The program ends, saying so, if there is no desktop. */
ossys_handle ossys_wimp(void);
/* The next event, waiting up to timeout_ms for one (-1: as long as it takes). Its kind is
   "none" if the time ran out or a signal arrived first. Everything earlier calls returned is let
   go first (ossys_release): the event's text lasts until the next poll. */
void ossys_wimp_poll(int32_t timeout_ms, ossys_desktop_event_t *event);
/* As ossys_wimp_poll, but also waiting for a descriptor (a watcher on files, a pipe, a socket) to
   have something to read: true if it has (the event's kind is then "none"). */
bool ossys_wimp_poll_or(ossys_handle readable, int32_t timeout_ms, ossys_desktop_event_t *event);
/* A menu entry with nothing set but its text; change what differs (parent, keys, disabled, ...). */
ossys_desktop_menu_entry_t ossys_menu_entry(const char *text);
/* A table row: a label with a value, a bar (0 to 100, -1 for none) and a short extra value; or a heading. */
ossys_desktop_row_t ossys_row(const char *label, const char *value, int32_t bar, const char *extra);
ossys_desktop_row_t ossys_heading(const char *label, const char *extra);
/* Asks the user for a file of OSSys's own in the system's chooser (desktop 0.39.0): `title` says what for ("" or NULL:
   "a file"), `start` the directory it opens at (NULL: home), `types` the extensions shown, with commas ("ssd,dsd"; NULL:
   every file). The answer is an event of kind FILE_CHOSEN whose target is *id: its text the paths, one to a line, and
   its index how many (0: cancelled). The request is open while its handle is held (drop it with ossys_drop once the
   answer has come; dropping it sooner withdraws it). 0 if there is no chooser, or this program has one open already. */
ossys_handle ossys_choose_file(const char *title, const char *start, const char *types, bool several, bool directory, uint32_t *id);
/* Ask Angus (ADR 0188). Whether a model is chosen, so that an "Ask Angus" entry can do something: with none, a menu is without it. */
bool ossys_angus_answers(void);
/* Gives Angus something for the user's next question, starting it if need be: `about` is "selection", "document", "output", "screen" or
   "files" (paths, each ended by a NUL), `name` what it is of. Only for what the user has just pressed. Angus shows it, and sends it
   only when the user presses Return there. Of more than 256 KB the beginning goes. False if it could not be given. */
bool ossys_ask_angus(const char *about, const char *name, const char *data, size_t len);
/* The same, where the program would take an answer back (ADR 0189): `reply` is its own word for where that goes. When the user presses Put in, a
   handed event comes, and ossys_desktop_wimp_take_handed gives the text, with "reply" as its about and that word as its name. NULL: it takes none. */
bool ossys_ask_angus_for(const char *about, const char *name, const char *data, size_t len, const char *reply);

#endif
