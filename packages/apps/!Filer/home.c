/* The user's own /home/!Boot, an application directory of theirs:
     !Boot     a shell script, run when /home is connected (their storage: a Dropbox, a host folder), before the
               desktop's settings are applied: it sets up the environment ("export NAME=value") and may have
               `filer` lines. Configure (or the first connection) makes one holding export CHOICES="$APP/Choices".
     !Run      the same, run as the desktop's settings are applied.
     Choices/  ($CHOICES) Boot.json, the options the system needs without a desktop (time.*, network.*,
               storage.*, personalities.*, sessions.*), applied once !Boot has run; Desktop.json, every other, applied once !Run has run;
               and whatever applications keep there ($CHOICES/<App>.json or $CHOICES/<App>/).
   A script of the plain form (plain.h, plain_boot) is acted on here with nothing started: its `filer` lines as an
   application's !Boot's are, its variables through the Env module, so every program started afterwards has them.
   Any other is run by sh (APP=/home/!Boot, no FILER_TOKEN: `filer service` and `filer grant` stay refused, as from
   a shell), with a console that appears if it prints; what it exported is taken back when it ends (env -0 from a
   trap on its exit), and nothing waits for it more than SCRIPT_WAIT_MS. Names the system owns are refused (REFUSED).
   Programs already running keep the environment they have, as with a change of time zone.

   The two files are written here WRITE_AFTER_MS after the last stored option changed (the Wimp's watch on "*"), and at
   once when the session ends (quit-request); only once this connection's !Run has been applied, so a browser's older
   copy never overwrites them. Other browsers write them too, so a file is never written from what is held here alone: it
   is read again, the options changed here since it was last written (the read-only option system.choices-unsaved: the
   page keeps their names, so a reload, a closed tab or a crash meanwhile loses none) are put in, all else in it staying
   as it is, and it is written whole (a file beside, then renamed). What another browser changed meanwhile is so kept,
   and shown here at the next start. The pins are joined pin by pin (pins_merged). A file that cannot be read, or not as
   settings, is not written: it stays as it is, the user is told, the changes wait in this browser, and it is applied and
   written once it can be read, or written anew once it is gone. After each write the Filer sets system.choices-saved to
   what it wrote, and the names it holds as they are now are forgotten.
   The first screen is still drawn from the browser's copy (localStorage): when the files differ, the options that differ
   are set, and the page corrects its copy; but not those this browser changed since the files were last written, which
   are kept as stored and written at once. (A browser that has never had Choices takes the lists kept, though: HELD.)
   /home in memory, or a guest: nothing is run, made or written. ?noboot (the read-only option system.noboot):
   neither scripts nor Choices for the session, and nothing written.

   Moved in once: a /home/!Boot that is a file (before 6 Dec 2026) becomes /home/!Boot/!Boot with the CHOICES line
   added ($APP now names /home/!Boot, not /home); /home/.config/ossys/choices.json (the page's, before then) is
   applied where there are no Boot.json and Desktop.json yet, which are then written from it, and is left unread. */
#include <dirent.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#include "filer.h"
#include "plain.h"

#define BOOT_DIR HOME "/!Boot"
#define SCRIPT_MOST 65536
#define CHOICES_MOST (1 << 20)
#define SCRIPT_WAIT_MS 5000
#define WRITE_AFTER_MS 1500
#define OLD_CHOICES HOME "/.config/ossys/choices.json"

static const char BOOT_TEXT[] =
  "#!/bin/sh\n"
  "# Your !Boot: run when /home is connected, before the desktop's settings are applied (and under ?shell).\n"
  "# Lines \"export NAME=value\" set what every program started afterwards has in its environment; `filer` lines\n"
  "# are done as an application's !Boot's are. $APP is this directory. $CHOICES is where settings are kept:\n"
  "# OSSys's own in Boot.json and Desktop.json there, an application's in $CHOICES/<App>.json or $CHOICES/<App>/.\n"
  "export CHOICES=\"$APP/Choices\"\n";
static const char RUN_TEXT[] =
  "#!/bin/sh\n"
  "# Your !Run: run as the desktop's settings are applied, after !Boot. The same kinds of lines as !Boot\n"
  "# (\"export NAME=value\", `filer` lines); as it stands it does nothing.\n";

/* Variables the system owns: never set or unset from /home/!Boot (TZ is Configure's time zone, kept by the desktop). */
static const char *const REFUSED[] = { "HOME", "USER", "LOGNAME", "PWD", "OLDPWD", "SHLVL", "_", "APP", "TZ", "FILER_TOKEN", "LISTEN_FDS", "LISTEN_PID", "LISTEN_FDNAMES" };
static bool refused(const char *name) {
  for (size_t i = 0; i < COUNT(REFUSED); i++) if (!strcmp(REFUSED[i], name)) return true;
  return !strncmp(name, "OSSYS_", 6);
}

enum stage { IDLE, BOOTING, RUNNING, DONE };
static enum stage stage = IDLE;
/* A script being run by sh: its process, what it was given, where it writes what it ends with, and when the next step stops waiting for it. */
struct pair { char *name, *value; };
struct running { uint32_t pid; enum stage stage; struct pair *given; int ngiven; char *out; double until; bool waited; };
static struct running scripts[4];
static int nscripts;
/* The writer: on once this connection's !Run has been applied; when it next writes (-1: nothing waits); whether each file has been read and applied (or was not there). */
static bool writing;
static double write_at = -1;
static bool applied[2];
/* (Said once, until a write works again; a file that is not settings, in a window, once.) */
static bool write_failed, damage_told;
/* Whether this browser had never read or written the Choices when /home was connected: then nothing it stores has been saved. */
static bool new_here;

static void next_stage(void);

/* ---- The environment ----------------------------------------------------------------------------------------- */

struct envs { struct pair *items; int n; };

/* What the Env module holds now (kept: the caller frees it). */
static struct envs env_now(void) {
  ossys_string_string_tuple_list_t all = { NULL, 0 };
  struct envs e = { NULL, 0 };
  if (ossys_system_env_all(env, &all) != 0) return e;
  e.items = grab((all.len + 1) * sizeof *e.items);
  for (uint32_t i = 0; i < all.len; i++) e.items[e.n++] = (struct pair){ keep(all.items[i].f0), keep(all.items[i].f1) };
  return e;
}
static void envs_free(struct envs *e) {
  for (int i = 0; i < e->n; i++) { free(e->items[i].name); free(e->items[i].value); }
  free(e->items);
  *e = (struct envs){ 0 };
}
static const char *env_lookup(const char *name, void *ctx) {
  struct envs *e = ctx;
  for (int i = 0; i < e->n; i++) if (!strcmp(e->items[i].name, name)) return e->items[i].value;
  return NULL;
}

static void env_set(const char *script, const char *name, const char *value) {
  if (refused(name)) { say("%s: %s is the system's, and is left as it is", script, name); return; }
  if (value) ossys_system_env_set(env, name, value);
  else ossys_system_env_unset(env, name);
}

/* ---- Files --------------------------------------------------------------------------------------------------- */

/* A file's text (kept), or NULL if it is not a regular file of at most `most` bytes that can be read. */
static char *read_text(const char *path, size_t most) {
  struct stat st;
  if (stat(path, &st) != 0 || !S_ISREG(st.st_mode) || (size_t)st.st_size > most) return NULL;
  FILE *f = fopen(path, "r");
  if (!f) return NULL;
  struct buf b = { 0 };
  char piece[4096];
  buf_add(&b, "");
  for (size_t got; (got = fread(piece, 1, sizeof piece, f)) > 0 && b.len <= most;) buf_addn(&b, piece, got);
  bool failed = ferror(f) != 0;
  fclose(f);
  if (failed || memchr(b.data, 0, b.len)) { free(b.data); return NULL; }
  return b.data;
}

/* Writes a file whole: a file beside it, then renamed into place (where the filing system cannot rename over a file, written
   in place; if that fails half-way, the file beside it stays, which has it all). */
static bool write_whole(const char *path, const char *data) {
  char *beside = keepf("%s/.%s.new", parent(path), leaf(path));
  FILE *f = fopen(beside, "w");
  bool ok = f && fwrite(data, 1, strlen(data), f) == strlen(data);
  if (f && fclose(f) != 0) ok = false;
  if (ok && rename(beside, path) != 0) {
    FILE *g = fopen(path, "w");
    ok = g && fwrite(data, 1, strlen(data), g) == strlen(data);
    if (g && fclose(g) != 0) ok = false;
    if (g && !ok) { free(beside); return false; }
  }
  unlink(beside);
  free(beside);
  return ok;
}

static bool make_dirs(const char *path) {
  char *p = keep(path);
  for (char *at = p + 1;; at++) {
    if (*at && *at != '/') continue;
    char was = *at;
    *at = 0;
    struct stat st;
    if (stat(p, &st) != 0 && mkdir(p, 0755) != 0 && errno != EEXIST) { free(p); return false; }
    if (!was) break;
    *at = was;
  }
  free(p);
  return true;
}

static bool exists(const char *path) { struct stat st; return stat(path, &st) == 0; }

/* Where the Choices are: $CHOICES if the scripts set it to a whole path, else /home/!Boot/Choices (text that lasts as text()'s does). */
static const char *choices_dir(void) {
  ossys_string_option_t got = { false, "" };
  if (ossys_system_env_get(env, "CHOICES", &got) == 0 && got.some && got.value[0] == '/' && strlen(got.value) < 1024) return text("%s", got.value);
  return BOOT_DIR "/Choices";
}

/* ---- JSON ---------------------------------------------------------------------------------------------------- */

struct pairs { struct pair *items; int n; };
static void pairs_free(struct pairs *p) {
  for (int i = 0; i < p->n; i++) { free(p->items[i].name); free(p->items[i].value); }
  free(p->items);
  *p = (struct pairs){ 0 };
}

/* An object's members, each value as it is written (JSON), added to `out`; where it ended, or NULL. */
static const char *json_members(const char *at, struct pairs *out) {
  at = json_space(at);
  if (!at || *at != '{') return NULL;
  at = json_space(at + 1);
  while (at && *at && *at != '}') {
    char *name = NULL;
    at = json_space(json_string(at, &name));
    const char *from = at && *at == ':' ? json_space(at + 1) : NULL;
    at = from ? json_skip(from) : NULL;
    if (!at) { free(name); return NULL; }
    out->items = regrab(out->items, (size_t)(out->n + 1) * sizeof *out->items);
    out->items[out->n++] = (struct pair){ name, keepf("%.*s", (int)(at - from), from) };
    at = json_space(at);
    if (*at == ',') at = json_space(at + 1);
    else if (*at != '}') return NULL;
  }
  return at && *at == '}' ? at + 1 : NULL;
}
static struct pair *member(const struct pairs *p, const char *name) {
  for (int i = 0; i < p->n; i++) if (!strcmp(p->items[i].name, name)) return &p->items[i];
  return NULL;
}
static char *quoted(const char *value) {
  struct buf b = { 0 };
  buf_json(&b, value);
  return b.data;
}

/* Whether a name is a line of `lines` (the unsaved set: names a line each). */
bool line_in(const char *lines, const char *name) {
  size_t len = strlen(name);
  for (const char *at = lines; *at; ) {
    size_t line = strcspn(at, "\n");
    if (line == len && !strncmp(at, name, len)) return true;
    at += line;
    if (*at) at++;
  }
  return false;
}

/* Lists the user has built up, each kept as one option: in a browser that has never had the Choices, the one kept is taken
   whatever was made here before /home was connected, or the kept one would be written over unread. (The pins, the
   further folders and the personalities turned off or confined are joined instead.) */
static const char *const HELD[] = { "iconbar.layout", "browse.hotlist", "git.recent" };
static bool held(const char *name) {
  for (size_t i = 0; i < COUNT(HELD); i++) if (!strcmp(HELD[i], name)) return true;
  return false;
}

/* The further folders kept ("<path>\t..." a line each), and after them those only this browser has (kept: the caller frees it). */
static char *folders_joined(const char *theirs, const char *mine) {
  struct buf b = { 0 };
  buf_add(&b, theirs);
  for (const char *line = mine; *line; ) {
    size_t len = strcspn(line, "\n"), path = strcspn(line, "\t\n");
    bool there = false;
    for (const char *t = theirs; *t && !there; t += strcspn(t, "\n"), t += *t == '\n') there = strcspn(t, "\t\n") == path && !strncmp(t, line, path);
    if (len && !there) { if (b.len) buf_add(&b, "\n"); buf_addn(&b, line, len); }
    line += len;
    if (*line) line++;
  }
  return b.data;
}

/* The names in a comma-separated list, and after them those only this browser has (kept: the caller frees it). */
static char *names_joined(const char *theirs, const char *mine) {
  struct buf b = { 0 };
  buf_add(&b, "");
  for (int pass = 0; pass < 2; pass++) {
    for (const char *at = pass ? mine : theirs; *at; ) {
      at += strspn(at, ", \t");
      size_t len = strcspn(at, ","), all = len;
      while (len && (at[len - 1] == ' ' || at[len - 1] == '\t')) len--;
      if (len && !strstr(text(",%s,", b.data), text(",%.*s,", (int)len, at))) { if (b.len) buf_add(&b, ","); buf_addn(&b, at, len); }
      at += all;
    }
  }
  return b.data;
}

/* What a browser that has never had the Choices makes of a list changed in it and in the file: both together (NULL: not such a
   list). The personalities turned off and those confined are among them: what the user has shut off stays so everywhere. */
static char *both(const char *name, const char *theirs, const char *mine) {
  if (!strcmp(name, "storage.folders")) return folders_joined(theirs, mine);
  if (!strcmp(name, "personalities.off") || !strcmp(name, "personalities.confined")) return names_joined(theirs, mine);
  return NULL;
}

/* Options from a file, set where they differ from what is stored (the page then corrects its copy, the look among it); but
   not those changed in this browser since the files were last written (system.choices-unsaved), whose stored value is
   newer: the files are written with it once applied. */
static void apply_options(const struct pairs *p, const char *from) {
  if (p->n == 0) return;
  const char **names = grab((size_t)p->n * sizeof *names), **now = grab((size_t)p->n * sizeof *now);
  char *unsaved = keep(option("system.choices-unsaved"));
  for (int i = 0; i < p->n; i++) names[i] = text("stored.%s", p->items[i].name);
  options(names, p->n, now);
  int set = 0, kept = 0;
  for (int i = 0; i < p->n; i++) {
    const char *name = p->items[i].name, *value = p->items[i].value;
    bool changed = line_in(unsaved, name);
    char *joined = !strcmp(name, PINS) ? pins_merged(now[i], value) : changed && new_here ? both(name, value, now[i]) : NULL;
    if (!strcmp(name, PINS)) pins_based(value);
    if (joined) value = joined;
    if (!strcmp(now[i], value)) { free(joined); continue; }
    if (changed && !joined && !(new_here && *value && held(name))) { kept++; continue; }
    /* (The page reads only the image: a theme or an icon set of the user's own that it has not had is handed over first, as Configure does.) */
    if (!strcmp(name, "desktop.theme")) look_supply("theme", value);
    else if (!strcmp(name, "desktop.iconset")) look_supply("iconset", value);
    set_option(name, value);
    set++;
    free(joined);
  }
  if (set) say("%s: %d option%s applied", from, set, set == 1 ? "" : "s");
  if (kept) say("%s: %d option%s changed in this browser since it was written kept as %s", from, kept, kept == 1 ? "" : "s", kept == 1 ? "it is" : "they are");
  free(unsaved);
  free(names);
  free(now);
}

static const char DAMAGED[] = "it cannot be read as settings: it is cut short, or was changed by hand";

/* A file's options as they are written there: NULL, or why it could not be read. `there`: whether there is one. */
static const char *read_choices(const char *path, struct pairs *out, bool *there) {
  struct stat st;
  *there = stat(path, &st) == 0;
  if (!*there) return errno == ENOENT ? NULL : strerror(errno);
  errno = 0;
  char *body = read_text(path, CHOICES_MOST);
  if (!body && errno) return strerror(errno);
  const char *end = body ? json_space(json_members(body, out)) : NULL;
  bool whole = end && !*end;
  free(body);
  if (whole) return NULL;
  pairs_free(out);
  return DAMAGED;
}

/* A file's options applied (NULL, also where there is no file), or why not. Values that are not strings are passed over. */
static const char *apply_file(const char *path) {
  struct pairs raw = { 0 }, p = { 0 };
  bool there;
  const char *why = read_choices(path, &raw, &there);
  for (int i = 0; i < raw.n; i++) {
    char *value = NULL;
    if (*raw.items[i].value != '"' || !json_string(raw.items[i].value, &value)) continue;
    p.items = regrab(p.items, (size_t)(p.n + 1) * sizeof *p.items);
    p.items[p.n++] = (struct pair){ keep(raw.items[i].name), value };
  }
  if (why) say("%s: %s (left as it is, not applied)", path, why);
  apply_options(&p, path);
  pairs_free(&raw);
  pairs_free(&p);
  return why;
}

/* The page's Choices of before 6 Dec 2026: {"options": [["name", "value"], ...]}. */
static void apply_old_choices(void) {
  char *body = read_text(OLD_CHOICES, CHOICES_MOST);
  struct pairs p = { 0 };
  const char *at = body ? strstr(body, "\"options\"") : NULL;
  at = at ? json_space(strchr(at, ':') ? strchr(at, ':') + 1 : NULL) : NULL;
  if (at && *at == '[') {
    for (at = json_space(at + 1); at && *at == '['; ) {
      char *name = NULL, *value = NULL;
      const char *after = json_space(json_string(at + 1, &name));
      if (after && *after == ',') after = json_space(json_string(after + 1, &value));
      if (after && *after == ']' && name && value) {
        p.items = regrab(p.items, (size_t)(p.n + 1) * sizeof *p.items);
        p.items[p.n++] = (struct pair){ name, value };
        at = json_space(after + 1);
      } else { free(name); free(value); at = json_skip(at); at = json_space(at); }
      if (at && *at == ',') at = json_space(at + 1);
    }
  }
  if (p.n > 0) {
    say("%s: moved into $CHOICES (Boot.json and Desktop.json); it is no longer read", OLD_CHOICES);
    apply_options(&p, OLD_CHOICES);
  }
  pairs_free(&p);
  free(body);
}

/* ---- The writer ---------------------------------------------------------------------------------------------- */

static const char *const FILES[2] = { "Boot.json", "Desktop.json" }, *const PARTS[2] = { "boot", "desktop" };

static char *as_file(const struct pairs *p) {
  struct buf b = { 0 };
  buf_add(&b, "{");
  for (int i = 0; i < p->n; i++) {
    buf_add(&b, i ? ",\n " : "\n ");
    buf_json(&b, p->items[i].name);
    buf_addf(&b, ": %s", p->items[i].value);
  }
  buf_add(&b, p->n ? "\n}\n" : "}\n");
  return b.data;
}

/* Puts what was changed here (the names in `unsaved`) of `mine` into a file, read again for it; where there is none, all of
   `mine` is written. The file is not read where nothing of it was changed. NULL, or why it was not written (it is then as it was). */
static const char *write_file(const char *path, const struct pairs *mine, const char *unsaved) {
  struct pairs now = { 0 };
  struct stat st;
  bool any = false, there = true, differs = false;
  for (int i = 0; i < mine->n && !any; i++) any = line_in(unsaved, mine->items[i].name);
  if (!any && stat(path, &st) == 0) return NULL;
  const char *why = read_choices(path, &now, &there);
  if (why) return why;
  char *pins = NULL, *pins_mine = NULL;
  for (int i = 0; i < mine->n; i++) {
    const struct pair *p = &mine->items[i];
    if (there && !line_in(unsaved, p->name)) continue;
    struct pair *was = member(&now, p->name);
    char *value = keep(p->value);
    if (!strcmp(p->name, PINS)) {
      char *theirs = NULL;
      json_string(p->value, &pins_mine);
      if (was && *was->value == '"') json_string(was->value, &theirs);
      pins = pins_merged(pins_mine ? pins_mine : "", theirs ? theirs : "");
      free(theirs);
      free(value);
      value = quoted(pins);
    }
    if (was && !strcmp(was->value, value)) { free(value); continue; }
    differs = true;
    if (was) { free(was->value); was->value = value; continue; }
    /* (In the order of their names.) */
    int at = 0;
    while (at < now.n && strcmp(now.items[at].name, p->name) < 0) at++;
    now.items = regrab(now.items, (size_t)(now.n + 1) * sizeof *now.items);
    memmove(&now.items[at + 1], &now.items[at], (size_t)(now.n++ - at) * sizeof *now.items);
    now.items[at] = (struct pair){ keep(p->name), value };
  }
  if (differs || !there) {
    char *body = as_file(&now);
    errno = 0;
    if (!make_dirs(parent(path)) || !write_whole(path, body)) why = errno ? strerror(errno) : "it could not be written";
    free(body);
  }
  if (pins && !why) {
    pins_based(pins);
    /* (With another browser's pins among them: shown here too, and not then taken for ones removed here.) */
    if (strcmp(pins, pins_mine ? pins_mine : "")) set_option(PINS, pins);
  }
  free(pins);
  free(pins_mine);
  pairs_free(&now);
  return why;
}

/* Writes what was changed here into Boot.json and Desktop.json. */
static void write_choices(void) {
  write_at = -1;
  if (!writing) return;
  char *dir = keep(choices_dir()), *paths[2];
  const char *why[2];
  for (int i = 0; i < 2; i++) {
    paths[i] = keepf("%s/%s", dir, FILES[i]);
    /* (One that could not be read when /home was connected is applied before anything is put in it.) */
    why[i] = applied[i] ? NULL : apply_file(paths[i]);
    applied[i] = !why[i];
  }
  /* (The values, then the names: an option changed between the two is still unsaved once this is written, savedOf in choices.ts.) */
  char *all = keep(option("system.choices")), *unsaved = keep(option("system.choices-unsaved"));
  struct pairs parts = { 0 };
  struct buf saved = { 0 };
  bool failed = false;
  json_members(all, &parts);
  for (int i = 0; i < 2; i++) {
    const struct pair *part = member(&parts, PARTS[i]);
    struct pairs mine = { 0 };
    if (!why[i] && part && json_members(part->value, &mine)) {
      why[i] = write_file(paths[i], &mine, unsaved);
      if (!why[i]) buf_addf(&saved, "%s\"%s\": %s", saved.len ? ", " : "{", PARTS[i], part->value);
    }
    pairs_free(&mine);
    if (!why[i]) continue;
    failed = true;
    if (!write_failed) say("%s was not written (%s): tried again at the next change", paths[i], why[i]);
    if (why[i] == DAMAGED && !damage_told) {
      damage_told = true;
      message(text("%s cannot be read as settings: it is cut short, or was changed by hand. It is left as it is, and settings changed here are kept in this browser only. "
                   "Mend the file, or delete it to have it made again from this browser's settings.", paths[i]));
    }
  }
  write_failed = failed;
  /* The Wimp and the page forget the names changed since that are now in the files written (those changed again meanwhile stay). */
  if (saved.len && *unsaved) { buf_add(&saved, "}"); set_option("system.choices-saved", saved.data); }
  free(saved.data);
  pairs_free(&parts);
  free(all);
  free(unsaved);
  for (int i = 0; i < 2; i++) free(paths[i]);
  free(dir);
}

void home_option_changed(const char *name) {
  if (!writing || !strncmp(name, "system.", 7) || !strncmp(name, "theme.", 6)) return;
  write_at = now_ms() + WRITE_AFTER_MS;
}

void home_quitting(void) { if (write_at >= 0) write_choices(); }

/* ---- Running the scripts ------------------------------------------------------------------------------------- */

static const char WRAP[] = "__f=$1; __o=$2; shift 2; trap 'env -0 > \"$__o\"' EXIT; . \"$__f\"";

/* Takes back what a script run by sh ended with: what it exported that differs from what it was given, and what it unset. */
static void take_back(struct running *r) {
  char *body = NULL;
  struct stat st;
  if (stat(r->out, &st) == 0 && S_ISREG(st.st_mode) && st.st_size < CHOICES_MOST) {
    FILE *f = fopen(r->out, "r");
    if (f) {
      body = grab((size_t)st.st_size + 1);
      size_t got = fread(body, 1, (size_t)st.st_size, f);
      body[got] = 0;
      fclose(f);
      struct pairs after = { 0 };
      for (size_t at = 0; at < got; at += strlen(body + at) + 1) {
        char *equals = strchr(body + at, '=');
        if (!equals) continue;
        after.items = regrab(after.items, (size_t)(after.n + 1) * sizeof *after.items);
        after.items[after.n++] = (struct pair){ keepf("%.*s", (int)(equals - (body + at)), body + at), keep(equals + 1) };
      }
      const char *script = r->stage == BOOTING ? BOOT_DIR "/!Boot" : BOOT_DIR "/!Run";
      static const char *const SHELLS[] = { "PWD", "OLDPWD", "SHLVL", "_" };
      for (int i = 0; i < after.n; i++) {
        bool own = false;
        for (size_t k = 0; k < COUNT(SHELLS); k++) if (!strcmp(SHELLS[k], after.items[i].name)) own = true;
        const char *was = NULL;
        for (int k = 0; k < r->ngiven; k++) if (!strcmp(r->given[k].name, after.items[i].name)) was = r->given[k].value;
        if (!own && (!was || strcmp(was, after.items[i].value))) env_set(script, after.items[i].name, after.items[i].value);
      }
      for (int k = 0; k < r->ngiven; k++) {
        bool kept = false;
        for (int i = 0; i < after.n; i++) if (!strcmp(r->given[k].name, after.items[i].name)) kept = true;
        if (!kept) env_set(script, r->given[k].name, NULL);
      }
      pairs_free(&after);
    }
  } else say("%s: what the script set was not taken (it ended by exec, or was killed)", r->stage == BOOTING ? "!Boot" : "!Run");
  free(body);
  unlink(r->out);
}

static void running_free(struct running *r) {
  for (int k = 0; k < r->ngiven; k++) { free(r->given[k].name); free(r->given[k].value); }
  free(r->given);
  free(r->out);
  *r = scripts[--nscripts];
}

/* Runs the stage's script; next_stage follows at once, or when it ends (or has had SCRIPT_WAIT_MS). */
static void run_stage(void) {
  const char *name = stage == BOOTING ? "!Boot" : "!Run";
  char *path = keepf("%s/%s", BOOT_DIR, name), *script = read_text(path, SCRIPT_MOST);
  if (!script) {
    if (exists(path)) say("%s is not a text file of at most 64 KiB: not run", path);
    free(path);
    next_stage();
    return;
  }
  struct envs now = env_now();
  struct plain_step *steps;
  int n = plain_boot(script, BOOT_DIR, env_lookup, &now, &steps);
  if (n >= 0) {
    for (int i = 0; i < n; i++) {
      if (steps[i].kind != PLAIN_FILER) { env_set(path, steps[i].name, steps[i].kind == PLAIN_SET ? steps[i].value : NULL); continue; }
      struct buf printed = { 0 };
      const char *wrong = steps[i].n > 1 ? filer_do(steps[i].words + 1, steps[i].n - 1, NULL, BOOT_DIR, &printed) : NULL;
      if (wrong) say("%s: filer %s: %s", path, steps[i].words[1], wrong);
      free(printed.data);
    }
    plain_boot_free(steps, n);
    envs_free(&now);
    free(script);
    free(path);
    next_stage();
    return;
  }
  /* A script: sh runs it (bash, if its first line names bash), the Env's variables and APP its environment. */
  const char *shell = !strncmp(script, "#!/bin/bash", 11) ? "/bin/bash" : "/bin/sh";
  free(script);
  struct running *r = nscripts < (int)COUNT(scripts) ? &scripts[nscripts] : NULL;
  if (!r) { envs_free(&now); free(path); next_stage(); return; }
  *r = (struct running){ .stage = stage, .out = keepf("%s/home-boot-%d-%s", scratch(), (int)getpid(), stage == BOOTING ? "boot" : "run") };
  unlink(r->out);
  r->given = now.items;
  r->ngiven = now.n;
  /* (What it is given beside the Env's: APP, which take_back must not see as the script's.) */
  r->given = regrab(r->given, (size_t)(r->ngiven + 1) * sizeof *r->given);
  r->given[r->ngiven++] = (struct pair){ keep("APP"), keep(BOOT_DIR) };
  const char *argv[] = { shell, "-c", WRAP, "sh", path, r->out };
  const char *set[][2] = { { "APP", BOOT_DIR } };
  r->pid = run_with(argv, COUNT(argv), text("home %s", name), HOME, set, 1);
  free(path);
  nscripts++;
  if (!r->pid) { running_free(r); next_stage(); return; }
  r->until = now_ms() + SCRIPT_WAIT_MS;
}

/* A process ended: if it was one of /home/!Boot's scripts, what it exported is taken back, and the next step follows if it waited. */
void home_ended(uint32_t pid) {
  for (int i = 0; i < nscripts; i++) {
    if (scripts[i].pid != pid) continue;
    struct running *r = &scripts[i];
    bool waited = !r->waited && stage == r->stage;
    take_back(r);
    running_free(r);
    if (waited) next_stage();
    return;
  }
}

/* After !Boot: Boot.json (or, once, the page's old choices.json); then !Run. After !Run: Desktop.json, and the writer. */
static void next_stage(void) {
  const char *dir = choices_dir();
  if (stage == BOOTING) {
    char *boot = keepf("%s/Boot.json", dir), *desk = keepf("%s/Desktop.json", dir);
    if (!exists(boot) && !exists(desk) && exists(OLD_CHOICES)) { apply_old_choices(); applied[0] = applied[1] = true; }
    else applied[0] = !apply_file(boot);
    free(boot);
    free(desk);
    /* (Sessions suspended are offered here, before !Run: it waits for the choice. session.c.) */
    if (!session_offer()) home_carry_on();
  } else if (stage == RUNNING) {
    char *desk = keepf("%s/Desktop.json", dir);
    if (!applied[1]) applied[1] = !apply_file(desk);
    free(desk);
    pins_read();
    /* (Desktop.json may be what names a picture of the user's as the backdrop: a new browser's first connection.) */
    backdrop_supply(NULL);
    stage = DONE;
    writing = true;
    /* (Made now where there are none: from what this browser has.) */
    write_choices();
    /* (What the system is as boot and /home/!Boot left it; a resumed session's configuration and programs.) */
    session_booted();
    home_comforts();
  }
}

void home_carry_on(void) {
  if (stage != BOOTING) return;
  session_pids();
  stage = RUNNING;
  run_stage();
}

double home_due(void) {
  double due = write_at;
  for (int i = 0; i < nscripts; i++) if (!scripts[i].waited && (due < 0 || scripts[i].until < due)) due = scripts[i].until;
  return due;
}

void home_tick(void) {
  double now = now_ms();
  for (int i = 0; i < nscripts; i++) {
    struct running *r = &scripts[i];
    if (r->waited || r->until > now) continue;
    /* (Not waited for longer: what it exports is still taken when it ends.) */
    r->waited = true;
    say("%s/%s is still running after %d s: going on without waiting for it", BOOT_DIR, r->stage == BOOTING ? "!Boot" : "!Run", SCRIPT_WAIT_MS / 1000);
    if (stage == r->stage) next_stage();
  }
  if (write_at >= 0 && write_at <= now) write_choices();
}

/* ---- Making it, moving the old one in, and the start --------------------------------------------------------- */

/* Whether /home is the user's own storage, connected. */
static bool kept(void) {
  char provider[32] = "", state[32] = "";
  return sscanf(option("system.home"), "%31s %31s", provider, state) == 2 && strcmp(provider, "memory") && !strcmp(state, "online");
}

/* A part of /home/!Boot that is missing is made (a directory, or a file of the text given, made runnable). False if it could not be. */
static bool make_part(const char *path, const char *body) {
  struct stat st;
  if (lstat(path, &st) == 0) return true;
  if (!body) return mkdir(path, 0755) == 0 || errno == EEXIST;
  if (!write_whole(path, body)) return false;
  chmod(path, 0755);
  return true;
}

/* A !Boot that never names CHOICES is given the line that sets it, after its #! line and the comments at its top. */
static void add_choices(void) {
  char *old = read_text(BOOT_DIR "/!Boot", SCRIPT_MOST);
  if (!old || strstr(old, "CHOICES")) { free(old); return; }
  const char *at = old;
  while (*at == '#') { const char *nl = strchr(at, '\n'); at = nl ? nl + 1 : at + strlen(at); }
  struct buf now = { 0 };
  buf_addn(&now, old, (size_t)(at - old));
  if (at > old && at[-1] != '\n') buf_add(&now, "\n");
  buf_add(&now, "export CHOICES=\"$APP/Choices\"\n");
  buf_add(&now, at);
  if (write_whole(BOOT_DIR "/!Boot", now.data)) say("%s/!Boot did not set CHOICES: the line export CHOICES=\"$APP/Choices\" was added", BOOT_DIR);
  free(now.data);
  free(old);
}

/* What Configure's System section once said to run at the start (the option boot.run, paths separated by spaces; gone from the
   pane on 6 Dec 2026) is moved into !Run as lines of its own, once, and the option cleared. */
static void move_boot_run(void) {
  const char *runs = option("boot.run");
  if (!*runs) return;
  char *copy = keep(runs), *rest;
  struct buf more = { 0 };
  buf_add(&more, "\n# Moved here from Configure's System section (its Run field) on the first connection after 6 Dec 2026:\n");
  for (char *path = strtok_r(copy, " \t\r\n", &rest); path; path = strtok_r(NULL, " \t\r\n", &rest)) {
    struct stat st;
    const char *name = strrchr(path, '/');
    if (*path != '/' || strpbrk(path, "\"$`\\") || stat(path, &st) != 0) buf_add(&more, text("# (not moved: %s)\n", path));
    else if (S_ISDIR(st.st_mode) && name && name[1] == '!') buf_add(&more, text("\"%s/!Run\" &\n", path));
    else if (S_ISDIR(st.st_mode)) buf_add(&more, text("filer open \"%s\"\n", path));
    else buf_add(&more, text("\"%s\" &\n", path));
  }
  char *old = read_text(BOOT_DIR "/!Run", SCRIPT_MOST);
  struct buf now = { 0 };
  buf_add(&now, old ? old : RUN_TEXT);
  buf_add(&now, more.data);
  if (write_whole(BOOT_DIR "/!Run", now.data)) { say("Configure's Run field (%s) is now lines of %s/!Run", runs, BOOT_DIR); set_option("boot.run", ""); }
  free(now.data);
  free(more.data);
  free(old);
  free(copy);
}

/* /home/!Boot made, or what is missing of it (Choices, !Boot, !Run) made, where /home is kept somewhere; a !Boot that does not set CHOICES is
   given the line. Why not, or NULL. */
const char *home_make(void) {
  if (!kept()) return "/home is not kept anywhere (it is in memory): connect your storage in Configure's Storage section first";
  struct stat st;
  if (lstat(BOOT_DIR, &st) == 0 && !S_ISDIR(st.st_mode)) return BOOT_DIR " is not a directory";
  bool had_boot = lstat(BOOT_DIR "/!Boot", &st) == 0;
  if (!make_part(BOOT_DIR, NULL) || !make_part(BOOT_DIR "/Choices", NULL) || !make_part(BOOT_DIR "/!Boot", BOOT_TEXT) || !make_part(BOOT_DIR "/!Run", RUN_TEXT))
    return text("%s could not be made (%s)", BOOT_DIR, strerror(errno));
  if (had_boot) add_choices();
  move_boot_run();
  return NULL;
}

/* A /home/!Boot that is a file (before 6 Dec 2026) is moved into the directory as its !Boot, with the CHOICES line added. */
static void move_old(void) {
  struct stat st;
  if (lstat(BOOT_DIR, &st) != 0 || !S_ISREG(st.st_mode)) return;
  char *old = read_text(BOOT_DIR, SCRIPT_MOST);
  if (!old) { say("%s is a file that cannot be read as a script: left as it is", BOOT_DIR); return; }
  struct buf now = { 0 };
  const char *body = old;
  if (!strncmp(old, "#!", 2)) {
    size_t first = strcspn(old, "\n");
    buf_addn(&now, old, first);
    buf_add(&now, "\n");
    body = old[first] ? old + first + 1 : old + first;
  } else buf_add(&now, "#!/bin/sh\n");
  buf_add(&now, "# (Moved here from the file /home/!Boot on the first connection after 6 Dec 2026: $APP is now /home/!Boot.)\n"
                "export CHOICES=\"$APP/Choices\"\n");
  buf_add(&now, body);
  bool ok = rename(BOOT_DIR, HOME "/!Boot.old") == 0;
  if (ok) ok = mkdir(BOOT_DIR, 0755) == 0 && mkdir(BOOT_DIR "/Choices", 0755) == 0 && write_whole(BOOT_DIR "/!Boot", now.data) && write_whole(BOOT_DIR "/!Run", RUN_TEXT);
  if (ok) {
    chmod(BOOT_DIR "/!Boot", 0755);
    chmod(BOOT_DIR "/!Run", 0755);
    unlink(HOME "/!Boot.old");
    say("%s was a file: it is now %s/!Boot%s", BOOT_DIR, BOOT_DIR, strstr(old, "$APP") ? " (it uses $APP, which now names /home/!Boot, not /home)" : "");
  } else say("%s could not be moved into a directory (%s): it is left at %s", BOOT_DIR, strerror(errno), exists(HOME "/!Boot.old") ? HOME "/!Boot.old" : BOOT_DIR);
  free(now.data);
  free(old);
}

/* Whether every option this browser stores is still unsaved: one that has read or written Choices has some that are not.
   (Not counting the note that the Welcome window was seen, which a browser may be given.) */
static bool never_saved(void) {
  char *all = keep(option("system.choices")), *unsaved = keep(option("system.choices-unsaved"));
  struct pairs parts = { 0 };
  bool never = true;
  json_members(all, &parts);
  for (int i = 0; i < parts.n; i++) {
    struct pairs p = { 0 };
    json_members(parts.items[i].value, &p);
    for (int k = 0; k < p.n; k++) if (strcmp(p.items[k].name, "welcome.seen") && !line_in(unsaved, p.items[k].name)) never = false;
    pairs_free(&p);
  }
  pairs_free(&parts);
  free(all);
  free(unsaved);
  return never;
}

/* /home has become the user's storage (or `filer home` asks again): the scripts are run and the Choices applied, in order. */
void home_begin(void) {
  if (!kept()) return;
  if (option_on("system.noboot")) { say("?noboot: %s is left alone for this session (its scripts not run, its Choices neither read nor written)", BOOT_DIR); return; }
  writing = false;
  write_at = -1;
  applied[0] = applied[1] = damage_told = false;
  new_here = never_saved();
  move_old();
  const char *why = home_make();
  if (why) say("%s", why);
  stage = BOOTING;
  run_stage();
}

/* /home is no longer the user's storage (Disconnect; memory again): nothing more is written until it is again. */
void home_gone(void) {
  writing = false;
  write_at = -1;
  stage = IDLE;
}

/* /home is back online (it was offline): what waited to be written is written. */
void home_online(void) { if (writing && write_failed) write_choices(); }

/* ---- Once a start: the Welcome window, and documents Edit kept ------------------------------------------- */

#define WELCOME APPS "/Utilities/!Welcome/!Run"
#define RECOVERY BOOT_DIR "/Recovery"
static bool welcomed, told;

/* Whether an Edit's copies ("e<mark>-<window>") are left over, as Edit itself decides (recover.c in !Edit): its mark
   ".e<mark>.live" gone, or not renewed for five of its intervals and its Edit (by pid) on no `program` line of a kept
   suspended session's session.json (in `resume`, or `programs` where the rest is in its sealed details). False for a name that is not a copy's. */
static bool edit_left_over(const char *name) {
  const char *dash = strrchr(name, '-');
  size_t n = dash ? (size_t)(dash - name - 1) : 0;
  if (name[0] != 'e' || !n || n > 20 || !dash[1] || strspn(name + 1, "0123456789abcdef") != n || strspn(dash + 1, "0123456789") != strlen(dash + 1)) return false;
  FILE *f = fopen(text(RECOVERY "/.e%.*s.live", (int)n, name + 1), "r");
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
  every = every < 1000 ? 1000 : every > 3600000 ? 3600000 : every;
  struct timespec t;
  clock_gettime(CLOCK_REALTIME, &t);
  if (t.tv_sec * 1000LL + t.tv_nsec / 1000000 - alive <= 5 * every) return false;
  DIR *dir = pid > 0 ? opendir(BOOT_DIR "/snapshots") : NULL;
  bool held = false;
  const char *needle = text("\"program\\t%d\\t", pid);
  for (struct dirent *e; dir && !held && (e = readdir(dir));) {
    FILE *j = e->d_name[0] == '.' ? NULL : fopen(text(BOOT_DIR "/snapshots/%s/session.json", e->d_name), "rb");
    if (!j) continue;
    struct buf b = { 0 };
    char chunk[65536];
    for (size_t got; (got = fread(chunk, 1, sizeof chunk, j)) > 0;) buf_addn(&b, chunk, got);
    fclose(j);
    buf_add(&b, "");
    for (char *at = strstr(b.data, needle); at && !held; at = strstr(at + 1, needle)) {
      char *end = strchr(at + 1, '"'), *edit = strstr(at, "/!Edit/");
      held = edit && end && edit < end;
    }
    free(b.data);
  }
  if (dir) closedir(dir);
  return !held;
}

/* Edit's recovery copies left by a closed tab or a crash (recover.c in !Edit): said once a start, unless Edit is running
   (it offers them itself when it starts, or has); not those of an Edit running in another browser on the same /home, nor
   of one a kept suspended session holds. */
static void tell_recovered(void) {
  DIR *dir = opendir(RECOVERY);
  if (!dir) return;
  /* Edit's copies ("e<mark>-<window>"), and AbiWord's backups ("abiword-..."), which it offers nothing for at its next start. */
  int edit = 0, abiword = 0;
  for (struct dirent *e; (e = readdir(dir));) {
    if (edit_left_over(e->d_name)) edit++;
    else if (!strncmp(e->d_name, "abiword-", 8)) abiword++;
  }
  closedir(dir);
  if (edit) {
    ossys_kernel_process_info_list_t tasks = { NULL, 0 };
    if (ossys_kernel_process_list(procs, &tasks) == 0)
      for (uint32_t i = 0; i < tasks.len; i++) if (!strcmp(tasks.items[i].name, "Edit")) edit = 0;
  }
  if (!edit && !abiword) return;
  const char *aw = abiword == 1 ? text(" AbiWord kept a backup of a document with changes that were not saved: it is in %s, as an AbiWord "
                                       "document named after the original; open it to recover it, and delete it when it is no longer wanted.", RECOVERY)
                 : abiword ? text(" AbiWord kept backups of %d documents with changes that were not saved: they are in %s, as AbiWord documents "
                                  "named after the originals; open one to recover it, and delete each when it is no longer wanted.", abiword, RECOVERY) : "";
  if (edit)
    message_to_run(text("Edit kept copies of %d document%s with changes that were not saved when OSSys last closed. Open Edit to recover "
                        "or discard %s (they are kept in %s until then).%s", edit, edit == 1 ? "" : "s", edit == 1 ? "it" : "them", RECOVERY, aw),
                   "Later", "Open Edit", APPS "/!Edit/!Run", "--recover");
  else message_to_run(text("%s", aw + 1), "Later", "Open Recovery", RECOVERY, NULL);
}

void home_comforts(void) {
  if (setup_pending() || option_on("system.shell") || (welcomed && told)) return;
  char provider[32] = "", state[32] = "";
  sscanf(option("system.home"), "%31s %31s", provider, state);
  bool storage = *provider && strcmp(provider, "memory"), online = !strcmp(state, "online");
  /* (Not while /home is connecting, nor while it is connected and its Choices are not yet applied: they may say that the
     Welcome was seen in another browser.) */
  if (!strcmp(state, "connecting") || (storage && online && stage != DONE)) return;
  if (!welcomed) {
    welcomed = true;
    /* The Welcome window, at the first start: once seen (it says so itself when shown), never again unasked. Not where storage
       is named but not connected here (offline, or to be allowed again): that is someone who has been here before. It is an
       ordinary program, started quietly now that the desktop is up, and costs a start that has seen it one option read. */
    if (!option_on("welcome.seen") && (!storage || online)) {
      const char *argv[] = { WELCOME };
      start_quietly(argv, 1, "Welcome");
    }
  }
  /* (Not while a session is resumed: its Edit, carried on as it was, still holds what the copies hold.) */
  if (!told && storage && online && stage == DONE) {
    told = true;
    if (!session_resuming()) tell_recovered();
  }
}
