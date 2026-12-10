/* Text: growing buffers, and UTF-8 as the window counts it. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "edit.h"

void *grab(size_t size) {
  void *p = calloc(1, size ? size : 1);
  if (!p) { fprintf(stderr, "Edit: out of memory\n"); exit(1); }
  return p;
}

void buf_addn(struct buf *b, const char *s, size_t n) {
  if (b->len + n + 1 > b->room) {
    b->room = (b->len + n + 1) * 2;
    b->data = realloc(b->data, b->room);
    if (!b->data) { fprintf(stderr, "Edit: out of memory\n"); exit(1); }
  }
  memcpy(b->data + b->len, s, n);
  b->len += n;
  b->data[b->len] = 0;
}

void buf_add(struct buf *b, const char *s) { buf_addn(b, s, strlen(s)); }

void buf_addf(struct buf *b, const char *format, ...) {
  va_list args;
  va_start(args, format);
  int n = vsnprintf(NULL, 0, format, args);
  va_end(args);
  char *s = grab((size_t)n + 1);
  va_start(args, format);
  vsnprintf(s, (size_t)n + 1, format, args);
  va_end(args);
  buf_addn(b, s, (size_t)n);
  free(s);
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

char *keep(const char *s) {
  struct buf b = { 0 };
  buf_add(&b, s ? s : "");
  return b.data;
}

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

/* (The text a window gives is valid UTF-8: the wire refuses anything else.) */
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

uint32_t units(uint32_t c) { return c >= 0x10000 ? 2 : 1; }

uint32_t units_of(const char *s) {
  uint32_t n = 0, c;
  while ((c = next_char(&s))) n += units(c);
  return n;
}

size_t byte_at(const char *s, uint32_t at) {
  const char *p = s;
  uint32_t n = 0;
  while (n < at && *p) n += units(next_char(&p));
  return (size_t)(p - s);
}

/* How long the UTF-8 sequence at s is, if it is a whole and proper one (0 if not): what a decoder
   that replaces each "maximal subpart" of a bad sequence (as Python's and the browser's do) needs. */
static size_t proper(const uint8_t *s, size_t left, size_t *bad) {
  uint8_t c = s[0];
  size_t n;
  uint8_t lo = 0x80, hi = 0xbf;
  *bad = 1;
  if (c < 0x80) return 1;
  if (c >= 0xc2 && c <= 0xdf) n = 2;
  else if (c >= 0xe0 && c <= 0xef) { n = 3; if (c == 0xe0) lo = 0xa0; if (c == 0xed) hi = 0x9f; }
  else if (c >= 0xf0 && c <= 0xf4) { n = 4; if (c == 0xf0) lo = 0x90; if (c == 0xf4) hi = 0x8f; }
  else return 0;
  for (size_t i = 1; i < n; i++) {
    if (i >= left || s[i] < (i == 1 ? lo : 0x80) || s[i] > (i == 1 ? hi : 0xbf)) { *bad = i; return 0; }
  }
  return n;
}

char *text_of(const uint8_t *bytes, size_t n) {
  struct buf b = { 0 };
  buf_add(&b, "");
  for (size_t i = 0; i < n;) {
    size_t bad, len = proper(bytes + i, n - i, &bad);
    if (!len) { buf_put(&b, 0xfffd); i += bad; continue; }
    if (bytes[i] == '\r') { buf_add(&b, "\n"); i += i + 1 < n && bytes[i + 1] == '\n' ? 2 : 1; continue; }
    if (bytes[i] == 0) buf_put(&b, 0xfffd);
    else buf_addn(&b, (const char *)bytes + i, len);
    i += len;
  }
  return b.data;
}
