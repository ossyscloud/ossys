/* !Browse: the web browser.

       browse [address or file]      (or double-click an HTML file, or !Browse in Apps)

   Browse sits on the icon bar while it runs; a click on its icon opens a window on the home
   page. Each window has a toolbar (Back, Forward, Reload, Stop, Home, the address, and Tab, which
   opens the page in a tab of the browser OSSys runs in), the page, and a status line. The menu
   has Page (Info, Save as HTML or text, Open in a browser tab, View source), Navigate, View
   (Automatic, Reader, Framed; Text size), Hotlist and Find. F4 finds, F5 reloads.

   A page is shown one of three ways (View chooses; Automatic picks for each page):

     Reader   Browse fetches the page and the desktop shows a cleaned copy: text, links, lists,
              tables, pictures. Nothing in it runs. It works for any page Browse can fetch:
              through the browser, a site that allows that (sends CORS headers); through the
              ossys-netd helper (Configure > Network), any site, with curl.
     Framed   The site itself, as the browser shows it, in a frame. Only sites that allow
              framing, and only in a browser that can frame them here (Chromium; Firefox cannot
              frame other sites from a cross-origin isolated page).
     Tab      The page in a real tab of your browser: for everything else, logins included.

   Files opened while Browse is running are handed to it, and so are addresses (`browse URL` offers
   the type "url"), so there is only ever one Browse.

   This is the application's program, its !RunImage: its !Run is the script that runs it.
   browse.h says what each of its files does. */
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include "browse.h"

const char *const MODES[3] = { "Automatic", "Reader", "Framed" };
const int SIZES[6] = { 12, 14, 16, 18, 20, 24 };
const char *mode_chosen = "Automatic";
int text_size = 16;
char *framing, *last_find;
static char *home_page;

const char *get_option(const char *name, const char *otherwise) {
  const char *value = NULL;
  if (ossys_desktop_wimp_get_option(ossys_wimp(), name, &value) != 0 || !value || !*value) return otherwise;
  return value;
}

/* ---- Events put off while pictures came ---- */

struct later { struct later *next; ossys_desktop_event_t e; };
static struct later *pending, **pending_end = &pending;

void put_off(const ossys_desktop_event_t *e) {
  struct later *l = grab(sizeof *l);
  l->e = *e;
  l->e.text = keep(e->text);
  *pending_end = l;
  pending_end = &l->next;
}

/* ---- Boxes and save boxes ---- */

struct box { struct box *next; ossys_handle win; uint32_t id; };
static struct box *boxes;

void say(const char *format, ...) {
  static const char *const ok[] = { "OK" };
  va_list args;
  va_start(args, format);
  int n = vsnprintf(NULL, 0, format, args);
  va_end(args);
  char *message = grab((size_t)n + 1);
  va_start(args, format);
  vsnprintf(message, (size_t)n + 1, format, args);
  va_end(args);
  struct box *b = grab(sizeof *b);
  if (ossys_desktop_wimp_create_box(ossys_wimp(), "Message from Browse", message, (ossys_string_option_t){ false, "" }, (ossys_string_list_t){ (const char **)ok, 1 }, &b->win, NULL) != 0) {
    fprintf(stderr, "Browse: %s\n", message);
    free(b);
  } else {
    ossys_desktop_window_id(b->win, &b->id);
    b->next = boxes;
    boxes = b;
  }
  free(message);
}

static bool box_gone(uint32_t id) {
  for (struct box **at = &boxes; *at; at = &(*at)->next) {
    if ((*at)->id != id) continue;
    struct box *b = *at;
    *at = b->next;
    ossys_drop(b->win);
    free(b);
    return true;
  }
  return false;
}

struct save { struct save *next; ossys_handle win; uint32_t id; struct tab *tab; bool as_text; };
static struct save *saves;

static struct save *save_taken(uint32_t id) {
  for (struct save **at = &saves; *at; at = &(*at)->next) {
    if ((*at)->id != id) continue;
    struct save *s = *at;
    *at = s->next;
    return s;
  }
  return NULL;
}

/* The name a page is offered to be saved under: its own, as HTML or as text. */
static char *save_name(struct tab *t, bool as_text) {
  char *name = name_of(tab_url(t));
  if (!*name) { free(name); name = keep("Page"); }
  size_t n = strlen(name);
  bool html = ends(name, ".html") || ends(name, ".htm");
  if (as_text) {
    if (html) name[n - (ends(name, ".html") ? 5 : 4)] = 0;
    char *t2 = keepf("%s.txt", name);
    free(name);
    return t2;
  }
  if (t->page && strstr(t->page->kind, "html") && !html) {
    char *t2 = keepf("%s.html", name);
    free(name);
    return t2;
  }
  return name;
}

static void save_as(struct tab *t, bool as_text) {
  struct save *s = grab(sizeof *s);
  char *name = save_name(t, as_text);
  int r = ossys_desktop_wimp_create_save(ossys_wimp(), "Save as", name, as_text ? "file_txt" : "file_html", &s->win, NULL);
  free(name);
  if (r != 0) { free(s); return; }
  ossys_desktop_window_id(s->win, &s->id);
  s->tab = t;
  s->as_text = as_text;
  t->holders++;
  s->next = saves;
  saves = s;
}

static void write_page(struct tab *t, bool as_text, const char *path) {
  const uint8_t *data;
  size_t n;
  if (as_text && t->page) data = (const uint8_t *)t->page->text, n = strlen(t->page->text);
  else if (t->page) data = t->page->data, n = t->page->len;
  else { say("Could not save '%s': there is no fetched page to save (a framed site is the browser's, not Browse's).", path); return; }
  FILE *f = fopen(path, "wb");
  if (!f || (n && fwrite(data, 1, n, f) != n) || fclose(f) != 0) {
    say("Could not save '%s': %s.", path, strerror(errno));
    return;
  }
}

static void saved(struct save *s, const char *path) {
  ossys_desktop_window_close(s->win);
  ossys_drop(s->win);
  write_page(s->tab, s->as_text, path);
  tab_release(s->tab);
  free(s);
}

/* A save box in the menu gave a whole path (typed, or where its icon was dropped), or only a name. */
static void save_named(struct tab *t, bool as_text, const char *path) {
  if (path[0] != '/') { say("To save, drag the icon to a directory window, or type a full path such as /home/page.html."); return; }
  write_page(t, as_text, path);
}

static void view_source(struct tab *t) {
  if (!t->page) { say("No source to show: there is no fetched page to save (a framed site is the browser's, not Browse's)."); return; }
  char *text = decode(t->page->data, t->page->len, t->page->kind), *name = name_of(tab_url(t));
  struct buf safe = { 0 };
  size_t count = 0;
  for (const char *at = name; *at && count < 60; count++) {
    const char *before = at;
    uint32_t c = next_char(&at);
    if (c >= 0x80 || isalnum((int)c) || c == '_' || c == '.' || c == '-') buf_addn(&safe, before, (size_t)(at - before));
    else buf_add(&safe, "_");
  }
  char *path = keepf("/tmp/%s-source.txt", safe.len ? safe.data : "page");
  free(safe.data);
  free(name);
  /* (Made anew, never written through a link that something else put there under this name.) */
  unlink(path);
  int fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
  FILE *f = fd < 0 ? NULL : fdopen(fd, "w");
  if (f) { fputs(text, f); fclose(f); }
  free(text);
  if (!f) { free(path); say("The source could not be written: %s.", strerror(errno)); return; }
  bool taken = false;
  if (ossys_desktop_wimp_offer_file(ossys_wimp(), path, "txt", &taken) != 0 || !taken) {
    const char *argv[] = { "/bin/edit", path, NULL };
    ossys_start(argv, NULL, true, NULL);
  }
  free(path);
}

/* ---- Menus ---- */

enum action {
  NOTHING, ICON_NEW, ICON_QUIT, FOLLOW, LINK_WINDOW, LINK_TAB, LINK_COPY, SAVE_NAMED, PAGE_TAB, SOURCE, BACK, FORWARD, RELOAD, HOME,
  MODE, SIZE, INVERT, HOT_ADD, HOT_REMOVE, HOT_GO, FIND,
};

#define MENU_MOST 120
static struct {
  enum action action[MENU_MOST];
  int arg[MENU_MOST];
  char *text[MENU_MOST];     /* an address the entry is about */
  uint32_t len, tab;
  struct hotlist listed;
} menu;

static ossys_desktop_menu_entry_t entries[MENU_MOST];

static void menu_clear(void) {
  for (uint32_t i = 0; i < menu.len; i++) { free(menu.text[i]); menu.text[i] = NULL; }
  hotlist_free(&menu.listed);
  menu.len = 0;
}

static int add(const char *text, enum action action, int parent) {
  if (menu.len == MENU_MOST) return (int)menu.len - 1;
  entries[menu.len] = ossys_menu_entry(text);
  entries[menu.len].parent = parent;
  menu.action[menu.len] = action;
  menu.arg[menu.len] = 0;
  menu.text[menu.len] = NULL;
  return (int)menu.len++;
}

static void show_menu(void) {
  ossys_desktop_wimp_show_menu(ossys_wimp(), "Browse", (ossys_desktop_menu_entry_list_t){ entries, menu.len }, NULL);
}

static void icon_menu(void) {
  menu_clear();
  menu.tab = 0;
  add("New window", ICON_NEW, -1);
  add("Quit", ICON_QUIT, -1);
  show_menu();
}

static void tab_menu(struct tab *t, const char *link) {
  menu_clear();
  menu.tab = t->id;
  /* (What the entries show lives until the menu has been sent.) */
  struct strings kept = { 0 };
  if (*link) {
    int at = add("Link", NOTHING, -1);
    menu.text[add("Follow", FOLLOW, at)] = keep(link);
    menu.text[add("Open in new window", LINK_WINDOW, at)] = keep(link);
    int e = add("Open in a browser tab", LINK_TAB, at);
    menu.text[e] = keep(link);
    entries[e].disabled = !starts(link, "http");
    e = add("Copy address", LINK_COPY, at);
    menu.text[e] = keep(link);
    entries[e].separator = true;
  }
  int page = add("Page", NOTHING, -1);
  const char *shown = !strcmp(t->shown, "reader") ? "Reader" : !strcmp(t->shown, "framed") ? "Framed" : "-";
  const char *title = t->at >= 0 && *t->history[t->at].title ? t->history[t->at].title : "-";
  size_t size = t->page ? t->page->len : 0;
  const char *info[5];
  info[0] = "About this page\tfile_html";
  strings_add(&kept, keepf("Title: %s", title)); info[1] = kept.items[kept.len - 1];
  strings_add(&kept, keepf("Address: %s", tab_url(t))); info[2] = kept.items[kept.len - 1];
  strings_add(&kept, keepf("Shown as: %s", shown)); info[3] = kept.items[kept.len - 1];
  strings_add(&kept, size ? keepf("Size: %zu", size) : keep("Size: -")); info[4] = kept.items[kept.len - 1];
  int e = add("Info", NOTHING, page);
  entries[e].info = (ossys_string_list_t){ info, 5 };
  /* Each leads to its save box (the file's icon over its name): Return or OK with a path, or the icon dragged. */
  static const char *const save_html[] = { "Save as\tfile_html" }, *const save_text[] = { "Save as\tfile_txt" };
  for (int as_text = 0; as_text < 2; as_text++) {
    int at = add(as_text ? "Save as text" : "Save as HTML", NOTHING, page);
    entries[at].disabled = t->page == NULL;
    entries[at].keys = as_text ? "" : "F3";
    if (t->page) {
      strings_add(&kept, save_name(t, as_text));
      e = add("", SAVE_NAMED, at);
      menu.arg[e] = as_text;
      entries[e].field = (ossys_string_option_t){ true, kept.items[kept.len - 1] };
      entries[e].info = (ossys_string_list_t){ (const char **)(as_text ? save_text : save_html), 1 };
    }
  }
  e = add("Open in a browser tab", PAGE_TAB, page);
  entries[e].disabled = !starts(tab_url(t), "http");
  e = add("View source", SOURCE, page);
  entries[e].disabled = t->page == NULL;
  int nav = add("Navigate", NOTHING, -1);
  entries[add("Back", BACK, nav)].disabled = t->at <= 0;
  entries[add("Forward", FORWARD, nav)].disabled = t->at >= t->steps - 1;
  entries[add("Reload", RELOAD, nav)].keys = "F5";
  add("Home", HOME, nav);
  int view = add("View", NOTHING, -1);
  for (int m = 0; m < 3; m++) {
    e = add(MODES[m], MODE, view);
    menu.arg[e] = m;
    entries[e].ticked = !strcmp(t->mode, MODES[m]);
    entries[e].separator = m == 2;
  }
  int sizes = add("Text size", NOTHING, view);
  for (size_t s = 0; s < COUNT(SIZES); s++) {
    strings_add(&kept, keepf("%d", SIZES[s]));
    e = add(kept.items[kept.len - 1], SIZE, sizes);
    menu.arg[e] = SIZES[s];
    entries[e].ticked = t->size == SIZES[s];
  }
  entries[e = add("Invert", INVERT, view)].ticked = t->invert;
  int hot = add("Hotlist", NOTHING, -1);
  menu.listed = hotlist_parse(get_option("browse.hotlist", "[]"));
  bool here = false;
  for (size_t i = 0; i < menu.listed.len; i++) if (!strcmp(menu.listed.items[i].url, tab_url(t))) here = true;
  entries[add("Add this page", HOT_ADD, hot)].disabled = here || !*tab_url(t);
  e = add("Remove this page", HOT_REMOVE, hot);
  entries[e].disabled = !here;
  entries[e].separator = menu.listed.len > 0;
  for (size_t i = 0; i < menu.listed.len; i++) {
    const char *title_ = menu.listed.items[i].title;
    strings_add(&kept, keepn(title_, bytes_of_chars(title_, strlen(title_), 60)));
    e = add(kept.items[kept.len - 1], HOT_GO, hot);
    menu.text[e] = keep(menu.listed.items[i].url);
  }
  entries[add("Find...", FIND, -1)].keys = "F4";
  show_menu();
  strings_free(&kept);
}

static void set_hotlist(struct hotlist *h) {
  char *text = hotlist_text(h);
  ossys_desktop_wimp_set_option(ossys_wimp(), "browse.hotlist", text);
  free(text);
}

static void set_mode(struct tab *t, const char *mode) {
  t->mode = mode_chosen = mode;
  ossys_desktop_wimp_set_option(ossys_wimp(), "browse.mode", mode);
  char *url = keep(tab_url(t));
  tab_show(t, url, 0);
  free(url);
}

static void open_window(const char *url) { tab_open(url && *url ? url : home_page); }

static void chosen(int index, const char *typed) {
  if (index < 0 || (uint32_t)index >= menu.len) return;
  enum action action = menu.action[index];
  int arg = menu.arg[index];
  char *text = menu.text[index] ? keep(menu.text[index]) : NULL;
  struct hotlist listed = menu.listed;
  uint32_t which = menu.tab;
  menu.listed = (struct hotlist){ 0 };
  menu_clear();
  struct tab *t = which ? tab_of(which) : NULL;
  if (action == ICON_NEW) open_window(NULL);
  else if (action == ICON_QUIT) exit(0);
  else if (t) {
    switch (action) {
      case FOLLOW: tab_go(t, text); break;
      case LINK_WINDOW: open_window(text); break;
      case LINK_TAB: tab_open_in_tab(t, text); break;
      case LINK_COPY: ossys_desktop_wimp_set_clipboard(ossys_wimp(), text); break;
      case SAVE_NAMED: save_named(t, arg, typed); break;
      case PAGE_TAB: tab_open_in_tab(t, NULL); break;
      case SOURCE: view_source(t); break;
      case BACK: tab_step(t, -1); break;
      case FORWARD: tab_step(t, 1); break;
      case RELOAD: tab_reload(t); break;
      case HOME: tab_go(t, home_page); break;
      case MODE: set_mode(t, MODES[arg]); break;
      case SIZE: tab_set_size(t, arg); break;
      case INVERT: t->invert = !t->invert; tab_set_size(t, t->size); break;
      case HOT_ADD: {
        const char *title = *t->history[t->at].title ? t->history[t->at].title : tab_url(t);
        listed.items = regrab(listed.items, (listed.len + 1) * sizeof *listed.items);
        listed.items[listed.len++] = (struct hot){ keep(title), keep(tab_url(t)) };
        set_hotlist(&listed);
        break;
      }
      case HOT_REMOVE: {
        size_t w = 0;
        for (size_t i = 0; i < listed.len; i++) {
          if (strcmp(listed.items[i].url, tab_url(t))) listed.items[w++] = listed.items[i];
          else { free(listed.items[i].title); free(listed.items[i].url); }
        }
        listed.len = w;
        set_hotlist(&listed);
        break;
      }
      case HOT_GO: tab_go(t, text); break;
      case FIND: tab_open_find(t); break;
      default: break;
    }
  }
  hotlist_free(&listed);
  free(text);
}

/* ---- Events ---- */

static void button(struct tab *t, const char *name) {
  if (!strcmp(name, "back")) tab_step(t, -1);
  else if (!strcmp(name, "forward")) tab_step(t, 1);
  else if (!strcmp(name, "reload")) tab_reload(t);
  else if (!strcmp(name, "stop")) tab_stop(t);
  else if (!strcmp(name, "home")) tab_go(t, home_page);
  else if (!strcmp(name, "tab")) tab_open_in_tab(t, NULL);
  else if (!strcmp(name, "url")) {
    ossys_string_string_tuple_list_t values = { NULL, 0 };
    char *typed = NULL;
    ossys_desktop_window_get_values(t->win, &values);
    for (uint32_t i = 0; i < values.len; i++) if (!strcmp(values.items[i].f0, "url")) { free(typed); typed = keep(values.items[i].f1); }
    char *trimmed = strip(typed ? typed : "");
    if (*trimmed) {
      char *to = normalise(typed);
      tab_go(t, to);
      free(to);
    }
    free(trimmed);
    free(typed);
  }
}

static void key(struct tab *t, const char *k) {
  if (!strcmp(k, "F4")) tab_open_find(t);
  else if (!strcmp(k, "F5")) tab_reload(t);
  else if ((!strcmp(k, "F3") || !strcmp(k, "Ctrl+s")) && t->page) save_as(t, false);
  else if (!strcmp(k, "Ctrl+=") || !strcmp(k, "Ctrl++")) {
    for (size_t i = 0; i < COUNT(SIZES); i++) if (SIZES[i] > t->size) { tab_set_size(t, SIZES[i]); break; }
  } else if (!strcmp(k, "Ctrl+-")) {
    for (size_t i = COUNT(SIZES); i-- > 0;) if (SIZES[i] < t->size) { tab_set_size(t, SIZES[i]); break; }
  }
}

static void handle(const ossys_desktop_event_t *e) {
  struct tab *t = tab_of(e->target), *finder;
  struct save *s;
  switch (e->kind) {
    case EVENT(ICON_CLICK):
      if (e->button == 2) icon_menu();
      else open_window(NULL);
      break;
    case EVENT(FILE_OFFERED): {
      char *to = !*e->text ? keep("") : starts(e->text, "http://") || starts(e->text, "https://") ? keep(e->text) : whole_path(e->text);
      open_window(to);
      free(to);
      break;
    }
    case EVENT(DOCUMENT_LINK):
      if (!t) break;
      if (starts(e->text, "mailto:")) say("Browse cannot send mail. The address is %s", e->text + 7);
      else if (e->shift) open_window(e->text);
      else tab_go(t, e->text);
      break;
    case EVENT(FRAME_STATE): if (t && !strcmp(t->shown, "framed")) tab_framed(t, e->text, e->index == 1); break;
    case EVENT(FORM_BUTTON):
      if (t) button(t, e->text);
      else if ((finder = tab_finding(e->target))) tab_find_text(finder, !strcmp(e->text, "previous"));
      break;
    case EVENT(WINDOW_MENU): if (t) tab_menu(t, e->text); break;
    case EVENT(KEY_PRESS): if (t) key(t, e->text); break;
    case EVENT(MENU_CHOICE): chosen(e->index, e->text); break;
    case EVENT(ITEM_SENT): if ((s = save_taken(e->target))) saved(s, e->text); break;
    case EVENT(SAVE_TYPED):
      if (e->text[0] == '/') { if ((s = save_taken(e->target))) saved(s, e->text); }
      else {
        for (s = saves; s && s->id != e->target; s = s->next) {}
        if (s) say("To save, drag the icon to a directory window, or type a full path such as /home/page.html.");
      }
      break;
    case EVENT(WINDOW_CLOSED):
      /* (The window has gone already: closing it again does nothing.) */
      if (t) tab_close(t);
      if ((finder = tab_finding(e->target))) { ossys_drop(finder->find); finder->find = 0; }
      if ((s = save_taken(e->target))) { ossys_drop(s->win); tab_release(s->tab); free(s); }
      box_gone(e->target);
      break;
    case EVENT(BOX_CHOICE): box_gone(e->target); break;
    case EVENT(QUIT_REQUEST): ossys_desktop_wimp_answer_quit(ossys_wimp(), true); break;
    default: break;
  }
}

int main(int argc, char **argv) {
  static const char *types[] = { "html", "htm", "url" };
  /* The home page is beside the program. */
  const char *slash = strrchr(argv[0], '/');
  if (slash) {
    char *dir = keepn(argv[0], (size_t)(slash - argv[0])), *whole = whole_path(*dir ? dir : "/");
    home_page = keepf("%s/Home.html", whole);
    free(dir);
    free(whole);
  } else home_page = keep(HOME_PAGE);
  const char *given = argc > 1 ? argv[1] : "";
  bool web = starts_nocase(given, "http://") || starts_nocase(given, "https://");
  char *target = *given && !web ? whole_path(given) : keep(given);
  bool taken = false;
  /* If Browse is already running, it takes the page and this one has nothing to do. */
  if (*target && ossys_desktop_wimp_offer_file(ossys_wimp(), target, web ? "url" : "html", &taken) == 0 && taken) return 0;
  mode_chosen = MODES[0];
  const char *mode = get_option("browse.mode", "Automatic");
  for (int m = 0; m < 3; m++) if (!strcmp(mode, MODES[m])) mode_chosen = MODES[m];
  text_size = atoi(get_option("browse.text-size", "16"));
  if (text_size <= 0) text_size = 16;
  framing = keep(get_option("document.framing", "isolated"));
  last_find = keep("");
  ossys_handle icon, claim;
  ossys_desktop_wimp_create_icon(ossys_wimp(), "Browse", "!browse", OSSYS_DESKTOP_BAR_SIDE_RIGHT, &icon, NULL);
  /* HTML files, and addresses (`browse URL`), opened from now on come here. */
  ossys_desktop_wimp_claim_files(ossys_wimp(), (ossys_string_list_t){ types, COUNT(types) }, &claim, NULL);
  open_window(target);
  free(target);
  for (;;) {
    ossys_desktop_event_t e;
    if (pending) {
      struct later *l = pending;
      pending = l->next;
      if (!pending) pending_end = &pending;
      e = l->e;
      handle(&e);
      free((char *)l->e.text);
      free(l);
      continue;
    }
    ossys_wimp_poll(-1, &e);
    if (e.kind == EVENT(NONE)) continue;
    /* (Its text is kept: handling it may poll, which lets go of what calls returned.) */
    char *text = keep(e.text);
    e.text = text;
    handle(&e);
    free(text);
  }
}
