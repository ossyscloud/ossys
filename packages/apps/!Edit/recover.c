/* Recovery copies: what a document with unsaved changes holds, kept quietly in /home/!Boot/Recovery so that a
   closed tab or a crash does not lose it. The document's own file changes only at Save, as on RISC OS.

   A copy is written RECOVERY_PAUSE after the last change, at most once every RECOVERY_GAP for a document, and
   at the latest RECOVERY_LONGEST after the first change it does not yet hold (so steady typing is kept too); only
   if the text differs from the copy already written, never for more than RECOVERY_MOST bytes (a text grown past it
   has its older copy deleted, and is not read again for a copy until it is smaller), and only while /home is the
   user's storage, connected (with /home in memory a crash loses the copy as well; with Dropbox each write is an
   upload, hence the pauses): a copy due while /home is offline is tried again a RECOVERY_GAP later. Only for a
   document under /home, on /home's own filing system (the owner's decision of 23 Dec 2026): none for one opened
   from a host folder, a memory folder, /tmp or anywhere else, whose text would otherwise go where the user did not
   put it. An untitled document's copy is sealed (24 Dec 2026, the owner's decision): sealed by the Wimp with the
   account's key for suspended sessions, as a session's sealed parts are (seal-copy, open-copy), so that the storage
   holds no plain text of a document that has no file; where there is no key (no sign-in, offline) it has no copy at
   all, and nothing says so. It is written beside, then renamed over, mode 0600.
   It goes as soon as the document holds no unsaved changes: saved, discarded, closed unchanged, undone back to what
   was saved, or Quit's Discard (a delete that fails is tried again). A window the Wimp closed over Edit's head keeps
   its copy.

   While this Edit holds a copy, its mark ".e<mark>.live" beside them says it is running: its pid, when it was last
   renewed (ms since the epoch) and how often it is renewed (LIVE_EVERY), every LIVE_EVERY. Another Edit (the same
   /home in another browser, or this browser after a crash) offers a copy only when its owner's mark is gone or stale
   by a clear margin (LIVE_STALE renewals missed, so ten minutes by default, well beyond clocks that differ); and
   not then if a kept suspended session holds that Edit (its pid on a `program` line of the session's session.json:
   among its `resume` lines, or, where the rest is sealed in the session's details, its `programs`, which the Wimp
   keeps without arguments for this): the copy is that session's, its Edit carrying on with it when it is resumed.

   A copy is one file: a header, a blank line, then the text (UTF-8, lines ending in \n, as the window has it):
       OSSys Edit recovery 1
       path <the document's whole path; nothing after the space for one never saved>
       mtime <its file's modification time when last opened or saved, seconds.nanoseconds; 0 if there was none>
       written <when the copy was written, seconds since the epoch>
   (a document recovered from before its file changed keeps the copy's mtime, so that a second crash still says so);
   an untitled document's copy is all of that sealed (it starts "OSSYS-SEALED"), opened again before it is read.
   named e<this Edit's own mark>-<the document's window number>, so that two documents of one leaf name, and
   untitled ones, never share a copy, and this Edit knows its own.

   At Edit's start (and when handed "recover", by the Filer's message that there are recovered documents), every
   copy that is not this Edit's is offered, one box at a time: Recover opens its text as a document with unsaved
   changes under its original name (its copy carried on as the new document's), Discard deletes the copy at once,
   and closing the box leaves it for next time. If the file has changed since the copy was made, the box says
   so, the title says "(changed since)", and Save goes to the save box rather than over the file. */
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#include "edit.h"

#define RECOVERY_DIR "/home/!Boot/Recovery"
#define SNAPSHOTS "/home/!Boot/snapshots"
#define RECOVERY_MOST (1024 * 1024)
#define HEADER "OSSys Edit recovery 1\n"
#define LIVE_HEADER "OSSys Edit live 1\n"
/* An owner's mark missed this many renewals is stale. */
#define LIVE_STALE 5

/* The intervals (ms): EDIT_RECOVERY_MS sets the pause, and the others follow it (for tests). */
static long long pause_ms = 30000, gap_ms = 60000, longest_ms = 120000, live_every = 120000;
/* This Edit's mark, in the names of its copies; and when its live mark was last written (now_ms; 0: none there). */
static char mark[24];
static long long live_at;

long long now_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * 1000LL + t.tv_nsec / 1000000;
}

/* FNV-1a, as doc.c compares a text with what was saved. */
static uint64_t hash_of(const char *s, size_t n) {
  uint64_t h = 14695981039346656037ULL;
  for (size_t i = 0; i < n; i++) h = (h ^ (unsigned char)s[i]) * 1099511628211ULL;
  return h;
}

/* Whether /home is the user's storage, connected: only then are copies kept. */
static bool home_kept(void) {
  const char *home = "";
  char provider[32] = "", state[32] = "";
  if (ossys_desktop_wimp_get_option(ossys_wimp(), "system.home", &home) != 0 || !home) return false;
  return sscanf(home, "%31s %31s", provider, state) == 2 && strcmp(provider, "memory") && !strcmp(state, "online");
}

void recovery_start(void) {
  const char *ms = getenv("EDIT_RECOVERY_MS");
  if (ms && atoll(ms) > 0) { pause_ms = atoll(ms); gap_ms = 2 * pause_ms; longest_ms = 4 * pause_ms; live_every = 2 * pause_ms; }
  struct timespec t;
  clock_gettime(CLOCK_REALTIME, &t);
  snprintf(mark, sizeof mark, "%llx", (unsigned long long)(t.tv_sec * 1000000000LL + t.tv_nsec) ^ (unsigned long long)getpid() << 40);
}

void recovery_stamp(struct doc *d) {
  struct stat st;
  d->mtime_s = d->path && stat(d->path, &st) == 0 ? (long long)st.st_mtim.tv_sec : 0;
  d->mtime_ns = d->path && d->mtime_s ? (long)st.st_mtim.tv_nsec : 0;
}

void recovery_changed(struct doc *d) {
  d->changed_at = now_ms();
  if (!d->unwritten_at) d->unwritten_at = d->changed_at;
}

static long long wall_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_REALTIME, &t);
  return t.tv_sec * 1000LL + t.tv_nsec / 1000000;
}

static char *live_path(const char *owner) { return keepf(RECOVERY_DIR "/.e%s.live", owner); }

/* This Edit's live mark written (renewed), or deleted when it holds no copy. */
static void live_renew(void) {
  char *path = live_path(mark), *beside = keepf("%s.new", path);
  char *text = keepf(LIVE_HEADER "pid %d\nalive %lld\nevery %lld\n", (int)getpid(), wall_ms(), live_every);
  FILE *f = fopen(beside, "w");
  bool ok = f && fputs(text, f) >= 0;
  if (f && fclose(f) != 0) ok = false;
  if (ok && rename(beside, path) == 0) live_at = now_ms();
  else unlink(beside);
  free(text);
  free(beside);
  free(path);
}
static bool holds_copies(void) {
  for (struct doc *d = docs; d; d = d->next) if (d->copy) return true;
  return false;
}
static void live_drop(void) {
  if (!live_at || holds_copies()) return;
  char *path = live_path(mark);
  if (unlink(path) == 0 || errno == ENOENT) live_at = 0;
  free(path);
}

void recovery_remove(struct doc *d) {
  if (d->copy) {
    /* (A delete /home refused, offline: the copy is kept to be deleted at the next tick, not left to be offered as current.) */
    if (unlink(d->copy) == 0 || errno == ENOENT) { free(d->copy); d->copy = NULL; }
    else d->written_at = now_ms();
  }
  d->copy_len = 0;
  d->copy_hash = 0;
  d->unwritten_at = 0;
  live_drop();
}

void recovery_remove_all(void) {
  for (struct doc *d = docs; d; d = d->next) recovery_remove(d);
}

/* When the document's copy is next due (ms, on now_ms's clock), or -1 if none is. */
static long long due_of(const struct doc *d) {
  /* (A copy left to delete: tried again a gap later.) */
  if (!d->modified && d->copy) return d->written_at + gap_ms;
  if (!d->modified || !d->unwritten_at) return -1;
  long long due = d->changed_at + pause_ms, latest = d->unwritten_at + longest_ms;
  if (latest < due) due = latest;
  if (d->written_at && due < d->written_at + gap_ms) due = d->written_at + gap_ms;
  return due;
}

long long recovery_due(void) {
  long long due = -1;
  for (struct doc *d = docs; d; d = d->next) {
    long long at = due_of(d);
    if (at >= 0 && (due < 0 || at < due)) due = at;
  }
  /* (The live mark renewed while copies are held.) */
  if (live_at && holds_copies() && (due < 0 || live_at + live_every < due)) due = live_at + live_every;
  return due;
}

/* Whether a document's file is under /home, on /home's own filing system (one not there yet: where it would be). */
static bool under_home(const char *path) {
  char *real = realpath(path, NULL);
  if (!real) {
    char *dir = keep(path), *slash = strrchr(dir, '/');
    if (slash && slash != dir) *slash = 0;
    real = slash ? realpath(dir, NULL) : NULL;
    free(dir);
    if (!real) return false;
  }
  struct stat home, st;
  bool ok = (!strncmp(real, "/home/", 6) || !strcmp(real, "/home")) && stat("/home", &home) == 0 && stat(real, &st) == 0 && st.st_dev == home.st_dev;
  free(real);
  return ok;
}

/* Writes the whole of `data` to a new file beside `path`, then renames it over `path`. */
static bool write_copy(const char *path, const char *head, const char *text, size_t n) {
  char *beside = keepf(RECOVERY_DIR "/.%s.new", strrchr(path, '/') + 1);
  int fd = open(beside, O_WRONLY | O_CREAT | O_TRUNC, 0600);
  bool ok = fd >= 0;
  const char *parts[2] = { head, text };
  size_t sizes[2] = { strlen(head), n };
  for (int p = 0; ok && p < 2; p++)
    for (size_t at = 0; ok && at < sizes[p];) {
      ssize_t w = write(fd, parts[p] + at, sizes[p] - at);
      if (w < 0 && errno == EINTR) continue;
      if (w <= 0) ok = false; else at += (size_t)w;
    }
  if (fd >= 0 && close(fd) != 0) ok = false;
  if (ok) ok = rename(beside, path) == 0;
  if (!ok) unlink(beside);
  free(beside);
  return ok;
}

/* A document's copy written to `path`: an untitled one's sealed first (none written where it cannot be: no key). */
static bool put_copy(const char *path, const struct doc *d, const char *head, const char *text, size_t n) {
  if (d->path) return write_copy(path, head, text, n);
  size_t h = strlen(head);
  char *all = malloc(h + n + 1);
  if (!all) return false;
  memcpy(all, head, h);
  memcpy(all + h, text, n);
  ossys_bytes sealed = { 0 };
  bool ok = ossys_desktop_wimp_seal_copy(ossys_wimp(), (ossys_bytes){ (const uint8_t *)all, (uint32_t)(h + n) }, &sealed, NULL) == 0 && sealed.len;
  free(all);
  return ok && write_copy(path, "", (const char *)sealed.data, sealed.len);
}

static char *head_of(const struct doc *d) {
  return keepf(HEADER "path %s\nmtime %lld.%09ld\nwritten %lld\n\n", d->path && !strchr(d->path, '\n') ? d->path : "",
               d->mtime_s, d->mtime_ns, (long long)time(NULL));
}

/* A copy too large to keep: an older one, which no longer holds the text, goes rather than be offered as current. */
static void too_large(struct doc *d) {
  if (d->copy && (unlink(d->copy) == 0 || errno == ENOENT)) { free(d->copy); d->copy = NULL; d->copy_len = 0; d->copy_hash = 0; }
  live_drop();
}

static void write_one(struct doc *d, long long now) {
  d->written_at = now;
  /* (Not for a document outside /home; nor one too large, known so without reading the text again.) */
  if (d->path && !under_home(d->path)) { d->unwritten_at = 0; return; }
  if (d->known_len > RECOVERY_MOST) { d->unwritten_at = 0; too_large(d); return; }
  /* (Offline, or the text not to be had: left due, so tried again a gap later.) */
  if (!home_kept()) return;
  const char *text = "";
  if (ossys_desktop_window_get_text(d->win, &text, NULL) != 0 || !text) return;
  size_t n = d->known_len = strlen(text);
  uint64_t h = hash_of(text, n);
  /* (Unchanged since the copy was written: the copy there stays as it is.) */
  if (d->copy && n == d->copy_len && h == d->copy_hash) { d->unwritten_at = 0; return; }
  if (n > RECOVERY_MOST) { d->unwritten_at = 0; too_large(d); return; }
  mkdir(RECOVERY_DIR, 0700);
  /* (Its owner's mark first, so that no copy is seen without one.) */
  if (!live_at) live_renew();
  char *path = d->copy ? keep(d->copy) : keepf(RECOVERY_DIR "/e%s-%u", mark, d->id);
  char *head = head_of(d);
  if (put_copy(path, d, head, text, n)) {
    if (!d->copy) d->copy = path; else free(path);
    d->copy_len = n;
    d->copy_hash = h;
    d->unwritten_at = 0;
  } else {
    free(path);
    /* (An untitled document with no key to seal it: no copy, until its next change.) */
    if (!d->path) { d->unwritten_at = 0; live_drop(); }
  }
  free(head);
}

void recovery_tick(void) {
  long long now = now_ms();
  for (struct doc *d = docs; d; d = d->next) {
    long long at = due_of(d);
    if (at < 0 || at > now) continue;
    if (!d->modified) recovery_remove(d);
    else write_one(d, now);
  }
  if (live_at && holds_copies() && live_at + live_every <= now) {
    if (!home_kept()) { live_at = now; return; }
    live_renew();
    /* (A copy deleted under this Edit, by another that took it for left over while this one could not renew, a machine
       asleep: written again soon.) */
    struct stat st;
    for (struct doc *d = docs; d; d = d->next)
      if (d->modified && d->copy && stat(d->copy, &st) != 0 && errno == ENOENT) {
        free(d->copy);
        d->copy = NULL;
        d->copy_len = 0;
        d->copy_hash = 0;
        if (!d->unwritten_at) d->unwritten_at = now;
      }
  }
}

/* ---- Offered at the start ---- */

/* The copies left to offer (whole paths), and the box up for the first. */
static char **waiting;
static size_t n_waiting;
static ossys_handle offer_box;
static uint32_t offer_id;
/* The copy in the box: its own path, its document's ("" for none), the text, and whether the file has changed since. */
static char *offered_copy, *offered_path, *offered_text;
static bool offered_changed;
static long long offered_mtime_s;
static long offered_mtime_ns;

static void offer_free(void) {
  free(offered_copy);
  free(offered_path);
  free(offered_text);
  offered_copy = offered_path = offered_text = NULL;
}

/* Reads a copy: its document's path (into *path, "" for none), whether its file has changed since, and its text; NULL if it is no copy. */
static char *read_copy(const char *copy, char **path, bool *changed, char **written, long long *mtime_s, long *mtime_ns) {
  FILE *f = fopen(copy, "rb");
  if (!f) return NULL;
  struct buf b = { 0 };
  char chunk[65536];
  size_t got;
  while (b.len <= RECOVERY_MOST + 8192 && (got = fread(chunk, 1, sizeof chunk, f)) > 0) buf_addn(&b, chunk, got);
  fclose(f);
  /* (An untitled document's copy, sealed: opened by the Wimp; one that will not open, under no key or another's, is passed over.) */
  if (b.len >= 12 && !memcmp(b.data, "OSSYS-SEALED", 12)) {
    ossys_bytes opened = { 0 };
    int r = ossys_desktop_wimp_open_copy(ossys_wimp(), (ossys_bytes){ (const uint8_t *)b.data, (uint32_t)b.len }, &opened, NULL);
    free(b.data);
    b = (struct buf){ 0 };
    if (r != 0) return NULL;
    buf_addn(&b, (const char *)opened.data, opened.len);
  }
  buf_add(&b, "");
  if (!b.data) return NULL;
  char *end = strstr(b.data, "\n\n");
  if (strncmp(b.data, HEADER, strlen(HEADER)) || !end) { free(b.data); return NULL; }
  *end = 0;
  long long s = 0, at = 0;
  long ns = 0;
  *path = NULL;
  for (char *line = b.data + strlen(HEADER), *next; line && *line; line = next) {
    next = strchr(line, '\n');
    if (next) *next++ = 0;
    if (!strncmp(line, "path ", 5)) *path = keep(line + 5);
    else if (!strncmp(line, "mtime ", 6)) sscanf(line + 6, "%lld.%ld", &s, &ns);
    else if (!strncmp(line, "written ", 8)) at = atoll(line + 8);
  }
  if (!*path) *path = keep("");
  *mtime_s = s;
  *mtime_ns = ns;
  struct stat st;
  bool there = **path && stat(*path, &st) == 0;
  *changed = there ? st.st_mtim.tv_sec != s || st.st_mtim.tv_nsec != ns : s != 0;
  time_t when = (time_t)at;
  struct tm tm;
  char said[40] = "";
  if (at && localtime_r(&when, &tm)) strftime(said, sizeof said, "%d %b %Y %H:%M", &tm);
  *written = keep(said);
  char *text = keep(end + 2);
  free(b.data);
  return text;
}

/* The next copy waiting, in a box of its own (copies that cannot be read are passed over). */
static void offer_next(void) {
  static const char *const buttons[] = { "Discard", "Recover" };
  while (!offer_box && n_waiting) {
    char *copy = waiting[--n_waiting], *path, *written;
    bool changed;
    long long mtime_s;
    long mtime_ns;
    char *text = read_copy(copy, &path, &changed, &written, &mtime_s, &mtime_ns);
    if (!text) { free(copy); continue; }
    char *named = *path ? keepf("'%s' (%s)", strrchr(path, '/') ? strrchr(path, '/') + 1 : path, path) : keep("An untitled document");
    char *message = keepf("%s had changes that were not saved when Edit last closed. A copy of them%s%s was kept: Recover opens it as a "
                          "document with changes not saved; Discard deletes the copy.%s",
                          named, *written ? " from " : "", written,
                          changed ? " The file has changed since the copy was made: Save will ask where to save rather than write over it." : "");
    int r = ossys_desktop_wimp_create_box(ossys_wimp(), "Message from Edit", message, (ossys_string_option_t){ false, "" }, (ossys_string_list_t){ (const char **)buttons, 2 }, &offer_box, NULL);
    free(message);
    free(named);
    free(written);
    if (r != 0) { offer_box = 0; free(text); free(path); free(copy); continue; }
    ossys_desktop_window_id(offer_box, &offer_id);
    offered_copy = copy;
    offered_path = path;
    offered_text = text;
    offered_changed = changed;
    offered_mtime_s = mtime_s;
    offered_mtime_ns = mtime_ns;
  }
}

/* The owner named in a copy's name ("e<mark>-<window>"), into owner; false if the name is not a copy's. */
static bool owner_of(const char *name, char *owner, size_t size) {
  const char *dash = strrchr(name, '-');
  size_t n = dash ? (size_t)(dash - name - 1) : 0;
  if (name[0] != 'e' || !n || n >= size || !dash[1] || strspn(name + 1, "0123456789abcdef") != n || strspn(dash + 1, "0123456789") != strlen(dash + 1)) return false;
  memcpy(owner, name + 1, n);
  owner[n] = 0;
  return true;
}

/* Whether a kept suspended session holds the Edit of this pid (a `program` line of its session.json naming it,
   in `resume` or `programs`). */
static bool kept_by_session(int pid) {
  DIR *dir = opendir(SNAPSHOTS);
  if (!dir) return false;
  char *needle = keepf("\"program\\t%d\\t", pid);
  bool held = false;
  for (struct dirent *e; !held && (e = readdir(dir));) {
    if (e->d_name[0] == '.') continue;
    char *json = keepf(SNAPSHOTS "/%s/session.json", e->d_name);
    FILE *f = fopen(json, "rb");
    free(json);
    if (!f) continue;
    struct buf b = { 0 };
    char chunk[65536];
    for (size_t got; (got = fread(chunk, 1, sizeof chunk, f)) > 0;) buf_addn(&b, chunk, got);
    fclose(f);
    buf_add(&b, "");
    for (char *at = strstr(b.data, needle); at && !held; at = strstr(at + 1, needle)) {
      char *end = strchr(at + 1, '"');
      char *edit = strstr(at, "/!Edit/");
      held = edit && end && edit < end;
    }
    free(b.data);
  }
  closedir(dir);
  free(needle);
  return held;
}

/* Whether another Edit's copies are left over (offered): its live mark gone, or stale and its Edit held by no kept session. */
static bool left_over(const char *owner) {
  char *path = live_path(owner);
  FILE *f = fopen(path, "r");
  free(path);
  if (!f) return true;
  char line[128];
  long long alive = 0, every = 0;
  int pid = 0;
  while (fgets(line, sizeof line, f)) {
    if (!strncmp(line, "pid ", 4)) pid = atoi(line + 4);
    else if (!strncmp(line, "alive ", 6)) alive = atoll(line + 6);
    else if (!strncmp(line, "every ", 6)) every = atoll(line + 6);
  }
  fclose(f);
  if (every < 1000) every = 1000;
  if (every > 3600000) every = 3600000;
  if (wall_ms() - alive <= LIVE_STALE * every) return false;
  return !(pid > 0 && kept_by_session(pid));
}

bool recovery_offer(void) {
  if (offer_box) return true;
  DIR *dir = opendir(RECOVERY_DIR);
  if (!dir) return false;
  char **names = NULL;
  size_t n = 0;
  for (struct dirent *e; (e = readdir(dir));) {
    names = realloc(names, (n + 1) * sizeof *names);
    if (!names) exit(1);
    names[n++] = keep(e->d_name);
  }
  closedir(dir);
  char own[32];
  snprintf(own, sizeof own, "e%s-", mark);
  for (size_t i = 0; i < n; i++) {
    /* (Only Edit's copies, "e<mark>-<window>": AbiWord keeps its backups here too, "abiword-..."; and only those whose
       Edit is not running, here or in another browser, nor kept by a suspended session.) */
    char owner[24];
    if (!owner_of(names[i], owner, sizeof owner) || !strncmp(names[i], own, strlen(own)) || !left_over(owner)) continue;
    waiting = realloc(waiting, (n_waiting + 1) * sizeof *waiting);
    if (!waiting) exit(1);
    waiting[n_waiting++] = keepf(RECOVERY_DIR "/%s", names[i]);
  }
  /* (The mark of an Edit gone, whose copies are all gone too: deleted.) */
  for (size_t i = 0; i < n; i++) {
    size_t len = strlen(names[i]);
    if (strncmp(names[i], ".e", 2) || len < 8 || strcmp(names[i] + len - 5, ".live") || len - 7 >= 24) continue;
    char owner[24], prefix[32];
    memcpy(owner, names[i] + 2, len - 7);
    owner[len - 7] = 0;
    if (!strcmp(owner, mark)) continue;
    snprintf(prefix, sizeof prefix, "e%s-", owner);
    bool copies = false;
    for (size_t j = 0; j < n && !copies; j++) copies = !strncmp(names[j], prefix, strlen(prefix));
    if (!copies && left_over(owner)) { char *path = live_path(owner); unlink(path); free(path); }
  }
  for (size_t i = 0; i < n; i++) free(names[i]);
  free(names);
  offer_next();
  return offer_box != 0;
}

/* Recover: the document opened from its file as it is now (so that how the file holds its text is kept, and undoing back to it is
   no change), then given the copy's text; the copy carried on as its own. */
static void recover(const char *copy, const char *path, const char *text, bool changed) {
  struct stat st;
  bool openable = *path == '/' && (stat(path, &st) != 0 || (S_ISREG(st.st_mode) && st.st_size <= LARGEST));
  struct doc *d = doc_open(openable ? path : "", 0);
  if (!d) return;
  ossys_desktop_window_set_text(d->win, text);
  d->changed_since = changed && openable;
  /* (Its file's time as the copy had it, so that its next copy says the same should Edit close again before a save.) */
  if (d->changed_since) { d->mtime_s = offered_mtime_s; d->mtime_ns = offered_mtime_ns; doc_show_title(d); }
  doc_changed(d);
  /* (The copy is this document's now, renamed to its name: kept until the document is saved or discarded. Should the
     rename fail, it is written under this Edit's name and the old one deleted, so that it is not offered again.) */
  if (!live_at) live_renew();
  char *mine = keepf(RECOVERY_DIR "/e%s-%u", mark, d->id);
  bool moved = rename(copy, mine) == 0;
  if (!moved) {
    char *head = head_of(d);
    moved = put_copy(mine, d, head, text, strlen(text));
    free(head);
    if (moved) unlink(copy);
  }
  if (moved) {
    d->copy = mine;
    d->copy_len = strlen(text);
    d->copy_hash = hash_of(text, d->copy_len);
  } else { free(mine); live_drop(); }
}

bool recovery_answer(const ossys_desktop_event_t *e) {
  if (!offer_box || e->target != offer_id || (e->kind != EVENT(BOX_CHOICE) && e->kind != EVENT(WINDOW_CLOSED))) return false;
  ossys_drop(offer_box);
  offer_box = 0;
  if (e->kind == EVENT(BOX_CHOICE) && e->index == 0) unlink(offered_copy);
  else if (e->kind == EVENT(BOX_CHOICE) && e->index == 1) recover(offered_copy, offered_path, offered_text, offered_changed);
  offer_free();
  offer_next();
  return true;
}
