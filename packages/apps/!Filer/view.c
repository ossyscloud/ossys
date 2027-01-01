/* Filer view policy: how a directory is presented and moved through. What opens where, the
   toolbar, the status line, the layout, sort order, hidden files, thumbnails and the title.
   What is done to files is in ops.c; the Filer's wiring is in !RunImage.c.

   ONE Filer, with view options. "Classic" and "Modern" are presets over those options: the
   stored option `desktop.style` says which preset applies wherever the user has not set an
   option on its own. `settings` is the one place that decides. With nothing set, every option
   takes Classic's value, and Classic is exactly as RISC OS had it: a directory opens in a window
   of its own, with no toolbar and no status line.

   Options (stored by name, read through the Wimp's get-option):
     filer.open          window | replace | tab   what a plain open of a directory does
     filer.toolbar       off | on                 a row of buttons along the top of a viewer
     filer.status        off | on                 a line along the bottom: "13 items (2 hidden)"
     filer.hidden        off | on                 show names starting with a dot (each viewer can differ)
     filer.thumbnails    off | on                 a picture file's icon is the picture
     filer.single-click  off | on                 one click opens, as in ROX's option
     filer.open-icons    off | on                 a directory shown in a viewer has the sprite directory_open
   and the older ones, which have no preset: filer.display, filer.sort, filer.reverse. Whether
   "tab" can be a tab is the window manager's option windows.tabs (under any theme; unset, as
   the style has it): without tabs it opens a window, and the item menu offers no tab. The menu
   goes by the options as they are resolved here, never by the style itself.

   How a viewer learns that an option has changed: it reads them all each time it is shown
   again (a refresh, a directory entered) and when its window takes the focus, which is how the
   user comes back from Configure. Nothing is told to the Filer.

   How a viewer learns that its directory has changed: by a watch on it (one watcher for the
   whole Filer). A name made, deleted or
   renamed there by any program shows it again, a burst of them once (see `due`).

   An application's !Boot is run before the application is seen: the
   applications of a directory are set up when it has been listed and before its window appears
   or is filled, so their icons are right when it does. */
#define _GNU_SOURCE
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <unistd.h>
#include "filer.h"

/* ---- The options and their presets ------------------------------------------------------------------ */

enum { OPEN_WINDOW, OPEN_REPLACE, OPEN_TAB };
struct settings { bool modern; int open; bool toolbar, status, hidden, thumbnails, single_click, tabs, open_icons; };

/* Whether open directories are drawn open (filer.open-icons), as last taken up: read with the first settings, and again
   only when the option or the style changes (view_option_changed), which is when every icon it alters is drawn again. */
static int open_icons = -1;

/* A switch as it stands: the one set by name if it is on or off, otherwise what the style's preset gives. */
static bool preset(const char *set, bool classic, bool modern, bool is_modern) {
  return !strcmp(set, "on") ? true : !strcmp(set, "off") ? false : is_modern ? modern : classic;
}

/* Every view option as it stands (asked for together: one call). */
static struct settings settings(void) {
  static const char *const names[] = { "desktop.style", "filer.open", "filer.toolbar", "filer.status", "filer.hidden", "filer.thumbnails", "filer.single-click", "windows.tabs", "filer.open-icons" };
  const char *v[COUNT(names)];
  struct settings s;
  memset(&s, 0, sizeof s);
  options(names, COUNT(names), v);
  s.modern = !strcmp(v[0], "Modern");
  s.open = !strcmp(v[1], "window") ? OPEN_WINDOW : !strcmp(v[1], "replace") ? OPEN_REPLACE : !strcmp(v[1], "tab") ? OPEN_TAB : s.modern ? OPEN_REPLACE : OPEN_WINDOW;
  s.toolbar = preset(v[2], false, true, s.modern);
  s.status = preset(v[3], false, true, s.modern);
  s.hidden = preset(v[4], false, false, s.modern);
  s.thumbnails = preset(v[5], false, true, s.modern);
  s.single_click = preset(v[6], false, false, s.modern);
  s.open_icons = preset(v[8], false, true, s.modern);
  if (open_icons < 0) open_icons = s.open_icons;
  /* (Tabs as the window manager has them: on or off as set, in either style; unset, as the style has them.) */
  s.tabs = !strcmp(v[7], "on");
  /* (Without tabs, "tab" is a window.) */
  if (s.open == OPEN_TAB && !s.tabs) s.open = OPEN_WINDOW;
  return s;
}

/* ---- Thumbnails ----------------------------------------------------------------------------------------- */

static const char *const PICTURES[][2] = { { "png", "image/png" }, { "svg", "image/svg+xml" }, { "jpg", "image/jpeg" }, { "jpeg", "image/jpeg" }, { "gif", "image/gif" }, { "webp", "image/webp" } };
/* A picture of at most this size is its own thumbnail (the screen draws it small). A bigger one, up to THUMB_MOST_BYTES,
   is made small by Images (`!RunImage -t`, if that application is there), a few at a time in one run of it, in the
   background: the JPEG files it writes in /tmp are taken into the sprite pool when it ends, and deleted. */
#define THUMB_MAX_BYTES (256 * 1024)
#define THUMB_MOST_BYTES (64 * 1024 * 1024)
#define THUMB_MAKER "/apps/!Images/!RunImage"
#define THUMB_SIDE "256"
#define THUMB_RUN 8
/* At most this many a directory, and this many at a time. */
#define THUMB_LIMIT 400
#define THUMB_BATCH 4

static const char *picture_type(const char *ext) {
  for (size_t i = 0; i < COUNT(PICTURES); i++) if (!strcmp(ext, PICTURES[i][0])) return PICTURES[i][1];
  return NULL;
}

/* The sprite name for a picture's thumbnail, or NULL if it gets none. It starts with the type's
   own sprite and a double underscore ("file_png__1a2b3c4d"): the screen shows the type's icon
   until the thumbnail has been loaded. The hash (32-bit FNV-1a) is of the path, date and size,
   so a changed picture is a new sprite. */
static const char *thumbnail_name(const char *path, const struct entry *e, char ext[16]) {
  ext_of(e->name, ext);
  if (!e->known || !picture_type(ext) || e->directory || e->size == 0) return NULL;
  if (e->size > THUMB_MAX_BYTES && (e->size > THUMB_MOST_BYTES || !strcmp(ext, "svg") || access(THUMB_MAKER, X_OK) != 0)) return NULL;
  uint32_t h = 0x811c9dc5;
  for (const char *c = text("%s|%llu|%llu", path, (unsigned long long)e->mtime_ns, (unsigned long long)e->size); *c; c++) h = (h ^ (unsigned char)*c) * 0x01000193;
  return text("file_%s__%08x", ext, h);
}

/* A picture's file as an SVG sprite that draws it to fit 34 by 34, whatever its shape and type. */
static void thumbnail_sprite(struct buf *svg, const uint8_t *bytes, size_t len, const char *type) {
  static const char digits[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  buf_addf(svg, "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 34 34\" width=\"34\" height=\"34\"><image href=\"data:%s;base64,", type);
  char *coded = grab((len + 2) / 3 * 4 + 1), *at = coded;
  for (size_t i = 0; i < len; i += 3) {
    uint32_t three = (uint32_t)bytes[i] << 16 | (i + 1 < len ? (uint32_t)bytes[i + 1] << 8 : 0) | (i + 2 < len ? bytes[i + 2] : 0);
    *at++ = digits[three >> 18];
    *at++ = digits[(three >> 12) & 63];
    *at++ = i + 1 < len ? digits[(three >> 6) & 63] : '=';
    *at++ = i + 2 < len ? digits[three & 63] : '=';
  }
  buf_addn(svg, coded, (size_t)(at - coded));
  free(coded);
  buf_add(svg, "\" x=\"1\" y=\"1\" width=\"32\" height=\"32\" preserveAspectRatio=\"xMidYMid meet\"/></svg>");
}

bool picture_of(const char *path, const struct entry *e, struct picture *p) {
  const char *sprite = thumbnail_name(path, e, p->ext);
  if (!sprite) return false;
  p->sprite = keep(sprite);
  p->path = keep(path);
  p->big = e->size > THUMB_MAX_BYTES;
  return true;
}

/* A small picture's file, whole, the caller's to free (NULL if it cannot be read). At most THUMB_MAX_BYTES of a regular
   file, checked on the file opened: the name may be a link to a device. */
static uint8_t *small_bytes(const char *path, size_t *len) {
  struct stat st;
  uint8_t *bytes = NULL;
  int fd = open(path, O_RDONLY | O_NONBLOCK);
  if (fd < 0) return NULL;
  *len = 0;
  if (fstat(fd, &st) == 0 && S_ISREG(st.st_mode) && st.st_size > 0 && st.st_size <= THUMB_MAX_BYTES) {
    bytes = grab((size_t)st.st_size);
    for (ssize_t r; *len < (size_t)st.st_size && (r = read(fd, bytes + *len, (size_t)st.st_size - *len)) > 0;) *len += (size_t)r;
    if (*len != (size_t)st.st_size) { free(bytes); bytes = NULL; }
  }
  close(fd);
  return bytes;
}

/* ---- Viewers --------------------------------------------------------------------------------------------- */

enum { LARGE, SMALL, FULL };
static const char *const SORTS[] = { "Name", "Type", "Size", "Date" };
struct viewer {
  struct viewer *next;
  ossys_handle win;
  uint32_t id;
  char *path;
  /* What is shown, in order (the index of an item is its place here). */
  struct entries entries;
  /* The layout, and the one before Details switched to full info. */
  int layout, before;
  bool hidden;
  /* How many names start with a dot (shown or not). */
  int dots;
  /* Set by the Sort button; otherwise Configure's. */
  const char *sort;
  int *selection, selected;
  /* What the toolbar, status and title last sent were, to send only changes; and the settings it was last shown with. */
  char *bar, *status, *title, *help;
  struct settings seen;
  /* The watch on the directory it shows (-1: none), and when it is next to be shown again for a change (0: it is not). */
  int32_t watch;
  char *watched;
  double due_at;
  /* When it was last shown, and how long that took (milliseconds). */
  double shown_at, took;
  /* The pictures of this showing that are still to have thumbnails made. */
  struct picture *pictures;
  int pictures_len, pictures_at, big_at;
};
static struct viewer *viewers;
/* Thumbnails that are in the sprite pool (they stay there: the pool cannot forget, and the names say what they are of),
   and those that could not be made (`drawn` false), so that they are not tried again. */
static struct { char *sprite; bool drawn; } *loaded;
static int loaded_len;

/* The changes that show a directory again: names coming and going, and the directory itself going. Writes to files do not. */
#define WATCHED (OSSYS_FS_CHANGE_KINDS_CREATE | OSSYS_FS_CHANGE_KINDS_DELETE | OSSYS_FS_CHANGE_KINDS_MOVED_FROM | OSSYS_FS_CHANGE_KINDS_MOVED_TO | OSSYS_FS_CHANGE_KINDS_DELETE_SELF | OSSYS_FS_CHANGE_KINDS_MOVE_SELF)
/* A change is shown this long after it (so that a burst is shown once), and a viewer is shown again at most this often, or four times as seldom as it takes to show. */
#define SETTLE_MS 150
#define EVERY_MS 500

static struct viewer *viewer_of(uint32_t id) {
  for (struct viewer *v = viewers; v; v = v->next) if (v->id == id) return v;
  return NULL;
}

/* ---- Open directories ------------------------------------------------------------------------------------- */

/* A directory shown in a viewer (a window or a tab, on any workspace, iconised or not) is drawn open, as RISC OS drew
   it, wherever its icon is: in the viewers of the directory it is in and on the pinboard. The viewers are the list of
   what is open, so nothing else is kept: a directory is open while some viewer's path is its path (as the Filer names
   it: a link to it is another path). When that changes (a viewer opened, closed, or showing another directory) only the
   icons of that one directory are drawn again: the items of the viewers of its parent, from what they hold (nothing is
   listed again), and the pinboard's. Only the plain sprite "directory" becomes "directory_open": an application, an
   icon set and anything with a sprite of its own keep theirs. */

static bool shown_somewhere(const char *path) {
  for (struct viewer *v = viewers; v; v = v->next) if (!strcmp(v->path, path)) return true;
  return false;
}

static bool open_icons_on(void) {
  if (open_icons < 0) settings();
  return open_icons > 0;
}

/* The user's storage mounted at a directory: /home when it is kept in a cloud provider or a host folder, and each further
   folder of Configure's Storage that is mounted now (system.folders: "<path>\t<state>\t<why>"). Read from the options
   when first asked and after either changes. Such a directory's sprite is "directory_mount" (open: "directory_mount_open"). */
static char **mounts, **mount_kinds;
static int mounts_len = -1;

/* Whether a kind is a cloud provider's (Dropbox, Google Drive, OneDrive, an S3-compatible bucket). */
static bool cloud_kind(const char *k, size_t n) {
  return (n == 7 && !strncmp(k, "dropbox", n)) || (n == 6 && !strncmp(k, "gdrive", n)) || (n == 8 && !strncmp(k, "onedrive", n)) || (n == 2 && !strncmp(k, "s3", n));
}

/* The kind of storage a stored folder is ("dropbox", "gdrive", "onedrive", "s3", "folder", "memory" or "ssh"): the second
   field of its line in storage.folders ("<path>\t<kind>\t..."). */
static const char *folder_kind(const char *lines, const char *path) {
  size_t len = strlen(path);
  for (const char *c = lines; *c; c = strchr(c, '\n') ? strchr(c, '\n') + 1 : c + strlen(c)) {
    if (strncmp(c, path, len) || c[len] != '\t') continue;
    const char *k = c + len + 1;
    size_t n = strcspn(k, "\t\n");
    return cloud_kind(k, n) ? (k[0] == 'd' ? "dropbox" : k[0] == 'g' ? "gdrive" : k[0] == 's' ? "s3" : "onedrive") : !strncmp(k, "memory", n) && n == 6 ? "memory"
      : n == 3 && !strncmp(k, "ssh", 3) ? "ssh" : "folder";
  }
  return "folder";
}

static void mounts_read(void) {
  char provider[32] = "memory", state[32] = "";
  mounts_len = 0;
  sscanf(option("system.home"), "%31s %31s", provider, state);
  char *lines = strdup(option("system.folders")), *stored = strdup(option("storage.folders"));
  int most = 2;
  for (const char *c = lines ? lines : ""; *c; c++) most += *c == '\n';
  mounts = regrab(mounts, (size_t)most * sizeof *mounts);
  mount_kinds = regrab(mount_kinds, (size_t)most * sizeof *mount_kinds);
  if (strcmp(provider, "memory") && strcmp(state, "none")) {
    mount_kinds[mounts_len] = keep(cloud_kind(provider, strlen(provider)) ? provider : "folder");
    mounts[mounts_len++] = keep(HOME);
  }
  for (char *line = lines, *next; line && *line; line = next) {
    next = strchr(line, '\n');
    if (next) *next++ = 0;
    char *state_ = strchr(line, '\t');
    if (!state_) continue;
    *state_++ = 0;
    if (!strncmp(state_, "mounted", 7) && (state_[7] == '\t' || !state_[7])) {
      mount_kinds[mounts_len] = keep(folder_kind(stored ? stored : "", line));
      mounts[mounts_len++] = keep(line);
    }
  }
  free(lines);
  free(stored);
}

static int mount_index(const char *path) {
  if (mounts_len < 0) mounts_read();
  for (int i = 0; i < mounts_len; i++) if (!strcmp(mounts[i], path)) return i;
  return -1;
}

static bool mounted_at(const char *path) { return mount_index(path) >= 0; }

/* The kind of storage mounted at the directory, or NULL. */
const char *mount_of(const char *path) {
  int at = mount_index(path);
  return at < 0 ? NULL : mount_kinds[at];
}

const char *view_open_sprite(const char *path, const char *sprite) {
  if (strcmp(sprite, "directory")) return sprite;
  bool open = viewers && open_icons_on() && shown_somewhere(path);
  if (mounted_at(path)) return open ? "directory_mount_open" : "directory_mount";
  return open ? "directory_open" : sprite;
}

/* Whether a directory is one of the further folders of Configure's Storage, connected (not /home itself). */
static bool folder_at(const char *path) { return strcmp(path, HOME) && mounted_at(path); }

/* Disconnects the folder mounted at `path`, as Configure's Storage does: its line in storage.folders,
   "<path>\t<kind>\t<source>\t<rw|ro>\t<name>", is given "\toff" after it, so it stays in the list to be connected again. */
void view_disconnect(const char *path) {
  char *lines = strdup(option("storage.folders"));
  struct buf now = { 0 };
  size_t len = strlen(path);
  for (char *line = lines, *next; line && *line; line = next) {
    next = strchr(line, '\n');
    if (next) *next++ = 0;
    int tabs = 0;
    for (const char *c = line; *c; c++) tabs += *c == '\t';
    bool it = !strncmp(line, path, len) && line[len] == '\t' && tabs < 5;
    buf_addf(&now, "%s%s", now.len ? "\n" : "", line);
    /* (A line with fields left out is given them empty, so that "off" is the sixth.) */
    for (; it && tabs < 4; tabs++) buf_add(&now, "\t");
    if (it) buf_add(&now, "\toff");
  }
  if (now.data) set_option("storage.folders", now.data);
  free(now.data);
  free(lines);
}

static void send_items(struct viewer *v, const struct settings *s, bool collect);
static void chrome(struct viewer *v, const struct settings *s);
static void show(struct viewer *v, struct entries *listed);

/* Whether a list of mounts holds `path` as `kind`. */
static bool mount_listed(char **paths, char **kinds, int len, const char *path, const char *kind) {
  for (int i = 0; i < len; i++) if (!strcmp(paths[i], path) && !strcmp(kinds[i], kind)) return true;
  return false;
}

/* Whether a viewer holds the directory `path` as an item that is drawn open or shut (with NULL, any such directory that is open). */
static bool holds_open(const struct viewer *v, const char *path) {
  const char *name = path ? leaf(path) : NULL;
  if (path && strcmp(v->path, parent(path))) return false;
  for (int i = 0; i < v->entries.len; i++) {
    const struct entry *e = &v->entries.items[i];
    if (!e->directory || strcmp(sprite_for(e), "directory")) continue;
    if (path ? !strcmp(e->name, name) : shown_somewhere(join(v->path, e->name))) return true;
  }
  return false;
}

/* Whether a directory is open may have changed: its icons drawn again. */
static void open_changed(const char *path_) {
  if (!path_ || !strcmp(path_, "/") || !open_icons_on()) return;
  char *path = keep(path_);
  for (struct viewer *v = viewers; v; v = v->next) if (holds_open(v, path)) send_items(v, &v->seen, false);
  pins_open_changed(path);
  free(path);
}

/* What is mounted at a directory has changed (system.home or system.folders): the directories that were mounts or now
   are are drawn again in the viewers holding them, and on the pinboard. Nothing has been drawn if the mounts were
   never read. */
void view_mounts_changed(void) {
  if (mounts_len < 0) return;
  char **was = mounts, **kinds = mount_kinds;
  int was_len = mounts_len;
  mounts = NULL;
  mount_kinds = NULL;
  mounts_len = -1;
  mounts_read();
  bool same = was_len == mounts_len;
  for (int i = 0; same && i < was_len; i++) same = !strcmp(was[i], mounts[i]) && !strcmp(kinds[i], mount_kinds[i]);
  if (!same) {
    /* (Listed again, not only drawn: a folder is mounted at a name its parent did not hold, so it is not among the
       items, and its directory change comes from no watch; one taken away may leave nothing at its name.) */
    for (struct viewer *v = viewers, *next; v; v = next) {
      next = v->next;
      bool touched = false;
      for (int m = 0; m < was_len && !touched; m++)
        touched = !strcmp(parent(was[m]), v->path) && !mount_listed(mounts, mount_kinds, mounts_len, was[m], kinds[m]);
      for (int m = 0; m < mounts_len && !touched; m++)
        touched = !strcmp(parent(mounts[m]), v->path) && !mount_listed(was, kinds, was_len, mounts[m], mount_kinds[m]);
      /* (And one of a directory in a folder taken away, which closes if it is gone.) */
      for (int m = 0; m < was_len && !touched; m++) {
        size_t n = strlen(was[m]);
        touched = strcmp(was[m], HOME) && !strncmp(v->path, was[m], n) && (!v->path[n] || v->path[n] == '/') && !mount_listed(mounts, mount_kinds, mounts_len, was[m], kinds[m]);
      }
      if (touched) show(v, NULL);
    }
    pins_open_changed(NULL);
  }
  for (int i = 0; i < was_len; i++) { free(was[i]); free(kinds[i]); }
  free(was);
  free(kinds);
}

/* A viewer's path has changed (from `was`, to `now`; either may be NULL), the list of viewers already as it is now. */
static void moved(const char *was, const char *now) {
  if (was && (!now || strcmp(was, now)) && !shown_somewhere(was)) open_changed(was);
  if (now && (!was || strcmp(was, now))) {
    int n = 0;
    for (struct viewer *v = viewers; v; v = v->next) n += !strcmp(v->path, now);
    if (n == 1) open_changed(now);
  }
  /* (A tree a program serves: its program is told when its first viewer opens or its last closes.) */
  if (served_any()) served_counted();
}

int view_count_under(const char *dir) {
  size_t len = strlen(dir);
  int n = 0;
  for (struct viewer *v = viewers; v; v = v->next) n += !strncmp(v->path, dir, len) && (v->path[len] == 0 || v->path[len] == '/');
  return n;
}

void view_retitle(void) {
  for (struct viewer *v = viewers; v; v = v->next) chrome(v, &v->seen);
}

void view_option_changed(const char *name) {
  if (strcmp(name, "filer.open-icons") && strcmp(name, "desktop.style")) return;
  int was = open_icons;
  open_icons = -1;
  /* (Never read: nothing has been drawn by it yet.) */
  if (was < 0 || open_icons_on() == (was > 0)) return;
  /* Drawn as it now says: every viewer holding a directory that is open, and the pinboard. */
  for (struct viewer *v = viewers; v; v = v->next) if (holds_open(v, NULL)) send_items(v, &v->seen, false);
  pins_open_changed(NULL);
}

/* The directory's own name: the last part of a path, ignoring trailing slashes ("/" stays "/"). */
static const char *own_name(const char *path) {
  size_t end = strlen(path);
  while (end > 1 && path[end - 1] == '/') end--;
  size_t start = end;
  while (start > 0 && path[start - 1] != '/') start--;
  return end - start ? text("%.*s", (int)(end - start), path + start) : "/";
}

/* What a viewer is called in full: its path, or in a tree a program serves what that program calls the tree. */
static const char *full_name(const struct viewer *v) {
  const char *served = served_any() ? served_title(v->path) : NULL;
  return served ? served : v->path;
}

/* A viewer's title: the name of its directory, or in a tree a program serves the name of what the tree is (an
   archive's own path); the whole path is the window's help. */
static const char *title_for(const struct viewer *v, const struct settings *s) {
  const char *name = own_name(full_name(v));
  return s->thumbnails ? text("%s (Thumbs)", name) : name;
}

static void replace_text(char **kept, const char *now) {
  free(*kept);
  *kept = keep(now);
}

/* ---- Toolbar and status ------------------------------------------------------------------------------ */

/* A toolbar button. By convention the page draws options[0] as the button's picture (a sprite
   name; the label is then its tooltip) and options[1] == "on" as pressed in. */
static ossys_desktop_control_t button(struct buf *sig, const char *name, const char *label, const char *sprite, bool disabled, bool on) {
  const char **drawn = ossys_alloc(2 * sizeof *drawn);
  drawn[0] = sprite;
  drawn[1] = "on";
  buf_addf(sig, "%s%d%d%s|", name, disabled, on, label);
  return (ossys_desktop_control_t){ OSSYS_DESKTOP_CONTROL_KIND_BUTTON, name, label, disabled ? "disabled" : "", { drawn, on ? 2 : 1 } };
}

/* ROX's wording: "13 items (214 hidden)", and for a selection "2 items selected (3K)". */
static const char *status_text(const struct viewer *v) {
  int chosen = 0;
  uint64_t bytes = 0;
  for (int i = 0; i < v->selected; i++) {
    if (v->selection[i] < 0 || v->selection[i] >= v->entries.len) continue;
    const struct entry *e = &v->entries.items[v->selection[i]];
    chosen++;
    if (!e->directory && e->known) bytes += e->size;
  }
  if (chosen > 0) return text("%d item%s selected%s", chosen, chosen == 1 ? "" : "s", bytes > 0 ? text(" (%s)", size_text(bytes)) : "");
  int hidden = v->hidden ? 0 : v->dots;
  return text("%d item%s%s", v->entries.len, v->entries.len == 1 ? "" : "s", hidden > 0 ? text(" (%d hidden)", hidden) : "");
}

static const char *sort_of(const struct viewer *v) {
  if (v->sort) return v->sort;
  const char *set = option("filer.sort");
  return *set ? set : "Name";
}

/* Brings the toolbar, status line and title up to date; only what changed is sent. */
static void chrome(struct viewer *v, const struct settings *s) {
  ossys_desktop_control_t bar[9];
  struct buf sig = { 0 };
  uint32_t n = 0;
  buf_add(&sig, "");
  if (s->toolbar) {
    bar[n++] = button(&sig, "up", "Up to the parent directory", "bar_up", !strcmp(v->path, "/"), false);
    bar[n++] = button(&sig, "home", "Home directory", "bar_home", false, false);
    bar[n++] = button(&sig, "refresh", "Rescan the directory", "bar_refresh", false, false);
    bar[n++] = button(&sig, "larger", "Larger icons", "bar_larger", v->layout == LARGE, false);
    bar[n++] = button(&sig, "smaller", "Smaller icons", "bar_smaller", v->layout == SMALL, false);
    bar[n++] = button(&sig, "details", "Show details", "bar_details", false, v->layout == FULL);
    bar[n++] = button(&sig, "sort", text("Sort by %s (click for the next)", sort_of(v)), "bar_sort", false, false);
    bar[n++] = button(&sig, "hidden", "Show hidden files", "bar_hidden", false, v->hidden);
    bar[n++] = button(&sig, "help", "Help", "bar_help", false, false);
  }
  if (strcmp(sig.data, v->bar)) { replace_text(&v->bar, sig.data); ossys_desktop_window_set_toolbar(v->win, (ossys_desktop_control_list_t){ bar, n }); }
  free(sig.data);
  const char *status = s->status ? status_text(v) : "";
  if (strcmp(status, v->status)) { replace_text(&v->status, status); ossys_desktop_window_set_status(v->win, status); }
  const char *title = title_for(v, s);
  if (strcmp(title, v->title)) { replace_text(&v->title, title); ossys_desktop_window_set_title(v->win, title); }
  const char *help = full_name(v);
  if (!v->help || strcmp(help, v->help)) { replace_text(&v->help, help); ossys_desktop_window_set_help(v->win, help); }
}

/* ---- Watching what viewers show ------------------------------------------------------------------------- */

static ossys_handle watcher;
ossys_handle view_watcher(void) { return watcher; }

static void untrack(struct viewer *v) {
  v->due_at = 0;
  if (!v->watched) return;
  int32_t was = v->watch;
  free(v->watched);
  v->watched = NULL;
  v->watch = -1;
  /* (Two viewers of one directory share its watch.) */
  for (struct viewer *other = viewers; other; other = other->next) if (other->watched && other->watch == was) return;
  ossys_fs_descriptor_remove_watch(watcher, was, NULL);
}

/* Watches the directory a viewer shows (if it has moved on, the one it showed is let go). */
static void track(struct viewer *v) {
  if (v->watched && !strcmp(v->watched, v->path)) return;
  untrack(v);
  if (!watcher && ossys_fs_fileswitch_watcher(fs, &watcher) != 0) { watcher = 0; return; }
  if (ossys_fs_descriptor_add_watch(watcher, rel(v->path), WATCHED, OSSYS_FS_WATCH_OPTIONS_ONLY_DIR, &v->watch, NULL) != 0) { v->watch = -1; return; }
  v->watched = keep(v->path);
}

/* A viewer is to be shown again. Not at once: SETTLE_MS later, so that a burst of changes (tar
   unpacking, a clone) is shown once, and no sooner than EVERY_MS (or four times what showing it
   took) after it was last shown. Any showing in between (a refresh after the Filer's own work,
   F5) takes its place. */
static void due(struct viewer *v) {
  if (v->due_at) return;
  double now = now_ms(), often = v->shown_at + (4 * v->took > EVERY_MS ? 4 * v->took : EVERY_MS) - now;
  v->due_at = now + (often > SETTLE_MS ? often : SETTLE_MS);
}

/* Changes from the watcher: each marks the viewers it is about as due to be shown again (all of them, if some were lost). */
void view_changes(void) {
  ossys_fs_change_list_t changes = { NULL, 0 };
  if (!watcher || ossys_fs_descriptor_take_changes(watcher, 1 << 16, false, &changes, NULL) != 0) return;
  for (uint32_t i = 0; i < changes.len; i++) {
    const ossys_fs_change_t *c = &changes.items[i];
    for (struct viewer *v = viewers; v; v = v->next) {
      if (c->watch != -1 && !(v->watched && v->watch == c->watch)) continue;
      due(v);
      /* (The directory has gone, or its watch ended: showing it again closes it, or watches it afresh.) */
      if (c->watch != -1 && (c->kinds & OSSYS_FS_CHANGE_KINDS_IGNORED)) { free(v->watched); v->watched = NULL; v->watch = -1; }
    }
  }
}

double view_due(void) {
  double first = -1;
  for (struct viewer *v = viewers; v; v = v->next) if (v->due_at && (first < 0 || v->due_at < first)) first = v->due_at;
  return first;
}

/* ---- Copy, cut and paste -------------------------------------------------------------------------------- */

/* What Copy or Cut (Ctrl-C, Ctrl-X, or the menu) put on the Filer's own clipboard: whole paths, a line each, all
   from one directory, and whether a paste is to move them. The same text is put on the desktop's clipboard, so a
   Terminal or Edit pastes the paths; a paste in a viewer pastes the files only while the desktop's clipboard still
   holds exactly that text (text someone else put there is not files, and pastes nothing). Items cut are shown
   dimmed until they are pasted or the cut is dropped: by Escape in a viewer, another copy or cut, or anyone else
   setting the clipboard (watched only while a cut waits). */
static struct { char *paths, *dir; bool cut; ossys_handle watch; } clip;

/* Whether a path is one of the lines of `lines`. */
static bool in_lines(const char *lines, const char *path) {
  size_t n = strlen(path);
  for (const char *at = lines; at && *at; at = strchr(at, '\n') ? strchr(at, '\n') + 1 : NULL)
    if (!strncmp(at, path, n) && (at[n] == '\n' || !at[n])) return true;
  return false;
}

static bool clip_cut_of(const char *dir, const char *path) { return clip.cut && !strcmp(dir, clip.dir) && in_lines(clip.paths, path); }

/* The Filer's clipboard replaced (NULL: emptied). With `reshow`, the directories whose items are dimmed, or no
   longer, are shown again. */
static void clip_set(const char *paths, const char *dir, bool cut, bool reshow) {
  char *was = clip.cut ? keep(clip.dir) : NULL;
  free(clip.paths);
  free(clip.dir);
  clip.paths = paths ? keep(paths) : NULL;
  clip.dir = paths ? keep(dir) : NULL;
  clip.cut = cut && paths;
  if (clip.cut && !clip.watch && ossys_desktop_wimp_watch_clipboard(ossys_wimp(), &clip.watch, NULL) != 0) clip.watch = 0;
  if (!clip.cut && clip.watch) { ossys_drop(clip.watch); clip.watch = 0; }
  if (reshow && was) view_changed(was);
  if (reshow && clip.cut && (!was || strcmp(was, clip.dir))) view_changed(clip.dir);
  free(was);
}

void view_clipboard_changed(void) { if (clip.cut) clip_set(NULL, NULL, false, true); }

/* Copy or Cut of the items named in `dir`. Nothing chosen, nothing changes. */
static void clip_take(const char *dir, const char *const names[], int n, bool cut) {
  struct buf list = { 0 };
  buf_add(&list, "");
  for (int i = 0; i < n; i++) buf_addf(&list, "%s%s", list.len ? "\n" : "", join(dir, names[i]));
  if (list.len) {
    ossys_desktop_wimp_set_clipboard(ossys_wimp(), list.data);
    clip_set(list.data, dir, cut, true);
  }
  free(list.data);
}

/* Whether there is something to paste: the Filer's list, still on the desktop's clipboard. */
static bool clip_ready(void) {
  const char *now = NULL;
  return clip.paths && ossys_desktop_wimp_get_clipboard(ossys_wimp(), &now) == 0 && now && !strcmp(now, clip.paths);
}

/* Paste into a directory: a copy copies (beside the original under a name of its own, if pasted where it came
   from); a cut moves, once (what comes from the user's computer is copied, as a drop copies it). */
static void clip_paste(const char *dir) {
  if (!clip_ready()) return;
  char *paths = keep(clip.paths), *into = keep(dir);
  bool move = clip.cut && strncmp(paths, HOST "/", strlen(HOST) + 1);
  /* (A cut is used up by its paste: forgotten first, so the moves show the items undimmed where they went and gone where they were.) */
  if (clip.cut) clip_set(NULL, NULL, false, false);
  transfer_pasted(paths, into, move);
  free(paths);
  free(into);
}

/* ---- Showing a directory -------------------------------------------------------------------------------- */

static void pictures_free(struct viewer *v) {
  for (int i = 0; i < v->pictures_len; i++) { free(v->pictures[i].sprite); free(v->pictures[i].path); }
  free(v->pictures);
  v->pictures = NULL;
  v->pictures_len = v->pictures_at = v->big_at = 0;
}

static void viewer_free(struct viewer *gone, bool close) {
  for (struct viewer **at = &viewers; *at; at = &(*at)->next) if (*at == gone) { *at = gone->next; break; }
  untrack(gone);
  moved(gone->path, NULL);
  if (close) ossys_desktop_window_close(gone->win);
  ossys_drop(gone->win);
  pictures_free(gone);
  entries_free(&gone->entries);
  free(gone->selection);
  free(gone->path);
  free(gone->bar);
  free(gone->status);
  free(gone->title);
  free(gone);
}

/* How a viewer's items are set out: directories first, then by name, type, size or date. */
static const char *sorting;
static bool backwards;
static int in_order(const void *a, const void *b) {
  const struct entry *x = a, *y = b;
  if (x->directory != y->directory) return (int)y->directory - (int)x->directory;
  int by = 0;
  if (!strcmp(sorting, "Type")) by = strcmp(type_of(x->name, x->mode), type_of(y->name, y->mode));
  else if (!strcmp(sorting, "Size")) by = x->size < y->size ? -1 : x->size > y->size;
  else if (!strcmp(sorting, "Date")) by = x->mtime_ns < y->mtime_ns ? -1 : x->mtime_ns > y->mtime_ns;
  if (!by) by = strcmp(x->name, y->name);
  return backwards ? -by : by;
}

/* Whether a viewer has been shown while the start's set-up went on, without its applications set up. */
static bool shown_early;

/* Shows a viewer's directory again (with `listed`, what it holds, if that has just been read).
   A directory that has gone closes its viewer. */
static void show(struct viewer *v, struct entries *listed) {
  static const char *const names[] = { "filer.sort", "filer.reverse" };
  const char *set[2];
  struct entries all;
  double began = now_ms();
  v->due_at = 0;
  if (listed) { all = *listed; *listed = (struct entries){ NULL, 0 }; }
  else if (!list_all(v->path, &all, true)) { viewer_free(v, true); return; }
  track(v);
  struct settings s = settings();
  v->dots = 0;
  int shown = 0;
  for (int i = 0; i < all.len; i++) {
    bool dot = all.items[i].name[0] == '.';
    v->dots += dot;
    if (dot && !v->hidden) free(all.items[i].name);
    else all.items[shown++] = all.items[i];
  }
  all.len = shown;
  /* Applications are set up before they are seen: their icons are right when the window shows them. (While the start's
     set-up goes on, not yet, which would change the order they are set up in: view_set_up shows the viewer again.) */
  if (setup_pending()) shown_early = true;
  else boot_apps_in(v->path, &all);
  use_zone();
  /* Set out as Configure's Filer pane says. */
  options(names, 2, set);
  sorting = v->sort ? v->sort : set[0];
  backwards = !strcmp(set[1], "on");
  qsort(all.items, (size_t)all.len, sizeof *all.items, in_order);
  /* The same names in the same order keep the selection, as the screen keeps it for the same items (replace() has none). */
  bool same = all.len == v->entries.len;
  for (int i = 0; same && i < all.len; i++) same = !strcmp(all.items[i].name, v->entries.items[i].name);
  entries_free(&v->entries);
  v->entries = all;
  if (!same) v->selected = 0;
  for (int i = 0; i < all.len; i++) note_script(&all.items[i], join(v->path, all.items[i].name));
  /* (The toolbar and the path before the items: the page sizes a new viewer by them, before it is filled.) */
  chrome(v, &s);
  send_items(v, &s, true);
  v->seen = s;
  v->shown_at = now_ms();
  v->took = v->shown_at - began;
}

/* Sends a viewer's items from what it holds (nothing is listed). With `collect`, the pictures whose thumbnails are to be
   made are noted afresh. */
static void send_items(struct viewer *v, const struct settings *s, bool collect) {
  if (collect) pictures_free(v);
  int thumbs = 0;
  ossys_desktop_item_t *items = ossys_alloc((size_t)v->entries.len * sizeof *items);
  for (int i = 0; i < v->entries.len; i++) {
    struct entry *e = &v->entries.items[i];
    const char *path = join(v->path, e->name);
    const char *sprite = view_open_sprite(path, sprite_at(path, e));
    char ext[16];
    /* A picture gets the name its thumbnail will have; until then the screen shows the type's icon. */
    const char *thumb = s->thumbnails && thumbs < THUMB_LIMIT ? thumbnail_name(path, e, ext) : NULL;
    if (thumb) {
      sprite = thumb;
      thumbs++;
      if (collect) {
        v->pictures = regrab(v->pictures, (size_t)(v->pictures_len + 1) * sizeof *v->pictures);
        struct picture *p = &v->pictures[v->pictures_len++];
        p->sprite = keep(thumb);
        p->path = keep(path);
        memcpy(p->ext, ext, sizeof p->ext);
        p->big = e->size > THUMB_MAX_BYTES;
      }
    }
    /* (A link is marked: the sprite's name, a tab, and the emblem the screen is to put on it.) */
    /* (A cut item is dimmed: the emblem "cut".) */
    bool cut = clip_cut_of(v->path, path);
    /* (A directory where storage is mounted says of which kind, for interactive help.) */
    const char *mount = e->directory ? mount_of(path) : NULL;
    if (e->link || cut || mount) sprite = text("%s%s%s%s%s", sprite, e->link ? "\tlink" : "", cut ? "\tcut" : "", mount ? "\tmount:" : "", mount ? mount : "");
    items[i] = (ossys_desktop_item_t){ shown_name(e->name), sprite, path, describe(e), 0, 0 };
  }
  ossys_desktop_window_set_items(v->win, (ossys_desktop_item_list_t){ items, (uint32_t)v->entries.len });
}

void view_show_due(void) {
  double now = now_ms();
  for (struct viewer *v = viewers; v; v = v ? v->next : viewers) {
    if (!v->due_at || v->due_at > now) continue;
    show(v, NULL);
    /* (It may have closed: begin again.) */
    v = NULL;
  }
}

enum thumbnail thumbnail_state(const char *sprite) {
  for (int i = 0; i < loaded_len; i++) if (!strcmp(loaded[i].sprite, sprite)) return loaded[i].drawn ? THUMB_DRAWN : THUMB_FAILED;
  return THUMB_NONE;
}
static bool is_loaded(const char *sprite) { return thumbnail_state(sprite) != THUMB_NONE; }

/* The run of Images that is making thumbnails of big pictures, if one is (pid 0: none): their sprites and the files
   it is to write. */
static struct { uint32_t pid; int n; char *sprite[THUMB_RUN], *file[THUMB_RUN]; } making;

static void note_loaded(const char *sprite, bool drawn) {
  loaded = regrab(loaded, (size_t)(loaded_len + 1) * sizeof *loaded);
  loaded[loaded_len].sprite = keep(sprite);
  loaded[loaded_len++].drawn = drawn;
}

bool view_has_work(void) {
  if (chooser_has_work()) return true;
  for (struct viewer *v = viewers; v; v = v->next)
    if (v->pictures_at < v->pictures_len || (!making.pid && v->big_at < v->pictures_len)) return true;
  return false;
}

/* Starts Images on some big pictures. */
static void make_these(const struct picture *const these[], int n) {
  static unsigned count;
  const char *argv[3 + THUMB_RUN * 2];
  uint32_t argc = 0;
  argv[argc++] = THUMB_MAKER;
  argv[argc++] = "-t";
  argv[argc++] = THUMB_SIDE;
  for (making.n = 0; making.n < n;) {
    const struct picture *p = these[making.n];
    making.sprite[making.n] = keep(p->sprite);
    making.file[making.n] = keep(text("%s/thumb-%u.jpg", scratch(), ++count));
    argv[argc++] = p->path;
    argv[argc++] = making.file[making.n++];
  }
  /* (At most THUMB_RUN small JPEGs at a time, taken away as they are read: /run holds 16 MiB.) */
  making.pid = start_quietly(argv, argc, "Images");
  /* (It could not be started: these are given up, as when it cannot read one.) */
  if (!making.pid) view_thumbnails_made(0);
}

/* The next few big pictures of a viewer that are not yet thumbnails. */
static void make_big(struct viewer *v) {
  const struct picture *these[THUMB_RUN];
  int n = 0;
  while (n < THUMB_RUN && v->big_at < v->pictures_len) {
    const struct picture *p = &v->pictures[v->big_at++];
    if (p->big && !is_loaded(p->sprite)) these[n++] = p;
  }
  if (n) make_these(these, n);
}

bool thumbnails_busy(void) { return making.pid != 0; }
void thumbnail_make(const struct picture *p) { make_these(&p, 1); }

/* The run of Images ended (the Filer's reap says): what it made becomes sprites. A picture it did not make is counted
   loaded all the same, so that it is not tried at each showing. */
void view_thumbnails_made(uint32_t pid) {
  if (pid != making.pid) return;
  for (int i = 0; i < making.n; i++) {
    bool drawn = false;
    size_t len;
    uint8_t *bytes = small_bytes(making.file[i], &len);
    if (bytes) {
      struct buf made = { 0 };
      thumbnail_sprite(&made, bytes, len, "image/jpeg");
      struct sprite ready = { making.sprite[i], (const uint8_t *)made.data, made.len };
      drawn = add_sprites(&ready, 1);
      free(made.data);
      free(bytes);
    }
    unlink(making.file[i]);
    note_loaded(making.sprite[i], drawn);
    free(making.sprite[i]);
    free(making.file[i]);
  }
  making.pid = 0;
  making.n = 0;
}

bool thumbnail_small(const struct picture *p) {
  size_t len;
  bool drawn = false;
  uint8_t *bytes = small_bytes(p->path, &len);
  if (!bytes) return false;
  /* (A viewer does not look: a damaged picture there is only an empty place. Here one the screen cannot draw is none.) */
  ossys_desktop_pixels_t seen;
  if (ossys_desktop_wimp_rasterise(ossys_wimp(), (ossys_bytes){ bytes, (uint32_t)len }, picture_type(p->ext), 8, 8, &seen, NULL) != 0) seen.data.len = 0;
  /* (Nor one of which nothing is seen: a file cut short after its first bytes.) */
  bool any = false;
  for (uint32_t i = 3; i < seen.data.len && !any; i += 4) any = seen.data.data[i] != 0;
  if (any) {
    drawn = thumbnail_state(p->sprite) == THUMB_DRAWN;
    if (!drawn) {
      struct buf made = { 0 };
      thumbnail_sprite(&made, bytes, len, picture_type(p->ext));
      struct sprite ready = { p->sprite, (const uint8_t *)made.data, made.len };
      drawn = add_sprites(&ready, 1);
      if (drawn) note_loaded(p->sprite, true);
      free(made.data);
    }
  }
  free(bytes);
  return drawn;
}

/* Makes a few of a viewer's thumbnails, after the listing is up. A viewer that moves on forgets the rest. */
void view_work(void) {
  if (chooser_has_work()) { chooser_work(); return; }
  struct viewer *v = viewers;
  while (v && v->pictures_at >= v->pictures_len && (making.pid || v->big_at >= v->pictures_len)) v = v->next;
  if (!v) return;
  if (v->pictures_at >= v->pictures_len) { make_big(v); return; }
  struct sprite ready[THUMB_BATCH];
  struct buf made[THUMB_BATCH];
  int n = 0;
  while (n < THUMB_BATCH && v->pictures_at < v->pictures_len) {
    const struct picture *p = &v->pictures[v->pictures_at++];
    size_t len;
    if (p->big || is_loaded(p->sprite)) continue;
    uint8_t *bytes = small_bytes(p->path, &len);
    if (!bytes) continue;
    made[n] = (struct buf){ 0 };
    thumbnail_sprite(&made[n], bytes, len, picture_type(p->ext));
    ready[n] = (struct sprite){ p->sprite, (const uint8_t *)made[n].data, made[n].len };
    n++;
    free(bytes);
  }
  if (n > 0 && add_sprites(ready, n))
    for (int i = 0; i < n; i++) note_loaded(ready[i].name, true);
  for (int i = 0; i < n; i++) free(made[i].data);
}

/* Viewers were shown while the start's set-up went on: shown again now, their applications set up. */
void view_set_up(void) {
  if (!shown_early) return;
  shown_early = false;
  for (struct viewer *v = viewers, *next; v; v = next) {
    next = v->next;
    show(v, NULL);
  }
}

/* Shows a directory again, in every viewer open on it. */
void view_changed(const char *path_) {
  char *path = keep(path_);
  for (struct viewer *v = viewers, *next; v; v = next) {
    next = v->next;
    if (!strcmp(v->path, path)) show(v, NULL);
  }
  free(path);
}

/* ---- Opening ------------------------------------------------------------------------------------------- */

/* A viewer's window, in the layout Configure's Filer pane names; with `tab_of`, as a new tab of that viewer's window. */
static void open_window(const char *path, const struct viewer *tab_of) {
  struct entries all;
  if (!list_all(path, &all, true)) return;
  /* (Before the window appears, so that its icons are right when it does; or once the start's set-up is done, as in show.) */
  if (setup_pending()) shown_early = true;
  else boot_apps_in(path, &all);
  struct settings s = settings();
  struct viewer *v = grab(sizeof *v);
  memset(v, 0, sizeof *v);
  v->path = keep(path);
  v->title = keep(title_for(v, &s));
  if (ossys_desktop_wimp_create_icons(ossys_wimp(), v->title, &v->win, NULL) != 0) { free(v->path); free(v->title); free(v); entries_free(&all); return; }
  /* (At once, before it is filled: it is seen in its frame, not as a window first.) */
  if (tab_of) ossys_desktop_window_group_with(v->win, tab_of->id, NULL);
  /* Whoever drags something here is told the directory: that is how a save box learns where to save. */
  ossys_desktop_window_set_data(v->win, path);
  /* The menu button on the close icon comes here (CLOSE_MENU), not to the window manager. */
  ossys_desktop_window_set_menu_close(v->win, true);
  const char *display = option("filer.display");
  v->layout = !strcmp(display, "Small icons") ? SMALL : !strcmp(display, "Full info") ? FULL : LARGE;
  if (v->layout != LARGE) ossys_desktop_window_set_layout(v->win, v->layout == SMALL ? OSSYS_DESKTOP_LAYOUT_SMALL : OSSYS_DESKTOP_LAYOUT_FULL);
  ossys_desktop_window_id(v->win, &v->id);
  v->before = LARGE;
  v->hidden = s.hidden;
  v->bar = keep("");
  v->status = keep("");
  v->watch = -1;
  v->next = viewers;
  viewers = v;
  show(v, &all);
  /* (Shown, and so drawn open where it is seen; show() may have closed it again, when the directory went.) */
  if (viewer_of(v->id) == v) moved(NULL, v->path);
}

void view_open(const char *path) { open_window(path, NULL); }

/* A directory shown in the window it was asked for in, in place of what that held. */
static void replace(struct viewer *v, const char *path) {
  struct entries all;
  if (!list_all(path, &all, true)) return;
  char *was = keep(v->path);
  uint32_t id = v->id;
  replace_text(&v->path, path);
  v->selected = 0;
  ossys_desktop_window_set_data(v->win, v->path);
  show(v, &all);
  moved(was, viewer_of(id) == v ? v->path : NULL);
  free(was);
}

/* Shows a directory. `how`: HOW_OPEN is a plain open, which is what `filer.open` says (a window
   of its own, this window's contents replaced, or a tab); the others are asked for. Replacing
   needs a viewer to replace: from the icon bar or the pinboard it is a window. A tab is a viewer
   of its own, which the window manager puts in the frame of the window it was opened from;
   without tabs (windows.tabs off, or unset in Classic), or with no viewer to open it
   from, it is a window. */
void view_show_directory(const char *path_, uint32_t from, enum how how) {
  char *path = keep(path_);
  struct viewer *v = from ? viewer_of(from) : NULL;
  struct settings s = settings();
  int mode = how == HOW_OPEN ? s.open : how == HOW_WINDOW ? OPEN_WINDOW : OPEN_TAB;
  if (mode == OPEN_REPLACE && v) replace(v, path);
  else open_window(path, mode == OPEN_TAB && s.tabs ? v : NULL);
  free(path);
}

/* ---- The menu ------------------------------------------------------------------------------------------- */

/* The Filer menu, set out as RISC OS set it out: Display, the file or selection, Select all, ... */
static void viewer_menu(struct viewer *v, const struct entry *entry) {
  static const char *const LAYOUTS[] = { "Large icons", "Small icons", "Full info" };
  struct settings s = settings();
  struct menu_for subject = { .viewer = v->id, .dir = keep(v->path) };
  int chosen = 0;
  for (int i = 0; i < v->selected; i++) if (v->selection[i] >= 0 && v->selection[i] < v->entries.len) chosen++;
  bool several = chosen > 1;
  if (entry) { subject.has_entry = true; subject.entry = entry_copy(entry); }
  subject.chosen.items = grab((size_t)(chosen + 1) * sizeof *subject.chosen.items);
  if (several) {
    for (int i = 0; i < v->selected; i++)
      if (v->selection[i] >= 0 && v->selection[i] < v->entries.len) subject.chosen.items[subject.chosen.len++] = entry_copy(&v->entries.items[v->selection[i]]);
  } else if (entry) subject.chosen.items[subject.chosen.len++] = entry_copy(entry);
  /* (One item selected and the menu asked for over none: Copy and Cut are of the selected one.) */
  else for (int i = 0; i < v->selected; i++)
    if (v->selection[i] >= 0 && v->selection[i] < v->entries.len) { subject.chosen.items[subject.chosen.len++] = entry_copy(&v->entries.items[v->selection[i]]); break; }
  menu_begin();
  menu_add(-1, "Display", NOTHING, 0, NULL);
  int display = menu_last();
  /* The layout in use is ticked. */
  for (int i = 0; i < 3; i++) menu_add(display, LAYOUTS[i], LAYOUT, i, NULL)->ticked = v->layout == i;
  /* Named for what it is, as RISC OS named it. */
  if (several) menu_add(-1, "Selection", NOTHING, 0, NULL);
  else if (entry) menu_add(-1, text("%s '%s'", is_app(entry) ? "App." : entry->directory ? "Dir." : "File", entry->name), NOTHING, 0, NULL);
  else menu_add(-1, "File ''", NOTHING, 0, NULL)->disabled = true;
  if (several || entry) {
    int under = menu_last();
    /* Where a directory can be opened other than by a plain open. Only tabs offer a tab; a
       window of its own is offered wherever a plain open does something else. */
    if (entry && entry->directory && !several) {
      const char *path = join(v->path, entry->name);
      if (s.open != OPEN_WINDOW) menu_add(under, "Open in new window", SHOW_DIR, HOW_WINDOW, path);
      if (s.tabs) menu_add(under, "Open in new tab", SHOW_DIR, HOW_TAB, path);
      if (folder_at(path)) menu_add(under, "Disconnect", DISCONNECT, 0, path);
    }
    item_menu(under, &subject);
  }
  menu_add(-1, "Select all", SELECT_ALL, 1, NULL)->keys = "^A";
  menu_add(-1, "Clear selection", SELECT_ALL, 0, NULL)->keys = "^Z";
  /* The clipboard, for files: what is chosen copied or cut, and pasted here (greyed with nothing to paste). */
  ossys_desktop_menu_entry_t *copy = menu_add(-1, "Copy", CLIP_COPY, 0, NULL), *cut = NULL, *paste = NULL;
  copy->keys = "^C";
  copy->disabled = subject.chosen.len == 0;
  cut = menu_add(-1, "Cut", CLIP_CUT, 0, NULL);
  cut->keys = "^X";
  cut->disabled = subject.chosen.len == 0;
  paste = menu_add(-1, "Paste", CLIP_PASTE, 0, NULL);
  paste->keys = "^V";
  paste->disabled = !clip_ready();
  paste->separator = true;
  menu_add(-1, "Options", NOTHING, 0, NULL);
  int options_ = menu_last();
  menu_add(options_, "Confirm deletes", TOGGLE_OPTION, 0, "filer.confirm-deletes")->ticked = option_on("filer.confirm-deletes");
  /* Verbose shows each file operation's window at once, and leaves it up to say what was done. */
  menu_add(options_, "Verbose", TOGGLE_OPTION, 0, "filer.verbose")->ticked = option_on("filer.verbose");
  /* Force replaces a name already taken where files are copied or moved, without asking (as RISC OS's Filer's Force). */
  menu_add(options_, "Force", TOGGLE_OPTION, 0, "filer.force")->ticked = option_on("filer.force");
  menu_add(options_, "Show hidden files", TOGGLE_HIDDEN, 0, NULL)->ticked = v->hidden;
  /* What is typed is looked for by name, here and below, in Find's window (which also searches contents). */
  menu_field(-1, "Find", "", NULL, FIND);
  /* Save boxes, as Copy has: Return or OK makes the file or directory here under the name typed;
     its icon dragged to a viewer, or onto a directory in one, makes it there (the screen then gives the path). */
  menu_field(-1, "New file", "Untitled", "New file\tfile_txt", NEW_FILE);
  menu_field(-1, "New directory", "Directory", "New directory\tdirectory", NEW_DIRECTORY);
  /* From the user's own computer, by the browser's chooser: what is chosen is copied here. */
  menu_add(-1, "Upload", NOTHING, 0, NULL);
  int upload = menu_last();
  menu_add(upload, "Files...", UPLOAD, 0, v->path);
  menu_add(upload, "Folder...", UPLOAD, 1, v->path);
  /* Storage of the user's mounted in this directory: Configure's Add a folder window. */
  menu_add(-1, "Mount...", MOUNT, 0, v->path);
  menu_add(-1, "Open parent", SHOW_DIR, HOW_OPEN, parent(v->path))->disabled = !strcmp(v->path, "/");
  /* The directory under the pointer if it is one, otherwise the one shown (so for a file, the one containing it). */
  menu_add(-1, "Open terminal here", TERMINAL, 0, entry && entry->directory && !several ? join(v->path, entry->name) : v->path)->keys = "F4";
  menu_add(-1, "Refresh", REFRESH, 0, NULL)->keys = "F5";
  menu_show("Filer", &subject);
}

static void set_layout(struct viewer *v, int layout) {
  if (layout == FULL && v->layout != FULL) v->before = v->layout;
  v->layout = layout;
  ossys_desktop_window_set_layout(v->win, layout == SMALL ? OSSYS_DESKTOP_LAYOUT_SMALL : layout == FULL ? OSSYS_DESKTOP_LAYOUT_FULL : OSSYS_DESKTOP_LAYOUT_LARGE);
  struct settings s = settings();
  chrome(v, &s);
}

void view_choice(const struct choice *c, const struct menu_for *subject, const char *typed) {
  struct viewer *v = viewer_of(subject->viewer);
  const char *dir = subject->dir ? subject->dir : HOME;
  switch (c->what) {
    case LAYOUT: if (v) set_layout(v, c->a); break;
    case SELECT_ALL: if (v) ossys_desktop_window_select_all(v->win, c->a != 0); break;
    case CLIP_COPY: case CLIP_CUT: {
      const char **names = grab((size_t)(subject->chosen.len + 1) * sizeof *names);
      for (int i = 0; i < subject->chosen.len; i++) names[i] = subject->chosen.items[i].name;
      clip_take(dir, names, subject->chosen.len, c->what == CLIP_CUT);
      free(names);
      break;
    }
    case CLIP_PASTE: clip_paste(dir); break;
    case TOGGLE_OPTION: set_option(c->s, option_on(c->s) ? "off" : "on"); break;
    case TOGGLE_HIDDEN: if (v) { v->hidden = !v->hidden; show(v, NULL); } break;
    case REFRESH: view_changed(dir); break;
    case MOUNT: mount_in(c->s ? c->s : dir); break;
    case UPLOAD: upload(c->s ? c->s : dir, c->a != 0); break;
    case FIND: {
      /* Find (/apps/Utilities/!Find) searches this directory and below, by name or by contents, in a window of its
         own: started on the directory, with what was typed (if anything) to find by name at once. */
      const char *argv[] = { "/apps/Utilities/!Find/!Run", dir, typed };
      start_program(argv, *typed ? 3 : 2, dir);
      break;
    }
    case NEW_FILE: case NEW_DIRECTORY: {
      bool file = c->what == NEW_FILE;
      if (!*typed || typed[strlen(typed) - 1] == '/') { message(text("'%s' is not a name a %s can have.", typed, file ? "file" : "directory")); break; }
      const char *path = *typed == '/' ? typed : join(dir, typed);
      /* (A file only if nothing has the name: a new file never empties one that is there.) */
      int fd = file ? open(path, O_WRONLY | O_CREAT | O_EXCL, 0644) : mkdir(path, 0755);
      int failed = fd < 0 ? errno : 0;
      if (file && fd >= 0) close(fd);
      view_changed(parent(path));
      if (failed) complain(text("Could not make '%s'", leaf(typed)), failed);
      break;
    }
    default: break;
  }
}

/* What a click on one of the toolbar's buttons does. */
static void pressed(struct viewer *v, const char *name) {
  if (!strcmp(name, "up")) view_show_directory(parent(v->path), v->id, HOW_OPEN);
  else if (!strcmp(name, "home")) view_show_directory(HOME, v->id, HOW_OPEN);
  else if (!strcmp(name, "refresh")) view_changed(v->path);
  else if (!strcmp(name, "larger")) set_layout(v, LARGE);
  else if (!strcmp(name, "smaller")) set_layout(v, SMALL);
  else if (!strcmp(name, "details")) set_layout(v, v->layout == FULL ? v->before : FULL);
  else if (!strcmp(name, "sort")) {
    const char *now = sort_of(v);
    size_t at = 0;
    while (at < COUNT(SORTS) && strcmp(SORTS[at], now)) at++;
    v->sort = SORTS[(at + 1) % COUNT(SORTS)];
    show(v, NULL);
  } else if (!strcmp(name, "hidden")) { v->hidden = !v->hidden; show(v, NULL); }
  else if (!strcmp(name, "help")) {
    /* Interactive help is an application: the Filer starts it if the system has it. */
    if (access(APPS "/!Help", F_OK) == 0) run_app(APPS "/!Help");
    else message("Hold the pointer over a button to see what it does. The menu button gives the menu.");
  }
}

/* ---- Events ---------------------------------------------------------------------------------------------- */

/* Notes that a window was closed. */
void view_closed(uint32_t id) {
  struct viewer *v = viewer_of(id);
  if (v) viewer_free(v, false);
}

/* The selection, as it arrives with a click or the menu button: the items' places, with commas between. */
static void select_from(struct viewer *v, const char *places) {
  v->selected = 0;
  for (const char *at = places; *at;) {
    char *end;
    long i = strtol(at, &end, 10);
    if (end == at) break;
    v->selection = regrab(v->selection, (size_t)(v->selected + 1) * sizeof *v->selection);
    v->selection[v->selected++] = (int)i;
    at = *end == ',' ? end + 1 : end;
  }
}

bool view_handle(const event_t *e) {
  struct viewer *v = viewer_of(e->target);
  if (!v) return false;
  const struct entry *entry = e->index >= 0 && e->index < v->entries.len ? &v->entries.items[e->index] : NULL;
  switch (e->kind) {
    case EVENT(FORM_BUTTON): pressed(v, e->text); break;
    case EVENT(KEY_PRESS):
      if (!strcmp(e->text, "F5")) view_changed(v->path);
      else if (!strcmp(e->text, "F4")) terminal_here(v->path);
      /* New tab (Alt-T, and Ctrl-T in full screen, which the page sends as Alt-T): this directory again, in a tab of
         this window (a window of its own without tabs, as Open in new tab would be; the page sends it only with tabs). */
      else if (!strcmp(e->text, "Alt+t")) view_show_directory(v->path, v->id, HOW_TAB);
      else if (!strcmp(e->text, "Ctrl+c") || !strcmp(e->text, "Ctrl+x")) {
        /* The selection (the page has told it with every change). */
        const char **names = grab((size_t)(v->selected + 1) * sizeof *names);
        int n = 0;
        for (int i = 0; i < v->selected; i++) if (v->selection[i] >= 0 && v->selection[i] < v->entries.len) names[n++] = v->entries.items[v->selection[i]].name;
        clip_take(v->path, names, n, e->text[5] == 'x');
        free(names);
      } else if (!strcmp(e->text, "Ctrl+v")) clip_paste(v->path);
      else if (!strcmp(e->text, "Delete")) {
        /* (A key is easily pressed by accident: it asks whatever "Confirm deletes" says.) */
        struct entries chosen = { grab((size_t)(v->selected + 1) * sizeof *chosen.items), 0 };
        for (int i = 0; i < v->selected; i++)
          if (v->selection[i] >= 0 && v->selection[i] < v->entries.len) chosen.items[chosen.len++] = entry_copy(&v->entries.items[v->selection[i]]);
        delete_asked(v->path, &chosen);
        entries_free(&chosen);
      }
      else if (!strcmp(e->text, "Escape") && clip.cut) clip_set(NULL, NULL, false, true);
      break;
    case EVENT(CLOSE_MENU): {
      /* As RISC OS: the viewer closes and its directory's parent opens. Where a directory replaces
         what the window held, the parent does; at the root there is none, and the viewer just closes. */
      bool root = !strcmp(v->path, "/");
      if (!root) view_show_directory(parent(v->path), v->id, HOW_OPEN);
      if (root || settings().open != OPEN_REPLACE) viewer_free(v, true);
      break;
    }
    case EVENT(WINDOW_FOCUS): {
      /* The user may have come back from Configure: show it as the options now say. Only thumbnails
         change the icons; the rest is the toolbar, status line and title, or how the next directory
         opens. (Setting the icons again replaces them on the screen, and the focus comes with the
         first click on one: a double-click in progress would be lost.) */
      struct settings s = settings();
      if (s.thumbnails != v->seen.thumbnails) show(v, NULL);
      else if (memcmp(&s, &v->seen, sizeof s)) { v->seen = s; chrome(v, &s); }
      break;
    }
    case EVENT(ITEM_CLICK): {
      /* The selection arrives with every click (index -1: the selection alone changed). */
      select_from(v, e->text);
      struct settings s = settings();
      if (s.status) chrome(v, &s);
      if (s.single_click && entry && !e->shift && e->button == 1) open_path(join(v->path, entry->name), entry->directory, false, v->id);
      break;
    }
    case EVENT(ITEM_OPEN):
      /* (With single-click the click has opened it.) */
      if (settings().single_click) break;
      /* As on RISC OS, Shift changes what a double-click does: an application is opened as a
         directory instead of run, and any file at all is opened as text. */
      if (entry) open_path(join(v->path, entry->name), entry->directory, e->shift, v->id);
      break;
    case EVENT(WINDOW_MENU):
      select_from(v, e->text);
      viewer_menu(v, entry);
      break;
    case EVENT(ITEM_DROP):
      if (!strncmp(e->text, "save:", 5)) {
        /* A save box's icon: the program that owns it writes the file. Show it once it has. */
        refresh_later(v->path, 400);
        refresh_later(v->path, 1500);
        break;
      }
      /* Dropped on a directory's icon: into that directory. Otherwise into the viewer's.
         Copied; with Shift, moved. Several at once if a selection was dragged. What comes from the
         user's computer (/host) is always copied, never moved. */
      transfer(e->text, entry && entry->directory ? join(v->path, entry->name) : v->path, e->shift && strncmp(e->text, HOST "/", strlen(HOST) + 1));
      break;
    default: return false;
  }
  return true;
}
