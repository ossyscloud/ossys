// build: -Ipackages/c/include -I.cache/ports/dev/include packages/c/ossys.c -L.cache/ports/dev/lib -larchive -llzma -lbz2 -lz
/* archivefs: an archive opened as a directory. The archive (zip, tar, tar.gz, tar.bz2, tar.xz; 7-Zip, cpio, ISO 9660
   and the others libarchive reads, and a single compressed file, read-only) is served at /tmp/served/<its name> by
   ServedFS, for as long as this program runs: every program reads the files in it there, and what is saved, copied,
   renamed, deleted or made in it goes into the archive.

   archivefs [-n] [-v] ARCHIVE    serve it, and show it in a viewer of the Filer (with -n: say where it is mounted,
                                  and show nothing; it is then served until `archivefs -u`)
   archivefs -u ARCHIVE           the archive's changes written and its serving ended
   archivefs -x [-o] ARCHIVE [DIR]  everything in it extracted, without serving it: into DIR, or a new directory
                                  beside it named as the archive without its extension ("x (2)" if that is taken;
                                  a single compressed file, the one file beside it); with -o, the new directory
                                  shown in a viewer
   archivefs -x -N [-o] ARCHIVE PATH  the same into a new directory PATH (a single compressed file: the file PATH),
                                  "PATH (2)" if that is taken (what the Filer's Extract box does)

   The Filer runs it for a double-click on an archive (/apps/Utilities/!Archives). An archive served already is shown
   again, by the program serving it (each archive has its own, found by an abstract socket named from its real path),
   which then also hears from the Filer when the first viewer in its tree opens and when the last closes; five
   seconds after that, with nothing asked of the tree meanwhile, it writes what is still to be written and ends.

   Listing reads no file's data: a zip's central directory alone, or a tar's headers (the whole stream, for a
   compressed one, decompressed once and not kept). A file's data is read when it is opened, a piece at a time,
   continuing where the last read ended. Names that climb out of the tree ("..") are not shown; a name from the root
   is shown inside it; a symbolic link is a file holding the path it names, never followed. An encrypted entry is
   listed, and reading it fails (EACCES).

   Extracting (the Filer's Extract) streams each file out a piece at a time, in the archive's order, keeping modes
   (less setuid, setgid and sticky) and times. What it will not make is said on standard error and the exit status
   is 1, the rest made all the same: a name that climbs out, an encrypted entry, a device, and a symbolic link
   unless its target is relative and stays inside (".." only at its start, no further up than the link's own
   directory). Nothing is made through a link. An archive served with changes not yet written has them written first.

   Changes are made in memory and written 300 ms after the last: a new archive beside the old, synced, then renamed
   over it, so that a failure leaves the old archive whole. A zip is written here: every entry not changed is copied
   as it is (its compression, times, modes and extra fields kept), a file written is deflated (stored if that is no
   smaller), and the central directory written again; one using Zip64, or with data before its first entry that its
   offsets do not count, is served read-only. A tar (plain, gzip, bzip2 or xz) is written whole by libarchive in its
   own format and compression, its other entries' headers and data copied.

   Exit status 0, or 1 when the archive cannot be read or served, 2 for a wrong call. */
#define _GNU_SOURCE
#include <archive.h>
#include <archive_entry.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <locale.h>
#include <poll.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>
#include <zlib.h>
#include <ossys.h>
#include <ossys/abi.h>

enum { ST_OK, ST_NOENT, ST_NOTDIR, ST_ISDIR, ST_IO, ST_ACCESS, ST_INVAL, ST_EXIST, ST_NOTEMPTY, ST_ROFS };
enum { K_FILE = 1, K_DIR = 2 };
/* An entry's flags: not shown (a name out of the tree, or one later in the archive has its name); encrypted; what it
   holds is in memory (written, or taken in); renamed or its time set since the archive was read; a tar's hard link;
   a name that climbs out of the tree. */
enum { F_HIDDEN = 1, F_ENCRYPTED = 2, F_MEM = 4, F_RENAMED = 8, F_RETIMED = 16, F_LINKED = 32, F_CLIMBS = 64 };
#define FILER "ossys-filer"
#define IDLE_MS 5000
#define SETTLE_MS 300
#define PIECE (1u << 20)

/* A zip entry's place in the old archive: its local header, how far its data (and any descriptor) reaches, and its
   central directory record. */
typedef struct {
  uint64_t local, extent, csize, usize, data;
  uint16_t method, flags;
  uint32_t crc;
  const uint8_t *central;
  size_t clen;
} Zip;

typedef struct {
  char *path;                   /* in the tree: "/" between names; "" for one not shown */
  int kind, flags;
  uint64_t size, mtime;         /* mtime in ms since 1970, 0 unknown */
  uint32_t mode;
  long ord;                     /* a tar's: the header's number in the archive, from 0; -1 for one not from it */
  struct archive_entry *ae;     /* a tar's header, to write it back */
  Zip *z;                       /* a zip's */
  char *link;                   /* a tar hard link: the path whose data it has */
  char *text;                   /* a symbolic link: the path it names, which is what it is shown to hold */
  uint8_t *data;                /* F_MEM: what it holds */
} Entry;

static struct {
  char path[PATH_MAX], dir[PATH_MAX], leaf[NAME_MAX + 1], mount[PATH_MAX], sock[64];
  int fd, zip, writable, verbose, failed;
  const char *readonly;         /* why it is served read-only */
  uint64_t when, fsize;
  Entry **e;
  long n, cap;
  /* A zip's central directory, its comment, the records, and where the first entry begins. */
  uint8_t *cd, *comment;
  size_t commentlen;
  Zip *zips;
  uint64_t first;
  /* A tar's format and compression, and whether its names begin "./". */
  int format, filter, dotslash;
  double changed;               /* when the last change not yet written was made (0: none) */
} A = { .fd = -1 };

static double now_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return (double)t.tv_sec * 1000.0 + (double)t.tv_nsec / 1e6;
}
static uint64_t wall_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_REALTIME, &t);
  return (uint64_t)t.tv_sec * 1000 + (uint64_t)t.tv_nsec / 1000000;
}
static void *grab(size_t n) { void *p = calloc(1, n ? n : 1); if (!p) { fprintf(stderr, "archivefs: out of memory\n"); exit(1); } return p; }
static char *keep(const char *s) { char *p = strdup(s); if (!p) { fprintf(stderr, "archivefs: out of memory\n"); exit(1); } return p; }
static uint16_t le16(const uint8_t *p) { return (uint16_t)(p[0] | p[1] << 8); }
static uint32_t le32(const uint8_t *p) { return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24; }
static uint64_t le64(const uint8_t *p) { return le32(p) | (uint64_t)le32(p + 4) << 32; }
static void put16(uint8_t *p, uint32_t v) { p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8); }
static void put32(uint8_t *p, uint32_t v) { put16(p, v); put16(p + 2, v >> 16); }
static void put64(uint8_t *p, uint64_t v) { put32(p, (uint32_t)v); put32(p + 4, (uint32_t)(v >> 32)); }

static int pread_all(int fd, void *buf, size_t n, uint64_t at) {
  for (size_t got = 0; got < n;) {
    ssize_t k = pread(fd, (uint8_t *)buf + got, n - got, (off_t)(at + got));
    if (k < 0 && errno == EINTR) continue;
    if (k <= 0) return -1;
    got += (size_t)k;
  }
  return 0;
}
static int write_all(int fd, const void *p, size_t n) {
  const uint8_t *b = p;
  while (n) { ssize_t w = write(fd, b, n); if (w < 0 && errno == EINTR) continue; if (w <= 0) return -1; b += w; n -= (size_t)w; }
  return 0;
}

/* ---- The tree ------------------------------------------------------------------------------------------------- */

/* A name in the archive as a path in the tree: "/" between names, none empty or "."; NULL if it climbs out. */
static char *tree_path(const char *name) {
  char *out = grab(strlen(name) + 1);
  size_t o = 0;
  for (const char *p = name; *p;) {
    while (*p == '/') p++;
    size_t k = strcspn(p, "/");
    if (!k) break;
    if (k == 2 && p[0] == '.' && p[1] == '.') { free(out); return NULL; }
    if (!(k == 1 && p[0] == '.')) { if (o) out[o++] = '/'; memcpy(out + o, p, k); o += k; }
    p += k;
  }
  out[o] = 0;
  return out;
}

static Entry *add(char *path, int kind, uint64_t size, uint64_t mtime, uint32_t mode) {
  Entry *e = grab(sizeof *e);
  *e = (Entry){ .path = path ? path : keep(""), .kind = kind, .size = size, .mtime = mtime, .mode = mode, .ord = -1 };
  if (!path || !*path) e->flags |= F_HIDDEN | (path ? 0 : F_CLIMBS);
  if (A.n == A.cap) { A.cap = A.cap ? A.cap * 2 : 64; A.e = realloc(A.e, (size_t)A.cap * sizeof *A.e); if (!A.e) exit(1); }
  A.e[A.n++] = e;
  return e;
}

static void entry_free(Entry *e) {
  if (e->ae) archive_entry_free(e->ae);
  free(e->path); free(e->link); free(e->text); free(e->data); free(e);
}

static void drop(long i) {
  entry_free(A.e[i]);
  memmove(&A.e[i], &A.e[i + 1], (size_t)(A.n - i - 1) * sizeof *A.e);
  A.n--;
}

/* The entry shown at a path (the last of its name), or -1. */
static long find(const char *path) {
  for (long i = A.n - 1; i >= 0; i--) if (!(A.e[i]->flags & F_HIDDEN) && !strcmp(A.e[i]->path, path)) return i;
  return -1;
}
static int under(const char *path, const char *dir) {
  size_t l = strlen(dir);
  return !l ? *path != 0 : !strncmp(path, dir, l) && path[l] == '/';
}
static int has_under(const char *dir) {
  for (long i = 0; i < A.n; i++) if (!(A.e[i]->flags & F_HIDDEN) && under(A.e[i]->path, dir)) return 1;
  return 0;
}
/* What is at a path, K_FILE or K_DIR, with its entry if it has one (a directory may have none); 0 if nothing. */
static int what(const char *path, Entry **out) {
  *out = NULL;
  if (!*path) return K_DIR;
  long i = find(path);
  if (i >= 0 && A.e[i]->kind == K_DIR) { *out = A.e[i]; return K_DIR; }
  if (has_under(path)) return K_DIR;
  if (i >= 0) { *out = A.e[i]; return K_FILE; }
  return 0;
}
static char *parent_of(const char *path) {
  const char *slash = strrchr(path, '/');
  char *p = keep(path);
  p[slash ? slash - path : 0] = 0;
  return p;
}

/* ---- Reading a zip -------------------------------------------------------------------------------------------- */

/* Code page 437, which a zip's names are in unless they say UTF-8: its upper half. */
static const uint16_t CP437[128] = {
  0xC7, 0xFC, 0xE9, 0xE2, 0xE4, 0xE0, 0xE5, 0xE7, 0xEA, 0xEB, 0xE8, 0xEF, 0xEE, 0xEC, 0xC4, 0xC5,
  0xC9, 0xE6, 0xC6, 0xF4, 0xF6, 0xF2, 0xFB, 0xF9, 0xFF, 0xD6, 0xDC, 0xA2, 0xA3, 0xA5, 0x20A7, 0x192,
  0xE1, 0xED, 0xF3, 0xFA, 0xF1, 0xD1, 0xAA, 0xBA, 0xBF, 0x2310, 0xAC, 0xBD, 0xBC, 0xA1, 0xAB, 0xBB,
  0x2591, 0x2592, 0x2593, 0x2502, 0x2524, 0x2561, 0x2562, 0x2556, 0x2555, 0x2563, 0x2551, 0x2557, 0x255D, 0x255C, 0x255B, 0x2510,
  0x2514, 0x2534, 0x252C, 0x251C, 0x2500, 0x253C, 0x255E, 0x255F, 0x255A, 0x2554, 0x2569, 0x2566, 0x2560, 0x2550, 0x256C, 0x2567,
  0x2568, 0x2564, 0x2565, 0x2559, 0x2558, 0x2552, 0x2553, 0x256B, 0x256A, 0x2518, 0x250C, 0x2588, 0x2584, 0x258C, 0x2590, 0x2580,
  0x3B1, 0xDF, 0x393, 0x3C0, 0x3A3, 0x3C3, 0xB5, 0x3C4, 0x3A6, 0x398, 0x3A9, 0x3B4, 0x221E, 0x3C6, 0x3B5, 0x2229,
  0x2261, 0xB1, 0x2265, 0x2264, 0x2320, 0x2321, 0xF7, 0x2248, 0xB0, 0x2219, 0xB7, 0x221A, 0x207F, 0xB2, 0x25A0, 0xA0,
};

static int is_utf8(const uint8_t *s, size_t n) {
  for (size_t i = 0; i < n;) {
    uint8_t c = s[i];
    size_t k = c < 0x80 ? 0 : (c >> 5) == 6 ? 1 : (c >> 4) == 14 ? 2 : (c >> 3) == 30 ? 3 : 9;
    if (k == 9 || (k && i + k >= n)) return 0;
    for (size_t j = 1; j <= k; j++) if ((s[i + j] & 0xC0) != 0x80) return 0;
    i += k + 1;
  }
  return 1;
}

/* A zip entry's name as text: as it is if it is UTF-8 (said, or valid), else from code page 437. */
static char *zip_name(const uint8_t *raw, size_t n, int fat) {
  char *out = grab(n * 3 + 1);
  size_t o = 0;
  if (is_utf8(raw, n)) { memcpy(out, raw, n); o = n; }
  else for (size_t i = 0; i < n; i++) {
    uint32_t c = raw[i] < 0x80 ? raw[i] : CP437[raw[i] - 0x80];
    if (c < 0x80) out[o++] = (char)c;
    else if (c < 0x800) { out[o++] = (char)(0xC0 | c >> 6); out[o++] = (char)(0x80 | (c & 63)); }
    else { out[o++] = (char)(0xE0 | c >> 12); out[o++] = (char)(0x80 | ((c >> 6) & 63)); out[o++] = (char)(0x80 | (c & 63)); }
  }
  out[o] = 0;
  /* (An archiver on MS-DOS or Windows may have written its own separator.) */
  if (fat) for (char *c = out; *c; c++) if (*c == '\\') *c = '/';
  return out;
}

static uint64_t dos_ms(uint16_t date, uint16_t time_) {
  if (!date) return 0;
  struct tm tm = { .tm_year = ((date >> 9) & 127) + 80, .tm_mon = ((date >> 5) & 15) - 1, .tm_mday = date & 31,
                   .tm_hour = time_ >> 11, .tm_min = (time_ >> 5) & 63, .tm_sec = (time_ & 31) * 2, .tm_isdst = -1 };
  time_t t = mktime(&tm);
  return t < 0 ? 0 : (uint64_t)t * 1000;
}
static void ms_dos(uint64_t ms, uint16_t *date, uint16_t *time_) {
  time_t t = (time_t)(ms / 1000);
  struct tm tm;
  localtime_r(&t, &tm);
  if (tm.tm_year < 80) { *date = (1 << 5) | 1; *time_ = 0; return; }
  *date = (uint16_t)((tm.tm_year - 80) << 9 | (tm.tm_mon + 1) << 5 | tm.tm_mday);
  *time_ = (uint16_t)(tm.tm_hour << 11 | tm.tm_min << 5 | tm.tm_sec / 2);
}

static int by_local(const void *x, const void *y) {
  const Zip *a = *(Zip *const *)x, *b = *(Zip *const *)y;
  return a->local < b->local ? -1 : a->local > b->local;
}

/* Reads a zip's central directory into the tree: 1 if it is a zip, 0 if it is not one, -1 if it is a broken one. */
static int zip_index(void) {
  size_t tail = A.fsize < 65557 ? (size_t)A.fsize : 65557;
  if (tail < 22) return 0;
  uint8_t *t = grab(tail);
  long at = -1;
  if (!pread_all(A.fd, t, tail, A.fsize - tail))
    for (long i = (long)tail - 22; i >= 0; i--) if (le32(t + i) == 0x06054b50 && (size_t)i + 22 + le16(t + i + 20) <= tail) { at = i; break; }
  if (at < 0) { free(t); return 0; }
  uint64_t eocd = A.fsize - tail + (uint64_t)at, count = le16(t + at + 10), cdsize = le32(t + at + 12), cdoff = le32(t + at + 16), end = eocd;
  A.commentlen = le16(t + at + 20);
  A.comment = grab(A.commentlen);
  memcpy(A.comment, t + at + 22, A.commentlen);
  free(t);
  int zip64 = 0;
  uint8_t loc[20], z64[56];
  if (eocd >= 20 && !pread_all(A.fd, loc, 20, eocd - 20) && le32(loc) == 0x07064b50) {
    uint64_t z = le64(loc + 8);
    if (pread_all(A.fd, z64, 56, z) || le32(z64) != 0x06064b50) return -1;
    count = le64(z64 + 32); cdsize = le64(z64 + 40); cdoff = le64(z64 + 48); end = z; zip64 = 1;
  }
  if (cdoff + cdsize > end || cdsize > (1ull << 31)) return -1;
  /* (Data before the first entry that the offsets do not count: a self-extracting archive.) */
  uint64_t delta = end - (cdoff + cdsize);
  A.cd = grab((size_t)cdsize);
  if (pread_all(A.fd, A.cd, (size_t)cdsize, cdoff + delta)) return -1;
  A.zips = grab((size_t)(count ? count : 1) * sizeof *A.zips);
  Zip **order = grab((size_t)(count ? count : 1) * sizeof *order);
  uint64_t p = 0;
  for (uint64_t i = 0; i < count; i++) {
    if (p + 46 > cdsize || le32(A.cd + p) != 0x02014b50) { free(order); return -1; }
    const uint8_t *r = A.cd + p;
    size_t nlen = le16(r + 28), xlen = le16(r + 30), klen = le16(r + 32), clen = 46 + nlen + xlen + klen;
    if (p + clen > cdsize) { free(order); return -1; }
    Zip *z = &A.zips[i];
    *z = (Zip){ .local = le32(r + 42), .csize = le32(r + 20), .usize = le32(r + 24), .method = le16(r + 10), .flags = le16(r + 8), .crc = le32(r + 16), .central = r, .clen = clen };
    int host = le16(r + 4) >> 8, fat = host == 0 || host == 11 || host == 14;
    uint32_t eattr = le32(r + 38);
    uint64_t mtime = 0;
    const uint8_t *uname = NULL;
    size_t ulen = 0;
    for (const uint8_t *x = r + 46 + nlen, *xend = x + xlen; x + 4 <= xend;) {
      uint16_t id = le16(x), sz = le16(x + 2);
      const uint8_t *d = x + 4;
      if (d + sz > xend) break;
      if (id == 0x0001) {
        /* Zip64's: each field the record could not hold, in this order. */
        const uint8_t *f = d;
        if (z->usize == 0xFFFFFFFF && f + 8 <= d + sz) { z->usize = le64(f); f += 8; }
        if (z->csize == 0xFFFFFFFF && f + 8 <= d + sz) { z->csize = le64(f); f += 8; }
        if (z->local == 0xFFFFFFFF && f + 8 <= d + sz) { z->local = le64(f); f += 8; }
        zip64 = 1;
      } else if (id == 0x5455 && sz >= 5 && (d[0] & 1)) mtime = (uint64_t)le32(d + 1) * 1000;
      else if (id == 0x7075 && sz > 5 && d[0] == 1) { uname = d + 5; ulen = sz - 5u; }
      x = d + sz;
    }
    z->local += delta;
    char *name = uname ? zip_name(uname, ulen, 0) : zip_name(r + 46, nlen, fat);
    size_t nl = strlen(name);
    int dir = (nl && name[nl - 1] == '/') || (fat && (eattr & 0x10));
    uint32_t mode = host == 3 || host == 19 ? eattr >> 16 : 0;
    if (!(mode & 07777)) mode |= dir ? 0755 : 0644;
    char *path = tree_path(name);
    long was = path && *path ? find(path) : -1;
    Entry *e = add(path, dir ? K_DIR : K_FILE, dir ? 0 : z->usize, mtime ? mtime : dos_ms(le16(r + 14), le16(r + 12)), mode);
    if (was >= 0) A.e[was]->flags |= F_HIDDEN;
    free(name);
    e->z = z;
    if (z->flags & 1) e->flags |= F_ENCRYPTED;
    order[i] = z;
    p += clen;
  }
  /* How far each entry's data reaches: to the next entry, or to the central directory. */
  qsort(order, (size_t)count, sizeof *order, by_local);
  A.first = count ? order[0]->local : cdoff + delta;
  for (uint64_t i = 0; i < count; i++) {
    uint64_t next = i + 1 < count ? order[i + 1]->local : cdoff + delta;
    if (next < order[i]->local) { free(order); return -1; }
    order[i]->extent = next - order[i]->local;
    if (!order[i]->extent && !A.readonly) A.readonly = "entries in it share their data";
  }
  free(order);
  if (zip64) A.readonly = "it uses Zip64";
  else if (delta) A.readonly = "it has data before its first entry";
  A.zip = 1;
  return 1;
}

/* A zip entry's data: where it begins, from its local header. */
static int zip_data(Zip *z) {
  uint8_t h[30];
  if (z->data) return 0;
  if (pread_all(A.fd, h, 30, z->local) || le32(h) != 0x04034b50) return -1;
  z->data = z->local + 30 + le16(h + 26) + le16(h + 28);
  return 0;
}

/* ---- Reading through libarchive ------------------------------------------------------------------------------- */

static struct archive *lib_open(int zip) {
  struct archive *a = archive_read_new();
  archive_read_support_filter_gzip(a); archive_read_support_filter_bzip2(a); archive_read_support_filter_xz(a);
  archive_read_support_filter_lzma(a); archive_read_support_filter_lzip(a); archive_read_support_filter_compress(a);
  if (zip) archive_read_support_format_zip_streamable(a);
  else { archive_read_support_format_all(a); archive_read_support_format_raw(a); }
  if (archive_read_open_filename(a, A.path, 65536) != ARCHIVE_OK) {
    fprintf(stderr, "archivefs: %s: %s\n", A.leaf, archive_error_string(a) ? archive_error_string(a) : "cannot be read");
    archive_read_free(a);
    return NULL;
  }
  return a;
}

/* Where reading through libarchive has got to: in which entry (a tar's by its number, a zip's by its name), and how
   far into its data. */
static struct { struct archive *a; long ord; const char *name; uint64_t pos; } cur = { .ord = -1 };
static void cur_close(void) { if (cur.a) archive_read_free(cur.a); cur.a = NULL; cur.ord = -1; cur.name = NULL; cur.pos = 0; }

static int lib_index(void) {
  struct archive *a = lib_open(0);
  if (!a) return -1;
  struct archive_entry *ae;
  int r, filters = 0;
  long ord = -1;
  /* (A single compressed file is named as the archive is, without its last extension.) */
  char raw[NAME_MAX + 1];
  snprintf(raw, sizeof raw, "%s", A.leaf);
  char *dot = strrchr(raw, '.');
  if (dot && dot != raw) *dot = 0;
  static char buf[65536];
  while ((r = archive_read_next_header(a, &ae)) == ARCHIVE_OK || r == ARCHIVE_WARN) {
    ord++;
    if (!ord) {
      A.format = archive_format(a); A.filter = archive_filter_code(a, 0); filters = archive_filter_count(a);
      const char *first = archive_entry_pathname(ae);
      A.dotslash = first && !strncmp(first, "./", 2);
    }
    int israw = A.format == ARCHIVE_FORMAT_RAW;
    const char *name = israw ? raw : archive_entry_pathname_utf8(ae) ? archive_entry_pathname_utf8(ae) : archive_entry_pathname(ae);
    mode_t type = archive_entry_filetype(ae);
    uint64_t size = archive_entry_size_is_set(ae) ? (uint64_t)archive_entry_size(ae) : 0;
    /* (A size the header does not say is counted, by reading the data once.) */
    if (type == AE_IFREG && !archive_entry_size_is_set(ae)) for (la_ssize_t k; (k = archive_read_data(a, buf, sizeof buf)) > 0;) size += (uint64_t)k;
    uint64_t mtime = archive_entry_mtime_is_set(ae) ? (uint64_t)archive_entry_mtime(ae) * 1000 + (uint64_t)archive_entry_mtime_nsec(ae) / 1000000 : 0;
    char *path = tree_path(name ? name : "");
    long was = path && *path ? find(path) : -1;
    Entry *e = add(path, type == AE_IFDIR ? K_DIR : K_FILE, type == AE_IFREG ? size : 0, mtime, archive_entry_perm(ae));
    if (was >= 0) A.e[was]->flags |= F_HIDDEN;
    e->ord = ord;
    e->ae = archive_entry_clone(ae);
    if (archive_entry_is_encrypted(ae)) e->flags |= F_ENCRYPTED;
    if (type == AE_IFLNK) {
      const char *to = archive_entry_symlink_utf8(ae) ? archive_entry_symlink_utf8(ae) : archive_entry_symlink(ae);
      e->text = keep(to ? to : "");
      e->size = strlen(e->text);
    }
    const char *hard = archive_entry_hardlink(ae);
    if (hard && type != AE_IFDIR) {
      char *to = tree_path(hard);
      long t = to ? find(to) : -1;
      if (t >= 0 && !(A.e[t]->flags & F_LINKED)) { e->link = to; e->size = A.e[t]->size; e->flags |= F_LINKED; }
      else free(to);
    }
  }
  if (r != ARCHIVE_EOF) {
    fprintf(stderr, "archivefs: %s: %s\n", A.leaf, archive_error_string(a) ? archive_error_string(a) : "cannot be read");
    archive_read_free(a);
    return -1;
  }
  archive_read_free(a);
  int f = A.filter;
  if ((A.format & ARCHIVE_FORMAT_BASE_MASK) != ARCHIVE_FORMAT_TAR) A.readonly = "only zip and tar archives are written";
  else if (filters > 2 || (f != ARCHIVE_FILTER_NONE && f != ARCHIVE_FILTER_GZIP && f != ARCHIVE_FILTER_BZIP2 && f != ARCHIVE_FILTER_XZ)) A.readonly = "its compression is not one that is written";
  return 0;
}

/* Moves the reading to `off` in an entry's data. */
static int lib_seek(const Entry *e, uint64_t off) {
  int zip = e->z != NULL;
  if (!cur.a || (zip ? !cur.name || strcmp(cur.name, e->path) || cur.pos > off : cur.ord > e->ord || (cur.ord == e->ord && cur.pos > off))) {
    cur_close();
    if (!(cur.a = lib_open(zip))) return -1;
    struct archive_entry *ae;
    int r;
    if (zip) {
      /* (The zip's entry, found by its name in the order libarchive reads it.) */
      for (;;) {
        if ((r = archive_read_next_header(cur.a, &ae)) != ARCHIVE_OK && r != ARCHIVE_WARN) return -1;
        const char *n = archive_entry_pathname_utf8(ae) ? archive_entry_pathname_utf8(ae) : archive_entry_pathname(ae);
        char *p = n ? tree_path(n) : NULL;
        int same = p && !strcmp(p, e->path);
        free(p);
        if (same) break;
      }
      cur.name = e->path;
    }
  }
  while (!zip && cur.ord < e->ord) {
    struct archive_entry *ae;
    int r = archive_read_next_header(cur.a, &ae);
    if (r != ARCHIVE_OK && r != ARCHIVE_WARN) return -1;
    cur.ord++;
    cur.pos = 0;
  }
  static char skip[65536];
  while (cur.pos < off) {
    la_ssize_t k = archive_read_data(cur.a, skip, off - cur.pos < sizeof skip ? (size_t)(off - cur.pos) : sizeof skip);
    if (k <= 0) return -1;
    cur.pos += (uint64_t)k;
  }
  return 0;
}

/* ---- Reading a file ------------------------------------------------------------------------------------------- */

/* A deflated zip entry being read: inflated from its start, and on from where the last read ended. */
static struct { const Zip *z; z_stream zs; int live; uint64_t in, out; uint32_t crc; } inf;
static void inf_end(void) { if (inf.live) inflateEnd(&inf.zs); inf.live = 0; inf.z = NULL; }

/* Up to `len` bytes of an entry's data from `off` into `out`: how many, or minus a status. */
static long read_entry(Entry *e, uint64_t off, uint32_t len, uint8_t *out) {
  if (e->flags & F_LINKED) {
    long t = find(e->link);
    if (t < 0 || (A.e[t]->flags & F_LINKED)) return -ST_IO;
    e = A.e[t];
  }
  if (e->kind == K_DIR) return -ST_ISDIR;
  if (off >= e->size) return 0;
  if (len > e->size - off) len = (uint32_t)(e->size - off);
  if (e->flags & F_MEM) { memcpy(out, e->data + off, len); return len; }
  if (e->text) { memcpy(out, e->text + off, len); return len; }
  if (e->flags & F_ENCRYPTED) return -ST_ACCESS;
  Zip *z = e->z;
  if (z && (z->method == 0 || z->method == 8)) {
    if (zip_data(z)) return -ST_IO;
    if (z->method == 0) return pread_all(A.fd, out, len, z->data + off) ? -ST_IO : (long)len;
    if (inf.z != z || inf.out > off) {
      inf_end();
      memset(&inf.zs, 0, sizeof inf.zs);
      if (inflateInit2(&inf.zs, -15) != Z_OK) return -ST_IO;
      inf.live = 1; inf.z = z; inf.in = inf.out = 0; inf.crc = 0;
    }
    static uint8_t in[65536], skip[65536];
    size_t done = 0;
    while (done < len) {
      if (!inf.zs.avail_in) {
        size_t k = z->csize - inf.in < sizeof in ? (size_t)(z->csize - inf.in) : sizeof in;
        if (!k || pread_all(A.fd, in, k, z->data + inf.in)) { inf_end(); return -ST_IO; }
        inf.in += k;
        inf.zs.next_in = in; inf.zs.avail_in = (uInt)k;
      }
      /* (Before `off`, inflated and left; from it, into `out`.) */
      uint8_t *to = inf.out < off ? skip : out + done;
      size_t want = inf.out < off ? (off - inf.out < sizeof skip ? (size_t)(off - inf.out) : sizeof skip) : len - done;
      inf.zs.next_out = to; inf.zs.avail_out = (uInt)want;
      int r = inflate(&inf.zs, Z_NO_FLUSH);
      size_t got = want - inf.zs.avail_out;
      inf.crc = (uint32_t)crc32(inf.crc, to, (uInt)got);
      inf.out += got;
      if (to != skip) done += got;
      if (r == Z_STREAM_END || inf.out == z->usize) {
        int good = inf.out == z->usize && inf.crc == z->crc;
        inf_end();
        if (!good) { if (A.verbose) fprintf(stderr, "archivefs: %s: %s is damaged\n", A.leaf, e->path); return -ST_IO; }
        break;
      }
      if (r != Z_OK && r != Z_BUF_ERROR) { inf_end(); return -ST_IO; }
      if (r == Z_BUF_ERROR && inf.in >= z->csize) { inf_end(); return -ST_IO; }
    }
    return (long)done;
  }
  /* (Anything else: a tar's entry, or a zip's compressed otherwise, through libarchive.) */
  if (lib_seek(e, off)) { cur_close(); return -ST_IO; }
  size_t done = 0;
  while (done < len) {
    la_ssize_t k = archive_read_data(cur.a, out + done, len - done);
    if (k < 0) { int enc = (e->ae && archive_entry_is_encrypted(e->ae)) || archive_read_has_encrypted_entries(cur.a) > 0; cur_close(); return enc ? -ST_ACCESS : -ST_IO; }
    if (!k) break;
    done += (size_t)k;
    cur.pos += (uint64_t)k;
  }
  return (long)done;
}

/* A hard link's data taken in, before what it shares goes or moves. */
static void unlink_from(const Entry *target) {
  for (long i = 0; i < A.n; i++) {
    Entry *e = A.e[i];
    if (!(e->flags & F_LINKED) || strcmp(e->link, target->path)) continue;
    uint8_t *d = grab((size_t)e->size);
    long k = read_entry(e, 0, (uint32_t)e->size, d);
    if (k < 0 || (uint64_t)k != e->size) { free(d); d = grab(1); e->size = 0; }
    e->data = d;
    e->flags = (e->flags & ~F_LINKED) | F_MEM;
  }
}

/* ---- Changes -------------------------------------------------------------------------------------------------- */

static void changed(void) { A.changed = now_ms(); if (!A.changed) A.changed = 1; }

/* Every entry at a path taken away (one shown, and any earlier of the same name). */
static void remove_path(const char *path) {
  for (long i = A.n - 1; i >= 0; i--) if (*A.e[i]->path && !strcmp(A.e[i]->path, path)) { unlink_from(A.e[i]); drop(i); }
}

/* A directory that would go with its last entry is kept, as an entry of its own. */
static void keep_dir(const char *dir) {
  Entry *x;
  if (*dir && !what(dir, &x)) add(keep(dir), K_DIR, 0, wall_ms(), 0755)->flags |= F_MEM;
}

static int parent_ok(const char *path) {
  char *p = parent_of(path);
  Entry *x;
  int k = what(p, &x);
  free(p);
  return k == K_DIR ? ST_OK : k ? ST_NOTDIR : ST_NOENT;
}

static int change_write(const char *path, const uint8_t *data, size_t n, uint64_t mtime) {
  Entry *x;
  int k = what(path, &x), st = parent_ok(path);
  if (k == K_DIR) return ST_ISDIR;
  if (st) return st;
  uint8_t *copy = grab(n);
  memcpy(copy, data, n);
  if (x) {
    unlink_from(x);
    for (long i = find(path) - 1; i >= 0; i--) if (!strcmp(A.e[i]->path, path)) drop(i);
    free(x->data); free(x->text); free(x->link);
    x->text = x->link = NULL;
    x->flags = (x->flags & ~(F_LINKED | F_ENCRYPTED)) | F_MEM;
  } else x = add(keep(path), K_FILE, 0, 0, 0644), x->flags |= F_MEM;
  x->data = copy; x->size = n; x->mtime = mtime ? mtime : wall_ms();
  changed();
  return ST_OK;
}

static int change_delete(const char *path) {
  Entry *x;
  int k = what(path, &x);
  if (!k || !*path) return *path ? ST_NOENT : ST_INVAL;
  if (k == K_DIR && has_under(path)) return ST_NOTEMPTY;
  remove_path(path);
  char *p = parent_of(path);
  keep_dir(p);
  free(p);
  changed();
  return ST_OK;
}

static int change_mkdir(const char *path) {
  Entry *x;
  if (!*path || what(path, &x)) return ST_EXIST;
  int st = parent_ok(path);
  if (st) return st;
  add(keep(path), K_DIR, 0, wall_ms(), 0755)->flags |= F_MEM;
  changed();
  return ST_OK;
}

static int change_rename(const char *from, const char *to) {
  Entry *x, *y;
  int kf = what(from, &x), kt = what(to, &y), st;
  if (!*from || !*to) return ST_INVAL;
  if (!kf) return ST_NOENT;
  if (!strcmp(from, to)) return ST_OK;
  if ((st = parent_ok(to))) return st;
  if (kf == K_DIR && under(to, from)) return ST_INVAL;
  if (kf == K_FILE) {
    if (kt == K_DIR) return ST_ISDIR;
    if (kt) remove_path(to);
  } else {
    if (kt == K_FILE) return ST_NOTDIR;
    if (kt && has_under(to)) return ST_NOTEMPTY;
    if (kt) remove_path(to);
  }
  size_t fl = strlen(from);
  for (long i = A.n - 1; i >= 0; i--) {
    Entry *e = A.e[i];
    if (!*e->path || (strcmp(e->path, from) && !under(e->path, from))) continue;
    /* (A shadowed earlier entry of a file's name goes; what links to an entry has its data first.) */
    if ((e->flags & F_HIDDEN) && !strcmp(e->path, from)) { drop(i); continue; }
    unlink_from(e);
    char *now = grab(strlen(to) + strlen(e->path) - fl + 1);
    sprintf(now, "%s%s", to, e->path + fl);
    free(e->path);
    e->path = now;
    e->flags |= F_RENAMED;
  }
  char *p = parent_of(from);
  keep_dir(p);
  free(p);
  changed();
  return ST_OK;
}

static int change_time(const char *path, uint64_t mtime) {
  Entry *x;
  int k = what(path, &x);
  if (!k) return ST_NOENT;
  if (!x) return ST_OK;
  x->mtime = mtime ? mtime : wall_ms();
  x->flags |= F_RETIMED;
  changed();
  return ST_OK;
}

/* ---- Writing the archive again -------------------------------------------------------------------------------- */

/* What is being written: buffered, and where it has got to. */
static struct { int fd, bad; uint8_t *buf; size_t len; uint64_t pos; } out;
static void put(const void *p, size_t n) {
  if (out.bad) return;
  if (out.len + n > (1u << 18)) { if (write_all(out.fd, out.buf, out.len)) out.bad = 1; out.len = 0; }
  if (n > (1u << 18)) { if (write_all(out.fd, p, n)) out.bad = 1; }
  else { memcpy(out.buf + out.len, p, n); out.len += n; }
  out.pos += n;
}
static int copy_range(uint64_t at, uint64_t n) {
  static uint8_t b[1 << 18];
  while (n) {
    size_t k = n < sizeof b ? (size_t)n : sizeof b;
    if (pread_all(A.fd, b, k, at)) return -1;
    put(b, k);
    at += k; n -= k;
  }
  return 0;
}

/* An entry's name as a zip names it: its path, and "/" after a directory's. */
static char *zip_entry_name(const Entry *e) {
  char *n = grab(strlen(e->path) + 2);
  sprintf(n, "%s%s", e->path, e->kind == K_DIR ? "/" : "");
  return n;
}
static int ascii(const char *s) { for (; *s; s++) if (*s & 0x80) return 0; return 1; }

/* Patches an extended timestamp field (0x5455) in a header's extra fields. */
static void patch_ut(uint8_t *x, size_t xlen, uint64_t ms) {
  for (uint8_t *end = x + xlen; x + 4 <= end;) {
    uint16_t id = le16(x), sz = le16(x + 2);
    if (x + 4 + sz > end) return;
    if (id == 0x5455 && sz >= 5 && (x[4] & 1)) put32(x + 5, (uint32_t)(ms / 1000));
    x += 4 + sz;
  }
}

static const char *zip_write(void) {
  struct { uint8_t *b; size_t len, cap; } cd = { 0 };
  #define CD_ADD(p, n) do { size_t n_ = (n); if (cd.len + n_ > cd.cap) { cd.cap = (cd.len + n_) * 2 + 4096; cd.b = realloc(cd.b, cd.cap); } memcpy(cd.b + cd.len, (p), n_); cd.len += n_; } while (0)
  const char *why = NULL;
  if (A.first && copy_range(0, A.first)) why = "the archive could not be read";
  long count = 0;
  for (long i = 0; i < A.n && !why; i++, count++) {
    Entry *e = A.e[i];
    uint64_t here = out.pos;
    if (here > 0xFFFFFFFEull) { why = "it would need Zip64"; break; }
    Zip *z = e->z;
    if (z && !(e->flags & F_MEM)) {
      uint8_t lh[30];
      if (pread_all(A.fd, lh, 30, z->local) || le32(lh) != 0x04034b50) { why = "the archive could not be read"; break; }
      size_t onl = le16(lh + 26), oxl = le16(lh + 28);
      int renamed = e->flags & F_RENAMED, retimed = e->flags & F_RETIMED;
      uint16_t dd = 0, dt = 0;
      if (retimed) ms_dos(e->mtime, &dd, &dt);
      if (!renamed && !retimed) { if (copy_range(z->local, z->extent)) why = "the archive could not be read"; }
      else {
        uint8_t *nx = grab(onl + oxl);
        if (pread_all(A.fd, nx, onl + oxl, z->local + 30)) { free(nx); why = "the archive could not be read"; break; }
        char *name = renamed ? zip_entry_name(e) : NULL;
        if (renamed) { put16(lh + 26, (uint32_t)strlen(name)); if (!ascii(name)) put16(lh + 6, le16(lh + 6) | 0x800); }
        if (retimed) { put16(lh + 10, dt); put16(lh + 12, dd); patch_ut(nx + onl, oxl, e->mtime); }
        put(lh, 30);
        if (renamed) put(name, strlen(name)); else put(nx, onl);
        put(nx + onl, oxl);
        free(nx);
        if (copy_range(z->local + 30 + onl + oxl, z->extent - 30 - onl - oxl)) why = "the archive could not be read";
        free(name);
      }
      /* Its central directory record, at its new place. */
      const uint8_t *r = z->central;
      size_t nlen = le16(r + 28), xlen = le16(r + 30), klen = le16(r + 32);
      char *name = renamed ? zip_entry_name(e) : NULL;
      size_t nn = renamed ? strlen(name) : nlen;
      uint8_t *c = grab(46 + nn + xlen + klen);
      memcpy(c, r, 46);
      memcpy(c + 46, renamed ? (const uint8_t *)name : r + 46, nn);
      memcpy(c + 46 + nn, r + 46 + nlen, xlen + klen);
      put16(c + 28, (uint32_t)nn);
      if (renamed && !ascii(name)) put16(c + 8, le16(c + 8) | 0x800);
      if (retimed) { put16(c + 12, dt); put16(c + 14, dd); patch_ut(c + 46 + nn, xlen, e->mtime); }
      put32(c + 42, (uint32_t)here);
      CD_ADD(c, 46 + nn + xlen + klen);
      free(c); free(name);
      continue;
    }
    /* Written here, or made: deflated, unless that is no smaller. */
    char *name = zip_entry_name(e);
    size_t nl = strlen(name);
    const uint8_t *data = e->flags & F_MEM ? e->data : (const uint8_t *)"";
    uint64_t size = e->kind == K_DIR ? 0 : e->size;
    if (!(e->flags & F_MEM) && size) { free(name); why = "an entry's data was lost"; break; }
    if (size > 0xFFFFFFFEull) { free(name); why = "a file in it would need Zip64"; break; }
    uint32_t crc = (uint32_t)crc32(0, data, (uInt)size);
    uint8_t *packed = NULL;
    uint64_t csize = size;
    uint16_t method = 0;
    if (size > 0) {
      z_stream zs = { 0 };
      if (deflateInit2(&zs, Z_DEFAULT_COMPRESSION, Z_DEFLATED, -15, 8, Z_DEFAULT_STRATEGY) == Z_OK) {
        uLong most = deflateBound(&zs, (uLong)size);
        packed = grab(most);
        zs.next_in = (Bytef *)data; zs.avail_in = (uInt)size; zs.next_out = packed; zs.avail_out = (uInt)most;
        if (deflate(&zs, Z_FINISH) == Z_STREAM_END && zs.total_out < size) { csize = zs.total_out; method = 8; }
        deflateEnd(&zs);
      }
    }
    uint16_t dd, dt;
    ms_dos(e->mtime ? e->mtime : wall_ms(), &dd, &dt);
    uint32_t mode = (e->mode & 07777) | (e->kind == K_DIR ? S_IFDIR : S_IFREG);
    uint8_t lh[30] = { 0 }, ut[9], c[46] = { 0 };
    put16(ut, 0x5455); put16(ut + 2, 5); ut[4] = 1; put32(ut + 5, (uint32_t)((e->mtime ? e->mtime : wall_ms()) / 1000));
    put32(lh, 0x04034b50); put16(lh + 4, 20); put16(lh + 6, ascii(name) ? 0 : 0x800); put16(lh + 8, method);
    put16(lh + 10, dt); put16(lh + 12, dd); put32(lh + 14, crc); put32(lh + 18, (uint32_t)csize); put32(lh + 22, (uint32_t)size);
    put16(lh + 26, (uint32_t)nl); put16(lh + 28, sizeof ut);
    put(lh, 30); put(name, nl); put(ut, sizeof ut);
    put(method ? packed : data, (size_t)csize);
    put32(c, 0x02014b50); put16(c + 4, 3 << 8 | 30); memcpy(c + 6, lh + 4, 26);
    put32(c + 38, mode << 16 | (e->kind == K_DIR ? 0x10 : 0)); put32(c + 42, (uint32_t)here);
    CD_ADD(c, 46); CD_ADD(name, nl); CD_ADD(ut, sizeof ut);
    free(packed); free(name);
  }
  if (!why && (count > 0xFFFF || out.pos > 0xFFFFFFFEull || cd.len > 0xFFFFFFFEull)) why = "it would need Zip64";
  if (!why) {
    uint8_t eocd[22] = { 0 };
    put32(eocd, 0x06054b50); put16(eocd + 8, (uint32_t)count); put16(eocd + 10, (uint32_t)count);
    put32(eocd + 12, (uint32_t)cd.len); put32(eocd + 16, (uint32_t)out.pos); put16(eocd + 20, (uint32_t)A.commentlen);
    put(cd.b, cd.len); put(eocd, 22); put(A.comment, A.commentlen);
  }
  free(cd.b);
  #undef CD_ADD
  return why;
}

/* A tar entry's header as it is to be written: its own, with the name, time and kind it has now. */
static struct archive_entry *header_for(const Entry *e) {
  struct archive_entry *h = e->ae ? archive_entry_clone(e->ae) : archive_entry_new();
  char *name = grab(strlen(e->path) + 3);
  sprintf(name, "%s%s", A.dotslash ? "./" : "", e->path);
  if (e->flags & (F_MEM | F_RENAMED) || !e->ae) archive_entry_update_pathname_utf8(h, name);
  if (e->flags & (F_MEM | F_RETIMED) || !e->ae) archive_entry_set_mtime(h, (time_t)(e->mtime / 1000), (long)(e->mtime % 1000) * 1000000);
  free(name);
  if (e->flags & F_MEM || !e->ae) {
    archive_entry_set_filetype(h, e->kind == K_DIR ? AE_IFDIR : AE_IFREG);
    archive_entry_set_hardlink(h, NULL);
    archive_entry_set_symlink(h, NULL);
    archive_entry_set_perm(h, e->mode & 07777 ? e->mode & 07777 : e->kind == K_DIR ? 0755 : 0644);
    archive_entry_set_size(h, e->kind == K_DIR ? 0 : (la_int64_t)e->size);
  }
  return h;
}

static const char *tar_write(void) {
  struct archive *r = lib_open(0), *w = archive_write_new();
  const char *why = NULL;
  if (!r) { archive_write_free(w); return "the archive could not be read"; }
  int f = A.format;
  if (f == ARCHIVE_FORMAT_TAR_GNUTAR) archive_write_set_format_gnutar(w);
  else if (f == ARCHIVE_FORMAT_TAR_PAX_INTERCHANGE) archive_write_set_format_pax(w);
  else archive_write_set_format_pax_restricted(w);
  if (A.filter == ARCHIVE_FILTER_GZIP) archive_write_add_filter_gzip(w);
  else if (A.filter == ARCHIVE_FILTER_BZIP2) archive_write_add_filter_bzip2(w);
  else if (A.filter == ARCHIVE_FILTER_XZ) { archive_write_add_filter_xz(w); archive_write_set_filter_option(w, "xz", "compression-level", "3"); }
  else archive_write_add_filter_none(w);
  archive_write_set_bytes_in_last_block(w, 1);
  if (archive_write_open_fd(w, out.fd) != ARCHIVE_OK) why = archive_error_string(w);
  long rord = -1;
  static char buf[65536];
  for (long i = 0; i < A.n && !why; i++) {
    Entry *e = A.e[i];
    struct archive_entry *h = header_for(e);
    if (!(e->flags & F_MEM) && e->ord >= 0) {
      /* As it was: its header, and its data copied. */
      while (rord < e->ord) {
        struct archive_entry *ae;
        int k = archive_read_next_header(r, &ae);
        if (k != ARCHIVE_OK && k != ARCHIVE_WARN) { why = "the archive could not be read"; break; }
        rord++;
      }
      if (!why && archive_write_header(w, h) < ARCHIVE_WARN) why = archive_error_string(w);
      if (!why && archive_entry_filetype(h) == AE_IFREG && !archive_entry_hardlink(h))
        for (la_ssize_t k; !why && (k = archive_read_data(r, buf, sizeof buf)) != 0;) {
          if (k < 0) why = archive_error_string(r);
          else if (archive_write_data(w, buf, (size_t)k) < 0) why = archive_error_string(w);
        }
    } else {
      if (archive_write_header(w, h) < ARCHIVE_WARN) why = archive_error_string(w);
      else if (e->kind != K_DIR && e->size && archive_write_data(w, e->data, (size_t)e->size) < 0) why = archive_error_string(w);
    }
    archive_entry_free(h);
  }
  if (archive_write_close(w) != ARCHIVE_OK && !why) why = archive_error_string(w);
  /* (Copied: the error's words outlive the archives.) */
  static char said[300];
  if (why) { snprintf(said, sizeof said, "%s", why); why = said; }
  archive_write_free(w);
  archive_read_free(r);
  if (!why) {
    /* The entries are now those of the new archive, numbered as written. */
    for (long i = 0; i < A.n; i++) {
      Entry *e = A.e[i];
      struct archive_entry *h = header_for(e);
      if (e->flags & F_MEM) { free(e->data); e->data = NULL; }
      if (e->ae) archive_entry_free(e->ae);
      e->ae = h;
      e->ord = i;
      e->flags &= ~(F_MEM | F_RENAMED | F_RETIMED);
    }
  }
  return why;
}

static void reset_zip(void) {
  for (long i = 0; i < A.n; i++) entry_free(A.e[i]);
  A.n = 0;
  free(A.cd); free(A.zips); free(A.comment);
  A.cd = A.comment = NULL; A.zips = NULL; A.commentlen = 0; A.first = 0;
}

/* The changes written: a new archive beside the old, synced, renamed over it. */
static void commit(void) {
  if (!A.changed) return;
  A.changed = 0;
  char tmp[PATH_MAX + 64];
  snprintf(tmp, sizeof tmp, "%s/.%s.%d.archivefs", A.dir, A.leaf, (int)getpid());
  struct stat st;
  int fd = open(tmp, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0644);
  const char *why = fd < 0 ? strerror(errno) : NULL;
  if (!why) {
    if (!fstat(A.fd, &st)) fchmod(fd, st.st_mode & 07777);
    memset(&out, 0, sizeof out);
    out.fd = fd;
    out.buf = grab(1u << 18);
    why = A.zip ? zip_write() : tar_write();
    if (!why && out.len && write_all(fd, out.buf, out.len)) out.bad = 1;
    if (!why && out.bad) why = strerror(errno);
    free(out.buf);
    if (!why && fsync(fd)) why = strerror(errno);
    if (close(fd) && !why) why = strerror(errno);
  }
  /* (What reads the old archive lets go of it before it is replaced.) */
  cur_close();
  inf_end();
  if (!why) {
    close(A.fd);
    A.fd = -1;
    if (rename(tmp, A.path)) why = strerror(errno);
    A.fd = open(A.path, O_RDONLY | O_CLOEXEC);
    if (A.fd < 0) { fprintf(stderr, "archivefs: %s: cannot be read again (%s)\n", A.leaf, strerror(errno)); exit(1); }
    if (!fstat(A.fd, &st)) A.fsize = (uint64_t)st.st_size;
    if (!why && A.zip) { reset_zip(); if (zip_index() != 1) { fprintf(stderr, "archivefs: %s: written, and now cannot be read\n", A.leaf); exit(1); } }
  }
  if (why) {
    if (fd >= 0) unlink(tmp);
    A.failed = 1;
    fprintf(stderr, "archivefs: %s: the changes could not be written (%s): they are kept here until it ends, and lost then\n", A.leaf, why);
  } else if (A.verbose) fprintf(stderr, "archivefs: %s: written\n", A.leaf);
}

/* ---- Answering ServedFS --------------------------------------------------------------------------------------- */

static int served = -1;

static void send_msg(uint8_t status, const void *rest, size_t n) {
  uint8_t head[5];
  put32(head, (uint32_t)(n + 1));
  head[4] = status;
  if (write_all(served, head, 5) || (n && write_all(served, rest, n))) { close(served); served = -1; }
}

static uint64_t shown_mtime(const Entry *e) { return e && e->mtime ? e->mtime : A.when; }

typedef struct { const char *name; size_t len; long at; int kind; } Child;
static int by_child(const void *x, const void *y) {
  const Child *a = x, *b = y;
  size_t n = a->len < b->len ? a->len : b->len;
  int c = memcmp(a->name, b->name, n);
  if (c) return c;
  if (a->len != b->len) return a->len < b->len ? -1 : 1;
  return a->at < b->at ? -1 : a->at > b->at;
}

static void answer_list(const char *path) {
  Entry *x;
  int k = what(path, &x);
  if (k != K_DIR) { send_msg(k ? ST_NOTDIR : ST_NOENT, 0, 0); return; }
  Child *c = grab((size_t)(A.n ? A.n : 1) * sizeof *c);
  long n = 0;
  size_t l = strlen(path);
  for (long i = 0; i < A.n; i++) {
    const Entry *e = A.e[i];
    if ((e->flags & F_HIDDEN) || !under(e->path, path)) continue;
    const char *rest = e->path + (l ? l + 1 : 0);
    size_t len = strcspn(rest, "/");
    c[n++] = (Child){ rest, len, i, rest[len] ? K_DIR : e->kind };
  }
  qsort(c, (size_t)n, sizeof *c, by_child);
  size_t cap = 4096, o = 0;
  uint8_t *outb = grab(cap);
  for (long i = 0; i < n;) {
    /* One name: a directory if any says so (with its own entry's time, if it has one), else the last file of it. */
    long j = i, file = -1, dir = -1;
    int kind = K_FILE;
    for (; j < n && c[j].len == c[i].len && !memcmp(c[j].name, c[i].name, c[i].len); j++) {
      if (c[j].kind == K_DIR) { kind = K_DIR; if (!c[j].name[c[j].len] && A.e[c[j].at]->kind == K_DIR) dir = c[j].at; }
      else file = c[j].at;
    }
    const Entry *e = kind == K_DIR ? (dir >= 0 ? A.e[dir] : NULL) : A.e[file];
    if (o + 19 + c[i].len > cap) { cap = (o + 19 + c[i].len) * 2; outb = realloc(outb, cap); if (!outb) exit(1); }
    outb[o] = (uint8_t)kind;
    put64(outb + o + 1, kind == K_DIR ? 0 : e->size);
    put64(outb + o + 9, shown_mtime(e));
    put16(outb + o + 17, (uint32_t)c[i].len);
    memcpy(outb + o + 19, c[i].name, c[i].len);
    o += 19 + c[i].len;
    i = j;
  }
  send_msg(ST_OK, outb, o);
  free(outb);
  free(c);
}

static void answer(const uint8_t *q, uint32_t n) {
  if (!n) return;
  uint8_t op = q[0];
  const uint8_t *p = q + 1, *data = NULL;
  uint32_t pn = n - 1, want = 0, dn = 0;
  uint64_t off = 0;
  if (op == 'R') { if (pn < 12) { send_msg(ST_IO, 0, 0); return; } off = le64(p); want = le32(p + 8); p += 12; pn -= 12; }
  if (op == 'T' || op == 'W') { if (pn < 8) { send_msg(ST_INVAL, 0, 0); return; } off = le64(p); p += 8; pn -= 8; }
  if (op == 'W' || op == 'N') {
    uint32_t l;
    if (pn < 4 || (l = le32(p)) > pn - 4) { send_msg(ST_INVAL, 0, 0); return; }
    data = p + 4 + l; dn = pn - 4 - l; p += 4; pn = l;
  }
  char *path = grab(pn + 1);
  memcpy(path, p, pn);
  /* (A path ServedFS gives is within the tree already; one that is not cannot be in it.) */
  char *clean = tree_path(path);
  free(path);
  if (!clean) { send_msg(ST_NOENT, 0, 0); return; }
  int writes = op == 'W' || op == 'D' || op == 'M' || op == 'N' || op == 'T';
  if (writes && !A.writable) { send_msg(ST_ROFS, 0, 0); free(clean); return; }
  if (op == 'S') {
    Entry *x;
    int k = what(clean, &x);
    if (!k) send_msg(ST_NOENT, 0, 0);
    else {
      uint8_t r[17];
      r[0] = (uint8_t)k;
      put64(r + 1, k == K_FILE ? x->size : 0);
      put64(r + 9, shown_mtime(x));
      send_msg(ST_OK, r, sizeof r);
    }
  } else if (op == 'L') answer_list(clean);
  else if (op == 'R') {
    Entry *x;
    int k = what(clean, &x);
    static uint8_t *buf;
    if (!buf) buf = grab(PIECE);
    if (want > PIECE) want = PIECE;
    long got = k == K_FILE ? read_entry(x, off, want, buf) : k ? -ST_ISDIR : -ST_NOENT;
    if (got < 0) send_msg((uint8_t)-got, 0, 0); else send_msg(ST_OK, buf, (size_t)got);
  } else if (op == 'W') send_msg((uint8_t)change_write(clean, data, dn, off), 0, 0);
  else if (op == 'D') send_msg((uint8_t)change_delete(clean), 0, 0);
  else if (op == 'M') send_msg((uint8_t)change_mkdir(clean), 0, 0);
  else if (op == 'T') send_msg((uint8_t)change_time(clean, off), 0, 0);
  else if (op == 'N') {
    char *to0 = grab(dn + 1);
    memcpy(to0, data, dn);
    char *to = tree_path(to0);
    free(to0);
    send_msg(to ? (uint8_t)change_rename(clean, to) : ST_INVAL, 0, 0);
    free(to);
  } else send_msg(ST_IO, 0, 0);
  free(clean);
}

/* ---- Talking to the system ------------------------------------------------------------------------------------ */

static void abstract_name(struct sockaddr_un *a, socklen_t *len, const char *name) {
  memset(a, 0, sizeof *a);
  a->sun_family = AF_UNIX;
  size_t n = strlen(name);
  if (n > sizeof a->sun_path - 2) n = sizeof a->sun_path - 2;
  memcpy(a->sun_path + 1, name, n);
  *len = (socklen_t)(offsetof(struct sockaddr_un, sun_path) + 1 + n);
}

static int connect_to(const char *name) {
  struct sockaddr_un a;
  socklen_t len;
  abstract_name(&a, &len, name);
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd >= 0 && connect(fd, (struct sockaddr *)&a, len)) { close(fd); fd = -1; }
  return fd;
}

/* A line read, waiting at most `ms`: its length, or -1. */
static int read_line(int fd, char *buf, size_t size, int ms) {
  size_t got = 0;
  double until = now_ms() + ms;
  while (got < size - 1) {
    struct pollfd pf = { fd, POLLIN, 0 };
    int left = (int)(until - now_ms());
    if (left <= 0 || poll(&pf, 1, left) <= 0) break;
    ssize_t k = read(fd, buf + got, size - 1 - got);
    if (k <= 0) break;
    got += (size_t)k;
    if (memchr(buf, '\n', got)) break;
  }
  buf[got] = 0;
  char *nl = strchr(buf, '\n');
  if (nl) *nl = 0;
  return got ? (int)strlen(buf) : -1;
}

/* A `filer` command over the Filer's socket: with `wait`, its answer (NULL: ok, else why not); without, the socket,
   whose answer comes later, in `*pending`. */
static const char *filer(const char *line, int wait, int *pending) {
  static char said[512];
  int fd = connect_to(FILER);
  if (fd < 0) return "the Filer is not running";
  if (write_all(fd, line, strlen(line))) { close(fd); return "the Filer did not listen"; }
  if (!wait) { *pending = fd; return NULL; }
  int k = read_line(fd, said, sizeof said, 3000);
  close(fd);
  if (k < 0) return "the Filer did not answer";
  return strncmp(said, "ok", 2) ? (strncmp(said, "error ", 6) ? said : said + 6) : NULL;
}

/* Runs one of OSSys's *commands: its code, and what it printed in `said`; -1 if it could not be run. */
static int star_command(const char *line, char *said, size_t size) {
  static ossys_handle modules;
  int p[2];
  said[0] = 0;
  if ((!modules && ossys_lookup(OSSYS_KERNEL_MODULES, &modules) != 0) || pipe(p)) { snprintf(said, size, "%s", ossys_error()); return -1; }
  int32_t code = -1;
  ossys_kernel_error_t kerr;
  int r = ossys_kernel_modules_run_command(modules, line, (ossys_handle)ossys_fd_handle(p[1]), &code, &kerr);
  close(p[1]);
  size_t got = 0;
  for (ssize_t k; got < size - 1 && (k = read(p[0], said + got, size - 1 - got)) > 0;) got += (size_t)k;
  close(p[0]);
  said[got] = 0;
  if (r) { snprintf(said, size, "%s", kerr == OSSYS_KERNEL_ERROR_NOT_FOUND ? "ServedFS is not loaded" : "*servefs could not be run"); return -1; }
  return code;
}

static volatile sig_atomic_t stop;
static void on_stop(int sig) { (void)sig; stop = 1; }

/* The archive's own program is running already: asked where its tree is, or to end. */
static int ask_running(const char *word, int open, int quiet) {
  int fd = connect_to(A.sock);
  char line[PATH_MAX + 32];
  if (fd < 0) { if (!quiet) fprintf(stderr, "archivefs: %s is not being served\n", A.path); return 1; }
  snprintf(line, sizeof line, "%s\n", word);
  int k = write_all(fd, line, strlen(line)) ? -1 : read_line(fd, line, sizeof line, 60000);
  close(fd);
  if (k < 0) { fprintf(stderr, "archivefs: the program serving %s did not answer\n", A.path); return 1; }
  if (!strcmp(word, "end")) return 0;
  if (!open) { printf("%s\n", line); return 0; }
  char cmd[PATH_MAX + 32];
  snprintf(cmd, sizeof cmd, "-\topen\t%s\n", line);
  const char *why = filer(cmd, 1, NULL);
  if (why) { fprintf(stderr, "archivefs: %s cannot be shown: %s\n", line, why); return 1; }
  return 0;
}

/* The archive opened and its list read (no file's data): 0, or 1 having said why not. */
static int load(void) {
  struct stat st;
  A.fd = open(A.path, O_RDONLY | O_CLOEXEC);
  if (A.fd < 0 || fstat(A.fd, &st)) { fprintf(stderr, "archivefs: %s: %s\n", A.path, strerror(errno)); return 1; }
  if (!S_ISREG(st.st_mode)) { fprintf(stderr, "archivefs: %s is not a file\n", A.path); return 1; }
  A.fsize = (uint64_t)st.st_size;
  A.when = (uint64_t)st.st_mtim.tv_sec * 1000 + (uint64_t)st.st_mtim.tv_nsec / 1000000;
  uint8_t head[4] = { 0 };
  size_t ll = strlen(A.leaf);
  int named = ll > 4 && !strcasecmp(A.leaf + ll - 4, ".zip");
  int looks = !pread_all(A.fd, head, 4, 0) && head[0] == 'P' && head[1] == 'K' && ((head[2] == 3 && head[3] == 4) || (head[2] == 5 && head[3] == 6));
  int z = looks || named ? zip_index() : 0;
  if (z < 0) { fprintf(stderr, "archivefs: %s: its zip directory is damaged\n", A.leaf); return 1; }
  if (!z && lib_index()) return 1;
  return 0;
}

/* ---- Extracting ------------------------------------------------------------------------------------------- */

static int x_bad;
static void x_say(const char *path, const char *why) { fprintf(stderr, "archivefs: %s: %s: %s\n", A.leaf, path, why); x_bad = 1; }

/* A path in `dir` not taken: `base`, else "base (2)", "base (3)"... */
static int x_free_name(char *out, size_t size, const char *dir, const char *base) {
  struct stat st;
  const char *d = strcmp(dir, "/") ? dir : "";
  for (int n = 1; n < 10000; n++) {
    if (n == 1) snprintf(out, size, "%s/%s", d, base); else snprintf(out, size, "%s/%s (%d)", d, base, n);
    if (lstat(out, &st) && errno == ENOENT) return 0;
  }
  return -1;
}

/* The directories leading to a path in the destination made (the last too, with `all`); none may be a link or
   anything but a directory. 0, or -1 having said why. */
static int x_dirs(const char *dest, const char *path, int all) {
  char full[PATH_MAX];
  struct stat st;
  size_t dl = strlen(dest);
  if (dl + 1 + strlen(path) >= sizeof full) { x_say(path, "its name is too long"); return -1; }
  memcpy(full, dest, dl);
  for (const char *p = path; *p;) {
    size_t k = strcspn(p, "/");
    if (!p[k] && !all) break;
    full[dl] = '/';
    memcpy(full + dl + 1, p, k);
    dl += 1 + k;
    full[dl] = 0;
    if (lstat(full, &st)) {
      if (errno != ENOENT || mkdir(full, 0755)) { x_say(path, strerror(errno)); return -1; }
    } else if (S_ISLNK(st.st_mode)) { x_say(path, "it would be made through a link: skipped"); return -1; }
    else if (!S_ISDIR(st.st_mode)) { x_say(path, "something that is not a directory is in its way: skipped"); return -1; }
    p += k + (p[k] == '/');
  }
  return 0;
}

/* A symbolic link's target kept inside: relative, ".." only at its start and no higher than the link's directory. */
static int x_link_inside(const char *path, const char *target) {
  if (!*target || *target == '/') return 0;
  int depth = 0, names = 0;
  for (const char *c = path; *c; c++) depth += *c == '/';
  for (const char *p = target; *p;) {
    size_t k = strcspn(p, "/");
    if (k == 2 && p[0] == '.' && p[1] == '.') { if (names || --depth < 0) return 0; }
    else if (k && !(k == 1 && p[0] == '.')) names++;
    p += k + (p[k] == '/');
  }
  return 1;
}

static void x_times(const char *full, uint64_t ms, int nofollow) {
  if (!ms) return;
  struct timespec ts[2] = { { (time_t)(ms / 1000), (long)(ms % 1000) * 1000000 }, { (time_t)(ms / 1000), (long)(ms % 1000) * 1000000 } };
  utimensat(AT_FDCWD, full, ts, nofollow ? AT_SYMLINK_NOFOLLOW : 0);
}

/* One file's data streamed out. */
static void x_file(const char *dest, const char *name, Entry *e) {
  static uint8_t *buf;
  if (!buf) buf = grab(PIECE);
  char full[PATH_MAX];
  snprintf(full, sizeof full, "%s/%s", dest, name);
  int fd = open(full, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
  if (fd < 0) { x_say(e->path, errno == EEXIST ? "something of its name is there already: left as it is" : strerror(errno)); return; }
  uint64_t off = 0;
  for (;;) {
    long k = read_entry(e, off, PIECE, buf);
    if (k < 0) { x_say(e->path, k == -ST_ACCESS ? "encrypted: skipped" : "cannot be read: what was read of it is there"); break; }
    if (!k) break;
    if (write_all(fd, buf, (size_t)k)) { x_say(e->path, strerror(errno)); break; }
    off += (uint64_t)k;
  }
  fchmod(fd, e->mode & 0777);
  close(fd);
  x_times(full, e->mtime ? e->mtime : A.when, 0);
}

static int x_extract(const char *given, int fresh, int show) {
  /* (A program serving the archive writes what it has not yet written first.) */
  int s = connect_to(A.sock);
  if (s >= 0) {
    char line[64];
    int k = write_all(s, "write\n", 6) ? -1 : read_line(s, line, sizeof line, 60000);
    close(s);
    if (k < 0) { fprintf(stderr, "archivefs: the program serving %s did not answer\n", A.path); return 1; }
    if (strcmp(line, "ok")) { fprintf(stderr, "archivefs: %s: the changes made in it could not be written; extracted as it is\n", A.leaf); x_bad = 1; }
  }
  if (load()) return 1;
  int raw = !A.zip && A.format == ARCHIVE_FORMAT_RAW;
  char dest[PATH_MAX], shown[PATH_MAX], made[PATH_MAX] = "";
  if (given && fresh) {
    /* (-N: the path itself made, under the next name free in its directory.) */
    char *g = keep(given), *slash, in[PATH_MAX];
    for (size_t l = strlen(g); l > 1 && g[l - 1] == '/'; l--) g[l - 1] = 0;
    slash = strrchr(g, '/');
    const char *leaf = slash ? slash + 1 : g;
    if (slash == g) snprintf(in, sizeof in, "/"); else if (slash) snprintf(in, sizeof in, "%.*s", (int)(slash - g), g); else snprintf(in, sizeof in, ".");
    if (!*leaf || !strcmp(leaf, ".") || !strcmp(leaf, "..")) { fprintf(stderr, "archivefs: %s: not a name to extract to\n", given); return 1; }
    if (!realpath(in, dest)) { fprintf(stderr, "archivefs: %s: %s\n", in, strerror(errno)); return 1; }
    if (x_free_name(made, sizeof made, dest, leaf)) { fprintf(stderr, "archivefs: %s: no name is free for it\n", given); return 1; }
    free(g);
  } else if (given) {
    if (mkdir(given, 0755) && errno != EEXIST) { fprintf(stderr, "archivefs: %s: %s\n", given, strerror(errno)); return 1; }
    if (!realpath(given, dest)) { fprintf(stderr, "archivefs: %s: %s\n", given, strerror(errno)); return 1; }
  } else snprintf(dest, sizeof dest, "%s", A.dir);
  snprintf(shown, sizeof shown, "%s", dest);
  if (raw) {
    /* A single compressed file: the one file, beside the archive (or in DIR). */
    Entry *e = A.n ? A.e[0] : NULL;
    char out[PATH_MAX];
    if (!e) return 1;
    if (*made) snprintf(out, sizeof out, "%s", made);
    else if (given) snprintf(out, sizeof out, "%s/%s", dest, e->path);
    else if (x_free_name(out, sizeof out, dest, e->path)) { fprintf(stderr, "archivefs: %s: no name is free for it\n", A.leaf); return 1; }
    const char *slash = strrchr(out, '/');
    char d[PATH_MAX];
    snprintf(d, sizeof d, "%.*s", (int)(slash - out), out);
    x_file(*d ? d : "/", slash + 1, e);
    if (A.verbose || !show) printf("%s\n", out);
    /* (Nothing to show: the file is in a directory that is shown already, or not wanted.) */
    show = 0;
  } else {
    if (*made) {
      if (mkdir(made, 0755)) { fprintf(stderr, "archivefs: %s: %s\n", made, strerror(errno)); return 1; }
      snprintf(dest, sizeof dest, "%s", made);
      snprintf(shown, sizeof shown, "%s", dest);
    } else if (!given) {
      /* Named as the archive without its extension (both of ".tar.gz" and the like). */
      char base[NAME_MAX + 1];
      snprintf(base, sizeof base, "%s", A.leaf);
      char *dot = strrchr(base, '.');
      if (dot && dot != base) {
        *dot = 0;
        char *tar = strrchr(base, '.');
        if (tar && tar != base && !strcasecmp(tar, ".tar")) *tar = 0;
      }
      if (x_free_name(dest, sizeof dest, A.dir, base) || mkdir(dest, 0755)) { fprintf(stderr, "archivefs: %s: no directory can be made for it (%s)\n", A.leaf, strerror(errno)); return 1; }
      snprintf(shown, sizeof shown, "%s", dest);
    }
    long *links = grab((size_t)(A.n ? A.n : 1) * sizeof *links), *dirs = grab((size_t)(A.n ? A.n : 1) * sizeof *dirs);
    long nl = 0, nd = 0;
    for (long i = 0; i < A.n; i++) {
      Entry *e = A.e[i];
      if (e->flags & F_CLIMBS) { fprintf(stderr, "archivefs: %s: a name that climbs out of it: skipped\n", A.leaf); x_bad = 1; continue; }
      if (e->flags & F_HIDDEN) continue;
      mode_t type = e->ae ? archive_entry_filetype(e->ae) : 0;
      if (e->kind == K_DIR) { if (!x_dirs(dest, e->path, 1)) dirs[nd++] = i; continue; }
      if (e->flags & F_ENCRYPTED) { x_say(e->path, "encrypted: skipped"); continue; }
      if (e->text || (e->z && (e->mode & S_IFMT) == S_IFLNK)) { links[nl++] = i; continue; }
      if (type && type != AE_IFREG && !(e->flags & F_LINKED)) { x_say(e->path, "not a file, a directory or a link: skipped"); continue; }
      if (x_dirs(dest, e->path, 0)) continue;
      x_file(dest, e->path, e);
    }
    /* Links last, so that nothing is made through one. */
    for (long j = 0; j < nl; j++) {
      Entry *e = A.e[links[j]];
      char target[PATH_MAX], full[PATH_MAX];
      if (e->text) snprintf(target, sizeof target, "%s", e->text);
      else {
        long k = e->size < sizeof target ? read_entry(e, 0, (uint32_t)e->size, (uint8_t *)target) : -1;
        if (k < 0) { x_say(e->path, "its link cannot be read: skipped"); continue; }
        target[k] = 0;
      }
      if (!x_link_inside(e->path, target)) { x_say(e->path, "a link to somewhere outside: skipped"); continue; }
      if (x_dirs(dest, e->path, 0)) continue;
      snprintf(full, sizeof full, "%s/%s", dest, e->path);
      if (symlink(target, full)) { x_say(e->path, errno == EEXIST ? "something of its name is there already: left as it is" : strerror(errno)); continue; }
      x_times(full, e->mtime, 1);
    }
    /* Directories' modes and times last, the deepest first. */
    for (long j = nd - 1; j >= 0; j--) {
      Entry *e = A.e[dirs[j]];
      char full[PATH_MAX];
      snprintf(full, sizeof full, "%s/%s", dest, e->path);
      chmod(full, (e->mode & 0777) | 0700);
      x_times(full, e->mtime, 0);
    }
    free(links); free(dirs);
    if (A.verbose || !show) printf("%s\n", dest);
  }
  if (show) {
    char line[PATH_MAX + 16];
    snprintf(line, sizeof line, "-\topen\t%s\n", shown);
    const char *why = filer(line, 1, NULL);
    if (why) fprintf(stderr, "archivefs: %s cannot be shown: %s\n", shown, why);
  }
  return x_bad;
}

int main(int argc, char **argv) {
  int noview = 0, end = 0, extract = 0, show = 0, fresh = 0, opt;
  while ((opt = getopt(argc, argv, "nuvxoN")) != -1) {
    if (opt == 'n') noview = 1; else if (opt == 'u') end = 1; else if (opt == 'v') A.verbose = 1;
    else if (opt == 'x') extract = 1; else if (opt == 'o') show = 1; else if (opt == 'N') fresh = 1;
    else { fprintf(stderr, "usage: archivefs [-n] [-v] ARCHIVE | archivefs -u ARCHIVE | archivefs -x [-o] [-N] ARCHIVE [DIR]\n"); return 2; }
  }
  /* (Names are UTF-8, as OSSys's are.) */
  setlocale(LC_CTYPE, "C.UTF-8");
  if ((optind != argc - 1 && !(extract && optind == argc - 2)) || (fresh && optind != argc - 2)) {
    printf("archivefs: opens an archive (zip, tar, tar.gz, tar.bz2, tar.xz, 7z, iso, cpio...) as a directory.\n"
           "Double-click one in the Filer to open it; what is changed there goes into the archive.\n"
           "  archivefs [-n] [-v] ARCHIVE    serve it and show it (-n: say where it is, show nothing)\n"
           "  archivefs -u ARCHIVE           write its changes and stop serving it\n"
           "  archivefs -x [-o] ARCHIVE [DIR]  extract it: into DIR, or a new directory beside it named as it\n"
           "                                 without its extension (-o: show that in a viewer)\n"
           "  archivefs -x -N [-o] ARCHIVE PATH  extract it to the new directory PATH (\"PATH (2)\" if taken)\n");
    return optind == argc ? 0 : 2;
  }
  if (!realpath(argv[optind], A.path)) { fprintf(stderr, "archivefs: %s: %s\n", argv[optind], strerror(errno)); return 1; }
  const char *slash = strrchr(A.path, '/');
  snprintf(A.leaf, sizeof A.leaf, "%s", slash + 1);
  snprintf(A.dir, sizeof A.dir, "%.*s", (int)(slash > A.path ? slash - A.path : 1), A.path);
  /* The archive's program is found by an abstract socket named from its real path. */
  uint64_t h = 0xcbf29ce484222325ull;
  for (const char *c = A.path; *c; c++) h = (h ^ (uint8_t)*c) * 0x100000001b3ull;
  snprintf(A.sock, sizeof A.sock, "archivefs-%016llx", (unsigned long long)h);
  if (end) return ask_running("end", 0, 0);
  if (extract) return x_extract(optind == argc - 2 ? argv[optind + 1] : NULL, fresh, show);

  int listener = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  struct sockaddr_un addr;
  socklen_t alen;
  abstract_name(&addr, &alen, A.sock);
  if (listener < 0 || bind(listener, (struct sockaddr *)&addr, alen) || listen(listener, 8)) {
    if (errno == EADDRINUSE) return ask_running("where", !noview, 0);
    fprintf(stderr, "archivefs: no socket (%s)\n", strerror(errno));
    return 1;
  }

  if (load()) return 1;
  A.writable = !A.readonly && !access(A.path, W_OK) && !access(A.dir, W_OK);
  if (A.verbose) fprintf(stderr, "archivefs: %s: %ld entries, %s\n", A.leaf, A.n, A.writable ? "writable" : A.readonly ? A.readonly : "the file cannot be written");

  /* Mounted by ServedFS, whose connection then waits to be taken. */
  char name[NAME_MAX + 1], said[PATH_MAX + 256], line[PATH_MAX * 2 + 128];
  snprintf(name, sizeof name, "%s", A.leaf);
  for (char *c = name; *c; c++) if (*c == '"' || *c == '\n' || *c == '\r') *c = '_';
  snprintf(line, sizeof line, "servefs @%s \"%s\"%s", A.sock, name, A.writable ? " -rw" : "");
  int code = star_command(line, said, sizeof said);
  if (code != 0 || said[0] != '/') {
    size_t sl = strlen(said);
    while (sl && said[sl - 1] == '\n') said[--sl] = 0;
    fprintf(stderr, "archivefs: %s cannot be served: %s\n", A.leaf, !strncmp(said, "servefs: ", 9) ? said + 9 : *said ? said : "ServedFS did not say why");
    return 1;
  }
  served = accept4(listener, NULL, NULL, SOCK_CLOEXEC);
  if (served < 0) { fprintf(stderr, "archivefs: ServedFS did not connect (%s)\n", strerror(errno)); return 1; }
  snprintf(A.mount, sizeof A.mount, "%.*s", (int)strcspn(said, "\n"), said);
  signal(SIGPIPE, SIG_IGN);
  signal(SIGTERM, on_stop);
  signal(SIGINT, on_stop);
  signal(SIGHUP, on_stop);

  /* Shown in a viewer of the Filer, titled as the archive is; the Filer then says when viewers come and go. */
  int pending = -1, registered = 0, viewed = 0;
  if (noview) { printf("%s\n", A.mount); fflush(stdout); }
  else {
    snprintf(line, sizeof line, "-\tserved\t%s\t%s\t@%s\n", A.mount, A.path, A.sock);
    const char *why = filer(line, 1, NULL);
    registered = !why;
    snprintf(line, sizeof line, "-\topen\t%s\n", A.mount);
    if (!why) why = filer(line, 0, &pending);
    if (why) fprintf(stderr, "archivefs: %s cannot be shown: %s\n", A.leaf, why);
  }

  uint8_t *buf = grab(65536);
  size_t cap = 65536, len = 0;
  double asked = now_ms();
  while (!stop && served >= 0) {
    struct pollfd pf[3] = { { served, POLLIN, 0 }, { listener, POLLIN, 0 }, { pending, POLLIN, 0 } };
    double t = now_ms();
    int wait = -1;
    if (A.changed) wait = (int)(A.changed + SETTLE_MS - t) > 0 ? (int)(A.changed + SETTLE_MS - t) : 0;
    if (!noview && !viewed) { int idle = (int)(asked + IDLE_MS - t); if (idle < 0) idle = 0; if (wait < 0 || idle < wait) wait = idle; }
    int ready = poll(pf, pending >= 0 ? 3 : 2, wait);
    if (ready < 0 && errno != EINTR) break;
    t = now_ms();
    if (A.changed && t >= A.changed + SETTLE_MS) commit();
    if (ready <= 0) { if (!noview && !viewed && t >= asked + IDLE_MS) break; continue; }
    if (pf[0].revents) {
      if (len + 65536 > cap) { cap *= 2; buf = realloc(buf, cap); if (!buf) return 1; }
      ssize_t k = read(served, buf + len, cap - len);
      if (k <= 0) { if (k < 0 && errno == EINTR) continue; break; }
      len += (size_t)k;
      size_t at = 0;
      while (len - at >= 4) {
        uint32_t n = le32(buf + at);
        if (len - at - 4 < n) { if (4 + (size_t)n > cap) { cap = 4 + (size_t)n + 65536; buf = realloc(buf, cap); if (!buf) return 1; } break; }
        answer(buf + at + 4, n);
        at += 4 + (size_t)n;
      }
      memmove(buf, buf + at, len - at);
      len -= at;
      asked = t;
    }
    if (pf[1].revents) {
      /* Another archivefs for this archive (where, end), or the Filer (viewed, unviewed). */
      int c = accept4(listener, NULL, NULL, SOCK_CLOEXEC);
      char word[64];
      if (c >= 0 && read_line(c, word, sizeof word, 1000) >= 0) {
        if (!strcmp(word, "where")) { snprintf(line, sizeof line, "%s\n", A.mount); write_all(c, line, strlen(line)); asked = t; }
        else if (!strcmp(word, "viewed")) viewed = 1;
        else if (!strcmp(word, "unviewed")) { viewed = 0; asked = t; }
        else if (!strcmp(word, "end")) { commit(); write_all(c, "ok\n", 3); stop = 1; }
        /* (Before the archive is read by another program, as -x does.) */
        else if (!strcmp(word, "write")) { commit(); write_all(c, A.failed ? "failed\n" : "ok\n", A.failed ? 7 : 3); asked = t; }
      }
      if (c >= 0) close(c);
    }
    if (pending >= 0 && pf[2].revents) {
      char reply[512];
      if (read_line(pending, reply, sizeof reply, 100) >= 0 && strncmp(reply, "ok", 2)) fprintf(stderr, "archivefs: %s cannot be shown: %s\n", A.leaf, !strncmp(reply, "error ", 6) ? reply + 6 : reply);
      close(pending);
      pending = -1;
    }
  }
  commit();
  if (registered) { snprintf(line, sizeof line, "-\tunserved\t%s\n", A.mount); filer(line, 1, NULL); }
  if (served >= 0) close(served);
  return A.failed;
}
