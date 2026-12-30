/* The Filer's text, paths, options and JSON (see filer.h). */
#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include "filer.h"

/* ---- Memory and text ------------------------------------------------------------------------------ */

void *grab(size_t size) { return regrab(NULL, size); }
void *regrab(void *p, size_t size) {
  p = realloc(p, size ? size : 1);
  if (!p) { fputs("Filer: out of memory\n", stderr); abort(); }
  return p;
}
char *keep(const char *s) {
  size_t n = strlen(s ? s : "") + 1;
  return memcpy(grab(n), s ? s : "", n);
}

static char *format_into(void *(*get)(size_t), const char *format, va_list args) {
  va_list again;
  va_copy(again, args);
  int n = vsnprintf(NULL, 0, format, again);
  va_end(again);
  char *out = get((size_t)(n < 0 ? 0 : n) + 1);
  vsnprintf(out, (size_t)(n < 0 ? 0 : n) + 1, format, args);
  return out;
}
char *text(const char *format, ...) {
  va_list args;
  va_start(args, format);
  char *out = format_into(ossys_alloc, format, args);
  va_end(args);
  return out;
}
char *keepf(const char *format, ...) {
  va_list args;
  va_start(args, format);
  char *out = format_into(grab, format, args);
  va_end(args);
  return out;
}
void say(const char *format, ...) {
  va_list args;
  va_start(args, format);
  fputs("Filer: ", stderr);
  vfprintf(stderr, format, args);
  fputc('\n', stderr);
  va_end(args);
}

/* Where the Filer keeps files of its own for a moment (a script's environment, sprites, thumbnails): in /run, which no
   confined program reaches, never in /tmp, where one could read, replace or plant them (ADR 0178). Small things only: it
   holds 16 MiB for everyone. */
const char *scratch(void) {
  mkdir("/run/filer", 0700);
  return "/run/filer";
}

/* ---- Paths ---------------------------------------------------------------------------------------- */

/* "/a/b" + "c" -> "/a/b/c"; the root is "/". */
char *join(const char *dir, const char *name) { return text("%s/%s", strcmp(dir, "/") ? dir : "", name); }
const char *leaf(const char *path) {
  const char *slash = strrchr(path, '/');
  return slash ? slash + 1 : path;
}
char *parent(const char *path) {
  const char *slash = strrchr(path, '/');
  return slash && slash > path ? text("%.*s", (int)(slash - path), path) : text("/");
}
const char *rel(const char *path) {
  while (*path == '/') path++;
  return *path ? path : ".";
}
void ext_of(const char *name, char out[16]) {
  const char *dot = strrchr(name, '.');
  size_t n = dot ? strlen(dot + 1) : 0;
  out[0] = 0;
  if (n == 0 || n > 15) return;
  for (size_t i = 0; i < n; i++) if (!isalnum((unsigned char)dot[1 + i])) return;
  for (size_t i = 0; i <= n; i++) out[i] = (char)tolower((unsigned char)dot[1 + i]);
}
const char *size_text(uint64_t bytes) {
  if (bytes >= 10ull * 1024 * 1024 * 1024) return text("%.1fG", (double)bytes / (1024.0 * 1024.0 * 1024.0));
  if (bytes >= 10u * 1024 * 1024) return text("%.1fM", (double)bytes / (1024.0 * 1024.0));
  return text("%lluK", (unsigned long long)((bytes + 1023) / 1024));
}
double now_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return (double)t.tv_sec * 1000.0 + (double)t.tv_nsec / 1e6;
}

/* ---- Options -------------------------------------------------------------------------------------- */

const char *option(const char *name) {
  const char *value = "";
  if (ossys_desktop_wimp_get_option(ossys_wimp(), name, &value) != 0 || !value) return "";
  return value;
}
bool option_on(const char *name) { return !strcmp(option(name), "on"); }
void options(const char *const names[], int n, const char *out[]) {
  ossys_handle wimp = ossys_wimp();
  ossys_together_begin();
  for (int i = 0; i < n; i++) ossys_desktop_wimp_get_option(wimp, names[i], NULL);
  bool sent = ossys_together_send() == 0;
  for (int i = 0; i < n; i++) {
    out[i] = "";
    if (!sent || ossys_desktop_wimp_get_option(wimp, names[i], &out[i]) != 0 || !out[i]) out[i] = "";
  }
  ossys_together_end();
}
void set_option(const char *name, const char *value) { ossys_desktop_wimp_set_option(ossys_wimp(), name, value); }

/* ---- Text that grows -------------------------------------------------------------------------------- */

void buf_addn(struct buf *b, const char *s, size_t n) {
  if (b->len + n + 1 > b->room) b->data = regrab(b->data, b->room = (b->len + n + 1) * 2);
  memcpy(b->data + b->len, s, n);
  b->len += n;
  b->data[b->len] = 0;
}
void buf_add(struct buf *b, const char *s) { buf_addn(b, s, strlen(s)); }
void buf_addf(struct buf *b, const char *format, ...) {
  va_list args;
  va_start(args, format);
  char *s = format_into(grab, format, args);
  va_end(args);
  buf_add(b, s);
  free(s);
}

/* ---- JSON ----------------------------------------------------------------------------------------- */

void buf_json(struct buf *b, const char *s) {
  buf_add(b, "\"");
  for (; *s; s++) {
    unsigned char c = (unsigned char)*s;
    if (c == '"' || c == '\\') { buf_addn(b, "\\", 1); buf_addn(b, s, 1); }
    else if (c == '\n') buf_add(b, "\\n");
    else if (c == '\t') buf_add(b, "\\t");
    else if (c < 0x20) buf_addf(b, "\\u%04x", c);
    else buf_addn(b, s, 1);
  }
  buf_add(b, "\"");
}

const char *json_space(const char *at) {
  while (at && (*at == ' ' || *at == '\t' || *at == '\n' || *at == '\r')) at++;
  return at;
}

static void utf8(struct buf *b, unsigned code) {
  char c[4];
  if (code < 0x80) { c[0] = (char)code; buf_addn(b, c, 1); }
  else if (code < 0x800) { c[0] = (char)(0xc0 | code >> 6); c[1] = (char)(0x80 | (code & 63)); buf_addn(b, c, 2); }
  else if (code < 0x10000) { c[0] = (char)(0xe0 | code >> 12); c[1] = (char)(0x80 | ((code >> 6) & 63)); c[2] = (char)(0x80 | (code & 63)); buf_addn(b, c, 3); }
  else { c[0] = (char)(0xf0 | code >> 18); c[1] = (char)(0x80 | ((code >> 12) & 63)); c[2] = (char)(0x80 | ((code >> 6) & 63)); c[3] = (char)(0x80 | (code & 63)); buf_addn(b, c, 4); }
}
static bool hex4(const char *at, unsigned *out) {
  *out = 0;
  for (int i = 0; i < 4; i++) {
    if (!isxdigit((unsigned char)at[i])) return false;
    *out = *out * 16 + (unsigned)(isdigit((unsigned char)at[i]) ? at[i] - '0' : tolower((unsigned char)at[i]) - 'a' + 10);
  }
  return true;
}

const char *json_string(const char *at, char **out) {
  struct buf b = { 0 };
  at = json_space(at);
  if (!at || *at != '"') return NULL;
  buf_add(&b, "");
  for (at++; *at && *at != '"'; at++) {
    if (*at != '\\') { buf_addn(&b, at, 1); continue; }
    at++;
    unsigned code, low;
    switch (*at) {
      case 'n': buf_add(&b, "\n"); break;
      case 't': buf_add(&b, "\t"); break;
      case 'r': buf_add(&b, "\r"); break;
      case 'b': buf_add(&b, "\b"); break;
      case 'f': buf_add(&b, "\f"); break;
      case 'u':
        if (!hex4(at + 1, &code)) { free(b.data); return NULL; }
        at += 4;
        /* (Two halves of one character beyond the first 65,536.) */
        if (code >= 0xd800 && code < 0xdc00 && at[1] == '\\' && at[2] == 'u' && hex4(at + 3, &low) && low >= 0xdc00 && low < 0xe000) {
          code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
          at += 6;
        }
        utf8(&b, code);
        break;
      case 0: free(b.data); return NULL;
      default: buf_addn(&b, at, 1);
    }
  }
  if (*at != '"') { free(b.data); return NULL; }
  if (out) *out = b.data; else free(b.data);
  return at + 1;
}

const char *json_skip(const char *at) {
  at = json_space(at);
  if (!at) return NULL;
  if (*at == '"') return json_string(at, NULL);
  if (*at == '{' || *at == '[') {
    char close = *at == '{' ? '}' : ']';
    at = json_space(at + 1);
    while (at && *at && *at != close) {
      if (close == '}') {
        at = json_space(json_string(at, NULL));
        if (!at || *at != ':') return NULL;
        at++;
      }
      at = json_space(json_skip(at));
      if (at && *at == ',') at = json_space(at + 1);
      else if (at && *at != close) return NULL;
    }
    return at && *at == close ? at + 1 : NULL;
  }
  /* A number or a word. */
  const char *from = at;
  while (*at && !strchr(",]} \t\r\n", *at)) at++;
  return at > from ? at : NULL;
}
