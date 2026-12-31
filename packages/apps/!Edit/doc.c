/* Documents: a text window each, opened from a file and saved to one, the save box, closing, and
   what the Select, Edit and Display menus do. */
#include <errno.h>
#include <signal.h>
#include <spawn.h>
#include <unistd.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include "basic.h"
#include "edit.h"

struct doc *docs;
uint32_t doc_saving;

struct doc *doc_of(uint32_t id) {
  for (struct doc *d = docs; d; d = d->next) if (d->id == id) return d;
  return NULL;
}
struct doc *doc_finding(uint32_t id) {
  for (struct doc *d = docs; d; d = d->next) if (d->form && d->form_id == id) return d;
  return NULL;
}

/* The title is where it lives; the Toolbox puts "* " in front while it holds unsaved work. */
void doc_show_title(struct doc *d) {
  char *title = keepf("%s%s", d->path ? d->path : "Untitled", d->changed_since ? " (changed since)" : "");
  ossys_toolbox_set_title(tb, d->win, title);
  free(title);
}

/* Whether it holds unsaved work, told to the Toolbox (for its title, and Quit's count). Edit is asked before
   any document's window closes, modified or not: it decides by comparing the text with what was saved. */
static void set_modified(struct doc *d, bool modified) {
  d->modified = modified;
  /* (Nothing unsaved: nothing to recover.) */
  if (!modified) recovery_remove(d);
  ossys_toolbox_set_modified(tb, d->win, modified, "dcs");
  ossys_desktop_window_set_ask_close(d->win, true);
}

/* FNV-1a, over the text as it is: enough to know it is what was saved. */
static uint64_t hash_of(const char *s, size_t n) {
  uint64_t h = 14695981039346656037ULL;
  for (size_t i = 0; i < n; i++) h = (h ^ (unsigned char)s[i]) * 1099511628211ULL;
  return h;
}
static void mark_saved(struct doc *d, const char *text) {
  d->saved_len = strlen(text);
  d->saved_hash = hash_of(text, d->saved_len);
  d->checking = false;
}

const char *doc_name(const struct doc *d) {
  if (!d->path) return NEW_NAME;
  const char *slash = strrchr(d->path, '/');
  return slash ? slash + 1 : d->path;
}

/* The type a document is shown as (its sprite is file_ and the type): BASIC's for a program kept tokenised, else by its name. */
static const char *sprite_type(const struct doc *d) {
  const char *name = doc_name(d);
  size_t n = strlen(name);
  return d->basic ? "ffb" : n >= 3 && !strcmp(name + n - 3, ".py") ? "py" : "txt";
}

/* The window's text ("" if it cannot be had). */
static const char *text_now(struct doc *d) {
  const char *text = "";
  if (ossys_desktop_window_get_text(d->win, &text, NULL) != 0 || !text) text = "";
  return text;
}

/* A file's bytes as a document's text: a BBC BASIC program kept tokenised as its listing (and what it was, into
   *basic), anything else as text_of reads it (and how the file holds it, into *form). Or NULL and why not. (The one
   look at other files is at their first byte.) */
static char *text_from(const uint8_t *bytes, size_t n, const char *path, struct basic_program **basic, struct form *form, const char **why) {
  *basic = NULL;
  *form = (struct form){ UTF8, LF, false };
  if (basic_is_program(bytes, n)) {
    char *text = basic_open(bytes, n, basic);
    if (strlen(text) <= LARGEST) return text;
    static char said[100];
    snprintf(said, sizeof said, "listed, the program is too large to edit (%zuK; the most is %dK)", strlen(text) / 1024, LARGEST / 1024);
    *why = said;
    free(text);
    basic_free(*basic);
    *basic = NULL;
    return NULL;
  }
  /* (An empty file of BASIC's type is a program of no lines.) */
  if (!n && basic_named(path)) { *basic = basic_empty(); return keep(""); }
  return text_of(bytes, n, path, form);
}

/* Reads a file for a document: its text, or NULL and why not. A file that is not there is a new document of that name
   (a program kept tokenised, if its name says so). */
static char *read_text(const char *path, const char **why, struct basic_program **basic, struct form *form) {
  struct stat st;
  *basic = NULL;
  *form = (struct form){ UTF8, LF, false };
  if (!*path || stat(path, &st) != 0) { if (basic_named(path)) *basic = basic_empty(); return keep(""); }
  if (S_ISDIR(st.st_mode)) { *why = "it is a directory"; return NULL; }
  if (st.st_size > LARGEST) {
    static char said[100];
    snprintf(said, sizeof said, "it is too large to edit (%lldK; the most is %dK)", (long long)st.st_size / 1024, LARGEST / 1024);
    *why = said;
    return NULL;
  }
  FILE *f = fopen(path, "rb");
  if (!f) { *why = strerror(errno); return NULL; }
  struct buf b = { 0 };
  char chunk[65536];
  size_t got;
  /* (No more than is allowed, whatever the file said its size was: a device may never end.) */
  while (b.len <= LARGEST && (got = fread(chunk, 1, sizeof chunk, f)) > 0) buf_addn(&b, chunk, got);
  bool failed = ferror(f);
  int why_ = errno;
  fclose(f);
  if (failed) { free(b.data); *why = strerror(why_); return NULL; }
  char *text = text_from((const uint8_t *)(b.data ? b.data : ""), b.len, path, basic, form, why);
  free(b.data);
  return text;
}

static struct doc *doc_with(const char *path, char *text, uint32_t tab_of, struct basic_program *basic, struct form form);

struct doc *doc_open(const char *path, uint32_t tab_of) {
  const char *why = NULL;
  struct basic_program *basic;
  struct form form;
  char *text = read_text(path, &why, &basic, &form);
  if (!text) { say("Could not open '%s': %s.", path, why); return NULL; }
  return doc_with(path, text, tab_of, basic, form);
}

/* A document of `text` (which it frees), from `path` ("" for none), held as `form` says; a program kept tokenised if
   `basic` (which it keeps). */
static struct doc *doc_with(const char *path, char *text, uint32_t tab_of, struct basic_program *basic, struct form form) {
  struct doc *d = grab(sizeof *d);
  d->basic = basic;
  d->held = form;
  d->path = *path ? keep(path) : NULL;
  d->font = "monospace";
  d->size = 14;
  if (ossys_desktop_wimp_create_text(ossys_wimp(), d->path ? d->path : "Untitled", &d->win, NULL) != 0) {
    say("Could not open '%s': %s.", path, ossys_error());
    free(text);
    basic_free(d->basic);
    free(d->path);
    free(d);
    return NULL;
  }
  ossys_desktop_window_id(d->win, &d->id);
  recovery_stamp(d);
  doc_show_title(d);
  /* A new tab of another document's window: put there at once, before it is filled. */
  if (tab_of) ossys_desktop_window_group_with(d->win, tab_of, NULL);
  ossys_desktop_window_set_text(d->win, text);
  mark_saved(d, text);
  d->language = d->basic ? BBC_BASIC : language_of(d->path, text);
  free(text);
  doc_show_view(d);
  /* Edit is asked before a document's window closes, so unsaved work is not lost. */
  ossys_desktop_window_set_ask_close(d->win, true);
  d->next = docs;
  docs = d;
  return d;
}

void doc_changed(struct doc *d) {
  if (!d->modified) set_modified(d, true);
  d->checking = true;
  recovery_changed(d);
}

void doc_check(struct doc *d) {
  if (!d->checking) return;
  d->checking = false;
  /* (Reading the text has the Wimp tell of the next change.) */
  const char *text = text_now(d);
  size_t n = d->known_len = strlen(text);
  bool modified = n != d->saved_len || hash_of(text, n) != d->saved_hash;
  if (modified != d->modified) set_modified(d, modified);
}

/* The bytes a document is saved as: its text in its file's encoding and line ending (the text itself for UTF-8 and \n),
   or for a program kept tokenised, the program (with what it is into *saved); what is made, into *made, the caller's to
   free. NULL, with *why (the caller's to free) saying which line cannot be saved, if not. */
static const uint8_t *bytes_of(struct doc *d, const char *text, size_t *n, uint8_t **made, struct basic_program **saved, char **why) {
  *saved = NULL;
  if (!d->basic) return bytes_in(text, d->held, n, made, why);
  return *made = basic_save(text, d->basic, n, saved, why);
}

/* Writes the text to `path`. False (with a box saying why) if that fails. A program kept tokenised is written
   tokenised, and not at all if a line cannot be. */
static bool save(struct doc *d, const char *path_) {
  char *path = keep(path_), *refused = NULL;
  const char *text = text_now(d);
  size_t n;
  uint8_t *made;
  struct basic_program *saved;
  const uint8_t *bytes = bytes_of(d, text, &n, &made, &saved, &refused);
  if (!bytes) {
    say("Could not save '%s': %s.", path, refused);
    free(refused);
    free(path);
    return false;
  }
  FILE *f = fopen(path, "w");
  int why = errno;
  bool ok = f && fwrite(bytes, 1, n, f) == n;
  if (f && !ok) why = errno;
  if (f && fclose(f) != 0 && ok) { ok = false; why = errno; }
  free(made);
  if (!ok) {
    say("Could not save '%s': %s.", path, strerror(why));
    basic_free(saved);
    free(path);
    return false;
  }
  /* (What was written is what lines not changed keep from now on.) */
  if (saved) { basic_free(d->basic); d->basic = saved; }
  free(d->path);
  d->path = path;
  d->changed_since = false;
  recovery_stamp(d);
  mark_saved(d, text);
  doc_show_title(d);
  set_modified(d, false);
  /* Saved under another name, it may be in another language (a program kept tokenised stays BBC BASIC). */
  const char *language = d->basic ? BBC_BASIC : language_of(path, text_now(d));
  if (strcmp(language, d->language)) { d->language = language; doc_show_view(d); }
  return true;
}

/* The save box (the Res file's SaveAs) for this document: the name it offers, and where a name alone goes. */
static void save_as_for(struct doc *d) {
  ossys_toolbox_set(tb, "saveas", "file", d->path ? d->path : doc_name(d));
  ossys_toolbox_set(tb, "saveas", "path", d->path ? d->path : "");
  ossys_toolbox_set(tb, "saveas", "type", sprite_type(d));
}

/* Opens the save box. It shows where the document lives, if anywhere, so OK saves it back there; the icon
   dragged to a directory viewer saves it there. One is up at a time. */
void doc_save_as(struct doc *d, bool close_after) {
  ossys_toolbox_hide(tb, "saveas");
  save_as_for(d);
  d->close_after_save = close_after;
  doc_saving = ossys_toolbox_show(tb, "saveas", NULL) == 0 ? d->id : 0;
}

/* Save (the menu's, and Ctrl-S): a document that has a file is saved back to it; one that has none, or whose
   file cannot be written, gets the save box. */
void doc_save_now(struct doc *d) {
  /* (A file not there, or no longer, is made. One recovered from before its file changed elsewhere is not written over unasked.) */
  if (d->path && !d->changed_since && (access(d->path, W_OK) == 0 || errno == ENOENT)) { save(d, d->path); return; }
  doc_save_as(d, false);
}

bool doc_sent(struct doc *d, uint32_t number, const char *path) {
  /* (A program that cannot be tokenised goes the other way, to be refused there, saying why.) */
  size_t n;
  uint8_t *made;
  struct basic_program *saved;
  char *refused = NULL;
  const uint8_t *bytes = bytes_of(d, text_now(d), &n, &made, &saved, &refused);
  free(refused);
  basic_free(saved);
  ossys_handle pipe;
  if (bytes && n > TRANSFER_MOST) {
    /* (Larger than a pipe holds: a copy at the path in /tmp, which the other program is given when it is there.) */
    FILE *f = fopen(path, "w");
    bool ok = f && fwrite(bytes, 1, n, f) == n;
    if (f && fclose(f) != 0) ok = false;
    if (!ok) say("The document could not be given to the other program: %s.", strerror(errno));
    free(made);
    d->close_after_save = false;
    return true;
  }
  if (!bytes || ossys_desktop_wimp_take_transfer(ossys_wimp(), number, &pipe, NULL) != 0) { free(made); return false; }
  uint8_t *copy = made ? made : (uint8_t *)keep((const char *)bytes);
  for (size_t at = 0; at < n;) {
    uint32_t wrote = 0;
    if (ossys_fs_descriptor_write(pipe, (ossys_bytes){ copy + at, (uint32_t)(n - at) }, &wrote, NULL) != 0 || !wrote) break;
    at += wrote;
  }
  free(copy);
  ossys_drop(pipe);
  /* (Handed to another program, it is not saved anywhere: whether it has unsaved work is as it was.) */
  d->close_after_save = false;
  return true;
}

void doc_received(uint32_t number) {
  ossys_handle pipe;
  if (ossys_desktop_wimp_take_transfer(ossys_wimp(), number, &pipe, NULL) != 0) return;
  struct buf b = { 0 };
  ossys_bytes got;
  while (b.len <= LARGEST && ossys_fs_descriptor_read(pipe, 65536, &got, NULL) == 0 && got.len) buf_addn(&b, (const char *)got.data, got.len);
  ossys_drop(pipe);
  if (b.len > LARGEST) { free(b.data); say("What was saved into Edit is too large to edit (the most is %dK).", LARGEST / 1024); return; }
  const char *why = NULL;
  struct basic_program *basic;
  struct form form;
  char *text = text_from((const uint8_t *)(b.data ? b.data : ""), b.len, "", &basic, &form, &why);
  free(b.data);
  if (!text) { say("What was saved into Edit could not be opened: %s.", why); return; }
  struct doc *d = doc_with("", text, 0, basic, form);
  /* (It is saved nowhere yet: unsaved work, as RISC OS's Edit has data that came by RAM transfer.) */
  if (d) { d->saved_len = (size_t)-1; doc_changed(d); }
}

/* `path` (whole) is where to save. */
void doc_saved_to(struct doc *d, const char *path) {
  if (save(d, path) && d->close_after_save) { doc_close(d); return; }
  d->close_after_save = false;
}

void doc_ask_to_close(struct doc *d) {
  doc_check(d);
  if (!d->modified) { doc_close(d); return; }
  char *message = keepf("'%s' has changes that are not saved.", doc_name(d));
  ossys_toolbox_ask(tb, "dcs", d->id, message, "close");
  free(message);
}

void doc_close_answer(struct doc *d, int button) {
  if (button == 0) doc_close(d);
  else if (button == 2) {
    if (d->path && !d->changed_since) { if (save(d, d->path)) doc_close(d); }
    else {
      doc_save_as(d, true);
    }
  }
}

void doc_free(struct doc *d) {
  for (struct doc **at = &docs; *at; at = &(*at)->next) if (*at == d) { *at = d->next; break; }
  ossys_toolbox_set_modified(tb, d->win, false, NULL);
  ossys_drop(d->win);
  free(d->copy);
  search_free(d->search);
  basic_free(d->basic);
  free(d->path);
  free(d);
}

/* What is the document's own goes with it: the save box if it is up for it, and its Find window. */
static void put_away(struct doc *d) {
  if (doc_saving == d->id) { ossys_toolbox_hide(tb, "saveas"); doc_saving = 0; }
  find_close(d);
}

void doc_close(struct doc *d) {
  put_away(d);
  /* (Closed by the user, saved or discarded: its copy goes. One the Wimp closed over Edit's head keeps it: doc_gone.) */
  recovery_remove(d);
  ossys_desktop_window_close(d->win);
  doc_free(d);
}

void doc_gone(struct doc *d) {
  put_away(d);
  doc_free(d);
}

void doc_set_style(struct doc *d, const char *font, uint32_t size, int invert) {
  if (font) d->font = font;
  if (size) d->size = size;
  if (invert >= 0) d->invert = invert;
  ossys_desktop_window_set_style(d->win, d->font, d->size, d->invert);
}

void doc_set_wrap(struct doc *d, bool wrap) {
  d->wrap = wrap;
  ossys_desktop_window_set_wrap(d->win, wrap);
}

void doc_show_view(struct doc *d) {
  const char *language = !syntax_colouring ? "" : d->chosen ? d->chosen : d->language;
  ossys_desktop_window_set_text_view(d->win, line_numbers, language);
}

/* ---- The Select and Edit menus ---- */

const char *doc_selection(struct doc *d, uint32_t *start, uint32_t *end) {
  const char *text = text_now(d);
  ossys_u32_u32_tuple_t at = { 0, 0 };
  uint32_t len = units_of(text);
  ossys_desktop_window_get_selection(d->win, &at);
  *start = at.f0 < len ? at.f0 : len;
  *end = at.f1 < len ? at.f1 : len;
  return text;
}

void doc_copy(struct doc *d) {
  uint32_t start, end;
  const char *text = doc_selection(d, &start, &end);
  if (end <= start) return;
  /* The clipboard is the desktop's: what is copied here can be pasted in any program. */
  size_t from = byte_at(text, start), to = byte_at(text, end);
  char *picked = keepf("%.*s", (int)(to - from), text + from);
  ossys_desktop_wimp_set_clipboard(ossys_wimp(), picked);
  free(picked);
}

/* (Typed in by the desktop, so that Undo takes it back.) */
void doc_cut(struct doc *d) {
  doc_copy(d);
  ossys_desktop_window_insert(d->win, "");
}

void doc_clear(struct doc *d) {
  uint32_t start, end;
  doc_selection(d, &start, &end);
  ossys_desktop_window_select(d->win, end, end);
}

void doc_select_all(struct doc *d) { ossys_desktop_window_select(d->win, 0, units_of(text_now(d))); }

/* A whole number as Python's int() reads one: spaces round it, a sign, digits (an underscore between two). */
static bool whole_number(const char *s, long long *out) {
  long long n = 0;
  bool negative = false, digits = false;
  while (*s == ' ' || (*s >= '\t' && *s <= '\r')) s++;
  if (*s == '+' || *s == '-') negative = *s++ == '-';
  for (; *s; s++) {
    if (*s >= '0' && *s <= '9') { if (n < 1000000000000LL) n = n * 10 + (*s - '0'); digits = true; }
    else if (*s == '_' && digits && s[1] >= '0' && s[1] <= '9') continue;
    else break;
  }
  while (*s == ' ' || (*s >= '\t' && *s <= '\r')) s++;
  if (!digits || *s) return false;
  *out = negative ? -n : n;
  return true;
}

/* Puts the caret at the start of a line, counting from 1 (or of the last line, if there are fewer). */
void doc_goto(struct doc *d, const char *line) {
  long long number;
  if (!whole_number(line, &number)) return;
  if (number < 1) number = 1;
  const char *text = text_now(d), *at = text;
  uint32_t c, units_ = 0, there = 0;
  long long lines = 1;
  while (lines < number && (c = next_char(&at))) {
    units_ += units(c);
    if (c == '\n') { lines++; there = units_; }
  }
  ossys_desktop_window_select(d->win, there, there);
}

/* Tabs become spaces, to the next column that is a multiple of eight (as Python's expandtabs). */
void doc_expand_tabs(struct doc *d) {
  const char *text = text_now(d), *at = text;
  if (!strchr(text, '\t')) return;
  struct buf b = { 0 };
  uint32_t c, column = 0;
  buf_add(&b, "");
  while ((c = next_char(&at))) {
    if (c == '\t') { do buf_add(&b, " "); while (++column % 8); }
    else { buf_put(&b, c); column = c == '\n' || c == '\r' ? 0 : column + 1; }
  }
  ossys_desktop_window_set_text(d->win, b.data);
  free(b.data);
  doc_changed(d);
}

/* ---- The menu over a document, set out as RISC OS's Edit set its out (the Res file's "menu") ---- */

static const char *const FONTS[] = { "monospace", "sans-serif", "serif" };
static const char *const SIZES[] = { "10", "12", "14", "18", "24" };
/* What was on the clipboard when the menu went up: Paste pastes it. */
static char *clipboard;

static const char *on(bool b) { return b ? "on" : "off"; }

void doc_menu(struct doc *d) {
  doc_check(d);
  const char *text = text_now(d), *clip = "";
  char size[24];
  snprintf(size, sizeof size, "%zu", strlen(text));
  /* Misc ▸ Info: about the file (its size is the text's as it stands). */
  ossys_toolbox_set(tb, "fileinfo", "file", d->path ? d->path : "<untitled>");
  ossys_toolbox_set(tb, "fileinfo", "modified", on(d->modified));
  ossys_toolbox_set(tb, "fileinfo", "size", size);
  /* (With how the file holds it, where that is not UTF-8 with \n ending its lines.) */
  char sprite[16];
  snprintf(sprite, sizeof sprite, "file_%s", sprite_type(d));
  ossys_toolbox_set(tb, "fileinfo", "sprite", sprite);
  static const char *const ENDINGS[] = { "", "CR LF", "CR" };
  const char *encoding = d->held.encoding == UTF8 ? "" : encoding_name(d->held.encoding);
  const char *ending = d->held.cr_shown ? "LF, its CRs shown" : ENDINGS[d->held.ending];
  char *type = d->basic ? keep("BASIC (tokenised)") : !*encoding && !*ending ? keep("Text")
    : keepf("Text (%s%s%s)", encoding, *encoding && *ending ? ", " : "", ending);
  ossys_toolbox_set(tb, "fileinfo", "type", type);
  free(type);
  /* Misc has New tab only where the desktop has tabs: the Res file has it both ways. */
  ossys_toolbox_entry(tb, "menu", "misc", "submenu", tabs_on() ? "misc-tabs" : "misc");
  ossys_toolbox_entry(tb, "menu-angus", "misc", "submenu", tabs_on() ? "misc-tabs" : "misc");
  ossys_toolbox_entry(tb, "misc", "wrap", "ticked", on(d->wrap));
  ossys_toolbox_entry(tb, "misc-tabs", "wrap", "ticked", on(d->wrap));
  /* Save leads to the save field (the file's icon over its name): Return saves to what is typed. */
  save_as_for(d);
  if (ossys_desktop_wimp_get_clipboard(ossys_wimp(), &clip) != 0 || !clip) clip = "";
  free(clipboard);
  clipboard = keep(clip);
  ossys_toolbox_entry(tb, "select", "paste", "greyed", on(!*clipboard));
  for (size_t i = 0; i < COUNT(FONTS); i++) ossys_toolbox_entry(tb, "font", FONTS[i], "ticked", on(!strcmp(d->font, FONTS[i])));
  for (size_t i = 0; i < COUNT(SIZES); i++) ossys_toolbox_entry(tb, "font-size", SIZES[i], "ticked", on(d->size == (uint32_t)atoi(SIZES[i])));
  ossys_toolbox_entry(tb, "display", "invert", "ticked", on(d->invert));
  ossys_toolbox_entry(tb, "display", "wrap", "ticked", on(d->wrap));
  ossys_toolbox_entry(tb, "display", "numbers", "ticked", on(line_numbers));
  ossys_toolbox_entry(tb, "display", "syntax", "ticked", on(syntax_colouring));
  /* Language: Auto (what the file's name or #! line says, shown in brackets), None, or one of them. */
  ossys_toolbox_entry(tb, "display", "language", "greyed", on(!syntax_colouring));
  /* (A program kept tokenised says so: it is listed here, and tokenised again when saved; so does text whose file is not
     UTF-8.) */
  char *automatic = keepf("Auto (%s%s%s)", language_name(d->language), d->basic ? ", tokenised" : d->held.encoding != UTF8 ? ", " : "",
                          d->basic || d->held.encoding == UTF8 ? "" : encoding_name(d->held.encoding));
  ossys_toolbox_entry(tb, "language", "auto", "text", automatic);
  free(automatic);
  ossys_toolbox_entry(tb, "language", "auto", "ticked", on(!d->chosen));
  ossys_toolbox_entry(tb, "language", "none", "ticked", on(d->chosen && !*d->chosen));
  for (size_t i = 0; i < LANGUAGE_COUNT; i++) ossys_toolbox_entry(tb, "language", LANGUAGES[i].id, "ticked", on(d->chosen && !strcmp(d->chosen, LANGUAGES[i].id)));
  /* (Ask Angus is there only while a model is chosen to answer, and there are words to give it.) */
  ossys_toolbox_show_menu(tb, *text_now(d) && ossys_angus_answers() ? "menu-angus" : "menu", d->id);
}

/* Print: the text as it is in the window handed to lpr (which lays it out as a PDF for the browser's print), from a
   file in /tmp that lpr removes. lpr is not waited for; what it says goes to this program's console. */
static void print(struct doc *d) {
  const char *text = text_now(d);
  char path[] = "/tmp/edit-print-XXXXXX";
  int fd = mkstemp(path);
  if (fd < 0) { say("The text could not be printed: %s.", strerror(errno)); return; }
  size_t n = strlen(text), at = 0;
  while (at < n) {
    ssize_t w = write(fd, text + at, n - at);
    if (w < 0 && errno == EINTR) continue;
    if (w <= 0) break;
    at += (size_t)w;
  }
  close(fd);
  if (at < n) { unlink(path); say("The text could not be printed: %s.", strerror(errno)); return; }
  /* (Nothing else is a child of Edit's: lpr is let go of without being waited for.) */
  signal(SIGCHLD, SIG_IGN);
  extern char **environ;
  char *argv[] = { "lpr", "-r", "-J", (char *)doc_name(d), path, NULL };
  pid_t pid;
  posix_spawnattr_t attr;
  sigset_t chld;
  sigemptyset(&chld);
  sigaddset(&chld, SIGCHLD);
  posix_spawnattr_init(&attr);
  posix_spawnattr_setsigdefault(&attr, &chld);
  posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSIGDEF);
  int r = posix_spawnp(&pid, "lpr", NULL, &attr, argv, environ);
  posix_spawnattr_destroy(&attr);
  if (r != 0) { unlink(path); say("The text could not be printed: lpr: %s.", strerror(r)); }
}

/* Ask Angus about this: what is selected, else the document as it is in the window, saved or not. Angus shows it, and sends it when the user says (ADR 0188). */
/* What was given last, so that an answer can go where it came from (Put in Edit, ADR 0189): the document, the text, and where it was (in the desktop's units). */
#define ASKS 16
static struct ask { uint32_t number, doc, from; bool selected; char *text, *put; } asks[ASKS];     /* (`put`: what an answer put there since) */
static uint32_t asked;

static void ask_angus(struct doc *d) {
  uint32_t start, end;
  const char *text = doc_selection(d, &start, &end);
  bool some = end > start;
  size_t from = some ? byte_at(text, start) : 0, to = some ? byte_at(text, end) : strlen(text);
  char *given = keepf("%.*s", (int)(to - from), text + from), *name = keepf("%s%s", doc_name(d), !some && d->modified ? ", not saved" : "");
  char *reply = keepf("%u", (unsigned)++asked);
  if (!ossys_ask_angus_for(some ? "selection" : "document", name, given, to - from, reply)) say("This could not be given to Angus.");
  struct ask *a = &asks[asked % ASKS];
  free(a->text);
  free(a->put);
  *a = (struct ask){ asked, d->id, start, some, given, NULL };
  free(reply);
  free(name);
}

/* Put in Edit, which the user pressed in Angus: in place of what was selected when it was given, or at the caret if nothing was. Typed in by the
   desktop in one go, so that one Undo takes it out; then it is selected, and the window comes to the front. */
void doc_answered(uint32_t number) {
  ossys_desktop_handed_over_t h;
  if (ossys_desktop_wimp_take_handed(ossys_wimp(), number, &h, NULL) != 0 || strcmp(h.about, "reply")) return;
  uint32_t n = (uint32_t)strtoul(h.name, NULL, 10), start, end;
  struct ask *a = &asks[n % ASKS];
  char *came = grab(h.data.len + 2);
  memcpy(came, h.data.data, h.data.len);
  came[h.data.len] = 0;
  struct doc *d = n && a->number == n ? doc_of(a->doc) : NULL;
  if (!d) { free(came); say("The document is no longer open in Edit, so nothing was put in. Copy, in Angus, copies the answer."); return; }
  const char *text = doc_selection(d, &start, &end);
  if (a->selected || a->put) {
    /* What an earlier answer put there, else (that undone, or none yet) what was given: where it was, or anywhere if it is in the document once. */
    const char *there[2] = { a->put, a->selected ? a->text : NULL }, *in_place = NULL, *was = NULL;
    size_t at = byte_at(text, a->from);
    for (int i = 0; i < 2 && !in_place; i++) if (there[i] && *there[i] && !strncmp(text + at, there[i], strlen(there[i]))) in_place = text + at, was = there[i];
    for (int i = 0; i < 2 && !in_place; i++) {
      const char *found = there[i] && *there[i] ? strstr(text, there[i]) : NULL;
      if (found && !strstr(found + 1, there[i])) in_place = found, was = there[i];
    }
    if (in_place) {
      /* (Whole lines stay whole lines.) */
      if (was[strlen(was) - 1] == '\n' && *came && came[strlen(came) - 1] != '\n') strcat(came, "\n");
      char *before = keepf("%.*s", (int)(in_place - text), text);
      start = units_of(before);
      free(before);
      end = start + units_of(was);
    } else if (a->selected) {
      free(came);
      say("What you gave Angus has been changed in the document since, so nothing was put in. Copy, in Angus, copies the answer.");
      return;
    } else start = end;
  } else start = end;
  ossys_desktop_window_select(d->win, start, end);
  ossys_desktop_window_insert(d->win, came);
  ossys_desktop_window_select(d->win, start, start + units_of(came));
  ossys_desktop_window_raise(d->win);
  /* (Pressed again, or for a later answer: that goes in place of this.) */
  a->from = start;
  free(a->put);
  a->put = came;
}

void doc_menu_choice(struct doc *d, const char *event, const char *entry, const char *typed) {
#define IS(name) (!strcmp(event, name))
  if (IS("new-tab")) doc_open("", d->id);
  else if (IS("save-now")) doc_save_now(d);
  else if (IS("wrap")) doc_set_wrap(d, !d->wrap);
  else if (IS("print")) print(d);
  else if (IS("ask-angus")) ask_angus(d);
  else if (IS("select-all")) doc_select_all(d);
  else if (IS("copy")) doc_copy(d);
  else if (IS("cut")) doc_cut(d);
  else if (IS("paste")) ossys_desktop_window_insert(d->win, clipboard ? clipboard : "");
  else if (IS("clear")) doc_clear(d);
  else if (IS("find")) find_open(d);
  else if (IS("goto")) doc_goto(d, typed);
  else if (IS("expand-tabs")) doc_expand_tabs(d);
  else if (IS("undo")) ossys_desktop_window_undo(d->win, false);
  else if (IS("redo")) ossys_desktop_window_undo(d->win, true);
  else if (IS("font")) { for (size_t i = 0; i < COUNT(FONTS); i++) if (!strcmp(entry, FONTS[i])) doc_set_style(d, FONTS[i], 0, -1); }
  else if (IS("font-size")) doc_set_style(d, NULL, (uint32_t)atoi(entry), -1);
  else if (IS("invert")) doc_set_style(d, NULL, 0, !d->invert);
  else if (IS("line-numbers")) set_view_option("edit.line-numbers", !line_numbers);
  else if (IS("syntax")) set_view_option("edit.syntax", !syntax_colouring);
  else if (IS("language")) {
    d->chosen = !strcmp(entry, "auto") ? NULL : !strcmp(entry, "none") ? "" : NULL;
    for (size_t i = 0; i < LANGUAGE_COUNT; i++) if (!strcmp(entry, LANGUAGES[i].id)) d->chosen = LANGUAGES[i].id;
    doc_show_view(d);
  }
#undef IS
}
