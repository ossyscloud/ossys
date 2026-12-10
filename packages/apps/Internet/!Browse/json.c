/* JSON as Python's json module reads and writes it (Browse was first written with it): data shown
   pretty-printed, as json.dumps(json.loads(text), indent=2, ensure_ascii=False) has it, and the
   hotlist, kept in a stored option as json.dumps writes a list of pairs. */
#include <ctype.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "browse.h"

enum kind { J_NULL, J_TRUE, J_FALSE, J_INT, J_FLOAT, J_STRING, J_ARRAY, J_OBJECT };
struct value {
  enum kind kind;
  char *text;              /* an integer's digits, a string (UTF-8) */
  double number;
  struct value *items;     /* an array's items, an object's values */
  char **keys;             /* an object's keys */
  size_t len;
};

static void value_free(struct value *v) {
  free(v->text);
  for (size_t i = 0; i < v->len; i++) { value_free(&v->items[i]); if (v->keys) free(v->keys[i]); }
  free(v->items);
  free(v->keys);
}

struct scan { const char *s; size_t at; int depth; };

static void space(struct scan *c) { while (c->s[c->at] == ' ' || c->s[c->at] == '\t' || c->s[c->at] == '\n' || c->s[c->at] == '\r') c->at++; }

static int hex4(const char *s) {
  int v = 0;
  for (int i = 0; i < 4; i++) {
    char h = s[i];
    int d = isdigit((unsigned char)h) ? h - '0' : (h >= 'a' && h <= 'f') ? h - 'a' + 10 : (h >= 'A' && h <= 'F') ? h - 'A' + 10 : -1;
    if (d < 0) return -1;
    v = v * 16 + d;
  }
  return v;
}

static bool string_at(struct scan *c, char **out) {
  struct buf b = { 0 };
  buf_addn(&b, "", 0);
  c->at++;
  for (;;) {
    unsigned char ch = (unsigned char)c->s[c->at];
    if (!ch || ch < 0x20) { free(b.data); return false; }
    if (ch == '"') { c->at++; break; }
    if (ch != '\\') {
      size_t start = c->at;
      while ((unsigned char)c->s[c->at] >= 0x20 && c->s[c->at] != '"' && c->s[c->at] != '\\') c->at++;
      buf_addn(&b, c->s + start, c->at - start);
      continue;
    }
    char e = c->s[c->at + 1];
    const char *simple = strchr("\"\\/bfnrt", e);
    if (e && simple) { buf_addn(&b, &"\"\\/\b\f\n\r\t"[simple - "\"\\/bfnrt"], 1); c->at += 2; continue; }
    if (e != 'u') { free(b.data); return false; }
    int u = hex4(c->s + c->at + 2);
    if (u < 0) { free(b.data); return false; }
    c->at += 6;
    if (u >= 0xd800 && u <= 0xdbff && c->s[c->at] == '\\' && c->s[c->at + 1] == 'u') {
      int low = hex4(c->s + c->at + 2);
      if (low >= 0xdc00 && low <= 0xdfff) { u = 0x10000 + ((u - 0xd800) << 10) + (low - 0xdc00); c->at += 6; }
    }
    /* (A surrogate left alone cannot be sent as text.) */
    buf_put(&b, u >= 0xd800 && u <= 0xdfff ? 0xfffd : (uint32_t)u);
  }
  *out = buf_take(&b);
  return true;
}

static bool value_at(struct scan *c, struct value *v);

static bool add_item(struct value *v, struct value *item, char *key) {
  if (key) {
    /* A key given twice: the last value, where the first was (as a dict keeps it). */
    for (size_t i = 0; i < v->len && v->len < 4096; i++) {
      if (strcmp(v->keys[i], key)) continue;
      value_free(&v->items[i]);
      v->items[i] = *item;
      free(key);
      return true;
    }
    v->keys = regrab(v->keys, (v->len + 1) * sizeof *v->keys);
    v->keys[v->len] = key;
  }
  v->items = regrab(v->items, (v->len + 1) * sizeof *v->items);
  v->items[v->len++] = *item;
  return true;
}

static bool value_at(struct scan *c, struct value *v) {
  *v = (struct value){ 0 };
  const char *s = c->s + c->at;
  if (*s == '"') { v->kind = J_STRING; return string_at(c, &v->text); }
  if (*s == '{' || *s == '[') {
    bool object = *s == '{';
    if (++c->depth > 900) return false;
    v->kind = object ? J_OBJECT : J_ARRAY;
    c->at++;
    space(c);
    if (c->s[c->at] == (object ? '}' : ']')) { c->at++; c->depth--; return true; }
    for (;;) {
      char *key = NULL;
      struct value item;
      if (object) {
        if (c->s[c->at] != '"' || !string_at(c, &key)) return false;
        space(c);
        if (c->s[c->at] != ':') { free(key); return false; }
        c->at++;
        space(c);
      }
      if (!value_at(c, &item)) { free(key); value_free(&item); return false; }
      add_item(v, &item, key);
      space(c);
      if (c->s[c->at] == ',') { c->at++; space(c); continue; }
      if (c->s[c->at] == (object ? '}' : ']')) { c->at++; c->depth--; return true; }
      return false;
    }
  }
  static const struct { const char *word; enum kind kind; double number; } WORDS[] = {
    { "null", J_NULL, 0 }, { "true", J_TRUE, 0 }, { "false", J_FALSE, 0 },
    { "NaN", J_FLOAT, NAN }, { "Infinity", J_FLOAT, INFINITY }, { "-Infinity", J_FLOAT, -INFINITY },
  };
  for (size_t i = 0; i < COUNT(WORDS); i++) {
    if (!starts(s, WORDS[i].word)) continue;
    v->kind = WORDS[i].kind;
    v->number = WORDS[i].number;
    c->at += strlen(WORDS[i].word);
    return true;
  }
  /* A number: -?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][-+]?[0-9]+)? */
  const char *p = s;
  if (*p == '-') p++;
  if (*p == '0') p++;
  else if (*p >= '1' && *p <= '9') while (isdigit((unsigned char)*p)) p++;
  else return false;
  const char *whole = p;
  if (*p == '.' && isdigit((unsigned char)p[1])) { p++; while (isdigit((unsigned char)*p)) p++; }
  if ((*p == 'e' || *p == 'E') && (isdigit((unsigned char)p[1]) || ((p[1] == '+' || p[1] == '-') && isdigit((unsigned char)p[2])))) {
    p += 2;
    while (isdigit((unsigned char)*p)) p++;
  }
  char *text = keepn(s, (size_t)(p - s));
  c->at += (size_t)(p - s);
  if (p == whole) {
    /* (Python reads an integer of more than 4300 digits as an error.) */
    if (strlen(text) - (text[0] == '-') > 4300) { free(text); return false; }
    v->kind = J_INT;
    if (!strcmp(text, "-0")) { free(text); text = keep("0"); }
    v->text = text;
  } else {
    v->kind = J_FLOAT;
    v->number = strtod(text, NULL);
    free(text);
  }
  return true;
}

static bool parse(const char *text, struct value *v) {
  struct scan c = { text, 0, 0 };
  space(&c);
  if (!value_at(&c, v)) { value_free(v); return false; }
  space(&c);
  if (text[c.at]) { value_free(v); return false; }
  return true;
}

/* A float as Python's repr() writes it: the fewest digits that read back as the same number. */
static void put_float(struct buf *b, double d) {
  if (isnan(d)) { buf_add(b, "NaN"); return; }
  if (isinf(d)) { buf_add(b, d < 0 ? "-Infinity" : "Infinity"); return; }
  if (d == 0) { buf_add(b, signbit(d) ? "-0.0" : "0.0"); return; }
  char e[40], digits[24];
  for (int precision = 0; precision < 17; precision++) {
    snprintf(e, sizeof e, "%.*e", precision, d);
    if (strtod(e, NULL) == d) break;
  }
  /* e is "-d.ddde+XX": its digits, and where the point goes. */
  const char *p = e;
  if (*p == '-') { buf_add(b, "-"); p++; }
  size_t n = 0;
  for (; *p && *p != 'e'; p++) if (isdigit((unsigned char)*p)) digits[n++] = *p;
  while (n > 1 && digits[n - 1] == '0') n--;
  digits[n] = 0;
  int point = atoi(p + 1) + 1;
  if (point <= -4 || point > 16) {
    buf_addn(b, digits, 1);
    if (n > 1) { buf_add(b, "."); buf_add(b, digits + 1); }
    buf_addf(b, "e%c%02d", point - 1 < 0 ? '-' : '+', abs(point - 1));
  } else if (point <= 0) {
    buf_add(b, "0.");
    for (int i = 0; i < -point; i++) buf_add(b, "0");
    buf_add(b, digits);
  } else if ((size_t)point >= n) {
    buf_add(b, digits);
    for (size_t i = n; i < (size_t)point; i++) buf_add(b, "0");
    buf_add(b, ".0");
  } else {
    buf_addn(b, digits, (size_t)point);
    buf_add(b, ".");
    buf_add(b, digits + point);
  }
}

static void put_string(struct buf *b, const char *s, bool ascii) {
  buf_add(b, "\"");
  for (const char *at = s; *at;) {
    const char *before = at;
    uint32_t c = next_char(&at);
    const char *named = c == '"' ? "\\\"" : c == '\\' ? "\\\\" : c == '\n' ? "\\n" : c == '\r' ? "\\r" : c == '\t' ? "\\t" : c == '\b' ? "\\b" : c == '\f' ? "\\f" : NULL;
    if (named) buf_add(b, named);
    else if (c < 0x20 || (ascii && c > 0x7e)) {
      if (c >= 0x10000) buf_addf(b, "\\u%04x\\u%04x", 0xd800 + ((c - 0x10000) >> 10), 0xdc00 + ((c - 0x10000) & 0x3ff));
      else buf_addf(b, "\\u%04x", c);
    } else buf_addn(b, before, (size_t)(at - before));
  }
  buf_add(b, "\"");
}

static void put_value(struct buf *b, const struct value *v, int indent) {
  switch (v->kind) {
    case J_NULL: buf_add(b, "null"); return;
    case J_TRUE: buf_add(b, "true"); return;
    case J_FALSE: buf_add(b, "false"); return;
    case J_INT: buf_add(b, v->text); return;
    case J_FLOAT: put_float(b, v->number); return;
    case J_STRING: put_string(b, v->text, false); return;
    case J_ARRAY: case J_OBJECT: {
      bool object = v->kind == J_OBJECT;
      if (!v->len) { buf_add(b, object ? "{}" : "[]"); return; }
      buf_add(b, object ? "{" : "[");
      for (size_t i = 0; i < v->len; i++) {
        buf_addf(b, "%s\n%*s", i ? "," : "", (indent + 1) * 2, "");
        if (object) { put_string(b, v->keys[i], false); buf_add(b, ": "); }
        put_value(b, &v->items[i], indent + 1);
      }
      buf_addf(b, "\n%*s%s", indent * 2, "", object ? "}" : "]");
      return;
    }
  }
}

char *json_pretty(const char *text) {
  struct value v;
  if (!parse(text, &v)) return NULL;
  struct buf b = { 0 };
  put_value(&b, &v, 0);
  value_free(&v);
  return buf_take(&b);
}

struct hotlist hotlist_parse(const char *text) {
  struct hotlist h = { 0 };
  struct value v;
  if (!parse(text, &v)) return h;
  if (v.kind == J_ARRAY) {
    for (size_t i = 0; i < v.len; i++) {
      const struct value *e = &v.items[i];
      if (e->kind != J_ARRAY || e->len != 2 || e->items[0].kind != J_STRING || e->items[1].kind != J_STRING) continue;
      h.items = regrab(h.items, (h.len + 1) * sizeof *h.items);
      h.items[h.len++] = (struct hot){ keep(e->items[0].text), keep(e->items[1].text) };
    }
  }
  value_free(&v);
  return h;
}

char *hotlist_text(const struct hotlist *h) {
  struct buf b = { 0 };
  buf_add(&b, "[");
  for (size_t i = 0; i < h->len; i++) {
    if (i) buf_add(&b, ", ");
    buf_add(&b, "[");
    put_string(&b, h->items[i].title, true);
    buf_add(&b, ", ");
    put_string(&b, h->items[i].url, true);
    buf_add(&b, "]");
  }
  buf_add(&b, "]");
  return buf_take(&b);
}

void hotlist_free(struct hotlist *h) {
  for (size_t i = 0; i < h->len; i++) { free(h->items[i].title); free(h->items[i].url); }
  free(h->items);
  *h = (struct hotlist){ 0 };
}
