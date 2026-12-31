/* !Edit's own declarations: what its files share. The program is in five, and its Res file:
     Res          the Toolbox's objects: the icon, its menu, Info, Quit, the menu over a
                  document (Misc, Save, Select, Edit, Display), its FileInfo, the save box, the
                  Discard/Cancel/Save box, and the Find text and Text found windows
     !RunImage.c  the loop that hands each event to whoever owns what it is about, and the Goto box
     doc.c        documents: a text window each, opened from a file and saved to one, the save box,
                  closing, and what the document's menu does
     find.c       Find text and Text found: searching, with magic characters, and replacing
     text.c       text: growing buffers, UTF-8 read as the window counts it (UTF-16 units), and a
                  file's bytes as text and back (its encoding and line ending)
     lang.c       languages: what a document is coloured as, from its name or its #! line
     basic.c      BBC BASIC programs kept tokenised: listed to be edited, and tokenised again when saved
     recover.c    recovery copies of documents with unsaved changes, in /home/!Boot/Recovery, and their offer at the start
   The text itself lives in the Wimp's text window (the page's), so this is mostly glue. What an
   interface call returns lasts until the next poll (ossys_release): what must outlive a turn of the
   loop is copied. */
#ifndef EDIT_H
#define EDIT_H
#include <stdarg.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <ossys/toolbox.h>

/* The Res file's objects. */
extern ossys_toolbox *tb;

#define COUNT(a) (sizeof(a) / sizeof((a)[0]))
#define EVENT(name) OSSYS_DESKTOP_EVENT_KIND_##name
#define NEW_NAME "Untitled.txt"
/* A document travels to its window in one call, which has a size limit. */
#define LARGEST (512 * 1024)

/* ---- text.c ------------------------------------------------------------------------------------ */

/* Text that grows (data is NULL until something is added). */
struct buf { char *data; size_t len, room; };
void buf_addn(struct buf *b, const char *s, size_t n);
void buf_add(struct buf *b, const char *s);
void buf_addf(struct buf *b, const char *format, ...) __attribute__((format(printf, 2, 3)));
void buf_put(struct buf *b, uint32_t c);
/* Memory that is the caller's to free; the program ends if there is none. */
char *keep(const char *s);
char *keepf(const char *format, ...) __attribute__((format(printf, 1, 2)));
void *grab(size_t size);
/* The next character of UTF-8 text at *at (which moves past it), or 0 at its end. */
uint32_t next_char(const char **at);
/* Positions in a text window are counted as the page counts them, in UTF-16 units. */
uint32_t units(uint32_t c);
uint32_t units_of(const char *s);
/* Where in `s` (in bytes) the position `at` is; its end if it is past it. */
size_t byte_at(const char *s, uint32_t at);
/* How a file holds its text: its encoding (UTF-8, or one of a byte a character: Latin-1 as Windows-1252 has it,
   or RISC OS's Latin-1), and the ending its lines have. */
enum encoding { UTF8, LATIN1, RISCOS_LATIN1 };
enum ending { LF, CRLF, CR };
/* (cr_shown: the file's lines end in \n, and it has \r as well, each shown by its picture, U+240D.) */
struct form { enum encoding encoding; enum ending ending; bool cr_shown; };
/* The encoding's name, as menus show it. */
const char *encoding_name(enum encoding e);
/* A file's bytes as text, and how they hold it (into *form). UTF-8 if they are that (a zero byte becoming
   U+FFFD), else a byte a character: RISC OS's Latin-1 for a RISC OS file (riscos_file), Latin-1 for any
   other. Its lines end in \r if it has no \n, in \r\n if every \r and \n are that, else in \n (any \r then shown
   by its picture, U+240D); each becomes \n. The caller's to free. */
char *text_of(const uint8_t *bytes, size_t n, const char *path, struct form *form);
/* Text as the bytes of a file of that form: the text itself if it is UTF-8 ending lines in \n, else bytes made
   (into *made, the caller's to free). NULL, with *why (the caller's to free) saying which line has a character
   the encoding has none for, if there is one. */
const uint8_t *bytes_in(const char *text, struct form form, size_t *n, uint8_t **made, char **why);

/* ---- doc.c ----------------------------------------------------------------------------------------- */

struct search;
struct basic_program;
/* A document: its window, where it lives (NULL: nowhere yet), how it is shown, and its Find text or
   Text found window (if one is up), with what was looked for and the match Text found is about. */
struct doc {
  struct doc *next;
  ossys_handle win;
  ossys_template_window *form;
  uint32_t id, form_id;
  char *path;
  bool modified, wrap, invert, close_after_save;
  /* What it was when last saved (or opened): its length and hash, so that changes undone are no changes; and
     whether it has changed since it was last compared with that (doc_check). */
  size_t saved_len;
  uint64_t saved_hash;
  bool checking;
  /* The language its text is coloured as, by its name or #! line, and the one the user chose (NULL: none chosen). */
  const char *language, *chosen;
  /* For a BBC BASIC program kept tokenised (RISC OS's type &FFB): what it was when opened or last saved, each
     line's listing and bytes, so that it is saved tokenised and a line not changed keeps its bytes. NULL: text. */
  struct basic_program *basic;
  /* How its file holds the text (as read, kept when saved). */
  struct form held;
  const char *font;
  uint32_t size;
  struct search *search;
  bool matched;
  uint32_t match[2];
  /* Its recovery copy (recover.c): the copy's path (NULL: none written), what it holds (length and hash), when the text last
     changed, when it first changed since the copy was written (0: the copy holds it), and when the copy was last written (ms,
     now_ms); its file's modification time when last opened or saved; and whether it was recovered from a copy made before
     its file changed elsewhere (Save then asks where); and the text's length when last read (doc_check), so that a text too
     large to copy is not read again for that. */
  char *copy;
  size_t copy_len, known_len;
  uint64_t copy_hash;
  long long changed_at, unwritten_at, written_at, mtime_s;
  long mtime_ns;
  bool changed_since;
};
extern struct doc *docs;
/* The document whose window or Find form a window is, or NULL. */
struct doc *doc_of(uint32_t id);
struct doc *doc_finding(uint32_t id);
/* The document the save box is up for (there is one save box), or 0. */
extern uint32_t doc_saving;
/* Opens a file (or with "", a new document) in a window, or (tab_of not 0) as a tab of that window.
   Says why in a box if it cannot. */
struct doc *doc_open(const char *path, uint32_t tab_of);
const char *doc_name(const struct doc *d);
/* Shows the document's title (its path, and "(changed since)" for one recovered from before its file changed). */
void doc_show_title(struct doc *d);
/* The text has changed: the title gets its star at once, and it is compared with what was saved a moment later. */
void doc_changed(struct doc *d);
/* Compares the text with what was saved, if it has changed since last compared: modified or not, and the title. */
void doc_check(struct doc *d);
/* How long after a change the text is compared (ms): one read of it for a burst of typing. */
#define CHECK_MS 150
/* Opens the save box; with close_after, the document closes once it is saved. */
void doc_save_as(struct doc *d, bool close_after);
void doc_save_now(struct doc *d);
/* Saves to a whole path (the save box's or the menu's, made whole by the Toolbox). */
void doc_saved_to(struct doc *d, const char *path);
/* Saves handed straight between programs through a pipe (desktop 0.30.0). The most a sender writes into
   one, so that it never waits for the receiver; a larger document goes by the file in /tmp, as before. */
#define TRANSFER_MOST 65536
/* The document into transfer `number` (item-sent's index, menu-choice's y), or, larger than that, as a copy at `path`: what is
   unsaved stays so. False, saving nothing, if the transfer has gone (the caller then saves to the path, as before). */
bool doc_sent(struct doc *d, uint32_t number, const char *path);
/* Another program's save, transfer `number` (file-offered's index), as a new document not yet saved anywhere. */
void doc_received(uint32_t number);
void doc_ask_to_close(struct doc *d);
/* Answers the box that asked whether to close: 0 Discard, 1 Cancel, 2 Save. */
void doc_close_answer(struct doc *d, int button);
void doc_close(struct doc *d);
/* Its window went without our doing (closed over our head because we were too slow to answer). */
void doc_gone(struct doc *d);
void doc_set_style(struct doc *d, const char *font, uint32_t size, int invert);
void doc_set_wrap(struct doc *d, bool wrap);
/* Shows line numbers and colouring in the document's window as the options and its language say. */
void doc_show_view(struct doc *d);
/* The text, and where the selection starts and ends in it (UTF-16 units, within the text). */
/* An answer of Angus's the user had put in the document it was asked about (a handed event's index). */
void doc_answered(uint32_t number);
const char *doc_selection(struct doc *d, uint32_t *start, uint32_t *end);
void doc_copy(struct doc *d);
void doc_cut(struct doc *d);
void doc_clear(struct doc *d);
void doc_select_all(struct doc *d);
void doc_goto(struct doc *d, const char *line);
void doc_expand_tabs(struct doc *d);
/* Shows the document's menu, its ticks and texts as the document has them. */
void doc_menu(struct doc *d);
/* What a choice from the document's menu does: the entry's event and name (Res), and what was typed. */
void doc_menu_choice(struct doc *d, const char *event, const char *entry, const char *typed);
/* A document is put away: what is its own goes with it. */
void doc_free(struct doc *d);

/* ---- lang.c ---------------------------------------------------------------------------------------- */

/* The languages the desktop colours: the name it knows each by, and the name the menu shows. */
struct language { const char *id, *name; };
extern const struct language LANGUAGES[];
extern const size_t LANGUAGE_COUNT;
/* The language of a file by its name, else by its text's #! line ("" for none). */
const char *language_of(const char *path, const char *text);
/* Whether a name ends in RISC OS's type for BBC BASIC kept tokenised, ",ffb" (in any case). */
bool basic_named(const char *path);
/* Whether a file is RISC OS's: its name carries a RISC OS type (",xxx", three hexadecimal digits), or it is
   inside a RISC OS application (a directory named !Something that holds !Run,feb). */
bool riscos_file(const char *path);
/* The language BBC BASIC is known by. */
#define BBC_BASIC "bbcbasic"
/* The menu's name for a language ("None" for ""). */
const char *language_name(const char *id);

/* ---- find.c ---------------------------------------------------------------------------------------- */

/* Opens the Find text window, empty. */
void find_open(struct doc *d);
/* Closes the Find text or Text found window, if one is up. */
void find_close(struct doc *d);
/* The user closed it. */
void find_gone(struct doc *d);
/* A button was pressed in the Find text window, or in Text found. */
void find_button(struct doc *d, const char *name);
void search_free(struct search *s);

/* ---- recover.c ------------------------------------------------------------------------------------- */

/* A clock in ms, for timing (CLOCK_MONOTONIC). */
long long now_ms(void);
/* At the start: the intervals, and this Edit's own mark in the names of its copies. */
void recovery_start(void);
/* The document's file's modification time, noted when it is opened or saved. */
void recovery_stamp(struct doc *d);
/* The text changed: a copy is due a while after. */
void recovery_changed(struct doc *d);
/* The document holds nothing unsaved (saved, discarded, closed): its copy goes. */
void recovery_remove(struct doc *d);
/* Quit's Discard: every copy goes. */
void recovery_remove_all(void);
/* When the next copy is due (now_ms's clock), or -1; and writes those due. */
long long recovery_due(void);
void recovery_tick(void);
/* Offers, one box at a time, every copy left that is not this Edit's (false if there is none); and the answer to such a box (true if it was one). */
bool recovery_offer(void);
bool recovery_answer(const ossys_desktop_event_t *e);

/* ---- !RunImage.c ------------------------------------------------------------------------------------ */

/* A box with a message from Edit, and OK. */
void say(const char *format, ...) __attribute__((format(printf, 1, 2)));
/* The Goto box (F5): a line number to type. */
void ask_goto(struct doc *d);
bool tabs_on(void);
/* The stored options for every document: line numbers (edit.line-numbers, off unless "on") and
   syntax colouring (edit.syntax, on unless "off"). Setting one stores it and shows it in every window. */
extern bool line_numbers, syntax_colouring;
void set_view_option(const char *option, bool on);

#endif
