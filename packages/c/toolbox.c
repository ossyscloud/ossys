/* The Toolbox (ossys/toolbox.h): a Res file's objects over the Wimp, with the template loader
   (templates.c) as its Window part. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include "ossys/toolbox.h"
#include "json.h"

#define MOST_ACTIONS 256

static const char *const CLASSES[] = { "Window", "Menu", "ProgInfo", "SaveAs", "FileInfo", "Quit", "DCS", "Iconbar" };

typedef struct { char *name; jnode *body; const char *cls; } object;
typedef struct { uint32_t id; const char *object; ossys_template_window *w; } made;
enum { BOX_MESSAGE, BOX_ASK, BOX_SAVE };
typedef struct { uint32_t id; const char *object; uint32_t window; char *why; int kind; ossys_handle handle; } box; /* (why: malloc'd) */
typedef struct { uint32_t window; const char *menu; } attached;
typedef struct { uint32_t window; ossys_handle handle; const char *dcs; } changed;
typedef struct { uint32_t window; ossys_handle handle; char *title; } titled;
typedef struct { const char *object; ossys_handle icon; uint32_t id; } icon;
enum { ACT_NONE, ACT_ENTRY, ACT_SAVE };
/* (up: for an entry held by another entry, that entry's place in the menu shown; else -1.) */
typedef struct { int kind; const char *menu; const jnode *entry; const char *sub; const char *cls; int up; } action;

struct ossys_toolbox {
  jnode *root;
  jnode **included;
  unsigned n_included;
  object *objects;
  unsigned n_objects;
  char *directory, *app;
  made *made; unsigned n_made;
  box *boxes; unsigned n_boxes;
  attached *attached; unsigned n_attached;
  changed *changed; unsigned n_changed;
  titled *titles; unsigned n_titles;
  icon *icons; unsigned n_icons;
  action actions[MOST_ACTIONS];
  unsigned n_actions;
  uint32_t menu_from;
  /* What a menu shown holds until the next is shown: its entries' texts and info lines. */
  char **menu_text; unsigned n_menu_text;
  /* What an event hands back, until the next. */
  char ev_name[256], ev_component[128], *ev_value;
  ossys_template_window *dead;
  char room[32];
};

#define GROW(array, count) do { void *more_ = realloc((array), ((count) + 1) * sizeof *(array)); if (!more_) abort(); (array) = more_; } while (0)

static object *find(const ossys_toolbox *tb, const char *name) {
  for (unsigned i = 0; name && i < tb->n_objects; i++) if (!strcmp(tb->objects[i].name, name)) return &tb->objects[i];
  return NULL;
}
static const char *first_of(const ossys_toolbox *tb, const char *cls) {
  for (unsigned i = 0; i < tb->n_objects; i++) if (!strcmp(tb->objects[i].cls, cls)) return tb->objects[i].name;
  return NULL;
}
static bool is(const object *o, const char *cls) { return o && !strcmp(o->cls, cls); }

static void add_object(ossys_toolbox *tb, const char *name, jnode *body, const char *cls) {
  GROW(tb->objects, tb->n_objects);
  tb->objects[tb->n_objects++] = (object){ strdup(name), body, cls };
}

/* A key of the application's !Info (lines `key = "value"`), into `out`. */
static const char *bang_info(const ossys_toolbox *tb, const char *key, char *out, size_t room) {
  char path[1024], line[512];
  *out = 0;
  snprintf(path, sizeof path, "%s/!Info", tb->directory);
  FILE *f = fopen(path, "r");
  if (!f) return out;
  size_t len = strlen(key);
  while (fgets(line, sizeof line, f)) {
    char *p = line;
    while (*p == ' ') p++;
    if (strncmp(p, key, len) != 0) continue;
    p += len;
    while (*p == ' ') p++;
    if (*p++ != '=') continue;
    while (*p == ' ') p++;
    if (*p++ != '"') continue;
    char *end = strchr(p, '"');
    if (end) { *end = 0; snprintf(out, room, "%s", p); break; }
  }
  fclose(f);
  return out;
}

ossys_toolbox *ossys_toolbox_parse(const char *text, const char *directory) {
  int at = 0;
  jnode *root = jparse(text, &at);
  if (!root) { char why[64]; snprintf(why, sizeof why, "not JSON (near character %d)", at); jwhy(why); return NULL; }
  const jnode *objects = jget(root, "objects");
  if (strcmp(jstr(root, "format", ""), "ossys-res") != 0 || !objects || objects->type != J_OBJ) { jwhy("not a Res file"); jfree(root); return NULL; }
  ossys_toolbox *tb = calloc(1, sizeof *tb);
  if (!tb) { jfree(root); return NULL; }
  tb->root = root;
  tb->directory = strdup(directory ? directory : ".");
  /* Every window of the Templates files it includes, as Window objects. */
  const jnode *include = jget(root, "include");
  for (unsigned i = 0; include && include->type == J_ARR && i < include->n; i++) {
    if (include->items[i]->type != J_STR) continue;
    char path[1024];
    snprintf(path, sizeof path, "%s/%s", tb->directory, include->items[i]->str);
    char *t = jread_file(path);
    jnode *file = t ? jparse(t, NULL) : NULL;
    free(t);
    jnode *windows = file ? jget(file, "windows") : NULL;
    if (!windows || windows->type != J_OBJ) { jfree(file); char why[1100]; snprintf(why, sizeof why, "%s: not a templates file", path); jwhy(why); ossys_toolbox_free(tb); return NULL; }
    GROW(tb->included, tb->n_included);
    tb->included[tb->n_included++] = file;
    for (unsigned w = 0; w < windows->n; w++) add_object(tb, windows->keys[w], windows->items[w], "Window");
  }
  for (unsigned i = 0; i < objects->n; i++) {
    const char *cls = jstr(objects->items[i], "class", "");
    unsigned c = 0;
    while (c < sizeof CLASSES / sizeof CLASSES[0] && strcmp(CLASSES[c], cls)) c++;
    if (c == sizeof CLASSES / sizeof CLASSES[0]) {
      char why[256];
      snprintf(why, sizeof why, "object '%s': no such class '%s'", objects->keys[i], cls);
      jwhy(why);
      ossys_toolbox_free(tb);
      return NULL;
    }
    add_object(tb, objects->keys[i], objects->items[i], CLASSES[c]);
  }
  /* The application's name, for its messages and its Info. */
  const char *info = first_of(tb, "ProgInfo");
  char name[128];
  const char *given = info ? jstr(find(tb, info)->body, "name", "") : "";
  if (!*given) given = bang_info(tb, "name", name, sizeof name);
  if (!*given) {
    const char *slash = strrchr(tb->directory, '/');
    given = slash ? slash + 1 : tb->directory;
    if (*given == '!') given++;
  }
  tb->app = strdup(*given && strcmp(given, ".") ? given : "this program");
  for (unsigned i = 0; i < tb->n_objects; i++)
    if (jbool(tb->objects[i].body, "auto", false)) ossys_toolbox_create(tb, tb->objects[i].name, NULL, NULL);
  return tb;
}

ossys_toolbox *ossys_toolbox_load(const char *path) {
  char where[1024];
  if (!path) { const char *app = getenv("APP"); snprintf(where, sizeof where, "%s/Res", app ? app : "."); path = where; }
  char *text = jread_file(path);
  if (!text) return NULL;
  char directory[1024];
  snprintf(directory, sizeof directory, "%s", path);
  char *slash = strrchr(directory, '/');
  if (slash) *slash = 0; else snprintf(directory, sizeof directory, ".");
  ossys_toolbox *tb = ossys_toolbox_parse(text, directory);
  free(text);
  return tb;
}

static void forget_menu_text(ossys_toolbox *tb) {
  for (unsigned i = 0; i < tb->n_menu_text; i++) free(tb->menu_text[i]);
  free(tb->menu_text);
  tb->menu_text = NULL;
  tb->n_menu_text = 0;
}

void ossys_toolbox_free(ossys_toolbox *tb) {
  if (!tb) return;
  for (unsigned i = 0; i < tb->n_made; i++) ossys_template_close(tb->made[i].w);
  if (tb->dead) ossys_template_close(tb->dead);
  for (unsigned i = 0; i < tb->n_objects; i++) free(tb->objects[i].name);
  for (unsigned i = 0; i < tb->n_included; i++) jfree(tb->included[i]);
  forget_menu_text(tb);
  for (unsigned i = 0; i < tb->n_titles; i++) free(tb->titles[i].title);
  free(tb->titles);
  for (unsigned i = 0; i < tb->n_boxes; i++) free(tb->boxes[i].why);
  free(tb->objects); free(tb->included); free(tb->made); free(tb->boxes); free(tb->attached); free(tb->changed); free(tb->icons);
  free(tb->ev_value); free(tb->directory); free(tb->app);
  jfree(tb->root);
  free(tb);
}

const char *ossys_toolbox_class(const ossys_toolbox *tb, const char *name) { const object *o = find(tb, name); return o ? o->cls : NULL; }
const char *ossys_toolbox_app(const ossys_toolbox *tb) { return tb->app; }

/* ---- Facts for ProgInfo and FileInfo: a box's lines, "title<tab>sprite" then "Label: value" ---- */

static char *kept(ossys_toolbox *tb, char *text) {
  GROW(tb->menu_text, tb->n_menu_text);
  tb->menu_text[tb->n_menu_text++] = text;
  return text;
}
static char *format(const char *fmt, const char *a, const char *b) {
  size_t n = (size_t)snprintf(NULL, 0, fmt, a, b) + 1;
  char *s = malloc(n);
  if (s) snprintf(s, n, fmt, a, b);
  return s;
}

/* The lines of a ProgInfo's or FileInfo's box (malloc'd, `count` of them; each freed by the caller). */
static char **info_lines(ossys_toolbox *tb, const object *o, unsigned *count) {
  char **lines = calloc(7, sizeof *lines), value[256], more[256], date[64], size[48];
  unsigned n = 0;
  const jnode *b = o->body;
  if (is(o, "ProgInfo")) {
    char sprite[160];
    snprintf(sprite, sizeof sprite, "!%s", tb->app);
    for (char *c = sprite; *c; c++) if (*c >= 'A' && *c <= 'Z') *c = (char)(*c - 'A' + 'a');
    lines[n++] = format("%s\t%s", jstr(b, "title", "About this program"), jstr(b, "sprite", sprite));
    const char *keys[] = { "name", "purpose", "author", "licence", "version" }, *labels[] = { "Name", "Purpose", "Author", "Licence", "Version" };
    for (unsigned k = 0; k < 5; k++) {
      const char *v = jtext(jget(b, keys[k]), value);
      if (!*v) v = k == 0 ? tb->app : bang_info(tb, keys[k], more, sizeof more);
      if (*v) lines[n++] = format("%s: %s", labels[k], v);
    }
  } else {
    const char *file = jstr(b, "file", ""), *type = jstr(b, "type", "");
    const jnode *s = jget(b, "size"), *d = jget(b, "date");
    struct stat st;
    snprintf(size, sizeof size, "%s%s", s ? jtext(s, value) : "", s ? " bytes" : "");
    snprintf(date, sizeof date, "%s", d ? jtext(d, more) : "");
    if (*file == '/' && (!s || !d) && stat(file, &st) == 0) {
      if (!s) snprintf(size, sizeof size, "%lld bytes", (long long)st.st_size);
      if (!d) { struct tm tm; time_t t = st.st_mtime; localtime_r(&t, &tm); strftime(date, sizeof date, "%H:%M:%S %d-%b-%Y", &tm); }
    }
    char sprite[64];
    snprintf(sprite, sizeof sprite, "file_%s", *type ? type : "xxx");
    lines[n++] = format("%s\t%s", jstr(b, "title", "About this file"), jstr(b, "sprite", sprite));
    lines[n++] = format("%s: %s", "Modified", jbool(b, "modified", false) ? "YES" : "NO");
    if (*type) lines[n++] = format("%s: %s", "Type", type);
    if (*file) lines[n++] = format("%s: %s", "Name", file);
    if (*size) lines[n++] = format("%s: %s", "Size", size);
    if (*date) lines[n++] = format("%s: %s", "Date", date);
  }
  *count = n;
  return lines;
}

/* A ProgInfo or FileInfo as a window's body: its sprite and a display field for each fact (into the tree, kept). */
static jnode *info_body(ossys_toolbox *tb, const object *o) {
  unsigned n;
  char **lines = info_lines(tb, o, &n);
  size_t room = 4096;
  char *text = malloc(room);
  size_t len = 0;
  char *tab = strchr(lines[0], '\t');
  if (tab) *tab = 0;
#define PUT(...) do { int w_ = snprintf(text + len, room - len, __VA_ARGS__); if (w_ > 0) len += (size_t)w_ < room - len ? (size_t)w_ : room - len - 1; } while (0)
  PUT("{\"title\":\"%s\",\"layout\":\"absolute\",\"width\":356,\"height\":%d,\"flags\":{\"closable\":true},\"gadgets\":[{\"type\":\"sprite\",\"name\":\"icon\",\"value\":\"%s\",\"x\":0,\"y\":0,\"width\":40,\"height\":40}",
      lines[0], n > 2 ? 30 * (int)(n - 1) - 4 : 40, tab ? tab + 1 : "");
  for (unsigned i = 1; i < n; i++) {
    char *colon = strstr(lines[i], ": ");
    if (!colon) continue;
    *colon = 0;
    char lower[32];
    snprintf(lower, sizeof lower, "%s", lines[i]);
    for (char *c = lower; *c; c++) if (*c >= 'A' && *c <= 'Z') *c = (char)(*c - 'A' + 'a');
    PUT(",{\"type\":\"label\",\"name\":\"label-%s\",\"text\":\"%s\",\"x\":50,\"y\":%u,\"width\":70,\"height\":22},{\"type\":\"display\",\"name\":\"%s\",\"value\":\"",
        lower, lines[i], 30 * (i - 1) + 3, lower);
    for (const char *c = colon + 2; *c; c++) { if (*c == '"' || *c == '\\') PUT("\\"); PUT("%c", *c); }
    PUT("\",\"x\":126,\"y\":%u,\"width\":230,\"height\":26}", 30 * (i - 1));
  }
  PUT("]}");
#undef PUT
  for (unsigned i = 0; i < n; i++) free(lines[i]);
  free(lines);
  jnode *body = jparse(text, NULL);
  free(text);
  if (body) { GROW(tb->included, tb->n_included); tb->included[tb->n_included++] = body; }
  return body;
}

/* ---- Making and showing ---- */

static made *made_by_id(ossys_toolbox *tb, uint32_t id) {
  for (unsigned i = 0; i < tb->n_made; i++) if (tb->made[i].id == id) return &tb->made[i];
  return NULL;
}
static const char *attached_menu(ossys_toolbox *tb, uint32_t window) {
  for (unsigned i = 0; i < tb->n_attached; i++) if (tb->attached[i].window == window) return tb->attached[i].menu;
  return NULL;
}
void ossys_toolbox_attach_menu(ossys_toolbox *tb, uint32_t window, const char *menu) {
  object *m = find(tb, menu);
  for (unsigned i = 0; i < tb->n_attached; i++) if (tb->attached[i].window == window) { tb->attached[i].menu = m ? m->name : NULL; return; }
  if (!m) return;
  GROW(tb->attached, tb->n_attached);
  tb->attached[tb->n_attached++] = (attached){ window, m->name };
}
static titled *title_of(ossys_toolbox *tb, uint32_t window) {
  for (unsigned i = 0; i < tb->n_titles; i++) if (tb->titles[i].window == window) return &tb->titles[i];
  return NULL;
}
static bool is_changed(const ossys_toolbox *tb, uint32_t window) {
  for (unsigned i = 0; i < tb->n_changed; i++) if (tb->changed[i].window == window) return true;
  return false;
}
static void show_title(ossys_toolbox *tb, const titled *t) {
  char *shown = format("%s%s", is_changed(tb, t->window) ? "* " : "", t->title);
  if (shown) ossys_desktop_window_set_title(t->handle, shown);
  free(shown);
}
static void keep_title(ossys_toolbox *tb, uint32_t window, ossys_handle handle, const char *title) {
  titled *t = title_of(tb, window);
  if (!t) { GROW(tb->titles, tb->n_titles); t = &tb->titles[tb->n_titles++]; *t = (titled){ window, handle, NULL }; }
  free(t->title);
  t->title = strdup(title ? title : "");
  t->handle = handle;
}
void ossys_toolbox_set_title(ossys_toolbox *tb, ossys_handle window, const char *title) {
  uint32_t id = 0;
  ossys_desktop_window_id(window, &id);
  keep_title(tb, id, window, title);
  show_title(tb, title_of(tb, id));
}
static void note_made(ossys_toolbox *tb, object *o, ossys_template_window *w, const jnode *body, const char *title) {
  GROW(tb->made, tb->n_made);
  tb->made[tb->n_made++] = (made){ ossys_template_id(w), o->name, w };
  keep_title(tb, ossys_template_id(w), ossys_template_handle(w), title ? title : jstr(body, "title", o->name));
  const char *menu = jstr(o->body, "menu", "");
  if (*menu) ossys_toolbox_attach_menu(tb, ossys_template_id(w), menu);
}

static ossys_desktop_bar_side_t side_of(const jnode *b) { return !strcmp(jstr(b, "side", "right"), "left") ? OSSYS_DESKTOP_BAR_SIDE_LEFT : OSSYS_DESKTOP_BAR_SIDE_RIGHT; }

ossys_template_window *ossys_toolbox_create(ossys_toolbox *tb, const char *name, const char *title, const ossys_template_place_t *place) {
  object *o = find(tb, name);
  if (!o) { char why[160]; snprintf(why, sizeof why, "no object '%s' in the Res file", name); jwhy(why); return NULL; }
  if (is(o, "Window")) {
    ossys_template_window *w = ossys__template_from(o->body, o->name, title, place);
    if (w) note_made(tb, o, w, o->body, title);
    return w;
  }
  if (is(o, "Iconbar")) {
    if (ossys_toolbox_icon(tb, name, NULL)) return NULL;
    ossys_handle h = 0;
    char sprite[160];
    snprintf(sprite, sizeof sprite, "!%s", tb->app);
    for (char *c = sprite; *c; c++) if (*c >= 'A' && *c <= 'Z') *c = (char)(*c - 'A' + 'a');
    int r = jbool(o->body, "applet", false)
      ? ossys_desktop_wimp_create_applet(ossys_wimp(), jstr(o->body, "text", tb->app), (uint32_t)jint(o->body, "width"), side_of(o->body), &h, NULL)
      : ossys_desktop_wimp_create_icon(ossys_wimp(), jstr(o->body, "text", tb->app), jstr(o->body, "sprite", sprite), side_of(o->body), &h, NULL);
    if (r != 0) { jwhy("no icon: no desktop"); return NULL; }
    uint32_t id = 0;
    ossys_desktop_icon_id(h, &id);
    GROW(tb->icons, tb->n_icons);
    tb->icons[tb->n_icons++] = (icon){ o->name, h, id };
    return NULL;
  }
  ossys_toolbox_show(tb, name, place);
  return NULL;
}

ossys_template_window *ossys_toolbox_window(ossys_toolbox *tb, const char *name) {
  /* (The first made of it that show() made: a Window shown, ProgInfo or FileInfo.) */
  object *o = find(tb, name);
  for (unsigned i = 0; o && i < tb->n_made; i++) if (tb->made[i].object == o->name) return tb->made[i].w;
  return NULL;
}

ossys_handle ossys_toolbox_icon(ossys_toolbox *tb, const char *name, uint32_t *id) {
  for (unsigned i = 0; i < tb->n_icons; i++) if (!strcmp(tb->icons[i].object, name)) { if (id) *id = tb->icons[i].id; return tb->icons[i].icon; }
  return 0;
}

static box *add_box(ossys_toolbox *tb, ossys_handle h, const char *object, uint32_t window, const char *why, int kind) {
  uint32_t id = 0;
  ossys_desktop_window_id(h, &id);
  GROW(tb->boxes, tb->n_boxes);
  tb->boxes[tb->n_boxes] = (box){ id, object, window, strdup(why ? why : ""), kind, h };
  return &tb->boxes[tb->n_boxes++];
}
static box *box_by_id(ossys_toolbox *tb, uint32_t id) {
  for (unsigned i = 0; i < tb->n_boxes; i++) if (tb->boxes[i].id == id) return &tb->boxes[i];
  return NULL;
}
static void drop_box(ossys_toolbox *tb, box *b) { free(b->why); *b = tb->boxes[--tb->n_boxes]; }

void ossys_toolbox_say(ossys_toolbox *tb, const char *message) {
  char title[192];
  snprintf(title, sizeof title, "Message from %s", tb->app);
  static const char *ok[] = { "OK" };
  ossys_handle h;
  if (ossys_desktop_wimp_create_box(ossys_wimp(), title, message, (ossys_string_option_t){ false, NULL }, (ossys_string_list_t){ ok, 1 }, &h, NULL) == 0)
    add_box(tb, h, NULL, 0, "", BOX_MESSAGE);
}

static int show_ask(ossys_toolbox *tb, object *o, uint32_t window, const char *why, const char *said) {
  const char *buttons[3] = { "Discard", "Cancel", "Save" };
  uint32_t n_buttons = 3;
  const jnode *given = jget(o->body, "buttons");
  if (given && given->type == J_ARR && given->n > 0) n_buttons = given->n < 3 ? given->n : 3;
  for (unsigned i = 0; given && given->type == J_ARR && i < given->n && i < 3; i++) if (given->items[i]->type == J_STR) buttons[i] = given->items[i]->str;
  char title[192], files[48];
  snprintf(title, sizeof title, "Message from %s", tb->app);
  snprintf(files, sizeof files, "%u file%s modified", tb->n_changed, tb->n_changed == 1 ? "" : "s");
  const char *message = said && *said ? said : jstr(o->body, "message", is(o, "Quit") ? files : "This document has changes that have not been saved.");
  ossys_handle h;
  if (ossys_desktop_wimp_create_box(ossys_wimp(), jstr(o->body, "title", title), message, (ossys_string_option_t){ false, NULL }, (ossys_string_list_t){ buttons, n_buttons }, &h, NULL) != 0) return -1;
  add_box(tb, h, o->name, window, why, BOX_ASK);
  return 0;
}

int ossys_toolbox_show(ossys_toolbox *tb, const char *name, const ossys_template_place_t *place) {
  object *o = find(tb, name);
  if (!o) return -1;
  if (is(o, "Window") || is(o, "ProgInfo") || is(o, "FileInfo")) {
    ossys_template_window *w = ossys_toolbox_window(tb, name);
    if (w) return ossys_desktop_window_raise(ossys_template_handle(w));
    const jnode *body = is(o, "Window") ? o->body : info_body(tb, o);
    if (!body || !(w = ossys__template_from(body, o->name, NULL, place))) return -1;
    note_made(tb, o, w, body, NULL);
    return 0;
  }
  if (is(o, "Menu")) return ossys_toolbox_show_menu(tb, name, 0);
  if (is(o, "SaveAs")) {
    char sprite[64];
    snprintf(sprite, sizeof sprite, "file_%s", jstr(o->body, "type", "text"));
    ossys_handle h;
    if (ossys_desktop_wimp_create_save(ossys_wimp(), jstr(o->body, "title", "Save as"), jstr(o->body, "file", ""), jstr(o->body, "sprite", sprite), &h, NULL) != 0) return -1;
    add_box(tb, h, o->name, 0, "", BOX_SAVE);
    return 0;
  }
  if (is(o, "Quit") || is(o, "DCS")) return show_ask(tb, o, 0, "menu", NULL);
  if (!ossys_toolbox_icon(tb, name, NULL)) ossys_toolbox_create(tb, name, NULL, place);
  return ossys_toolbox_icon(tb, name, NULL) ? 0 : -1;
}

int ossys_toolbox_ask(ossys_toolbox *tb, const char *name, uint32_t window, const char *message, const char *why) {
  object *o = find(tb, name);
  if (!is(o, "Quit") && !is(o, "DCS")) return -1;
  return show_ask(tb, o, window, why, message);
}

static void forget_window(ossys_toolbox *tb, uint32_t id) {
  for (unsigned i = 0; i < tb->n_made; i++) if (tb->made[i].id == id) { tb->made[i] = tb->made[--tb->n_made]; break; }
  for (unsigned i = 0; i < tb->n_attached; i++) if (tb->attached[i].window == id) { tb->attached[i] = tb->attached[--tb->n_attached]; break; }
  for (unsigned i = 0; i < tb->n_changed; i++) if (tb->changed[i].window == id) { tb->changed[i] = tb->changed[--tb->n_changed]; break; }
  for (unsigned i = 0; i < tb->n_titles; i++) if (tb->titles[i].window == id) { free(tb->titles[i].title); tb->titles[i] = tb->titles[--tb->n_titles]; break; }
}

void ossys_toolbox_hide(ossys_toolbox *tb, const char *name) {
  ossys_template_window *w = ossys_toolbox_window(tb, name);
  if (w) { forget_window(tb, ossys_template_id(w)); ossys_template_close(w); }
  object *o = find(tb, name);
  if (!o) return;
  for (unsigned i = 0; i < tb->n_boxes; i++)
    if (tb->boxes[i].object == o->name && tb->boxes[i].kind == BOX_SAVE) { ossys_drop(tb->boxes[i].handle); drop_box(tb, &tb->boxes[i]); i--; }
  for (unsigned i = 0; i < tb->n_icons; i++)
    if (tb->icons[i].object == o->name) { ossys_desktop_icon_remove(tb->icons[i].icon); ossys_drop(tb->icons[i].icon); tb->icons[i] = tb->icons[--tb->n_icons]; break; }
}

void ossys_toolbox_take_icon(ossys_toolbox *tb, const char *name, ossys_handle handle) {
  object *o = find(tb, name);
  if (!is(o, "Iconbar") || !handle || ossys_toolbox_icon(tb, name, NULL)) return;
  uint32_t id = 0;
  ossys_desktop_icon_id(handle, &id);
  GROW(tb->icons, tb->n_icons);
  tb->icons[tb->n_icons++] = (icon){ o->name, handle, id };
}

void ossys_toolbox_close(ossys_toolbox *tb, ossys_template_window *w) {
  if (!w) return;
  forget_window(tb, ossys_template_id(w));
  ossys_template_close(w);
}

/* ---- Properties ---- */

const char *ossys_toolbox_get(ossys_toolbox *tb, const char *name, const char *key) {
  object *o = find(tb, name);
  return o ? jtext(jget(o->body, key), tb->room) : "";
}

int ossys_toolbox_set(ossys_toolbox *tb, const char *name, const char *key, const char *value) {
  object *o = find(tb, name);
  if (!o || jset(o->body, key, value) != 0) return -1;
  ossys_handle h = ossys_toolbox_icon(tb, name, NULL);
  if (h && !strcmp(key, "text")) ossys_desktop_icon_set_name(h, value);
  if (h && !strcmp(key, "width")) ossys_desktop_icon_set_width(h, (uint32_t)atoi(value));
  ossys_template_window *w = ossys_toolbox_window(tb, name);
  if (w && !strcmp(key, "title")) ossys_toolbox_set_title(tb, ossys_template_handle(w), value);
  return 0;
}

int ossys_toolbox_entry(ossys_toolbox *tb, const char *menu, const char *entry, const char *key, const char *value) {
  object *o = find(tb, menu);
  jnode *entries = o ? jget(o->body, "entries") : NULL;
  for (unsigned i = 0; entries && entries->type == J_ARR && i < entries->n; i++)
    if (!strcmp(jstr(entries->items[i], "name", ""), entry)) return jset(entries->items[i], key, value);
  return -1;
}

/* Text as a JSON string, into `out` (grown). */
static void json_string(char **out, size_t *len, size_t *room, const char *text) {
  for (const char *c = text ? text : ""; ; c++) {
    if (*len + 8 > *room) { *room = *room * 2 + 64; char *more = realloc(*out, *room); if (!more) abort(); *out = more; }
    if (!*c) break;
    if (*c == '"' || *c == '\\') { (*out)[(*len)++] = '\\'; (*out)[(*len)++] = *c; }
    else if ((unsigned char)*c < 0x20) *len += (size_t)snprintf(*out + *len, 8, "\\u%04x", (unsigned char)*c);
    else (*out)[(*len)++] = *c;
  }
}

/* A Menu's entries replaced by those of `json` (a list, as the file has them). */
static int replace_entries(ossys_toolbox *tb, object *o, const char *json) {
  jnode *list = jparse(json, NULL);
  if (!list) return -1;
  /* (The menu shown last may lead to the entries it had: what it reports is forgotten.) */
  tb->n_actions = 0;
  if (!jget(o->body, "entries")) jset(o->body, "entries", "");
  jnode *entries = jget(o->body, "entries");
  for (unsigned i = 0; i < entries->n; i++) { jfree(entries->items[i]); if (entries->keys) free(entries->keys[i]); }
  free(entries->items); free(entries->keys); free(entries->str);
  *entries = *list;
  free(list);
  return 0;
}

static void json_add(char **out, size_t *len, size_t *room, const char *raw) {
  size_t n = strlen(raw);
  if (*len + n + 8 > *room) { *room = (*room + n) * 2 + 64; char *more = realloc(*out, *room); if (!more) abort(); *out = more; }
  memcpy(*out + *len, raw, n);
  *len += n;
}

/* The entries whose parent is `parent`, as a JSON list, each with those it holds. */
static void entry_list(char **out, size_t *len, size_t *room, const ossys_toolbox_entry_t *entries, unsigned n, int parent, int depth) {
  json_add(out, len, room, "[");
  bool first = true;
  for (unsigned i = 0; i < n; i++) {
    if (entries[i].parent != parent) continue;
    json_add(out, len, room, first ? "{\"name\":\"" : ",{\"name\":\"");
    first = false;
    json_string(out, len, room, entries[i].name);
    json_add(out, len, room, "\",\"text\":\"");
    json_string(out, len, room, entries[i].text);
    json_add(out, len, room, "\"");
    if (entries[i].event) { json_add(out, len, room, ",\"event\":\""); json_string(out, len, room, entries[i].event); json_add(out, len, room, "\""); }
    if (entries[i].ticked) json_add(out, len, room, ",\"ticked\":true");
    if (entries[i].greyed) json_add(out, len, room, ",\"greyed\":true");
    if (entries[i].separator) json_add(out, len, room, ",\"separator\":true");
    bool holds = false;
    for (unsigned k = i + 1; k < n && !holds; k++) holds = entries[k].parent == (int)i;
    if (holds && depth < 8) { json_add(out, len, room, ",\"entries\":"); entry_list(out, len, room, entries, n, (int)i, depth + 1); }
    json_add(out, len, room, "}");
  }
  json_add(out, len, room, "]");
}

int ossys_toolbox_set_entry_tree(ossys_toolbox *tb, const char *menu, const ossys_toolbox_entry_t *entries, unsigned n) {
  object *o = find(tb, menu);
  if (!is(o, "Menu")) return -1;
  size_t len = 0, room = 256;
  char *json = malloc(room);
  if (!json) abort();
  entry_list(&json, &len, &room, entries, n, -1, 0);
  json[len] = 0;
  int r = replace_entries(tb, o, json);
  free(json);
  return r;
}

int ossys_toolbox_set_entries(ossys_toolbox *tb, const char *menu, const char *const names[], const char *const texts[], unsigned n, const char *event) {
  object *o = find(tb, menu);
  if (!is(o, "Menu")) return -1;
  size_t len = 0, room = 256;
  char *json = malloc(room);
  if (!json) abort();
  json[len++] = '[';
  for (unsigned i = 0; i < n; i++) {
    const char *keys[] = { "name", "text", "event" }, *values[] = { names[i], texts[i], event };
    if (len + 4 > room) { room = room * 2 + 64; char *more = realloc(json, room); if (!more) abort(); json = more; }
    if (i) json[len++] = ',';
    json[len++] = '{';
    for (unsigned k = 0; k < 3; k++) {
      if (!values[k]) continue;
      if (len + 16 > room) { room = room * 2 + 64; char *more = realloc(json, room); if (!more) abort(); json = more; }
      len += (size_t)snprintf(json + len, room - len, "%s\"%s\":\"", k && json[len - 1] != '{' ? "," : "", keys[k]);
      json_string(&json, &len, &room, values[k]);
      json[len++] = '"';
    }
    json[len++] = '}';
  }
  if (len + 2 > room) { char *more = realloc(json, room + 2); if (!more) abort(); json = more; }
  json[len++] = ']';
  json[len] = 0;
  int r = replace_entries(tb, o, json);
  free(json);
  return r;
}

/* ---- Menus ---- */

static void build(ossys_toolbox *tb, object *m, int parent, ossys_desktop_menu_entry_t *out, unsigned *n, int depth, const jnode *held, int up) {
  const jnode *entries = held ? held : jget(m->body, "entries");
  for (unsigned i = 0; entries && entries->type == J_ARR && i < entries->n && *n < MOST_ACTIONS - 1; i++) {
    const jnode *en = entries->items[i];
    object *sub = find(tb, jstr(en, "submenu", ""));
    unsigned at = (*n)++;
    ossys_desktop_menu_entry_t *e = &out[at];
    *e = ossys_menu_entry(kept(tb, strdup(jstr(en, "text", ""))));
    e->parent = parent;
    e->ticked = jbool(en, "ticked", false);
    e->disabled = jbool(en, "greyed", false);
    e->separator = jbool(en, "separator", false);
    e->keys = kept(tb, strdup(jstr(en, "keys", "")));
    const jnode *field = jget(en, "field");
    if (field && !sub) e->field = (ossys_string_option_t){ true, kept(tb, strdup(jtext(field, tb->room))) };
    tb->actions[at] = (action){ ACT_NONE, m->name, en, sub ? sub->name : NULL, sub ? sub->cls : NULL, up };
    /* (Entries an entry holds: a submenu made with it, whose choices name their path from the menu's top.) */
    const jnode *inner = sub ? NULL : jget(en, "entries");
    if (is(sub, "ProgInfo") || is(sub, "FileInfo")) {
      unsigned count;
      char **lines = info_lines(tb, sub, &count);
      for (unsigned l = 0; l < count; l++) kept(tb, lines[l]);
      e->info = (ossys_string_list_t){ (const char **)lines, count };
      kept(tb, (char *)lines);
      /* (The array itself is freed with the texts: it was the last kept. Its items are kept too.) */
    } else if (inner && inner->type == J_ARR) {
      if (depth < 8) build(tb, m, (int)at, out, n, depth + 1, inner, (int)at);
    } else if (is(sub, "Menu")) {
      if (depth < 8) build(tb, sub, (int)at, out, n, depth + 1, NULL, -1);
    } else if (is(sub, "SaveAs")) {
      unsigned s = (*n)++;
      char *title = format("%s\tfile_%s", jstr(sub->body, "title", "Save as"), jstr(sub->body, "type", "text"));
      const char **info = malloc(sizeof *info);
      info[0] = kept(tb, title);
      kept(tb, (char *)info);
      out[s] = ossys_menu_entry("");
      out[s].parent = (int)at;
      out[s].field = (ossys_string_option_t){ true, kept(tb, strdup(jstr(sub->body, "file", ""))) };
      out[s].info = (ossys_string_list_t){ info, 1 };
      tb->actions[s] = (action){ ACT_SAVE, m->name, en, sub->name, sub->cls, up };
    } else tb->actions[at].kind = ACT_ENTRY;
  }
}

int ossys_toolbox_show_menu(ossys_toolbox *tb, const char *menu, uint32_t window) {
  object *m = find(tb, menu);
  if (!is(m, "Menu")) return -1;
  forget_menu_text(tb);
  ossys_desktop_menu_entry_t *entries = calloc(MOST_ACTIONS, sizeof *entries);
  unsigned n = 0;
  build(tb, m, -1, entries, &n, 0, NULL, -1);
  tb->n_actions = n;
  tb->menu_from = window;
  int r = ossys_desktop_wimp_show_menu(ossys_wimp(), jstr(m->body, "title", tb->app), (ossys_desktop_menu_entry_list_t){ entries, n }, NULL);
  free(entries);
  return r;
}

/* ---- Unsaved work ---- */

void ossys_toolbox_set_modified(ossys_toolbox *tb, ossys_handle window, bool modified, const char *dcs) {
  uint32_t id = 0;
  ossys_desktop_window_id(window, &id);
  for (unsigned i = 0; i < tb->n_changed; i++)
    if (tb->changed[i].window == id) {
      if (!modified) {
        tb->changed[i] = tb->changed[--tb->n_changed];
        ossys_desktop_window_set_ask_close(window, false);
        if (title_of(tb, id)) show_title(tb, title_of(tb, id));
      }
      return;
    }
  if (!modified) return;
  object *d = find(tb, dcs ? dcs : first_of(tb, "DCS"));
  GROW(tb->changed, tb->n_changed);
  tb->changed[tb->n_changed++] = (changed){ id, window, d ? d->name : NULL };
  ossys_desktop_window_set_ask_close(window, true);
  if (title_of(tb, id)) show_title(tb, title_of(tb, id));
}

/* ---- Events ---- */

static bool named(ossys_toolbox *tb, ossys_toolbox_event_t *out, const char *given, const char *object, const char *component, const char *what, const char *value) {
  if (given && *given) snprintf(tb->ev_name, sizeof tb->ev_name, "%s", given);
  else if (*component) snprintf(tb->ev_name, sizeof tb->ev_name, "%s.%s.%s", object, component, what);
  else snprintf(tb->ev_name, sizeof tb->ev_name, "%s.%s", object, what);
  snprintf(tb->ev_component, sizeof tb->ev_component, "%s", component);
  free(tb->ev_value);
  tb->ev_value = strdup(value ? value : "");
  out->name = tb->ev_name;
  out->object = object;
  out->component = tb->ev_component;
  out->value = tb->ev_value ? tb->ev_value : "";
  return true;
}

/* A whole path to save to, from what a save box or a menu's save field gave; NULL (and a message) if there is none. */
static bool saved(ossys_toolbox *tb, object *s, const char *text, ossys_toolbox_event_t *out) {
  char path[2048];
  if (*text == '/') snprintf(path, sizeof path, "%s", text);
  else {
    const char *base = jstr(s->body, "path", "");
    const char *slash = strrchr(base, '/');
    if (*base != '/' || !slash) { ossys_toolbox_say(tb, "To save, drag the icon to a directory window, or type a full path."); return false; }
    snprintf(path, sizeof path, "%.*s/%s", (int)(slash - base), base, text);
  }
  return named(tb, out, jstr(s->body, "event", ""), s->name, "", "save", path);
}

static bool quit(ossys_toolbox *tb, object *q, const char *why, ossys_toolbox_event_t *out) {
  if (tb->n_changed && q) { show_ask(tb, q, 0, why, NULL); return false; }
  return named(tb, out, NULL, q ? q->name : "", "", "quit", why);
}

bool ossys_toolbox_event(ossys_toolbox *tb, const ossys_desktop_event_t *e, ossys_toolbox_event_t *out) {
  if (tb->dead) { ossys_template_close(tb->dead); tb->dead = NULL; }
  *out = (ossys_toolbox_event_t){ .name = "", .object = "", .component = "", .value = "", .wimp = *e };
  made *mw = made_by_id(tb, e->target);
  if (mw) {
    ossys_template_event_t te;
    object *o = find(tb, mw->object);
    if (ossys_template_event(e, &te)) {
      out->window = te.window;
      out->window_id = mw->id;
      const jnode *gadgets = jget(ossys__template_body(te.window), "gadgets"), *g = NULL;
      for (unsigned i = 0; gadgets && gadgets->type == J_ARR && i < gadgets->n; i++) if (!strcmp(jstr(gadgets->items[i], "name", ""), te.gadget)) g = gadgets->items[i];
      switch (te.kind) {
        case OSSYS_TEMPLATE_CLICKED: {
          const char *bad = jbool(g, "validate", false) ? ossys_template_check(te.window, NULL) : NULL;
          if (bad) { ossys_toolbox_say(tb, bad); return false; }
          return named(tb, out, jstr(g, "event", ""), o->name, te.gadget, "clicked", "");
        }
        case OSSYS_TEMPLATE_CHANGED: return named(tb, out, jstr(g, "event", ""), o->name, te.gadget, "changed", te.value);
        case OSSYS_TEMPLATE_CLOSED:
          forget_window(tb, mw->id);
          tb->dead = te.window;
          return named(tb, out, NULL, o->name, "", "closed", "");
        case OSSYS_TEMPLATE_TEXT: return named(tb, out, NULL, o->name, te.gadget, "text", te.value);
        default: return named(tb, out, NULL, o->name, "", "edited", te.value);
      }
    }
  }
  if (e->kind == OSSYS_DESKTOP_EVENT_KIND_MENU_CHOICE && tb->n_actions) {
    if (e->index < 0 || (unsigned)e->index >= tb->n_actions) return false;
    action *a = &tb->actions[e->index];
    out->window_id = tb->menu_from;
    if (a->kind == ACT_SAVE) return saved(tb, find(tb, a->sub), e->text, out);
    if (a->kind != ACT_ENTRY) return false;
    object *sub = find(tb, a->sub);
    if (is(sub, "Window")) {
      ossys_template_place_t place = { .beside = tb->menu_from };
      ossys_toolbox_show(tb, sub->name, tb->menu_from ? &place : NULL);
    } else if (is(sub, "Quit")) return quit(tb, sub, "menu", out);
    else if (is(sub, "DCS")) show_ask(tb, sub, tb->menu_from, "menu", NULL);
    const char *given = jstr(a->entry, "event", "");
    if (sub && !*given) return false;
    /* The entry's path: the names of the entries that hold it, from the menu's top, and its own. */
    char path[sizeof tb->ev_component] = "";
    for (const action *b = a; b; b = b->up >= 0 ? &tb->actions[b->up] : NULL) {
      char was[sizeof path];
      snprintf(was, sizeof was, "%s", path);
      snprintf(path, sizeof path, "%s%s%s", jstr(b->entry, "name", ""), *was ? "/" : "", was);
    }
    return named(tb, out, given, a->menu, path, "chosen", e->text);
  }
  box *b = box_by_id(tb, e->target);
  if (b && e->kind == OSSYS_DESKTOP_EVENT_KIND_BOX_CHOICE) {
    box was = *b;
    b->why = NULL;  /* (kept for the event, freed below) */
    drop_box(tb, b);
    ossys_drop(was.handle);
    bool asked = was.kind == BOX_ASK && was.object;
    if (asked) {
      object *o = find(tb, was.object);
      static const char *const ACTIONS[] = { "discard", "cancel", "save" };
      const char *what = e->index <= 0 ? (is(o, "Quit") ? "quit" : "discard") : ACTIONS[e->index > 2 ? 2 : e->index];
      out->window_id = was.window;
      named(tb, out, NULL, o->name, "", what, was.why);
    }
    free(was.why);
    return asked;
  }
  if (b && b->kind == BOX_SAVE && (e->kind == OSSYS_DESKTOP_EVENT_KIND_ITEM_SENT || e->kind == OSSYS_DESKTOP_EVENT_KIND_SAVE_TYPED)) {
    if (!saved(tb, find(tb, b->object), e->text, out)) return false;
    ossys_handle h = b->handle;
    drop_box(tb, b);
    ossys_desktop_window_close(h);
    ossys_drop(h);
    return true;
  }
  if (b && e->kind == OSSYS_DESKTOP_EVENT_KIND_WINDOW_CLOSED) { ossys_drop(b->handle); drop_box(tb, b); return false; }
  for (unsigned i = 0; i < tb->n_icons; i++) {
    if (tb->icons[i].id != e->target) continue;
    object *o = find(tb, tb->icons[i].object);
    bool applet = jbool(o->body, "applet", false);
    if (e->kind == OSSYS_DESKTOP_EVENT_KIND_ICON_CLICK || (applet && e->kind == OSSYS_DESKTOP_EVENT_KIND_POINTER_DOWN)) {
      const char *menu = jstr(o->body, "menu", ""), *show = jstr(o->body, "show", ""), *given = jstr(o->body, "event", "");
      if (e->button == 2) {
        if (*menu) { ossys_toolbox_show_menu(tb, menu, 0); return false; }
        return named(tb, out, NULL, o->name, "", "menu", "");
      }
      if (*show) ossys_toolbox_show(tb, show, NULL);
      if (*show && !*given) return false;
      return named(tb, out, given, o->name, "", "select", "");
    }
    if (e->kind == OSSYS_DESKTOP_EVENT_KIND_ITEM_DROP) return named(tb, out, NULL, o->name, "", "dropped", e->text);
  }
  const char *menu = attached_menu(tb, e->target);
  if (menu && (e->kind == OSSYS_DESKTOP_EVENT_KIND_WINDOW_MENU || (e->kind == OSSYS_DESKTOP_EVENT_KIND_POINTER_DOWN && e->button == 2))) {
    ossys_toolbox_show_menu(tb, menu, e->target);
    return false;
  }
  if (e->kind == OSSYS_DESKTOP_EVENT_KIND_CLOSE_REQUEST)
    for (unsigned i = 0; i < tb->n_changed; i++)
      if (tb->changed[i].window == e->target && tb->changed[i].dcs) { show_ask(tb, find(tb, tb->changed[i].dcs), e->target, "close", NULL); return false; }
  if (e->kind == OSSYS_DESKTOP_EVENT_KIND_QUIT_REQUEST && first_of(tb, "Quit")) {
    ossys_desktop_wimp_answer_quit(ossys_wimp(), tb->n_changed == 0);
    return tb->n_changed ? quit(tb, find(tb, first_of(tb, "Quit")), "shutdown", out) : false;
  }
  return true;
}

void ossys_toolbox_poll(ossys_toolbox *tb, int32_t timeout_ms, ossys_toolbox_event_t *out) {
  struct timespec start;
  clock_gettime(CLOCK_MONOTONIC, &start);
  for (;;) {
    int32_t left = timeout_ms;
    if (timeout_ms >= 0) {
      struct timespec now;
      clock_gettime(CLOCK_MONOTONIC, &now);
      long long gone = (now.tv_sec - start.tv_sec) * 1000LL + (now.tv_nsec - start.tv_nsec) / 1000000;
      left = gone >= timeout_ms ? 0 : (int32_t)(timeout_ms - gone);
    }
    ossys_desktop_event_t e;
    ossys_wimp_poll(left, &e);
    if (ossys_toolbox_event(tb, &e, out)) return;
    if (timeout_ms >= 0 && left == 0) {
      *out = (ossys_toolbox_event_t){ .name = "", .object = "", .component = "", .value = "", .wimp = e };
      out->wimp.kind = OSSYS_DESKTOP_EVENT_KIND_NONE;
      return;
    }
  }
}
