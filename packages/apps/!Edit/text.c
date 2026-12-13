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

/* ---- Encodings of one byte a character ---- */

/* &80 to &9F, where each has more than ISO 8859-1 (0: none, kept as the C1 control of that code): Windows-1252 (what a
   browser reads Latin-1 as), and RISC OS's Latin-1. Everything else is ISO 8859-1's, but for a zero byte, which is
   shown by its picture (U+2400), as text in a window cannot hold it. */
static const uint16_t WINDOWS[32] = {
  0x20AC, 0, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021, 0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0, 0x017D, 0,
  0, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014, 0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0, 0x017E, 0x0178,
};
static const uint16_t ACORN[32] = {
  0x20AC, 0x0174, 0x0175, 0, 0, 0x0176, 0x0177, 0, 0, 0, 0, 0, 0x2026, 0x2122, 0x2030, 0x2022,
  0x2018, 0x2019, 0x2039, 0x203A, 0x201C, 0x201D, 0x201E, 0x2013, 0x2014, 0x2212, 0x0152, 0x0153, 0x2020, 0x2021, 0xFB01, 0xFB02,
};

static uint32_t single_char(uint8_t b, const uint16_t *high) {
  if (!b) return 0x2400;
  return b >= 0x80 && b < 0xA0 && high[b - 0x80] ? high[b - 0x80] : b;
}

/* A character's byte, or -1 if the encoding has none. */
static int single_byte(uint32_t c, const uint16_t *high) {
  if (c == 0x2400) return 0;
  if (c < 0x80 || (c >= 0xA0 && c <= 0xFF)) return (int)c;
  if (c < 0xA0) return high[c - 0x80] ? -1 : (int)c;
  for (int i = 0; i < 32; i++) if (high[i] == c) return 0x80 + i;
  return -1;
}

const char *encoding_name(enum encoding e) { return e == LATIN1 ? "Latin-1" : e == RISCOS_LATIN1 ? "RISC OS Latin-1" : "UTF-8"; }

/* How a file ends its lines: \r if it has no \n, \r\n if every \r and \n in it are that, else \n, any \r then being
   shown by its picture (U+240D), so that the file is had back as it was. */
static struct form ending_of(const uint8_t *bytes, size_t n) {
  struct form form = { UTF8, LF, false };
  const uint8_t *cr = memchr(bytes, '\r', n), *lf = cr ? memchr(bytes, '\n', n) : NULL;
  if (!cr) return form;
  if (!lf) { form.ending = CR; return form; }
  form.ending = CRLF;
  for (size_t i = (size_t)((cr < lf ? cr : lf) - bytes); i < n && form.ending == CRLF; i++) {
    if (bytes[i] == '\r' ? i + 1 >= n || bytes[i + 1] != '\n' : bytes[i] == '\n' && (!i || bytes[i - 1] != '\r')) form.ending = LF;
  }
  form.cr_shown = form.ending == LF;
  return form;
}

/* A \r of the file as text: a line's end, or its picture. */
static void put_cr(struct buf *b, const uint8_t *bytes, size_t n, size_t *i, struct form form) {
  if (form.cr_shown) { buf_put(b, 0x240D); return; }
  buf_add(b, "\n");
  if (*i + 1 < n && bytes[*i + 1] == '\n') ++*i;
}

char *text_of(const uint8_t *bytes, size_t n, const char *path, struct form *form) {
  struct buf b = { 0 };
  buf_add(&b, "");
  *form = ending_of(bytes, n);
  for (size_t i = 0; i < n;) {
    size_t bad, len = proper(bytes + i, n - i, &bad);
    /* (Not UTF-8: read again, a byte a character.) */
    if (!len) { form->encoding = riscos_file(path) ? RISCOS_LATIN1 : LATIN1; break; }
    if (bytes[i] == '\r') { put_cr(&b, bytes, n, &i, *form); i++; continue; }
    if (bytes[i] == 0) buf_put(&b, 0xfffd);
    else buf_addn(&b, (const char *)bytes + i, len);
    i += len;
  }
  if (form->encoding == UTF8) return b.data;
  const uint16_t *high = form->encoding == RISCOS_LATIN1 ? ACORN : WINDOWS;
  b.len = 0;
  for (size_t i = 0; i < n; i++) {
    if (bytes[i] == '\r') put_cr(&b, bytes, n, &i, *form);
    else if (bytes[i] < 0x80 && bytes[i]) buf_addn(&b, (const char *)bytes + i, 1);
    else buf_put(&b, single_char(bytes[i], high));
  }
  return b.data;
}

const uint8_t *bytes_in(const char *text, struct form form, size_t *n, uint8_t **made, char **why) {
  *made = NULL;
  *n = strlen(text);
  if (form.encoding == UTF8 && form.ending == LF && !form.cr_shown) return (const uint8_t *)text;
  const uint16_t *high = form.encoding == RISCOS_LATIN1 ? ACORN : WINDOWS;
  const char *ending = form.ending == CRLF ? "\r\n" : form.ending == CR ? "\r" : "\n";
  struct buf b = { 0 };
  buf_add(&b, "");
  size_t line = 1;
  for (const char *at = text; *at;) {
    const char *from = at;
    uint32_t c = next_char(&at);
    if (c == '\n') { buf_add(&b, ending); line++; continue; }
    if (c == 0x240D && form.cr_shown) { buf_add(&b, "\r"); continue; }
    if (form.encoding == UTF8) { buf_addn(&b, from, (size_t)(at - from)); continue; }
    int byte = single_byte(c, high);
    if (byte < 0) {
      *why = keepf("line %zu has \"%.*s\" (U+%04X), which %s cannot hold", line, (int)(at - from), from, (unsigned)c, encoding_name(form.encoding));
      free(b.data);
      return NULL;
    }
    char one = (char)byte;
    buf_addn(&b, &one, 1);
  }
  *n = b.len;
  return *made = (uint8_t *)b.data;
}
