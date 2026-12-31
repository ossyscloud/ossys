/* Suspended sessions. A session is kept in /home/!Boot/snapshots, a directory named as the session, so
   it lives wherever /home is kept (Dropbox, a host folder) and goes with the account from one browser to another:
     session.json  format 2 (1 is read too): what the page said of it (name, time, uid, the kernel's version, the build,
                   the image, "system": the version and build of OSSys, what was running in words, the "resume" lines,
                   the windows' layout and terminals' text, "exact": the Terminal windows' shells frozen exactly, "top":
                   the highest pid among them), with "config" (what of the system differed from the system as boot and
                   /home/!Boot left it), "volumes" (the memory volumes kept) and "left" (what in them was left out);
     files         the memory volumes' files (the MemFS volumes mounted: /tmp, /run, and /home's own while it was moved to
                   /home/.unsaved), in the archive described below, sealed as `processes` is (since 22 Dec 2026, OSSys
                   1.4): this program writes the archive into a pipe the Wimp hands it, and the Wimp seals what
                   comes into the snapshot's directory, and at a resume opens it whole and hands it back through
                   another (sealing(): the key never reaches a process; never through a file, ADR 0116, since /tmp
                   is confined programs' to read and write, and they run on through a checkpoint). An archive
                   kept unsealed, by an earlier OSSys, is refused. With no key there is none (never the files unsealed): session.json says "files": false, and a resume puts
                   nothing back for them, whole;
     processes     the Terminal windows' shells and what ran in them, frozen, sealed under the account's
                   key: written by the Wimp, read by it when the Terminal asks (resume-terminals), never by this program
                   (but for one byte at a resume, which has it fetched from the user's storage first).
   Every read and write of a snapshot's files but `processes` is in this file.

   Suspending: the Wimp asks the programs, the page lays out the windows, and the Wimp hands this program the snapshot
   as the unstored option "system.suspend" (session_suspend). The files are written (the page told how far, "writing
   <done> <total>"), then waited for until they are stored (fsync: with Dropbox, until uploaded, the page showing that
   meanwhile: "system.suspend-state" "uploading"), and the Wimp is told "done", or "failed <why>", in which case nothing
   ends.

   Starting: once /home is connected and its !Boot has been acted on (home.c), and before its !Run, the sessions kept are
   told to the page, which offers them on a card of its own, over the desktop before it is first shown where it knew
   sessions might be kept (session_offer): Resume, Delete, New session. With none
   kept the cost is reading one directory. Never under ?noboot (home.c does not get here), ?shell, nor a second time in a session (a Filer started
   again). The stored option START_OPTION (Configure's Checkpointing, kept in Boot.json, so known here in any browser)
   may instead name a session to resume without the chooser, or say that none is offered (see session_offer).
   Resume puts the files back at once; once !Run has been acted on (session_booted) the configuration is put back
   as far as it can be, the page is given the layout, and the programs are started again; what could not be put
   back is said in a box. The snapshot is deleted ten seconds later (a resume that fails before then leaves it, and so does
   one of which something did not come back: keep_session).

   Exactly: a session whose `processes` was made by this version and build of OSSys has its Terminal
   windows' shells made again as they were before anything is started again: the Terminal is offered `processes` (and
   asks the Wimp to thaw them), and this program waits for the Wimp's word of each (the option
   "system.resumed-terminals", at most RESUME_WAIT_MS; of the desktop programs, "system.resumed-programs"), then starts
   again only what did not come back, saying what and why. One made by another version or build resumes as files and
   windows only, the chooser saying so. Every session starts its programs from a pid of its own (session_pids), and a
   resumed one above the pids it froze, so that those are free. While sessions with `processes` are kept, the page is told ("system.exact-sessions").

   Taken: /home may be in Dropbox, seen by two browsers at once. Resume first writes the marker "taken" in the snapshot's
   directory ("<seconds since the epoch> <a random token of this resume>\n"), stored as session.json is (fsync), and
   reads it back, going on only if the token is its own. Dropbox gives no atomic create, so two browsers choosing within
   the same moment may both go on: this narrows the window, it does not close it. The chooser shows a session with a
   marker as being resumed elsewhere, and Resume on one that has a marker when it is pressed has the page ask first: a resume that failed before the snapshot's deletion
   leaves its marker, and the session must stay usable. A resume that fails before the programs are started removes
   its own marker if it can; a suspend under the name replaces it, marker included.

   The archive: "OSSYS-FILES 1\n", then for each volume "v <length>\n<mount point>", then its entries, then "e\n". An
   entry is a line "<kind> <mode, octal> <mtime s> <mtime ns> <size> <path length> <target length>\n", the path within
   the volume and the target (a link's text; a hard link's first path), and for a file its pieces, each
   "@<offset> <length>\n<bytes>", ended by "@-\n": blocks of zeros are not written, so a sparse file stays sparse.
   Kinds: d directory, f file, l symbolic link, h a further name of a file. Sockets, named pipes and devices are left
   out and counted. Putting back merges: what is already there (made since boot) stays. An archive with a name outside
   its volume (absolute, or with a ".." part), or one to be put back under a link, is refused there, and no file is
   written through a link (O_NOFOLLOW): what this program wrote has none of these.

   Unchanged: a checkpoint (the Wimp says "checkpoint": true; never a suspend) under the name this program last kept a
   session as, whose files are still as it kept them, writes nothing that is the same: `files` only if the archive
   differs by a byte, session.json only then or if it differs other than in its time; the Wimp does the same for
   `processes`. What was kept is known only while this program runs: the first after a start, a resume or a rename
   writes everything.

   Beside: a keeping writes each part that changed beside the last session's (files.new and session.json.new here,
   stored before going on; processes.new by the Wimp, before this program is asked), and only then puts them in place:
   the old session.json goes, files.new and processes.new take their places, the marker goes, and session.json.new
   takes its own last. session.json.new is written once every other part is stored, so while there is none the last
   session is whole; once there is one the new session is, each of its parts beside or in its place already, and
   settle() puts the rest in place at the next keeping or listing. (Whether the old session.json is still there says
   nothing: to Dropbox a move goes at once and a delete a second later, so the parts moved first may be the new ones
   beside the old session.json.) So a tab lost at any moment leaves one session to resume, the last or the new. A
   keeping that changed only `processes`, or only the details, puts it in place alone; one that changed both writes
   session.json too, as they name each other. The cost: the moves (a request each to Dropbox; nothing more is written), and the old parts kept
   until the new are stored. */
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <ftw.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/random.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#include "filer.h"

#define SNAPSHOTS HOME "/!Boot/snapshots"
#define MAGIC "OSSYS-FILES 1\n"
#define BLOCK 65536
#define JSON_MOST (64 << 20)
#define DELETE_AFTER_MS 10000
#define TAKEN "taken"
#define PROCESSES "processes"
#define BESIDE ".new"
/* The option by which the Wimp is asked to seal or open the archive, and answers (FILES_OPTION in wimp.ts); and how it
   answers with a pipe's end the archive or the details go through, never a file (TRANSFER in wimp.ts, ADR 0116):
   "transfer <number>", and for what this program reads " <bytes>", the end take-transfer's, by that number, ours alone. */
#define FILES_OPTION "system.session-files"
#define TRANSFER "transfer "
/* How the Wimp answers "seal" with no key for suspended sessions: the files are not kept, and the session is kept
   without them (session.json's "files": false), the suspend's card saying so. */
#define UNKEPT "unkept "
/* The parts the Wimp seals under the account's key, under "<session>/<part>": sealed again for a rename. "details":
   what session.json would otherwise say of the user's work (the resume lines, the layout with terminals' text and
   directories and windows' titles, what ran in words), written by the Wimp beside the last (details.new) during a
   keeping and opened by it at a resume, handed to this program through a pipe (session.json format 3; ADR 0106). */
#define DETAILS "details"
static const char *const SEALED[] = { PROCESSES, "files", DETAILS };
/* How long the Terminal windows' shells may take to be thawed before the rest is started without them. */
#define RESUME_WAIT_MS 30000
#define RESUME_POLL_MS 200
/* Modules the system loads as it needs them, and those never stopped at a resume. */
static const char *const SYSTEMS[] = { "CloudFS", "HostFS", "Checkpoint" };
static const char *const ESSENTIAL[] = { "Console", "Supervisor", "FileSwitch", "HTTPFS", "MemFS", "DevFS", "ProcFS", "Env", "Sync", "Services", "Wimp", "CloudFS", "HostFS" };

static bool among_(const char *const list[], size_t n, const char *name) {
  for (size_t i = 0; i < n; i++) if (!strcmp(list[i], name)) return true;
  return false;
}

/* ---- Lists of text ---------------------------------------------------------------------------------------- */

struct list { char **items; int n; };
static void list_add(struct list *l, const char *s) {
  l->items = regrab(l->items, (size_t)(l->n + 1) * sizeof *l->items);
  l->items[l->n++] = keep(s);
}
static void list_free(struct list *l) {
  for (int i = 0; i < l->n; i++) free(l->items[i]);
  free(l->items);
  *l = (struct list){ 0 };
}
static bool list_has(const struct list *l, const char *s) {
  for (int i = 0; i < l->n; i++) if (!strcmp(l->items[i], s)) return true;
  return false;
}
static void json_list(struct buf *b, const char *key, const struct list *l) {
  buf_addf(b, ",\n \"%s\": [", key);
  for (int i = 0; i < l->n; i++) { if (i) buf_add(b, ", "); buf_json(b, l->items[i]); }
  buf_add(b, "]");
}

/* ---- JSON read ------------------------------------------------------------------------------------------- */

/* Where the value of an object's member starts, or NULL. */
static const char *member(const char *json, const char *key) {
  const char *at = json_space(json);
  if (!at || *at != '{') return NULL;
  at = json_space(at + 1);
  while (at && *at == '"') {
    char *k = NULL;
    at = json_space(json_string(at, &k));
    if (!at || *at != ':') { free(k); return NULL; }
    at = json_space(at + 1);
    bool hit = k && !strcmp(k, key);
    free(k);
    if (hit) return at;
    at = json_space(json_skip(at));
    if (at && *at == ',') at = json_space(at + 1);
  }
  return NULL;
}

/* An array of strings, added to `out` (what is not a string passed over). */
static void strings_of(const char *at, struct list *out) {
  at = json_space(at);
  if (!at || *at != '[') return;
  for (at = json_space(at + 1); at && *at && *at != ']';) {
    char *s = NULL;
    const char *next = *at == '"' ? json_string(at, &s) : json_skip(at);
    if (s) { list_add(out, s); free(s); }
    at = json_space(next);
    if (at && *at == ',') at = json_space(at + 1);
  }
}

/* A file's whole text (kept), or NULL. */
static char *read_whole(const char *path, size_t most) {
  struct stat st;
  if (stat(path, &st) != 0 || !S_ISREG(st.st_mode) || (size_t)st.st_size > most) return NULL;
  FILE *f = fopen(path, "r");
  if (!f) return NULL;
  char *data = grab((size_t)st.st_size + 1);
  size_t got = fread(data, 1, (size_t)st.st_size, f);
  data[got] = 0;
  fclose(f);
  return data;
}

/* ---- How /home stands ------------------------------------------------------------------------------------- */

/* The provider (dropbox, folder, memory) if /home is the user's storage, connected; else NULL. */
static const char *home_provider(void) {
  static char provider[32];
  char state[32] = "";
  if (sscanf(option("system.home"), "%31s %31s", provider, state) != 2 || !strcmp(provider, "memory") || strcmp(state, "online")) return NULL;
  return provider;
}

/* The MemFS volumes mounted (their mount points), as /etc/mtab lists them by label (`ramfs`, `tmpfs`, and /run's `run`
   since 24 Dec 2026); or whether one path is one. A volume
   mounted at more than one place (/var/tmp is /tmp's) is listed once, at the first: walked again it would be kept
   twice, and the archive being written in /tmp would be read into itself through the second. */
static void memory_volumes(struct list *out) {
  FILE *mtab = fopen("/etc/mtab", "r");
  char label[256], at[1024], type[64];
  dev_t seen[16];
  int nseen = 0;
  while (mtab && fscanf(mtab, "%255s %1023s %63s %*[^\n]", label, at, type) == 3) {
    if (strcmp(type, "memfs") || (strcmp(label, "ramfs") && strcmp(label, "tmpfs") && strcmp(label, "run"))) continue;
    struct stat st;
    bool again = false;
    if (stat(at, &st) == 0) {
      for (int i = 0; i < nseen; i++) again = again || seen[i] == st.st_dev;
      if (!again && nseen < (int)(sizeof seen / sizeof *seen)) seen[nseen++] = st.st_dev;
    }
    if (!again) list_add(out, at);
  }
  if (mtab) fclose(mtab);
}

/* ---- SHA-256 ------------------------------------------------------------------------------------------------- */

struct sha { uint32_t h[8]; uint8_t buf[64]; uint64_t len; };
#define ROR(x, n) ((x) >> (n) | (x) << (32 - (n)))
static void sha_block(struct sha *s, const uint8_t *p) {
  static const uint32_t K[64] = {
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  };
  uint32_t w[64], v[8];
  for (int i = 0; i < 16; i++) w[i] = (uint32_t)p[4 * i] << 24 | (uint32_t)p[4 * i + 1] << 16 | (uint32_t)p[4 * i + 2] << 8 | p[4 * i + 3];
  for (int i = 16; i < 64; i++)
    w[i] = w[i - 16] + (ROR(w[i - 15], 7) ^ ROR(w[i - 15], 18) ^ (w[i - 15] >> 3)) + w[i - 7] + (ROR(w[i - 2], 17) ^ ROR(w[i - 2], 19) ^ (w[i - 2] >> 10));
  memcpy(v, s->h, sizeof v);
  for (int i = 0; i < 64; i++) {
    uint32_t t1 = v[7] + (ROR(v[4], 6) ^ ROR(v[4], 11) ^ ROR(v[4], 25)) + ((v[4] & v[5]) ^ (~v[4] & v[6])) + K[i] + w[i];
    uint32_t t2 = (ROR(v[0], 2) ^ ROR(v[0], 13) ^ ROR(v[0], 22)) + ((v[0] & v[1]) ^ (v[0] & v[2]) ^ (v[1] & v[2]));
    memmove(v + 1, v, 7 * sizeof *v);
    v[4] += t1;
    v[0] = t1 + t2;
  }
  for (int i = 0; i < 8; i++) s->h[i] += v[i];
}
static void sha_init(struct sha *s) {
  static const uint32_t H[8] = { 0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19 };
  memcpy(s->h, H, sizeof H);
  s->len = 0;
}
static void sha_add(struct sha *s, const void *data, size_t n) {
  const uint8_t *p = data;
  while (n) {
    size_t at = (size_t)(s->len % 64), take = 64 - at < n ? 64 - at : n;
    if (!at && n >= 64) { sha_block(s, p); take = 64; }
    else { memcpy(s->buf + at, p, take); if (at + take == 64) sha_block(s, s->buf); }
    s->len += take;
    p += take;
    n -= take;
  }
}
static void sha_end(struct sha *s, uint8_t out[32]) {
  uint64_t bits = s->len * 8;
  uint8_t pad[72] = { 0x80 };
  size_t n = (size_t)((s->len % 64) < 56 ? 56 - s->len % 64 : 120 - s->len % 64);
  for (int i = 0; i < 8; i++) pad[n + i] = (uint8_t)(bits >> (56 - 8 * i));
  sha_add(s, pad, n + 8);
  for (int i = 0; i < 32; i++) out[i] = (uint8_t)(s->h[i / 4] >> (24 - 8 * (i % 4)));
}

/* A stream that adds what is written to a digest, and passes it on to `to` (if not NULL). */
struct tee { FILE *to; struct sha sha; };
static ssize_t tee_write(void *cookie, const char *data, size_t n) {
  struct tee *t = cookie;
  sha_add(&t->sha, data, n);
  return t->to && fwrite(data, 1, n, t->to) != n ? -1 : (ssize_t)n;
}

/* ---- Writing the archive ---------------------------------------------------------------------------------- */

struct linked { dev_t dev; ino_t ino; char *rel; };
static struct {
  FILE *out;
  size_t root_len;
  struct linked *links;
  int nlinks;
  uint64_t done, total, told_done;
  unsigned left, unread;
  double began, shown, told;
  /* (A suspend's: the page's card shows how far the files are.) */
  bool tell;
  ossys_handle win;
  const char *name;
} w;

/* Whether what is being kept is a suspend's, whose card shows how far it is (a checkpoint shows nothing). */
static bool telling;

static void progress(bool force) {
  double now = now_ms();
  /* (The Wimp waits a minute for a word at most: "writing" every ten seconds.) */
  static double said;
  /* A suspend's card is told "writing <done> <total>": at most ten times a second, once the bytes have moved by a hundredth. */
  if (w.tell && (force || (now - w.told >= 100 && (w.done - w.told_done) * 100 >= w.total))) {
    w.told = said = now;
    w.told_done = w.done;
    set_option("system.suspend-state", text("writing %llu %llu", (unsigned long long)w.done, (unsigned long long)w.total));
  }
  if (now - said >= 10000) { said = now; set_option("system.suspend-state", "writing"); }
  if (!force && now - w.shown < 250) return;
  w.shown = now;
  if (!w.win && now - w.began < 500) return;
  char line[160];
  snprintf(line, sizeof line, "Keeping the files in memory: %s", size_text(w.done));
  snprintf(line + strlen(line), sizeof line - strlen(line), " of %s", size_text(w.total));
  ossys_desktop_control_t c[] = { { OSSYS_DESKTOP_CONTROL_KIND_LABEL, "what", line, "", { NULL, 0 } } };
  if (w.win) ossys_desktop_window_set_controls(w.win, (ossys_desktop_control_list_t){ c, 1 });
  else {
    char title[160];
    snprintf(title, sizeof title, "Keeping the session '%s'", w.name);
    if (ossys_desktop_wimp_create_form(ossys_wimp(), title, (ossys_desktop_control_list_t){ c, 1 }, &w.win, NULL) != 0) w.win = 0;
  }
}

static void header(char kind, const struct stat *st, uint64_t size, const char *rel, const char *target) {
  fprintf(w.out, "%c %o %lld %ld %llu %zu %zu\n", kind, st ? (unsigned)(st->st_mode & 07777) : 0u, st ? (long long)st->st_mtim.tv_sec : 0LL,
          st ? (long)st->st_mtim.tv_nsec : 0L, (unsigned long long)size, strlen(rel), strlen(target));
  fputs(rel, w.out);
  fputs(target, w.out);
}

static bool zeros(const char *p, size_t n) {
  for (size_t i = 0; i < n; i++) if (p[i]) return false;
  return true;
}

/* What a file holds, of its size: less for one with holes. */
static uint64_t held(const struct stat *st) {
  uint64_t blocks = (uint64_t)st->st_blocks * 512;
  return blocks < (uint64_t)st->st_size ? blocks : (uint64_t)st->st_size;
}

static void put_file(const char *path, const char *rel, const struct stat *st) {
  static char block[BLOCK];
  int fd = open(path, O_RDONLY);
  if (fd < 0) { w.unread++; return; }
  header('f', st, (uint64_t)st->st_size, rel, "");
  /* The holes of a file that holds less than its size are passed over, never read (`truncate -s 1T` makes one that is
     all hole on a memory volume); the restore's pieces and its ftruncate make it as sparse again. */
  bool holes = held(st) < (uint64_t)st->st_size;
  uint64_t off = 0, data_to = 0;
  for (ssize_t got;; off += (uint64_t)got) {
    if (holes && off >= data_to) {
      off_t data = lseek(fd, (off_t)off, SEEK_DATA), hole = data < 0 ? -1 : lseek(fd, data, SEEK_HOLE);
      if (hole < 0 || lseek(fd, data, SEEK_SET) < 0) break;
      off = (uint64_t)data;
      data_to = (uint64_t)hole;
    }
    if ((got = read(fd, block, BLOCK)) <= 0) break;
    if (!zeros(block, (size_t)got)) {
      fprintf(w.out, "@%llu %zd\n", (unsigned long long)off, got);
      fwrite(block, 1, (size_t)got, w.out);
    }
    w.done += (uint64_t)got;
    progress(false);
  }
  fputs("@-\n", w.out);
  close(fd);
}

static int put_entry(const char *path, const struct stat *st, int kind, struct FTW *at) {
  (void)at;
  const char *rel = path + w.root_len;
  while (*rel == '/') rel++;
  if (!*rel) return 0;
  progress(false);
  if (kind == FTW_D) header('d', st, 0, rel, "");
  else if (kind == FTW_DNR || kind == FTW_NS) w.unread++;
  else if (kind == FTW_SL || S_ISLNK(st->st_mode)) {
    char target[4097];
    ssize_t n = readlink(path, target, sizeof target - 1);
    if (n < 0) { w.unread++; return 0; }
    target[n] = 0;
    /* One that a confined program made (its mode says so) is made again as such: the mark FileSwitch knows them by goes before the
       target (guestlinks.ts; ADR 0180). */
    if ((st->st_mode & S_ISVTX) && n > 4094) { w.unread++; return 0; }
    header('l', st, 0, rel, st->st_mode & S_ISVTX ? text("\x01\x02%s", target) : target);
  } else if (S_ISREG(st->st_mode)) {
    if (st->st_nlink > 1) {
      for (int i = 0; i < w.nlinks; i++) {
        if (w.links[i].dev != st->st_dev || w.links[i].ino != st->st_ino) continue;
        header('h', NULL, 0, rel, w.links[i].rel);
        return ferror(w.out) ? 1 : 0;
      }
      w.links = regrab(w.links, (size_t)(w.nlinks + 1) * sizeof *w.links);
      w.links[w.nlinks++] = (struct linked){ st->st_dev, st->st_ino, keep(rel) };
    }
    put_file(path, rel, st);
  } else w.left++;
  return ferror(w.out) ? 1 : 0;
}

static int count_entry(const char *path, const struct stat *st, int kind, struct FTW *at) {
  (void)at;
  (void)path;
  if (kind == FTW_F && S_ISREG(st->st_mode)) w.total += held(st);
  return 0;
}

/* Writes the memory volumes' files to `out`: NULL, or why not. The volumes are named in `kept`. */
static const char *write_files(FILE *out, const char *name, struct list *kept) {
  struct list vols = { 0 };
  memory_volumes(&vols);
  memset(&w, 0, sizeof w);
  w.tell = telling;
  w.out = out;
  w.began = now_ms();
  w.name = name;
  for (int i = 0; i < vols.n; i++) nftw(vols.items[i], count_entry, 16, FTW_PHYS | FTW_MOUNT);
  fputs(MAGIC, out);
  for (int i = 0; i < vols.n && !ferror(out); i++) {
    fprintf(out, "v %zu\n%s", strlen(vols.items[i]), vols.items[i]);
    w.root_len = strlen(vols.items[i]);
    nftw(vols.items[i], put_entry, 16, FTW_PHYS | FTW_MOUNT);
    list_add(kept, vols.items[i]);
  }
  fputs("e\n", out);
  progress(true);
  for (int i = 0; i < w.nlinks; i++) free(w.links[i].rel);
  free(w.links);
  if (w.win) { ossys_desktop_window_close(w.win); ossys_drop(w.win); }
  list_free(&vols);
  return ferror(out) ? strerror(errno) : NULL;
}

/* ---- Reading it back -------------------------------------------------------------------------------------- */

struct made_dir { char *path; mode_t mode; struct timespec mtime; };
/* (skipped: there already, and left as it was; differ: those of them, not the system's own, that are not what was kept.) */
struct restored { unsigned files, skipped, differ, failed; struct list volumes_not; };

static char *get_bytes(FILE *in, size_t n) {
  char *s = grab(n + 1);
  if (fread(s, 1, n, in) != n) { free(s); return NULL; }
  s[n] = 0;
  return s;
}

static void tell_progress(const char *stage, uint64_t done, uint64_t total);

/* How far putting the files back has got, by the archive read, for the page's card: at most ten times a second, once
   it has moved by a hundredth. */
static void restoring(uint64_t at, uint64_t size) {
  static double told;
  static uint64_t at_told;
  double now = now_ms();
  if (now - told < 100 || (at - at_told) * 100 < size) return;
  told = now;
  at_told = at;
  tell_progress("files", at, size);
}

/* Whether a name in the archive is one to put back: relative, with no ".." part (an archive puts nothing outside its
   volume). */
static bool fit_name(const char *rel) {
  if (!*rel || *rel == '/') return false;
  for (const char *p = rel;;) {
    size_t n = strcspn(p, "/");
    if (n == 2 && p[0] == '.' && p[1] == '.') return false;
    if (!p[n]) return true;
    p += n + 1;
  }
}

/* Whether the directory `rel` is in, in `vol`, is reached through no link (nothing is put back through one); `last` the
   last directory found so (an archive's names come directory by directory, so each is looked at about once). */
static bool no_link_above(const char *vol, const char *rel, char **last) {
  const char *slash = strrchr(rel, '/');
  if (!slash) return true;
  char *dir = keepf("%s/%.*s", vol, (int)(slash - rel), rel);
  if (*last && !strcmp(*last, dir)) { free(dir); return true; }
  bool fine = true;
  struct stat st;
  for (char *p = dir + strlen(vol) + 1; fine; p++) {
    if (*p && *p != '/') continue;
    char c = *p;
    *p = 0;
    /* (One not there yet is no link: what would be made in it fails.) */
    fine = lstat(dir, &st) != 0 || S_ISDIR(st.st_mode);
    *p = c;
    if (!c) break;
  }
  if (fine) { free(*last); *last = dir; }
  else free(dir);
  return fine;
}

/* A pipe's end the Wimp handed over (its answer `said`: TRANSFER, the number, and the size, for what is read), as a
   stream (to read with "r", to write with "w"), whose closing lets go of the end; `at` how far it has gone. */
struct piped { ossys_handle end; uint64_t at; char *buffer; };
static ssize_t piped_write(void *cookie, const char *data, size_t n) {
  struct piped *p = cookie;
  for (size_t done = 0; done < n;) {
    uint32_t wrote = 0;
    if (ossys_fs_descriptor_write(p->end, (ossys_bytes){ (const uint8_t *)data + done, (uint32_t)(n - done) }, &wrote, NULL) != 0 || !wrote) {
      errno = EPIPE;
      return done ? (ssize_t)done : -1;
    }
    done += wrote;
    p->at += wrote;
  }
  return (ssize_t)n;
}
/* (Read into the stream's own buffer, never kept by the runtime: an archive may be large.) */
static ssize_t piped_read(void *cookie, char *to, size_t n) {
  static uint32_t method;
  struct piped *p = cookie;
  uint32_t most = n > (1u << 20) ? 1u << 20 : (uint32_t)n;
  if (!method && !(method = ossys_bind("ossys:fs/types@0.9.0", "descriptor.read"))) return -1;
  ossys_w_reset();
  ossys_w_u32(most);
  if (ossys_call(method, p->end) != 0 || ossys_r_u8() != 0) { errno = EIO; return -1; }
  uint32_t got = ossys_r_bytes_to(to, most);
  if (!ossys_r_ok()) { errno = EIO; return -1; }
  p->at += got;
  return (ssize_t)got;
}
static int piped_close(void *cookie) {
  struct piped *p = cookie;
  ossys_drop(p->end);
  free(p->buffer);
  free(p);
  return 0;
}
static FILE *piped(const char *said, const char *mode, uint64_t *size, struct piped **progress) {
  unsigned number;
  unsigned long long n = 0;
  ossys_handle end;
  if (!said || strncmp(said, TRANSFER, strlen(TRANSFER)) || sscanf(said + strlen(TRANSFER), "%u %llu", &number, &n) < 1 ||
      ossys_desktop_wimp_take_transfer(ossys_wimp(), number, &end, NULL) != 0) return NULL;
  struct piped *p = grab(sizeof *p);
  *p = (struct piped){ end, 0, grab(1 << 20) };
  FILE *f = fopencookie(p, mode, (cookie_io_functions_t){ .read = piped_read, .write = piped_write, .close = piped_close });
  if (!f) { piped_close(p); return NULL; }
  /* (A buffer of a mebibyte, the most a pipe holds: musl's stream takes a size only with a buffer given.) */
  setvbuf(f, p->buffer, _IOFBF, 1 << 20);
  if (size) *size = n;
  if (progress) *progress = p;
  return f;
}

/* Whether a file there already is the system's own scratch, made anew by each start (a pid file, a script's output). */
static bool own_scratch(const char *vol, const char *rel) {
  return !strcmp(vol, "/run") || (!strcmp(vol, "/tmp") && !strncmp(rel, ".ossys", 6) && (!rel[6] || rel[6] == '/'));
}

/* Puts the archive back, merged, `size` bytes, read so far as `at` says. False if it is not an archive this reads. */
static bool read_files(FILE *in, uint64_t size, const uint64_t *at, struct restored *r) {
  static char block[BLOCK];
  char line[256];
  char *checked = NULL;
  struct list memory = { 0 };
  struct made_dir *dirs = NULL;
  int ndirs = 0;
  char *vol = NULL;
  bool here = false, good = fgets(line, sizeof line, in) && !strcmp(line, MAGIC);
  memory_volumes(&memory);
  while (good && fgets(line, sizeof line, in)) {
    restoring(*at, size);
    if (line[0] == 'e') break;
    if (line[0] == 'v') {
      size_t n = 0;
      free(vol);
      vol = sscanf(line, "v %zu", &n) == 1 && n < 4096 ? get_bytes(in, n) : NULL;
      if (!vol) { good = false; break; }
      here = list_has(&memory, vol);
      if (!here) list_add(&r->volumes_not, vol);
      continue;
    }
    char kind;
    unsigned mode;
    long long sec;
    long nsec;
    unsigned long long size;
    size_t plen, tlen;
    if (!vol || sscanf(line, "%c %o %lld %ld %llu %zu %zu", &kind, &mode, &sec, &nsec, &size, &plen, &tlen) != 7 || plen > 4096 || tlen > 4096) { good = false; break; }
    char *rel = get_bytes(in, plen), *target = rel ? get_bytes(in, tlen) : NULL;
    if (!target) { free(rel); good = false; break; }
    /* (A name outside its volume, or under a link, is no archive this program wrote.) */
    if (!fit_name(rel) || (kind == 'h' && !fit_name(target)) || (here && !no_link_above(vol, rel, &checked))) {
      free(rel);
      free(target);
      good = false;
      break;
    }
    char *full = keepf("%s/%s", vol, rel);
    struct timespec times[2] = { { sec, nsec }, { sec, nsec } };
    struct stat st;
    bool there = lstat(full, &st) == 0, same = true;
    if (kind == 'd') {
      if (here && !there && mkdir(full, 0700) == 0) {
        dirs = regrab(dirs, (size_t)(ndirs + 1) * sizeof *dirs);
        dirs[ndirs++] = (struct made_dir){ keep(full), (mode_t)mode, times[0] };
      } else if (here && there && !S_ISDIR(st.st_mode)) { r->skipped++; same = false; }
    } else if (kind == 'l') {
      if (!here) {}
      else if (there) {
        char now[4097];
        ssize_t n = readlink(full, now, sizeof now);
        r->skipped++;
        same = n == (ssize_t)tlen && !memcmp(now, target, tlen);
      }
      else if (symlink(target, full) == 0) utimensat(AT_FDCWD, full, times, AT_SYMLINK_NOFOLLOW);
      else r->failed++;
    } else if (kind == 'h') {
      if (!here) {}
      else if (there) {
        struct stat first;
        r->skipped++;
        same = lstat(text("%s/%s", vol, target), &first) == 0 && first.st_dev == st.st_dev && first.st_ino == st.st_ino;
      }
      else if (link(text("%s/%s", vol, target), full) != 0) r->failed++;
    } else if (kind == 'f') {
      int fd = !here ? -1 : there ? (r->skipped++, -1) : open(full, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
      if (here && !there && fd < 0) r->failed++;
      /* (One there already is read beside it: the same contents are no loss.) */
      int now = here && there && S_ISREG(st.st_mode) && (unsigned long long)st.st_size == size ? open(full, O_RDONLY | O_NOFOLLOW) : -1;
      if (here && there && now < 0) same = false;
      static char beside[BLOCK];
      bool wrote = true;
      while (fgets(line, sizeof line, in) && strcmp(line, "@-\n")) {
        unsigned long long off;
        size_t len;
        if (sscanf(line, "@%llu %zu", &off, &len) != 2) { good = false; break; }
        while (len > 0) {
          size_t piece = len < BLOCK ? len : BLOCK;
          if (fread(block, 1, piece, in) != piece) { good = false; break; }
          restoring(*at, size);
          if (fd >= 0 && pwrite(fd, block, piece, (off_t)off) != (ssize_t)piece) wrote = false;
          if (now >= 0 && same) same = pread(now, beside, piece, (off_t)off) == (ssize_t)piece && !memcmp(beside, block, piece);
          off += piece;
          len -= piece;
        }
        if (!good) break;
      }
      if (now >= 0) close(now);
      if (fd >= 0) {
        if (ftruncate(fd, (off_t)size) != 0) wrote = false;
        fchmod(fd, (mode_t)mode);
        futimens(fd, times);
        close(fd);
        if (wrote) r->files++;
        else { r->failed++; unlink(full); }
      }
    } else good = false;
    if (!same && !own_scratch(vol, rel)) r->differ++;
    free(full);
    free(rel);
    free(target);
  }
  /* (A directory's mode and date once what is in it is there: the deepest first.) */
  for (int i = ndirs - 1; i >= 0; i--) {
    struct timespec times[2] = { dirs[i].mtime, dirs[i].mtime };
    chmod(dirs[i].path, dirs[i].mode);
    utimensat(AT_FDCWD, dirs[i].path, times, 0);
    free(dirs[i].path);
  }
  free(dirs);
  free(vol);
  free(checked);
  list_free(&memory);
  return good;
}

/* ---- The configuration ------------------------------------------------------------------------------------ */

/* The system as boot and /home/!Boot left it (taken once !Run has been acted on, before a resume changes it). */
struct config { struct list modules, services, applets, mounts, env; };
static struct config base;
static bool based;

static bool applet(const ossys_system_service_info_t *s) {
  for (uint32_t k = 0; k < s->provides.len; k++) if (!strncmp(s->provides.items[k], "applet:", 7)) return true;
  return false;
}
/* (For a session kept before 1.7, which may name them.) */
static bool applet_named(const char *name) {
  ossys_system_service_info_list_t svs = { NULL, 0 };
  if (ossys_system_services_list(services, &svs) != 0) return false;
  for (uint32_t i = 0; i < svs.len; i++) if (!strcmp(svs.items[i].name, name)) return applet(&svs.items[i]);
  return false;
}

static void config_now(struct config *c) {
  ossys_kernel_module_info_list_t mods = { NULL, 0 };
  if (ossys_kernel_modules_enumerate(modules, &mods) == 0)
    for (uint32_t i = 0; i < mods.len; i++) list_add(&c->modules, text("%s %s", mods.items[i].title, mods.items[i].version));
  ossys_system_service_info_list_t svs = { NULL, 0 };
  /* (Not the applets, which the icon bar's layout starts and stops, that of the profile in use where the session is resumed.) */
  if (ossys_system_services_list(services, &svs) == 0)
    for (uint32_t i = 0; i < svs.len; i++) if (svs.items[i].pid) list_add(applet(&svs.items[i]) ? &c->applets : &c->services, svs.items[i].name);
  ossys_fs_mount_info_list_t ms = { NULL, 0 };
  if (ossys_fs_fileswitch_mounts(fs, &ms) == 0)
    for (uint32_t i = 0; i < ms.len; i++) {
      const char *f = ms.items[i].filesystem, *p = ms.items[i].path;
      /* (Not those Configure's Storage makes from the Choices, nor /home's.) */
      if (!strncmp(f, "folder-", 7) || !strcmp(f, "cloudfs") || !strcmp(f, "homefolder") || !strcmp(p, HOME) || !strncmp(p, HOME "/.unsaved", 14)) continue;
      list_add(&c->mounts, text("%s\t%s\t%s", p, f, ms.items[i].read_only ? "ro" : "rw"));
    }
  ossys_string_string_tuple_list_t all = { NULL, 0 };
  if (ossys_system_env_all(env, &all) == 0) for (uint32_t i = 0; i < all.len; i++) list_add(&c->env, text("%s=%s", all.items[i].f0, all.items[i].f1));
}
static void config_free(struct config *c) { list_free(&c->modules); list_free(&c->services); list_free(&c->applets); list_free(&c->mounts); list_free(&c->env); }

/* A module's title, from "Title version". */
static const char *title_of(const char *entry) { return text("%.*s", (int)strcspn(entry, " "), entry); }
static bool has_title(const struct list *l, const char *title) {
  for (int i = 0; i < l->n; i++) if (!strcmp(title_of(l->items[i]), title)) return true;
  return false;
}
static bool has_name(const struct list *l, const char *var) {
  size_t n = strcspn(var, "=");
  for (int i = 0; i < l->n; i++) if (!strncmp(l->items[i], var, n) && l->items[i][n] == '=') return true;
  return false;
}

/* What differs from the base, as session.json's "config". */
static void config_json(struct buf *b) {
  struct config now = { 0 }, out[2] = { { 0 }, { 0 } };
  config_now(&now);
  for (int i = 0; i < now.modules.n; i++) {
    const char *t = title_of(now.modules.items[i]);
    if (!has_title(&base.modules, t) && !among_(SYSTEMS, COUNT(SYSTEMS), t)) list_add(&out[0].modules, now.modules.items[i]);
  }
  for (int i = 0; i < base.modules.n; i++) if (!has_title(&now.modules, title_of(base.modules.items[i]))) list_add(&out[1].modules, title_of(base.modules.items[i]));
  for (int i = 0; i < now.services.n; i++)
    if (!list_has(&base.services, now.services.items[i]) && strcmp(now.services.items[i], "Terminal")) list_add(&out[0].services, now.services.items[i]);
  for (int i = 0; i < base.services.n; i++) if (!list_has(&now.services, base.services.items[i])) list_add(&out[1].services, base.services.items[i]);
  for (int i = 0; i < now.mounts.n; i++) if (!list_has(&base.mounts, now.mounts.items[i])) list_add(&out[0].mounts, now.mounts.items[i]);
  for (int i = 0; i < base.mounts.n; i++) if (!list_has(&now.mounts, base.mounts.items[i])) list_add(&out[1].mounts, base.mounts.items[i]);
  for (int i = 0; i < now.env.n; i++) if (!list_has(&base.env, now.env.items[i])) list_add(&out[0].env, now.env.items[i]);
  for (int i = 0; i < base.env.n; i++) if (!has_name(&now.env, base.env.items[i])) list_add(&out[1].env, text("%.*s", (int)strcspn(base.env.items[i], "="), base.env.items[i]));
  buf_add(b, ",\n \"config\": {\"format\": 1");
  json_list(b, "modules", &out[0].modules);
  json_list(b, "stopped-modules", &out[1].modules);
  json_list(b, "services", &out[0].services);
  json_list(b, "stopped-services", &out[1].services);
  json_list(b, "mounts", &out[0].mounts);
  json_list(b, "unmounted", &out[1].mounts);
  json_list(b, "env", &out[0].env);
  json_list(b, "unset", &out[1].env);
  buf_add(b, "}");
  config_free(&now);
  config_free(&out[0]);
  config_free(&out[1]);
}

/* Puts the configuration back as far as it can: what cannot be is added to `not`. False if something is missing (a
   module, a service or a mount), not only running or mounted where it had been stopped. */
static bool config_apply(const char *config, struct list *not) {
  int missing = 0;
  struct config now = { 0 };
  struct list l = { 0 };
  config_now(&now);
  strings_of(member(config, "modules"), &l);
  for (int i = 0; i < l.n; i++) {
    const char *t = title_of(l.items[i]);
    char lower[64];
    snprintf(lower, sizeof lower, "%s", t);
    for (char *p = lower; *p; p++) if (*p >= 'A' && *p <= 'Z') *p = (char)(*p - 'A' + 'a');
    ossys_kernel_module_info_t info;
    if (!has_title(&now.modules, t) && ossys_kernel_modules_load(modules, lower, &info, NULL) != 0) { list_add(not, text("the module %s (it would not load)", l.items[i])); missing++; }
  }
  list_free(&l);
  strings_of(member(config, "stopped-modules"), &l);
  for (int i = 0; i < l.n; i++) {
    if (!has_title(&now.modules, l.items[i])) continue;
    if (among_(ESSENTIAL, COUNT(ESSENTIAL), l.items[i]) || ossys_kernel_modules_kill(modules, l.items[i], NULL) != 0) list_add(not, text("the module %s stopped (it is running)", l.items[i]));
  }
  list_free(&l);
  strings_of(member(config, "services"), &l);
  for (int i = 0; i < l.n; i++)
    if (!list_has(&now.services, l.items[i]) && !applet_named(l.items[i]) && ossys_system_service_admin_start(admin, l.items[i], NULL) != 0) { list_add(not, text("the service %s (it could not be started)", l.items[i])); missing++; }
  list_free(&l);
  strings_of(member(config, "stopped-services"), &l);
  for (int i = 0; i < l.n; i++)
    if (list_has(&now.services, l.items[i]) && (!strcmp(l.items[i], "Filer") || ossys_system_service_admin_stop(admin, l.items[i], NULL) != 0)) list_add(not, text("the service %s stopped (it is running)", l.items[i]));
  list_free(&l);
  strings_of(member(config, "mounts"), &l);
  for (int i = 0; i < l.n; i++) {
    char path[1024], fsname[64], how[4];
    const char *why = "";
    if (list_has(&now.mounts, l.items[i])) continue;
    if (sscanf(l.items[i], "%1023[^\t]\t%63[^\t]\t%3s", path, fsname, how) != 3 || strchr(path, ' ') || !command(text("mount %s %s%s", path, fsname, strcmp(how, "ro") ? "" : " ro"), &why)) {
      missing++;
      list_add(not, text("the mount of %s at %.*s (%s)", strchr(l.items[i], '\t') ? strchr(l.items[i], '\t') + 1 : "?", (int)strcspn(l.items[i], "\t"), l.items[i], *why ? why : "refused"));
    }
  }
  list_free(&l);
  strings_of(member(config, "unmounted"), &l);
  for (int i = 0; i < l.n; i++) list_add(not, text("%.*s unmounted (it is mounted again)", (int)strcspn(l.items[i], "\t"), l.items[i]));
  list_free(&l);
  strings_of(member(config, "env"), &l);
  for (int i = 0; i < l.n; i++) {
    char *eq = strchr(l.items[i], '=');
    if (!eq) continue;
    *eq = 0;
    ossys_system_env_set(env, l.items[i], eq + 1);
  }
  list_free(&l);
  strings_of(member(config, "unset"), &l);
  for (int i = 0; i < l.n; i++) ossys_system_env_unset(env, l.items[i]);
  list_free(&l);
  config_free(&now);
  return !missing;
}

/* ---- Suspending ------------------------------------------------------------------------------------------- */

/* Asks the Wimp for a pipe to send the archive through ("send"), has it seal what came into the session's files.new
   ("seal": stored, with Dropbox uploaded, once it answers), or open the session's files or details ("open", "details")
   and hand them back through a pipe: NULL, TRANSFER and the pipe's end (for piped()), or why not. */
static const char *sealing(const char *how, const char *name) {
  static unsigned asked;
  if (!asked && getrandom(&asked, sizeof asked, 0) != sizeof asked) asked = (unsigned)now_ms();
  char tag[16];
  int n = snprintf(tag, sizeof tag, "%u ", ++asked);
  /* (The Wimp answers before set_option returns; looked at again for a while all the same.) */
  set_option(FILES_OPTION, text("%s %u %s", how, asked, name));
  for (double until = now_ms() + 30 * 60 * 1000.0, wait = 10;; usleep((useconds_t)(wait * 1000)), wait = wait < 500 ? wait * 2 : wait) {
    const char *said = option(FILES_OPTION);
    if (!strncmp(said, tag, (size_t)n)) return said[n] ? said + n : NULL;
    if (now_ms() > until) return "the Wimp did not answer";
  }
}

/* The archive of the memory volumes written to `to` (NULL: nowhere, for its digest alone) and its digest: NULL, or why not. */
static const char *files_to(FILE *to, const char *name, struct list *kept, uint8_t sum[32]) {
  struct tee t = { .to = to };
  sha_init(&t.sha);
  FILE *out = fopencookie(&t, "w", (cookie_io_functions_t){ .write = tee_write });
  if (!out) return strerror(errno);
  setvbuf(out, NULL, _IOFBF, 1 << 16);
  const char *wrong = write_files(out, name, kept);
  if (fclose(out) != 0 && !wrong) wrong = strerror(errno);
  sha_end(&t.sha, sum);
  return wrong;
}

/* session.json's digest, less the time it says it was taken. */
static void json_sum(const char *text, uint8_t sum[32]) {
  struct sha s;
  sha_init(&s);
  const char *time = member(text, "time"), *after = time ? json_skip(time) : NULL;
  if (after) { sha_add(&s, text, (size_t)(time - text)); sha_add(&s, after, strlen(after)); }
  else sha_add(&s, text, strlen(text));
  sha_end(&s, sum);
}

/* What this program last kept as a session: its name, the digests of its files and session.json, and how each file
   stood once kept (by these it is known that what is there now is still what was kept). Only in memory. */
static struct { char *name; uint8_t files[32], json[32]; struct stat fst, jst; } last;
/* Whether the Wimp last said there is no key for suspended sessions: a checkpoint then writes no archive only for it to
   be dropped, and keeps the session without its files at once; a Suspend always asks again (after a sign-in, say). */
static bool keyless;
static void forget_kept(void) { free(last.name); last.name = NULL; }
static bool stands(const struct stat *was, const char *path) {
  struct stat st;
  return stat(path, &st) == 0 && st.st_dev == was->st_dev && st.st_ino == was->st_ino && st.st_size == was->st_size &&
         st.st_mtim.tv_sec == was->st_mtim.tv_sec && st.st_mtim.tv_nsec == was->st_mtim.tv_nsec;
}

/* What a keeping stopped part way left in a session's directory dir (see "Beside" above): with a session.json.new, whole,
   the new session was all stored, and what is not yet in its place is put there; without, what this program wrote
   beside session.json is left over and goes. processes.new is the Wimp's, written before a keeping asks this program, so it is
   left, but where the session names frozen processes and has none: the last step of a keeping that changed only them. */
static void settle(const char *dir) {
  struct stat st;
  char *json = keepf("%s/session.json", dir), *next = keepf("%s/session.json" BESIDE, dir);
  char *files = keepf("%s/files", dir), *procs = keepf("%s/" PROCESSES, dir);
  char *stored = stat(next, &st) == 0 ? read_whole(next, JSON_MOST) : NULL;
  bool all = stored && member(stored, "name");
  free(stored);
  if (all) {
    rename(text("%s" BESIDE, files), files);
    rename(text("%s/" DETAILS BESIDE, dir), text("%s/" DETAILS, dir));
    rename(text("%s" BESIDE, procs), procs);
    unlink(text("%s/" TAKEN, dir));
    if (rename(next, json) != 0) say("%s could not be put in place (%s)", json, strerror(errno));
  } else if (stat(json, &st) == 0) {
    unlink(next);
    unlink(text("%s" BESIDE, files));
    unlink(text("%s/" DETAILS BESIDE, dir));
    if (stat(procs, &st) != 0 && stat(text("%s" BESIDE, procs), &st) == 0) {
      char *was = read_whole(json, JSON_MOST);
      const char *exact = was ? member(was, "exact") : NULL;
      if (exact && *exact == '[' && exact[1 + strspn(exact + 1, " \n")] != ']') rename(text("%s" BESIDE, procs), procs);
      free(was);
    }
  }
  free(json);
  free(next);
  free(files);
  free(procs);
}

/* Keeps the snapshot the Wimp handed over in /home/!Boot/snapshots/<name>: NULL once it is safely stored, or why not. */
static const char *keep_snapshot(const char *page) {
  char *name = NULL;
  json_string(member(page, "name"), &name);
  const char *provider = home_provider(), *why = NULL, *flag = member(page, "checkpoint");
  if (!name || !*name || *name == '.' || strchr(name, '/')) { free(name); return "it has no name a directory may have"; }
  if (!provider) { free(name); return "/home is not connected"; }
  telling = !flag || strncmp(flag, "true", 4);
  char *dir = keepf("%s/%s", SNAPSHOTS, name), *files = keepf("%s/files", dir), *json = keepf("%s/session.json", dir);
  char *files_next = keepf("%s" BESIDE, files), *json_next = keepf("%s" BESIDE, json), *procs = keepf("%s/" PROCESSES, dir);
  mkdir(HOME "/!Boot", 0755);
  mkdir(SNAPSHOTS, 0755);
  if (mkdir(dir, 0755) != 0 && errno != EEXIST) why = text("%s could not be made (%s)", dir, strerror(errno));
  /* (What a keeping stopped part way left: the session as it is now, whole, first.) */
  if (!why) settle(dir);
  /* A checkpoint under the name last kept, still as it was kept (and not being resumed): its files are not written if
     the archive is the same byte for byte, and then nor is session.json if it is the same but for its time. */
  struct list kept = { 0 };
  bool unkept = false;
  uint8_t fsum[32], jsum[32];
  struct stat st;
  unlink(text("%s/files.renamed", dir));
  bool known = !why && flag && !strncmp(flag, "true", 4) && last.name && !strcmp(last.name, name) && stands(&last.fst, files) &&
               stands(&last.jst, json) && lstat(text("%s/" TAKEN, dir), &st) != 0;
  bool same = known && !files_to(NULL, name, &kept, fsum) && !memcmp(fsum, last.files, sizeof fsum);
  if (!same) list_free(&kept);
  if (!why && !same && keyless && !telling) unkept = true;
  /* (Written beside: the last session stays whole until all of this one is stored. The archive into the Wimp's pipe
     first, which it seals into files.new.) */
  FILE *out = NULL;
  if (!why && !same && !unkept) {
    const char *said = sealing("send", name);
    if (!(out = piped(said, "w", NULL, NULL))) why = text("its files could not be handed to the Wimp (%s)", said ? said : "no pipe");
  }
  /* (Files the same as last kept, or none to keep: the Wimp is told all the same, and finishes the keeping (its
     details, and the frozen processes' table naming which files and details are this keeping's) before answering.) */
  if (!why && (same || unkept)) {
    const char *said = sealing(same ? "same" : "none", name);
    if (said && !strncmp(said, UNKEPT, strlen(UNKEPT))) { keyless = true; said = NULL; }
    else if (!said && unkept) keyless = false;
    if (said) why = text("it could not be kept: %s", said);
  }
  if (out) {
    const char *wrong = files_to(out, name, &kept, fsum);
    if (fclose(out) != 0 && !wrong) wrong = strerror(errno);
    /* Stored: with Dropbox, once uploaded (the page shows that it waits). */
    if (!wrong && strcmp(provider, "folder")) set_option("system.suspend-state", "uploading");
    if (!wrong) wrong = sealing("seal", name);
    keyless = wrong && !strncmp(wrong, UNKEPT, strlen(UNKEPT));
    if (keyless) {
      if (telling) say("session '%s': kept without its files in memory (%s)", name, wrong + strlen(UNKEPT));
      unkept = true;
      wrong = NULL;
      unlink(files_next);
      list_free(&kept);
    }
    if (wrong) { why = text("its files could not be kept: %s", wrong); unlink(files_next); }
  }
  bool written = false;
  struct stat pst;
  bool procs_next = !why && stat(text("%s" BESIDE, procs), &pst) == 0;
  bool details_next = !why && stat(text("%s/" DETAILS BESIDE, dir), &pst) == 0;
  if (!why) {
    /* session.json: the page's, with the configuration, the volumes kept and what was left out. */
    struct buf b = { 0 };
    const char *end = page + strlen(page);
    while (end > page && end[-1] != '}') end--;
    buf_addn(&b, page, end > page ? (size_t)(end - page - 1) : 0);
    config_json(&b);
    json_list(&b, "volumes", &kept);
    if (unkept) buf_add(&b, ",\n \"files\": false");
    buf_addf(&b, ",\n \"left\": %u, \"unread\": %u\n}\n", w.left, w.unread);
    json_sum(b.data, jsum);
    if (same && !(procs_next && details_next) && !memcmp(jsum, last.json, sizeof jsum)) say("the checkpoint '%s' is as it was last kept: its files and session.json are not written again", name);
    else {
      int fd = open(json_next, O_WRONLY | O_CREAT | O_TRUNC, 0644);
      bool ok = fd >= 0 && write(fd, b.data, b.len) == (ssize_t)b.len && fsync(fd) == 0;
      if (fd >= 0 && close(fd) != 0) ok = false;
      if (!ok) { why = text("%s could not be written (%s)", json_next, strerror(errno)); unlink(json_next); unlink(files_next); }
      written = ok;
    }
    free(b.data);
  }
  /* All of it stored, session.json.new last: put in place. The new session is now the one kept, and settle() finishes
     this if it stops. */
  if (written) {
    if (unlink(json) != 0 && errno != ENOENT) why = text("%s could not be replaced (%s)", json, strerror(errno));
    else {
      /* (A session kept without files has none: an older session's go with the rest of it.) */
      if (unkept) unlink(files);
      else if (!same && rename(files_next, files) != 0) why = text("%s could not be put in place (%s)", files, strerror(errno));
      if (!why && details_next && rename(text("%s/" DETAILS BESIDE, dir), text("%s/" DETAILS, dir)) != 0) why = text("%s/" DETAILS " could not be put in place (%s)", dir, strerror(errno));
      if (!why && procs_next && rename(text("%s" BESIDE, procs), procs) != 0) why = text("%s could not be put in place (%s)", procs, strerror(errno));
      unlink(text("%s/" TAKEN, dir));
      if (!why && rename(json_next, json) != 0) why = text("%s could not be put in place (%s)", json, strerror(errno));
    }
  } else {
    /* (A keeping that changed only the frozen processes, or only the details: put in place.) */
    if (!why && details_next && rename(text("%s/" DETAILS BESIDE, dir), text("%s/" DETAILS, dir)) != 0) why = text("%s/" DETAILS " could not be put in place (%s)", dir, strerror(errno));
    if (!why && procs_next && rename(text("%s" BESIDE, procs), procs) != 0) why = text("%s could not be put in place (%s)", procs, strerror(errno));
  }
  telling = false;
  /* (What is kept now, for the next checkpoint; nothing, if it could not all be kept.) */
  forget_kept();
  if (!why && stat(files, &last.fst) == 0 && stat(json, &last.jst) == 0) {
    last.name = keep(name);
    memcpy(last.files, fsum, sizeof fsum);
    memcpy(last.json, jsum, sizeof jsum);
  }
  list_free(&kept);
  free(dir);
  free(files);
  free(json);
  free(files_next);
  free(json_next);
  free(procs);
  free(name);
  return why;
}

void session_suspend(void) {
  char *page = keep(option("system.suspend"));
  if (*page == '{') {
    const char *why = keep_snapshot(page);
    if (why) say("the session was not suspended: %s", why);
    set_option("system.suspend-state", why ? text("failed %s", why) : "done");
    /* (The next checkpoint is timed from the end of this keeping.) */
    session_every();
  }
  free(page);
}

/* ---- The sessions kept, and the page's chooser ------------------------------------------------------------- */

/* The page draws the chooser, over the desktop before it is shown; this program
   lists, deletes and resumes. It tells the page in the unstored option KEPT_OPTION, a JSON object whose "state" is
   "offer" (with "sessions", each its name, "about", "running" and "notes", the lines the chooser shows; "update"; and
   at times "ask", a session marked taken that Resume was pressed on, or "error"), "none" (none kept, or none left),
   "skipped" (the page said New session before they were known), "resuming" or "resumed" ("name": the session's windows
   and programs are back as far as they will be, and the cover may go); and between them "progress" (tell_progress). The page answers in CHOSEN_OPTION: "new",
   "resume\t<name>", "resume-anyway\t<name>" (asked about and confirmed), either with "\tfiles" (Resume as files and
   windows only: what was frozen is started again), "delete\t<name>" (confirmed on the card). */
#define KEPT_OPTION "system.sessions-kept"
#define CHOSEN_OPTION "system.session-chosen"
/* Whether a resumed session is kept to be resumed again (Configure's Checkpointing: off, used up, unless set). */
#define KEEP_OPTION "sessions.keep"
/* What a start does with the sessions kept (Configure's Checkpointing): "" offers them on the chooser; "new" offers
   none, a new session starting; "resume <name>" resumes that one without the chooser, if it can be (else the chooser,
   saying why). The read-only option ASK_OPTION (the page's ?sessions) has the chooser offered whatever it says. */
#define START_OPTION "sessions.start"
#define ASK_OPTION "system.sessions-ask"

struct kept { char *name, *about, *running, *notes[2], *taken; int nnotes; double time; bool exact, readable; };
static struct { struct kept *items; int n; bool exact, open; } chooser;

static int newest_first(const void *a, const void *b) {
  double x = ((const struct kept *)a)->time, y = ((const struct kept *)b)->time;
  return (x < y) - (x > y);
}

static void kept_free(void) {
  for (int i = 0; i < chooser.n; i++) {
    struct kept *k = &chooser.items[i];
    free(k->name); free(k->about); free(k->running); free(k->taken);
    for (int j = 0; j < k->nnotes; j++) free(k->notes[j]);
  }
  free(chooser.items);
  chooser.items = NULL;
  chooser.n = 0;
}

/* What a session keeps on storage: every file of its directory (all of a snapshot is there: nothing is shared between
   sessions), from the directory as listed: no file is read. */
static uint64_t kept_size(const char *dir) {
  uint64_t total = 0;
  DIR *d = opendir(dir);
  struct stat st;
  for (struct dirent *e; d && (e = readdir(d));) {
    if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
    char *path = keepf("%s/%s", dir, e->d_name);
    if (lstat(path, &st) == 0) total += S_ISDIR(st.st_mode) ? kept_size(path) : S_ISREG(st.st_mode) ? (uint64_t)st.st_size : 0;
    free(path);
  }
  if (d) closedir(d);
  return total;
}

/* The session the start resumes without the chooser ("resume <name>"), or NULL. */
static const char *default_session(void) {
  const char *start = option(START_OPTION);
  return !strncmp(start, "resume ", 7) && start[7] ? start + 7 : NULL;
}

/* The sessions in /home/!Boot/snapshots (those with a session.json), newest first. */
static void list_kept(void) {
  kept_free();
  chooser.exact = false;
  DIR *d = opendir(SNAPSHOTS);
  for (struct dirent *e; d && (e = readdir(d));) {
    if (e->d_name[0] == '.') continue;
    /* (One a keeping stopped part way through is made whole first.) */
    settle(text("%s/%s", SNAPSHOTS, e->d_name));
    char *path = keepf("%s/%s/session.json", SNAPSHOTS, e->d_name), *json = read_whole(path, JSON_MOST);
    free(path);
    if (!json) continue;
    struct kept k = { .name = keep(e->d_name) };
    struct stat st;
    uint64_t size = kept_size(text("%s/%s", SNAPSHOTS, e->d_name));
    const char *format = member(json, "format");
    long fmt = format ? strtol(format, NULL, 10) : 0;
    k.readable = fmt >= 1 && fmt <= 3;
    const char *t = member(json, "time");
    k.time = t ? strtod(t, NULL) : 0;
    struct list tasks = { 0 };
    strings_of(member(json, "tasks"), &tasks);
    char stamp[64] = "";
    time_t secs = (time_t)(k.time / 1000);
    struct tm tm;
    if (k.time > 0 && localtime_r(&secs, &tm)) strftime(stamp, sizeof stamp, "%a %d %b %H:%M", &tm);
    k.about = keepf("Suspended %s, %s.", *stamp ? stamp : "at a time not known", size_text(size));
    struct buf running = { 0 };
    if (!tasks.n) buf_add(&running, "Nothing to start again.");
    for (int i = 0; i < tasks.n; i++) buf_addf(&running, "%s%s", i ? ", " : "Running: ", tasks.items[i]);
    k.running = running.data;
    list_free(&tasks);
    /* (Its Terminal windows' programs resume as they were only on the version and build that froze them.) */
    if (stat(text("%s/%s/" PROCESSES, SNAPSHOTS, e->d_name), &st) == 0) {
      char *made = NULL;
      json_string(member(json, "system"), &made);
      chooser.exact = true;
      /* (Exact: what Resume carries on would be started again by Resume as files and windows only.) */
      k.exact = made && !strcmp(made, option("system.version"));
      k.notes[k.nnotes++] = k.exact ? keep("Its Terminal windows and desktop programs carry on as they were.")
                          : keepf("Made by OSSys %s: its programs will be started again.", made && *made ? made : "of another version");
      free(made);
    }
    free(json);
    /* (Taken: a resume of it began, here or elsewhere, and has not used it up.) */
    char *marker = read_whole(text("%s/%s/" TAKEN, SNAPSHOTS, e->d_name), 4096);
    if (marker) {
      long long since = 0;
      char at[64] = "";
      time_t s = sscanf(marker, "%lld", &since) == 1 ? (time_t)since : 0;
      if (s > 0 && localtime_r(&s, &tm)) strftime(at, sizeof at, "%a %d %b %H:%M", &tm);
      k.taken = keep(*at ? at : "a time not known");
      k.notes[k.nnotes++] = keepf("Being resumed elsewhere since %s.", k.taken);
      free(marker);
    }
    chooser.items = regrab(chooser.items, (size_t)(chooser.n + 1) * sizeof *chooser.items);
    chooser.items[chooser.n++] = k;
  }
  if (d) closedir(d);
  qsort(chooser.items, (size_t)chooser.n, sizeof *chooser.items, newest_first);
}

static bool listed(const char *name) {
  for (int i = 0; i < chooser.n; i++) if (!strcmp(chooser.items[i].name, name)) return true;
  return false;
}

/* The page told the sessions kept (and, at times, a question to ask about one, or why something failed). */
static void tell_kept(const char *ask, const char *error) {
  struct buf b = { 0 };
  buf_add(&b, "{\"state\": \"offer\", \"sessions\": [");
  for (int i = 0; i < chooser.n; i++) {
    struct kept *k = &chooser.items[i];
    buf_add(&b, i ? ", {\"name\": " : "{\"name\": ");
    buf_json(&b, k->name);
    buf_add(&b, ", \"about\": ");
    buf_json(&b, k->about);
    buf_add(&b, ", \"running\": ");
    buf_json(&b, k->running);
    buf_addf(&b, ", \"exact\": %s", k->exact ? "true" : "false");
    /* (Since when it is marked taken: the card says so when Resume asks about it.) */
    if (k->taken) { buf_add(&b, ", \"taken\": "); buf_json(&b, k->taken); }
    buf_add(&b, ", \"notes\": [");
    for (int j = 0; j < k->nnotes; j++) { if (j) buf_add(&b, ", "); buf_json(&b, k->notes[j]); }
    buf_add(&b, "]}");
  }
  /* (A waiting update is not taken while sessions keep programs frozen by this version.) */
  buf_addf(&b, "], \"update\": %s", chooser.exact && !strcmp(option("system.update"), "ready") ? "true" : "false");
  if (ask) { buf_add(&b, ", \"ask\": "); buf_json(&b, ask); }
  if (error) { buf_add(&b, ", \"error\": "); buf_json(&b, error); }
  buf_add(&b, "}");
  set_option(KEPT_OPTION, b.data);
  free(b.data);
}

/* How a resume goes, for the page's card: the stage ("fetch", "files", "settings", "programs") and, where it is
   measured, how far (done of total; a total of 0: not measured here). */
static void tell_progress(const char *stage, uint64_t done, uint64_t total) {
  set_option(KEPT_OPTION, text("{\"state\": \"progress\", \"stage\": \"%s\", \"done\": %llu, \"total\": %llu}", stage, (unsigned long long)done, (unsigned long long)total));
}

/* Each file of a session's directory brought here from the user's storage before anything is read: one byte of each
   read (never more: `processes` is the Wimp's to open), which has Dropbox's whole file fetched, so that the page can
   show the bytes come in (CloudFS counts them) as one stage, the session's size known. */
static void fetch_session(const char *name) {
  char *dir = keepf("%s/%s", SNAPSHOTS, name);
  tell_progress("fetch", 0, kept_size(dir));
  DIR *d = opendir(dir);
  for (struct dirent *e; d && (e = readdir(d));) {
    if (e->d_name[0] == '.' || !strcmp(e->d_name, TAKEN)) continue;
    char byte;
    int fd = open(text("%s/%s", dir, e->d_name), O_RDONLY);
    if (fd >= 0) { if (read(fd, &byte, 1) < 0) {} close(fd); }
  }
  if (d) closedir(d);
  free(dir);
}

static void tell_state(const char *state, const char *name) {
  struct buf b = { 0 };
  buf_addf(&b, "{\"state\": \"%s\", \"name\": ", state);
  buf_json(&b, name ? name : "");
  buf_add(&b, "}");
  set_option(KEPT_OPTION, b.data);
  free(b.data);
}

static int remove_one(const char *path, const struct stat *st, int kind, struct FTW *at) {
  (void)st; (void)at;
  return (kind == FTW_DP ? rmdir(path) : unlink(path)) == 0 ? 0 : 1;
}
static bool remove_session(const char *name) { forget_kept(); return nftw(text("%s/%s", SNAPSHOTS, name), remove_one, 16, FTW_DEPTH | FTW_PHYS) == 0; }
/* A session deleted by the user: the start's default no longer names it. */
static void forget_default(const char *name) {
  const char *was = default_session();
  if (!was || strcmp(was, name)) return;
  set_option(START_OPTION, "");
  say("the session '%s' was deleted: the start offers the sessions kept again", name);
}

/* ---- Resuming -------------------------------------------------------------------------------------------- */

static struct {
  char *name, *json; double delete_at;
  /* Waiting for the Terminal windows' shells to be thawed: until when, the Wimp's word before, and what is then to start again. */
  double thaw_until, look_at; char *before; struct list lines, not;
  /* The desktop programs thawed, by pid: their "program" lines are not started again. */
  struct list programs;
  /* Resume as files and windows only was chosen: what was frozen is started again, not thawed. */
  bool files_only;
  /* What of it did not come back: then the session is not deleted. */
  enum missing { NOTHING_MISSING, SETTINGS_MISSING, WORK_MISSING } missing;
} resuming;
#define KEPT_SAID "The suspended session is kept, to be resumed again at another start."
/* This resume's token, written in the marker. */
static char token[33];

bool session_resuming(void) { return resuming.json != NULL; }

/* The session being resumed was made by this version and build. (Of another's, its files back are all that can come.) */
static bool same_version(void) {
  char *made = NULL;
  json_string(member(resuming.json, "system"), &made);
  bool same = made && !strcmp(made, option("system.version"));
  free(made);
  return same;
}
static void missed(enum missing what) { if (what > resuming.missing) resuming.missing = what; }

/* The desktop programs thawed at the last resume, and when: one that ends within THAWED_WATCH_MS of it is said in the
   system's log, with how it ended, as its own console (left out at the freeze) can no longer show why. */
#define THAWED_WATCH_MS 60000
static struct { uint32_t pids[64]; int n; double at; } thawed;
void session_child_ended(uint32_t pid, uint32_t code, uint32_t sig) {
  for (int i = 0; i < thawed.n; i++) {
    if (thawed.pids[i] != pid) continue;
    double ms = now_ms() - thawed.at;
    if (ms < THAWED_WATCH_MS) say("the resumed program %u ended %.1f s after its thaw: %s", pid, ms / 1000, sig ? text("killed by signal %u", sig) : text("exit status %u", code));
    thawed.pids[i] = thawed.pids[--thawed.n];
    return;
  }
}

/* Marks the session taken and checks the mark is this resume's: NULL, or why not. */
static const char *take(const char *name) {
  unsigned char random_[16];
  if (getentropy(random_, sizeof random_) != 0) {
    unsigned long long mix = (unsigned long long)now_ms() * 2654435761ULL ^ (unsigned long long)getpid() << 32;
    for (int i = 0; i < 16; i++) { mix = mix * 6364136223846793005ULL + 1442695040888963407ULL; random_[i] = (unsigned char)(mix >> 56); }
  }
  for (int i = 0; i < 16; i++) snprintf(token + 2 * i, 3, "%02x", random_[i]);
  char *path = keepf("%s/%s/" TAKEN, SNAPSHOTS, name), *line = keepf("%lld %s\n", (long long)time(NULL), token);
  int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  bool ok = fd >= 0 && write(fd, line, strlen(line)) == (ssize_t)strlen(line) && fsync(fd) == 0;
  if (fd >= 0 && close(fd) != 0) ok = false;
  const char *why = ok ? NULL : text("it could not be marked as taken (%s)", strerror(errno));
  /* (Read back: another browser that wrote its own after this one wins. Without an atomic create in Dropbox this
     narrows the window in which both go on; it does not close it.) */
  char *back = ok ? read_whole(path, 4096) : NULL, mine[33] = "";
  if (ok && (!back || sscanf(back, "%*lld %32s", mine) != 1 || strcmp(mine, token))) why = "it is being resumed in another browser";
  free(back);
  free(line);
  free(path);
  return why;
}

/* A resume that did not get as far as starting the programs: its marker taken away, if it is still its own. */
static void untake(const char *name) {
  char *path = keepf("%s/%s/" TAKEN, SNAPSHOTS, name), *back = read_whole(path, 4096), mine[33] = "";
  if (back && *token && sscanf(back, "%*lld %32s", mine) == 1 && !strcmp(mine, token)) unlink(path);
  free(back);
  free(path);
}

/* The files back at once (before !Run); the rest once !Run has been acted on (session_booted). */
static void resume(const char *name) {
  fetch_session(name);
  char *path = keepf("%s/%s/session.json", SNAPSHOTS, name), *json = read_whole(path, JSON_MOST);
  free(path);
  resuming.missing = NOTHING_MISSING;
  const char *format = json ? member(json, "format") : NULL;
  long fmt = format ? strtol(format, NULL, 10) : 0;
  if (fmt < 1 || fmt > 3) {
    untake(name);
    message(text("The session '%s' could not be read: a new session starts.", name));
    free(json);
    return;
  }
  /* (Opened whole by the Wimp first: one changed, or sealed under another key or name, puts nothing back. A session
     kept without files, as with no key, has none to put back, and is whole.) */
  /* (Format 3: whether it has files is what its sealed parts say, not session.json: "none" from the Wimp.) */
  const char *none = member(json, "files");
  bool unkept = fmt < 3 && none && !strncmp(none, "false", 5);
  const char *said = unkept ? NULL : sealing("open", name);
  uint64_t size = 0;
  struct piped *p = NULL;
  FILE *in = said && !strncmp(said, TRANSFER, strlen(TRANSFER)) ? piped(said, "r", &size, &p) : NULL;
  char *refused = said && !in ? keep(said) : NULL;
  if (refused && !strcmp(refused, "none")) { free(refused); refused = NULL; unkept = true; }
  struct restored r = { 0 };
  bool read = unkept || (in && read_files(in, size, &p->at, &r));
  if (in) fclose(in);
  tell_progress("settings", 0, 0);
  say("session '%s': %u files put back%s%s", name, r.files, r.skipped ? text(", %u left as they were", r.skipped) : "", read ? "" : refused ? text(" (its files were refused: %s)", refused) : " (its files could not all be read)");
  /* Format 3: what it ran and its windows are in its sealed details, opened by the Wimp (only if they are this keeping's)
     and taken in beside session.json's own members. */
  if (fmt == 3) {
    const char *no = sealing(DETAILS, name);
    uint64_t size = 0;
    FILE *din = no && !strncmp(no, TRANSFER, strlen(TRANSFER)) ? piped(no, "r", &size, NULL) : NULL;
    char *d = NULL;
    if (din && size < JSON_MOST) {
      d = grab(size + 1);
      if (fread(d, 1, size, din) != size) { free(d); d = NULL; }
      else d[size] = 0;
    }
    if (din) { fclose(din); no = NULL; }
    else if (no && !strncmp(no, TRANSFER, strlen(TRANSFER))) no = "the Wimp's pipe could not be taken";
    const char *open = d ? strchr(d, '{') : NULL, *close = d ? strrchr(d, '}') : NULL, *end = strrchr(json, '}');
    if (open && close && end && close > open) {
      struct buf b = { 0 };
      buf_addn(&b, json, (size_t)(end - json));
      buf_add(&b, ",\n ");
      buf_addn(&b, open + 1, (size_t)(close - open - 1));
      buf_add(&b, "\n}\n");
      free(json);
      json = b.data;
    } else {
      message(text("The session '%s' is resumed without the programs it ran or its windows' places: they could not be opened (%s). " KEPT_SAID, name, no ? no : "they could not be read"));
      missed(WORK_MISSING);
    }
    free(d);
  }
  resuming.name = keep(name);
  resuming.json = json;
  if (!read || r.failed || r.differ || r.volumes_not.n) {
    struct buf b = { 0 };
    buf_addf(&b, "The session '%s' is resumed, but not all of its files are back:", name);
    if (refused) buf_addf(&b, " the kept files could not be opened: %s.", refused);
    else if (!read) buf_add(&b, " the kept files could not all be read.");
    if (r.failed) buf_addf(&b, " %u could not be written.", r.failed);
    if (r.differ) buf_addf(&b, " %u %s there already, with other contents, and left alone.", r.differ, r.differ == 1 ? "was" : "were");
    for (int i = 0; i < r.volumes_not.n; i++) buf_addf(&b, " %s is not in memory now.", r.volumes_not.items[i]);
    buf_add(&b, " " KEPT_SAID);
    missed(WORK_MISSING);
    message(b.data);
    free(b.data);
  }
  list_free(&r.volumes_not);
  free(refused);
  set_option("system.session-name", name);
}

/* A program's name looked up as the shell looks it up (PATH's directories in order; /bin and /usr/bin if PATH is not
   set): its path, or NULL if no directory has it, executable. */
static const char *on_path(const char *name) {
  const char *path = getenv("PATH");
  if (!path || !*path) path = "/bin:/usr/bin";
  for (const char *p = path;; p++) {
    const char *end = strchr(p, ':');
    size_t len = end ? (size_t)(end - p) : strlen(p);
    char *candidate = text("%.*s/%s", (int)(len ? len : 1), len ? p : ".", name);
    if (access(candidate, X_OK) == 0) return candidate;
    if (!end) return NULL;
    p = end;
  }
}

/* What the resumed session is to start again: "run" lines (a program the Filer had started, started again as a
   double-click would, in the directory of the first file it was given, else /home), "program" lines (the same, with
   the pid it had first: not started again if it was thawed), "viewer" lines (a directory viewer of
   the Filer's own, opened again) and "terminal" lines (a Terminal window's shell, in the directory it was in; the
   Terminal started with every directory, a window each). "service" lines are the Wimp's (a service thawed with the
   programs connected to it), passed over here. */
static void start_again(const struct list *lines, const struct list *thawed) {
  const char *dirs[64];
  uint32_t ndirs = 0;
  for (int k = 0; k < lines->n; k++) {
    char *line = lines->items[k];
    const char *argv[64];
    uint32_t argc = 0;
    for (char *f = line, *t; f && argc < 63; f = t) {
      t = strchr(f, '\t');
      if (t) *t++ = 0;
      argv[argc++] = f;
    }
    argv[argc] = NULL;
    /* (A Terminal window's shell frozen exactly has its pid third: not started again if it came back.) */
    if (argc >= 2 && !strcmp(argv[0], "terminal")) { if (ndirs < 64 && !(argc >= 3 && list_has(thawed, argv[2]))) dirs[ndirs++] = argv[1]; continue; }
    struct stat st;
    if (argc == 2 && !strcmp(argv[0], "viewer")) { if (stat(argv[1], &st) == 0 && S_ISDIR(st.st_mode)) view_open(argv[1]); continue; }
    const char **args = argv + 1;
    if (argc >= 3 && !strcmp(argv[0], "program")) {
      /* (Thawed: only said again what it was started as, for the next suspend.) */
      if (list_has(&resuming.programs, argv[1])) { started_as((uint32_t)strtoul(argv[1], NULL, 10), argv + 2, argc - 2); continue; }
      args++;
    } else if (strcmp(argv[0], "run")) continue;
    uint32_t n = argc - (uint32_t)(args - argv);
    if (n < 1 || !*args[0]) continue;
    /* (A program named without a path, as a shell would find it: each directory of PATH in turn, else /bin and /usr/bin.) */
    const char *found = strchr(args[0], '/') ? args[0] : on_path(args[0]);
    if (!found || (*found == '/' && stat(found, &st) != 0)) {
      list_add(&resuming.not, text("the program %s (it is not there)", args[0]));
      if (same_version()) missed(SETTINGS_MISSING);
      continue;
    }
    args[0] = found;
    const char *cwd = HOME;
    for (uint32_t i = 1; i < n; i++)
      if (args[i][0] == '/' && stat(args[i], &st) == 0) { cwd = S_ISDIR(st.st_mode) ? args[i] : parent(args[i]); break; }
    lend_again(args, n);
    start_program(args, n, cwd);
  }
  if (ndirs == 1) terminal_here(dirs[0]);
  else if (ndirs > 1 && ossys_system_service_admin_start_with(admin, "Terminal", (ossys_string_list_t){ dirs, ndirs }, NULL) != 0)
    for (uint32_t i = 0; i < ndirs; i++) terminal_here(dirs[i]);
}

/* Whether the session being resumed has Terminal windows' shells to thaw, made by this version and build: NULL if it
   has, else why not ("" if it has none). */
static const char *exact_why(void) {
  const char *e = json_space(member(resuming.json, "exact"));
  struct stat st;
  if (!e || *e != '[' || *json_space(e + 1) == ']') return "";
  if (!same_version()) {
    char *made = NULL;
    json_string(member(resuming.json, "system"), &made);
    const char *why = text("they were frozen by OSSys %s, and this is %s", made && *made ? made : "of another version", option("system.version"));
    free(made);
    return why;
  }
  return stat(text("%s/%s/" PROCESSES, SNAPSHOTS, resuming.name), &st) != 0 ? "their frozen processes are not there" : NULL;
}

/* The Wimp's word of a thaw: "<pid> thawed", or "<pid> <why not>\t<the programs of its tree>", a line each; "0 <why>" if
   none could be. Those thawed are added to `thawed`, and what did not come back to resuming.not, by name. */
static void thaw_word(const char *said, struct list *thawed) {
  char *word = keep(said);
  for (char *line = strtok(word, "\n"); line; line = strtok(NULL, "\n")) {
    char *why = strchr(line, ' '), *names = why ? strchr(why, '\t') : NULL;
    if (!why) continue;
    *why++ = 0;
    if (names) *names++ = 0;
    if (!strcmp(why, "thawed")) { list_add(thawed, line); continue; }
    char *not = keepf("%s (not carried on as it was: %s)", names && *names ? names : "what was running", why);
    if (!list_has(&resuming.not, not)) list_add(&resuming.not, not);
    free(not);
    missed(WORK_MISSING);
  }
  free(word);
}

/* A session some of which did not come back stays, to be resumed again: its marker goes at once, and what is kept from
   here on (a checkpoint, a suspend) has a name of its own, the first free of "<name> 2", "<name> 3"..., not over it.
   Where only settings are missing it has the session's own as ever: all of its work is here, to be kept again. */
static void keep_session(void) {
  struct stat st;
  char *name = NULL;
  untake(resuming.name);
  if (resuming.missing != WORK_MISSING) return;
  for (int i = 2; !name || lstat(text("%s/%s", SNAPSHOTS, name), &st) == 0; i++) {
    free(name);
    name = keepf("%.90s %d", resuming.name, i);
  }
  set_option("system.session-name", name);
  free(name);
}

/* The rest of a resume, once the Terminal windows' shells have been thawed (or not): the programs started again. */
static void resumed(void) {
  struct list thawed = { 0 };
  if (resuming.before && !strcmp(option("system.resumed-terminals"), resuming.before)) {
    list_add(&resuming.not, "the Terminal windows (not carried on as they were: the Terminal did not make them again in time)");
    missed(WORK_MISSING);
  } else if (resuming.before) thaw_word(option("system.resumed-terminals"), &thawed);
  start_again(&resuming.lines, &thawed);
  /* (The windows of what was thawed are back, and what is started again is on its way: the page's cover may go.) */
  tell_state("resumed", resuming.name);
  list_free(&thawed);
  list_free(&resuming.programs);
  list_free(&resuming.lines);
  free(resuming.before);
  resuming.before = NULL;
  resuming.thaw_until = 0;
  struct list not = resuming.not;
  memset(&resuming.not, 0, sizeof resuming.not);
  if (not.n) {
    struct buf b = { 0 };
    buf_addf(&b, "The session '%s' is resumed, but not all of it could be put back:", resuming.name);
    for (int i = 0; i < not.n; i++) buf_addf(&b, "%s %s", i ? ";" : "", not.items[i]);
    buf_add(&b, resuming.missing ? ". " KEPT_SAID : ".");
    message(b.data);
    free(b.data);
  }
  list_free(&not);
  free(resuming.json);
  resuming.json = NULL;
  if (resuming.missing) keep_session();
  else resuming.delete_at = now_ms() + DELETE_AFTER_MS;
}

void session_booted(void) {
  /* (Checkpoints, if they are chosen, are timed from here.) */
  session_every();
  if (!based) { config_now(&base); based = true; }
  if (!resuming.json) return;
  const char *config = member(resuming.json, "config");
  if (config && !config_apply(config, &resuming.not) && same_version()) missed(SETTINGS_MISSING);
  const char *layout = member(resuming.json, "layout"), *end = json_skip(layout);
  if (layout && end) set_option("system.resume-layout", text("%.*s", (int)(end - layout), layout));
  tell_progress("programs", 0, 0);
  strings_of(member(resuming.json, "resume"), &resuming.lines);
  /* The Terminal windows' shells first, made again as they were: the Terminal is handed the frozen
     processes and asks the Wimp, which says what came back. Then the rest (session_tick). */
  const char *why = exact_why();
  if (!why && resuming.files_only) why = "files and windows only was chosen";
  if (why && *why) {
    list_add(&resuming.not, text("Terminal windows and desktop programs were started again, not carried on as they were (%s)", why));
    if (same_version()) missed(WORK_MISSING);
  }
  if (why) { resumed(); return; }
  /* The desktop programs frozen exactly, made again with their windows: the Filer's children again. */
  static ossys_handle session;
  ossys_u32_list_t back = { 0 };
  if ((session || ossys_lookup(OSSYS_DESKTOP_SESSION, &session) == 0) && ossys_desktop_session_resume_programs(session, resuming.name, &back, NULL) == 0) {
    struct list came = { 0 };
    thaw_word(option("system.resumed-programs"), &came);
    list_free(&came);
    for (uint32_t i = 0; i < back.len; i++) {
      list_add(&resuming.programs, text("%u", back.items[i]));
      if (i == 0) { thawed.n = 0; thawed.at = now_ms(); }
      if (thawed.n < 64) thawed.pids[thawed.n++] = back.items[i];
    }
  }
  /* (The Terminal only if a shell was frozen: a "terminal" line with its pid.) */
  bool shells = false;
  for (int k = 0; k < resuming.lines.n && !shells; k++) {
    const char *l = resuming.lines.items[k], *tab = strchr(l, '\t');
    shells = !strncmp(l, "terminal\t", 9) && tab && strchr(tab + 1, '\t');
  }
  if (!shells) { resumed(); return; }
  resuming.before = keep(option("system.resumed-terminals"));
  resuming.thaw_until = now_ms() + RESUME_WAIT_MS;
  resuming.look_at = now_ms() + RESUME_POLL_MS;
  terminal_here(text("%s/%s/" PROCESSES, SNAPSHOTS, resuming.name));
}

/* Resuming uses the session up: deleted once the resumed session has been up ten seconds, if all of it came back
   (resuming.missing) and sessions are not kept. */
/* Checkpoints: with a number of minutes chosen (the stored option sessions.checkpoint; Configure's Checkpointing),
   the session is kept that long after the last one finished (under the name of the session it was resumed from, so
   that one is brought up to date; as "Automatic" if it was started new), and only if the user has done something
   since (the Wimp's count, "system.activity"). The Wimp is asked (the unstored option "system.checkpoint"), and hands
   the snapshot over as for a suspend; the session carries on. Not while /home is not the user's storage, nor while
   a session is being resumed. */
#define EVERY_OPTION "sessions.checkpoint"
#define CHECKPOINT_NAME "Automatic"
static struct { double due; char seen[24], name[104]; } checkpoints;
static double every_ms(void) {
  int minutes = atoi(option(EVERY_OPTION));
  return minutes > 0 && minutes <= 1440 ? minutes * 60000.0 : 0;
}
/* The interval changed, or a snapshot has just been kept: the next is timed from now. */
void session_every(void) {
  double every = every_ms();
  checkpoints.due = every > 0 ? now_ms() + every : 0;
}
/* Asks for a checkpoint under `name` if the user has done something since the last, or it is under another name: NULL,
   or why none was asked for. */
static const char *checkpoint(const char *name) {
  char now[sizeof checkpoints.seen];
  snprintf(now, sizeof now, "%s", option("system.activity"));
  session_every();
  if (!home_provider()) return "/home is not connected";
  if (session_resuming()) return "a session is being resumed";
  if (!strcmp(now, checkpoints.seen) && !strcmp(name, checkpoints.name)) return "nothing has been done since the last";
  memcpy(checkpoints.seen, now, sizeof now);
  snprintf(checkpoints.name, sizeof checkpoints.name, "%s", name);
  set_option("system.checkpoint", name);
  return NULL;
}
/* The name a checkpoint takes when none is given: the resumed session's own, else "Automatic". */
static const char *checkpoint_name(void) {
  const char *mine = option("system.session-name");
  return *mine ? mine : CHECKPOINT_NAME;
}
static void checkpoint_due(void) { checkpoint(checkpoint_name()); }
/* A phone has left OSSys, and may end it (the page says so, "system.away"): the same now, for a user who has chosen
   checkpoints, timed or for this alone (EVERY_OPTION "away", which no timer is set for). */
void session_away(void) {
  if (!strcmp(option("system.away"), "on") && *option(EVERY_OPTION)) checkpoint_due();
}
/* `filer session checkpoint [<name>]`: the same, asked for by hand or by a scheduled task. */
const char *session_checkpoint(const char *name) {
  if (name && (!*name || *name == '.' || strchr(name, '/') || strlen(name) > 100)) return "a session's name has no '/', does not start with '.', and is at most 100 bytes";
  /* (Nothing done since the last is no failure: a scheduled task asks every time.) */
  const char *why = checkpoint(name ? name : checkpoint_name());
  return why && !strncmp(why, "nothing", 7) ? NULL : why;
}
double session_due(void) {
  if (resuming.thaw_until > 0) return resuming.look_at;
  double due = resuming.delete_at > 0 ? resuming.delete_at : -1;
  if (checkpoints.due > 0 && (due < 0 || checkpoints.due < due)) due = checkpoints.due;
  return due;
}
void session_tick(void) {
  if (checkpoints.due > 0 && checkpoints.due <= now_ms() && resuming.thaw_until <= 0) { checkpoint_due(); return; }
  if (resuming.thaw_until > 0) {
    if (strcmp(option("system.resumed-terminals"), resuming.before) || now_ms() >= resuming.thaw_until) resumed();
    else resuming.look_at = now_ms() + RESUME_POLL_MS;
    return;
  }
  if (resuming.delete_at <= 0 || resuming.delete_at > now_ms()) return;
  resuming.delete_at = 0;
  /* Kept (Configure's Checkpointing, the stored option sessions.keep): it stays, to be resumed again; only this
     resume's marker goes, so "taken" still means a resume under way (or one that did not finish). */
  /* (The start's default too: it is resumed at every start until another is chosen.) */
  bool kept = option_on(KEEP_OPTION);
  const char *start = default_session();
  if (kept || (start && !strcmp(start, resuming.name))) { untake(resuming.name); return; }
  if (!remove_session(resuming.name)) say("the resumed session '%s' could not be deleted from %s", resuming.name, SNAPSHOTS);
}

/* From now on pids are given from a number of this run's own up, and in a resumed session above those its processes had.
   At this program's start, before the user can start anything, a number taken at random, always of five digits: a
   session is suspended in one run and resumed in another, and what the user started in either before /home was connected
   (the sessions kept were not known yet) must not have the numbers of the other's. Boot's programs are below 1000. The
   Wimp numbers windows and icons after it. Then again once a session to be resumed is known. */
void session_pids(void) {
  const char *top = resuming.json ? member(resuming.json, "top") : NULL;
  long n = top ? strtol(top, NULL, 10) : 0;
  if (!resuming.json) {
    uint32_t random_ = 0;
    if (getentropy(&random_, sizeof random_) != 0) random_ = (uint32_t)now_ms() * 2654435761U >> 8;
    n = 10000 + (long)(random_ % 80000);
  }
  const char *why = NULL;
  if (!command(n > 0 ? text("sessionpids %ld", n + 1) : "sessionpids", &why)) say("pids could not be kept for a session's programs (%s)", why ? why : "?");
}

/* ---- The offer ------------------------------------------------------------------------------------------- */

static void chosen(const char *resume_name, bool files_only);

/* The session the start resumes without the chooser: marked taken and resumed (true), unless it is no longer kept, cannot
   be read, is marked taken already (a resume under way elsewhere, or one that did not finish) or cannot be marked; then
   the chooser is offered, saying why (false). */
static bool resume_default(const char *name) {
  struct kept *k = NULL;
  for (int i = 0; i < chooser.n && !k; i++) if (!strcmp(chooser.items[i].name, name)) k = &chooser.items[i];
  const char *why = !k ? "it is no longer kept" : !k->readable ? "its session.json cannot be read"
                  : k->taken ? text("it has been marked as being resumed since %s, in another browser or by a resume that did not finish", k->taken)
                  : take(name);
  if (!why) { chosen(name, false); return true; }
  char *error = keep(text("The session '%s', which the start resumes, was not resumed: %s.", name, why));
  say("%s", error);
  tell_kept(NULL, error);
  free(error);
  return false;
}

/* Once /home is connected and its !Boot acted on: the sessions kept are told to the page, which shows its chooser (true:
   !Run waits for the choice, which calls home_carry_on); or the session the start resumes is resumed at once, the page
   told only that it is being resumed. With none kept, the page is told so (it then forgets its note that some may be)
   and the cost is reading one directory. */
bool session_offer(void) {
  if (option_on("system.shell") || option_on("system.sessions-offered") || !home_provider()) return false;
  set_option("system.sessions-offered", "on");
  list_kept();
  /* (The page takes no update while sessions keep processes frozen by this version.) */
  set_option("system.exact-sessions", chooser.exact ? "some" : "none");
  /* (New session was chosen on the page's card before they were known: none offered, all kept. Configure's "new": none
     offered at any start, which the page is told as "none", so that it no longer covers the desktop waiting for them.) */
  bool skipped = !strcmp(option(CHOSEN_OPTION), "new"), ask = option_on(ASK_OPTION);
  bool fresh = !ask && !strcmp(option(START_OPTION), "new");
  if (chooser.n == 0 || skipped || fresh) {
    tell_state(chooser.n && !fresh ? "skipped" : "none", NULL);
    kept_free();
    return false;
  }
  chooser.open = true;
  char *name = ask || !default_session() ? NULL : keep(default_session());
  bool resumed_now = name && resume_default(name);
  free(name);
  if (!resumed_now && !name) tell_kept(NULL, NULL);
  return true;
}

/* The choice made: the session resumed (the page's cover stays until it is), or none; then !Run. */
static void chosen(const char *resume_name, bool files_only) {
  char *name = resume_name ? keep(resume_name) : NULL;
  chooser.open = false;
  kept_free();
  resuming.files_only = files_only;
  if (name) {
    tell_state("resuming", name);
    resume(name);
    /* (One that could not be read: a new session starts, and the page is told it may show it.) */
    if (!resuming.json) tell_state("resumed", name);
  }
  free(name);
  home_carry_on();
}

/* Resume chosen: marked taken first (one that already is: the page asks about it first), then resumed. The marker is
   looked for now, not in the list the page was given, which another browser may have overtaken since it was read. */
static void resume_chosen(const char *name, bool asked, bool files_only) {
  struct stat st;
  if (!asked && lstat(text("%s/%s/" TAKEN, SNAPSHOTS, name), &st) == 0) {
    list_kept();
    tell_kept(name, NULL);
    return;
  }
  const char *why = take(name);
  if (!why) { chosen(name, files_only); return; }
  char *error = keep(text("The session '%s' was not resumed: %s.", name, why));
  list_kept();
  if (chooser.n == 0) { message(error); tell_state("none", NULL); chosen(NULL, false); }
  else tell_kept(NULL, error);
  free(error);
}

/* The page's answer (the unstored option system.session-chosen), acted on only while its chooser is up and only for a
   session it was offered. */
void session_choice(void) {
  char *said = keep(option(CHOSEN_OPTION)), *name = strchr(said, '\t'), *how = NULL;
  if (name) *name++ = 0;
  /* (A third word "files": Resume as files and windows only.) */
  if (name && (how = strchr(name, '\t'))) *how++ = 0;
  if (!chooser.open) { free(said); return; }
  if (!strcmp(said, "new")) chosen(NULL, false);
  else if (!name || !listed(name)) {}
  else if (!strcmp(said, "resume") || !strcmp(said, "resume-anyway")) resume_chosen(name, !strcmp(said, "resume-anyway"), how && !strcmp(how, "files"));
  else if (!strcmp(said, "delete")) {
    forget_default(name);
    char *error = remove_session(name) ? NULL : keep(text("The session '%s' could not be deleted.", name));
    list_kept();
    if (chooser.n == 0) { if (error) message(error); tell_state("none", NULL); chosen(NULL, false); }
    else tell_kept(NULL, error);
    free(error);
  }
  free(said);
}

/* ---- Renaming ---------------------------------------------------------------------------------------------- */

/* A session's name as Suspend takes it (the Wimp's SESSION_NAME): not starting with '.', no '/' or control
   characters, at most 100 bytes. */
static bool name_ok(const char *name) {
  size_t len = strlen(name);
  if (!len || len > 100 || *name == '.') return false;
  for (const unsigned char *p = (const unsigned char *)name; *p; p++) if (*p == '/' || *p < 0x20) return false;
  return true;
}

/* A file copied whole and stored (fsync): NULL, or why not. */
static const char *copy_file(const char *from, const char *to) {
  static char block[BLOCK];
  int in = open(from, O_RDONLY), out = in < 0 ? -1 : open(to, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  const char *why = in < 0 || out < 0 ? strerror(errno) : NULL;
  for (ssize_t got; !why && (got = read(in, block, BLOCK)) != 0;)
    if (got < 0 || write(out, block, (size_t)got) != got) why = strerror(errno);
  if (!why && fsync(out) != 0) why = strerror(errno);
  if (out >= 0 && close(out) != 0 && !why) why = strerror(errno);
  if (in >= 0) close(in);
  return why ? text("%s could not be copied (%s)", from, why) : NULL;
}

/* A directory of files (a session's packs) copied into a new one: NULL, or why not. */
static const char *copy_dir(const char *from, const char *to) {
  if (mkdir(to, 0755) != 0 && errno != EEXIST) return text("%s could not be made (%s)", to, strerror(errno));
  DIR *d = opendir(from);
  if (!d) return text("%s could not be read (%s)", from, strerror(errno));
  const char *why = NULL;
  for (struct dirent *e; !why && (e = readdir(d));)
    if (strcmp(e->d_name, ".") && strcmp(e->d_name, "..")) why = copy_file(text("%s/%s", from, e->d_name), text("%s/%s", to, e->d_name));
  closedir(d);
  return why;
}

/* Where a directory cannot be renamed (a host folder): the session copied whole into the new one, session.json last
   (only then is it offered), then the old one removed, session.json first (so it is not offered half gone). Stopped
   while copying: the old session is as it was, beside a directory without a session.json, which is not offered.
   Stopped while removing: the new one is whole, and what is left of the old is not offered. */
static const char *copy_session(const char *from, const char *to) {
  char *a = keepf("%s/%s", SNAPSHOTS, from), *b = keepf("%s/%s", SNAPSHOTS, to);
  const char *why = mkdir(b, 0755) == 0 ? NULL : text("%s could not be made (%s)", b, strerror(errno));
  DIR *d = why ? NULL : opendir(a);
  struct stat st;
  if (!why && !d) why = text("%s could not be read (%s)", a, strerror(errno));
  /* (A part sealed again for the new name is copied as the part; the old seal is not.) */
  for (struct dirent *e; d && !why && (e = readdir(d));) {
    const char *n = e->d_name, *dot = strrchr(n, '.');
    if (!strcmp(n, ".") || !strcmp(n, "..") || !strcmp(n, "session.json") || !strcmp(n, TAKEN)) continue;
    /* (The frozen processes' packs, each a file named by its id, bound to the session's id and not its name: copied as they are.) */
    if (!strcmp(n, "packs")) { why = copy_dir(text("%s/%s", a, n), text("%s/%s", b, n)); continue; }
    if (dot && !strcmp(dot, ".renamed")) why = copy_file(text("%s/%s", a, n), text("%s/%.*s", b, (int)(dot - n), n));
    else if (lstat(text("%s/%s.renamed", a, n), &st) != 0) why = copy_file(text("%s/%s", a, n), text("%s/%s", b, n));
  }
  if (d) closedir(d);
  if (!why) why = copy_file(text("%s/session.json", a), text("%s/session.json", b));
  if (why) {
    if (!remove_session(to)) say("the incomplete copy %s could not be removed", b);
    for (size_t i = 0; i < COUNT(SEALED); i++) unlink(text("%s/%s.renamed", a, SEALED[i]));
  } else {
    unlink(text("%s/session.json", a));
    if (!remove_session(from)) say("what is left of %s could not all be removed", a);
  }
  free(a);
  free(b);
  return why;
}

/* session.json's "name" made the new one: written beside, then put in its place. */
static void rename_json(const char *to) {
  char *path = keepf("%s/%s/session.json", SNAPSHOTS, to), *json = read_whole(path, JSON_MOST);
  const char *at = json ? member(json, "name") : NULL, *end = at ? json_skip(at) : NULL;
  if (end) {
    struct buf b = { 0 };
    buf_addn(&b, json, (size_t)(at - json));
    buf_json(&b, to);
    buf_add(&b, end);
    char *beside = keepf("%s.new", path);
    int fd = open(beside, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    bool ok = fd >= 0 && write(fd, b.data, b.len) == (ssize_t)b.len && fsync(fd) == 0;
    if (fd >= 0 && close(fd) != 0) ok = false;
    if (!ok || rename(beside, path) != 0) { unlink(beside); say("%s still names the session as it was", path); }
    free(beside);
    free(b.data);
  }
  free(json);
  free(path);
}

/* Renames a suspended session (Configure's Checkpointing asks: `filer session rename <from>
   <to>`). Refused: a name Suspend would not take, one already kept (whatever its case, as Dropbox has
   it), a session being resumed (its marker "taken"). Its frozen processes and its files, sealed under its name, are
   sealed again for the new name first (the Wimp's session.reseal: "processes.renamed" beside "processes",
   "files.renamed" beside "files"); then the directory is renamed and each new seal put in the old one's place. Stopped
   before the directory is renamed: the session is as it was (the new seals, left beside, are not its: the next suspend
   or rename under the name removes them). Stopped after: the session has its new name and both seals of each, and a
   resume, finding "processes" (or "files") will not open, takes "processes.renamed" ("files.renamed"). Where a
   directory cannot be renamed, the session is copied (copy_session). */
const char *session_rename(const char *from, const char *to) {
  if (!home_provider()) return "/home is not connected";
  if (!name_ok(from) || !name_ok(to)) return "a session's name has no '/' or control characters, does not start with '.', and is at most 100 bytes";
  struct stat st;
  if (stat(text("%s/%s/session.json", SNAPSHOTS, from), &st) != 0) return text("no session '%s' is kept", from);
  if (!strcmp(from, to)) return NULL;
  DIR *d = opendir(SNAPSHOTS);
  bool used = false;
  for (struct dirent *e; d && !used && (e = readdir(d));) used = strcmp(e->d_name, from) && !strcasecmp(e->d_name, to);
  if (d) closedir(d);
  if (used) return text("a session named '%s' is already kept", to);
  if (lstat(text("%s/%s/" TAKEN, SNAPSHOTS, from), &st) == 0) return "it is being resumed, here or in another browser (or a resume of it did not finish)";
  char *a = keepf("%s/%s", SNAPSHOTS, from), *b = keepf("%s/%s", SNAPSHOTS, to);
  forget_kept();
  bool sealed = false;
  for (size_t i = 0; i < COUNT(SEALED); i++) {
    unlink(text("%s/%s.renamed", a, SEALED[i]));
    if (lstat(text("%s/%s", a, SEALED[i]), &st) == 0) sealed = true;
  }
  const char *why = NULL;
  if (sealed) {
    static ossys_handle session;
    const char *said = NULL;
    if (!session && ossys_lookup(OSSYS_DESKTOP_SESSION, &session) != 0) { session = 0; why = "the Wimp's sessions could not be reached"; }
    else if (ossys_desktop_session_reseal(session, from, to, &said, NULL) != 0) why = "the Wimp would not seal its frozen programs and files again";
    else if (said && *said) why = text("its frozen programs and files could not be sealed for the new name (%s)", said);
  }
  if (!why) {
    if (rename(a, b) == 0) {
      for (size_t i = 0; i < COUNT(SEALED); i++)
        if (lstat(text("%s/%s.renamed", b, SEALED[i]), &st) == 0 && rename(text("%s/%s.renamed", b, SEALED[i]), text("%s/%s", b, SEALED[i])) != 0)
          say("session '%s': its new seal of %s stays beside the old one (%s); a resume takes it", to, SEALED[i], strerror(errno));
    } else why = copy_session(from, to);
  }
  if (!why) {
    rename_json(to);
    /* (The session running now, resumed from it, is suspended under its new name by default; the start's default follows it.) */
    if (!strcmp(option("system.session-name"), from)) set_option("system.session-name", to);
    const char *start = default_session();
    if (start && !strcmp(start, from)) set_option(START_OPTION, text("resume %s", to));
    say("session '%s' renamed '%s'", from, to);
  }
  free(a);
  free(b);
  return why;
}

/* Deletes a suspended session (Configure's Checkpointing asks: `filer session delete <name>`), whatever it holds; the
   start's default, if it named it, goes back to offering the sessions kept. */
const char *session_delete(const char *name) {
  if (!home_provider()) return "/home is not connected";
  if (!name_ok(name)) return "a session's name has no '/' or control characters, does not start with '.', and is at most 100 bytes";
  struct stat st;
  if (lstat(text("%s/%s", SNAPSHOTS, name), &st) != 0 || !S_ISDIR(st.st_mode)) return text("no session '%s' is kept", name);
  forget_default(name);
  return remove_session(name) ? NULL : text("%s/%s could not all be deleted (%s)", SNAPSHOTS, name, strerror(errno));
}
