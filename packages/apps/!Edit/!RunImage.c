/* !Edit: the text editor.

       edit [file]          (or double-click a text file, or !Edit in Apps)

   Edit sits on the icon bar while it runs. A click on its icon starts a new document; the menu on
   the icon has Info, New document, Open... (the system's file chooser, ADR 0139) and Quit. The icon, the menus, Info, the save box, the boxes that
   ask and the Find windows are objects of its Res file (the Toolbox); the text
   windows are the Wimp's own. Each document is a window, with the menu RISC OS's Edit had: Misc (Info about
   the file, New tab where the desktop has tabs, Wordwrap), Save (saves a document back to its file, or opens the save box for one that has none), Save as (the
   save box), Select
   (Copy, Cut, Paste, Clear), Edit (Find, Goto, Expand tabs, Undo, Redo) and Display (Font, Font
   size, Invert, Window wrap, Line numbers, Syntax colouring, Language). F3 opens the save box, Ctrl-S saves, F4 finds, F5 goes to a line, F8 undoes and F9 redoes. In
   the save box, OK saves to the path shown, or drag the icon to a directory window to save it there.
   A file dropped on the icon or on a document's window is opened. Files opened while Edit is
   running are handed to it, so there is only ever one Edit. (Find and replace: find.c.) A document with
   changes not saved has "* " in front of its title; undone back to what was saved, it has none (its text is
   compared with what was saved CHECK_MS after a change). Closing one asks Discard, Cancel or Save, and Quit or
   the end of the session asks once ("<n> files modified": Discard or Cancel).

   This is the application's program, its !RunImage: its !Run is the script that runs it. */
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#include "edit.h"

ossys_toolbox *tb;
bool line_numbers, syntax_colouring = true;

/* An option as stored: "on", "off", or anything else (not set) for the default. */
static bool option(const char *name, bool otherwise) {
  const char *value = "";
  if (ossys_desktop_wimp_get_option(ossys_wimp(), name, &value) != 0 || !value) return otherwise;
  return !strcmp(value, "on") ? true : !strcmp(value, "off") ? false : otherwise;
}

void set_view_option(const char *name, bool on) {
  ossys_desktop_wimp_set_option(ossys_wimp(), name, on ? "on" : "off");
  if (!strcmp(name, "edit.line-numbers")) line_numbers = on;
  else syntax_colouring = on;
  for (struct doc *d = docs; d; d = d->next) doc_show_view(d);
}

bool tabs_on(void) {
  const char *tabs = "";
  return ossys_desktop_wimp_get_option(ossys_wimp(), "windows.tabs", &tabs) == 0 && tabs && !strcmp(tabs, "on");
}

/* ---- Boxes ---- */

/* The Goto box (a box with a field is not one of the Toolbox's classes), and the document it is for. */
static ossys_handle goto_box;
static uint32_t goto_id, goto_doc;

void ask_goto(struct doc *d) {
  static const char *const buttons[] = { "Cancel", "OK" };
  if (goto_box) { ossys_desktop_window_close(goto_box); ossys_drop(goto_box); goto_box = 0; }
  if (ossys_desktop_wimp_create_box(ossys_wimp(), "Goto text line", "Go to line:", (ossys_string_option_t){ true, "" }, (ossys_string_list_t){ (const char **)buttons, 2 }, &goto_box, NULL) != 0) { goto_box = 0; return; }
  ossys_desktop_window_id(goto_box, &goto_id);
  goto_doc = d->id;
}

void say(const char *format, ...) {
  va_list args;
  va_start(args, format);
  int n = vsnprintf(NULL, 0, format, args);
  va_end(args);
  char *message = grab((size_t)n + 1);
  va_start(args, format);
  vsnprintf(message, (size_t)n + 1, format, args);
  va_end(args);
  ossys_toolbox_say(tb, message);
  free(message);
}

/* Every document compared with what was saved now, so that the Toolbox knows which hold unsaved work. */
static void check_all(void) {
  for (struct doc *d = docs; d; d = d->next) doc_check(d);
}

/* ---- Events ---- */

/* Files dropped on the icon or a document's window (a viewer's items: their paths, a line each) are opened. */
static void dropped(const char *paths) {
  char *all = keep(paths), *rest;
  for (char *path = strtok_r(all, "\n", &rest); path; path = strtok_r(NULL, "\n", &rest)) {
    struct stat st;
    if (*path == '/' && stat(path, &st) == 0 && !S_ISDIR(st.st_mode)) doc_open(path, 0);
  }
  free(all);
}

static bool ends_with(const char *s, const char *end) {
  size_t a = strlen(s), b = strlen(end);
  return a >= b && !strcmp(s + a - b, end);
}

/* Open... on the icon's menu: the system's file chooser, for files of any type, several at once (ADR 0139). Its answer
   is a file-chosen event; one asked while one is open brings that one forward. */
static ossys_handle choosing;
static uint32_t choosing_id;

static void choose(void) {
  if (choosing) { ossys_handle again = ossys_choose_file(NULL, NULL, NULL, true, false, NULL); if (again) ossys_drop(again); return; }
  choosing = ossys_choose_file(NULL, NULL, NULL, true, false, &choosing_id);
  if (!choosing) say("There is no file chooser on this desktop: double-click a file, or drop it on Edit's icon.");
}

/* An event named by the Res file. */
static void toolbox_event(const ossys_toolbox_event_t *e) {
  struct doc *d;
  if (!strcmp(e->name, "new")) doc_open("", 0);
  else if (!strcmp(e->name, "open")) choose();
  else if (!strcmp(e->name, "icon.dropped")) dropped(e->value);
  /* (Quit, or the session's end, with Discard: what was not saved goes, and so do its recovery copies.) */
  else if (!strcmp(e->name, "quit.quit")) { recovery_remove_all(); exit(0); }
  else if (!strncmp(e->name, "dcs.", 4)) {
    if ((d = doc_of(e->window_id))) doc_close_answer(d, !strcmp(e->name, "dcs.discard") ? 0 : !strcmp(e->name, "dcs.save") ? 2 : 1);
  } else if (!strcmp(e->name, "save")) {
    /* From the menu's save field (for the document it was over), or from the save box. */
    if ((d = doc_of(e->window_id ? e->window_id : doc_saving))) {
      if (e->window_id) d->close_after_save = false;
      else doc_saving = 0;
      /* (Dropped on a program that takes a save through a pipe: the transfer's number comes with the path.) */
      int32_t number = e->wimp.kind == EVENT(ITEM_SENT) ? e->wimp.index : e->wimp.kind == EVENT(MENU_CHOICE) ? e->wimp.y : 0;
      if (number > 0 && doc_sent(d, (uint32_t)number, e->value)) return;
      doc_saved_to(d, e->value);
    }
  } else if (!strcmp(e->object, "find") || !strcmp(e->object, "found")) {
    if (!(d = doc_finding(e->window_id))) return;
    if (ends_with(e->name, ".closed")) find_gone(d);
    else if (ends_with(e->name, ".clicked")) find_button(d, e->component);
  } else if ((d = doc_of(e->window_id))) doc_menu_choice(d, e->name, e->component, e->value);
}

/* A desktop event that is not the Toolbox's. */
static void handle(const ossys_desktop_event_t *e) {
  struct doc *d = doc_of(e->target);
  switch (e->kind) {
    /* ("recover", which is no path: the Filer's message that documents were recovered, through `edit --recover`.) */
    case EVENT(FILE_OFFERED): if (e->index > 0) doc_received((uint32_t)e->index); else if (!strcmp(e->text, "recover")) { if (!recovery_offer()) say("There are no documents to recover."); } else doc_open(e->text, 0); break;
    case EVENT(HANDED): doc_answered((uint32_t)e->index); break;
    case EVENT(ITEM_DROP): if (d) dropped(e->text); break;
    case EVENT(FILE_CHOSEN):
      if (!choosing || e->target != choosing_id) break;
      { char *paths = keep(e->text); ossys_drop(choosing); choosing = 0; dropped(paths); free(paths); }
      break;
    case EVENT(WINDOW_CLOSED):
      /* A document closed over our head because we were too slow to answer, or the Goto box closed by the user. */
      if (d) doc_gone(d);
      if (goto_box && e->target == goto_id) { ossys_drop(goto_box); goto_box = 0; }
      break;
    case EVENT(WINDOW_CHANGED): if (d) doc_changed(d); break;
    case EVENT(WINDOW_MENU): if (d) doc_menu(d); break;
    case EVENT(KEY_PRESS):
      if (!d) break;
      if (!strcmp(e->text, "F3")) doc_save_as(d, false);
      else if (!strcmp(e->text, "Ctrl+s")) doc_save_now(d);
      else if (!strcmp(e->text, "Alt+t")) doc_open("", d->id);
      else if (!strcmp(e->text, "F4")) find_open(d);
      else if (!strcmp(e->text, "F5")) ask_goto(d);
      else if (!strcmp(e->text, "F8")) ossys_desktop_window_undo(d->win, false);
      else if (!strcmp(e->text, "F9")) ossys_desktop_window_undo(d->win, true);
      else if (!strcmp(e->text, "Ctrl+F5")) doc_set_wrap(d, !d->wrap);
      break;
    case EVENT(BOX_CHOICE):
      if (goto_box && e->target == goto_id) {
        ossys_drop(goto_box);
        goto_box = 0;
        if (e->index == 1 && (d = doc_of(goto_doc))) doc_goto(d, e->text);
      }
      break;
    default: break;
  }
}

/* A path made whole against the current directory, "." and ".." taken out (as Python's os.path.abspath). */
static char *whole_path(const char *given) {
  char cwd[PATH_MAX];
  struct buf joined = { 0 }, out = { 0 };
  if (given[0] != '/' && getcwd(cwd, sizeof cwd)) { buf_add(&joined, cwd); buf_add(&joined, "/"); }
  buf_add(&joined, given);
  const char *p = joined.data;
  /* (Two slashes at the start are kept, as POSIX allows them a meaning; one, or three or more, are one.) */
  int slashes = p[0] != '/' ? 0 : p[1] == '/' && p[2] != '/' ? 2 : 1;
  char **parts = grab((strlen(p) + 1) * sizeof *parts), *copy = keep(p), *rest;
  int n = 0;
  for (char *part = strtok_r(copy, "/", &rest); part; part = strtok_r(NULL, "/", &rest)) {
    if (!strcmp(part, ".")) continue;
    if (!strcmp(part, "..") && (n > 0 && strcmp(parts[n - 1], ".."))) { n--; continue; }
    if (!strcmp(part, "..") && slashes) continue;
    parts[n++] = part;
  }
  buf_addn(&out, "//", (size_t)slashes);
  for (int i = 0; i < n; i++) { if (i) buf_add(&out, "/"); buf_add(&out, parts[i]); }
  if (!out.data || !*out.data) buf_add(&out, ".");
  free(parts);
  free(copy);
  free(joined.data);
  return out.data;
}

int main(int argc, char **argv) {
  /* ("edit", Edit's own: a new document is asked of a running Edit by it, not by "txt", which another program, such as
     RISC OS's Edit, may claim for the files opened on the desktop.) */
  static const char *types[] = { "txt", "edit" };
  /* (--recover: the Filer's "Open Edit" for documents recovered: they are offered, and no new document is opened.) */
  bool recovering = argc > 1 && !strcmp(argv[1], "--recover");
  char *path = recovering ? keep("recover") : argc > 1 ? whole_path(argv[1]) : keep("");
  ossys_handle claim;
  bool taken = false;
  /* If Edit is already running, it takes the file and this one has nothing to do. */
  if (ossys_desktop_wimp_offer_file(ossys_wimp(), path, *path && !recovering ? "txt" : "edit", &taken) == 0 && taken) return 0;
  /* Its objects; the icon (on the right, with the running tasks) is made as the file is loaded. */
  if (!(tb = ossys_toolbox_load(NULL)) && !(tb = ossys_toolbox_load("/apps/!Edit/Res"))) {
    fprintf(stderr, "Edit: %s\n", ossys_templates_error());
    return 1;
  }
  /* Text files opened from now on come here, instead of starting another Edit. */
  ossys_desktop_wimp_claim_files(ossys_wimp(), (ossys_string_list_t){ types, 2 }, &claim, NULL);
  /* Saves to and from other programs through a pipe, where they take part too (desktop 0.30.0). */
  ossys_handle transfers;
  ossys_desktop_wimp_use_transfers(ossys_wimp(), true, true, &transfers, NULL);
  line_numbers = option("edit.line-numbers", false);
  syntax_colouring = option("edit.syntax", true);
  recovery_start();
  if (!recovering) doc_open(path, 0);
  free(path);
  /* What was not saved when an Edit last closed (a closed tab, a crash), kept in /home/!Boot/Recovery: offered now (recover.c).
     (Started only to offer them, and none left: a new document, as a plain start.) */
  if (!recovery_offer() && recovering) doc_open("", 0);
  /* After a change, the text is compared with what was saved once CHECK_MS have passed (doc_check); and a document's recovery
     copy is written when due (recover.c). */
  long long due = 0;
  for (;;) {
    bool pending = false;
    for (struct doc *d = docs; d; d = d->next) pending |= d->checking;
    int32_t wait = -1;
    long long now = now_ms(), copies = recovery_due();
    if (copies >= 0 && copies <= now) { recovery_tick(); continue; }
    if (pending) {
      if (!due) due = now + CHECK_MS;
      if (now >= due) {
        check_all();
        due = 0;
        continue;
      }
      wait = (int32_t)(due - now);
    } else due = 0;
    if (copies >= 0 && (wait < 0 || copies - now < wait)) wait = (int32_t)(copies - now);
    ossys_desktop_event_t e;
    ossys_wimp_poll(wait, &e);
    if (e.kind == EVENT(NONE)) continue;
    if (recovery_answer(&e)) continue;
    /* Closing a document asks only if its text differs from what was saved, which Edit decides. */
    struct doc *d;
    if (e.kind == EVENT(CLOSE_REQUEST) && (d = doc_of(e.target))) { doc_ask_to_close(d); continue; }
    /* Quit, from the menu or the session's end, asks if any document holds unsaved work: the Toolbox is told first. */
    if (e.kind == EVENT(MENU_CHOICE) || e.kind == EVENT(QUIT_REQUEST)) check_all();
    ossys_toolbox_event_t te;
    if (!ossys_toolbox_event(tb, &e, &te)) continue;
    if (*te.name) toolbox_event(&te);
    else handle(&e);
  }
}
