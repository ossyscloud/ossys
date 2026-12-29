/* The system's file chooser (ADR 0139): a program asks the Wimp (choose-file), the Wimp asks the Filer, which owns the
   pinboard (file-choice-asked), and the Filer shows a window of its own, a directory viewer cut down: the directory's
   items, Up and Home, a field for a path, Open and Cancel. The user's answer goes back through the Wimp
   (answer-file-choice), which tells the program only what was chosen, and lends it to a confined program as a drop
   would be lent. The window is the Filer's, so it carries the system's mark, and the asking program cannot drive it
   or read it; its title names the asker as the kernel knows it.

   Double-click (or Return on one item) goes into a directory, or chooses a file; Open chooses what is selected (in a
   directory chooser, the directory shown if nothing is); Return in the field goes to the path typed there (relative to
   the directory shown) or chooses the file it names; Escape, Cancel or closing the window cancels.

   A request made by ask-file (ADR 0164) may ask for more, all of it on the same toolbar: where to save (a field for the
   name, which a click on a file fills, a button to make a directory, a question before a file that is there is given),
   a pull-down of types, questions and buttons of the program's. The program's words are only ever a control's label, a
   choice in a pull-down or the quoted part of the status line. What the user left them at goes back with the answer.

   One picture selected (not when saving, nor choosing a directory) is shown small under the items: its thumbnail, as a
   viewer would show it (view.c), made only for that file and only once it has been selected. It is a sprite among the
   toolbar's controls, which the page puts there (packages/desktop/src/chooser.css); there is no room for it but while it
   is shown. That room is made and given back only when a double-click would be over (PREVIEW_AFTER), as on a phone it
   comes out of the items'. A picture that cannot be drawn is shown as any other file is: not at all. */
#include <errno.h>
#include <fnmatch.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include "filer.h"

struct chooser {
  uint32_t number, id;
  ossys_handle win;
  char *path, *types, *bar;
  char *words; /* what the program says it is for: shown on the status line, in quotes, never in the title */
  bool several, directory, save;
  /* The rest of an ask-file's request, kept (`asks`: it is one), its values as the user last left them. */
  bool asks, replace, hidden, fresh;
  char *name, *more;
  struct type { char *name, **patterns; uint32_t n; } *filters;
  struct question { char *label, *value, **options; uint32_t n; } *questions;
  char **buttons;
  uint32_t nfilters, filter, nquestions, nbuttons;
  int32_t pressed;
  /* The box that is up over it, if one is: the name of a new directory, or whether to replace `target`. */
  ossys_handle box;
  uint32_t box_id;
  char *target;
  struct entries entries;
  int *selection, selected;
  /* The picture whose preview is shown (NULL: none), its name, and the one to be shown (`wanted`; until then `want` is
     empty), looked at from `due_at` (0: at once). `leaving`: the one shown is to go at due_at. */
  char *shown, *shown_name;
  struct picture want;
  bool wanted, leaving;
  double due_at;
  struct chooser *next;
};
#define PREVIEW_AFTER 500
static struct chooser *choosers;

static struct chooser *by_window(uint32_t id) { for (struct chooser *c = choosers; c; c = c->next) if (c->id == id || (c->box_id && c->box_id == id)) return c; return NULL; }
static struct chooser *by_number(uint32_t n) { for (struct chooser *c = choosers; c; c = c->next) if (c->number == n) return c; return NULL; }

/* Whether a file reads as text, by its name alone (looking into each would fetch it), or is empty. */
static bool reads_as_text(const struct entry *e) {
  static const char *const more[] = { "py", "js", "ts", "css", "html", "htm", "xml", "svg", "csv", "tsv", "ini", "conf", "yaml", "yml", "tex", "rst", "cpp", "cc", "cxx",
    "hpp", "java", "rs", "go", "rb", "pl", "lua", "php", "sql", "diff", "patch", "mk", "cmake", "po", "bib", "desktop" };
  if ((e->name[0] == '.' && !strchr(e->name + 1, '.')) || (e->known && e->size == 0)) return true;
  if (!strcmp(type_of(e->name, e->mode), "txt")) return true;
  char ext[16];
  ext_of(e->name, ext);
  for (size_t i = 0; i < COUNT(more); i++) if (!strcmp(ext, more[i])) return true;
  return false;
}

/* Whether a file is of the type in force, or its extension among those asked for ("ssd,dsd"; none asked: any). */
static bool of_type(const struct chooser *c, const struct entry *e) {
  const char *name = e->name;
  if (c->nfilters) {
    const struct type *t = &c->filters[c->filter];
    for (uint32_t i = 0; i < t->n; i++) if (!strcmp(t->patterns[i], "text/plain") ? reads_as_text(e) : fnmatch(t->patterns[i], name, FNM_CASEFOLD) == 0) return true;
    return t->n == 0;
  }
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

/* The toolbar's values as they now are, taken in before it is drawn again or answered from (the path's is typed()'s). */
static void take_values(struct chooser *c) {
  ossys_string_string_tuple_list_t values = { NULL, 0 };
  if (!c->asks || !c->bar || ossys_desktop_window_get_values(c->win, &values) != 0) return;
  for (uint32_t i = 0; i < values.len; i++) {
    const char *key = values.items[i].f0, *value = values.items[i].f1;
    char **into = !strcmp(key, "name") ? &c->name : NULL;
    if (key[0] == 'q') { uint32_t q = (uint32_t)atoi(key + 1); if (q < c->nquestions) into = &c->questions[q].value; }
    if (into) { free(*into); *into = keep(value); }
    if (!strcmp(key, "types")) for (uint32_t t = 0; t < c->nfilters; t++) if (!strcmp(c->filters[t].name, value)) { c->filter = t; break; }
  }
}

/* The toolbar: Up, Home, the path (or `field`, what has been typed there), Open, Cancel (sent again only when the path
   changed, or `anew`); what an ask-file asked for beside them; and the preview. */
static void toolbar_with(struct chooser *c, bool anew, const char *field) {
  if (c->bar && !anew && !strcmp(c->bar, c->path)) return;
  free(c->bar);
  c->bar = keep(c->path);
  static const char *up[] = { "bar_up" }, *home[] = { "bar_home" }, *dots[] = { "bar_hidden", "on" }, *focus[] = { "focus" };
  ossys_desktop_control_t *bar = ossys_alloc((c->nquestions + c->nbuttons + 11) * sizeof *bar);
  uint32_t n = 0;
#define ADD(kind, name, label, value, ...) bar[n++] = (ossys_desktop_control_t){ OSSYS_DESKTOP_CONTROL_KIND_##kind, name, label, value, __VA_ARGS__ }
#define PLAIN { NULL, 0 }
  ADD(BUTTON, "up", "Up to the parent directory", strcmp(c->path, "/") ? "" : "disabled", { up, 1 });
  ADD(BUTTON, "home", "Home directory", "", { home, 1 });
  if (c->asks) ADD(BUTTON, "hidden", "Show hidden files", "", { dots, c->hidden ? 2 : 1 });
  ADD(FIELD, "path", "", field ? field : c->path, PLAIN);
  if (c->save || (c->asks && c->directory)) ADD(BUTTON, "new", "New directory...", "", PLAIN);
  if (c->save) ADD(FIELD, "name", "Name", c->name, { focus, c->fresh ? 1 : 0 });
  c->fresh = false;
  if (c->nfilters) {
    const char **names = ossys_alloc(c->nfilters * sizeof *names);
    for (uint32_t i = 0; i < c->nfilters; i++) names[i] = c->filters[i].name;
    ADD(CHOICE, "types", "Type", names[c->filter], { names, c->nfilters });
  }
  for (uint32_t i = 0; i < c->nquestions; i++) {
    const struct question *q = &c->questions[i];
    if (q->n) ADD(CHOICE, text("q%u", i), q->label, q->value, { (const char **)q->options, q->n });
    else ADD(TICK, text("q%u", i), q->label, q->value, PLAIN);
  }
  if (c->more && *c->more) ADD(BUTTON, "more", c->more, "", PLAIN);
  for (uint32_t i = 0; i < c->nbuttons; i++) ADD(BUTTON, text("b%u", i + 1), c->buttons[i], "", PLAIN);
  ADD(BUTTON, "open", c->save ? "Save" : c->directory ? "Choose" : "Open", "", PLAIN);
  ADD(BUTTON, "cancel", "Cancel", "", PLAIN);
  if (c->shown) ADD(SPRITE, "preview", text("Preview of %s", c->shown_name), c->shown, PLAIN);
  ossys_desktop_window_set_toolbar(c->win, (ossys_desktop_control_list_t){ bar, n });
}
static void toolbar(struct chooser *c, bool anew) { toolbar_with(c, anew, NULL); }

/* ---- The preview ---- */

static void want_none(struct chooser *c) {
  free(c->want.sprite);
  free(c->want.path);
  memset(&c->want, 0, sizeof c->want);
  c->wanted = c->leaving = false;
}

/* What the path's field holds as it stands, or NULL. */
static const char *in_field(struct chooser *c) {
  ossys_string_string_tuple_list_t values = { NULL, 0 };
  if (ossys_desktop_window_get_values(c->win, &values) == 0)
    for (uint32_t i = 0; i < values.len; i++) if (!strcmp(values.items[i].f0, "path")) return values.items[i].f1;
  return NULL;
}

/* The preview shown is now this one (NULL: none). What has been typed on the toolbar stays. */
static void preview_is(struct chooser *c, const char *sprite, const char *name) {
  if (!sprite && !c->shown) return;
  char *was = c->shown, *was_name = c->shown_name;
  c->shown = sprite ? keep(sprite) : NULL;
  c->shown_name = sprite ? keep(name) : NULL;
  free(was);
  free(was_name);
  take_values(c);
  const char *now = in_field(c);
  char *field = now ? keep(now) : NULL;
  toolbar_with(c, true, field);
  free(field);
}

/* The selection changed: the picture that is all of it is to be shown, else none. */
static void preview_selection(struct chooser *c) {
  if (c->save || c->directory) return;
  int at = c->selected == 1 ? c->selection[0] : -1;
  struct picture p;
  bool one = at >= 0 && at < c->entries.len && picture_of(join(c->path, c->entries.items[at].name), &c->entries.items[at], &p);
  want_none(c);
  if (one && c->shown && !strcmp(c->shown, p.sprite)) { free(p.sprite); free(p.path); return; }
  /* (With one up already the room stays, and the next takes its place at once.) */
  c->due_at = one && c->shown ? 0 : now_ms() + PREVIEW_AFTER;
  c->wanted = one;
  c->leaving = !one && c->shown;
  if (one) c->want = p;
}

/* Whether a chooser's wanted picture can be seen to now: a small one, or a big one that Images has done with or could begin. */
static bool can_do(const struct chooser *c) {
  return c->wanted && c->due_at == 0 && (!c->want.big || thumbnail_state(c->want.sprite) != THUMB_NONE || !thumbnails_busy());
}
bool chooser_has_work(void) { for (struct chooser *c = choosers; c; c = c->next) if (can_do(c)) return true; return false; }

void chooser_work(void) {
  struct chooser *c = choosers;
  while (c && !can_do(c)) c = c->next;
  if (!c) return;
  bool drawn = c->want.big ? thumbnail_state(c->want.sprite) == THUMB_DRAWN : thumbnail_small(&c->want);
  if (c->want.big && thumbnail_state(c->want.sprite) == THUMB_NONE) {
    /* (It takes a moment: the last one is not left beside another file's name meanwhile.) */
    preview_is(c, NULL, NULL);
    thumbnail_make(&c->want);
    return;
  }
  struct picture p = c->want;
  memset(&c->want, 0, sizeof c->want);
  c->wanted = false;
  preview_is(c, drawn ? p.sprite : NULL, leaf(p.path));
  free(p.sprite);
  free(p.path);
}

double chooser_due(void) {
  double due = -1;
  for (struct chooser *c = choosers; c; c = c->next) if ((c->wanted || c->leaving) && c->due_at > 0 && (due < 0 || c->due_at < due)) due = c->due_at;
  return due;
}

void chooser_tick(void) {
  double now = now_ms();
  for (struct chooser *c = choosers; c; c = c->next) {
    if (!(c->wanted || c->leaving) || c->due_at == 0 || c->due_at > now) continue;
    c->due_at = 0;
    if (c->leaving) { c->leaving = false; preview_is(c, NULL, NULL); }
  }
}

/* Shows a directory: what a viewer shows of it, less hidden files (unless they are asked for), files of other types, and (choosing a directory) files. */
static bool show(struct chooser *c, const char *path) {
  struct entries all;
  if (!list_all(path, &all, true)) return false;
  int shown = 0;
  for (int i = 0; i < all.len; i++) {
    struct entry *e = &all.items[i];
    if ((e->name[0] == '.' && !c->hidden) || (!e->directory && (c->directory || !of_type(c, e)))) free(e->name);
    else all.items[shown++] = *e;
  }
  all.len = shown;
  qsort(all.items, (size_t)all.len, sizeof *all.items, in_order);
  entries_free(&c->entries);
  c->entries = all;
  c->selected = 0;
  /* (Nothing is selected now: no preview, its room gone with the toolbar sent below.) */
  bool had = c->shown != NULL;
  want_none(c);
  free(c->shown);
  free(c->shown_name);
  c->shown = c->shown_name = NULL;
  if (path != c->path) { free(c->path); c->path = keep(path); }
  use_zone();
  ossys_desktop_item_t *items = ossys_alloc((size_t)all.len * sizeof *items);
  for (int i = 0; i < all.len; i++) {
    const struct entry *e = &all.items[i];
    const char *full = join(c->path, e->name);
    items[i] = (ossys_desktop_item_t){ shown_name(e->name), sprite_at(full, e), full, describe(e), 0, 0 };
  }
  ossys_desktop_window_set_items(c->win, (ossys_desktop_item_list_t){ items, (uint32_t)all.len });
  if (!c->bar || strcmp(c->bar, c->path)) take_values(c);
  toolbar(c, had);
  status(c, text("%s%s%s%d item%s%s%s", *c->words ? "\"" : "", c->words, *c->words ? "\"  " : "", all.len, all.len == 1 ? "" : "s", *c->types ? ": " : "", *c->types ? c->types : ""));
  return true;
}

static void words_free(char **words, uint32_t n) { for (uint32_t i = 0; i < n; i++) free(words[i]); free(words); }

static void box_gone(struct chooser *c, bool close) {
  if (!c->box_id) return;
  if (close) ossys_desktop_window_close(c->box);
  ossys_drop(c->box);
  free(c->target);
  c->target = NULL;
  c->box_id = 0;
}

static void forget(struct chooser *c, bool close) {
  box_gone(c, true);
  for (uint32_t i = 0; i < c->nfilters; i++) { free(c->filters[i].name); words_free(c->filters[i].patterns, c->filters[i].n); }
  for (uint32_t i = 0; i < c->nquestions; i++) { free(c->questions[i].label); free(c->questions[i].value); words_free(c->questions[i].options, c->questions[i].n); }
  free(c->filters);
  free(c->questions);
  words_free(c->buttons, c->nbuttons);
  free(c->name);
  free(c->more);
  for (struct chooser **at = &choosers; *at; at = &(*at)->next) if (*at == c) { *at = c->next; break; }
  if (close) ossys_desktop_window_close(c->win);
  entries_free(&c->entries);
  want_none(c);
  free(c->shown);
  free(c->shown_name);
  free(c->selection);
  free(c->path);
  free(c->types);
  free(c->words);
  free(c->bar);
  free(c);
}

/* The user's answer (none: cancelled) sent; then the window gone. */
static void reply(struct chooser *c, const char *paths[], uint32_t n) {
  ossys_string_list_t chosen = { paths, n };
  if (!c->asks) { ossys_desktop_wimp_answer_file_choice(ossys_wimp(), c->number, chosen, NULL); return; }
  const char **values = ossys_alloc((c->nquestions + 1) * sizeof *values);
  for (uint32_t i = 0; i < c->nquestions; i++) values[i] = c->questions[i].value;
  ossys_desktop_wimp_answer_file_ask(ossys_wimp(), c->number, chosen, (ossys_desktop_file_answer_t){ c->pressed, c->filter, { values, c->nquestions }, c->hidden }, NULL);
}

static void answer(struct chooser *c, const char *paths[], uint32_t n) {
  take_values(c);
  if (n == 0 && c->pressed > 0) c->pressed = 0;
  reply(c, paths, n);
  forget(c, true);
}

/* A box over the chooser: a question, or (`field`) a name to type. */
static void ask(struct chooser *c, const char *words, const char *field, const char *yes) {
  const char *buttons[] = { "Cancel", yes };
  box_gone(c, true);
  if (ossys_desktop_wimp_create_box(ossys_wimp(), "Message from Filer", words, (ossys_string_option_t){ field != NULL, field ? field : "" }, (ossys_string_list_t){ buttons, 2 }, &c->box, NULL) != 0) return;
  ossys_desktop_window_id(c->box, &c->box_id);
}

/* Save: the name in the field, in the directory shown (a path typed there goes elsewhere; a directory is gone into). */
static void save_here(struct chooser *c) {
  take_values(c);
  const char *name = c->name;
  while (*name == ' ') name++;
  if (!*name) { status(c, "Type a name to save as"); return; }
  const char *path = name[0] == '/' ? text("%s", name) : name[0] == '~' && (!name[1] || name[1] == '/') ? text("%s%s", HOME, name + 1) : join(c->path, name);
  struct stat st;
  if (stat(path, &st) == 0) {
    if (S_ISDIR(st.st_mode)) {
      if (!show(c, path)) { status(c, text("'%s' cannot be read", path)); return; }
      free(c->name);
      c->name = keep("");
      toolbar(c, true);
      return;
    }
    if (c->replace) {
      char *kept = keep(path);
      ask(c, text("'%s' already exists in %s. Replace it?", leaf(path), parent(path)), NULL, "Replace");
      c->target = kept;
      return;
    }
  } else if (path[strlen(path) - 1] == '/' || stat(parent(path), &st) != 0 || !S_ISDIR(st.st_mode)) { status(c, text("'%s' was not found", parent(path))); return; }
  const char *one[] = { path };
  answer(c, one, 1);
}

/* The box's answer: a directory to make and go into, or a file to replace. */
static void box_answered(struct chooser *c, const event_t *e) {
  char *target = c->target ? keep(c->target) : NULL, *typed_name = keep(e->text);
  const char *name = typed_name;
  box_gone(c, false);
  while (*name == ' ') name++;
  if (e->index == 1 && target) { const char *one[] = { target }; answer(c, one, 1); }
  else if (e->index == 1 && *name) {
    const char *path = join(c->path, name);
    if (strchr(name, '/')) status(c, "A name has no '/' in it");
    else if (mkdir(path, 0777) != 0) status(c, text("Could not make '%s': %s", name, strerror(errno)));
    else { view_changed(c->path); show(c, path); }
  }
  free(target);
  free(typed_name);
}

/* A path chosen or gone to: a directory is shown (or, choosing a directory, chosen if `choose`); a file is chosen. */
static void go(struct chooser *c, const char *path, bool choose) {
  struct stat st;
  if (stat(path, &st) != 0) { status(c, text("'%s' was not found", path)); return; }
  if (c->save && !S_ISDIR(st.st_mode)) { status(c, text("'%s' is not a directory", path)); return; }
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
  const char *got = in_field(c);
  if (!got) return NULL;
  while (*got == ' ') got++;
  if (!*got) return NULL;
  char *path = text("%s", got);
  for (size_t len = strlen(path); len > 1 && (path[len - 1] == ' ' || path[len - 1] == '/'); len--) path[len - 1] = 0;
  if (path[0] == '~') return text("%s%s", HOME, path + 1);
  return path[0] == '/' ? path : join(c->path, path);
}

/* A list of a reply's words, the caller's to free. */
static char **words_kept(const ossys_string_list_t *l) {
  char **out = grab((l->len + 1) * sizeof *out);
  for (uint32_t i = 0; i < l->len; i++) out[i] = keep(l->items[i]);
  return out;
}

/* The whole of a request made by ask-file, taken up (its words last only until the next event). */
static bool take_ask(struct chooser *c) {
  ossys_desktop_file_ask_t a;
  if (ossys_desktop_wimp_file_asked(ossys_wimp(), c->number, &a, NULL) != 0) return false;
  c->asks = true;
  c->several = a.kind == OSSYS_DESKTOP_FILE_ASK_KIND_OPEN_SEVERAL;
  c->directory = a.kind == OSSYS_DESKTOP_FILE_ASK_KIND_DIRECTORY;
  c->save = a.kind == OSSYS_DESKTOP_FILE_ASK_KIND_SAVE;
  c->replace = a.replace;
  c->hidden = a.hidden;
  c->name = keep(a.name);
  c->more = keep(a.more);
  c->filters = grab((a.filters.len + 1) * sizeof *c->filters);
  for (uint32_t i = 0; i < a.filters.len; i++) {
    const ossys_desktop_file_filter_t *f = &a.filters.items[i];
    /* (Two of one name are told apart, as the pull-down gives back only its words.) */
    int same = 1;
    for (uint32_t j = 0; j < i; j++) if (!strcmp(a.filters.items[j].name, f->name)) same++;
    c->filters[i] = (struct type){ same > 1 ? keepf("%s (%d)", f->name, same) : keep(f->name), words_kept(&f->patterns), f->patterns.len };
  }
  c->nfilters = a.filters.len;
  c->filter = a.filter;
  c->questions = grab((a.questions.len + 1) * sizeof *c->questions);
  for (uint32_t i = 0; i < a.questions.len; i++) {
    const ossys_desktop_file_question_t *q = &a.questions.items[i];
    c->questions[i] = (struct question){ keep(q->label), keep(q->value), words_kept(&q->options), q->options.len };
  }
  c->nquestions = a.questions.len;
  c->buttons = words_kept(&a.buttons);
  c->nbuttons = a.buttons.len;
  return true;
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
  if (strstr(lines[4], "asked") && !take_ask(c)) { free(all); free(c->types); free(c); return; }
  const char *what = c->save ? "where to save a file" : c->directory ? "a directory" : c->several ? "files" : "a file";
  c->words = keep(lines[1]);
  const char *asks = c->save ? "asks" : "asks for", *title = text("%s %s %s", lines[0], asks, what);
  if (ossys_desktop_wimp_create_icons(ossys_wimp(), title, &c->win, NULL) != 0) {
    free(all);
    reply(c, NULL, 0);
    forget(c, false);
    return;
  }
  ossys_desktop_window_id(c->win, &c->id);
  ossys_desktop_window_set_help(c->win, text("The system's file chooser: %s %s %s. Only what you %s here is given to it.", lines[0], asks, what, c->save ? "save to" : "open"));
  const char *display = option("filer.display");
  if (strcmp(display, "Large icons") && *display) ossys_desktop_window_set_layout(c->win, !strcmp(display, "Small icons") ? OSSYS_DESKTOP_LAYOUT_SMALL : OSSYS_DESKTOP_LAYOUT_FULL);
  c->next = choosers;
  choosers = c;
  c->path = keep(HOME);
  if (!(*lines[2] && show(c, lines[2])) && !show(c, HOME)) show(c, "/");
  free(all);
  ossys_desktop_window_focus(c->win);
  /* (Saving: the name's field has the keyboard, once the window has it.) */
  if (c->save) { c->fresh = true; toolbar(c, true); }
}

bool chooser_handle(const event_t *e) {
  if (e->kind == EVENT(FILE_CHOICE_ASKED)) { asked(e); return true; }
  struct chooser *c = by_window(e->target);
  if (!c) return false;
  if (c->box_id && e->target == c->box_id) {
    if (e->kind == EVENT(BOX_CHOICE)) box_answered(c, e);
    else if (e->kind == EVENT(WINDOW_CLOSED)) box_gone(c, false);
    return true;
  }
  const struct entry *entry = e->index >= 0 && e->index < c->entries.len ? &c->entries.items[e->index] : NULL;
  switch (e->kind) {
    case EVENT(WINDOW_CLOSED):
      reply(c, NULL, 0);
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
      preview_selection(c);
      /* (Saving: the name of the file clicked is the one offered.) */
      if (c->save && c->selected == 1 && entry && !entry->directory) {
        take_values(c);
        free(c->name);
        c->name = keep(entry->name);
        toolbar(c, true);
      }
      break;
    case EVENT(ITEM_OPEN):
      if (!entry) break;
      if (c->save && !entry->directory) {
        take_values(c);
        free(c->name);
        c->name = keep(entry->name);
        toolbar(c, true);
        save_here(c);
      } else go(c, join(c->path, entry->name), false);
      break;
    case EVENT(FORM_CHANGED):
      if (!strcmp(e->text, "types")) { take_values(c); show(c, c->path); }
      break;
    case EVENT(KEY_PRESS): if (!strcmp(e->text, "Escape")) answer(c, NULL, 0); break;
    case EVENT(FORM_BUTTON): {
      char *pressed = keep(e->text);
      bool other = pressed[0] == 'b' && pressed[1] >= '1' && pressed[1] <= '9', field = !strcmp(pressed, "path"), named = !strcmp(pressed, "name");
      c->pressed = other ? atoi(pressed + 1) : 0;
      const char *path = field || other || !strcmp(pressed, "open") ? typed(c) : NULL;
      if (!strcmp(pressed, "cancel")) answer(c, NULL, 0);
      else if (!strcmp(pressed, "more")) { c->pressed = -1; answer(c, NULL, 0); }
      else if (!strcmp(pressed, "up")) show(c, parent(c->path));
      else if (!strcmp(pressed, "home")) show(c, HOME);
      else if (!strcmp(pressed, "hidden")) { take_values(c); c->hidden = !c->hidden; show(c, c->path); toolbar(c, true); }
      else if (!strcmp(pressed, "new")) ask(c, text("Name of the new directory in %s:", c->path), "Directory", "Create");
      /* (Saving, a path typed that is not the directory shown is gone to; Save itself then saves there.) */
      else if (c->save) {
        if (path && strcmp(path, c->path)) go(c, path, false);
        if (named || (!field && (!path || !strcmp(path, c->path)))) save_here(c);
      }
      /* (Return in the field, or Open, with a path typed that is not the directory shown goes to it, or chooses it; with
         the directory shown there, both open what is selected.) */
      else if (path && strcmp(path, c->path)) go(c, path, true);
      else open_selected(c);
      free(pressed);
      break;
    }
    default: break;
  }
  return true;
}
