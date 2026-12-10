/* Pages: what was fetched, made fit to show in Reader mode. An HTML page is cut down to what the
   desktop will show (which cleans it again, strictly: this is to keep it small, and is not what
   keeps anything out), and its title, base, pictures and plain text are found on the way. A
   picture is shown as itself, text and data as preformatted text, anything else as a note. */
#include <ctype.h>
#include <errno.h>
#include <iconv.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include "browse.h"

static const char *const PICTURE_TYPES[] = { "image/png", "image/gif", "image/jpeg", "image/webp", "image/svg+xml" };

/* ---- Text in the page's character set ---- */

/* The charset=NAME in `s` (case aside): NAME, or NULL; the first, or with `last` the last. `unicode`
   lets a name have any character beyond ASCII in it (as a pattern over text does; over bytes, it
   is ASCII alone). */
static char *charset_in(const char *s, size_t n, bool unicode, bool last) {
  char *found = NULL;
  for (size_t i = 0; i + 8 <= n; i++) {
    if (strncasecmp(s + i, "charset=", 8)) continue;
    size_t p = i + 8;
    if (p < n && (s[p] == '"' || s[p] == '\'')) p++;
    size_t start = p;
    while (p < n && (isalnum((unsigned char)s[p]) || s[p] == '_' || s[p] == '.' || s[p] == ':' || s[p] == '-' || (unicode && (unsigned char)s[p] >= 0x80))) p++;
    if (p == start) continue;
    free(found);
    found = keepn(s + start, p - start);
    if (!last) break;
  }
  return found;
}

/* <meta[^>]+charset=...: in the first 4 KiB of the page (the last in the first tag that has one). */
static char *meta_charset(const uint8_t *data, size_t n) {
  const char *s = (const char *)data;
  if (n > 4096) n = 4096;
  for (size_t i = 0; i + 5 < n; i++) {
    if (strncasecmp(s + i, "<meta", 5)) continue;
    size_t end = i + 5;
    while (end < n && s[end] != '>') end++;
    /* (At least one character between "<meta" and "charset=".) */
    if (end > i + 5) {
      char *found = charset_in(s + i + 6, end - i - 6, false, true);
      if (found) return found;
    }
  }
  return NULL;
}

static bool named(const char *name, const char *const *names) {
  /* Names compared as Python's codecs normalise them: case, and "-" or "_" or " " alike. */
  for (; *names; names++) {
    const char *a = name, *b = *names;
    while (*a && *b) {
      char x = (char)tolower((unsigned char)*a), y = *b;
      if (x == ' ' || x == '-') x = '_';
      if (x != y) break;
      a++, b++;
    }
    if (!*a && !*b) return true;
  }
  return false;
}

static char *latin1(const uint8_t *data, size_t n) {
  struct buf b = { 0 };
  buf_addn(&b, "", 0);
  for (size_t i = 0; i < n; i++) buf_put(&b, data[i] ? data[i] : 0xfffd);
  return buf_take(&b);
}

/* Through the C library's iconv: NULL if it does not know the name. */
static char *converted(const uint8_t *data, size_t n, const char *name) {
  iconv_t cd = iconv_open("UTF-8", name);
  if (cd == (iconv_t)-1) return NULL;
  struct buf b = { 0 };
  buf_addn(&b, "", 0);
  char *in = (char *)data, out[4096];
  size_t left = n;
  while (left) {
    char *o = out;
    size_t room = sizeof out;
    size_t r = iconv(cd, &in, &left, &o, &room);
    buf_addn(&b, out, (size_t)(o - out));
    if (r == (size_t)-1 && errno == E2BIG) continue;
    if (r == (size_t)-1) {
      /* (What cannot be decoded is U+FFFD, a byte at a time; what is cut off at the end, one.) */
      buf_put(&b, 0xfffd);
      if (errno == EINVAL) break;
      in++, left--;
      iconv(cd, NULL, NULL, NULL, NULL);
    }
  }
  iconv_close(cd);
  /* (No zero bytes: they cannot travel as text.) */
  struct buf clean = { 0 };
  buf_addn(&clean, "", 0);
  for (size_t i = 0; i < b.len; i++) { if (b.data[i]) buf_addn(&clean, b.data + i, 1); else buf_put(&clean, 0xfffd); }
  free(b.data);
  return buf_take(&clean);
}

char *decode(const uint8_t *data, size_t n, const char *kind) {
  static const char *const UTF8[] = { "utf_8", "utf8", "u8", "utf", "cp65001", NULL };
  static const char *const LATIN1[] = { "latin_1", "latin1", "iso_8859_1", "iso8859_1", "8859", "cp819", "latin", "l1", "iso_ir_100", "csisolatin1", NULL };
  char *name = charset_in(kind, strlen(kind), true, false);
  if (!name) name = meta_charset(data, n);
  char *text = NULL;
  if (!name || named(name, UTF8)) text = utf8_of(data, n);
  else if (named(name, LATIN1)) text = latin1(data, n);
  else if (!(text = converted(data, n, name))) text = utf8_of(data, n);
  free(name);
  return text;
}

char *data_url(const char *kind, const uint8_t *data, size_t n) {
  char *type = keepn(kind, strcspn(kind, ";")), *t = strip(type);
  free(type);
  for (char *c = t; *c; c++) *c = (char)tolower((unsigned char)*c);
  bool picture = false;
  for (size_t i = 0; i < COUNT(PICTURE_TYPES); i++) if (!strcmp(t, PICTURE_TYPES[i])) picture = true;
  if (!picture) { free(t); return keep(""); }
  struct buf b = { 0 };
  buf_addf(&b, "data:%s;base64,", t);
  buf_base64(&b, data, n);
  free(t);
  return buf_take(&b);
}

/* ---- Cutting a page down ---- */

static const char *const KEEP[] = {
  "a", "abbr", "address", "article", "aside", "b", "bdi", "blockquote", "br", "caption", "cite", "code", "dd", "del", "details", "dfn",
  "div", "dl", "dt", "em", "figcaption", "figure", "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "i", "img", "ins",
  "kbd", "li", "main", "mark", "nav", "ol", "p", "pre", "q", "s", "samp", "section", "small", "span", "strong", "sub", "summary",
  "sup", "table", "tbody", "td", "tfoot", "th", "thead", "time", "tr", "u", "ul", "var", "wbr",
};
static const char *const DROP[] = {
  "audio", "button", "canvas", "head", "iframe", "map", "math", "noembed", "noframes", "object", "script", "select", "style", "svg",
  "template", "textarea", "title", "video",
};
static const char *const VOID[] = { "br", "hr", "img", "wbr" };
static const char *const BLOCK[] = {
  "address", "article", "aside", "blockquote", "br", "caption", "dd", "details", "div", "dl", "dt", "figure", "footer", "h1", "h2",
  "h3", "h4", "h5", "h6", "header", "hr", "li", "main", "nav", "ol", "p", "pre", "section", "summary", "table", "tr", "ul",
};
static const char *const ATTRS[] = { "id", "name", "title", "lang", "dir", "colspan", "rowspan", "start", "alt", "width", "height" };

static int compare(const void *a, const void *b) { return strcmp(*(const char *const *)a, *(const char *const *)b); }
#define IS(set, tag) (bsearch(&(tag), set, COUNT(set), sizeof *set, compare) != NULL)

struct slim {
  char *base;
  bool based, in_title;
  struct buf out, text, title;
  struct strings images;
  int skip, pictures;
  size_t size;
  const char *why;           /* set when a link cannot be made whole: the page fails */
};

/* An attribute as a dictionary of them has it: the last one given with a value. */
static const char *attribute(const struct attr *attrs, size_t n, const char *name) {
  const char *value = NULL;
  for (size_t i = 0; i < n; i++) if (attrs[i].has_value && !strcmp(attrs[i].name, name)) value = attrs[i].value;
  return value;
}

static void slim_end(void *self, const char *tag);

static void slim_start(void *self, const char *tag, const struct attr *attrs, size_t n, bool closed) {
  struct slim *s = self;
  if (s->why) return;
  const char *href = attribute(attrs, n, "href");
  if (!strcmp(tag, "base") && href && !s->based) {
    char *whole = join(s->base, href, &s->why);
    if (!whole) return;
    free(s->base);
    s->base = whole;
    s->based = true;
  }
  /* (The page's own title: the first one, not an SVG picture's.) */
  s->pictures += !strcmp(tag, "svg");
  if (!strcmp(tag, "title") && !s->title.len && !s->pictures) s->in_title = true;
  bool dropped = IS(DROP, tag);
  if (s->skip || dropped) {
    s->skip += dropped;
  } else {
    if (IS(BLOCK, tag)) buf_add(&s->text, "\n");
    if (IS(KEEP, tag) && s->size <= DOCUMENT) {
      struct buf t = { 0 };
      buf_addf(&t, "<%s", tag);
      for (size_t i = 0; i < COUNT(ATTRS); i++) {
        const char *v = attribute(attrs, n, ATTRS[i]);
        if (!v) continue;
        buf_addf(&t, " %s=\"", ATTRS[i]);
        buf_escape(&t, v, strlen(v), true);
        buf_add(&t, "\"");
      }
      bool shown = true;
      if (!strcmp(tag, "a") && href) {
        char *whole = join(s->base, href, &s->why);
        if (!whole) { free(t.data); return; }
        buf_add(&t, " href=\"");
        buf_escape(&t, whole, strlen(whole), true);
        buf_add(&t, "\"");
        free(whole);
      }
      if (!strcmp(tag, "img")) {
        const char *src = attribute(attrs, n, "src"), *srcset = attribute(attrs, n, "srcset");
        char *first = NULL;
        if (!src || !*src) src = attribute(attrs, n, "data-src");
        if ((!src || !*src) && srcset && *srcset) src = first = keepn(srcset, strcspn(srcset, " "));
        if (!src || !*src) shown = false;
        else {
          char *whole = join(s->base, src, &s->why);
          if (!whole) { free(first); free(t.data); return; }
          buf_addf(&t, " src=\"ossys-picture:%zu\"", s->images.len);
          strings_add(&s->images, whole);
        }
        free(first);
      }
      if (shown) {
        buf_add(&t, ">");
        buf_addn(&s->out, t.data, t.len);
        s->size += chars_of(t.data, t.len);
      }
      free(t.data);
    }
  }
  if (closed) {
    s->pictures -= !strcmp(tag, "svg");
    if (!IS(VOID, tag) && !(s->skip || dropped)) slim_end(self, tag);
  }
}

static void slim_end(void *self, const char *tag) {
  struct slim *s = self;
  if (s->why) return;
  if (!strcmp(tag, "svg") && s->pictures > 0) s->pictures--;
  if (!strcmp(tag, "title")) s->in_title = false;
  if (s->skip) {
    s->skip -= IS(DROP, tag);
    return;
  }
  if (IS(BLOCK, tag)) buf_add(&s->text, "\n");
  if (IS(KEEP, tag) && !IS(VOID, tag) && s->size <= DOCUMENT) buf_addf(&s->out, "</%s>", tag);
}

static void slim_text(void *self, const char *text, size_t n) {
  struct slim *s = self;
  if (s->why) return;
  if (s->in_title) { buf_addn(&s->title, text, n); return; }
  if (s->skip) return;
  buf_addn(&s->text, text, n);
  if (s->size <= DOCUMENT) {
    size_t before = s->out.len;
    buf_escape(&s->out, text, n, false);
    s->size += chars_of(s->out.data + before, s->out.len - before);
  }
}

/* The plain text: each line's runs of spaces one space and its ends trimmed, no more than one blank line together. */
static char *plain(const char *all) {
  struct buf lines = { 0 };
  buf_addn(&lines, "", 0);
  const char *line = all;
  for (;;) {
    const char *nl = strchr(line, '\n');
    size_t n = nl ? (size_t)(nl - line) : strlen(line);
    struct buf squeezed = { 0 };
    buf_addn(&squeezed, "", 0);
    for (size_t i = 0; i < n; i++) {
      bool gap = line[i] == ' ' || line[i] == '\t' || line[i] == '\r' || line[i] == '\f' || line[i] == '\v';
      if (!gap) { buf_addn(&squeezed, line + i, 1); continue; }
      buf_add(&squeezed, " ");
      while (i + 1 < n && (line[i + 1] == ' ' || line[i + 1] == '\t' || line[i + 1] == '\r' || line[i + 1] == '\f' || line[i + 1] == '\v')) i++;
    }
    char *trimmed = strip(squeezed.data);
    if (line != all) buf_add(&lines, "\n");
    buf_add(&lines, trimmed);
    free(trimmed);
    free(squeezed.data);
    if (!nl) break;
    line = nl + 1;
  }
  /* Three line ends or more together are two. */
  struct buf out = { 0 };
  buf_addn(&out, "", 0);
  for (size_t i = 0; i < lines.len; i++) {
    if (lines.data[i] == '\n') {
      size_t j = i;
      while (j < lines.len && lines.data[j] == '\n') j++;
      buf_addn(&out, "\n\n", j - i >= 3 ? 2 : j - i);
      i = j - 1;
    } else buf_addn(&out, lines.data + i, 1);
  }
  free(lines.data);
  char *trimmed = strip(out.data);
  free(out.data);
  char *result = keepf("%s\n", trimmed);
  free(trimmed);
  return result;
}

static bool looks_like_html(const uint8_t *data, size_t n) {
  size_t i = 0;
  while (i < n && (data[i] == ' ' || data[i] == '\t' || data[i] == '\n' || data[i] == '\r' || data[i] == '\v' || data[i] == '\f')) i++;
  return i < n && data[i] == '<';
}

struct page *page_make(struct fetched *f, const char **why) {
  struct page *p = grab(sizeof *p);
  p->url = f->url; p->data = f->data; p->len = f->len; p->headers = f->headers; p->headers_len = f->headers_len; p->status = f->status;
  p->kind = keep(f->kind);
  for (char *c = p->kind; *c; c++) *c = (char)tolower((unsigned char)*c);
  p->base = keep(p->url);
  if (strstr(p->kind, "html") || (!*p->kind && looks_like_html(p->data, p->len))) {
    struct slim s = { .base = keep(p->url) };
    buf_addn(&s.out, "", 0);
    buf_addn(&s.text, "", 0);
    buf_addn(&s.title, "", 0);
    char *text = decode(p->data, p->len, f->kind);
    struct html_reader r = { &s, slim_start, slim_end, slim_text };
    html_read(text, strlen(text), &r);
    free(text);
    if (s.why) {
      *why = s.why;
      free(s.base); free(s.out.data); free(s.text.data); free(s.title.data); strings_free(&s.images);
      free(p->kind); free(p->base); free(p);
      return NULL;
    }
    free(p->base);
    p->base = s.base;
    p->title = squeeze(s.title.data);
    free(s.title.data);
    p->text = plain(s.text.data);
    free(s.text.data);
    p->images = s.images;
    p->picture_room = p->images.len;
    p->picture_data = grab((p->picture_room ? p->picture_room : 1) * sizeof *p->picture_data);
    /* (Pictures already in the page, as data: URLs, need no fetching.) */
    for (size_t i = 0; i < p->images.len; i++) if (starts(p->images.items[i], "data:image/")) p->picture_data[i] = keep(p->images.items[i]);
    struct buf body = { 0 };
    /* A reader shows the title as a heading if the page has none (Wikipedia's API leaves it out). */
    if (*p->title && !strstr(s.out.data, "<h1")) {
      buf_add(&body, "<h1>");
      buf_escape(&body, p->title, strlen(p->title), true);
      buf_add(&body, "</h1>");
    }
    buf_addn(&body, s.out.data, s.out.len);
    free(s.out.data);
    if (s.size > DOCUMENT) buf_add(&body, "<hr><p><em>The rest of this page is too long to show here.</em></p>");
    p->body = buf_take(&body);
  } else if (starts(p->kind, "image/")) {
    char *name = name_of(p->url), *alt = escape(name, true);
    p->body = keepf("<p><img src=\"ossys-picture:0\" alt=\"%s\"></p>", alt);
    free(alt);
    free(name);
    strings_add(&p->images, keep(p->url));
    p->picture_room = 1;
    p->picture_data = grab(sizeof *p->picture_data);
    p->picture_data[0] = data_url(f->kind, p->data, p->len);
    p->text = keep("");
  } else if (starts(p->kind, "text/") || strstr(p->kind, "json") || strstr(p->kind, "xml")) {
    p->text = decode(p->data, p->len, f->kind);
    if (strstr(p->kind, "json")) {
      char *pretty = json_pretty(p->text);
      if (pretty) { free(p->text); p->text = pretty; }
    }
    struct buf body = { 0 };
    buf_add(&body, "<pre>");
    size_t n = strlen(p->text);
    buf_escape(&body, p->text, bytes_of_chars(p->text, n, DOCUMENT), false);
    buf_add(&body, "</pre>");
    p->body = buf_take(&body);
  } else {
    char *name = name_of(p->url), *ename = escape(name, true), *ekind = escape(*f->kind ? f->kind : "unknown", true);
    p->text = keep("");
    p->body = keepf("<h1>%s</h1><p>This is a file of type %s (%zu bytes), which Browse cannot show. Page &#9656; Save as HTML saves it as it is.</p>",
                    ename, ekind, p->len);
    free(name); free(ename); free(ekind);
  }
  if (!p->title || !*p->title) { free(p->title); p->title = name_of(p->url); }
  if (p->status >= 400) {
    char *t = keepf("%d %s", p->status, p->title);
    free(p->title);
    p->title = t;
  }
  if (!p->picture_data) p->picture_data = grab(sizeof *p->picture_data);
  free(f->kind);
  *f = (struct fetched){ 0 };
  return p;
}

void page_free(struct page *p) {
  if (!p) return;
  free(p->url); free(p->kind); free(p->data);
  for (size_t i = 0; i < p->headers_len; i++) { free(p->headers[i].name); free(p->headers[i].value); }
  free(p->headers);
  free(p->base); free(p->title); free(p->body); free(p->text);
  for (size_t i = 0; i < p->picture_room; i++) free(p->picture_data[i]);
  free(p->picture_data);
  strings_free(&p->images);
  free(p);
}

void page_set_picture(struct page *p, size_t n, char *url) {
  if (n >= p->picture_room) { free(url); return; }
  free(p->picture_data[n]);
  p->picture_data[n] = url;
}

size_t page_pictures_known(const struct page *p) {
  size_t n = 0;
  for (size_t i = 0; i < p->picture_room; i++) n += p->picture_data[i] != NULL;
  return n;
}

char *page_html(const struct page *p) {
  static const char MARK[] = "ossys-picture:";
  struct buf b = { 0 };
  buf_addn(&b, "", 0);
  const char *from = p->body, *at;
  while ((at = strstr(from, MARK))) {
    const char *digits = at + sizeof MARK - 1, *end = digits;
    while (isdigit((unsigned char)*end)) end++;
    if (end == digits) { buf_addn(&b, from, (size_t)(digits - from)); from = digits; continue; }
    buf_addn(&b, from, (size_t)(at - from));
    size_t n = strtoul(digits, NULL, 10);
    if (end - digits < 10 && n < p->picture_room && p->picture_data[n]) buf_add(&b, p->picture_data[n]);
    from = end;
  }
  buf_add(&b, from);
  return buf_take(&b);
}
