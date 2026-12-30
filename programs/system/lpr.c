// build: -Ipackages/c/include packages/c/ossys.c
/* lpr, lp and lpstat: printing through the browser OSSys runs in. There is one printer, the browser itself:
   a job is made a PDF and handed to the page, which prints it with the browser's own print (its dialog: a
   real printer, or Save as PDF). One program under three names (the image gives it all three).

   lpr [-P printer] [-# copies] [-J|-T|-C title] [-o option] [-r] [-h] [-l] [file ...]
   lp [-d printer] [-n copies] [-t title] [-o option] [-s] [file ...]
   lpstat [-d] [-p [printer]] [-a] [-v] [-r] [-s] [-t]

   With no file the job is standard input. A PDF goes as it is; PostScript (and EPS) is made a PDF by
   Ghostscript (gs, pdfwrite); anything else that is text is laid out in Courier, 10 points, on A4 (letter
   when PAPERSIZE or /etc/papersize says so, or -o media=letter): tabs every 8, a form feed starts a page,
   long lines wrap; characters beyond Latin-1 print as "?". Each file is a job of its own. The printer's
   name, copies and other options are accepted and left to the browser's dialog.

   The job goes to the page as a file closed in /host/print (HostFS): the page prints at once only when the
   user has just acted on this program or one it came from (as a download goes), otherwise
   it asks first, naming the document. lpr returns once the job is handed over, not when it is printed.
   lpstat names the printer after the browser (the Wimp's system.browser). Exit status 0 when every job was
   handed over, 1 otherwise, 2 for a wrong call. */
#define _GNU_SOURCE
#include <ossys/wimp.h>
#include <errno.h>
#include <fcntl.h>
#include <libgen.h>
#include <spawn.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static const char *me = "lpr";

/* A growing buffer of bytes. */
typedef struct { char *data; size_t len, cap; } buf_t;

static void put(buf_t *b, const void *data, size_t n) {
  if (b->len + n > b->cap) {
    size_t cap = b->cap ? b->cap : 4096;
    while (cap < b->len + n) cap *= 2;
    char *d = realloc(b->data, cap);
    if (!d) { fprintf(stderr, "%s: out of memory\n", me); exit(1); }
    b->data = d; b->cap = cap;
  }
  memcpy(b->data + b->len, data, n);
  b->len += n;
}

static void putf(buf_t *b, const char *fmt, ...) {
  char tmp[512];
  va_list ap;
  va_start(ap, fmt);
  int n = vsnprintf(tmp, sizeof tmp, fmt, ap);
  va_end(ap);
  put(b, tmp, (size_t)n);
}

/* Reads all of a descriptor. */
static int slurp(int fd, buf_t *b) {
  char tmp[65536];
  for (;;) {
    ssize_t n = read(fd, tmp, sizeof tmp);
    if (n < 0) { if (errno == EINTR) continue; return -1; }
    if (n == 0) return 0;
    put(b, tmp, (size_t)n);
  }
}

/* The browser OSSys runs in, as a printer's name: "Chrome", "Firefox", "Edge", "Safari"; NULL without a desktop. */
static char *browser(void) {
  ossys_handle wimp;
  if (ossys_lookup(OSSYS_DESKTOP_WIMP, &wimp) != 0) return NULL;
  const char *value = NULL;
  if (ossys_desktop_wimp_get_option(wimp, "system.browser", &value) != 0 || !value) return NULL;
  char *name = strndup(value, strcspn(value, " "));
  if (!*name || !strcmp(name, "unknown")) { free(name); name = strdup("Browser"); }
  return name;
}

/* ---- Text laid out as a PDF. */

typedef struct { double width, height; } paper_t;

static paper_t paper_of(const char *media) {
  char line[64] = "";
  if (!media) media = getenv("PAPERSIZE");
  if (!media) {
    FILE *f = fopen("/etc/papersize", "r");
    if (f) {
      while (fgets(line, sizeof line, f)) if (line[0] != '#' && line[0] != '\n') break;
      fclose(f);
      line[strcspn(line, " \t\r\n")] = 0;
      media = line;
    }
  }
  if (media && (!strcasecmp(media, "letter") || !strcasecmp(media, "na_letter_8.5x11in") || !strcasecmp(media, "us-letter")))
    return (paper_t){ 612, 792 };
  return (paper_t){ 595.28, 841.89 };
}

/* The next character of UTF-8 text as Latin-1 (WinAnsi agrees with it from 0xA0), "?" for anything else. */
static int next_char(const unsigned char **p, const unsigned char *end) {
  const unsigned char *s = *p;
  unsigned c = *s++;
  if (c < 0x80) { *p = s; return (int)c; }
  int more = c >= 0xf0 ? 3 : c >= 0xe0 ? 2 : c >= 0xc0 ? 1 : 0;
  unsigned cp = c & (0x3f >> more);
  for (int i = 0; i < more; i++) {
    if (s >= end || (*s & 0xc0) != 0x80) { *p = s; return '?'; }
    cp = (cp << 6) | (*s++ & 0x3f);
  }
  *p = s;
  if (more == 0) return '?';
  return cp >= 0xa0 && cp <= 0xff ? (int)cp : '?';
}

static void pdf_string_char(buf_t *b, int c) {
  if (c == '(' || c == ')' || c == '\\') { char e[2] = { '\\', (char)c }; put(b, e, 2); }
  else if (c < 0x20 || c >= 0x7f) putf(b, "\\%03o", c);
  else { char ch = (char)c; put(b, &ch, 1); }
}

static void text_pdf(const buf_t *in, const char *title, paper_t paper, buf_t *out) {
  const double size = 10, lead = 12, margin = 42, advance = 6; /* Courier: every glyph 0.6 em */
  int columns = (int)((paper.width - 2 * margin) / advance);
  int rows = (int)((paper.height - 2 * margin) / lead);
  buf_t pages[1] = { 0 }; /* every page's content stream, one after another, with their lengths below */
  size_t *starts = NULL; int npages = 0, cap = 0;
  buf_t *page = pages;
  const unsigned char *p = (const unsigned char *)in->data, *end = p + in->len;
  int row = rows, col = 0;
  int open_line = 0;
#define NEW_PAGE() do { \
    if (open_line) { put(page, ") Tj\n", 5); open_line = 0; } \
    if (npages) put(page, "ET\n", 3); \
    if (npages == cap) { cap = cap ? cap * 2 : 16; starts = realloc(starts, sizeof *starts * (size_t)(cap + 1)); } \
    starts[npages++] = page->len; \
    putf(page, "BT\n/F1 %g Tf\n%g TL\n%g %g Td\n", size, lead, margin, paper.height - margin - size); \
    row = 0; col = 0; \
  } while (0)
#define NEW_LINE() do { \
    if (open_line) { put(page, ") Tj\n", 5); open_line = 0; } \
    if (++row >= rows) NEW_PAGE(); else put(page, "T*\n", 3); \
    col = 0; \
  } while (0)
  NEW_PAGE();
  while (p < end) {
    if (*p == '\n') { p++; NEW_LINE(); continue; }
    if (*p == '\r') { p++; if (p < end && *p == '\n') continue; col = 0; if (open_line) { put(page, ") Tj\n", 5); open_line = 0; } putf(page, "0 0 Td\n"); continue; }
    if (*p == '\f') { p++; NEW_PAGE(); continue; }
    int c;
    int spaces = 1;
    if (*p == '\t') { p++; c = ' '; spaces = 8 - col % 8; }
    else c = next_char(&p, end);
    if (c < 0x20 && c != ' ') c = '?';
    for (int i = 0; i < spaces; i++) {
      if (col >= columns) NEW_LINE();
      if (!open_line) { put(page, "(", 1); open_line = 1; }
      pdf_string_char(page, c);
      col++;
    }
  }
  if (open_line) put(page, ") Tj\n", 5);
  put(page, "ET\n", 3);
  starts[npages] = page->len;
#undef NEW_PAGE
#undef NEW_LINE

  /* Objects: 1 catalog, 2 pages, 3 font, 4 info, then for each page its page and its contents. */
  int objects = 4 + 2 * npages;
  size_t *offset = calloc((size_t)objects + 1, sizeof *offset);
  put(out, "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n", 15);
  offset[1] = out->len; putf(out, "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
  offset[2] = out->len; putf(out, "2 0 obj\n<< /Type /Pages /Count %d /Kids [", npages);
  for (int i = 0; i < npages; i++) putf(out, " %d 0 R", 5 + 2 * i);
  putf(out, " ] >>\nendobj\n");
  offset[3] = out->len; putf(out, "3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>\nendobj\n");
  offset[4] = out->len; putf(out, "4 0 obj\n<< /Producer (OSSys lpr) /Title (");
  for (const unsigned char *t = (const unsigned char *)title, *te = t + strlen(title); t < te;) pdf_string_char(out, next_char(&t, te));
  putf(out, ") >>\nendobj\n");
  for (int i = 0; i < npages; i++) {
    int n = 5 + 2 * i;
    offset[n] = out->len;
    putf(out, "%d 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 %g %g] /Resources << /Font << /F1 3 0 R >> >> /Contents %d 0 R >>\nendobj\n",
         n, paper.width, paper.height, n + 1);
    offset[n + 1] = out->len;
    size_t len = starts[i + 1] - starts[i];
    putf(out, "%d 0 obj\n<< /Length %zu >>\nstream\n", n + 1, len);
    put(out, page->data + starts[i], len);
    putf(out, "endstream\nendobj\n");
  }
  size_t xref = out->len;
  putf(out, "xref\n0 %d\n0000000000 65535 f \n", objects + 1);
  for (int i = 1; i <= objects; i++) putf(out, "%010zu 00000 n \n", offset[i]);
  putf(out, "trailer\n<< /Size %d /Root 1 0 R /Info 4 0 R >>\nstartxref\n%zu\n%%%%EOF\n", objects + 1, xref);
  free(offset); free(starts); free(page->data);
}

/* ---- PostScript made a PDF by Ghostscript. */

static int ps_pdf(const buf_t *in, buf_t *out) {
  /* (Jobs may be large, so not /run: the part of /tmp that confined programs do not have. Run by one, lpr has it no more than they: /tmp.) */
  const char *at = mkdir("/tmp/.ossys", 0700) == 0 || errno == EEXIST ? "/tmp/.ossys" : "/tmp";
  char src[32], dst[32];
  snprintf(src, sizeof src, "%s/lpr-XXXXXX", at);
  snprintf(dst, sizeof dst, "%s/lpr-XXXXXX", at);
  int fd = mkstemp(src);
  if (fd < 0) { fprintf(stderr, "%s: /tmp: %s\n", me, strerror(errno)); return -1; }
  int ok = write(fd, in->data, in->len) == (ssize_t)in->len;
  close(fd);
  int ofd = mkstemp(dst);
  if (!ok || ofd < 0) { fprintf(stderr, "%s: /tmp: %s\n", me, strerror(errno)); unlink(src); if (ofd >= 0) { close(ofd); unlink(dst); } return -1; }
  close(ofd);
  char output[64];
  snprintf(output, sizeof output, "-sOutputFile=%s", dst);
  char *argv[] = { "gs", "-q", "-dSAFER", "-dBATCH", "-dNOPAUSE", "-sDEVICE=pdfwrite", output, src, NULL };
  pid_t pid;
  int status = -1, r = posix_spawnp(&pid, "gs", NULL, NULL, argv, environ);
  if (r != 0) fprintf(stderr, "%s: PostScript needs Ghostscript (gs): %s\n", me, strerror(r));
  else while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
  int rc = -1;
  if (r == 0 && WIFEXITED(status) && WEXITSTATUS(status) == 0) {
    int dfd = open(dst, O_RDONLY);
    if (dfd >= 0 && slurp(dfd, out) == 0 && out->len > 0) rc = 0;
    if (dfd >= 0) close(dfd);
  }
  if (r == 0 && rc != 0) fprintf(stderr, "%s: Ghostscript could not make a PDF of the PostScript\n", me);
  unlink(src); unlink(dst);
  return rc;
}

/* ---- A job. */

static int is_pdf(const buf_t *b) { return b->len >= 5 && memmem(b->data, b->len < 1024 ? b->len : 1024, "%PDF-", 5) != NULL; }
static int is_ps(const buf_t *b) {
  const unsigned char *d = (const unsigned char *)b->data;
  if (b->len >= 4 && d[0] == 0xc5 && d[1] == 0xd0 && d[2] == 0xd3 && d[3] == 0xc6) return 1; /* DOS EPS */
  size_t at = b->len >= 1 && d[0] == 4 ? 1 : 0; /* (a ^D some drivers put first) */
  return b->len >= at + 2 && d[at] == '%' && d[at + 1] == '!';
}
static int is_text(const buf_t *b) { return memchr(b->data, 0, b->len < 65536 ? b->len : 65536) == NULL; }

/* Hands a PDF to the page: written and closed in /host/print, under the job's name (another if one of that name is still being written). */
static int hand_over(const buf_t *pdf, const char *title) {
  char name[256];
  size_t n = 0;
  for (const char *t = title; *t && n < 200; t++) name[n++] = *t == '/' ? '_' : (unsigned char)*t < ' ' ? ' ' : *t;
  name[n] = 0;
  if (!n || !strcmp(name, ".") || !strcmp(name, "..")) strcpy(name, "document");
  size_t len = strlen(name);
  if (len < 4 || strcasecmp(name + len - 4, ".pdf")) strcat(name, ".pdf");
  char path[300];
  int fd = -1;
  for (int i = 1; i < 100; i++) {
    if (i == 1) snprintf(path, sizeof path, "/host/print/%s", name);
    else snprintf(path, sizeof path, "/host/print/%.*s (%d).pdf", (int)strlen(name) - 4, name, i);
    fd = open(path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
    if (fd >= 0 || errno != EBUSY) break;
  }
  if (fd < 0) {
    if (errno == ENOENT || errno == ENOTDIR) fprintf(stderr, "%s: no printer here: the browser prints through /host/print, which is not there (no desktop?)\n", me);
    else fprintf(stderr, "%s: %s: %s\n", me, path, strerror(errno));
    return -1;
  }
  for (size_t at = 0; at < pdf->len;) {
    ssize_t w = write(fd, pdf->data + at, pdf->len - at);
    if (w < 0) { if (errno == EINTR) continue; fprintf(stderr, "%s: %s: %s\n", me, path, strerror(errno)); close(fd); return -1; }
    at += (size_t)w;
  }
  if (close(fd) != 0) { fprintf(stderr, "%s: %s: %s\n", me, path, strerror(errno)); return -1; }
  return 0;
}

static int job(const char *file, const char *title, const char *media, int quiet, int remove_after) {
  buf_t in = { 0 }, pdf = { 0 };
  const char *shown = file ? file : "(standard input)";
  int fd = file ? open(file, O_RDONLY | O_CLOEXEC) : 0;
  if (fd < 0 || slurp(fd, &in) != 0) { fprintf(stderr, "%s: %s: %s\n", me, shown, strerror(errno)); if (fd > 0) close(fd); return -1; }
  if (file) close(fd);
  if (in.len == 0) { fprintf(stderr, "%s: %s: empty, nothing printed\n", me, shown); return -1; }
  char base[256];
  if (!title) {
    if (file) { snprintf(base, sizeof base, "%s", file); title = basename(base); }
    else title = "stdin";
  }
  int rc;
  if (is_pdf(&in)) rc = hand_over(&in, title);
  else if (is_ps(&in)) rc = ps_pdf(&in, &pdf) == 0 ? hand_over(&pdf, title) : -1;
  else if (is_text(&in)) { text_pdf(&in, title, paper_of(media), &pdf); rc = hand_over(&pdf, title); }
  else { fprintf(stderr, "%s: %s: not a PDF, PostScript or text file\n", me, shown); rc = -1; }
  if (rc == 0 && !quiet && !strcmp(me, "lp")) {
    char *printer = browser();
    printf("request id is %s-%d (%s)\n", printer ? printer : "Browser", (int)getpid(), file ? "1 file(s)" : "standard input");
    free(printer);
  }
  if (rc == 0 && remove_after && file) unlink(file);
  free(in.data); free(pdf.data);
  return rc;
}

/* ---- lpstat. */

static int lpstat(int argc, char **argv) {
  int d = 0, p = 0, a = 0, v = 0, r = 0;
  for (int i = 1; i < argc; i++) {
    const char *s = argv[i];
    if (s[0] != '-') continue; /* (a printer's name after -p, -a, -v) */
    for (const char *c = s + 1; *c; c++) switch (*c) {
      case 'd': d = 1; break;
      case 'p': p = 1; break;
      case 'a': a = 1; break;
      case 'v': v = 1; break;
      case 'r': r = 1; break;
      case 's': d = v = r = 1; break;
      case 't': d = p = a = v = r = 1; break;
      case 'l': case 'o': case 'u': case 'c': case 'W': break;
      default: fprintf(stderr, "usage: lpstat [-d] [-p] [-a] [-v] [-r] [-s] [-t]\n"); return 2;
    }
  }
  if (!d && !p && !a && !v && !r) p = 1;
  char *printer = browser();
  if (r) puts("scheduler is running");
  if (!printer) { if (d) puts("no system default destination"); return 1; }
  if (d) printf("system default destination: %s\n", printer);
  if (v) printf("device for %s: browser:/host/print\n", printer);
  if (a) printf("%s accepting requests\n", printer);
  if (p) printf("printer %s is idle.  enabled\n", printer);
  free(printer);
  return 0;
}

static int usage(void) {
  if (!strcmp(me, "lp")) fprintf(stderr, "usage: lp [-d printer] [-n copies] [-t title] [-o option] [-s] [file ...]\n");
  else fprintf(stderr, "usage: lpr [-P printer] [-# copies] [-J title] [-o option] [-r] [file ...]\n");
  fprintf(stderr, "  prints a PDF, PostScript or text file (standard input if none) through the browser's own print\n");
  return 2;
}

int main(int argc, char **argv) {
  const char *slash = strrchr(argv[0], '/');
  me = slash ? slash + 1 : argv[0];
  if (!strcmp(me, "lpstat")) return lpstat(argc, argv);
  if (strcmp(me, "lp")) me = "lpr";
  int lp = !strcmp(me, "lp");
  const char *title = NULL, *media = NULL;
  int quiet = 0, remove_after = 0, i = 1;
  for (; i < argc && argv[i][0] == '-' && argv[i][1]; i++) {
    const char *s = argv[i];
    if (!strcmp(s, "--")) { i++; break; }
    if (!strcmp(s, "--help")) { usage(); return 0; }
    char opt = s[1];
    /* Options that take a value: attached ("-Pname") or the next word. */
    const char *with = lp ? "dnthoHPqy" : "PJTCUo#Kw";
    const char *value = NULL;
    if (strchr(with, opt)) {
      if (s[2]) value = s + 2;
      else if (i + 1 < argc) value = argv[++i];
      else return usage();
    } else if (!(lp ? strchr("scmw", opt) : strchr("rhlmpfqs", opt))) return usage();
    if ((lp && opt == 't') || (!lp && (opt == 'J' || opt == 'T' || opt == 'C'))) title = value;
    else if (opt == 'o' && value && !strncmp(value, "media=", 6)) media = value + 6;
    else if (lp && opt == 's') quiet = 1;
    else if (!lp && opt == 'r') remove_after = 1;
    /* (The printer, copies and other options: the browser's dialog has them.) */
  }
  int failed = 0;
  if (i >= argc) failed = job(NULL, title, media, quiet, 0) != 0;
  for (; i < argc; i++) failed |= job(!strcmp(argv[i], "-") ? NULL : argv[i], title, media, quiet, remove_after) != 0;
  return failed ? 1 : 0;
}
