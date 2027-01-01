/* The Filer's own declarations: what its files share. The program is in eight (and plain.c, the plain forms of scripts):
     !RunImage.c the icons on the bar, the loop that hands each event to whoever owns what it is
              about, the icon bar's launchers and applets
     ops.c    what is done to files and programs (copy, delete, Filer Action, run by type,
              the item menu, the pinboard, Free space)
     desk.c   what applications register with the desktop (the run action of each file type,
              Configure's sections), the `filer` commands that do it, an application's !Boot,
              the socket /bin/filer speaks to, and Set run action...
     view.c   how a directory is shown and moved through (what opens where, toolbar, status line,
              layout, sort, hidden files, thumbnails, the watch on what is shown)
     util.c   text, paths, options and the little JSON the pinboard keeps
     home.c   the user's own /home/!Boot: its scripts, the environment they set, and their Choices
     session.c suspended sessions: kept in /home/!Boot/snapshots, offered, resumed
     chooser.c the system's file chooser, which programs ask for through the Wimp (choose-file)
   Operations tell the view that a directory changed (view_changed) and ask it to show one
   (view_show_directory); nothing in ops.c knows where a directory is shown. */
#ifndef FILER_H
#define FILER_H
#include <stdarg.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <ossys/wimp.h>

#define APPS "/apps"
#define HOME "/home"
/* The user's own computer (HostFS): what was brought in (/host/dropped, never shown), and /host/downloads,
   where a file closed becomes a download (Download's, never shown either). */
#define HOST "/host"
#define DOWNLOADS "/host/downloads"
#define COUNT(a) (sizeof(a) / sizeof((a)[0]))
typedef ossys_desktop_event_t event_t;
#define EVENT(name) OSSYS_DESKTOP_EVENT_KIND_##name

/* ---- util.c ------------------------------------------------------------------------------------ */

/* Text that lasts until the Filer next waits for an event (the runtime's memory for replies:
   ossys_alloc). Nothing made by these may be used after a call that looks for events: pump(). */
char *text(const char *format, ...) __attribute__((format(printf, 1, 2)));
char *join(const char *dir, const char *name);
char *parent(const char *path);
/* Memory that is the caller's to free; the program ends if there is none. */
char *keep(const char *s);
void *grab(size_t size);
void *regrab(void *p, size_t size);
/* The same as text and join, kept. */
char *keepf(const char *format, ...) __attribute__((format(printf, 1, 2)));
const char *scratch(void); /* the Filer's own directory in /run */
const char *leaf(const char *path);
/* A path as the file system interface wants it: relative to the root. */
const char *rel(const char *path);
/* A name's extension in lower case ("" if it has none): what follows its last dot, if that is letters and digits. */
void ext_of(const char *name, char out[16]);
/* A size as RISC OS wrote them: in K, or M once it is large. */
const char *size_text(uint64_t bytes);
double now_ms(void);
void say(const char *format, ...) __attribute__((format(printf, 1, 2)));

/* A stored option (text). Several asked for together cost one call. */
const char *option(const char *name);
bool option_on(const char *name);
void options(const char *const names[], int n, const char *out[]);
void set_option(const char *name, const char *value);

/* Text that grows. */
struct buf { char *data; size_t len, room; };
void buf_add(struct buf *b, const char *s);
void buf_addn(struct buf *b, const char *s, size_t n);
void buf_addf(struct buf *b, const char *format, ...) __attribute__((format(printf, 2, 3)));
/* A string as JSON writes one. */
void buf_json(struct buf *b, const char *s);
/* Reads JSON: each returns where it left off, or NULL if the text is not what was expected.
   json_string gives a kept copy; json_skip passes over any value. */
const char *json_space(const char *at);
const char *json_string(const char *at, char **out);
const char *json_skip(const char *at);

/* ---- Entries ------------------------------------------------------------------------------------- */

/* An item in a directory. A symbolic link (`link`) is shown as what it points to (`directory` if
   that is one), but is never gone into by a copy, a delete or a count.
   `known`: its details were asked for and given (mode, size, date, as of what a link points to). */
/* `script`: a file with no extension whose first line names /bin/sh or /bin/bash (looked for by whoever
   lists it for showing: note_script). */
struct entry { char *name; bool directory, link, known, script; uint32_t mode; uint64_t size, mtime_ns; };
struct entries { struct entry *items; int len; };

/* ---- ops.c ----------------------------------------------------------------------------------------- */

/* The interfaces used, and the root directory (kept open: paths given to it are relative, see rel). */
extern ossys_handle fs, fs_root, procs, modules, env, services, admin;

/* Every name in a directory, dot files included, directories first; false if it cannot be read.
   With `details`, each one's mode, size and date too (all asked for together). */
bool list_all(const char *path, struct entries *out, bool details);
/* The same without the names starting with a dot (hidden, as Unix tools hide them), and without details. */
bool list_shown(const char *path, struct entries *out);
void entries_free(struct entries *e);
struct entry entry_copy(const struct entry *e);
bool is_app(const struct entry *e);
const char *type_of(const char *name, uint32_t mode);
const char *sprite_for(const struct entry *e);
/* The same for the entry at `path` (NULL: not known): a personality's application's is its own, under its prefix. */
const char *sprite_at(const char *path, const struct entry *e);
/* What a personality's manifest gives the desktop (its "desktop" object; "" or 0 for what it leaves out): `app`, the run
   file that marks an application directory as its own, and `boot`, the words that read such an application's !Boot
   for the Filer (desk.c); `sprites`, the prefix of the sprites it supplies; `lead` and `digits`, the form of a name
   that carries a type of its own (",xxx": ",", then 3 hexadecimal digits), and `types`, the extensions some of
   those types are here; `start`, the application directory (whose !Boot is of the plain form, as an application's is) that is
   this personality's own part of the desktop's start-up ("" if it has none). */
/* (`sprite_length`: the most characters of an application's sprite name after the prefix, which the personality cuts its
   names to; 0 for no limit.) */
struct personality { char *name, *label, *app, *sprites, *start, *lead, **boot, *(*types)[2], **exts, **launch, **opens; int nboot, ntypes, nexts, nlaunch, nopens, sprite_length; size_t digits; };
#define MANIFESTS "/usr/lib/personalities"
/* Every manifest's, read when first asked for (ops.c). */
const struct personality *personalities_desk(int *n);
/* Lends a program of a personality's, about to be started again by a resumed session, what it was opened with (ops.c). */
void lend_again(const char *const argv[], uint32_t argc);
/* A name in a directory as it is spelt there, whatever its case (ops.c), or NULL. */
const char *named_any_case(const char *dir, const char *name);
/* The personality whose application `path` is, if the Filer has seen it as one (desk.c), or NULL. */
const struct personality *foreign_app(const char *path);
/* A name as a viewer shows it: without a personality's type form (",xxx"), which its sprite shows instead. */
const char *shown_name(const char *name);
/* Sets `script` for a file at `path` that has no extension and is small enough to be one. */
void note_script(struct entry *e, const char *path);
/* Size and date, for the full info layout and for Info. */
const char *describe(const struct entry *e);
/* Dates are shown in the time zone Configure has: taken up before a directory is described. */
void use_zone(void);

void message(const char *text_);
/* A message with two buttons: `later` does nothing, `go` runs `program` with the one argument `arg` (as a double-click would), or,
   with `arg` NULL, shows the directory `program` in a viewer. */
void message_to_run(const char *words, const char *later, const char *go, const char *program, const char *arg);
/* "<what>: <why>." for an errno. */
void complain(const char *what, int why);
/* A *command, run with nowhere for it to write: false, and why, if it failed. */
bool command(const char *line, const char **why);
const char *sprites_command(const char *dir);
ossys_handle nowhere(void);
/* The real path of an application that may hold trusted lines in its !Boot, or NULL (text that lasts until the next call). */
const char *trusted(const char *dir);
/* What runs the application in a directory (its !Run.py, !Run.js or !Run), or NULL. */
const char *run_file(const char *dir);
/* Runs a program with a console that appears only if it prints; `set` are variables beside this program's own. Its pid, or 0. */
uint32_t run_with(const char *const argv[], uint32_t argc, const char *name, const char *cwd, const char *const set[][2], int n);
long run_app(const char *dir);
bool personality_runs(const char *path);
bool personality_off(const char *name);
/* Configure's Add a folder window (its Storage section), for a folder to be mounted in `dir`. */
void mount_in(const char *dir);
void open_file(const char *path, bool as_text);
void open_path(const char *path, bool directory, bool shift, uint32_t from);
/* The icon bar's layout, acted on: applets started and stopped, launchers made and taken away. */
void keep_bar(void);
/* Only the listed applets whose services are declared, started: at the start, once Utilities is set up, before the other
   directories of Apps (none stopped, no launcher made: keep_bar does the whole when the set-up is done). */
void start_bar_applets(void);
/* Only the Filer's own icons and the directories they open, as the layout lists them: at the start, so that a click
   on one before the rest of keep_bar has been done (after the applications' set-up) opens what it should. */
void keep_bar_places(void);
/* The service's icon, Files (its id), which opens a directory as the layout says. */
void bar_places(uint32_t files);
/* A menu to open a directory, for an icon of another application's (asked over the socket: `filer menu`). */
void place_menu(const char *name, const char *dir);
/* A click on an icon of the bar that is a launcher or one of the Filer's own: true if it was. */
bool bar_click(const event_t *e);
void bar_menu(void);
/* Applications dropped on the icon bar while no program edits it: put on it and run. */
void bar_drop(const event_t *e);
void terminal_here(const char *dir);
/* Starts a program as a double-click would (its console appearing only if it prints). Its pid, or 0. */
uint32_t start_program(const char *const argv[], uint32_t argc, const char *cwd);
void started_as(uint32_t pid, const char *const argv[], uint32_t argc);
void start_pinboard(void);
/* The stored option the pins are kept in. It is read again when something else has set it (the Choices of /home applied);
   the pins' files are looked for again when /home or a folder comes or goes. */
#define PINS "pinboard.pins"
void pins_read(void);
void pins_look(void);
/* This browser's list and the file's joined (kept: the caller frees it), by what each changed since pins_based was last given the file's. */
char *pins_merged(const char *mine, const char *theirs);
void pins_based(const char *file);
/* Whether a directory is open may have changed (NULL: any): the pinboard's icons of it drawn again. */
void pins_open_changed(const char *path);
/* The `filer` commands of the pinboard and the backdrop (desk.c parses them): NULL, or what was wrong. */
const char *pin_command(const char *path, bool placed, int x, int y);
const char *unpin_command(const char *path);
void pins_list(struct buf *out);
const char *backdrop_command(char *const words[], int n, struct buf *out);
/* A picture handed to the page as the backdrop under its path (NULL: the one the options name, if it is outside the image). */
const char *backdrop_supply(const char *path);
/* Whether a backdrop chosen is a picture of the user's: a file outside the image, which the page is to be handed. */
bool picture_outside(const char *backdrop, const char *path);
/* A theme ("theme") or an icon set ("iconset") of the user's own handed to the page, if `dir` is a directory outside the image. */
void look_supply(const char *what, const char *dir);
void free_space(void);
/* Copies (with `move`, moves) what the lines of `from` name into a directory, as a Filer Action. */
void transfer(const char *from, const char *dir, bool move);
/* The same for a paste: a copy into the directory an item is already in is made beside it under a name of its own
   ("a (copy).txt", "a (copy 2).txt"), where transfer leaves it be. */
void transfer_pasted(const char *from, const char *dir, bool move);
/* The browser's chooser for files (or a folder) of the user's computer, what is chosen copied into `into`. */
void upload(const char *into, bool folder);
struct sprite { const char *name; const uint8_t *bytes; size_t len; };
bool add_sprites(const struct sprite *sprites, int n);
void reap(void);
uint32_t start_quietly(const char *const argv[], uint32_t argc, const char *name);
void view_thumbnails_made(uint32_t pid);
void delete_asked(const char *dir, struct entries *chosen);
/* True if the event was about something the operations own. */
bool ops_handle(const event_t *e);

/* ---- desk.c ---------------------------------------------------------------------------------------- */

/* Runs the !Boot of an application, or of every application in a directory, that has not had it run. */
void boot_app(const char *dir);
/* The start-up of each personality that declares one (its manifest's `start`), for the groups the user is in and the ones turned on:
   acted on as an application's !Boot is, before /home/!Boot, so that the user's own can override it. Nothing waits; a missing one is nothing. */
void personalities_start(void);
void boot_again(const char *dir);
void boot_apps_in(const char *dir, const struct entries *entries);
/* A process has ended: if it was a !Boot run as a script, its token is no longer good. */
void boot_ended(uint32_t pid);
/* The run action of a file type (the program and its arguments; NULL if none is set). */
char **type_action(const char *ext, int *argc);
/* A second way to open files of a type (`filer openwith`): the menu entry's label, and what it starts (the program, its arguments, the file after). */
struct alt;
const struct alt *alt_nth(const char *ext, int k);
const char *alt_label(const struct alt *a);
char **alt_action(const struct alt *a, int *argc);
/* The name an application shows under its icon on the icon bar: what its !Boot set (`filer barname`), else its own name without the "!". */
const char *bar_name(const char *dir);
/* The window that sets a type's run action. */
void run_action(const char *type);
/* The socket the `filer` command speaks to: begun; the descriptors to wait on; whoever is waiting, served. */
void desk_listen(void);
/* How /home stands changed (the option system.home): the user's own !Boot, once /home is their storage. */
void desk_home_changed(void);
int desk_waits(ossys_handle out[], int most);
/* Does one `filer` command (words: the verb and its arguments; `real` the trusted application's real path or NULL, `app` the !Boot's
   application or NULL): NULL, or what was wrong. What it prints is added to `out`. */
const char *filer_do(char *const words[], int n, const char *real, const char *app, struct buf *out);
/* Trees programs serve (`filer served`): whether any is known; a viewer's title for a path in one (NULL: none); the
   viewers of each counted again, and its program told when the first opens or the last closes. */
bool served_any(void);
const char *served_title(const char *path);
void served_counted(void);

/* ---- home.c ---------------------------------------------------------------------------------------- */

/* The user's own /home/!Boot: acted on when /home becomes their storage (or `filer home`); made if
   absent (NULL, or why not); gone again (memory); back online; a process ended (one of its scripts?). */
void home_begin(void);
const char *home_make(void);
void home_gone(void);
void home_online(void);
void home_ended(uint32_t pid);
/* Whether a name is a line of `lines`, as system.choices-unsaved gives them. */
bool line_in(const char *lines, const char *name);
/* A stored option changed (the Choices are written a moment later); the session ends (written now); when next due (-1: nothing), and doing what is due. */
void home_option_changed(const char *name);
void home_quitting(void);
double home_due(void);
void home_tick(void);
/* The stage after !Boot (!Run, then Desktop.json), once the sessions offered have been answered. */
void home_carry_on(void);
/* `filer profile` (words after the verb): NULL, or what was wrong. */
const char *profile_command(char *const words[], int n, struct buf *out);
/* What a start offers once, when the set-up is done and /home has settled (home.c): the Welcome window, at the first start
   (until the option welcome.seen is "on"), and a message that Edit kept recovery copies of documents not saved. */
void home_comforts(void);
bool home_handle(const event_t *e);
void desk_serve(void);
bool desk_handle(const event_t *e);
void desk_closed(uint32_t id);

/* ---- session.c ------------------------------------------------------------------------------------- */

/* Suspended sessions: offered after /home/!Boot's !Boot, on the page's card (true: the page's choice,
   the option system.session-chosen, is waited for: session_choice, which calls home_carry_on); once !Run has been
   acted on, the system as it then is noted and a resumed session's configuration and programs put back; the snapshot
   the Wimp hands over at a suspend (the option system.suspend) kept; the resumed snapshot deleted when due. */
bool session_offer(void);
void session_choice(void);
/* Renames a suspended session, its frozen processes sealed again for the new name: NULL, or why not. */
const char *session_rename(const char *from, const char *to);
/* Deletes a suspended session (and the start's default, if it names it): NULL, or why not. */
const char *session_delete(const char *name);
void session_pids(void);
void session_booted(void);
/* Whether a session is being resumed in this start (from the choice until it is done). */
bool session_resuming(void);
/* A child has ended: said in the log if it was thawed at the last resume, a short while before. */
void session_child_ended(uint32_t pid, uint32_t code, uint32_t sig);
void session_suspend(void);
double session_due(void);
void session_tick(void);
void session_every(void);
void session_away(void);
const char *session_checkpoint(const char *name);

/* ---- Menus ----------------------------------------------------------------------------------------- */

/* What an entry of the menu that is up does. */
enum what {
  NOTHING, SHOW_DIR, FREE_SPACE, BAR_SETTINGS, SET_PLACE, PIN_OPEN, PIN_REMOVE, PIN_TIDY, PIN_CLEAR,
  /* The viewer's (view.c). */
  LAYOUT, SELECT_ALL, CLIP_COPY, CLIP_CUT, CLIP_PASTE, TOGGLE_OPTION, TOGGLE_HIDDEN, FIND, NEW_FILE, NEW_DIRECTORY, TERMINAL, REFRESH,
  /* The item's or the selection's. */
  COPY_AS, LINK_AS, RENAME, DELETE, ACCESS_PROTECTED, ACCESS_PUBLIC, ACCESS_BIT, COUNT_ALL, STAMP, SET_TYPE, RUN_APP, RUN_PYTHON, RUN_FILE, EDIT_TEXT, EXTRACT, EXTRACT_AS, RUN_ACTION, OPEN_WITH, OPEN_ALT,
  DOWNLOAD, UPLOAD, MOUNT, DISCONNECT,
  /* Ask Angus: about the files chosen, and about what the program of a console printed (`a`, its window). */
  ASK_FILES, ASK_OUTPUT,
};
/* `a`, `b` and `s` are whatever the action needs (a layout, a mask, a path). */
struct choice { enum what what; int a, b; char *s; };
/* What the menu was shown for: a viewer and its directory, the item under the pointer, the chosen items, the first one's mode. */
struct menu_for { uint32_t viewer; char *dir; bool has_entry; struct entry entry; struct entries chosen; uint32_t mode; };

void menu_begin(void);
/* Adds an entry under `parent` (-1: the menu itself); what differs from a plain entry is set through what it returns. */
ossys_desktop_menu_entry_t *menu_add(int parent, const char *label, enum what what, int a, const char *s);
int menu_last(void);
/* A submenu holding one field to type in: `info`, if given, makes it a save box ("Copy as\t<sprite>"). */
void menu_field(int parent, const char *label, const char *initial, const char *info, enum what what);
void menu_show(const char *title, struct menu_for *subject);
/* The entries under "File", "Dir.", "App." or "Selection". */
void item_menu(int parent, struct menu_for *subject);

/* ---- view.c ---------------------------------------------------------------------------------------- */

enum how { HOW_OPEN, HOW_WINDOW, HOW_TAB };
void view_open(const char *path);
/* The directory's contents changed: shown again wherever it is shown. */
void view_changed(const char *path);
/* Shows a directory. `from` is the viewer the request came from (0: none). */
void view_show_directory(const char *path, uint32_t from, enum how how);
bool view_handle(const event_t *e);
void view_closed(uint32_t id);
/* Someone else set the desktop's clipboard: a cut waiting to be pasted is dropped. */
void view_clipboard_changed(void);
/* A menu entry of the viewer's was chosen. */
void view_choice(const struct choice *c, const struct menu_for *subject, const char *typed);
/* The watcher on what viewers show (0 until there is one), and its changes taken in. */
ossys_handle view_watcher(void);
void view_changes(void);
/* When a viewer is next to be shown again (-1: none is), and the showing of those that are due. */
double view_due(void);
void view_show_due(void);
/* An item's sprite, "directory_open" in place of "directory" for a directory shown in a viewer (filer.open-icons). */
const char *view_open_sprite(const char *path, const char *sprite);
/* The kind of storage mounted at a directory ("dropbox", "gdrive", "onedrive", "s3", "folder" or "memory"), or NULL. */
const char *mount_of(const char *path);
/* Disconnects the folder of Configure's Storage mounted at `path`: it stays in the list there. */
void view_disconnect(const char *path);
/* The user's storage mounts are read again when next asked (system.home or system.folders changed). */
void view_mounts_changed(void);
/* How many viewers show a directory at or below `dir`; every viewer's title brought up to date. */
int view_count_under(const char *dir);
void view_retitle(void);
/* A stored option changed: the open directories drawn again if filer.open-icons (or the style that presets it) did. */
void view_option_changed(const char *name);
/* Thumbnails still to be made: view_work makes a few. */
bool view_has_work(void);
void view_work(void);
/* A picture that has a thumbnail: the sprite it is, the file, and whether it is one for Images to make small. */
struct picture { char *sprite, *path; char ext[16]; bool big; };
/* The picture a file is (false: it gets no thumbnail); its strings are the caller's to free. */
bool picture_of(const char *path, const struct entry *e, struct picture *p);
enum thumbnail { THUMB_NONE, THUMB_DRAWN, THUMB_FAILED };
enum thumbnail thumbnail_state(const char *sprite);
/* A small picture made a sprite now: false if it cannot be read or drawn. */
bool thumbnail_small(const struct picture *p);
/* A big one begun, if Images is not at work on others (thumbnails_busy): thumbnail_state says when it is done. */
bool thumbnails_busy(void);
void thumbnail_make(const struct picture *p);
/* The start's set-up is done: viewers shown while it went on are shown again, their applications now set up. */
void view_set_up(void);

/* ---- chooser.c ------------------------------------------------------------------------------------- */

/* The system's file chooser (ADR 0139): a request from the Wimp (file-choice-asked), and the events of its windows. True if it was one. */
bool chooser_handle(const event_t *e);
/* The preview of the picture selected in a chooser: whether something can be done for one now, and the doing of it (from
   view_work, no event waiting); when one is next to be looked at (-1: none), and that. */
bool chooser_has_work(void);
void chooser_work(void);
double chooser_due(void);
void chooser_tick(void);

/* ---- !RunImage.c ------------------------------------------------------------------------------------ */

/* Handles the events that are waiting, without waiting for one: a long operation calls it so that the desktop is not kept waiting. */
void pump(void);
/* Waits up to some milliseconds for an event, then handles what is waiting: an operation that waits for the user's answer to a box. */
void pump_wait(int32_t ms);
/* Shows a directory again, wherever it is shown, some milliseconds from now. */
void refresh_later(const char *path, int ms);
/* The start's set-up (the bundled applications' !Boot, the icon bar, the personalities, /home/!Boot) is done a step at a time
   between events. True while some of it is still to do; setup_finish does the rest now, for whatever needs it done first. */
bool setup_pending(void);
void setup_finish(void);

#endif
