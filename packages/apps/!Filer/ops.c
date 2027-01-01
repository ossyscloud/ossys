/* Filer operations: what is done to files and programs, apart from how a directory is shown
   (view.c) and from the Filer's wiring (!RunImage.c).

   Here: listing a directory, copy, move, delete and count (with the Filer Action window), stamp,
   access and set type, running a program or application by file type, boxes and menus, the
   pinboard, and the Free space display. (An application's !Boot, and the tables it fills, are in desk.c.) */
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <limits.h>
#include <pwd.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <time.h>
#include <unistd.h>
#include "filer.h"
#include "plain.h"
#include "../../c/json.h"

ossys_handle fs, fs_root, procs, modules, env, services, admin;

#ifndef FICLONE
#define FICLONE _IOW(0x94, 9, int)
#endif
#define PYTHON "/bin/python"
#define NODE "/usr/bin/node"
/* What runs an application, in the order looked for: a Python program, a TypeScript one (as JavaScript, on /bin/qjs), and !Run,
   which is a compiled program or a shell script (as on RISC OS, one that runs the program, !RunImage). */
static const char *const RUN_FILES[] = { "!Run.py", "!Run.js", "!Run" };
/* Extensions that are text whatever else they are. A name with no extension is text too. */
static const char *const TEXT[] = { "txt", "md", "c", "h", "sh", "json", "toml", "cfg", "log", "" };
static const char *const PICTURED[] = { "md", "c", "h", "sh", "json" };
/* How long an operation runs before its window appears (at once, with Verbose set). */
#define ACTION_SHOWS_MS 500
/* How many files' details are asked for in one call. */
#define TOGETHER 400

static bool among(const char *word, const char *const list[], size_t n) {
  for (size_t i = 0; i < n; i++) if (!strcmp(word, list[i])) return true;
  return false;
}

/* ---- Entries ------------------------------------------------------------------------------------ */

bool is_app(const struct entry *e) { return e->directory && e->name[0] == '!' && strcmp(e->name, "!Sprites") != 0; }

/* A file's type: its extension in lower case, with every kind of plain text as "txt". A file
   with no extension that may be executed (`mode` has an execute bit) is a "binary": what is in
   /bin. (Told by its permissions, not by reading it: looking inside every file of a directory
   would fetch the whole of each from the image.) A file called Templates is "templates", as
   RISC OS knew an application's window templates by that name, and one called Res
   is "res", the Toolbox's objects. */
/* What the personalities' manifests (/usr/lib/personalities/<name>.json) give the desktop, each in its "desktop" object:
   read once, when first wanted (a manifest without one gives nothing; with none, a name is only a name). */
static struct personality *desks;
static int desks_len = -1;

/* Whether the user is in a group, by its name ("": everyone is). */
static bool in_group(const char *name) {
  if (!*name) return true;
  const struct group *g = getgrnam(name);
  gid_t mine[64];
  int n = g ? getgroups(64, mine) : 0;
  for (int i = 0; i < n; i++) if (mine[i] == g->gr_gid) return true;
  return g && g->gr_gid == getegid();
}

static int by_text(const void *a, const void *b) { return strcmp(*(char *const *)a, *(char *const *)b); }

const struct personality *personalities_desk(int *n) {
  if (desks_len < 0) {
    desks_len = 0;
    char **names = NULL;
    int count_ = 0;
    DIR *d = opendir(MANIFESTS);
    for (struct dirent *e; d && (e = readdir(d));) {
      size_t len = strlen(e->d_name);
      if (len > 5 && !strcmp(e->d_name + len - 5, ".json")) { names = regrab(names, (size_t)(count_ + 1) * sizeof *names); names[count_++] = keep(e->d_name); }
    }
    if (d) closedir(d);
    /* (In the order of their names, as the Personalities module reads them: the first whose form a name has wins.) */
    if (count_) qsort(names, (size_t)count_, sizeof *names, by_text);
    for (int i = 0; i < count_; i++) {
      char *body = jread_file(join(MANIFESTS, names[i]));
      jnode *m = body ? jparse(body, NULL) : NULL;
      const jnode *desk = jget(m, "desktop"), *boot = jget(desk, "boot"), *types = jget(desk, "types"), *exts = jget(desk, "extensions");
      const jnode *launch = jget(m, "launch"), *opens = jget(desk, "open-with");
      const char *name = jstr(m, "name", NULL), *typed_ = jstr(desk, "typed", "");
      /* (One for a group is the desktop's only for the group's members: for anyone else it is not there.) */
      if (name && desk && desk->type == J_OBJ && in_group(jstr(m, "group", ""))) {
        struct personality p = { .name = keep(name), .label = keep(jstr(desk, "label", name)), .app = keep(jstr(desk, "app", "")), .sprites = keep(jstr(desk, "sprites", "")), .start = keep(jstr(desk, "start", "")), .sprite_length = jint(desk, "sprite-length") };
        /* The form of a name that carries a type: its text, then an x for each hexadecimal digit. */
        size_t len = strlen(typed_);
        while (p.digits < len && typed_[len - 1 - p.digits] == 'x') p.digits++;
        p.lead = keepf("%.*s", (int)(len - p.digits), typed_);
        if (!*p.lead) p.digits = 0;
        for (unsigned j = 0; boot && boot->type == J_ARR && j < boot->n; j++) {
          if (boot->items[j]->type != J_STR) { p.nboot = 0; break; }
          p.boot = regrab(p.boot, (size_t)(p.nboot + 1) * sizeof *p.boot);
          p.boot[p.nboot++] = keep(boot->items[j]->str);
        }
        if (p.nboot && p.boot[0][0] != '/') p.nboot = 0;
        for (unsigned j = 0; types && types->type == J_OBJ && j < types->n; j++) {
          if (types->items[j]->type != J_STR) continue;
          char *type = keep(types->keys[j]);
          for (char *c = type; *c; c++) *c = (char)tolower((unsigned char)*c);
          p.types = regrab(p.types, (size_t)(p.ntypes + 1) * sizeof *p.types);
          p.types[p.ntypes][0] = type;
          p.types[p.ntypes++][1] = keep(types->items[j]->str);
        }
        /* (Extensions whose files are drawn by the personality's sprites, as the files it runs: "exe" is dos_file_exe.) */
        for (unsigned j = 0; *p.sprites && exts && exts->type == J_ARR && j < exts->n; j++) {
          if (exts->items[j]->type != J_STR) continue;
          char *ext = keep(exts->items[j]->str);
          for (char *c = ext; *c; c++) *c = (char)tolower((unsigned char)*c);
          p.exts = regrab(p.exts, (size_t)(p.nexts + 1) * sizeof *p.exts);
          p.exts[p.nexts++] = ext;
        }
        /* "Open with <label>" (open-with: extensions, and "folder" for a directory) starts the manifest's `launch` words
           with the path, so only with them, whole, beginning with a path. */
        for (unsigned j = 0; launch && launch->type == J_ARR && j < launch->n; j++) {
          if (launch->items[j]->type != J_STR) { p.nlaunch = 0; break; }
          p.launch = regrab(p.launch, (size_t)(p.nlaunch + 1) * sizeof *p.launch);
          p.launch[p.nlaunch++] = keep(launch->items[j]->str);
        }
        if (p.nlaunch && p.launch[0][0] != '/') p.nlaunch = 0;
        for (unsigned j = 0; p.nlaunch && opens && opens->type == J_ARR && j < opens->n; j++) {
          if (opens->items[j]->type != J_STR) continue;
          char *ext = keep(opens->items[j]->str);
          for (char *c = ext; *c; c++) *c = (char)tolower((unsigned char)*c);
          p.opens = regrab(p.opens, (size_t)(p.nopens + 1) * sizeof *p.opens);
          p.opens[p.nopens++] = ext;
        }
        desks = regrab(desks, (size_t)(desks_len + 1) * sizeof *desks);
        desks[desks_len++] = p;
      }
      jfree(m);
      free(body);
      free(names[i]);
    }
    free(names);
  }
  *n = desks_len;
  return desks;
}

/* A name's type in a personality's form (",xxx" ends it): the digits in lower case, and whose (`whose`), or NULL. */
static const char *typed(const char *name, const struct personality **whose) {
  int count_;
  const struct personality *p = personalities_desk(&count_);
  size_t n = strlen(name);
  for (int i = 0; i < count_; i++) {
    size_t lead = strlen(p[i].lead), digits = p[i].digits;
    if (!digits || n <= lead + digits || strncmp(name + n - digits - lead, p[i].lead, lead)) continue;
    char *hex = text("%s", name + n - digits);
    bool all = true;
    for (char *c = hex; *c && all; c++) { all = isxdigit((unsigned char)*c); *c = (char)tolower((unsigned char)*c); }
    if (!all) continue;
    if (whose) *whose = &p[i];
    return hex;
  }
  return NULL;
}

const char *shown_name(const char *name) {
  /* (Renames, copies and every program still have the whole name: only what a viewer shows loses it.) */
  const struct personality *p = NULL;
  return typed(name, &p) ? text("%.*s", (int)(strlen(name) - strlen(p->lead) - p->digits), name) : name;
}

const char *type_of(const char *name, uint32_t mode) {
  char ext[16];
  const struct personality *p = NULL;
  const char *hex = typed(name, &p);
  if (hex) {
    /* The extension of the same kind where the personality names one; otherwise the type's digits are its type here. */
    for (int i = 0; i < p->ntypes; i++) if (!strcmp(hex, p->types[i][0])) return p->types[i][1];
    return hex;
  }
  if (!strcmp(name, "Templates")) return "templates";
  if (!strcmp(name, "Res")) return "res";
  ext_of(name, ext);
  if (!*ext && (mode & 0111)) return "binary";
  return among(ext, TEXT, COUNT(TEXT)) ? "txt" : text("%s", ext);
}

/* Only a small file is looked into: a compiled program is not a script, and reading one in the
   image may fetch it. */
#define SCRIPT_LIMIT 65536

void note_script(struct entry *e, const char *path) {
  char ext[16], first[16] = "";
  e->script = false;
  if (e->directory) return;
  ext_of(e->name, ext);
  if (*ext) return;
  if (e->known && (e->size < 9 || e->size > SCRIPT_LIMIT)) return;
  int fd = open(path, O_RDONLY | O_NONBLOCK);
  if (fd < 0) return;
  struct stat st;
  if (fstat(fd, &st) == 0 && S_ISREG(st.st_mode) && st.st_size <= SCRIPT_LIMIT) {
    ssize_t n = read(fd, first, sizeof first - 1);
    if (n > 0) {
      first[n] = 0;
      size_t len = !strncmp(first, "#!/bin/bash", 11) ? 11 : !strncmp(first, "#!/bin/sh", 9) ? 9 : 0;
      e->script = len && (first[len] == 0 || first[len] == '\n' || first[len] == ' ' || first[len] == '\r');
    }
  }
  close(fd);
}

/* The sprite for an entry, by RISC OS's names: "!edit" for the application !Edit, "file_txt" for
   a text file, "directory". The desktop falls back to "application" and "file_xxx" for ones
   nobody has supplied a picture for. */
const char *sprite_for(const struct entry *e) {
  char ext[16];
  if (is_app(e)) {
    char *lower = text("%s", e->name);
    for (char *c = lower; *c; c++) *c = (char)tolower((unsigned char)*c);
    return lower;
  }
  /* A directory of sprites has a picture of its own, and so has a shell script, as RISC OS's Obey
     files have: a file called .sh, or one with no extension whose first line names the shell (an
     application's !Run and !Boot among them). */
  if (e->directory) return strcmp(e->name, "!Sprites") == 0 ? "directory_sprites" : "directory";
  /* (Some kinds of text have a picture of their own, though they are run as text.) */
  ext_of(e->name, ext);
  if (!strcmp(ext, "sh") || (!*ext && e->script)) return "file_obey";
  /* A personality's type that is no extension of OSSys's: its sprites are kept apart from OSSys's, under its prefix (the
     desktop falls back to file_xxx of OSSys's set, then to file_xxx). */
  const struct personality *p = NULL;
  const char *type = type_of(e->name, e->mode), *hex = typed(e->name, &p);
  if (hex && !strcmp(type, hex)) return text("%sfile_%s", p->sprites, hex);
  /* An extension a personality draws (its manifest's desktop.extensions: DOS's .exe, .com, .bat), under its prefix: the
     desktop falls back to OSSys's file_xxx for it when the personality's set has none. */
  if (*ext) {
    int np;
    const struct personality *ps = personalities_desk(&np);
    for (int i = 0; i < np; i++) for (int j = 0; j < ps[i].nexts; j++) if (!strcmp(ext, ps[i].exts[j])) return text("%sfile_%s", ps[i].sprites, ext);
  }
  return text("file_%s", among(ext, PICTURED, COUNT(PICTURED)) ? ext : type);
}

const char *sprite_at(const char *path, const struct entry *e) {
  const char *sprite = sprite_for(e);
  const struct personality *p = path && is_app(e) ? foreign_app(path) : NULL;
  /* (A personality's application by its name as that system looks it up: cut to the length of its sprites' names, as
     RISC OS takes the first 12 characters of "!name". A dot stays: the personality names its sprites' files with the
     dots of the names it stands for.) */
  if (!p) return sprite;
  int most = p->sprite_length > 0 && (size_t)p->sprite_length < strlen(sprite) ? p->sprite_length : (int)strlen(sprite);
  return text("%s%.*s", p->sprites, most, sprite);
}

void entries_free(struct entries *e) {
  for (int i = 0; i < e->len; i++) free(e->items[i].name);
  free(e->items);
  *e = (struct entries){ NULL, 0 };
}
struct entry entry_copy(const struct entry *e) {
  struct entry copy = *e;
  copy.name = keep(e->name);
  return copy;
}

static int by_kind_then_name(const void *a, const void *b) {
  const struct entry *x = a, *y = b;
  if (x->directory != y->directory) return (int)y->directory - (int)x->directory;
  return strcmp(x->name, y->name);
}

bool list_all(const char *path, struct entries *out, bool details) {
  ossys_handle dir;
  ossys_fs_dir_entry_list_t read;
  *out = (struct entries){ NULL, 0 };
  if (ossys_fs_descriptor_open_at(fs_root, rel(path), OSSYS_FS_OPEN_FLAGS_READ | OSSYS_FS_OPEN_FLAGS_DIRECTORY, 0, &dir, NULL) != 0) return false;
  int r = ossys_fs_descriptor_read_dir(dir, &read, NULL);
  ossys_drop(dir);
  if (r != 0) return false;
  out->len = (int)read.len;
  out->items = grab(read.len * sizeof *out->items);
  for (int i = 0; i < out->len; i++)
    out->items[i] = (struct entry){ .name = keep(read.items[i].name), .directory = read.items[i].kind == OSSYS_FS_FILE_TYPE_DIRECTORY, .link = read.items[i].kind == OSSYS_FS_FILE_TYPE_SYMLINK };
  /* A link is shown as what it points to: whether that is a directory is asked of each, and with
     `details` every item is asked for its own, all in a call for each few hundred. */
  const char *base = rel(path);
  for (int from = 0; from < out->len; from += TOGETHER) {
    int to = from + TOGETHER < out->len ? from + TOGETHER : out->len, asked = 0;
    ossys_together_begin();
    for (int i = from; i < to; i++) {
      struct entry *e = &out->items[i];
      if (!details && !e->link) continue;
      ossys_fs_descriptor_stat_at(fs_root, strcmp(base, ".") ? text("%s/%s", base, e->name) : e->name, NULL, NULL);
      asked++;
    }
    bool sent = asked > 0 && ossys_together_send() == 0;
    for (int i = from; sent && i < to; i++) {
      struct entry *e = &out->items[i];
      ossys_fs_stat_t st;
      if (!details && !e->link) continue;
      if (ossys_fs_descriptor_stat_at(fs_root, "", &st, NULL) != 0) { if (e->link) e->directory = false; continue; }
      e->known = true;
      e->mode = st.mode;
      e->size = st.size;
      e->mtime_ns = st.mtime_ns;
      if (e->link) e->directory = st.kind == OSSYS_FS_FILE_TYPE_DIRECTORY;
    }
    ossys_together_end();
  }
  qsort(out->items, (size_t)out->len, sizeof *out->items, by_kind_then_name);
  return true;
}

/* A directory's names, less those starting with a dot (hidden, as Unix tools hide them: .bash_history and the like). */
bool list_shown(const char *path, struct entries *out) {
  if (!list_all(path, out, false)) return false;
  int kept = 0;
  for (int i = 0; i < out->len; i++) {
    if (out->items[i].name[0] == '.') free(out->items[i].name);
    else out->items[kept++] = out->items[i];
  }
  out->len = kept;
  return true;
}

/* The time zone dates are shown in, as Configure has it: programs learn it from the system variable TZ. */
void use_zone(void) {
  ossys_string_option_t zone = { false, "" };
  const char *have = getenv("TZ");
  if (ossys_system_env_get(env, "TZ", &zone) != 0 || !zone.some || (have && !strcmp(have, zone.value))) return;
  setenv("TZ", zone.value, 1);
  tzset();
}

static const char *date_text(uint64_t mtime_ns) {
  struct tm tm;
  time_t at = (time_t)(mtime_ns / 1000000000u);
  if (mtime_ns == 0 || !localtime_r(&at, &tm)) return "";
  return text("%04d-%02d-%02d %02d:%02d", tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday, tm.tm_hour, tm.tm_min);
}

const char *describe(const struct entry *e) {
  if (!e->known) return "";
  if (e->directory) return text("%9s  %s", "", date_text(e->mtime_ns));
  return text("%8lluB  %s", (unsigned long long)e->size, date_text(e->mtime_ns));
}

/* ---- Boxes ------------------------------------------------------------------------------------------- */

/* A box that is up. One that asks whether to delete keeps what is to be deleted; one an operation waits on
   (`answer`) has the button pressed written there (-2: closed unanswered). */
struct box { struct box *next; ossys_handle win; uint32_t id; bool confirm; char *dir; struct entries chosen; int *answer; char *run[2]; };
static struct box *boxes;

static struct box *box(const char *title, const char *words, const char *const buttons[], uint32_t n, bool confirm, const char *dir, struct entries *chosen) {
  struct box *b = grab(sizeof *b);
  *b = (struct box){ .confirm = confirm, .dir = keep(dir ? dir : "") };
  if (chosen) { b->chosen = *chosen; *chosen = (struct entries){ NULL, 0 }; }
  if (ossys_desktop_wimp_create_box(ossys_wimp(), title, words, (ossys_string_option_t){ false, "" }, (ossys_string_list_t){ (const char **)buttons, n }, &b->win, NULL) != 0) {
    say("%s: %s", title, words);
    entries_free(&b->chosen);
    free(b->dir);
    free(b);
    return NULL;
  }
  ossys_desktop_window_id(b->win, &b->id);
  b->next = boxes;
  boxes = b;
  return b;
}

void message(const char *words) {
  static const char *const ok[] = { "OK" };
  box("Message from Filer", words, ok, 1, false, NULL, NULL);
}

void message_to_run(const char *words, const char *later, const char *go, const char *program, const char *arg) {
  const char *const buttons[] = { later, go };
  struct box *b = box("Message from Filer", words, buttons, 2, false, NULL, NULL);
  if (b) { b->run[0] = keep(program); b->run[1] = arg ? keep(arg) : NULL; }
}

static const char *why_text(int why) {
  switch (why) {
    case EROFS: return "the filing system is read-only";
    case ENOTEMPTY: return "the directory is not empty";
    case EEXIST: return "that name is already taken";
    case ENOENT: return "it was not found";
    case ENOSPC: return "there is no space";
    case EPERM: return "that is not allowed";
    case EINVAL: return "that is not a valid name";
    case EACCES: return "it is protected";
    case ENOTSUP: return "this filing system cannot do that";
    case ELOOP: return "it is a link that leads round a loop of links";
    default: return strerror(why);
  }
}
void complain(const char *what, int why) { message(text("%s: %s.", what, why_text(why))); }

/* Takes a box off the list (it is the caller's to let go). */
static struct box *box_taken(uint32_t id) {
  for (struct box **at = &boxes; *at; at = &(*at)->next) {
    if ((*at)->id != id) continue;
    struct box *b = *at;
    *at = b->next;
    return b;
  }
  return NULL;
}
static void box_free(struct box *b) {
  ossys_drop(b->win);
  free(b->run[0]);
  free(b->run[1]);
  entries_free(&b->chosen);
  free(b->dir);
  free(b);
}

/* ---- Applications --------------------------------------------------------------------------------------- */

ossys_handle nowhere(void) {
  static int fd = -1;
  if (fd < 0) fd = open("/dev/null", O_RDWR);
  int handle = fd < 0 ? -1 : ossys_fd_handle(fd);
  return handle < 0 ? 0 : (ossys_handle)handle;
}

/* Runs a *command, with nowhere for it to write. */
bool command(const char *line, const char **why) {
  ossys_kernel_error_t error = OSSYS_KERNEL_ERROR_FAILED;
  int32_t code = 0;
  int r = ossys_kernel_modules_run_command(modules, line, nowhere(), &code, &error);
  if (r != 0 && why) *why = r == 1 ? ossys_kernel_error_name(error) : ossys_error();
  return r == 0;
}

/* Only an application in the read-only image may grant itself privileged interfaces
   or declare a service: one whose real path (links followed)
   is in /apps, on the filing system /apps itself is on. Asked only of a
   !Boot with a grant or service line, or one that is more than plain `filer` lines (desk.c). Its
   grant names the real path, which is what the kernel checks. NULL if it is not one. */
const char *trusted(const char *dir) {
  static char real[PATH_MAX];
  struct stat apps, here;
  if (!realpath(dir, real) || strncmp(real, APPS "/", strlen(APPS) + 1) != 0) return NULL;
  if (stat(APPS, &apps) != 0 || stat(real, &here) != 0 || apps.st_dev != here.st_dev) return NULL;
  return real;
}

/* Consoles of programs started from here: each waits out of sight unless its program writes to it. */
struct console { struct console *next; ossys_handle win, child; uint32_t id, pid; char *name, *ended; };
static struct console *consoles;

static struct console *console_of(uint32_t id) {
  for (struct console *c = consoles; c; c = c->next) if (c->id == id) return c;
  return NULL;
}

static void console_free(struct console *gone) {
  for (struct console **at = &consoles; *at; at = &(*at)->next) if (*at == gone) { *at = gone->next; break; }
  ossys_drop(gone->child);
  ossys_drop(gone->win);
  free(gone->name);
  free(gone->ended);
  free(gone);
}

/* Why a path could not be started as a program, as far as looking at it tells. */
static const char *why_not(const char *name, const char *path, ossys_kernel_error_t error) {
  char head[257];
  int fd = open(path, O_RDONLY);
  ssize_t n = fd < 0 ? 0 : read(fd, head, 256);
  int why = errno;
  if (fd >= 0) close(fd);
  if (fd >= 0 && n < 0) return text("could not read '%s' (%s)", name, strerror(why));
  if (error != OSSYS_KERNEL_ERROR_NOT_FOUND) return text("could not start '%s' (%s)", name, ossys_kernel_error_name(error));
  if (fd < 0 || n < 2 || head[0] != '#' || head[1] != '!') return text("'%s' not found", name);
  /* A script: the interpreter its "#!" line names is what is missing. */
  head[n] = 0;
  char *needs = head + 2;
  needs += strspn(needs, " \t");
  needs[strcspn(needs, " \t\r\n")] = 0;
  return text("'%s' needs '%s', which was not found", name, needs);
}

static ossys_handle personalities(void);

/* What the next program started here is lent (ADR 0136), set just before the start and taken by it: the file or
   folder the user opened with a personality's program, which a confined one reaches however far outside its reach it
   lies (a host folder mounted elsewhere, /apps), for as long as it runs. Lent so that it may be changed where the
   place itself may be. A program that is not confined is given it and makes nothing of it. */
static const char *lend_next;

/* What opening `path` with a personality's program lends it: a folder itself; a file its folder (a program's folder
   is DOS's C:, a CD image's .cue names the .bin beside it), or the file alone where the folder is the root or the root
   of something mounted there. */
static const char *lent_for(const char *path) {
  struct stat st, here, above;
  const char *dir = parent(path);
  if (stat(path, &st) == 0 && S_ISDIR(st.st_mode)) return path;
  return !strcmp(dir, "/") || stat(dir, &here) != 0 || stat(parent(dir), &above) != 0 || here.st_dev != above.st_dev ? path : dir;
}

/* Runs a program with a console that stays out of sight unless something is written to it. Gives its pid, or 0 if it did not start.
   `set` (n of them; none: the system variables alone) are variables it has beside the system variables as they are
   now (the Env module's: what /home/!Boot set since this program started among them, home.c). */
uint32_t run_with(const char *const argv[], uint32_t argc, const char *name, const char *cwd, const char *const set[][2], int n) {
  ossys_string_string_tuple_list_option_t given = { false, { NULL, 0 } };
  if (n > 0) {
    ossys_string_string_tuple_list_t all = { NULL, 0 };
    if (ossys_system_env_all(env, &all) != 0) all.len = 0;
    given.some = true;
    given.value.items = ossys_alloc((size_t)(all.len + (uint32_t)n) * sizeof *given.value.items);
    for (uint32_t i = 0; i < all.len; i++) {
      bool replaced = false;
      /* (One of `set` takes the place of the system's of that name.) */
      for (int k = 0; k < n; k++) if (!strcmp(set[k][0], all.items[i].f0)) replaced = true;
      if (!replaced) given.value.items[given.value.len++] = all.items[i];
    }
    for (int i = 0; i < n; i++) given.value.items[given.value.len++] = (ossys_string_string_tuple_t){ set[i][0], set[i][1] };
  }
  struct console *c = grab(sizeof *c);
  ossys_handle tty = 0, stdio[3] = { 0, 0, 0 };
  ossys_kernel_error_t why = OSSYS_KERNEL_ERROR_FAILED;
  *c = (struct console){ .name = keep(name) };
  if (ossys_desktop_wimp_create_console(ossys_wimp(), name, 80, 24, &c->win, NULL) != 0) { free(c->name); free(c); return 0; }
  ossys_desktop_window_id(c->win, &c->id);
  /* The terminal four times: the program's input, output and errors, which move to it, and one to say whose keyboard it is. */
  bool have = ossys_desktop_window_terminal(c->win, &tty, NULL) == 0;
  for (int i = 0; have && i < 3; i++) have = ossys_desktop_window_terminal(c->win, &stdio[i], NULL) == 0;
  const char *path = strchr(argv[0], '/') ? argv[0] : text("/bin/%s", argv[0]);
  /* What it is lent goes with it as the preopen "lent" (ADR 0136), which its start moves to it. */
  ossys_kernel_preopen_t lent = { "lent", 0 };
  ossys_system_personality_error_t unlent;
  bool lending = lend_next && personalities() && ossys_system_personalities_lend(personalities(), lend_next, true, &lent.dir, &unlent) == 0;
  lend_next = NULL;
  /* Programs start in the directory given, or in home if that cannot be written to. */
  if (!have || ossys_kernel_process_start(procs, path, (ossys_string_list_t){ (const char **)argv, argc }, given,
                                          strncmp(cwd, APPS, strlen(APPS)) ? cwd : HOME, (ossys_handle_list_t){ stdio, 3 }, (ossys_kernel_preopen_list_t){ lending ? &lent : NULL, lending ? 1 : 0 },
                                          OSSYS_KERNEL_START_OPTIONS_NEW_SESSION, &c->child, &why) != 0) {
    const char *said = have ? why_not(argv[0], path, why) : "no terminal";
    if (!have && lending) ossys_drop(lent.dir);
    if (!have) for (int i = 0; i < 3; i++) ossys_drop(stdio[i]);
    ossys_drop(tty);
    ossys_desktop_window_close(c->win);
    ossys_drop(c->win);
    message(text("Could not run '%s': %s.", name, said));
    free(c->name);
    free(c);
    return 0;
  }
  /* The program leads a session of its own and owns its console's keyboard, so Ctrl-C reaches it. */
  ossys_fs_terminal_state_t state;
  ossys_kernel_child_pid(c->child, &c->pid);
  if (ossys_fs_descriptor_get_terminal(tty, &state, NULL) == 0) {
    state.foreground = c->pid;
    ossys_fs_descriptor_set_terminal(tty, state, NULL);
  }
  ossys_drop(tty);
  c->next = consoles;
  consoles = c;
  return c->pid;
}

/* The largest !Run that is read to see whether it is of the plain form. */
#define RUN_SCRIPT_MOST 4096

/* Runs a program, as run_with does with no variables set (but OSSYS_STARTED_AS=applet if `applet`). An application's !Run that is a script
   has APP set to the application's directory; one of the plain form (plain.h) is
   not run by sh at all: the program it names is started here, with what sh would have given it. */
static uint32_t launch_program(const char *const argv[], uint32_t argc, const char *name, const char *cwd, bool applet) {
  /* APP is the application's real directory, as the kernel gives it (a !Run reached through a link is its target's). */
  char real[PATH_MAX], head[RUN_SCRIPT_MOST + 1];
  const char *dir = NULL;
  ssize_t got = -1;
  if (argv[0][0] == '/' && !strcmp(leaf(argv[0]), "!Run") && realpath(argv[0], real) && !strcmp(leaf(real), "!Run")) {
    dir = parent(real);
    if (leaf(dir)[0] != '!' || !leaf(dir)[1]) dir = NULL;
  }
  if (dir) {
    int fd = open(argv[0], O_RDONLY);
    if (fd >= 0) { got = read(fd, head, sizeof head); close(fd); }
  }
  static const char *const as_applet[][2] = { { "OSSYS_STARTED_AS", "applet" } };
  if (got < 2 || head[0] != '#' || head[1] != '!') return run_with(argv, argc, name, cwd, applet ? as_applet : NULL, applet ? 1 : 0);
  head[got] = 0;
  struct plain_run plain;
  const char *app[][2] = { { "APP", dir }, { "OSSYS_STARTED_AS", "applet" } };
  if (got > RUN_SCRIPT_MOST || memchr(head, 0, (size_t)got) || !plain_run(head, argv[0], dir, &plain)) return run_with(argv, argc, name, cwd, app, applet ? 2 : 1);
  /* The program and its words, the arguments after them if the script passed them on ("$@"), and in its environment APP and the script's assignments. */
  uint32_t n = (uint32_t)plain.argc + (plain.rest ? argc - 1 : 0);
  const char **words = ossys_alloc((n + 1) * sizeof *words);
  const char *(*set)[2] = ossys_alloc((size_t)(plain.sets + 2) * sizeof *set);
  for (int i = 0; i < plain.argc; i++) words[i] = text("%s", plain.argv[i]);
  for (uint32_t i = 1; plain.rest && i < argc; i++) words[plain.argc + i - 1] = argv[i];
  set[0][0] = "APP";
  set[0][1] = dir;
  for (int i = 0; i < plain.sets; i++) {
    const char *equals = strchr(plain.set[i], '=');
    set[i + 1][0] = text("%.*s", (int)(equals - plain.set[i]), plain.set[i]);
    set[i + 1][1] = text("%s", equals + 1);
  }
  int sets = plain.sets + 1;
  if (applet) { set[sets][0] = "OSSYS_STARTED_AS"; set[sets++][1] = "applet"; }
  plain_run_free(&plain);
  return run_with(words, n, name, cwd, (const char *const (*)[2])set, sets);
}

/* Runs a program for the user, as launch_program does, and tells the desktop it is starting: the
   page shows it is loading until something of it appears. */
static uint32_t run_program(const char *const argv[], uint32_t argc, const char *name, const char *cwd) {
  /* (The kernel fetches and compiles a program before there is a process: until the start returns with a pid,
     the desktop is told that one is on its way, so the first run of a large program shows it is loading too.) */
  ossys_handle soon = 0;
  if (ossys_desktop_wimp_starting_soon(ossys_wimp(), &soon, NULL) != 0) soon = 0;
  uint32_t pid = launch_program(argv, argc, name, cwd, false);
  if (pid) ossys_desktop_wimp_starting(ossys_wimp(), pid);
  if (soon) ossys_drop(soon);
  return pid;
}

/* Runs a program the user does not see (it has no window, and the desktop is not told one is starting); 0 if it could
   not be started. */
uint32_t start_quietly(const char *const argv[], uint32_t argc, const char *name) { return launch_program(argv, argc, name, HOME, false); }

/* Programs that have ended: a console nothing was printed to goes; otherwise the output stays to be read. */
void reap(void) {
  ossys_kernel_wait_status_t ended;
  while (ossys_kernel_process_wait_for(procs, -1, OSSYS_KERNEL_WAIT_OPTIONS_NOHANG | OSSYS_KERNEL_WAIT_OPTIONS_EXITED, &ended, NULL) == 0 && ended.pid) {
    boot_ended(ended.pid);
    session_child_ended(ended.pid, (uint32_t)ended.code, ended.signal_);
    view_thumbnails_made(ended.pid);
    for (struct console *c = consoles; c; c = c->next) {
      bool unused = false;
      if (c->pid != ended.pid) continue;
      ossys_drop(c->child);
      c->child = 0;
      c->pid = 0;
      c->ended = keep(ended.signal_ ? text("ended by signal %d", (int)ended.signal_) : text("ended with status %d", (int)ended.code));
      if (ossys_desktop_window_close_if_unused(c->win, &unused) == 0 && unused) console_free(c);
      else ossys_desktop_window_set_title(c->win, text("%s (finished)", c->name));
      break;
    }
  }
}

/* Ask Angus about what a program printed: the end of its console's text, with how it ended. Angus shows it, and sends it when the user says (ADR 0188). */
#define OUTPUT_MOST 20000
static void ask_output(uint32_t id) {
  for (struct console *c = consoles; c; c = c->next) {
    const char *said = NULL;
    if (c->id != id || ossys_desktop_window_shown_text(c->win, OUTPUT_MOST, &said, NULL) != 0 || !said) continue;
    if (!ossys_ask_angus("output", text("%s, %s", c->name, c->ended ? c->ended : "still running"), said, strlen(said))) message("This could not be given to Angus.");
    return;
  }
}

/* The same about files chosen in a viewer: their paths, which Angus reads as files dropped on it. */
static void ask_files(const char *dir, const struct entries *chosen) {
  struct buf b = { 0 };
  for (int i = 0; i < chosen->len; i++) if (!chosen->items[i].directory) { buf_add(&b, join(dir, chosen->items[i].name)); buf_addn(&b, "", 1); }
  if (b.len && !ossys_ask_angus("files", "", b.data, b.len)) message("The files could not be given to Angus.");
  free(b.data);
}

/* Tells the Wimp what a program was started as, for a suspend: started again, it is started so, through its application's
   !Run, which may set what it needs, rather than as what it has become. (Words with a tab or a line break could not be told apart.) */
void started_as(uint32_t pid, const char *const argv[], uint32_t argc) {
  struct buf b = { 0 };
  buf_addf(&b, "%u", pid);
  bool whole = pid != 0;
  for (uint32_t i = 0; i < argc; i++) {
    if (strpbrk(argv[i], "\t\n")) whole = false;
    buf_addf(&b, "\t%s", argv[i]);
  }
  if (whole) set_option("system.program-started", b.data);
  free(b.data);
}

/* Starts a program. A console window appears if it prints anything (an error, say). */
static uint32_t start(const char *const argv[], uint32_t argc, const char *cwd) {
  uint32_t pid = run_program(argv, argc, strstr(argv[0], "/!") ? leaf(parent(argv[0])) : leaf(argv[0]), cwd);
  started_as(pid, argv, argc);
  return pid;
}
uint32_t start_program(const char *const argv[], uint32_t argc, const char *cwd) { return start(argv, argc, cwd); }

/* The Personalities module, looked up at the first question; 0 if it is not there. */
static ossys_handle personalities(void) {
  static ossys_handle p;
  static bool asked;
  if (!asked && ossys_lookup(OSSYS_SYSTEM_PERSONALITIES, &p) != 0) p = 0;
  asked = true;
  return p;
}

/* Whether a personality recognises a file, by its name and first bytes, as the kernel will when it is
   started by its path: then it is started so, and the kernel's table says what runs it (or that it is turned off). */
bool personality_runs(const char *path) {
  ossys_handle p = personalities();
  uint8_t head[256];
  ssize_t n = -1;
  if (!p) return false;
  int fd = open(path, O_RDONLY | O_NONBLOCK);
  if (fd >= 0) { n = read(fd, head, sizeof head); close(fd); }
  ossys_string_list_t words;
  ossys_system_personality_error_t why;
  return n >= 0 && ossys_system_personalities_recognise(p, leaf(path), (ossys_bytes){ head, (uint32_t)n }, &words, &why) == 0;
}

/* Whether a personality is turned off in Configure ▸ System. */
bool personality_off(const char *name) {
  ossys_handle p = personalities();
  ossys_string_option_t why = { 0 };
  return p && ossys_system_personalities_refused(p, name, &why) == 0 && why.some;
}

/* What runs the application in a directory: its !Run.py, its !Run.js, or its !Run (the first there is; a script or a
   program: run_program tells them apart); else a run file of another system's that a personality recognises (one of its
   own applications'), looked for only then. */
/* A name in a directory, as it is spelt there: itself if it is there, else the one that differs only in case (a
   system that takes no notice of case wrote !RUN for !Run); NULL if neither. The directory is listed only then. */
const char *named_any_case(const char *dir, const char *name) {
  const char *path = join(dir, name);
  if (access(path, F_OK) == 0) return path;
  DIR *d = opendir(dir);
  const char *found = NULL;
  for (struct dirent *e; d && !found && (e = readdir(d));) if (!strcasecmp(e->d_name, name)) found = join(dir, e->d_name);
  if (d) closedir(d);
  return found;
}

const char *run_file(const char *dir) {
  for (size_t i = 0; i < COUNT(RUN_FILES); i++) {
    const char *path = join(dir, RUN_FILES[i]);
    if (access(path, F_OK) == 0) return path;
  }
  /* The run file a personality's manifest names for its applications first (RISC OS's !Run,feb), whatever order the
     directory lists its names in: a host folder may list !RunImage,ff8 before it, which the personality also runs. */
  int np;
  const struct personality *ps = personalities_desk(&np);
  for (int i = 0; i < np; i++) {
    if (!*ps[i].app) continue;
    const char *path = named_any_case(dir, ps[i].app);
    if (path && personality_runs(path)) return path;
  }
  DIR *d = opendir(dir);
  const char *found = NULL;
  for (struct dirent *e; d && !found && (e = readdir(d));) {
    if (!strncasecmp(e->d_name, "!Run", 4) && personality_runs(join(dir, e->d_name))) found = join(dir, e->d_name);
  }
  if (d) closedir(d);
  return found;
}

/* Runs the application in a directory. Gives its pid, if it started. */
long run_app(const char *dir) {
  boot_app(dir);
  const char *runs = run_file(dir);
  /* (An application of a personality's, its run file one of that system's: the application is lent to what runs it, ADR 0136.) */
  bool own = false;
  for (size_t i = 0; runs && i < COUNT(RUN_FILES); i++) own = own || !strcmp(leaf(runs), RUN_FILES[i]);
  if (runs && !own) lend_next = dir;
  if (runs) return start(&runs, 1, HOME);
  message(text("'%s' has nothing to run.", leaf(dir)));
  return 0;
}

/* Whether a file type is a Node program: JavaScript (.js, .mjs, .cjs), run by node. (.ts is not: it is Edit's, to open.) */
static bool node_type(const char *type) { return !strcmp(type, "js") || !strcmp(type, "mjs") || !strcmp(type, "cjs"); }

/* Opens a file or directory with a personality's program ("Open with DOS"): its manifest's launch words and the path. */
static void open_with(int which, const char *path) {
  int np;
  const struct personality *ps = personalities_desk(&np);
  if (which < 0 || which >= np || !ps[which].nlaunch) return;
  const struct personality *p = &ps[which];
  const char **argv = ossys_alloc((size_t)(p->nlaunch + 1) * sizeof *argv);
  for (int i = 0; i < p->nlaunch; i++) argv[i] = p->launch[i];
  argv[p->nlaunch] = path;
  lend_next = lent_for(path);
  run_program(argv, (uint32_t)p->nlaunch + 1, leaf(path), parent(path));
}

/* A resumed session starting a personality's program again on what it was opened with (the last of its words): lent again. */
void lend_again(const char *const argv[], uint32_t argc) {
  int np;
  const struct personality *ps = personalities_desk(&np);
  if (argc < 2 || argv[argc - 1][0] != '/' || access(argv[argc - 1], F_OK) != 0) return;
  for (int i = 0; i < np; i++) if (ps[i].nlaunch && !strcmp(ps[i].launch[0], argv[0])) lend_next = lent_for(argv[argc - 1]);
}

/* Opens a file by the k'th second way its type has (the menu's entry of `filer openwith`): the program, its arguments and the file. */
static void open_alt(int k, const char *path) {
  int n = 0;
  const struct alt *alt = alt_nth(type_of(leaf(path), 0), k);
  if (!alt) return;
  char **action = alt_action(alt, &n);
  const char **argv = ossys_alloc((size_t)(n + 1) * sizeof *argv);
  for (int i = 0; i < n; i++) argv[i] = text("%s", action[i]);
  argv[n++] = path;
  start(argv, (uint32_t)n, parent(path));
}

/* Runs a Python program, or a JavaScript one with node. If it prints anything, a console window appears to show it. */
static void run_python(const char *path) {
  char ext[16];
  ext_of(leaf(path), ext);
  const char *argv[] = { node_type(ext) ? NODE : PYTHON, path };
  run_program(argv, 2, leaf(path), parent(path));
}

/* The icon bar. What is on it is one stored list, the option iconbar.layout:
   entries one to a line, each an application's directory (or that and ":<name>", for one icon of
   an application with several). The page sets the bar out by it and the Services module shows
   the icons of services; what is left for a program to do is done here, at the start and
   whenever the list changes:
   - an application whose !Boot declared a service that draws its own area on the bar (an
     "applet:" among what it provides) is started when it is listed, and stopped when it is not
     (SIGTERM, then SIGKILL after three seconds). One the user started by hand is left alone;
   - an application no service speaks for gets a launcher: an icon of its own sprite, named as its
     !Boot says (`filer barname`, desk.c; else its name without the "!"), which runs it as a
     double-click in a viewer would;
   - the Filer's own icons ("/apps/!Filer:<name>") each open a directory: the one written after
     "=" in its entry ("/apps/!Filer:Home=/home"), or by default /home. Files is the service's,
     handed over at the start; any other name listed is an icon this program makes (and takes
     away when it is no longer listed). Apps is not one of them: it is an application of its own,
     /apps/Utilities/!Apps, whose !Run runs this program for /apps (since 1 Dec 2026; a layout that
     still says "/apps/!Filer:Apps" is read as that, as packages/abi/src/bar.ts reads it). */
#define BAR_LAYOUT "iconbar.layout"
#define BAR_MOST 64

/* An entry a layout stored earlier may hold, read as what stands for it now (BAR_RENAMED in
   packages/abi/src/bar.ts): Apps was one of the Filer's icons until 1 Dec 2026, and Apps, CPU,
   Pager, Storage, Tasks and TaskList moved from the top of /apps into /apps/Utilities on 5 Dec
   2026, and CPU became Usage on 1 Jan 2027. Whenever the layout is written here (set_place, bar_drop), it is written in
   the new form. A pin on the pinboard is read so too (pins_parse). */
static const char *bar_renamed(const char *entry) {
  static const char *const renamed[][2] = {
    { "/apps/!Filer:Apps", APPS "/Utilities/!Apps" }, { APPS "/!Apps", APPS "/Utilities/!Apps" }, { APPS "/!CPU", APPS "/Utilities/!Usage" },
    { APPS "/Utilities/!CPU", APPS "/Utilities/!Usage" },
    { APPS "/!Pager", APPS "/Utilities/!Pager" }, { APPS "/!Storage", APPS "/Utilities/!Storage" }, { APPS "/!Tasks", APPS "/Utilities/!Tasks" },
    { APPS "/!TaskList", APPS "/Utilities/!TaskList" },
  };
  for (size_t i = 0; i < COUNT(renamed); i++) if (!strcmp(entry, renamed[i][0])) return renamed[i][1];
  return entry;
}
struct launcher { char *entry; ossys_handle icon; uint32_t id; };
static struct launcher *launchers;
static int launchers_len;

#define FILER_APP "/apps/!Filer"
/* The Filer's own icons: each one's name, the directory its entry gives (NULL: the default), and whether it is the service's (never taken away). */
struct place { char *name, *path; ossys_handle icon; uint32_t id; bool service; };
static struct place places[BAR_MOST];
static int places_len;

void bar_places(uint32_t files) {
  places[places_len++] = (struct place){ keep("Files"), NULL, 0, files, true };
}

static const char *place_path(const struct place *p) { return p->path ? p->path : HOME; }

/* An entry of the Filer's own: its name (kept), and the directory after "=" (kept, or NULL). False if it is not one. */
static bool filer_entry(const char *entry, char **name, char **path) {
  size_t n = strlen(FILER_APP ":");
  if (strncmp(entry, FILER_APP ":", n)) return false;
  const char *eq = strchr(entry + n, '=');
  size_t len = eq ? (size_t)(eq - entry - n) : strlen(entry + n);
  if (len == 0) return false;
  *name = keepf("%.*s", (int)len, entry + n);
  *path = eq && eq[1] == '/' ? keep(eq + 1) : NULL;
  return true;
}

/* The Filer's own icons as the layout lists them. */
static void keep_places(char *const entries[], int wanted) {
  bool listed[BAR_MOST] = { false };
  for (int w = 0; w < wanted; w++) {
    char *name, *path;
    int at = -1;
    if (!filer_entry(entries[w], &name, &path)) continue;
    for (int i = 0; i < places_len; i++) if (!strcmp(places[i].name, name)) at = i;
    if (at < 0 && places_len < BAR_MOST) {
      struct place made = { keep(name), NULL, 0, 0, false };
      if (ossys_desktop_wimp_create_placed_icon(ossys_wimp(), name, "bar_home", text("%s:%s", FILER_APP, name), &made.icon, NULL) == 0 && ossys_desktop_icon_id(made.icon, &made.id) == 0) {
        at = places_len;
        places[places_len++] = made;
      } else free(made.name);
    }
    if (at >= 0) {
      listed[at] = true;
      free(places[at].path);
      places[at].path = path;
    } else free(path);
    free(name);
  }
  for (int i = places_len - 1; i >= 0; i--) {
    if (listed[i]) continue;
    free(places[i].path);
    places[i].path = NULL;
    if (places[i].service) continue;
    ossys_drop(places[i].icon);
    free(places[i].name);
    places[i] = places[--places_len];
  }
}

/* Set directory...: the icon's entry in the layout is written again with the directory typed (none for the default). It takes effect at once. */
static void set_place(const char *name, const char *typed) {
  struct stat st;
  struct place *p = NULL;
  for (int i = 0; i < places_len; i++) if (!strcmp(places[i].name, name)) p = &places[i];
  if (!p) return;
  if (*typed != '/' || stat(typed, &st) != 0 || !S_ISDIR(st.st_mode)) { message(text("'%s' is not a directory: give its whole path.", typed)); return; }
  char *path = keep(typed);
  for (size_t n = strlen(path); n > 1 && path[n - 1] == '/'; n--) path[n - 1] = 0;
  bool usual = !strcmp(path, HOME) && p->service;
  char *was = keep(option(BAR_LAYOUT)), *rest;
  struct buf now = { 0 };
  buf_add(&now, "");
  for (char *line = strtok_r(was, "\n", &rest); line; line = strtok_r(NULL, "\n", &rest)) {
    char *its = NULL, *dir = NULL;
    bool mine = filer_entry(line, &its, &dir) && !strcmp(its, name);
    free(its);
    free(dir);
    if (mine && usual) buf_addf(&now, "%s:%s\n", FILER_APP, name);
    else if (mine) buf_addf(&now, "%s:%s=%s\n", FILER_APP, name, path);
    else buf_addf(&now, "%s\n", bar_renamed(line));
  }
  if (now.len > 0) now.data[--now.len] = 0;
  free(p->path);
  p->path = usual ? NULL : keep(path);
  set_option(BAR_LAYOUT, now.data);
  free(now.data);
  free(was);
  free(path);
}

/* A click on one of the Filer's own icons: select opens its directory; menu gives a menu with Set directory... */
static bool place_click(const event_t *e) {
  struct place *p = NULL;
  for (int i = 0; i < places_len; i++) if (places[i].id == e->target) p = &places[i];
  if (!p) return false;
  if (e->button != 2) { view_open(place_path(p)); return true; }
  ossys_desktop_menu_entry_t *last;
  menu_begin();
  if (!strcmp(p->name, "Files") && p->service) {
    menu_add(-1, "Open home", SHOW_DIR, HOW_WINDOW, HOME);
    menu_add(-1, "Open root", SHOW_DIR, HOW_WINDOW, "/")->separator = true;
    last = menu_add(-1, "Free...", FREE_SPACE, 0, NULL);
  } else last = menu_add(-1, text("Open %s", *leaf(place_path(p)) ? leaf(place_path(p)) : "root"), SHOW_DIR, HOW_WINDOW, place_path(p));
  last->separator = true;
  menu_add(-1, "Set directory...", NOTHING, 0, NULL);
  ossys_desktop_menu_entry_t *field = menu_add(menu_last(), "", SET_PLACE, 0, p->name);
  field->field = (ossys_string_option_t){ true, text("%s", place_path(p)) };
  menu_show(p->name, NULL);
  return true;
}

/* The menu of an icon another application has for a directory (Utilities/!Apps: its !Run runs this program by
   hand for /apps, which asks over the socket when the icon's menu button woke it). Set directory...
   is the Filer's own icons' alone. */
void place_menu(const char *name, const char *dir) {
  menu_begin();
  menu_add(-1, text("Open %s", name), SHOW_DIR, HOW_WINDOW, dir);
  menu_show(name, NULL);
}

/* The layout's entries, from `listed` (which they point into) and read as what stands for each now. (An entry stored
   earlier is read so: bar_renamed. One of an application that is gone, Host since 5 Dec 2026, as nothing: BAR_GONE in
   packages/abi/src/bar.ts.) */
static int bar_entries(char *listed, char *entries[]) {
  char *rest;
  int wanted = 0;
  for (char *line = strtok_r(listed, "\r\n", &rest); line && wanted < BAR_MOST; line = strtok_r(NULL, "\r\n", &rest)) if (*line == '/' && strcmp(line, APPS "/!Host")) entries[wanted++] = (char *)bar_renamed(line);
  return wanted;
}

void keep_bar_places(void) {
  char *listed = keep(option(BAR_LAYOUT)), *entries[BAR_MOST];
  keep_places(entries, bar_entries(listed, entries));
  free(listed);
}

/* The applets among the layout's entries: each one listed whose service is declared is started, unless it runs or the
   user started it by hand, and (`stop`) each one running that is not listed is stopped. `spoken`: the entries a
   declared service speaks for. */
static void bar_applets(char *const entries[], int wanted, bool spoken[], bool stop) {
  char *starts[BAR_MOST], *stops[BAR_MOST];
  int starting = 0, stopping = 0;
  /* (What the lists hold lasts only until the next call: what is to be done is noted first.) */
  ossys_system_service_info_list_t declared = { NULL, 0 };
  ossys_kernel_process_info_list_t running = { NULL, 0 };
  if (ossys_system_services_list(services, &declared) != 0) declared.len = 0;
  if (ossys_kernel_process_list(procs, &running) != 0) running.len = 0;
  for (uint32_t i = 0; i < declared.len; i++) {
    const ossys_system_service_info_t *s = &declared.items[i];
    size_t dir = strcspn(s->program, " ");
    while (dir > 0 && s->program[dir - 1] != '/') dir--;
    bool applet = false, on_bar = false, runs = !strcmp(s->state, "running") || !strcmp(s->state, "starting"), by_hand = false;
    if (dir < 2) continue;
    for (uint32_t k = 0; k < s->provides.len; k++) if (!strncmp(s->provides.items[k], "applet:", 7)) applet = true;
    for (int w = 0; w < wanted; w++) {
      if (strncmp(entries[w], s->program, dir - 1) || (entries[w][dir - 1] && entries[w][dir - 1] != ':')) continue;
      spoken[w] = on_bar = true;
    }
    if (!applet) continue;
    for (uint32_t k = 0; k < running.len; k++) if (!strcmp(running.items[k].name, s->name)) by_hand = !runs;
    if (on_bar && !runs && !by_hand && starting < BAR_MOST) starts[starting++] = keep(s->name);
    if (stop && !on_bar && runs && stopping < BAR_MOST) stops[stopping++] = keep(s->name);
  }
  for (int i = 0; i < stopping; i++) { ossys_system_service_admin_stop(admin, stops[i], NULL); free(stops[i]); }
  for (int i = 0; i < starting; i++) { ossys_system_service_admin_start(admin, starts[i], NULL); free(starts[i]); }
}

/* At the start, as soon as the applications of /apps and /apps/Utilities are set up (the system's applets are there, and
   their services declared by then): the listed applets are started without waiting for the other directories of /apps,
   each a step of the set-up and, on a first visit, a fetch for each file read. Nothing else of keep_bar is done: no
   applet is stopped and no launcher made, which the whole set-up comes before (an application's !Boot names its
   launcher and may declare its service). keep_bar follows when the set-up is done, and finds these running. */
void start_bar_applets(void) {
  char *listed = keep(option(BAR_LAYOUT)), *entries[BAR_MOST];
  bool spoken[BAR_MOST] = { false };
  bar_applets(entries, bar_entries(listed, entries), spoken, false);
  free(listed);
}

void keep_bar(void) {
  char *listed = keep(option(BAR_LAYOUT)), *entries[BAR_MOST];
  bool spoken[BAR_MOST] = { false };
  int wanted = bar_entries(listed, entries);
  bar_applets(entries, wanted, spoken, true);
  /* Launchers: gone with their entries, made for the entries that are new. */
  for (int i = launchers_len - 1; i >= 0; i--) {
    bool still = false;
    for (int w = 0; w < wanted; w++) if (!spoken[w] && !strcmp(entries[w], launchers[i].entry)) still = true;
    if (still) continue;
    ossys_drop(launchers[i].icon);
    free(launchers[i].entry);
    launchers[i] = launchers[--launchers_len];
  }
  keep_places(entries, wanted);
  for (int w = 0; w < wanted; w++) {
    const char *name = leaf(entries[w]);
    bool have = spoken[w] || *name != '!' || strchr(name, ':');
    for (int i = 0; i < launchers_len; i++) if (!strcmp(launchers[i].entry, entries[w])) have = true;
    if (have || !run_file(entries[w])) continue;
    boot_app(entries[w]);
    char *sprite = keep(name);
    for (char *c = sprite; *c; c++) if (*c >= 'A' && *c <= 'Z') *c += 'a' - 'A';
    struct launcher made = { keep(entries[w]), 0, 0 };
    if (ossys_desktop_wimp_create_placed_icon(ossys_wimp(), bar_name(entries[w]), sprite, made.entry, &made.icon, NULL) == 0 && ossys_desktop_icon_id(made.icon, &made.id) == 0) {
      launchers = regrab(launchers, (size_t)(launchers_len + 1) * sizeof *launchers);
      launchers[launchers_len++] = made;
    } else free(made.entry);
    free(sprite);
  }
  free(listed);
}

/* A click on one of the bar's icons that is a launcher: select runs the application, menu offers to. */
bool bar_click(const event_t *e) {
  if (place_click(e)) return true;
  for (int i = 0; i < launchers_len; i++) {
    if (launchers[i].id != e->target) continue;
    if (e->button != 2) run_app(launchers[i].entry);
    else {
      menu_begin();
      menu_add(-1, "Run", RUN_APP, 0, launchers[i].entry);
      menu_show(leaf(launchers[i].entry) + 1, NULL);
    }
    return true;
  }
  return false;
}

/* The menu button on the bar itself, on no icon. */
void bar_menu(void) {
  menu_begin();
  menu_add(-1, "Settings...", BAR_SETTINGS, 0, NULL);
  menu_show("Icon bar", NULL);
}

/* How much of an entry names its icon: all of it, or what is before "=" in one icon of several (as barKey in packages/abi/src/bar.ts). */
static size_t bar_key_len(const char *entry) {
  const char *eq = strchr(entry, '=');
  if (!eq) return strlen(entry);
  const char *colon = NULL;
  for (const char *c = entry; c < eq; c++) if (*c == '/') colon = NULL; else if (*c == ':') colon = c;
  return colon ? (size_t)(eq - entry) : strlen(entry);
}

static bool bar_has(char *const list[], int n, const char *entry) {
  size_t k = bar_key_len(entry);
  for (int i = 0; i < n; i++) if (bar_key_len(list[i]) == k && !strncmp(list[i], entry, k)) return true;
  return false;
}

/* Applications dropped on the icon bar while no program edits it (Configure's Icon bar window
   checks drops itself while it is open). The page made the layout the drop asks for and the Wimp
   sent it here as a bar-edit to the pinboard: `text` the layout, `index` the line of the first
   entry dropped, `x` how many. Each is checked as Configure checks one (iconbar.py's
   entries_for): the task manager is refused, its icon being the far right's; the Filer is a new
   icon of its own opening /home; an application with several icons brings them all; anything
   but an application is left out. The layout is then stored (from then on the user's, in every
   style), and each application is run as a click on its icon would run it, with
   OSSYS_STARTED_AS=applet: one whose service draws on the bar (an applet) is started by
   keep_bar, as the Services module starts applets, so it starts once; the others run their
   !Run, and the launcher keep_bar makes for them stays on the bar. One already listed only moves
   to where it was dropped, and runs. */
void bar_drop(const event_t *e) {
  if (e->index < 0 || e->x <= 0) return;
  char *asked = keep(e->text), *was = keep(option(BAR_LAYOUT)), *rest;
  char *lines[2 * BAR_MOST + 1], *now[BAR_MOST], *out[2 * BAR_MOST + 1], *runs[BAR_MOST], *refused = NULL;
  bool applets[BAR_MOST] = { false };
  int n = 0, have = 0, outs = 0, running = 0;
  for (char *line = strtok_r(asked, "\n", &rest); line && n < (int)COUNT(lines); line = strtok_r(NULL, "\n", &rest)) lines[n++] = line;
  for (char *line = strtok_r(was, "\r\n", &rest); line && have < BAR_MOST; line = strtok_r(NULL, "\r\n", &rest)) if (*line == '/') now[have++] = (char *)bar_renamed(line);
  ossys_system_service_info_list_t declared = { NULL, 0 };
  if (ossys_system_services_list(services, &declared) != 0) declared.len = 0;
  /* What the dropped lines stand for, first: they go where they were dropped, and anything else of the same name leaves. */
  char *added[BAR_MOST];
  int adds = 0;
  for (int i = e->index; i < n && i < e->index + e->x; i++) {
    char *path = keep(lines[i]);
    for (size_t len = strlen(path); len > 1 && path[len - 1] == '/'; len--) path[len - 1] = 0;
    const char *name = leaf(path);
    bool found = false, applet = false, resident = false;
    if (*name != '!' || strchr(name, ':')) { free(path); continue; }
    if (!strcmp(path, FILER_APP)) {
      /* Another icon of the Filer's own, opening /home until its menu sets another directory. */
      for (int h = 1; h <= BAR_MOST + 1 && !found && adds < BAR_MOST; h++) {
        char *home = h == 1 ? keepf("%s:Home=%s", FILER_APP, HOME) : keepf("%s:Home %d=%s", FILER_APP, h, HOME);
        if (bar_has(now, have, home) || bar_has(added, adds, home)) { free(home); continue; }
        added[adds++] = home;
        found = true;
      }
      free(path);
      continue;
    }
    for (uint32_t s = 0; s < declared.len && !found; s++) {
      const ossys_system_service_info_t *info = &declared.items[s];
      size_t dir = strcspn(info->program, " ");
      while (dir > 0 && info->program[dir - 1] != '/') dir--;
      if (dir < 2 || strlen(path) != dir - 1 || strncmp(info->program, path, dir - 1)) continue;
      int icons = 0;
      for (uint32_t k = 0; k < info->provides.len; k++) {
        const char *p = info->provides.items[k];
        if (!strncmp(p, "icon:far-right:", 15)) resident = true;
        if (!strncmp(p, "icon:left:", 10) || !strncmp(p, "icon:right:", 11)) icons++;
        if (!strncmp(p, "applet:", 7)) applet = true;
      }
      if (resident) {
        if (!refused) refused = keepf("%s is already resident: it is the icon at the far right of the icon bar.", info->name);
        break;
      }
      /* An application with several icons, or one named other than the application, is an entry for each (barEntries). */
      for (uint32_t k = 0; k < info->provides.len && !applet && adds < BAR_MOST; k++) {
        const char *p = info->provides.items[k];
        if (strncmp(p, "icon:left:", 10) && strncmp(p, "icon:right:", 11)) continue;
        const char *label = p;
        for (int colons = 0; colons < 3 && label; colons++) label = strchr(label, ':') ? strchr(label, ':') + 1 : NULL;
        if (!label) label = "";
        added[adds++] = icons > 1 || strcmp(label, name + 1) ? keepf("%s:%s", path, label) : keep(path);
        found = true;
      }
      if (applet && adds < BAR_MOST) { added[adds++] = keep(path); found = true; }
    }
    if (!found && !resident && run_file(path) && adds < BAR_MOST) { added[adds++] = keep(path); found = true; }
    if (found && running < BAR_MOST) { applets[running] = applet; runs[running++] = keep(path); }
    free(path);
  }
  /* The layout: as asked, the dropped lines replaced by what they stand for. */
  for (int i = 0; i < n && outs < (int)COUNT(out); i++) {
    if (i == e->index) for (int a = 0; a < adds && outs < (int)COUNT(out); a++) if (!bar_has(out, outs, added[a])) out[outs++] = added[a];
    if (i >= e->index && i < e->index + e->x) continue;
    if (*lines[i] == '/') lines[i] = (char *)bar_renamed(lines[i]);
    if (!strcmp(lines[i], "|") || (*lines[i] == '/' && !bar_has(added, adds, lines[i]) && !bar_has(out, outs, lines[i]))) out[outs++] = lines[i];
  }
  struct buf layout = { 0 };
  buf_add(&layout, "");
  for (int i = 0; i < outs; i++) buf_addf(&layout, "%s%s", i ? "\n" : "", out[i]);
  if (refused) message(refused);
  /* (keep_bar comes when the option is set; when it is as it was, it is called here, for an applet that was not running.) */
  if (adds > 0 && strcmp(layout.data, option(BAR_LAYOUT))) set_option(BAR_LAYOUT, layout.data);
  else keep_bar();
  for (int i = 0; i < running; i++) {
    if (!applets[i]) {
      boot_app(runs[i]);
      const char *file = run_file(runs[i]);
      uint32_t pid = file ? launch_program(&file, 1, leaf(runs[i]), HOME, true) : 0;
      if (pid) ossys_desktop_wimp_starting(ossys_wimp(), pid);
    }
    free(runs[i]);
  }
  for (int i = 0; i < adds; i++) free(added[i]);
  free(refused);
  free(layout.data);
  free(asked);
  free(was);
}

/* Settings...: Configure's Icon bar section (Configure is started if it is not running). */
static void bar_settings(void) {
  static const char *argv[] = { "/apps/!Configure/!Run", "/apps/!Configure/Sections/Iconbar.json" };
  bool taken = false;
  if (ossys_desktop_wimp_offer_file(ossys_wimp(), argv[1], "configure", &taken) == 0 && taken) return;
  start(argv, 2, HOME);
}

/* Mount...: Configure's Storage section, and its Add a folder window for a folder to go in `dir` (Configure is started if
   it is not running). */
void mount_in(const char *dir) {
  const char *argv[] = { "/apps/!Configure/!Run", text("Storage#mount %s", dir) };
  bool taken = false;
  if (ossys_desktop_wimp_offer_file(ossys_wimp(), argv[1], "configure", &taken) == 0 && taken) return;
  start(argv, 2, HOME);
}

/* Opens a file by its type, as text if `as_text`. */
void open_file(const char *path, bool as_text) {
  struct stat st;
  bool have = !as_text && *path && stat(path, &st) == 0;
  /* A link to nothing (or to nothing that can be reached) cannot be opened: say so, and where it points. */
  if (!as_text && *path && !have && (errno == ENOENT || errno == ELOOP)) {
    bool loop = errno == ELOOP;
    char target[PATH_MAX];
    ssize_t n = readlink(path, target, sizeof target - 1);
    if (n >= 0) {
      target[n] = 0;
      message(text("'%s' is a link to '%s', which %s.", leaf(path), target, loop ? "goes round in a loop of links" : "is not there"));
      return;
    }
  }
  /* An application's !Boot is acted on, as it is when the application is first shown: its plain
     `filer` lines by the Filer itself, anything else by the shell where that is trusted (desk.c). */
  if (!as_text && !strcmp(leaf(path), "!Boot")) {
    const char *app = parent(path);
    struct entry in = { .name = (char *)leaf(app), .directory = true };
    if (is_app(&in)) { boot_again(app); return; }
  }
  /* (A file run by its type waits for the start's set-up: the !Boot that says what runs it may not have been acted on yet.) */
  if (!as_text) setup_finish();
  const char *type = as_text ? "txt" : type_of(leaf(path), have ? st.st_mode : 0);
  if (!strcmp(type, "py") || node_type(type)) { run_python(path); return; }
  /* A binary runs, with a console that appears if it has anything to say. */
  if (!strcmp(type, "binary")) { run_program(&path, 1, leaf(path), parent(path)); return; }
  /* A running program that has claimed the type takes it. Otherwise the type's run action, from the Filer's own table (desk.c), is started. */
  bool taken = false;
  if (ossys_desktop_wimp_offer_file(ossys_wimp(), path, type, &taken) == 0 && taken) return;
  int n = 0;
  char **action = type_action(type, &n);
  if (action) {
    const char **argv = ossys_alloc((size_t)(n + 1) * sizeof *argv);
    for (int i = 0; i < n; i++) argv[i] = text("%s", action[i]);
    if (*path) argv[n++] = path;
    start(argv, (uint32_t)n, *path ? parent(path) : HOME);
  } else if (*path && strcmp(type, "txt") && personality_runs(path)) {
    /* A file a personality recognises (by its manifest's rules): started by its
       path, as from a shell, and the kernel's table says what runs it, or that it is turned off. What runs it is lent
       the file's folder (lent_for, ADR 0136). */
    lend_next = lent_for(path);
    run_program(&path, 1, leaf(path), parent(path));
  } else if (!strcmp(type, "txt")) message("No application is set up to open text files.");
}

/* Pools a directory's sprites: each replaces the sprite of its name, the rest stay,
   and the sprite of a name applied last is the one shown, whoever asked (an application's !Boot,
   a shell, a double-click on a !Sprites). NULL, or why not. */
const char *sprites_command(const char *dir) {
  struct stat st;
  const char *why = "failed";
  if (dir[strcspn(dir, " \t\r\n")]) return text("'%s' has a space in its name", dir);
  if (stat(dir, &st) != 0 || !S_ISDIR(st.st_mode)) return text("'%s' is not a directory", dir);
  return command(text("iconsprites %s", dir), &why) ? NULL : text("could not load the sprites in '%s' (%s)", dir, why);
}

/* Opens whatever a path is: a directory by asking the view to show it, an application by
   running it, a file by its type. `from` is the viewer it was opened from, if any. A !Sprites
   directory is an icon set: a double-click applies it (with Shift it opens, as any directory). */
void open_path(const char *path, bool directory, bool shift, uint32_t from) {
  const char *why;
  if (!directory) open_file(path, shift);
  else if (!shift && !strcmp(leaf(path), "!Sprites")) { if ((why = sprites_command(path))) message(why); }
  else if (*leaf(path) == '!' && !shift) run_app(path);
  else view_show_directory(path, from, HOW_OPEN);
}

/* Opens a Terminal window with its shell in `dir`: the Terminal is asked with the type
   "terminal-here", as Configure is asked for its file. Nobody having claimed the type, the
   Terminal is not running: it is a service that waits for its icon to be used,
   and is started now, with the directory as its argument. */
void terminal_here(const char *dir) {
  bool taken = false;
  if (ossys_desktop_wimp_offer_file(ossys_wimp(), dir, "terminal-here", &taken) == 0 && taken) return;
  if (ossys_system_service_admin_start_with(admin, "Terminal", (ossys_string_list_t){ &dir, 1 }, NULL) == 0) return;
  /* (Not started: because it is on its way up for its icon, and will claim the type in a moment, or because there is none.) */
  usleep(300 * 1000);
  if (ossys_desktop_wimp_offer_file(ossys_wimp(), dir, "terminal-here", &taken) == 0 && taken) return;
  message("There is no Terminal to open: the Terminal service is not declared, or could not be started.");
}

/* ---- Filer Action ------------------------------------------------------------------------------------- */

/* A file operation under way, and the Filer Action window that shows how it is going. The work
   itself is done there and then, by whoever asked for it: at each file it looks for events
   (pump), so the desktop is never kept waiting, and Abort is heard. */
struct action {
  struct action *next;
  const char *verb;
  char now[NAME_MAX + 1], summary[200];
  int done;
  bool aborted, finished, verbose, closed;
  ossys_handle win;
  uint32_t id;
  double began, drawn, pumped;
};
static struct action *actions;

static void action_controls(struct action *a) {
  ossys_desktop_control_t c[3];
  uint32_t n = 0;
  if (a->finished) {
    c[n++] = (ossys_desktop_control_t){ OSSYS_DESKTOP_CONTROL_KIND_LABEL, "what", a->summary, "", { NULL, 0 } };
    c[n++] = (ossys_desktop_control_t){ OSSYS_DESKTOP_CONTROL_KIND_BUTTON, "OK", "OK", "", { NULL, 0 } };
  } else {
    c[n++] = (ossys_desktop_control_t){ OSSYS_DESKTOP_CONTROL_KIND_LABEL, "what", text("%s '%s'", a->verb, a->now), "", { NULL, 0 } };
    c[n++] = (ossys_desktop_control_t){ OSSYS_DESKTOP_CONTROL_KIND_LABEL, "done", text("%d done", a->done), "", { NULL, 0 } };
    c[n++] = (ossys_desktop_control_t){ OSSYS_DESKTOP_CONTROL_KIND_BUTTON, "Abort", "Abort", "", { NULL, 0 } };
  }
  if (a->win) ossys_desktop_window_set_controls(a->win, (ossys_desktop_control_list_t){ c, n });
  else if (!a->closed && ossys_desktop_wimp_create_form(ossys_wimp(), a->verb, (ossys_desktop_control_list_t){ c, n }, &a->win, NULL) == 0) ossys_desktop_window_id(a->win, &a->id);
}

static struct action *action_begin(const char *verb) {
  struct action *a = grab(sizeof *a);
  *a = (struct action){ .verb = verb, .verbose = option_on("filer.verbose"), .began = now_ms() };
  a->pumped = a->began;
  a->next = actions;
  actions = a;
  if (a->verbose) action_controls(a);
  return a;
}

static void action_free(struct action *gone) {
  for (struct action **at = &actions; *at; at = &(*at)->next) if (*at == gone) { *at = gone->next; break; }
  if (gone->win) { ossys_desktop_window_close(gone->win); ossys_drop(gone->win); }
  free(gone);
}

/* The operation is in the middle of something: the desktop is listened to, and the window appears if it has taken a while. */
static bool tick(struct action *a) {
  if (!a) return false;
  double now = now_ms();
  if (!a->win && !a->verbose && now - a->began > ACTION_SHOWS_MS) action_controls(a);
  /* The window is brought up to date a few times a second, not once a file. */
  else if (a->win && now - a->drawn > 150) { a->drawn = now; action_controls(a); }
  if (now - a->pumped > 20) { pump(); a->pumped = now_ms(); }
  return a->aborted;
}

/* Notes that an operation has reached a file. True if the user has stopped it. */
static bool reached(struct action *a, const char *name) {
  if (!a) return false;
  snprintf(a->now, sizeof a->now, "%s", name);
  a->done += 1;
  return tick(a);
}

/* The operation is over: `summary` says what was done. With Verbose the window stays, to be read; otherwise it has done its job. */
static void action_end(struct action *a, const char *summary) {
  snprintf(a->summary, sizeof a->summary, "%s%s", summary, a->aborted ? " (stopped)" : "");
  a->finished = true;
  if (a->win && a->verbose) action_controls(a);
  else action_free(a);
}

/* ---- Copy, delete, count -------------------------------------------------------------------------------- */

static int remove_tree(const char *path, bool directory, struct action *a);

/* Makes way for a copy at `to` (inside a directory being merged into one already there): what is there of
   another kind, or a link, is deleted, so a file is never written through a link; a regular file is left to be
   written over, a directory to be merged into. 0, or the errno of what went wrong. */
static int clear_for(const char *to, bool directory) {
  struct stat st;
  if (lstat(to, &st) != 0) return 0;
  if (directory ? S_ISDIR(st.st_mode) : S_ISREG(st.st_mode)) return 0;
  return remove_tree(to, S_ISDIR(st.st_mode), NULL);
}

/* Copies a file, or a directory and everything in it. 0, or the errno of what went wrong (EINTR: the user stopped it). */
static int copy_tree(const char *from, const char *to, struct action *a) {
  struct stat st;
  if (reached(a, leaf(from))) return EINTR;
  /* (Not following a link: one is copied as a link, as ROX-Filer and cp -a copy them, so a
     copy never goes round a link back into what it is copying.) */
  if (lstat(from, &st) != 0) return errno;
  if (S_ISLNK(st.st_mode)) {
    char target[PATH_MAX];
    ssize_t n = readlink(from, target, sizeof target - 1);
    if (n < 0) return errno;
    target[n] = 0;
    int in_way = clear_for(to, false);
    if (in_way) return in_way;
    return symlink(target, to) == 0 ? 0 : errno;
  }
  if (S_ISDIR(st.st_mode)) {
    size_t n = strlen(from);
    struct entries inside;
    int failed = 0;
    /* Not into itself. */
    if (!strcmp(to, from) || (!strncmp(to, from, n) && to[n] == '/')) return EINVAL;
    int in_way = clear_for(to, true);
    if (in_way) return in_way;
    if (mkdir(to, 0755) != 0 && errno != EEXIST) return errno;
    if (!list_shown(from, &inside)) return 0;
    for (int i = 0; i < inside.len && !failed; i++) {
      char *source = keepf("%s/%s", from, inside.items[i].name), *target = keepf("%s/%s", to, inside.items[i].name);
      failed = copy_tree(source, target, a);
      free(source);
      free(target);
    }
    entries_free(&inside);
    return failed;
  }
  int in_way = clear_for(to, false);
  if (in_way) return in_way;
  int source = open(from, O_RDONLY);
  if (source < 0) return errno;
  /* (What came from the user's computer is read-only there; the copy is the user's to change.) */
  int target = open(to, O_WRONLY | O_CREAT | O_TRUNC, (st.st_mode & 0777) | (strncmp(from, HOST "/", strlen(HOST) + 1) ? 0 : 0600));
  if (target < 0) { int why = errno; close(source); return why; }
  /* A copy the filing system makes itself where it can (Dropbox copies a file there, nothing sent from here): asked
     only of a file over 1 MiB, never again of a device whose filing system said it never does (EOPNOTSUPP). */
  static dev_t never[16];
  static int nevers;
  bool asked = st.st_size > (1 << 20);
  for (int i = 0; asked && i < nevers; i++) asked = never[i] != st.st_dev;
  if (asked) {
    if (ioctl(target, FICLONE, source) == 0) { close(source); close(target); return 0; }
    if (errno == EOPNOTSUPP && nevers < 16) never[nevers++] = st.st_dev;
  }
  char *piece = grab(1 << 16);
  int failed = 0;
  /* (One that holds less than its size has holes, which the copy keeps: each is passed over, and the size set after.) */
  bool holes = (off_t)st.st_blocks * 512 < st.st_size;
  off_t data_to = 0;
  for (;;) {
    if (holes) {
      off_t at = lseek(source, 0, SEEK_CUR);
      if (at >= data_to) {
        off_t data = lseek(source, at, SEEK_DATA);
        if (data < 0 && errno == ENXIO) { if (ftruncate(target, st.st_size) != 0) failed = errno; break; }
        if (data < 0 || (data_to = lseek(source, data, SEEK_HOLE)) < 0 || lseek(source, data, SEEK_SET) < 0 || lseek(target, data, SEEK_SET) < 0) { failed = errno; break; }
      }
    }
    ssize_t n = read(source, piece, 1 << 16);
    if (n < 0) { failed = errno; break; }
    if (n == 0) break;
    ssize_t wrote = 0;
    while (wrote < n && !failed) {
      ssize_t w = write(target, piece + wrote, (size_t)(n - wrote));
      if (w < 0) failed = errno; else wrote += w;
    }
    if (failed) break;
    if (tick(a)) { failed = EINTR; break; }
  }
  free(piece);
  close(source);
  close(target);
  return failed;
}

/* Deletes a file, or a directory and everything in it. A link is deleted, never what it points
   to: whatever `directory` says, a directory is gone into only if it is one itself (asked
   without following a link), so a delete cannot leave the tree it was given. */
static int remove_tree(const char *path, bool directory, struct action *a) {
  struct stat st;
  struct entries inside;
  int failed = 0;
  if (reached(a, leaf(path))) return EINTR;
  if (directory) {
    if (lstat(path, &st) != 0) return errno;
    directory = S_ISDIR(st.st_mode);
  }
  if (!directory) return unlink(path) == 0 ? 0 : errno;
  if (list_shown(path, &inside)) {
    for (int i = 0; i < inside.len && !failed; i++) {
      char *child = keepf("%s/%s", path, inside.items[i].name);
      failed = remove_tree(child, inside.items[i].directory && !inside.items[i].link, a);
      free(child);
    }
    entries_free(&inside);
  }
  if (failed) return failed;
  return rmdir(path) == 0 ? 0 : errno;
}

/* A name for a copy beside the original, nothing having it: "a (copy).txt", then "a (copy 2).txt" and on (the
   ending kept, as a file's type is its ending; a directory's name is taken whole). NULL after a thousand. Kept. */
static char *copy_name(const char *dir, const char *name, bool directory) {
  const char *dot = directory ? NULL : strrchr(name, '.');
  if (dot && (dot == name || !dot[1] || strspn(dot + 1, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789") != strlen(dot + 1))) dot = NULL;
  int base = dot ? (int)(dot - name) : (int)strlen(name);
  for (int i = 1; i <= 1000; i++) {
    char *to = i == 1 ? keepf("%s/%.*s (copy)%s", strcmp(dir, "/") ? dir : "", base, name, dot ? dot : "")
                      : keepf("%s/%.*s (copy %d)%s", strcmp(dir, "/") ? dir : "", base, name, i, dot ? dot : "");
    struct stat st;
    if (lstat(to, &st) != 0 && errno == ENOENT) return to;
    free(to);
  }
  return NULL;
}

/* What the user said to a name already taken where an operation puts something. */
enum clash { CLASH_CANCEL, CLASH_SKIP, CLASH_REPLACE, CLASH_REPLACE_ALL };

/* Asks whether to replace `name`, already in `dir`, and waits for the answer, the desktop handled meanwhile
   (as a long operation pumps). `several`: more items in the operation, so Skip and Replace all are offered.
   Abort in the operation's window, or the box closed, is Cancel. */
static enum clash ask_clash(struct action *a, const char *name, const char *dir, bool directories, bool several) {
  static const char *const one[] = { "Cancel", "Replace" };
  static const char *const many[] = { "Cancel", "Skip", "Replace all", "Replace" };
  char *words = directories ? keepf("The directory '%s' already exists in %s. Replace it? What both hold is replaced, the rest of what is there kept.", name, dir)
                            : keepf("'%s' already exists in %s. Replace it?", name, dir);
  int answer = -1;
  struct box *b = grab(sizeof *b);
  *b = (struct box){ .dir = keep(""), .answer = &answer };
  int made = ossys_desktop_wimp_create_box(ossys_wimp(), "Message from Filer", words, (ossys_string_option_t){ false, "" },
                                           (ossys_string_list_t){ (const char **)(several ? many : one), several ? 4 : 2 }, &b->win, NULL);
  free(words);
  if (made != 0) { free(b->dir); free(b); return CLASH_CANCEL; }
  ossys_desktop_window_id(b->win, &b->id);
  b->next = boxes;
  boxes = b;
  while (answer == -1) {
    if (a && a->aborted) {
      struct box *up = box_taken(b->id);
      if (up) { ossys_desktop_window_close(up->win); box_free(up); }
      return CLASH_CANCEL;
    }
    pump_wait(250);
    if (a) a->pumped = now_ms();
  }
  /* (The time spent asking is not the operation's: its window appears only if what follows takes a while.) */
  if (a && !a->win) a->began = now_ms();
  if (!several) return answer == 1 ? CLASH_REPLACE : CLASH_CANCEL;
  return answer == 1 ? CLASH_SKIP : answer == 2 ? CLASH_REPLACE_ALL : answer == 3 ? CLASH_REPLACE : CLASH_CANCEL;
}

static void transfer_as(const char *from, const char *into, bool move, bool beside);
void transfer(const char *from, const char *into, bool move) { transfer_as(from, into, move, false); }
void transfer_pasted(const char *from, const char *into, bool move) { transfer_as(from, into, move, true); }

static void transfer_as(const char *from, const char *into, bool move, bool beside) {
  char *sources = keep(from), *dir = keep(into), *next;
  struct action *a = action_begin(move ? "Moving" : "Copying");
  int done = 0, skipped = 0, items = 0;
  /* A name already taken is asked about (Options ▸ Force: replaced without asking); a download is always a new one. */
  bool replace_all = option_on("filer.force") || !strcmp(dir, DOWNLOADS);
  for (const char *line = sources; line; line = strchr(line, '\n') ? strchr(line, '\n') + 1 : NULL) if (*line && *line != '\n') items += 1;
  for (char *source = sources; source; source = next) {
    next = strchr(source, '\n');
    if (next) *next++ = 0;
    char *slash = strrchr(source, '/');
    if (!*source || !slash) continue;
    /* (Already there: left be, or for a paste of a copy, copied beside itself under a name of its own.) */
    size_t n = slash == source ? 1 : (size_t)(slash - source);
    bool here = strlen(dir) == n && !strncmp(dir, source, n);
    if (here && (move || !beside)) continue;
    struct stat was;
    char *target = !here ? keepf("%s/%s", strcmp(dir, "/") ? dir : "", slash + 1) : copy_name(dir, slash + 1, lstat(source, &was) == 0 && S_ISDIR(was.st_mode));
    int failed = target ? 0 : EEXIST;
    if (!target) { complain(text("Could not copy '%s'", slash + 1), failed); break; }
    /* The name already taken there: asked whether to replace it. A directory onto a directory is merged (what
       both hold is replaced, the rest kept, as RISC OS's Filer copies into one); anything else that is there and
       not a file to be written over by a file is deleted first. */
    bool merge = false;
    struct stat old, src;
    if (!here && lstat(target, &old) == 0) {
      if (lstat(source, &src) != 0) {
        complain(text("Could not %s '%s'", move ? "move" : "copy", slash + 1), errno);
        free(target);
        break;
      }
      size_t tn = strlen(target);
      /* (The same thing reached by another path is already there; what holds the source cannot be replaced by it.) */
      if (old.st_dev == src.st_dev && old.st_ino == src.st_ino) { free(target); continue; }
      if (!strncmp(source, target, tn) && source[tn] == '/') {
        message(text("'%s' is inside the '%s' it would replace.", slash + 1, leaf(target)));
        free(target);
        skipped += 1;
        continue;
      }
      bool directories = S_ISDIR(old.st_mode) && S_ISDIR(src.st_mode);
      if (!replace_all) {
        /* (The name kept: the question pumps, which lets go of what text() made.) */
        char *name = keep(slash + 1);
        enum clash said = ask_clash(a, name, dir, directories, items > 1);
        free(name);
        if (said == CLASH_CANCEL) { a->aborted = true; free(target); break; }
        if (said == CLASH_SKIP) { skipped += 1; free(target); continue; }
        if (said == CLASH_REPLACE_ALL) replace_all = true;
      }
      if (directories) merge = true;
      else if (!(S_ISREG(old.st_mode) && S_ISREG(src.st_mode))) {
        int why = remove_tree(target, S_ISDIR(old.st_mode), NULL);
        if (why) { complain(text("Could not replace '%s'", slash + 1), why); free(target); break; }
      }
    }
    /* A rename is a move within one filing system; across two it is a copy, then a delete (and a merge always is). */
    if (!move || merge || rename(source, target) != 0) {
      failed = move && !merge && errno != EXDEV ? errno : copy_tree(source, target, a);
      if (!failed && move) {
        struct stat st;
        failed = lstat(source, &st) != 0 ? errno : remove_tree(source, S_ISDIR(st.st_mode), NULL);
      }
    }
    free(target);
    /* EINTR is the user's own Abort: nothing to complain of. */
    if (failed) {
      if (failed != EINTR) complain(text("Could not %s '%s'", move ? "move" : "copy", slash + 1), failed);
      break;
    }
    done += 1;
  }
  view_changed(dir);
  if (move) {
    /* (Where they came from: each directory once.) */
    char *all = keep(from), *shown = keep("");
    for (char *source = all; source; source = next) {
      next = strchr(source, '\n');
      if (next) *next++ = 0;
      char *slash = strrchr(source, '/');
      if (!slash) continue;
      if (slash == source) slash[1] = 0; else *slash = 0;
      char *mark = keepf("\n%s\n", source);
      if (!strstr(shown, mark)) {
        char *more = keepf("%s%s", shown, mark);
        free(shown);
        shown = more;
        view_changed(source);
      }
      free(mark);
    }
    free(all);
    free(shown);
  }
  char summary[96];
  if (skipped) snprintf(summary, sizeof summary, "%d item%s %s, %d skipped", done, done == 1 ? "" : "s", move ? "moved" : "copied", skipped);
  else snprintf(summary, sizeof summary, "%d item%s %s", done, done == 1 ? "" : "s", move ? "moved" : "copied");
  action_end(a, summary);
  free(sources);
  free(dir);
}

/* Sends the chosen items of a directory to the user's computer as downloads: each file is
   copied into /host/downloads, where closing it makes the download; each directory goes as a zip of it,
   made by zip writing to /host/downloads/<name>.zip as to a pipe (a console appears if it complains). */
static void download(const char *dir, const struct entries *chosen) {
  char *files = keep("");
  for (int i = 0; i < chosen->len; i++) {
    const struct entry *e = &chosen->items[i];
    const char *path = join(dir, e->name);
    if (e->directory) {
      const char *argv[] = { "/bin/sh", "-c", "cd \"$1\" && exec /usr/bin/zip -q -r -y - \"$2\" > \"$3\"", "zip", dir, e->name, text("%s/%s.zip", DOWNLOADS, e->name) };
      run_with(argv, COUNT(argv), text("Download %s", e->name), dir, NULL, 0);
      continue;
    }
    char *more = keepf("%s%s%s", files, *files ? "\n" : "", path);
    free(files);
    files = more;
  }
  if (*files) transfer(files, DOWNLOADS, false);
  free(files);
}

/* Upload (the viewer's menu): the browser's chooser for files or a folder of the
   user's computer; what is chosen comes back as host-chosen, paths under /host/dropped, and is copied into `into` with
   the Filer Action window as any copy. One upload waits at a time: a second choice replaces where the first goes. */
static char *upload_into;

void upload(const char *into, bool folder) {
  free(upload_into);
  upload_into = keep(into);
  ossys_desktop_wimp_choose_from_host(ossys_wimp(), folder ? "folder" : "files", NULL);
}

/* How many files are under some entries, and their size in all. */
static void count(const char *dir, const struct entries *entries, struct action *a, uint64_t *files, uint64_t *bytes) {
  for (int i = 0; i < entries->len; i++) {
    const struct entry *e = &entries->items[i];
    if (reached(a, e->name)) break;
    char *path = keepf("%s/%s", strcmp(dir, "/") ? dir : "", e->name);
    /* (A link counts as itself: a count does not follow one, so it cannot go round in a loop.) */
    if (e->directory && !e->link) {
      struct entries inside;
      if (list_shown(path, &inside)) { count(path, &inside, a, files, bytes); entries_free(&inside); }
    } else {
      struct stat st;
      *files += 1;
      if ((e->link ? lstat(path, &st) : stat(path, &st)) == 0) *bytes += (uint64_t)st.st_size;
    }
    free(path);
  }
}

/* Deletes the chosen items of a directory, as a Filer Action. */
static void remove_now(const char *dir, const struct entries *chosen) {
  struct action *a = action_begin("Deleting");
  int done = 0;
  for (int i = 0; i < chosen->len; i++) {
    const struct entry *e = &chosen->items[i];
    char *path = keepf("%s/%s", strcmp(dir, "/") ? dir : "", e->name);
    int failed = remove_tree(path, e->directory, a);
    if (failed) {
      if (failed != EINTR) complain(text("Could not delete '%s'", e->name), failed);
      free(path);
      break;
    }
    done += 1;
    if (e->directory) view_changed(path);
    free(path);
  }
  view_changed(dir);
  char summary[64];
  snprintf(summary, sizeof summary, "%d item%s deleted", done, done == 1 ? "" : "s");
  action_end(a, summary);
}

/* Asks whether to delete them, and does on a yes. */
void delete_asked(const char *dir, struct entries *chosen) {
  static const char *const buttons[] = { "Cancel", "Delete" };
  const char *what = chosen->len == 1 ? text("'%s'", chosen->items[0].name) : text("%d items", chosen->len);
  if (chosen->len > 0) box("Message from Filer", text("Delete %s?", what), buttons, 2, true, dir, chosen);
}

/* ---- Menus ---------------------------------------------------------------------------------------------- */

#define MENU_MOST 128
/* The menu being built, and the one that is up: what each entry does and what it was shown for. */
static ossys_desktop_menu_entry_t building[MENU_MOST];
static struct choice does[MENU_MOST], up[MENU_MOST];
static int building_len, up_len;
static struct menu_for up_for;

static void menu_for_free(struct menu_for *subject) {
  free(subject->dir);
  if (subject->has_entry) free(subject->entry.name);
  entries_free(&subject->chosen);
  *subject = (struct menu_for){ 0 };
}

void menu_begin(void) {
  for (int i = 0; i < building_len; i++) free(does[i].s);
  building_len = 0;
}

ossys_desktop_menu_entry_t *menu_add(int parent_, const char *label, enum what what, int a, const char *s) {
  static ossys_desktop_menu_entry_t spare;
  if (building_len == MENU_MOST) return &spare;
  building[building_len] = ossys_menu_entry(label);
  building[building_len].parent = parent_;
  does[building_len] = (struct choice){ what, a, 0, s ? keep(s) : NULL };
  return &building[building_len++];
}
int menu_last(void) { return building_len - 1; }

void menu_field(int parent_, const char *label, const char *initial, const char *info, enum what what) {
  menu_add(parent_, label, NOTHING, 0, NULL);
  ossys_desktop_menu_entry_t *field = menu_add(menu_last(), "", what, 0, NULL);
  field->field = (ossys_string_option_t){ true, initial };
  if (!info) return;
  const char **lines = ossys_alloc(sizeof *lines);
  lines[0] = info;
  field->info = (ossys_string_list_t){ lines, 1 };
}

void menu_show(const char *title, struct menu_for *subject) {
  for (int i = 0; i < up_len; i++) free(up[i].s);
  menu_for_free(&up_for);
  memcpy(up, does, sizeof(struct choice) * (size_t)building_len);
  up_len = building_len;
  building_len = 0;
  if (subject) { up_for = *subject; *subject = (struct menu_for){ 0 }; }
  ossys_desktop_wimp_show_menu(ossys_wimp(), title, (ossys_desktop_menu_entry_list_t){ building, (uint32_t)up_len }, NULL);
}

/* A mode as `ls -l` writes it, and in octal: "rwxr-xr-x (755)". */
static const char *permissions(uint32_t mode) {
  char letters[10];
  for (int i = 0; i < 9; i++) letters[i] = mode & (0400u >> i) ? "rwx"[i % 3] : '-';
  letters[9] = 0;
  return text("%s (%03o)", letters, mode & 0777);
}

/* What one of the access entries makes of a file's mode. `a` is the choice's: for a single bit, its mask, with 010000 if it was set. */
static uint32_t access_of(enum what what, int a, uint32_t mode) {
  bool was = (a & 010000) != 0;
  uint32_t mask = (uint32_t)a & 0777;
  /* RISC OS's Access: protected (nobody may change it) and public (others may read it). */
  if (what == ACCESS_PROTECTED) return was ? mode | 0200 : mode & ~0222u;
  if (what == ACCESS_PUBLIC) return was ? mode & ~0066u : mode | 0044;
  return was ? mode & ~mask : mode | mask;
}

/* Every one chosen an archive: a file whose type's run action is /bin/archivefs (whichever application set it). */
static const char ARCHIVES[] = "/bin/archivefs";
static bool is_archive(const struct entry *e) {
  int n = 0;
  char **action = e->directory ? NULL : type_action(type_of(e->name, 0), &n);
  return action && n > 0 && !strcmp(action[0], ARCHIVES);
}
static bool all_archives(const struct entries *chosen) {
  for (int i = 0; i < chosen->len; i++) if (!is_archive(&chosen->items[i])) return false;
  return chosen->len > 0;
}

/* An archive extracted by its program, which shows the result (and any error, in a console): beside itself, or
   (`to`) as that new path, the next name free there if it is taken. */
static void extract(const char *dir, const char *name, const char *to) {
  const char *argv[] = { ARCHIVES, "-x", "-o", join(dir, name), NULL, NULL };
  if (to) { argv[2] = "-N"; argv[3] = "-o"; argv[4] = join(dir, name); argv[5] = to; }
  start(argv, to ? 6 : 4, dir);
}

/* What an archive extracts to, as archivefs names it: its name without its extension (both of ".tar.gz" and the
   like); a single compressed file (".gz", ".bz2", ".xz" and the like, not a tar's) is one file, not a directory. */
static const char *extracts_to(const char *name, bool *single) {
  char *base = text("%s", name), *dot = strrchr(base, '.');
  *single = false;
  if (!dot || dot == base) return base;
  static const char *const ONE[] = { "gz", "bz2", "xz", "lzma", "lz", "z" };
  for (size_t i = 0; i < sizeof ONE / sizeof *ONE; i++) if (!strcasecmp(dot + 1, ONE[i])) *single = true;
  *dot = 0;
  char *tar = strrchr(base, '.');
  if (tar && tar != base && !strcasecmp(tar, ".tar")) { *tar = 0; *single = false; }
  return base;
}

static const char *cloud_name(const char *kind);

void item_menu(int under, struct menu_for *subject) {
  bool several = subject->chosen.len > 1;
  struct stat st;
  const char *first = subject->chosen.len > 0 ? join(subject->dir, subject->chosen.items[0].name) : NULL;
  uint32_t mode = first && stat(first, &st) == 0 ? st.st_mode & 07777 : 0644;
  bool is_protected = !(mode & 0200), is_public = (mode & 0004) != 0;
  subject->mode = mode;
  if (!several && !subject->has_entry) return;
  const struct entry *entry = &subject->entry;
  const char *path = several ? NULL : join(subject->dir, entry->name);
  struct entry shown = *entry;
  shown.mode = mode;
  if (!several) {
    /* "Copy as" and "Link as", as RISC OS's Filer has Copy: the entry leads to a save box (the
       object's icon over its name: a field whose info names the box's title and sprite). OK or
       Return puts the copy beside the original under the name typed; the icon dragged to a
       directory viewer, or onto a directory in one, puts it there (the screen then gives the
       whole path). A link is a symbolic link to the original. */
    menu_field(under, "Copy", entry->name, text("Copy as\t%s", sprite_at(path, &shown)), COPY_AS);
    menu_field(under, "Link", entry->name, text("Link as\t%s\tlink", sprite_at(path, &shown)), LINK_AS);
    menu_field(under, "Rename", entry->name, NULL, RENAME);
  }
  menu_add(under, "Delete", DELETE, 0, NULL);
  menu_add(under, "Access", NOTHING, 0, NULL);
  int access_ = menu_last();
  menu_add(access_, "Protected", ACCESS_PROTECTED, is_protected ? 010000 : 0, NULL)->ticked = is_protected;
  ossys_desktop_menu_entry_t *public_ = menu_add(access_, "Public", ACCESS_PUBLIC, is_public ? 010000 : 0, NULL);
  public_->ticked = is_public;
  public_->separator = true;
  /* Under them, Unix's own: read, write and execute for the owner, the group and everyone else, each a tick. */
  static const char *const WHO[] = { "Owner", "Group", "Others" }, *const MAY[] = { "Read", "Write", "Execute" };
  for (int who = 0; who < 3; who++) {
    menu_add(access_, WHO[who], NOTHING, 0, NULL);
    int under_who = menu_last();
    for (int bit = 0; bit < 3; bit++) {
      uint32_t mask = (4u >> bit) << (6 - 3 * who);
      menu_add(under_who, MAY[bit], ACCESS_BIT, (int)(mask | (mode & mask ? 010000 : 0)), NULL)->ticked = (mode & mask) != 0;
    }
  }
  menu_add(under, "Count", COUNT_ALL, 0, NULL);
  /* To the user's own computer, as a download (a directory as a zip). */
  menu_add(under, "Download", DOWNLOAD, 0, NULL);
  /* (Only for files, and while a model is chosen to answer.) */
  bool files = false;
  for (int i = 0; i < subject->chosen.len; i++) files = files || !subject->chosen.items[i].directory;
  if (files && ossys_angus_answers()) menu_add(under, "Ask Angus about this", ASK_FILES, 0, NULL);
  bool archives = several ? all_archives(&subject->chosen) : is_archive(&subject->entry);
  if (several) {
    if (archives) menu_add(under, "Extract", EXTRACT, 0, NULL);
    menu_add(under, "Stamp", STAMP, 0, NULL);
    return;
  }
  bool have = stat(path, &st) == 0;
  const char *type = type_of(entry->name, mode);
  const char *kind = entry->directory ? (is_app(entry) ? "Application" : "Directory") : !strcmp(type, "py") ? "Python program" : node_type(type) ? "JavaScript program" : !strcmp(type, "txt") ? "Text" : !strcmp(type, "binary") ? "Binary" : "File";
  const char **info = ossys_alloc(12 * sizeof *info);
  uint32_t lines = 0;
  info[lines++] = "About this object";
  info[lines++] = text("Name: %s", entry->name);
  info[lines++] = text("Type: %s\t%s\tbeside", kind, sprite_at(path, &shown));
  /* Where storage is mounted, which (/home is a volume in memory until it is kept elsewhere). */
  const char *mount = entry->directory ? mount_of(path) : NULL;
  if (!mount && !strcmp(path, HOME)) mount = "memory";
  if (mount) info[lines++] = text("Mount type: %s", cloud_name(mount) ? cloud_name(mount) : !strcmp(mount, "memory") ? "In memory" : !strcmp(mount, "ssh") ? "SSH" : "Host folder");
  /* A link says so in Info, and where it points (it is otherwise shown as what it points to). */
  if (entry->link) {
    char target[PATH_MAX];
    ssize_t n = readlink(path, target, sizeof target - 1);
    if (n >= 0) { target[n] = 0; info[lines++] = text("Link to: %s%s", target, have ? "" : " (not there)"); }
  }
  if (have) {
    struct passwd *user = getpwuid(1000);
    struct group *group = getgrgid(1000);
    struct entry now = { .name = entry->name, .directory = entry->directory, .known = true, .size = (uint64_t)st.st_size,
                         .mtime_ns = (uint64_t)st.st_mtim.tv_sec * 1000000000u + (uint64_t)st.st_mtim.tv_nsec };
    const char *changed = describe(&now);
    while (*changed == ' ') changed++;
    const char *date = strstr(changed, "  ");
    if (!entry->directory) info[lines++] = text("Size: %llu bytes", (unsigned long long)st.st_size);
    info[lines++] = text("Access: %s, %s", is_protected ? "protected" : "unprotected", is_public ? "public" : "private");
    info[lines++] = text("Permissions: %s", permissions(mode));
    /* There is one user and one group (ids 1000), so every file is theirs: named as /etc/passwd and /etc/group name them. */
    info[lines++] = text("Owner: %s", user ? user->pw_name : "1000");
    info[lines++] = text("Group: %s", group ? group->gr_name : "1000");
    info[lines++] = text("Changed: %s", date ? date + 2 : changed);
  }
  menu_add(under, "Info", NOTHING, 0, NULL)->info = (ossys_string_list_t){ info, lines };
  /* A file's type is its extension here, so setting the type renames it. The field starts with
     the name's ending (empty if there is none); setting it to nothing takes the ending away. */
  if (!entry->directory) {
    const char *dot = strrchr(entry->name, '.');
    menu_field(under, "Set type", dot && dot > entry->name ? dot + 1 : "", NULL, SET_TYPE);
    /* What a double-click on files of this type runs (Python programs and binaries run themselves). */
    if (strcmp(type, "py") && !node_type(type) && strcmp(type, "binary")) menu_add(under, "Set run action...", RUN_ACTION, 0, type);
    /* The second ways an application gave to open the type (`filer openwith`). */
    for (int k = 0;; k++) {
      const struct alt *alt = alt_nth(type, k);
      if (!alt) break;
      menu_add(under, alt_label(alt), OPEN_ALT, k, path);
    }
  }
  menu_add(under, "Stamp", STAMP, 0, NULL);
  if (entry->directory) menu_add(under, "Open terminal here", TERMINAL, 0, path);
  /* A personality's program for what its manifest's open-with names: a directory ("folder") or an extension. */
  {
    int np;
    const struct personality *ps = personalities_desk(&np);
    char ext[16];
    ext_of(entry->name, ext);
    const char *kind_ = entry->directory ? (is_app(entry) ? "" : "folder") : ext;
    for (int i = 0; *kind_ && i < np; i++)
      for (int j = 0; j < ps[i].nopens; j++)
        if (!strcmp(ps[i].opens[j], kind_)) { menu_add(under, text("Open with %s", ps[i].label), OPEN_WITH, i, path); break; }
  }
  /* Not on RISC OS's menu, but there is no other way to do these without Shift. */
  if (is_app(entry)) {
    menu_add(under, "Run", RUN_APP, 0, path);
    menu_add(under, "Open as directory", SHOW_DIR, HOW_OPEN, path);
  } else if (!entry->directory) {
    if (!strcmp(type_of(entry->name, 0), "py") || node_type(type_of(entry->name, 0))) menu_add(under, "Run", RUN_PYTHON, 0, path);
    if (!strcmp(type, "binary")) menu_add(under, "Run", RUN_FILE, 0, path);
    menu_add(under, "Edit as text", EDIT_TEXT, 0, path);
    /* As Copy: a box whose icon, dragged to a directory, extracts there, and whose field's Return extracts beside it. */
    if (archives) {
      bool single;
      const char *to = extracts_to(entry->name, &single);
      menu_field(under, "Extract", to, text("Extract as\t%s", sprite_for(&(struct entry){ .name = (char *)to, .directory = !single })), EXTRACT_AS);
    }
  }
}

/* What was typed, without the white space round it (kept). */
static char *trimmed(const char *typed) {
  while (isspace((unsigned char)*typed)) typed++;
  size_t n = strlen(typed);
  while (n > 0 && isspace((unsigned char)typed[n - 1])) n--;
  return keepf("%.*s", (int)n, typed);
}

/* Does something to each chosen item, shows the result, and reports the first failure. */
static void each(const struct menu_for *subject, const struct choice *c) {
  for (int i = 0; i < subject->chosen.len; i++) {
    const char *name = subject->chosen.items[i].name, *path = join(subject->dir, name);
    struct stat st;
    bool ok = stat(path, &st) == 0;
    if (ok && c->what == STAMP) ok = utimensat(AT_FDCWD, path, (struct timespec[]){ { 0, UTIME_OMIT }, { 0, UTIME_NOW } }, 0) == 0;
    else if (ok) ok = chmod(path, access_of(c->what, c->a, st.st_mode & 07777)) == 0;
    if (ok) continue;
    complain(text("Could not %s '%s'", c->what == STAMP ? "stamp" : "change the access of", name), errno);
    break;
  }
  view_changed(subject->dir);
}

static void pin_choice(const struct choice *c);

/* An entry of the menu that is up was chosen (with what was typed, if it has a field). */
static void choose(int index, const char *typed_) {
  if (index < 0 || index >= up_len) return;
  /* (The menu is taken down first: what the choice does may put up another, or take a while.) */
  struct choice c = up[index];
  struct menu_for subject = up_for;
  char *typed = trimmed(typed_);
  up[index].s = NULL;
  for (int i = 0; i < up_len; i++) free(up[i].s);
  up_len = 0;
  up_for = (struct menu_for){ 0 };
  const char *dir = subject.dir;
  const struct entry *entry = &subject.entry;
  char *path = subject.has_entry ? keepf("%s/%s", strcmp(dir, "/") ? dir : "", entry->name) : NULL;
  switch (c.what) {
    case SHOW_DIR: view_show_directory(c.s, subject.viewer, (enum how)c.a); break;
    case FREE_SPACE: free_space(); break;
    case PIN_OPEN: case PIN_REMOVE: case PIN_TIDY: case PIN_CLEAR: pin_choice(&c); break;
    case TERMINAL: terminal_here(c.s); break;
    case BAR_SETTINGS: bar_settings(); break;
    case SET_PLACE: set_place(c.s, typed); break;
    case RUN_APP: run_app(c.s); break;
    case RUN_PYTHON: run_python(c.s); break;
    case RUN_FILE: open_file(c.s, false); break;
    case EDIT_TEXT: open_file(c.s, true); break;
    case RUN_ACTION: run_action(c.s); break;
    case OPEN_WITH: open_with(c.a, c.s); break;
    case OPEN_ALT: open_alt(c.a, c.s); break;
    case COPY_AS: case LINK_AS: {
      bool link = c.what == LINK_AS;
      if (!path) break;
      if (!*typed || typed[strlen(typed) - 1] == '/') { message(text("'%s' is not a name a file can have.", typed)); break; }
      /* (A name alone: beside the original. A path: there.) */
      char *to = *typed == '/' ? keep(typed) : keepf("%s/%s", strcmp(dir, "/") ? dir : "", typed);
      if (!strcmp(to, path)) message(text("'%s' is the %s.", leaf(to), link ? "object itself: a link needs a name of its own" : "original: a copy needs a name of its own, or another directory"));
      else {
        /* (Beside the original a link names it as it is there; elsewhere, by its whole path.) */
        int failed = !link ? copy_tree(path, to, NULL) : symlink(!strcmp(parent(to), dir) ? entry->name : path, to) == 0 ? 0 : errno;
        view_changed(parent(to));
        if (failed) complain(text("Could not %s '%s'", link ? "link to" : "copy", entry->name), failed);
      }
      free(to);
      break;
    }
    case RENAME: {
      if (!path) break;
      if (!*typed || strchr(typed, '/')) { message(text("'%s' is not a name a file can have.", typed)); break; }
      int failed = rename(path, join(dir, typed)) == 0 ? 0 : errno;
      view_changed(dir);
      if (failed) complain(text("Could not rename '%s'", entry->name), failed);
      break;
    }
    case SET_TYPE: {
      const char *type = typed + strspn(typed, ".");
      if (!path) break;
      if (strchr(type, '/')) { message(text("'%s' is not a type a file can have.", type)); break; }
      const char *dot = strrchr(entry->name, '.');
      int base = dot && dot > entry->name ? (int)(dot - entry->name) : (int)strlen(entry->name);
      const char *to = *type ? text("%.*s.%s", base, entry->name, type) : text("%.*s", base, entry->name);
      if (!strcmp(to, entry->name)) break;
      int failed = rename(path, join(dir, to)) == 0 ? 0 : errno;
      view_changed(dir);
      if (failed) complain(text("Could not set the type of '%s'", entry->name), failed);
      break;
    }
    case DELETE:
      /* With "Confirm deletes" set in Configure, ask first. */
      if (subject.chosen.len > 0 && option_on("filer.confirm-deletes")) delete_asked(dir, &subject.chosen);
      else remove_now(dir, &subject.chosen);
      break;
    case DISCONNECT: {
      static const char *const buttons[] = { "Cancel", "Disconnect" };
      const char *mount = mount_of(c.s);
      if (!mount) break;
      box("Message from Filer", text("Are you sure you want to disconnect '%s'? %s Configure's Storage can connect it again.", c.s,
          strcmp(mount, "memory") ? "Its files stay where they are." : "Its files are kept in memory, until a reload."), buttons, 2, true, c.s, NULL);
      break;
    }
    case DOWNLOAD: download(dir, &subject.chosen); break;
    case ASK_FILES: ask_files(dir, &subject.chosen); break;
    case ASK_OUTPUT: ask_output((uint32_t)c.a); break;
    case EXTRACT:
      if (subject.chosen.len > 1) for (int i = 0; i < subject.chosen.len; i++) extract(dir, subject.chosen.items[i].name, NULL);
      else if (subject.has_entry) extract(dir, entry->name, NULL);
      break;
    case EXTRACT_AS:
      if (!path) break;
      if (!*typed || typed[strlen(typed) - 1] == '/') { message(text("'%s' is not a name a file can have.", typed)); break; }
      /* (A name alone: beside the archive. A path, the icon dragged to a directory: there.) */
      extract(dir, entry->name, *typed == '/' ? typed : join(dir, typed));
      break;
    case COUNT_ALL: {
      struct action *a = action_begin("Counting");
      uint64_t files = 0, bytes = 0;
      char said[96];
      count(dir, &subject.chosen, a, &files, &bytes);
      snprintf(said, sizeof said, "%llu file%s, %llu bytes in all", (unsigned long long)files, files == 1 ? "" : "s", (unsigned long long)bytes);
      /* With Verbose the Filer Action window says it; otherwise a message does. */
      if (!a->win) message(text("%s.", said));
      action_end(a, said);
      break;
    }
    case ACCESS_PROTECTED: case ACCESS_PUBLIC: case ACCESS_BIT: case STAMP: each(&subject, &c); break;
    case NOTHING: break;
    default: view_choice(&c, &subject, typed); break;
  }
  free(path);
  free(typed);
  free(c.s);
  menu_for_free(&subject);
}

/* ---- The pinboard ------------------------------------------------------------------------------------------ */

/* The pinboard (the backdrop), and what is pinned to it, as the option PINS keeps it. A pin whose file cannot be found
   (`there` false: /home or a folder not connected yet, perhaps) is kept in the list and not shown until it can: only the
   user takes one off. */
struct pin { char *path; bool directory, there; int x, y; };
static ossys_handle pinboard;
static uint32_t pinboard_id;
static struct pin *pins;
static int pins_len;
/* The option as last read or set here, and the list in Desktop.json as last read or written (NULL: not known). */
static char *pins_said, *pins_file;

static struct pin *pin_in(struct pin *in, int n, const char *path) {
  for (int i = 0; i < n; i++) if (!strcmp(in[i].path, path)) return &in[i];
  return NULL;
}
static struct pin *pin_at(const char *path) { return pin_in(pins, pins_len, path); }
/* The pin the screen's icon `index` is of (only those that are there are shown), or NULL. */
static struct pin *pin_shown(int index) {
  for (int i = 0; i < pins_len; i++) if (pins[i].there && index-- == 0) return &pins[i];
  return NULL;
}
static void pin_to(struct pin **in, int *n, struct pin p) {
  *in = regrab(*in, (size_t)(*n + 1) * sizeof **in);
  p.path = keep(p.path);
  (*in)[(*n)++] = p;
}
static void pin_off(struct pin *pin) {
  free(pin->path);
  memmove(pin, pin + 1, (size_t)(pins + pins_len - (pin + 1)) * sizeof *pin);
  pins_len--;
}
static void pins_free(struct pin *in, int n) {
  for (int i = 0; i < n; i++) free(in[i].path);
  free(in);
}

/* The pinboard's icons, where they were put (a directory shown in a viewer drawn open: view_open_sprite). */
static void send_pins(void) {
  if (!pinboard) return;
  ossys_desktop_item_t *items = ossys_alloc((size_t)pins_len * sizeof *items);
  uint32_t shown = 0;
  for (int i = 0; i < pins_len; i++) {
    const struct pin *p = &pins[i];
    if (!p->there) continue;
    struct entry as = { .name = (char *)leaf(p->path), .directory = p->directory };
    if (!p->directory) note_script(&as, p->path);
    items[shown++] = (ossys_desktop_item_t){ leaf(p->path), view_open_sprite(p->path, sprite_at(p->path, &as)), p->path, "", p->x, p->y };
  }
  ossys_desktop_window_set_items(pinboard, (ossys_desktop_item_list_t){ items, shown });
}

/* A list as it is kept: [{"path": "...", "directory": true, "x": 40, "y": 40}, ...] (the caller frees it). */
static char *pins_text(const struct pin *in, int n) {
  struct buf kept = { 0 };
  buf_add(&kept, "[");
  for (int i = 0; i < n; i++) {
    buf_add(&kept, i ? ",{\"path\":" : "{\"path\":");
    buf_json(&kept, in[i].path);
    buf_addf(&kept, ",\"directory\":%s,\"x\":%d,\"y\":%d}", in[i].directory ? "true" : "false", in[i].x, in[i].y);
  }
  buf_add(&kept, "]");
  return kept.data;
}

/* A list read (its pins added to `out`, none looked for): how many, or -1 if the text is not a list. */
static int pins_parse(const char *at, struct pin **out) {
  int n = 0;
  *out = NULL;
  at = json_space(at);
  if (!at || *at != '[') return -1;
  at = json_space(at + 1);
  while (at && *at == '{') {
    char *path = NULL;
    bool directory = false;
    double x = 0, y = 0;
    at = json_space(at + 1);
    while (at && *at == '"') {
      char *key = NULL;
      at = json_space(json_string(at, &key));
      if (!at || *at != ':') { free(key); at = NULL; break; }
      at = json_space(at + 1);
      if (!strcmp(key, "path") && *at == '"') { free(path); path = NULL; at = json_string(at, &path); }
      else if ((!strcmp(key, "x") || !strcmp(key, "y")) && (isdigit((unsigned char)*at) || *at == '-')) {
        char *end;
        *(*key == 'x' ? &x : &y) = strtod(at, &end);
        at = end;
      } else {
        if (!strcmp(key, "directory")) directory = *at == 't';
        at = json_skip(at);
      }
      free(key);
      at = json_space(at);
      if (at && *at == ',') at = json_space(at + 1);
    }
    char *now = path ? (char *)bar_renamed(path) : NULL;
    if (at && *at == '}' && now && !pin_in(*out, n, now)) pin_to(out, &n, (struct pin){ .path = now, .directory = directory, .x = (int)x, .y = (int)y });
    free(path);
    if (!at || *at != '}') break;
    at = json_space(at + 1);
    if (*at == ',') at = json_space(at + 1);
  }
  return n;
}

/* Shows the pinboard's icons where they were put, and keeps them, as RISC OS kept them when the pinboard was saved. */
static void show_pins(void) {
  free(pins_said);
  pins_said = pins_text(pins, pins_len);
  set_option(PINS, pins_said);
  send_pins();
}

/* Looks for a pin's file: true if whether it is there has changed. */
static bool pin_look(struct pin *p) {
  struct stat st;
  bool was = p->there;
  p->there = stat(p->path, &st) == 0;
  if (p->there) p->directory = S_ISDIR(st.st_mode);
  return p->there != was;
}
void pins_look(void) {
  bool changed = false;
  for (int i = 0; i < pins_len; i++) changed |= pin_look(&pins[i]);
  if (changed) send_pins();
}

/* (Called before each change to the list, so that none is made to an older one.) */
void pins_read(void) {
  const char *now = option(PINS);
  if (pins_said && !strcmp(now, pins_said)) return;
  free(pins_said);
  pins_said = keep(now);
  pins_free(pins, pins_len);
  pins_len = pins_parse(now, &pins);
  if (pins_len < 0) pins_len = 0;
  for (int i = 0; i < pins_len; i++) pin_look(&pins[i]);
  send_pins();
}

void pins_based(const char *file) { free(pins_file); pins_file = keep(file); }

char *pins_merged(const char *mine, const char *theirs) {
  struct pin *m, *t, *was = NULL, *all = NULL;
  int mn = pins_parse(mine, &m), tn = pins_parse(theirs, &t), wn = pins_file ? pins_parse(pins_file, &was) : 0, n = 0;
  if (tn < 0) { pins_free(m, mn); pins_free(was, wn); return keep(mine); }
  /* The file's: but for those taken off here, and where they were moved to here. */
  for (int i = 0; i < tn; i++) {
    const struct pin *here = pin_in(m, mn, t[i].path), *old = pin_in(was, wn, t[i].path);
    if (!here && old) continue;
    pin_to(&all, &n, here && !(old && old->x == here->x && old->y == here->y) ? *here : t[i]);
  }
  /* Then those put on here (or moved here since another browser took them off). */
  for (int i = 0; i < mn; i++) {
    const struct pin *old = pin_in(was, wn, m[i].path);
    if (!pin_in(t, tn, m[i].path) && !(old && old->x == m[i].x && old->y == m[i].y)) pin_to(&all, &n, m[i]);
  }
  char *out = pins_text(all, n);
  pins_free(m, mn);
  pins_free(t, tn);
  pins_free(was, wn);
  pins_free(all, n);
  return out;
}

void pins_open_changed(const char *path) {
  for (int i = 0; i < pins_len; i++)
    if (pins[i].directory && (!path || !strcmp(pins[i].path, path))) { send_pins(); return; }
}

static void pin_choice(const struct choice *c) {
  pins_read();
  struct pin *pin = c->s ? pin_at(c->s) : NULL;
  if (c->what == PIN_OPEN) { if (pin) open_path(pin->path, pin->directory, false, 0); return; }
  if (c->what == PIN_REMOVE && pin) pin_off(pin);
  else if (c->what == PIN_TIDY) {
    /* (Those not shown now come after those that are.) */
    for (int k = 0, shown = 1; shown >= 0; shown--)
      for (int i = 0; i < pins_len; i++) if (pins[i].there == (shown == 1)) { pins[i].x = 16 + k / 6 * 110; pins[i].y = 16 + k % 6 * 76; k++; }
  } else if (c->what == PIN_CLEAR) {
    /* (All that are shown: one the user cannot see now is not taken off behind their back.) */
    for (int i = pins_len - 1; i >= 0; i--) if (pins[i].there) pin_off(&pins[i]);
  }
  show_pins();
}

/* Puts up the pinboard, with the pins kept in this browser (those of /home's Choices follow when it is connected, home.c). */
void start_pinboard(void) {
  if (ossys_desktop_wimp_create_pinboard(ossys_wimp(), &pinboard, NULL) == 0) ossys_desktop_window_id(pinboard, &pinboard_id);
  else pinboard = 0;
  /* (A list changed here since the file was last written is not what the file had: that is then not known.) */
  if (!line_in(option("system.choices-unsaved"), PINS)) pins_based(option(PINS));
  pins_read();
  /* A picture of the user's as the backdrop is the page's only once handed over: again in each session. */
  backdrop_supply(NULL);
}

/* `filer pin <path> [<x> <y>]`: pinned as a drop on the backdrop pins it; where it would go if dropped there with no
   place given (the first place of Tidy's grid that no pin is near), or moved there if it already was pinned. */
const char *pin_command(const char *path, bool placed, int x, int y) {
  struct stat st;
  if (*path != '/') return text("'%s' is not a whole path", path);
  if (stat(path, &st) != 0) return text("'%s': %s", path, strerror(errno));
  pins_read();
  struct pin *pin = pin_at(path);
  if (pin && pin_look(pin)) send_pins();
  if (!placed && pin) return NULL;
  for (int i = 0; !placed; i++) {
    int gx = 16 + i / 6 * 110, gy = 16 + i % 6 * 76, near = 0;
    for (int k = 0; k < pins_len; k++) near |= abs(pins[k].x - gx) < 90 && abs(pins[k].y - gy) < 60;
    if (!near) { x = gx; y = gy; placed = true; }
  }
  if (pin) { pin->x = x; pin->y = y; }
  else pin_to(&pins, &pins_len, (struct pin){ (char *)path, S_ISDIR(st.st_mode), true, x, y });
  show_pins();
  return NULL;
}

/* `filer unpin <path>`: its pin taken off. */
const char *unpin_command(const char *path) {
  struct stat st;
  pins_read();
  struct pin *pin = pin_at(path);
  if (pin) { pin_off(pin); show_pins(); return NULL; }
  return stat(path, &st) != 0 ? text("'%s': %s", path, strerror(errno)) : text("'%s' is not pinned", path);
}

/* `filer pins`: "<x>\t<y>\t<path>" to a line, and "\t(not found now)" after one that is kept and not shown. */
void pins_list(struct buf *out) {
  pins_read();
  for (int i = 0; i < pins_len; i++) buf_addf(out, "%d\t%d\t%s%s\n", pins[i].x, pins[i].y, pins[i].path, pins[i].there ? "" : "\t(not found now)");
}

/* ---- The backdrop ------------------------------------------------------------------------------------------- */

/* The backdrop is the page's to show: the stored options pinboard.backdrop (a texture in /sys/backdrops
   by name, "None", or "Picture file"), pinboard.picture (that file's whole path) and pinboard.picture-mode (Scaled, Tiled,
   Centred). The page reads only the image, so a picture anywhere else is handed to it (`supply`), as Configure's Pinboard
   section does, and the page shows what was handed over for that path: handing the same path over again shows the file
   as it now is (`filer backdrop` run again on a picture rewritten, as xplanet's every few minutes). */
#define PICTURE_MOST (16 << 20)
#define SUPPLY_PIECE (512 << 10)

/* What kind of picture the bytes are, by their start; NULL if none the page shows. */
static const char *picture_kind(const unsigned char *b, size_t n) {
  if (n >= 8 && !memcmp(b, "\x89PNG\r\n\x1a\n", 8)) return "png";
  if (n >= 3 && b[0] == 0xff && b[1] == 0xd8 && b[2] == 0xff) return "jpeg";
  if (n >= 6 && (!memcmp(b, "GIF87a", 6) || !memcmp(b, "GIF89a", 6))) return "gif";
  if (n >= 12 && !memcmp(b, "RIFF", 4) && !memcmp(b + 8, "WEBP", 4)) return "webp";
  /* (SVG is text: an <svg element near its start, after any XML declaration, comments and doctype.) */
  size_t look = n < 4096 ? n : 4096;
  for (size_t i = 0; i + 4 <= look; i++) if (b[i] == '<' && !strncasecmp((const char *)b + i + 1, "svg", 3)) return "svg";
  return NULL;
}

/* A file's bytes handed to the page as one of the set `what`, a piece at a time; `last`: the set is whole with it. */
static bool supply_file(const char *what, const char *path, const struct buf *bytes, bool last) {
  bool ok = true;
  for (size_t at = 0; ok && (at < bytes->len || at == 0); at += SUPPLY_PIECE) {
    size_t n = bytes->len - at < SUPPLY_PIECE ? bytes->len - at : SUPPLY_PIECE;
    ok = ossys_desktop_wimp_supply(ossys_wimp(), what, path, (ossys_bytes){ (const uint8_t *)bytes->data + at, (uint32_t)n }, at + n < bytes->len || !last) == 0;
  }
  return ok;
}
static struct buf file_bytes(int fd) {
  struct buf bytes = { 0 };
  char piece[65536];
  buf_add(&bytes, "");
  for (ssize_t got; (got = read(fd, piece, sizeof piece)) > 0;) buf_addn(&bytes, piece, (size_t)got);
  close(fd);
  return bytes;
}

/* (As supply_theme and supply_iconset in ossys/wimp.py, which Configure uses: a theme's files by their paths within it, an
   icon set's pictures by their whole paths. The page sets the limits, and cleans what it takes.) */
void look_supply(const char *what, const char *dir) {
  static const char *const SUBS[] = { "", "pictures", "!Sprites", "sprites" };
  bool theme = !strcmp(what, "theme");
  struct stat st, image;
  struct { char **items; int n; } files = { NULL, 0 };
  if (*dir != '/' || stat(dir, &st) != 0 || stat("/", &image) != 0 || st.st_dev == image.st_dev) return;
  if (theme && stat(join(dir, "theme.json"), &st) != 0) return;
  off_t total = 0;
  for (size_t s = 0; s < (theme ? COUNT(SUBS) : 1); s++) {
    struct entries all;
    char *in = keep(*SUBS[s] ? join(dir, SUBS[s]) : dir);
    if (list_shown(in, &all)) {
      for (int i = 0; i < all.len; i++) {
        const char *name = all.items[i].name;
        char ext[16];
        ext_of(name, ext);
        if (theme ? !*SUBS[s] && strcmp(name, "theme.json") && strcmp(name, "theme.css") : strcmp(ext, "svg") && strcmp(ext, "png")) continue;
        char *path = keep(join(in, name));
        if (stat(path, &st) != 0 || !S_ISREG(st.st_mode) || (total += st.st_size) > PICTURE_MOST) { free(path); continue; }
        files.items = regrab(files.items, (size_t)(files.n + 1) * sizeof *files.items);
        files.items[files.n++] = path;
      }
      entries_free(&all);
    }
    free(in);
  }
  for (int i = 0; i < files.n; i++) {
    int fd = open(files.items[i], O_RDONLY);
    struct buf bytes = { 0 };
    if (fd >= 0) bytes = file_bytes(fd); else buf_add(&bytes, "");
    supply_file(what, theme ? files.items[i] + strlen(dir) + 1 : files.items[i], &bytes, i == files.n - 1);
    free(bytes.data);
    free(files.items[i]);
  }
  free(files.items);
}

/* Reads a picture whole and hands it to the page under its path. NULL, or what was wrong. With `path` NULL, the one the
   options name, if it is a file outside the image (the start of a session, or /home come back): nothing said. */
bool picture_outside(const char *backdrop, const char *path) {
  struct stat st, image;
  return !strcmp(backdrop, "Picture file") && *path == '/' && stat(path, &st) == 0 && stat("/", &image) == 0 && st.st_dev != image.st_dev;
}
const char *backdrop_supply(const char *path) {
  struct stat st;
  if (!path && !picture_outside(option("pinboard.backdrop"), path = option("pinboard.picture"))) return NULL;
  char ext[16];
  ext_of(leaf(path), ext);
  if (strcmp(ext, "png") && strcmp(ext, "jpg") && strcmp(ext, "jpeg") && strcmp(ext, "gif") && strcmp(ext, "webp") && strcmp(ext, "svg"))
    return text("'%s' is not named as a picture (.png, .jpg, .jpeg, .gif, .webp or .svg)", path);
  int fd = open(path, O_RDONLY);
  if (fd < 0) return text("'%s': %s", path, strerror(errno));
  if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode)) { close(fd); return text("'%s' is not a file", path); }
  if (st.st_size > PICTURE_MOST) { close(fd); return text("'%s' is larger than 16M, the most the desktop takes", path); }
  struct buf bytes = file_bytes(fd);
  const char *kind = picture_kind((const unsigned char *)bytes.data, bytes.len);
  if (!kind || (!strcmp(ext, "svg") != !strcmp(kind, "svg"))) { free(bytes.data); return text("'%s' is not a picture (PNG, JPEG, GIF, WebP or SVG)", path); }
  bool ok = supply_file("backdrop", path, &bytes, true);
  free(bytes.data);
  return ok ? NULL : text("the desktop did not take '%s' (%s)", path, ossys_error());
}

/* The textures there are (/sys/backdrops: "brushed-metal.svg" is chosen as "Brushed metal"); the one `wanted` names (by
   either name, in any case) is put in `out`. False if there is none of that name. */
static bool texture_named(const char *wanted, char out[64], struct buf *names) {
  struct entries all;
  bool found = false;
  if (!list_shown("/sys/backdrops", &all)) return false;
  for (int i = 0; i < all.len; i++) {
    char stem[64], name[64];
    const char *dot = strrchr(all.items[i].name, '.');
    size_t n = dot ? (size_t)(dot - all.items[i].name) : strlen(all.items[i].name);
    if (all.items[i].directory || n == 0 || n >= sizeof stem) continue;
    memcpy(stem, all.items[i].name, n);
    stem[n] = 0;
    for (size_t k = 0; k <= n; k++) name[k] = stem[k] == '-' ? ' ' : stem[k];
    name[0] = (char)toupper((unsigned char)name[0]);
    if (names) buf_addf(names, "%s%s", names->len ? ", " : "", name);
    if (!found && (!strcasecmp(wanted, stem) || !strcasecmp(wanted, name))) { snprintf(out, 64, "%s", name); found = true; }
  }
  entries_free(&all);
  return found;
}

/* `filer backdrop`: what is shown (no arguments); a picture (`<path> [--scaled|--tiled|--centred]`), a texture
   (`--texture <name>`) or none (`--none`) set. Set as the options are (stored, as Configure's Set stores them). */
const char *backdrop_command(char *const words[], int n, struct buf *out) {
  const char *picture = NULL, *mode = NULL, *texture = NULL;
  bool none = false;
  for (int i = 0; i < n; i++) {
    const char *w = words[i];
    if (!strcmp(w, "--scaled")) mode = "Scaled";
    else if (!strcmp(w, "--tiled")) mode = "Tiled";
    else if (!strcmp(w, "--centred") || !strcmp(w, "--centered")) mode = "Centred";
    else if (!strcmp(w, "--none")) none = true;
    else if (!strcmp(w, "--texture") && i + 1 < n) texture = words[++i];
    else if (*w == '-' || picture) return text("'%s': filer backdrop [<picture> [--scaled|--tiled|--centred] | --texture <name> | --none]", w);
    else picture = w;
  }
  if ((picture != NULL) + (texture != NULL) + none > 1 || (mode && !picture)) return "give one of a picture, --texture <name> or --none (a picture's mode only with a picture)";
  if (n == 0) {
    const char *chosen = option("pinboard.backdrop"), *own = option("theme.backdrop");
    if (!strcmp(chosen, "Picture file")) {
      const char *how = option("pinboard.picture-mode");
      buf_addf(out, "picture %s (%s)\n", option("pinboard.picture"), *how ? how : "Scaled");
    } else if (!strcmp(chosen, "None") || (!*chosen && !strcmp(own, "None"))) buf_add(out, "none\n");
    else if (*chosen) buf_addf(out, "texture %s\n", chosen);
    else buf_addf(out, "texture %s (the theme's)\n", *own ? own : "Stone");
    return NULL;
  }
  if (none) { set_option("pinboard.backdrop", "None"); return NULL; }
  if (texture) {
    char name[64];
    struct buf names = { 0 };
    bool found = texture_named(texture, name, &names);
    const char *wrong = found ? NULL : text("there is no texture '%s' (there are: %s)", texture, names.data ? names.data : "none");
    free(names.data);
    if (wrong) return wrong;
    set_option("pinboard.backdrop", name);
    return NULL;
  }
  if (*picture != '/') return text("'%s' is not a whole path", picture);
  const char *wrong = backdrop_supply(picture);
  if (wrong) return wrong;
  /* (Handed over first, then chosen: the page shows it as the options name it, at once.) */
  if (mode) set_option("pinboard.picture-mode", mode);
  set_option("pinboard.picture", picture);
  set_option("pinboard.backdrop", "Picture file");
  return NULL;
}

/* ---- Free space ---------------------------------------------------------------------------------------------- */

/* The Free space display, as RISC OS's filing system icons gave: where /home is kept and how full it is (the cloud
   provider's own figures, which CloudFS asks it for), the further folders of Configure's Storage section, how much each RAM disc
   holds, and how much of the browser's storage (where the system image is kept) is used. */
static ossys_handle free_win;
static uint32_t free_id;

/* A filing system's space from statvfs (what df shows): false if it cannot be had; a size of 0 is not known (a host
   folder's, which a browser cannot tell; Dropbox's before it has said, or offline with nothing heard). */
static bool space_of(const char *path, uint64_t *used, uint64_t *left, uint64_t *total) {
  struct statvfs st;
  if (statvfs(path, &st) != 0) return false;
  uint64_t block = st.f_frsize ? st.f_frsize : st.f_bsize;
  *total = (uint64_t)st.f_blocks * block;
  *left = (uint64_t)st.f_bavail * block;
  *used = (uint64_t)(st.f_blocks - st.f_bfree) * block;
  return true;
}
static int32_t percent(uint64_t part, uint64_t whole) { return whole ? (int32_t)((double)part / (double)whole * 100 + 0.5) : -1; }
/* What a size not known is called: a host folder's cannot be known at all; a cloud's is unknown until it says. */
static const char *unknown_for(const char *kind) { return !strcmp(kind, "folder") || !strcmp(kind, "ssh") || !strcmp(kind, "s3") ? "not known" : "unknown"; }
/* A cloud provider's name, as the user sees it (NULL: not a cloud provider's). */
static const char *cloud_name(const char *kind) {
  return !strcmp(kind, "dropbox") ? "Dropbox" : !strcmp(kind, "gdrive") ? "Google Drive" : !strcmp(kind, "onedrive") ? "OneDrive" : !strcmp(kind, "s3") ? "S3 bucket" : NULL;
}

void free_space(void) {
  ossys_kernel_area_list_t areas = { NULL, 0 };
  ossys_fs_mount_info_list_t mounted = { NULL, 0 };
  if (!free_win) {
    if (ossys_desktop_wimp_create_table(ossys_wimp(), "Free space", &free_win, NULL) != 0) { free_win = 0; return; }
    ossys_desktop_window_id(free_win, &free_id);
  }
  if (ossys_kernel_modules_areas(modules, &areas) != 0) areas.len = 0;
  if (ossys_fs_fileswitch_mounts(fs, &mounted) != 0) mounted.len = 0;
  /* The further folders: storage.folders lines "<path>\t<kind>\t<source>\t<rw|ro>\t<name>", and how each stands in
     system.folders, "<path>\t<state>\t<why>" (CloudFS's). Only those mounted are shown. */
  char *wanted = strdup(option("storage.folders")), *states = strdup(option("system.folders"));
  uint32_t lines = 1;
  for (const char *c = wanted ? wanted : ""; *c; c++) lines += *c == '\n';
  ossys_desktop_row_t *rows = ossys_alloc((areas.len + lines + 12) * sizeof *rows);
  uint64_t *used = ossys_alloc((areas.len + 1) * sizeof *used), *total = ossys_alloc((areas.len + 1) * sizeof *total), most = 1;
  uint32_t n = 0;

  /* Home, with its provider (system.home: "<provider> <state> <pending>"). */
  char provider[32] = "memory", state[32] = "";
  sscanf(option("system.home"), "%31s %31s", provider, state);
  const char *named = cloud_name(provider) ? cloud_name(provider) : !strcmp(provider, "folder") ? "a host folder" : "in memory, emptied by a reload";
  bool offline = cloud_name(provider) && strcmp(state, "online");
  rows[n++] = ossys_heading(text("Home (%s%s)", named, offline ? "; offline: as last known" : ""), "");
  uint64_t u, l, t;
  if (space_of("/home", &u, &l, &t) && t > 0) {
    rows[n++] = ossys_row("Free", size_text(l), percent(l, t), "");
    rows[n++] = ossys_row("Used", size_text(u), percent(u, t), "");
    rows[n++] = ossys_row("Size", size_text(t), 100, "");
  } else rows[n++] = ossys_row("Free", unknown_for(provider), -1, "");

  bool headed = false;
  for (char *line = wanted, *next; line && *line; line = next) {
    next = strchr(line, '\n');
    if (next) *next++ = 0;
    char *path = line, *kind = strchr(line, '\t');
    if (!kind) continue;
    *kind++ = 0;
    if (strchr(kind, '\t')) *strchr(kind, '\t') = 0;
    bool up = false;
    size_t len = strlen(path);
    for (const char *s = states ? states : ""; *s && !up; s = strchr(s, '\n') ? strchr(s, '\n') + 1 : s + strlen(s)) {
      up = !strncmp(s, path, len) && s[len] == '\t' && !strncmp(s + len + 1, "mounted", 7) && (s[len + 8] == '\t' || s[len + 8] == '\n' || !s[len + 8]);
    }
    if (!up) continue;
    if (!headed) { rows[n++] = ossys_heading("Folders", ""); headed = true; }
    const char *what = cloud_name(kind) ? text("%s folder", cloud_name(kind)) : !strcmp(kind, "folder") ? "host folder" : !strcmp(kind, "ssh") ? "SSH folder" : "memory, emptied by a reload";
    const char *label = text("%s (%s)", path, what);
    if (space_of(path, &u, &l, &t) && t > 0) rows[n++] = ossys_row(label, text("%s free of %s", size_text(l), size_text(t)), percent(u, t), "");
    else rows[n++] = ossys_row(label, text("free space %s", unknown_for(kind)), -1, "");
  }
  free(wanted);
  free(states);

  rows[n++] = ossys_heading("RAM discs (emptied by a reload)", "");
  /* What each disc holds and may hold comes from the filing system (the same figures df shows); the memory area is the fallback. */
  for (uint32_t i = 0; i < areas.len; i++) {
    const char *at = NULL;
    if (strcmp(areas.items[i].module, "MemFS")) continue;
    for (uint32_t m = 0; m < mounted.len; m++) if (!strcmp(mounted.items[m].filesystem, areas.items[i].name)) at = mounted.items[m].path;
    used[i] = areas.items[i].bytes;
    total[i] = 0;
    if (at && space_of(at, &u, &l, &t)) { used[i] = u; total[i] = t; }
    if (used[i] > most) most = used[i];
  }
  for (uint32_t i = 0; i < areas.len; i++) {
    if (strcmp(areas.items[i].module, "MemFS")) continue;
    rows[n++] = ossys_row(text("%s used", areas.items[i].name), size_text(used[i]), (int32_t)((double)used[i] / (double)(total[i] ? total[i] : most) * 100 + 0.5), "");
  }
  /* (The browser's storage is the page's to ask about: the Wimp passes on what it says, "<used> <allowed>".) */
  unsigned long long stored = 0, quota = 0;
  if (sscanf(option("system.storage"), "%llu %llu", &stored, &quota) == 2 && quota > 0) {
    unsigned long long left = quota > stored ? quota - stored : 0;
    rows[n++] = ossys_heading("Browser storage (the system image)", "");
    rows[n++] = ossys_row("Free", size_text(left), (int32_t)((double)left / (double)quota * 100 + 0.5), "");
    rows[n++] = ossys_row("Used", size_text(stored), (int32_t)((double)stored / (double)quota * 100 + 0.5), "");
    rows[n++] = ossys_row("Size", size_text(quota), 100, "");
  }
  ossys_desktop_window_set_rows(free_win, (ossys_desktop_row_list_t){ rows, n });
}

/* ---- Sprites -------------------------------------------------------------------------------------------------- */

/* Adds pictures to the desktop's sprite pool (SVG, named as the sprites are). The Wimp loads
   sprites from a directory, so they are put in a scratch one that is taken away again. False
   if they could not be. */
bool add_sprites(const struct sprite *sprites, int n) {
  char dir[64], path[NAME_MAX + 80];
  bool ok = true;
  int written = 0;
  snprintf(dir, sizeof dir, "%s/sprites-XXXXXX", scratch());
  if (!mkdtemp(dir)) return false;
  for (; ok && written < n; written++) {
    snprintf(path, sizeof path, "%s/%s.svg", dir, sprites[written].name);
    int fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
    if (fd < 0) { ok = false; break; }
    for (size_t at = 0; ok && at < sprites[written].len;) {
      ssize_t w = write(fd, sprites[written].bytes + at, sprites[written].len - at);
      if (w <= 0) ok = false; else at += (size_t)w;
    }
    close(fd);
  }
  if (ok) ok = command(text("iconsprites %s", dir), NULL);
  for (int i = 0; i < n && i <= written; i++) {
    snprintf(path, sizeof path, "%s/%s.svg", dir, sprites[i].name);
    unlink(path);
  }
  rmdir(dir);
  return ok;
}

/* ---- Events ----------------------------------------------------------------------------------------------------- */

bool ops_handle(const event_t *e) {
  struct action *a = NULL;
  for (struct action *at = actions; at; at = at->next) if (at->win && at->id == e->target) a = at;
  if (e->kind == EVENT(FORM_BUTTON) && a) {
    /* Abort stops the work at the next file; OK dismisses a finished report. */
    if (a->finished) action_free(a); else a->aborted = true;
  } else if (e->kind == EVENT(WINDOW_CLOSED)) {
    if (free_win && e->target == free_id) { ossys_drop(free_win); free_win = 0; free_id = 0; }
    if (a) {
      ossys_drop(a->win);
      a->win = 0;
      a->closed = true;
      /* (One still at work hears that it is to stop, and lets itself go when it has.) */
      if (a->finished) action_free(a); else a->aborted = true;
    }
    struct box *asked = box_taken(e->target);
    if (asked && asked->answer) *asked->answer = -2;
    if (asked) box_free(asked);
    /* Closing a program's console ends the program. */
    for (struct console *c = consoles; c; c = c->next) {
      if (c->id != e->target) continue;
      if (c->child) ossys_kernel_child_kill(c->child, SIGKILL, NULL);
      console_free(c);
      break;
    }
  } else if (e->kind == EVENT(BOX_CHOICE)) {
    struct box *asked = box_taken(e->target);
    if (asked && asked->answer) *asked->answer = e->index;
    /* (With nothing chosen, the question was whether to disconnect the directory.) */
    /* (A message whose second button runs a program: message_to_run.) */
    /* (Or, given a directory in place of a program, shows it: message_to_run(..., dir, NULL).) */
    if (asked && asked->run[0] && e->index == 1) {
      if (!asked->run[1]) view_show_directory(asked->run[0], 0, HOW_OPEN);
      else start_program((const char *const *)asked->run, 2, HOME);
    }
    if (asked && asked->confirm && e->index == 1) { if (asked->chosen.len > 0) remove_now(asked->dir, &asked->chosen); else view_disconnect(asked->dir); }
    if (asked) box_free(asked);
  } else if (e->kind == EVENT(ITEM_OPEN) && pinboard && e->target == pinboard_id) {
    const struct pin *pin = e->index >= 0 ? pin_shown(e->index) : NULL;
    if (pin) {
      char *path = keep(pin->path);
      open_path(path, pin->directory, e->shift, 0);
      free(path);
    }
  } else if (e->kind == EVENT(WINDOW_MENU) && console_of(e->target)) {
    /* A program's console has a menu only for this. */
    if (ossys_angus_answers()) {
      menu_begin();
      menu_add(-1, "Ask Angus about this", ASK_OUTPUT, (int)e->target, NULL);
      menu_show(console_of(e->target)->name, NULL);
    }
  } else if (e->kind == EVENT(WINDOW_MENU) && pinboard && e->target == pinboard_id) {
    const struct pin *pin = e->index >= 0 ? pin_shown(e->index) : NULL;
    menu_begin();
    if (pin) {
      const char *path = pin->path;
      menu_add(-1, text("Open '%s'", leaf(path)), PIN_OPEN, 0, path);
      menu_add(-1, "Remove from pinboard", PIN_REMOVE, 0, path);
      menu_show(text("'%s'", leaf(path)), NULL);
    } else {
      /* On the bare backdrop: the pinboard's own menu. */
      menu_add(-1, "Tidy", PIN_TIDY, 0, NULL)->disabled = !pin_shown(0);
      menu_add(-1, "Remove all", PIN_CLEAR, 0, NULL)->disabled = !pin_shown(0);
      menu_show("Pinboard", NULL);
    }
  } else if (e->kind == EVENT(ITEM_DROP) && pinboard && e->target == pinboard_id) {
    /* Dropped on the backdrop: pinned there, or moved if it already was. What was brought in from the
       user's computer is copied into /home first, and the copy pinned. */
    /* (The event's text and place, kept: the copy handles other events as it goes, which lets go of this one's.) */
    char *all = keep(e->text), *lines = keep(all), *next, *brought = keep("");
    int at_x = e->x, at_y = e->y;
    for (char *path = lines; path; path = next) {
      next = strchr(path, '\n');
      if (next) *next++ = 0;
      if (!strncmp(path, HOST "/dropped/", strlen(HOST "/dropped/"))) {
        char *more = keepf("%s%s%s", brought, *brought ? "\n" : "", path);
        free(brought);
        brought = more;
      }
    }
    if (*brought) transfer(brought, HOME, false);
    free(brought);
    free(lines);
    lines = all;
    pins_read();
    int i = 0;
    for (char *path = lines; path; path = next) {
      struct stat st;
      next = strchr(path, '\n');
      if (next) *next++ = 0;
      if (*path != '/') continue;
      if (!strncmp(path, HOST "/dropped/", strlen(HOST "/dropped/"))) path = (char *)join(HOME, leaf(path));
      int x = at_x + i++ * 100;
      if (stat(path, &st) != 0) continue;
      struct pin *pin = pin_at(path);
      if (pin) { pin->x = x; pin->y = at_y; pin->there = true; pin->directory = S_ISDIR(st.st_mode); }
      else pin_to(&pins, &pins_len, (struct pin){ path, S_ISDIR(st.st_mode), true, x, at_y });
    }
    free(lines);
    show_pins();
  } else if (e->kind == EVENT(HOST_CHOSEN) && upload_into) {
    /* (Kept: the copy handles other events as it goes, which lets go of this one's text.) */
    char *into = upload_into, *chosen = keep(e->text);
    upload_into = NULL;
    if (!strncmp(chosen, HOST "/", strlen(HOST) + 1)) transfer(chosen, into, false);
    free(chosen);
    free(into);
  } else if (e->kind == EVENT(MENU_CHOICE)) {
    choose(e->index, e->text);
  } else return false;
  return true;
}
