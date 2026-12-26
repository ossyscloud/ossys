/* The system's file chooser (ADR 0139): a program asks the Wimp (choose-file), the Wimp asks the Filer, which owns the
   pinboard (file-choice-asked), and the Filer shows a window of its own, a directory viewer cut down: the directory's
   items, Up and Home, a field for a path, Open and Cancel. The user's answer goes back through the Wimp
   (answer-file-choice), which tells the program only what was chosen, and lends it to a confined program as a drop
   would be lent. The window is the Filer's, so it carries the system's mark, and the asking program cannot drive it
   or read it; its title names the asker as the kernel knows it.

   Double-click (or Return on one item) goes into a directory, or chooses a file; Open chooses what is selected (in a
   directory chooser, the directory shown if nothing is); Return in the field goes to the path typed there (relative to
   the directory shown) or chooses the file it names; Escape, Cancel or closing the window cancels. */
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include "filer.h"

struct chooser {
  uint32_t number, id;
  ossys_handle win;
  char *path, *types, *bar;
  char *words; /* what the program says it is for: shown on the status line, in quotes, never in the title */
  bool several, directory;
  struct entries entries;
  int *selection, selected;
  struct chooser *next;
};
static struct chooser *choosers;

static struct chooser *by_window(uint32_t id) { for (struct chooser *c = choosers; c; c = c->next) if (c->id == id) return c; return NULL; }
static struct chooser *by_number(uint32_t n) { for (struct chooser *c = choosers; c; c = c->next) if (c->number == n) return c; return NULL; }

/* Whether a file's extension is among those asked for ("ssd,dsd"; none asked: any). */
static bool wanted(const struct chooser *c, const char *name) {
  if (!*c->types) return true;
  char ext[16];
  ext_of(name, ext);
  size_t n = strlen(ext);
  for (const char *at = c->types; n && *at;) {
    size_t len = strcspn(at, ",");
    if (len == n && !strncmp(at, ext, n)) return true;
    at += len + (at[len] == ',');
  }
  return false;
}

static int in_order(const void *a, const void *b) {
  const struct entry *x = a, *y = b;
  if (x->directory != y->directory) return (int)y->directory - (int)x->directory;
  return strcmp(x->name, y->name);
}

static void status(struct chooser *c, const char *line) { ossys_desktop_window_set_status(c->win, line); }

/* The toolbar: Up, Home, the path, Open, Cancel (sent again only when the path changed). */
static void toolbar(struct chooser *c) {
  if (c->bar && !strcmp(c->bar, c->path)) return;
  free(c->bar);
  c->bar = keep(c->path);
  static const char *up[] = { "bar_up" }, *home[] = { "bar_home" };
  ossys_desktop_control_t bar[5] = {
    { OSSYS_DESKTOP_CONTROL_KIND_BUTTON, "up", "Up to the parent directory", strcmp(c->path, "/") ? "" : "disabled", { up, 1 } },
    { OSSYS_DESKTOP_CONTROL_KIND_BUTTON, "home", "Home directory", "", { home, 1 } },
    { OSSYS_DESKTOP_CONTROL_KIND_FIELD, "path", "", c->path, { NULL, 0 } },
    { OSSYS_DESKTOP_CONTROL_KIND_BUTTON, "open", "Open", "", { NULL, 0 } },
    { OSSYS_DESKTOP_CONTROL_KIND_BUTTON, "cancel", "Cancel", "", { NULL, 0 } },
  };
  ossys_desktop_window_set_toolbar(c->win, (ossys_desktop_control_list_t){ bar, 5 });
}

/* Shows a directory: what a viewer shows of it, less hidden files, files of other types, and (choosing a directory) files. */
static bool show(struct chooser *c, const char *path) {
  struct entries all;
  if (!list_all(path, &all, true)) return false;
  int shown = 0;
  for (int i = 0; i < all.len; i++) {
    struct entry *e = &all.items[i];
    if (e->name[0] == '.' || (!e->directory && (c->directory || !wanted(c, e->name)))) free(e->name);
    else all.items[shown++] = *e;
  }
  all.len = shown;
  qsort(all.items, (size_t)all.len, sizeof *all.items, in_order);
  entries_free(&c->entries);
  c->entries = all;
  c->selected = 0;
  if (path != c->path) { free(c->path); c->path = keep(path); }
  use_zone();
  ossys_desktop_item_t *items = ossys_alloc((size_t)all.len * sizeof *items);
  for (int i = 0; i < all.len; i++) {
    const struct entry *e = &all.items[i];
    const char *full = join(c->path, e->name);
    items[i] = (ossys_desktop_item_t){ shown_name(e->name), sprite_at(full, e), full, describe(e), 0, 0 };
  }
  ossys_desktop_window_set_items(c->win, (ossys_desktop_item_list_t){ items, (uint32_t)all.len });
  toolbar(c);
  status(c, text("%s%s%s%d item%s%s%s", *c->words ? "\"" : "", c->words, *c->words ? "\"  " : "", all.len, all.len == 1 ? "" : "s", *c->types ? ": " : "", *c->types ? c->types : ""));
  return true;
}

static void forget(struct chooser *c, bool close) {
  for (struct chooser **at = &choosers; *at; at = &(*at)->next) if (*at == c) { *at = c->next; break; }
  if (close) ossys_desktop_window_close(c->win);
  entries_free(&c->entries);
  free(c->selection);
  free(c->path);
  free(c->types);
  free(c->words);
  free(c->bar);
  free(c);
}

/* The user's answer (none: cancelled), and the window gone. */
static void answer(struct chooser *c, const char *paths[], uint32_t n) {
  ossys_desktop_wimp_answer_file_choice(ossys_wimp(), c->number, (ossys_string_list_t){ paths, n }, NULL);
  forget(c, true);
}

/* A path chosen or gone to: a directory is shown (or, choosing a directory, chosen if `choose`); a file is chosen. */
static void go(struct chooser *c, const char *path, bool choose) {
  struct stat st;
  if (stat(path, &st) != 0) { status(c, text("'%s' was not found", path)); return; }
  if (S_ISDIR(st.st_mode) && !(choose && c->directory)) { if (!show(c, path)) status(c, text("'%s' cannot be read", path)); return; }
  if (!S_ISDIR(st.st_mode) && c->directory) { status(c, "Choose a directory"); return; }
  const char *one[] = { path };
  answer(c, one, 1);
}

/* Open: what is selected (only files, or only directories when choosing one), or the directory shown when choosing one. */
static void open_selected(struct chooser *c) {
  const char **paths = ossys_alloc((size_t)(c->selected + 1) * sizeof *paths);
  uint32_t n = 0;
  int dirs = 0, last_dir = -1;
  for (int i = 0; i < c->selected; i++) {
    int at = c->selection[i];
    if (at < 0 || at >= c->entries.len) continue;
    const struct entry *e = &c->entries.items[at];
    if (e->directory) { dirs++; last_dir = at; }
    if (e->directory == c->directory) paths[n++] = join(c->path, e->name);
  }
  if (c->directory && n == 0) { paths[n++] = c->path; }
  if (n == 0 && dirs == 1) { go(c, join(c->path, c->entries.items[last_dir].name), false); return; }
  if (n == 0) { status(c, c->several ? "Choose one or more files" : "Choose a file"); return; }
  if (n > 1 && !c->several) { status(c, c->directory ? "Choose one directory" : "Choose one file"); return; }
  answer(c, paths, n);
}

/* What the field holds, whole: relative to the directory shown, "~" for home. */
static const char *typed(struct chooser *c) {
  ossys_string_string_tuple_list_t values = { NULL, 0 };
  const char *got = NULL;
  if (ossys_desktop_window_get_values(c->win, &values) == 0)
    for (uint32_t i = 0; i < values.len; i++) if (!strcmp(values.items[i].f0, "path")) got = values.items[i].f1;
  if (!got) return NULL;
  while (*got == ' ') got++;
  if (!*got) return NULL;
  char *path = text("%s", got);
  for (size_t len = strlen(path); len > 1 && (path[len - 1] == ' ' || path[len - 1] == '/'); len--) path[len - 1] = 0;
  if (path[0] == '~') return text("%s%s", HOME, path + 1);
  return path[0] == '/' ? path : join(c->path, path);
}

static void asked(const event_t *e) {
  struct chooser *c = by_number(e->target);
  if (e->index == 1) { if (c) forget(c, true); return; }
  if (e->index == 2) { if (c) { ossys_desktop_window_raise(c->win); ossys_desktop_window_focus(c->win); } return; }
  if (c) return;
  /* The lines: who asks, what for, where to start, the extensions, the flags. */
  char *lines[5] = { "", "", "", "", "" };
  char *all = keep(e->text), *at = all;
  for (int i = 0; i < 5 && at; i++) { lines[i] = at; at = strchr(at, '\n'); if (at) *at++ = 0; }
  c = grab(sizeof *c);
  memset(c, 0, sizeof *c);
  c->number = e->target;
  c->types = keep(lines[3]);
  c->several = strstr(lines[4], "several") != NULL;
  c->directory = strstr(lines[4], "directory") != NULL;
  const char *what = c->directory ? "a directory" : c->several ? "files" : "a file";
  c->words = keep(lines[1]);
  const char *title = text("%s asks for %s", lines[0], what);
  if (ossys_desktop_wimp_create_icons(ossys_wimp(), title, &c->win, NULL) != 0) {
    free(all);
    free(c->types);
    free(c->words);
    free(c);
    ossys_desktop_wimp_answer_file_choice(ossys_wimp(), e->target, (ossys_string_list_t){ NULL, 0 }, NULL);
    return;
  }
  ossys_desktop_window_id(c->win, &c->id);
  ossys_desktop_window_set_help(c->win, text("The system's file chooser: %s asks for %s. Only what you open here is given to it.", lines[0], what));
  const char *display = option("filer.display");
  if (strcmp(display, "Large icons") && *display) ossys_desktop_window_set_layout(c->win, !strcmp(display, "Small icons") ? OSSYS_DESKTOP_LAYOUT_SMALL : OSSYS_DESKTOP_LAYOUT_FULL);
  c->next = choosers;
  choosers = c;
  c->path = keep(HOME);
  if (!(*lines[2] && show(c, lines[2])) && !show(c, HOME)) show(c, "/");
  free(all);
  ossys_desktop_window_focus(c->win);
}

bool chooser_handle(const event_t *e) {
  if (e->kind == EVENT(FILE_CHOICE_ASKED)) { asked(e); return true; }
  struct chooser *c = by_window(e->target);
  if (!c) return false;
  const struct entry *entry = e->index >= 0 && e->index < c->entries.len ? &c->entries.items[e->index] : NULL;
  switch (e->kind) {
    case EVENT(WINDOW_CLOSED):
      ossys_desktop_wimp_answer_file_choice(ossys_wimp(), c->number, (ossys_string_list_t){ NULL, 0 }, NULL);
      forget(c, false);
      break;
    case EVENT(ITEM_CLICK):
      c->selected = 0;
      for (const char *at = e->text; *at;) {
        char *end;
        long i = strtol(at, &end, 10);
        if (end == at) break;
        c->selection = regrab(c->selection, (size_t)(c->selected + 1) * sizeof *c->selection);
        c->selection[c->selected++] = (int)i;
        at = *end == ',' ? end + 1 : end;
      }
      break;
    case EVENT(ITEM_OPEN): if (entry) go(c, join(c->path, entry->name), false); break;
    case EVENT(KEY_PRESS): if (!strcmp(e->text, "Escape")) answer(c, NULL, 0); break;
    case EVENT(FORM_BUTTON): {
      const char *path = !strcmp(e->text, "path") || !strcmp(e->text, "open") ? typed(c) : NULL;
      if (!strcmp(e->text, "cancel")) answer(c, NULL, 0);
      else if (!strcmp(e->text, "up")) show(c, parent(c->path));
      else if (!strcmp(e->text, "home")) show(c, HOME);
      /* (Return in the field, or Open, with a path typed that is not the directory shown goes to it, or chooses it; with
         the directory shown there, both open what is selected.) */
      else if (path && strcmp(path, c->path)) go(c, path, true);
      else open_selected(c);
      break;
    }
    default: break;
  }
  return true;
}
