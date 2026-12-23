/* Recovery copies: what a document with unsaved changes holds, kept quietly in /home/!Boot/Recovery so that a
   closed tab or a crash does not lose it. The document's own file changes only at Save, as on RISC OS.

   A copy is written RECOVERY_PAUSE after the last change, at most once every RECOVERY_GAP for a document, and
   at the latest RECOVERY_LONGEST after the first change it does not yet hold (so steady typing is kept too); only
   if the text differs from the copy already written, never for more than RECOVERY_MOST bytes, and only while
   /home is the user's storage, connected (with /home in memory a crash loses the copy as well; with Dropbox each
   write is an upload, hence the pauses). It is written beside, then renamed over, mode 0600. It goes as soon as
   the document holds no unsaved changes: saved, discarded, closed unchanged, undone back to what was saved, or
   Quit's Discard. A window the Wimp closed over Edit's head keeps its copy.

   A copy is one file: a header, a blank line, then the text (UTF-8, lines ending in \n, as the window has it):
       OSSys Edit recovery 1
       path <the document's whole path; nothing after the space for one never saved>
       mtime <its file's modification time when last opened or saved, seconds.nanoseconds; 0 if there was none>
       written <when the copy was written, seconds since the epoch>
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
#define RECOVERY_MOST (1024 * 1024)
#define HEADER "OSSys Edit recovery 1\n"

/* The intervals (ms): EDIT_RECOVERY_MS sets the pause, and the others follow it (for tests). */
static long long pause_ms = 30000, gap_ms = 60000, longest_ms = 120000;
/* This Edit's mark, in the names of its copies. */
static char mark[24];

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
  if (ms && atoll(ms) > 0) { pause_ms = atoll(ms); gap_ms = 2 * pause_ms; longest_ms = 4 * pause_ms; }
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

void recovery_remove(struct doc *d) {
  if (d->copy) { unlink(d->copy); free(d->copy); d->copy = NULL; }
  d->copy_len = 0;
  d->copy_hash = 0;
  d->unwritten_at = 0;
}

void recovery_remove_all(void) {
  for (struct doc *d = docs; d; d = d->next) recovery_remove(d);
}

/* When the document's copy is next due (ms, on now_ms's clock), or -1 if none is. */
static long long due_of(const struct doc *d) {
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
  return due;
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

static void write_one(struct doc *d, long long now) {
  d->unwritten_at = 0;
  d->written_at = now;
  if (!home_kept()) return;
  const char *text = "";
  if (ossys_desktop_window_get_text(d->win, &text, NULL) != 0 || !text) return;
  size_t n = strlen(text);
  uint64_t h = hash_of(text, n);
  /* (Unchanged since the copy was written, or too large to keep: the copy there stays as it is.) */
  if (d->copy && n == d->copy_len && h == d->copy_hash) return;
  if (n > RECOVERY_MOST) return;
  mkdir(RECOVERY_DIR, 0700);
  char *path = d->copy ? keep(d->copy) : keepf(RECOVERY_DIR "/e%s-%u", mark, d->id);
  char *head = keepf(HEADER "path %s\nmtime %lld.%09ld\nwritten %lld\n\n", d->path && !strchr(d->path, '\n') ? d->path : "",
                     d->mtime_s, d->mtime_ns, (long long)time(NULL));
  if (write_copy(path, head, text, n)) {
    if (!d->copy) d->copy = path; else free(path);
    d->copy_len = n;
    d->copy_hash = h;
  } else free(path);
  free(head);
}

void recovery_tick(void) {
  long long now = now_ms();
  for (struct doc *d = docs; d; d = d->next) {
    long long at = due_of(d);
    if (at >= 0 && at <= now) write_one(d, now);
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

static void offer_free(void) {
  free(offered_copy);
  free(offered_path);
  free(offered_text);
  offered_copy = offered_path = offered_text = NULL;
}

/* Reads a copy: its document's path (into *path, "" for none), whether its file has changed since, and its text; NULL if it is no copy. */
static char *read_copy(const char *copy, char **path, bool *changed, char **written) {
  FILE *f = fopen(copy, "rb");
  if (!f) return NULL;
  struct buf b = { 0 };
  char chunk[65536];
  size_t got;
  while (b.len <= RECOVERY_MOST + 8192 && (got = fread(chunk, 1, sizeof chunk, f)) > 0) buf_addn(&b, chunk, got);
  fclose(f);
  buf_add(&b, "");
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
    char *text = read_copy(copy, &path, &changed, &written);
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
  }
}

bool recovery_offer(void) {
  if (offer_box) return true;
  DIR *dir = opendir(RECOVERY_DIR);
  if (!dir) return false;
  struct dirent *e;
  char own[32];
  snprintf(own, sizeof own, "e%s-", mark);
  while ((e = readdir(dir))) {
    /* (Only Edit's copies: AbiWord keeps its backups here too, "abiword-...".) */
    if (e->d_name[0] != 'e' || !strncmp(e->d_name, own, strlen(own))) continue;
    waiting = realloc(waiting, (n_waiting + 1) * sizeof *waiting);
    if (!waiting) exit(1);
    waiting[n_waiting++] = keepf(RECOVERY_DIR "/%s", e->d_name);
  }
  closedir(dir);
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
  if (d->changed_since) doc_show_title(d);
  doc_changed(d);
  /* (The copy is this document's now, renamed to its name: kept until the document is saved or discarded.) */
  char *mine = keepf(RECOVERY_DIR "/e%s-%u", mark, d->id);
  if (rename(copy, mine) == 0) {
    d->copy = mine;
    d->copy_len = strlen(text);
    d->copy_hash = hash_of(text, d->copy_len);
  } else free(mine);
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
