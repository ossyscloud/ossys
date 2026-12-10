/* !Browse's own declarations: what its files share. The program is in seven:
     !RunImage.c  the icon on the bar, the loop that hands each event to whoever it is about, the
                  menus, boxes, saving, View source and the hotlist
     tab.c        a window each: its history, how a page is shown (Reader, Framed, or an error
                  page), its pictures, Find and the toolbar
     fetch.c      fetching: a file, the browser's own fetch (the Net module's http-request), or
                  /bin/curl through the ossys-netd helper
     page.c       a fetched page made fit to show: cut down to what the desktop will show (it
                  cleans it again, strictly), with its title, pictures and plain text
     html.c       HTML read as Python's html.parser reads it (which the program was first written
                  with), and character references
     url.c        addresses and paths: made whole, taken apart, named
     json.c       JSON read and written as Python's json module does (pretty-printed data, the hotlist)
     util.c       text that grows, UTF-8, base64
   What an interface call returns lasts until the next poll (ossys_release): what must outlive a
   turn of the loop is copied. All text that goes to the desktop is valid UTF-8 (the wire refuses
   anything else): a page's bytes are decoded first, anything undecodable made U+FFFD. */
#ifndef BROWSE_H
#define BROWSE_H
#include <stdarg.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <ossys/wimp.h>

#define COUNT(a) (sizeof(a) / sizeof((a)[0]))
#define EVENT(name) OSSYS_DESKTOP_EVENT_KIND_##name

#define HOME_PAGE "/apps/Internet/!Browse/Home.html"
#define CURL "/bin/curl"
#define AGENT "Mozilla/5.0 (compatible; ossys-Browse/0.1)"
/* What is fetched, and what goes to a window in one call (which has a size limit): counted in
   characters, as the program first counted them. */
#define LARGEST (4 << 20)
#define DOCUMENT 520000
#define PICTURES 40
#define PICTURE 300000
#define ALL_PICTURES 860000

/* ---- util.c ------------------------------------------------------------------------------------ */

/* Text that grows (data is NULL until something is added). */
struct buf { char *data; size_t len, room; };
void buf_addn(struct buf *b, const char *s, size_t n);
void buf_add(struct buf *b, const char *s);
void buf_addf(struct buf *b, const char *format, ...) __attribute__((format(printf, 2, 3)));
void buf_put(struct buf *b, uint32_t c);
/* What the buffer holds, the caller's to free ("" if nothing was added). */
char *buf_take(struct buf *b);
/* Memory that is the caller's to free; the program ends if there is none. */
char *keep(const char *s);
char *keepn(const char *s, size_t n);
char *keepf(const char *format, ...) __attribute__((format(printf, 1, 2)));
void *grab(size_t size);
void *regrab(void *p, size_t size);
/* The next character of valid UTF-8 text at *at (which moves past it). */
uint32_t next_char(const char **at);
/* How many characters (code points) UTF-8 text has. */
size_t chars_of(const char *s, size_t n);
/* Where in `s` (n bytes) its first `most` characters end. */
size_t bytes_of_chars(const char *s, size_t n, size_t most);
/* Whether a character is white space as Python's str.isspace() has it. */
bool is_space(uint32_t c);
/* `s` without white space (Python's) at either end, the caller's to free. */
char *strip(const char *s);
/* Python's " ".join(s.split()): runs of white space one space, none at the ends. */
char *squeeze(const char *s);
/* Bytes as UTF-8 text, anything that is not made U+FFFD (a zero byte too), the caller's to free. */
char *utf8_of(const uint8_t *bytes, size_t n);
/* Escaped for HTML: & < > always, " and ' as well with `quote` (Python's html.escape). */
void buf_escape(struct buf *b, const char *s, size_t n, bool quote);
char *escape(const char *s, bool quote);
void buf_base64(struct buf *b, const uint8_t *data, size_t n);
bool starts(const char *s, const char *prefix);
bool starts_nocase(const char *s, const char *prefix);
bool ends(const char *s, const char *suffix);
/* A list of strings that grows. */
struct strings { char **items; size_t len, room; };
void strings_add(struct strings *l, char *owned);
void strings_free(struct strings *l);

/* ---- html.c ------------------------------------------------------------------------------------ */

struct attr { char *name, *value; bool has_value; };
/* What reading HTML finds, in order: start tags (`closed` for <tag/>), end tags, and text (character
   references already replaced where HTML replaces them). */
struct html_reader {
  void *self;
  void (*start)(void *self, const char *tag, const struct attr *attrs, size_t n, bool closed);
  void (*end)(void *self, const char *tag);
  void (*text)(void *self, const char *text, size_t n);
};
void html_read(const char *s, size_t n, const struct html_reader *r);
/* Character references replaced, as Python's html.unescape does. */
void buf_unescape(struct buf *b, const char *s, size_t n);

/* ---- url.c ------------------------------------------------------------------------------------- */

/* An address taken apart (Python's urllib.parse): NULL for a part that is not there. */
struct url { char *scheme, *netloc, *path, *query, *fragment; };
/* 0, or -1 if the address cannot be one (`why` says why). */
int url_split(const char *s, struct url *u, const char **why);
void url_free(struct url *u);
/* `href` made whole against `base`, a URL or a path in the filing system; NULL (with `why`) if it cannot be. */
char *join(const char *base, const char *href, const char **why);
/* The name a page goes by: the last part of its path, else its host, else the address itself. */
char *name_of(const char *url);
/* The host of an address, in lower case, or NULL. */
char *host_of(const char *url);
/* The fragment of an address ("" if none). */
char *fragment_of(const char *url);
/* What was typed in the address field, as an address or a path. */
char *normalise(const char *typed);
/* A path made whole against the current directory (Python's os.path.abspath). */
char *whole_path(const char *given);
bool is_web(const char *url);

/* ---- json.c ------------------------------------------------------------------------------------ */

/* JSON text pretty-printed (indented by two, non-ASCII as it is), or NULL if it is not JSON. */
char *json_pretty(const char *text);
/* The hotlist: [title, address] pairs. */
struct hot { char *title, *url; };
struct hotlist { struct hot *items; size_t len; };
struct hotlist hotlist_parse(const char *text);
char *hotlist_text(const struct hotlist *h);
void hotlist_free(struct hotlist *h);

/* ---- fetch.c ----------------------------------------------------------------------------------- */

struct header { char *name, *value; };
struct fetched {
  char *url, *kind;
  uint8_t *data;
  size_t len;
  /* Only curl's: the browser's fetch shows Browse none to go by. */
  struct header *headers;
  size_t headers_len;
  int status;
};
/* An address or a path fetched: 0, or -1 with why in `reasons` (one for each way tried). */
int fetch(const char *url, size_t limit, struct fetched *out, struct strings *reasons);
void fetched_free(struct fetched *f);
const char *header(const struct fetched *f, const char *name);
const char *guess_type(const char *path);

/* ---- page.c ------------------------------------------------------------------------------------ */

/* One fetched page, ready to show in Reader mode. */
struct page {
  char *url, *kind;            /* kind in lower case */
  uint8_t *data;
  size_t len;
  struct header *headers;
  size_t headers_len;
  int status;
  char *base, *title, *body, *text;
  struct strings images;
  /* The pictures that have come, as data: URLs, by number (NULL: not yet, or never). */
  char **picture_data;
  size_t picture_room;
};
/* Takes what was fetched (it is the page's now). NULL, with `why`, if its links cannot be made whole. */
struct page *page_make(struct fetched *f, const char **why);
void page_free(struct page *p);
/* The body with the pictures that have arrived in place (the rest left to their alt text). */
char *page_html(const struct page *p);
void page_set_picture(struct page *p, size_t n, char *data_url);
size_t page_pictures_known(const struct page *p);
/* A picture's bytes as a data: URL, or "" if it is not a picture shown. The caller's to free. */
char *data_url(const char *kind, const uint8_t *data, size_t n);
/* Bytes as text, in the character set the headers or the page itself name. */
char *decode(const uint8_t *data, size_t n, const char *kind);

/* ---- tab.c ------------------------------------------------------------------------------------- */

struct step { char *url, *title; uint32_t y; };
/* A browser window, with its history. */
struct tab {
  struct tab *next;
  ossys_handle win, find;
  uint32_t id, find_id;
  struct step *history;
  int steps, at;
  struct page *page;           /* the page shown in Reader mode, if it is */
  const char *shown;           /* "reader", "framed" or "" (an error page) */
  const char *mode;
  int size;
  bool invert, loading, closed;
  char *framing_why;
  /* Save boxes still about this window keep it (its page) after it has closed. */
  int holders;
};
extern struct tab *tabs;
struct tab *tab_open(const char *url);
struct tab *tab_of(uint32_t id);
struct tab *tab_finding(uint32_t id);
const char *tab_url(const struct tab *t);
void tab_go(struct tab *t, const char *url);
void tab_step(struct tab *t, int by);
void tab_show(struct tab *t, const char *url, uint32_t y);
void tab_reload(struct tab *t);
void tab_framed(struct tab *t, const char *state, bool certain);
void tab_stop(struct tab *t);
void tab_open_in_tab(struct tab *t, const char *url);
void tab_open_find(struct tab *t);
void tab_find_text(struct tab *t, bool backwards);
void tab_set_size(struct tab *t, int size);
void tab_close(struct tab *t);
void tab_release(struct tab *t);
uint32_t tab_scroll(struct tab *t);

/* ---- !RunImage.c ------------------------------------------------------------------------------- */

/* What the whole program keeps. */
extern const char *mode_chosen;
extern int text_size;
extern char *framing, *last_find;
extern const char *const MODES[3];
extern const int SIZES[6];
void say(const char *format, ...) __attribute__((format(printf, 1, 2)));
/* An event that came while pictures were being fetched, kept to be dealt with next. */
void put_off(const ossys_desktop_event_t *e);
const char *get_option(const char *name, const char *otherwise);

#endif
