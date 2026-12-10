/* Text that grows, UTF-8, white space as Python has it, escaping and base64. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include "browse.h"

void *grab(size_t size) {
  void *p = calloc(1, size ? size : 1);
  if (!p) { fprintf(stderr, "Browse: out of memory\n"); exit(1); }
  return p;
}

void *regrab(void *p, size_t size) {
  p = realloc(p, size ? size : 1);
  if (!p) { fprintf(stderr, "Browse: out of memory\n"); exit(1); }
  return p;
}

void buf_addn(struct buf *b, const char *s, size_t n) {
  if (b->len + n + 1 > b->room) {
    b->room = (b->len + n + 1) * 2;
    b->data = regrab(b->data, b->room);
  }
  if (n) memcpy(b->data + b->len, s, n);
  b->len += n;
  b->data[b->len] = 0;
}

void buf_add(struct buf *b, const char *s) { buf_addn(b, s, strlen(s)); }

void buf_addf(struct buf *b, const char *format, ...) {
  va_list args;
  va_start(args, format);
  int n = vsnprintf(NULL, 0, format, args);
  va_end(args);
  if (b->len + (size_t)n + 1 > b->room) {
    b->room = (b->len + (size_t)n + 1) * 2;
    b->data = regrab(b->data, b->room);
  }
  va_start(args, format);
  vsnprintf(b->data + b->len, (size_t)n + 1, format, args);
  va_end(args);
  b->len += (size_t)n;
}

void buf_put(struct buf *b, uint32_t c) {
  char out[4];
  size_t n;
  if (c < 0x80) { out[0] = (char)c; n = 1; }
  else if (c < 0x800) { out[0] = (char)(0xc0 | c >> 6); out[1] = (char)(0x80 | (c & 0x3f)); n = 2; }
  else if (c < 0x10000) { out[0] = (char)(0xe0 | c >> 12); out[1] = (char)(0x80 | ((c >> 6) & 0x3f)); out[2] = (char)(0x80 | (c & 0x3f)); n = 3; }
  else { out[0] = (char)(0xf0 | c >> 18); out[1] = (char)(0x80 | ((c >> 12) & 0x3f)); out[2] = (char)(0x80 | ((c >> 6) & 0x3f)); out[3] = (char)(0x80 | (c & 0x3f)); n = 4; }
  buf_addn(b, out, n);
}

char *buf_take(struct buf *b) {
  char *s = b->data ? b->data : keep("");
  *b = (struct buf){ 0 };
  return s;
}

char *keepn(const char *s, size_t n) {
  char *p = grab(n + 1);
  memcpy(p, s, n);
  return p;
}

char *keep(const char *s) { return keepn(s ? s : "", s ? strlen(s) : 0); }

char *keepf(const char *format, ...) {
  va_list args;
  va_start(args, format);
  int n = vsnprintf(NULL, 0, format, args);
  va_end(args);
  char *s = grab((size_t)n + 1);
  va_start(args, format);
  vsnprintf(s, (size_t)n + 1, format, args);
  va_end(args);
  return s;
}

uint32_t next_char(const char **at) {
  const unsigned char *s = (const unsigned char *)*at;
  uint32_t c = s[0];
  size_t n = c < 0x80 ? 1 : c < 0xe0 ? 2 : c < 0xf0 ? 3 : 4;
  if (!c) return 0;
  if (n == 2) c &= 0x1f; else if (n == 3) c &= 0x0f; else if (n == 4) c &= 0x07;
  for (size_t i = 1; i < n; i++) {
    if ((s[i] & 0xc0) != 0x80) { n = i; c = 0xfffd; break; }
    c = c << 6 | (s[i] & 0x3f);
  }
  *at += n;
  return c;
}

size_t chars_of(const char *s, size_t n) {
  size_t count = 0;
  for (size_t i = 0; i < n; i++) count += ((unsigned char)s[i] & 0xc0) != 0x80;
  return count;
}

size_t bytes_of_chars(const char *s, size_t n, size_t most) {
  size_t count = 0;
  for (size_t i = 0; i < n; i++) {
    if (((unsigned char)s[i] & 0xc0) != 0x80 && count++ == most) return i;
  }
  return n;
}

bool is_space(uint32_t c) {
  return (c >= 0x09 && c <= 0x0d) || (c >= 0x1c && c <= 0x20) || c == 0x85 || c == 0xa0 || c == 0x1680 ||
         (c >= 0x2000 && c <= 0x200a) || c == 0x2028 || c == 0x2029 || c == 0x202f || c == 0x205f || c == 0x3000;
}

char *strip(const char *s) {
  const char *start = NULL, *last = s;
  for (const char *at = s; *at;) {
    const char *before = at;
    if (is_space(next_char(&at))) continue;
    if (!start) start = before;
    last = at;
  }
  return start ? keepn(start, (size_t)(last - start)) : keep("");
}

char *squeeze(const char *s) {
  struct buf b = { 0 };
  bool gap = false;
  for (const char *at = s; *at;) {
    const char *before = at;
    uint32_t c = next_char(&at);
    if (is_space(c)) { gap = b.len > 0; continue; }
    if (gap) buf_add(&b, " ");
    gap = false;
    buf_addn(&b, before, (size_t)(at - before));
  }
  return buf_take(&b);
}

char *utf8_of(const uint8_t *s, size_t n) {
  struct buf b = { 0 };
  buf_addn(&b, "", 0);
  size_t i = 0;
  while (i < n) {
    uint8_t c = s[i];
    if (c && c < 0x80) {
      size_t j = i;
      while (j < n && s[j] && s[j] < 0x80) j++;
      buf_addn(&b, (const char *)s + i, j - i);
      i = j;
      continue;
    }
    if (!c) { buf_put(&b, 0xfffd); i++; continue; }
    /* A sequence as Python's decoder takes it: the longest start of a valid one is one U+FFFD. */
    size_t need = c >= 0xc2 && c <= 0xdf ? 1 : c >= 0xe0 && c <= 0xef ? 2 : c >= 0xf0 && c <= 0xf4 ? 3 : 0;
    if (!need) { buf_put(&b, 0xfffd); i++; continue; }
    uint8_t lo = 0x80, hi = 0xbf;
    if (c == 0xe0) lo = 0xa0; else if (c == 0xed) hi = 0x9f; else if (c == 0xf0) lo = 0x90; else if (c == 0xf4) hi = 0x8f;
    size_t k = 1;
    for (; k <= need && i + k < n; k++) {
      uint8_t d = s[i + k];
      if (k == 1 ? (d < lo || d > hi) : (d & 0xc0) != 0x80) break;
    }
    if (k > need) { buf_addn(&b, (const char *)s + i, need + 1); i += need + 1; }
    else { buf_put(&b, 0xfffd); i += k; }
  }
  return buf_take(&b);
}

void buf_escape(struct buf *b, const char *s, size_t n, bool quote) {
  size_t from = 0;
  for (size_t i = 0; i < n; i++) {
    const char *with = s[i] == '&' ? "&amp;" : s[i] == '<' ? "&lt;" : s[i] == '>' ? "&gt;" :
                       quote && s[i] == '"' ? "&quot;" : quote && s[i] == '\'' ? "&#x27;" : NULL;
    if (!with) continue;
    buf_addn(b, s + from, i - from);
    buf_add(b, with);
    from = i + 1;
  }
  buf_addn(b, s + from, n - from);
}

char *escape(const char *s, bool quote) {
  struct buf b = { 0 };
  buf_escape(&b, s, strlen(s), quote);
  return buf_take(&b);
}

void buf_base64(struct buf *b, const uint8_t *d, size_t n) {
  static const char A[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  size_t start = b->len;
  buf_addn(b, "", 0);
  if (b->len + (n + 2) / 3 * 4 + 1 > b->room) { b->room = b->len + (n + 2) / 3 * 4 + 1; b->data = regrab(b->data, b->room); }
  char *o = b->data + start;
  size_t i = 0;
  for (; i + 2 < n; i += 3) {
    uint32_t v = (uint32_t)d[i] << 16 | (uint32_t)d[i + 1] << 8 | d[i + 2];
    *o++ = A[v >> 18]; *o++ = A[(v >> 12) & 63]; *o++ = A[(v >> 6) & 63]; *o++ = A[v & 63];
  }
  if (i < n) {
    uint32_t v = (uint32_t)d[i] << 16 | (i + 1 < n ? (uint32_t)d[i + 1] << 8 : 0);
    *o++ = A[v >> 18]; *o++ = A[(v >> 12) & 63];
    *o++ = i + 1 < n ? A[(v >> 6) & 63] : '=';
    *o++ = '=';
  }
  *o = 0;
  b->len = (size_t)(o - b->data);
}

bool starts(const char *s, const char *prefix) { return !strncmp(s, prefix, strlen(prefix)); }

bool starts_nocase(const char *s, const char *prefix) { return !strncasecmp(s, prefix, strlen(prefix)); }

bool ends(const char *s, const char *suffix) {
  size_t a = strlen(s), b = strlen(suffix);
  return a >= b && !memcmp(s + a - b, suffix, b);
}

void strings_add(struct strings *l, char *owned) {
  if (l->len == l->room) { l->room = l->room ? l->room * 2 : 8; l->items = regrab(l->items, l->room * sizeof *l->items); }
  l->items[l->len++] = owned;
}

void strings_free(struct strings *l) {
  for (size_t i = 0; i < l->len; i++) free(l->items[i]);
  free(l->items);
  *l = (struct strings){ 0 };
}
