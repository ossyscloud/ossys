/* HTML read as Python's html.parser.HTMLParser reads it (the 3.14 one, with convert_charrefs, fed a
   page whole and closed), which is what Browse was first written with: tags with their attributes,
   end tags and text, in order, and nothing else (comments, declarations and processing
   instructions are passed over). It is a tokenizer, not a tree builder: nothing is nested or
   closed for the page. The contents of script, style, xmp, iframe, noembed and noframes are text
   up to their end tag, and of title and textarea too (with references replaced); after plaintext,
   everything is text. A construct left open at the end (a tag with no ">") takes the rest of the
   page with it, as Python's does. The desktop cleans what Browse makes of this again, strictly:
   this is not what keeps anything out. */
#include <ctype.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include "browse.h"
#include "entities.h"

/* ---- Character references (Python's html.unescape) ---- */

static const char *entity(const char *name, size_t n) {
  char key[40];
  if (n == 0 || n >= sizeof key) return NULL;
  memcpy(key, name, n);
  key[n] = 0;
  size_t lo = 0, hi = COUNT(ENTITIES);
  while (lo < hi) {
    size_t mid = (lo + hi) / 2;
    int c = strcmp(key, ENTITIES[mid].name);
    if (!c) return ENTITIES[mid].text;
    if (c < 0) hi = mid; else lo = mid + 1;
  }
  return NULL;
}

static const uint16_t WINDOWS_1252[32] = {
  0x20ac, 0x81, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0x8d, 0x017d, 0x8f,
  0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0x9d, 0x017e, 0x0178,
};

static void put_number(struct buf *b, uint64_t num) {
  if (num == 0) { buf_put(b, 0xfffd); return; }
  if (num == 0x0d) { buf_put(b, '\r'); return; }
  if (num >= 0x80 && num <= 0x9f) { buf_put(b, WINDOWS_1252[num - 0x80]); return; }
  if ((num >= 0xd800 && num <= 0xdfff) || num > 0x10ffff) { buf_put(b, 0xfffd); return; }
  /* (Characters HTML does not allow are left out.) */
  if ((num >= 1 && num <= 8) || num == 0x0b || (num >= 0x0e && num <= 0x1f) || num == 0x7f || (num >= 0xfdd0 && num <= 0xfdef) ||
      (num & 0xfffe) == 0xfffe) return;
  buf_put(b, (uint32_t)num);
}

/* A numeric reference at s (just after "&#"): its end, or NULL if it is not one. */
static const char *numeric(const char *s, const char *end, uint64_t *num) {
  bool hex = s < end && (*s == 'x' || *s == 'X');
  const char *at = s + hex;
  uint64_t v = 0;
  const char *start = at;
  while (at < end && (hex ? isxdigit((unsigned char)*at) : isdigit((unsigned char)*at))) {
    int d = isdigit((unsigned char)*at) ? *at - '0' : (tolower((unsigned char)*at) - 'a' + 10);
    if (v < 0x110000) v = v * (hex ? 16 : 10) + (uint64_t)d;
    at++;
  }
  if (at == start) return NULL;
  *num = v;
  return at;
}

static bool reference_char(unsigned char c) { return !(c == '\t' || c == '\n' || c == '\f' || c == ' ' || c == '<' || c == '&' || c == '#' || c == ';'); }

void buf_unescape(struct buf *b, const char *s, size_t n) {
  const char *end = s + n, *from = s, *at = s;
  buf_addn(b, "", 0);
  while ((at = memchr(at, '&', (size_t)(end - at)))) {
    const char *ref = at + 1, *after;
    uint64_t num;
    if (ref < end && *ref == '#') {
      if (!(after = numeric(ref + 1, end, &num))) { at++; continue; }
      if (after < end && *after == ';') after++;
      buf_addn(b, from, (size_t)(at - from));
      put_number(b, num);
    } else {
      /* A name: up to 32 characters that cannot end one, and a ";" if there is one. */
      after = ref;
      for (int count = 0; count < 32 && after < end && reference_char((unsigned char)*after); count++) {
        after++;
        while (after < end && ((unsigned char)*after & 0xc0) == 0x80) after++;
      }
      if (after == ref) { at++; continue; }
      if (after < end && *after == ';') after++;
      buf_addn(b, from, (size_t)(at - from));
      const char *text = entity(ref, (size_t)(after - ref));
      if (text) buf_add(b, text);
      else {
        /* The longest name it starts with, the rest left as it is. */
        size_t x = (size_t)(after - ref);
        for (x = x - 1; x > 1 && !(text = entity(ref, x)); x--) {}
        if (text) { buf_add(b, text); buf_addn(b, ref + x, (size_t)(after - ref) - x); }
        else { buf_add(b, "&"); buf_addn(b, ref, (size_t)(after - ref)); }
      }
    }
    from = at = after;
  }
  buf_addn(b, from, (size_t)(end - from));
}

/* In an attribute's value only whole names are replaced, and never one followed by "=". */
static void buf_unescape_attribute(struct buf *b, const char *s, size_t n) {
  const char *end = s + n, *from = s, *at = s;
  buf_addn(b, "", 0);
  while ((at = memchr(at, '&', (size_t)(end - at)))) {
    const char *ref = at + 1, *after = ref;
    uint64_t num;
    bool number = false;
    if (after < end && *after == '#') {
      if (!(after = numeric(ref + 1, end, &num))) { at++; continue; }
      number = true;
    } else if (after < end && isalpha((unsigned char)*after)) {
      while (after < end && isalnum((unsigned char)*after)) after++;
    } else { at++; continue; }
    const char *name_end = after;
    if (after < end && (*after == ';' || *after == '=')) after++;
    buf_addn(b, from, (size_t)(at - from));
    if (number) {
      put_number(b, num);
      buf_addn(b, name_end, (size_t)(after - name_end));
      if (name_end < after && *name_end == ';') b->len--, b->data[b->len] = 0;
    } else {
      const char *text = after[-1] == '=' ? NULL : entity(ref, (size_t)(after - ref));
      if (text) buf_add(b, text); else buf_addn(b, at, (size_t)(after - at));
    }
    from = at = after;
  }
  buf_addn(b, from, (size_t)(end - from));
}

/* ---- The tokenizer ---- */

static bool ws(char c) { return c == '\t' || c == '\n' || c == '\r' || c == '\f' || c == ' '; }
static bool alpha(char c) { return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z'); }

struct reading { const char *s; size_t n; const struct html_reader *r; };

static void text(struct reading *g, const char *s, size_t n, bool unescape) {
  if (!n) return;
  if (!unescape || !memchr(s, '&', n)) { g->r->text(g->r->self, s, n); return; }
  struct buf b = { 0 };
  buf_unescape(&b, s, n);
  g->r->text(g->r->self, b.data, b.len);
  free(b.data);
}

/* After an attribute's name: "= value", if there is one. Where it ends (`p` if there is none). */
static size_t value_at(const char *s, size_t n, size_t p, size_t *vstart, size_t *vend) {
  size_t q = p;
  while (q < n && ws(s[q])) q++;
  if (q >= n || s[q] != '=') return p;
  q++;
  while (q < n && ws(s[q])) q++;
  if (q < n && (s[q] == '\'' || s[q] == '"')) {
    const char *close = memchr(s + q + 1, s[q], n - q - 1);
    if (!close) return p;
    *vstart = q;
    *vend = (size_t)(close - s) + 1;
    return *vend;
  }
  *vstart = q;
  while (q < n && s[q] != '>' && !ws(s[q])) q++;
  *vend = q;
  return q;
}

static bool can_follow(char before) { return before == '\'' || before == '"' || ws(before) || before == '/'; }

/* Where a tag that starts at p (its name) ends: after its ">" if it has one. */
static size_t tag_end(const char *s, size_t n, size_t p) {
  p++;
  while (p < n && !ws(s[p]) && s[p] != '/' && s[p] != '>') p++;
  while (p < n && (ws(s[p]) || s[p] == '/')) p++;
  while (p < n && can_follow(s[p - 1]) && !ws(s[p]) && s[p] != '/' && s[p] != '>') {
    p++;
    while (p < n && !ws(s[p]) && s[p] != '/' && s[p] != '=' && s[p] != '>') p++;
    size_t vs, ve;
    p = value_at(s, n, p, &vs, &ve);
    while (p < n && (ws(s[p]) || s[p] == '/')) p++;
  }
  if (p < n && s[p] == '>') p++;
  return p;
}

/* A tag's name (lower case, the caller's to free) and where what follows it starts. */
static char *tag_name(const char *s, size_t n, size_t p, size_t *after) {
  size_t start = p++;
  while (p < n && !ws(s[p]) && s[p] != '/' && s[p] != '>') p++;
  char *name = keepn(s + start, p - start);
  for (char *c = name; *c; c++) *c = (char)tolower((unsigned char)*c);
  while (p < n && (ws(s[p]) || (s[p] == '/' && !(p + 1 < n && s[p + 1] == '>')))) p++;
  *after = p;
  return name;
}

static const char *const RAW[] = { "script", "style", "xmp", "iframe", "noembed", "noframes" };

/* Returns where reading goes on, and sets the mode a start tag leaves (text up to its end tag). */
static long start_tag(struct reading *g, size_t i, char **raw, bool *escapable) {
  const char *s = g->s;
  size_t n = g->n, endpos = tag_end(s, n, i + 1), k;
  if (s[endpos - 1] != '>') return -1;
  char *tag = tag_name(s, n, i + 1, &k);
  struct attr *attrs = NULL;
  size_t count = 0;
  while (k < endpos) {
    if (!can_follow(s[k - 1]) || ws(s[k]) || s[k] == '/' || s[k] == '>') break;
    size_t start = k;
    k++;
    while (k < n && !ws(s[k]) && s[k] != '/' && s[k] != '=' && s[k] != '>') k++;
    struct attr a = { keepn(s + start, k - start), NULL, false };
    for (char *c = a.name; *c; c++) *c = (char)tolower((unsigned char)*c);
    size_t vs = 0, ve = 0, after = value_at(s, n, k, &vs, &ve);
    a.has_value = after != k;
    if (a.has_value) {
      if (ve - vs >= 2 && (s[vs] == '\'' || s[vs] == '"') && s[ve - 1] == s[vs]) vs++, ve--;
      struct buf v = { 0 };
      buf_unescape_attribute(&v, s + vs, ve - vs);
      a.value = buf_take(&v);
    }
    k = after;
    while (k < n && (ws(s[k]) || (s[k] == '/' && !(k + 1 < n && s[k + 1] == '>')))) k++;
    attrs = regrab(attrs, (count + 1) * sizeof *attrs);
    attrs[count++] = a;
  }
  /* What is left must be ">" or "/>", give or take white space; otherwise the tag is text. */
  size_t a = k, b = endpos;
  while (a < b && ws(s[a])) a++;
  while (b > a && ws(s[b - 1])) b--;
  bool closed = b - a == 2 && s[a] == '/' && s[a + 1] == '>';
  if (!closed && !(b - a == 1 && s[a] == '>')) text(g, s + i, endpos - i, false);
  else {
    g->r->start(g->r->self, tag, attrs, count, closed);
    if (!closed) {
      for (size_t r = 0; r < COUNT(RAW); r++) if (!strcmp(tag, RAW[r])) { *raw = keep(tag); *escapable = false; }
      if (!strcmp(tag, "plaintext")) { *raw = keep(tag); *escapable = false; }
      if (!strcmp(tag, "textarea") || !strcmp(tag, "title")) { *raw = keep(tag); *escapable = true; }
    }
  }
  for (size_t j = 0; j < count; j++) { free(attrs[j].name); free(attrs[j].value); }
  free(attrs);
  free(tag);
  return (long)endpos;
}

static long end_tag(struct reading *g, size_t i, char **raw, bool *escapable) {
  const char *s = g->s;
  size_t n = g->n;
  if (!memchr(s + i + 2, '>', n - i - 2)) return -1;
  if (!(i + 2 < n && alpha(s[i + 2]))) {
    if (i + 2 < n && s[i + 2] == '>') return (long)i + 3;
    return (long)((const char *)memchr(s + i + 2, '>', n - i - 2) - s) + 1;
  }
  size_t j = tag_end(s, n, i + 2), after;
  if (s[j - 1] != '>') return -1;
  char *tag = tag_name(s, n, i + 2, &after);
  g->r->end(g->r->self, tag);
  free(tag);
  free(*raw);
  *raw = NULL;
  *escapable = true;
  return (long)j;
}

/* Where the text of a raw element ends: its end tag ("</name" and then a space, "/" or ">"). */
static size_t raw_end(const char *s, size_t n, size_t i, const char *raw) {
  size_t len = strlen(raw);
  if (!strcmp(raw, "plaintext")) return n;
  for (const char *at = s + i; (at = memchr(at, '<', (size_t)(s + n - at))); at++) {
    size_t p = (size_t)(at - s);
    if (p + 2 + len < n && at[1] == '/' && !strncasecmp(at + 2, raw, len)) {
      char c = at[2 + len];
      if (ws(c) || c == '/' || c == '>') return p;
    }
  }
  return SIZE_MAX;
}

static const char *find(const char *s, size_t n, size_t from, const char *what) {
  size_t w = strlen(what);
  for (size_t p = from; p + w <= n; p++) if (!memcmp(s + p, what, w)) return s + p;
  return NULL;
}

void html_read(const char *s, size_t n, const struct html_reader *r) {
  struct reading g = { s, n, r };
  char *raw = NULL;
  bool escapable = true;
  size_t i = 0;
  while (i < n) {
    size_t j;
    if (!raw) {
      const char *lt = memchr(s + i, '<', n - i);
      j = lt ? (size_t)(lt - s) : n;
    } else if ((j = raw_end(s, n, i, raw)) == SIZE_MAX) break;
    if (i < j) text(&g, s + i, j - i, escapable);
    i = j;
    if (i == n) break;
    long k;
    if (i + 1 < n && alpha(s[i + 1])) k = start_tag(&g, i, &raw, &escapable);
    else if (i + 1 < n && s[i + 1] == '/') k = end_tag(&g, i, &raw, &escapable);
    else if (!strncmp(s + i, "<!--", 4) && i + 4 <= n) {
      if (i + 4 < n && s[i + 4] == '>') k = (long)i + 5;
      else if (i + 5 < n && s[i + 4] == '-' && s[i + 5] == '>') k = (long)i + 6;
      else {
        k = -1;
        for (size_t p = i + 4; p + 2 < n; p++) {
          if (s[p] != '-' || s[p + 1] != '-') continue;
          if (s[p + 2] == '>') { k = (long)p + 3; break; }
          if (s[p + 2] == '!' && p + 3 < n && s[p + 3] == '>') { k = (long)p + 4; break; }
        }
      }
    } else if (i + 1 < n && s[i + 1] == '?') {
      const char *gt = memchr(s + i + 2, '>', n - i - 2);
      k = gt ? (long)(gt - s) + 1 : -1;
    } else if (i + 1 < n && s[i + 1] == '!') {
      const char *close;
      if (!strncmp(s + i, "<![CDATA[", 9) && i + 9 <= n) k = (close = find(s, n, i + 9, "]]>")) ? (long)(close - s) + 3 : -1;
      else if (i + 9 <= n && !strncasecmp(s + i, "<!doctype", 9)) k = (close = memchr(s + i + 9, '>', n - i - 9)) ? (long)(close - s) + 1 : -1;
      else k = (close = memchr(s + i + 2, '>', n - i - 2)) ? (long)(close - s) + 1 : -1;
    } else {
      text(&g, "<", 1, false);
      k = (long)i + 1;
    }
    if (k < 0) {
      /* Left open at the end: it takes the rest of the page ("</" alone is text). */
      if (i + 2 == n && s[i + 1] == '/') text(&g, "</", 2, false);
      i = n;
      break;
    }
    i = (size_t)k;
  }
  if (i < n) text(&g, s + i, n - i, escapable);
  free(raw);
}
