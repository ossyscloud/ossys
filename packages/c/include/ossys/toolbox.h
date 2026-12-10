/* ossys/toolbox.h: the Toolbox for desktop programs in C, as ossys.toolbox is for Python
   (packages/python/ossys/toolbox.py, which describes the Res file and its classes) and "ossys/toolbox" for
   QuickJS. An application's windows, menus and standard boxes are objects in its Res file, made by name;
   what happens to them comes back as events named by the file. In packages/c/toolbox.c.

       ossys_toolbox *tb = ossys_toolbox_load(NULL);          // $APP/Res; "auto" objects are made now
       ossys_toolbox_entry(tb, "menu", "seconds", "ticked", seconds ? "on" : "off");
       for (;;) {
         ossys_toolbox_event_t e;
         ossys_toolbox_poll(tb, -1, &e);
         if (!*e.name) { ... e.wimp: a desktop event of the program's own ... }
         else if (!strcmp(e.name, "quit")) break;
         else if (!strcmp(e.name, "new.ok.clicked")) make(ossys_template_get(e.window, "width"));
       }

   Strings handed back last until the next event, as the Wimp's do. */
#ifndef OSSYS_TOOLBOX_H
#define OSSYS_TOOLBOX_H
#include "templates.h"

typedef struct ossys_toolbox ossys_toolbox;

/* A Res file (path NULL: $APP/Res), its "auto" objects made; NULL (ossys_templates_error says why) if it cannot be
   read or is not one. */
ossys_toolbox *ossys_toolbox_load(const char *path);
/* The same from text; Templates files it includes, and !Info, are looked for in `directory`. */
ossys_toolbox *ossys_toolbox_parse(const char *text, const char *directory);
void ossys_toolbox_free(ossys_toolbox *tb);
/* An object's class ("Window", "Menu", "ProgInfo", "SaveAs", "FileInfo", "Quit", "DCS", "Iconbar"), NULL if none. */
const char *ossys_toolbox_class(const ossys_toolbox *tb, const char *name);
/* The application's name: its ProgInfo's, its !Info's, else its directory's without the "!". */
const char *ossys_toolbox_app(const ossys_toolbox *tb);

/* Makes an object: a Window anew each time (returned), an Iconbar's icon (ossys_toolbox_icon); any other is shown. */
ossys_template_window *ossys_toolbox_create(ossys_toolbox *tb, const char *name, const char *title, const ossys_template_place_t *place);
/* Shows an object: a Window or a ProgInfo or FileInfo as a window (one, raised if open), a SaveAs's save box, a Quit
   or DCS box, a Menu, or an Iconbar's icon. -1 if it could not. */
int ossys_toolbox_show(ossys_toolbox *tb, const char *name, const ossys_template_place_t *place);
/* Takes it away: the window shown of it, its save boxes, its icon. */
void ossys_toolbox_hide(ossys_toolbox *tb, const char *name);
/* An icon handed to the program (ossys_desktop_wimp_take_icons: a service's) as the Iconbar object `name`'s, so that
   its clicks, menu and drops are the Toolbox's as if the Toolbox had made it. */
void ossys_toolbox_take_icon(ossys_toolbox *tb, const char *name, ossys_handle icon);
/* Closes one window the Toolbox made (of create(), which makes a Window anew each time) and lets it go. */
void ossys_toolbox_close(ossys_toolbox *tb, ossys_template_window *w);
/* The window made of an object (by show, or the first by create) that is open; NULL if none. */
ossys_template_window *ossys_toolbox_window(ossys_toolbox *tb, const char *name);
/* An Iconbar object's icon or applet once made (0 if not), and its id. */
ossys_handle ossys_toolbox_icon(ossys_toolbox *tb, const char *name, uint32_t *id);
/* A message in a box, "Message from <the application>". */
void ossys_toolbox_say(ossys_toolbox *tb, const char *message);

/* An object's property as text ("" if none), and setting one (a SaveAs's file or path, a FileInfo's modified, an
   Iconbar's text or width...: flags as "on" or "off", numbers as digits). -1 if there is no such object. */
const char *ossys_toolbox_get(ossys_toolbox *tb, const char *name, const char *key);
int ossys_toolbox_set(ossys_toolbox *tb, const char *name, const char *key, const char *value);
/* Sets a Menu entry's property: text, ticked, greyed, keys, field, separator, submenu. -1 if there is no such entry. */
int ossys_toolbox_entry(ossys_toolbox *tb, const char *menu, const char *entry, const char *key, const char *value);
/* Replaces a Menu's entries with n made from names and texts, each reporting `event` (NULL: "<menu>.<name>.chosen"),
   for a list that changes (folders, files). -1 if there is no such Menu. */
int ossys_toolbox_set_entries(ossys_toolbox *tb, const char *menu, const char *const names[], const char *const texts[], unsigned n, const char *event);
/* One entry of a menu made at run time: `parent` is the place in the list of the entry that holds it (an earlier one), -1
   for the menu's top. An entry that holds others leads to them as a submenu. */
typedef struct { const char *name, *text, *event; int parent; bool ticked, greyed, separator; } ossys_toolbox_entry_t;
/* Replaces a Menu's entries with a tree of n (folders in folders). A choice of an entry held by another is reported with
   its path as the component ("<entry>/<entry>", names from the top: names should hold no "/"), named by its event or
   "<menu>.<path>.chosen". -1 if there is no such Menu. */
int ossys_toolbox_set_entry_tree(ossys_toolbox *tb, const char *menu, const ossys_toolbox_entry_t *entries, unsigned n);
/* The menu button in window `window` (its id: any of the program's windows) shows the Menu `menu`. */
void ossys_toolbox_attach_menu(ossys_toolbox *tb, uint32_t window, const char *menu);
/* Shows a Menu where the menu button was last pressed, with its submenus and boxes (`window`: the one it is for, or 0). */
int ossys_toolbox_show_menu(ossys_toolbox *tb, const char *menu, uint32_t window);
/* Whether a window holds unsaved work: closing it then asks (the DCS `dcs`, NULL: the file's first), and so does
   ending the session or a Quit entry (the file's Quit, whose message is by default "<n> files modified"). Its title
   (one the Toolbox made, or set by ossys_toolbox_set_title) starts with "* " while it does. */
void ossys_toolbox_set_modified(ossys_toolbox *tb, ossys_handle window, bool modified, const char *dcs);
/* Shows a Quit or DCS box for the window `window` (its id, or 0), saying `message` (NULL: the object's own, or the
   default): what it is asked about. The answer ("<name>.discard", ".save", ".cancel"; a Quit's ".quit") has `why` as
   its value (NULL: ""), so the program knows which of its actions it belongs to. Either is titled "Message from
   <the application>" unless the file gives a title. -1 if `name` is neither. */
int ossys_toolbox_ask(ossys_toolbox *tb, const char *name, uint32_t window, const char *message, const char *why);
/* Sets a window's title, kept with "* " in front while the window is modified. */
void ossys_toolbox_set_title(ossys_toolbox *tb, ossys_handle window, const char *title);

typedef struct {
  /* The event's name, as the file says ("event") or by default "<object>.<gadget>.clicked", ".changed",
     "<object>.closed", "<menu>.<entry>.chosen", "<icon>.select", "<icon>.menu", "<icon>.dropped", "<saveas>.save",
     "<quit>.quit|save|cancel", "<dcs>.discard|save|cancel"; "" for a desktop event that is the program's own. */
  const char *name;
  const char *object;
  /* The gadget or entry ("" if none); for an entry held by another, its path ("<entry>/<entry>"). */
  const char *component;
  /* A gadget's value, what was typed in a menu's field, the path to save to, the paths dropped, "menu" or "shutdown"
     for a Quit, "close" (the window's close tool) or "menu" for a DCS, or the `why` given to ossys_toolbox_ask. */
  const char *value;
  /* A Window object's window; and the id of the window it is about (a DCS's, a menu's), or 0. */
  ossys_template_window *window;
  uint32_t window_id;
  /* The desktop's event. */
  ossys_desktop_event_t wimp;
} ossys_toolbox_event_t;

/* A desktop event as the Toolbox has it: true with the event in `out` (name "" for one that is not the Toolbox's),
   false when the Toolbox has dealt with it itself (a menu shown, a box answered, a value refused). */
bool ossys_toolbox_event(ossys_toolbox *tb, const ossys_desktop_event_t *e, ossys_toolbox_event_t *out);
/* The next event for the program, waiting up to timeout_ms (-1: as long as it takes; name "" and wimp.kind none if
   the time ran out). */
void ossys_toolbox_poll(ossys_toolbox *tb, int32_t timeout_ms, ossys_toolbox_event_t *out);

#endif
