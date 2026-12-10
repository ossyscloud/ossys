/* Find text and Text found.

   Find opens the Find text window. Go looks from the caret to the end of the text (it does not go
   round to the top) and, at a match, opens the Text found window: Stop, Continue (the next match),
   Replace (this one, then the next), Last replace (this one, and stop) and End of file replace (this
   one and every one after it). Count says how many matches lie after the caret; Previous puts back
   what was last looked for. With Magic characters ticked, in Find:

       \*  any string (the shortest that fits, within a line)     \.  any character
       \a  a letter or a digit                                    \d  a digit

   and in both Find and Replace with:

       \n  newline    \t  tab    \cX  Ctrl-X    \xXX  the character with hex code XX
       \\  a backslash            \&  (Replace with only) the text that was found

   Everything else stands for itself. Case sensitive off, a letter matches either case. Matches are
   found as a regular expression's are, one after another, never overlapping; one of no length is no
   match. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wctype.h>
#include "edit.h"

enum kind { LITERAL, ANY, SHORTEST, ALNUM, DIGIT };
struct token { enum kind kind; uint32_t c; };
/* What the Find text window asked for: the pattern, and Replace with (a character, or FOUND for the text that was found). */
#define FOUND 0xffffffffu
struct search { struct token *pattern; size_t len; uint32_t *replace; size_t replace_len; bool any_case; char *find; };

/* The values the Find text window last searched with (Previous puts them back). */
static char *last[4];
static const char *const NAMES[4] = { "find", "replace", "case", "magic" };
enum { FIND, REPLACE, CASE, MAGIC };

void search_free(struct search *s) {
  if (!s) return;
  free(s->pattern);
  free(s->replace);
  free(s->find);
  free(s);
}

/* ---- Text as characters ---- */

/* Text as characters, with where each starts in bytes and in the window's units (one more of each for the end). */
struct chars { uint32_t *c; size_t *byte; uint32_t *unit; size_t n; const char *text; };

static struct chars chars_of(const char *text) {
  size_t most = strlen(text) + 1;
  struct chars t = { grab(most * sizeof *t.c), grab(most * sizeof *t.byte), grab(most * sizeof *t.unit), 0, text };
  const char *at = text;
  uint32_t unit = 0, c;
  for (;;) {
    t.byte[t.n] = (size_t)(at - text);
    t.unit[t.n] = unit;
    if (!(c = next_char(&at))) break;
    t.c[t.n++] = c;
    unit += units(c);
  }
  return t;
}

static void chars_free(struct chars *t) { free(t->c); free(t->byte); free(t->unit); }

/* The first character at or after a position in units. */
static size_t index_of(const struct chars *t, uint32_t unit) {
  size_t i = 0;
  while (i < t->n && t->unit[i] < unit) i++;
  return i;
}

/* ---- Magic characters ---- */

static int hex(uint32_t c) {
  if (c >= '0' && c <= '9') return (int)(c - '0');
  if (c >= 'a' && c <= 'f') return (int)(c - 'a' + 10);
  if (c >= 'A' && c <= 'F') return (int)(c - 'A' + 10);
  return -1;
}

/* Reads text with magic characters in it (or, without `magic`, as it is): each character, and
   whether it stands for something else (\*, \., \a, \d, \&). Returns how many. */
static size_t parts_of(const char *text, bool magic, uint32_t *c, bool *special) {
  struct chars t = chars_of(text);
  size_t n = 0;
  for (size_t i = 0; i < t.n;) {
    uint32_t ch = t.c[i++];
    special[n] = false;
    if (!magic || ch != '\\' || i == t.n) { c[n++] = ch; continue; }
    ch = t.c[i++];
    if (ch == 'x' && i + 2 <= t.n && hex(t.c[i]) >= 0 && hex(t.c[i + 1]) >= 0) { c[n++] = (uint32_t)(hex(t.c[i]) * 16 + hex(t.c[i + 1])); i += 2; }
    else if (ch == 'c' && i < t.n) c[n++] = t.c[i++] & 31;
    else if (ch == 'n' || ch == 't') c[n++] = ch == 'n' ? '\n' : '\t';
    else { special[n] = ch < 128 && strchr("*.ad&", (int)ch) != NULL; c[n++] = ch; }
  }
  chars_free(&t);
  return n;
}

static struct search *search_of(char *const values[4]) {
  bool magic = !strcmp(values[MAGIC], "on");
  struct search *s = grab(sizeof *s);
  size_t most = strlen(values[FIND]) + strlen(values[REPLACE]) + 1;
  uint32_t *c = grab(most * sizeof *c);
  bool *special = grab(most * sizeof *special);
  size_t n = parts_of(values[FIND], magic, c, special);
  s->pattern = grab((n + 1) * sizeof *s->pattern);
  for (size_t i = 0; i < n; i++) {
    enum kind k = LITERAL;
    if (special[i]) k = c[i] == '*' ? SHORTEST : c[i] == '.' ? ANY : c[i] == 'a' ? ALNUM : c[i] == 'd' ? DIGIT : LITERAL;
    s->pattern[s->len++] = (struct token){ k, c[i] };
  }
  n = parts_of(values[REPLACE], magic, c, special);
  s->replace = grab((n + 1) * sizeof *s->replace);
  for (size_t i = 0; i < n; i++) s->replace[s->replace_len++] = special[i] && c[i] == '&' ? FOUND : c[i];
  s->any_case = strcmp(values[CASE], "on") != 0;
  s->find = keep(values[FIND]);
  free(c);
  free(special);
  return s;
}

/* ---- Matching ---- */

static bool same(const struct search *s, uint32_t a, uint32_t b) {
  if (a == b) return true;
  return s->any_case && (towlower((wint_t)a) == towlower((wint_t)b) || towupper((wint_t)a) == towupper((wint_t)b));
}

/* Whether the pattern from token `k` matches the text at character i, and where the match ends.
   With `longer`, a match of no length from `from` does not count. */
static bool match_at(const struct search *s, size_t k, const struct chars *t, size_t i, size_t from, bool longer, size_t *end) {
  for (; k < s->len; k++) {
    const struct token *p = &s->pattern[k];
    if (p->kind == SHORTEST) {
      /* As few characters as will do, and none of them a newline. */
      for (size_t j = i;; j++) {
        if (match_at(s, k + 1, t, j, from, longer, end)) return true;
        if (j >= t->n || t->c[j] == '\n') return false;
      }
    }
    if (i >= t->n) return false;
    uint32_t c = t->c[i];
    bool ok = p->kind == ANY || (p->kind == LITERAL && same(s, c, p->c)) || (p->kind == DIGIT && c >= '0' && c <= '9') || (p->kind == ALNUM && c != '_' && iswalnum((wint_t)c));
    if (!ok) return false;
    i++;
  }
  if (longer && i == from) return false;
  *end = i;
  return true;
}

/* The first match at or after character `from` (of some length). */
static bool next_match(const struct search *s, const struct chars *t, size_t from, size_t *start, size_t *end) {
  for (size_t i = from; i <= t->n; i++) if (match_at(s, 0, t, i, i, true, end)) { *start = i; return true; }
  return false;
}

/* ---- The windows ---- */

/* Opens the Res file's Find text ("find") or Text found ("found") window for the document, in place of the other. */
static void open_form(struct doc *d, const char *name) {
  find_close(d);
  if (!(d->form = ossys_toolbox_create(tb, name, NULL, NULL))) return;
  d->form_id = ossys_template_id(d->form);
}

void find_close(struct doc *d) {
  if (d->form) ossys_toolbox_close(tb, d->form);
  d->form = NULL;
  d->matched = false;
}

void find_gone(struct doc *d) {
  d->form = NULL;
  d->matched = false;
}

void find_open(struct doc *d) { open_form(d, "find"); }

/* Selects the first match at or after `at` (units), with the Text found window to say what next. */
static void find_from(struct doc *d, const char *text, uint32_t at) {
  struct chars t = chars_of(text);
  size_t start, end;
  bool found = next_match(d->search, &t, index_of(&t, at), &start, &end);
  uint32_t from = found ? t.unit[start] : 0, to = found ? t.unit[end] : 0;
  chars_free(&t);
  if (!found) {
    /* Text found has nothing left to be about; Find text stays, to try something else. */
    if (d->matched) find_close(d);
    say("'%s' was not found.", d->search->find);
    return;
  }
  if (!d->matched) open_form(d, "found");
  d->matched = true;
  d->match[0] = from;
  d->match[1] = to;
  ossys_desktop_window_select(d->win, from, to);
}

/* What replaces a match (characters start to end of the text). */
static void replacement(const struct search *s, const struct chars *t, size_t start, size_t end, struct buf *out) {
  for (size_t i = 0; i < s->replace_len; i++) {
    if (s->replace[i] == FOUND) buf_addn(out, t->text + t->byte[start], t->byte[end] - t->byte[start]);
    else buf_put(out, s->replace[i]);
  }
}

/* Continue, Replace, Last replace or End of file replace, in the Text found window. */
static void found(struct doc *d, const char *name) {
  uint32_t ignored, caret;
  const char *text = doc_selection(d, &ignored, &caret);
  struct chars t = chars_of(text);
  size_t start = index_of(&t, d->match[0]), here;
  if (!match_at(d->search, 0, &t, start, start, false, &here) || t.unit[here] != d->match[1] || t.unit[start] != d->match[0]) {
    /* The text has been edited since the match was found: look again from the caret. */
    chars_free(&t);
    find_from(d, text, caret);
    return;
  }
  if (!strcmp(name, "continue")) { uint32_t end = t.unit[here]; chars_free(&t); find_from(d, text, end); return; }
  /* Each replacement is typed in over the selection, so that Undo takes it back. End of file
     replace types the whole stretch from this match to the last in one go. */
  struct buf typed = { 0 };
  size_t at = start, count = 0, s, e;
  buf_add(&typed, "");
  if (!strcmp(name, "all")) {
    for (size_t from = start; next_match(d->search, &t, from, &s, &e); from = e, count++) {
      buf_addn(&typed, text + t.byte[at], t.byte[s] - t.byte[at]);
      replacement(d->search, &t, s, e, &typed);
      at = e;
    }
  } else {
    replacement(d->search, &t, start, here, &typed);
    at = here;
    count = 1;
  }
  uint32_t from_unit = t.unit[start];
  ossys_desktop_window_select(d->win, from_unit, t.unit[at]);
  ossys_desktop_window_insert(d->win, typed.data);
  if (!strcmp(name, "replace")) {
    /* (Looked for in the text as it will be: the window may not have it yet.) */
    struct buf after = { 0 };
    buf_addn(&after, text, t.byte[start]);
    buf_add(&after, typed.data);
    buf_add(&after, text + t.byte[at]);
    uint32_t next = from_unit + units_of(typed.data);
    chars_free(&t);
    free(typed.data);
    find_from(d, after.data, next);
    free(after.data);
    return;
  }
  chars_free(&t);
  free(typed.data);
  find_close(d);
  if (!strcmp(name, "all")) say("%zu replaced.", count);
}

void find_button(struct doc *d, const char *name) {
  if (!d->form) return;
  if (!strcmp(name, "previous")) {
    for (int k = 0; k < 4; k++) ossys_template_set(d->form, NAMES[k], last[k] ? last[k] : k >= CASE ? "off" : "");
  } else if (!strcmp(name, "count") || !strcmp(name, "go")) {
    const char *got[4];
    for (int k = 0; k < 4; k++) { got[k] = ossys_template_get(d->form, NAMES[k]); if (!*got[k] && k >= CASE) got[k] = "off"; }
    if (!*got[FIND]) return;
    char *kept[4];
    for (int k = 0; k < 4; k++) kept[k] = keep(got[k]);
    for (int k = 0; k < 4; k++) { free(last[k]); last[k] = kept[k]; }
    search_free(d->search);
    d->search = search_of(last);
    uint32_t ignored, caret;
    const char *text = doc_selection(d, &ignored, &caret);
    if (!strcmp(name, "go")) { find_from(d, text, caret); return; }
    struct chars t = chars_of(text);
    size_t count = 0, s, e;
    for (size_t from = index_of(&t, caret); next_match(d->search, &t, from, &s, &e); from = e) count++;
    chars_free(&t);
    if (count == 1) say("'%s' was found once.", last[FIND]);
    else say("'%s' was found %zu times.", last[FIND], count);
  } else if (!strcmp(name, "stop")) {
    /* (Which also gives the keyboard back to the text.) */
    if (d->matched) ossys_desktop_window_select(d->win, d->match[0], d->match[1]);
    find_close(d);
  } else if (d->matched && d->search) found(d, name);
}
