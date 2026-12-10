/* ossys/templates.h: window templates for desktop programs in C, as
   ossys.templates is for Python and "ossys/templates" for QuickJS. A Templates file (JSON, made
   with !WinEd) holds named windows; a program loads it, makes a window by name, reads and sets its
   gadgets' values by name, and hears events naming the gadget. In packages/c/templates.c.

       ossys_templates *t = ossys_templates_load("/apps/!Mine/Templates");
       ossys_template_window *w = ossys_template_create(t, "main", NULL);
       ossys_template_set(w, "host", "example.org");
       for (;;) {
         ossys_desktop_event_t e;
         ossys_template_event_t te;
         ossys_wimp_poll(-1, &e);
         if (!ossys_template_event(&e, &te)) continue;      // not about a template's window
         if (te.kind == OSSYS_TEMPLATE_CLICKED && !strcmp(te.gadget, "ok")) puts(ossys_template_get(w, "host"));
         if (te.kind == OSSYS_TEMPLATE_CLOSED) break;
       }

   Strings handed back (a value, an event's gadget) last until the next poll, as the Wimp's do. */
#ifndef OSSYS_TEMPLATES_H
#define OSSYS_TEMPLATES_H
#include "wimp.h"

typedef struct ossys_templates ossys_templates;
typedef struct ossys_template_window ossys_template_window;

/* A Templates file, read whole; NULL (ossys_templates_error says why) if it cannot be read or is not one. */
ossys_templates *ossys_templates_load(const char *path);
/* The same from text. */
ossys_templates *ossys_templates_parse(const char *text);
const char *ossys_templates_error(void);
void ossys_templates_free(ossys_templates *t);
/* The names of its windows, in the file's order: the n-th, or NULL past the last. */
const char *ossys_templates_name(const ossys_templates *t, unsigned n);

/* Opens the window `name` (title NULL: the template's own), where the template says ("x" and "y"), else where the
   desktop chooses. NULL if there is no such window or no desktop. */
ossys_template_window *ossys_template_create(ossys_templates *t, const char *name, const char *title);
/* Where a window opens (desktop 0.21.0): beside another of the program's windows (its id, ossys_desktop_window_id;
   the desktop picks the side where it fits clear of others), else, with `at`, its contents' top left at x, y. */
typedef struct { uint32_t beside; bool at; int32_t x, y; } ossys_template_place_t;
/* As ossys_template_create, placed as `place` says (NULL: as the template says). */
ossys_template_window *ossys_template_create_at(ossys_templates *t, const char *name, const char *title, const ossys_template_place_t *place);
/* The window itself, for the Wimp's own calls (ossys_desktop_window_*). */
ossys_handle ossys_template_handle(const ossys_template_window *w);
/* Its id (ossys_desktop_window_id), and the name of the template it was made from. */
uint32_t ossys_template_id(const ossys_template_window *w);
const char *ossys_template_name(const ossys_template_window *w);
/* Whether its gadgets' values keep to their "validation" (allow, length, min, max, required,
   message): NULL if they do, else why the first does not (its message, or a sentence made from the rules), with
   that gadget's name in *gadget. Kept until the next check. The desktop keeps typing to allow and length itself. */
const char *ossys_template_check(ossys_template_window *w, const char **gadget);
/* A gadget's value as the user has left it ("" if it has none). */
const char *ossys_template_get(ossys_template_window *w, const char *gadget);
/* Sets a gadget's value, that gadget alone (desktop 0.23: the others keep what the user has typed in them). -1 if there is no such gadget. */
int ossys_template_set(ossys_template_window *w, const char *gadget, const char *value);
/* Closes it and lets it go. */
void ossys_template_close(ossys_template_window *w);

/* TEXT (desktop 0.22): in edit mode, the user edited a gadget's text in place (for a field or number its value, else its text). */
typedef enum { OSSYS_TEMPLATE_CLICKED, OSSYS_TEMPLATE_CHANGED, OSSYS_TEMPLATE_CLOSED, OSSYS_TEMPLATE_EDITED, OSSYS_TEMPLATE_TEXT } ossys_template_event_kind_t;
typedef struct {
  ossys_template_event_kind_t kind;
  ossys_template_window *window;
  /* The gadget: the button clicked, the gadget changed or whose text was edited ("" for closed and edited). */
  const char *gadget;
  /* For changed, its value now; for edited, the controls-edited event's text; for text, the new text (until the next such event). */
  const char *value;
} ossys_template_event_t;
/* True if `e` is about a window made from a template, with what happened in `out`. */
bool ossys_template_event(const ossys_desktop_event_t *e, ossys_template_event_t *out);

#endif
