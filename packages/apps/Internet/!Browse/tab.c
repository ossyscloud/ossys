/* Browser windows: each with its history, showing a page as Reader (a cleaned copy, from what
   Browse fetched), Framed (the site itself, where the site and the browser allow it), or an
   error page that says what was tried. Automatic picks for each page. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "browse.h"

struct tab *tabs;

/* Sites known to allow framing: tried framed first in Automatic. */
static const char *const FRAMEABLE[] = { "wikipedia.org", "docs.python.org", "example.com", "openstreetmap.org", "youtube.com", "text.npr.org", "httpbin.org" };

struct tab *tab_of(uint32_t id) {
  for (struct tab *t = tabs; t; t = t->next) if (!t->closed && t->id == id) return t;
  return NULL;
}

struct tab *tab_finding(uint32_t id) {
  for (struct tab *t = tabs; t; t = t->next) if (!t->closed && t->find && t->find_id == id) return t;
  return NULL;
}

const char *tab_url(const struct tab *t) { return t->at >= 0 ? t->history[t->at].url : ""; }

uint32_t tab_scroll(struct tab *t) {
  uint32_t y = 0;
  if (ossys_desktop_window_scroll_position(t->win, &y) != 0) y = 0;
  return y;
}

static void status(struct tab *t, const char *text) { ossys_desktop_window_set_status(t->win, text); }

static void set_title(struct tab *t, const char *title) {
  char *full = keepf("%s — Browse", title);
  ossys_desktop_window_set_title(t->win, full);
  free(full);
}

static void toolbar(struct tab *t, const char *address) {
  ossys_desktop_control_t c[7];
  const char *const names[] = { "back", "forward", "reload", "stop", "home", "url", "tab" };
  const char *const labels[] = { "◁ Back", "Forward ▷", "Reload", "Stop", "Home", "", "Tab ↗" };
  bool off[] = { t->at <= 0, t->at >= t->steps - 1, false, !t->loading, false, false, !starts(address, "http") };
  for (int i = 0; i < 7; i++) {
    c[i] = (ossys_desktop_control_t){ i == 5 ? OSSYS_DESKTOP_CONTROL_KIND_FIELD : OSSYS_DESKTOP_CONTROL_KIND_BUTTON, names[i], labels[i],
                                      i == 5 ? address : off[i] ? "disabled" : "", { NULL, 0 } };
  }
  ossys_desktop_window_set_toolbar(t->win, (ossys_desktop_control_list_t){ c, 7 });
}

static void set_document(struct tab *t, const char *html, const char *base, const char *at) {
  ossys_desktop_window_set_document(t->win, html, base, at);
}

struct tab *tab_open(const char *url) {
  struct tab *t = grab(sizeof *t);
  if (ossys_desktop_wimp_create_document(ossys_wimp(), "Browse", &t->win, NULL) != 0) {
    fprintf(stderr, "Browse: no window (%s)\n", ossys_error());
    free(t);
    return NULL;
  }
  ossys_desktop_window_id(t->win, &t->id);
  t->at = -1;
  t->shown = "";
  t->mode = mode_chosen;
  t->size = text_size;
  t->framing_why = keep("");
  t->holders = 1;
  t->next = tabs;
  tabs = t;
  ossys_desktop_window_set_style(t->win, "sans-serif", (uint32_t)t->size, false);
  ossys_desktop_window_set_help(t->win, "This is a Browse window. Click a link to follow it; press the menu button for the menu.");
  toolbar(t, "");
  tab_go(t, url);
  return t;
}

void tab_go(struct tab *t, const char *url) {
  char *to = keep(url);
  if (t->at >= 0) t->history[t->at].y = tab_scroll(t);
  for (int i = t->at + 1; i < t->steps; i++) { free(t->history[i].url); free(t->history[i].title); }
  t->steps = t->at + 2;
  t->history = regrab(t->history, (size_t)t->steps * sizeof *t->history);
  t->history[++t->at] = (struct step){ to, keep(""), 0 };
  tab_show(t, to, 0);
}

void tab_step(struct tab *t, int by) {
  if (t->at + by < 0 || t->at + by >= t->steps) return;
  t->history[t->at].y = tab_scroll(t);
  t->at += by;
  tab_show(t, t->history[t->at].url, t->history[t->at].y);
}

void tab_reload(struct tab *t) {
  char *url = keep(tab_url(t));
  tab_show(t, url, tab_scroll(t));
  free(url);
}

/* Where to fetch a page from for Reader mode: Wikipedia's articles from its API, which any page
   may fetch; everything else from where it is. */
static char *adapt(const char *url) {
  static const char START[] = "https://";
  if (!starts(url, START)) return keep(url);
  const char *host = url + sizeof START - 1, *p = host;
  while ((*p >= 'a' && *p <= 'z') || *p == '-') p++;
  if (p == host || *p != '.') return keep(url);
  p++;
  const char *rest = NULL;
  if (starts(p, "m.wikipedia.org/wiki/")) rest = p + strlen("m.wikipedia.org/wiki/");
  else if (starts(p, "wikipedia.org/wiki/")) rest = p + strlen("wikipedia.org/wiki/");
  size_t title = rest ? strcspn(rest, "?#") : 0;
  if (!title) return keep(url);
  /* (Without the ".m." of the mobile site.) */
  return keepf("https://%.*s.wikipedia.org/api/rest_v1/page/html/%.*s", (int)(p - 1 - host), host, (int)title, rest);
}

/* Whether response headers let any page frame this one: -1 when there are none to go by. */
static int frameable(const struct page *p) {
  if (!p->headers_len) return -1;
  const char *policy = "";
  bool forbidden = false;
  for (size_t i = 0; i < p->headers_len; i++) {
    if (!strcmp(p->headers[i].name, "x-frame-options")) forbidden = true;
    if (!strcmp(p->headers[i].name, "content-security-policy")) policy = p->headers[i].value;
  }
  /* "frame-ancestors" anywhere without a "*" before the next ";". */
  for (const char *at = policy; (at = strstr(at, "frame-ancestors")); at++) {
    const char *after = at + strlen("frame-ancestors");
    size_t upto = strcspn(after, ";");
    if (!memchr(after, '*', upto)) forbidden = true;
  }
  return !forbidden;
}

static bool host_frameable(const char *url) {
  char *host = host_of(url);
  bool yes = false;
  for (size_t i = 0; host && i < COUNT(FRAMEABLE); i++) if (ends(host, FRAMEABLE[i])) yes = true;
  free(host);
  return yes;
}

static void frame(struct tab *t, const char *url, const char *why) {
  t->shown = "framed";
  page_free(t->page);
  t->page = NULL;
  char *host = host_of(url);
  set_title(t, host ? host : "None");
  free(host);
  ossys_desktop_window_frame_url(t->win, url);
  char *s = keepf("%sFraming the site...", why);
  status(t, s);
  free(s);
  free(t->framing_why);
  t->framing_why = keep(why);
}

static void error_page(struct tab *t, const char *url, const struct strings *reasons) {
  t->shown = "";
  t->loading = false;
  set_title(t, "Not reached");
  struct buf b = { 0 };
  buf_add(&b, "<h1>This page cannot be reached from inside OSSys</h1><p><code>");
  buf_escape(&b, url, strlen(url), true);
  buf_add(&b, "</code></p><p>What was tried:</p><ul>");
  for (size_t i = 0; i < reasons->len; i++) {
    buf_add(&b, "<li>");
    buf_escape(&b, reasons->items[i], strlen(reasons->items[i]), true);
    buf_add(&b, "</li>");
  }
  buf_add(&b, "</ul><p>A browser tab can fetch only from sites that allow it, and this one does not. "
              "Press <strong>Tab</strong> on the toolbar to open it in a tab of your browser; or run the "
              "ossys-netd helper (Configure &#9656; Network) so that Browse can fetch any site.</p>");
  /* (A fetch the Net module refused for a WireGuard tunnel reads the same here as one the site did not allow.) */
  for (size_t i = 0; i < reasons->len; i++)
    if (strstr(reasons->items[i], "WireGuard tunnel")) {
      buf_add(&b, "<p>While a WireGuard tunnel is on, mind that <strong>Tab</strong> opens the page in your browser, "
                  "outside the tunnel: if the tunnel carries this address, <code>tunnel status</code> in a Terminal "
                  "says why it was not reached.</p>");
      break;
    }
  set_document(t, b.data, url, "");
  free(b.data);
  toolbar(t, url);
  status(t, "This page cannot be reached from inside OSSys: Tab opens it in your browser.");
}

/* Fetches the page's pictures, a few at a time, showing the page again as they come. Anything the
   user does meanwhile stops it (and is dealt with next). */
static void pictures(struct tab *t, struct page *page, const char *url) {
  char *html = page_html(page);
  size_t total = chars_of(html, strlen(html)), shown = 0;
  free(html);
  bool stopped = false;
  for (size_t n = 0; n < page->images.len && n < PICTURES; n++) {
    if (n < page->picture_room && page->picture_data[n]) continue;
    ossys_desktop_event_t e;
    ossys_wimp_poll(0, &e);
    if (e.kind != EVENT(NONE)) {
      put_off(&e);
      stopped = true;
      break;
    }
    struct fetched f;
    struct strings reasons = { 0 };
    char *picture = NULL;
    if (fetch(page->images.items[n], PICTURE, &f, &reasons) == 0) {
      picture = f.status < 400 && f.len < PICTURE ? data_url(*f.kind ? f.kind : guess_type(f.url), f.data, f.len) : keep("");
      fetched_free(&f);
    } else picture = keep("");
    strings_free(&reasons);
    size_t len = strlen(picture);
    if (len && total + len < ALL_PICTURES) {
      page_set_picture(page, n, picture);
      total += len;
      shown++;
    } else free(picture);
    if (shown && (n % 6 == 5 || n == page->images.len - 1) && t->page == page) {
      html = page_html(page);
      char *y = keepf("%u", tab_scroll(t));
      set_document(t, html, url, y);
      free(y);
      free(html);
    }
  }
  if (t->page != page) return;
  t->loading = false;
  toolbar(t, url);
  html = page_html(page);
  char *y = keepf("%u", tab_scroll(t));
  set_document(t, html, url, y);
  free(y);
  free(html);
  size_t missing = page->images.len - page_pictures_known(page);
  if (stopped) { status(t, "Reader: stopped before all the pictures came."); return; }
  char *s = missing ? keepf("Reader: done. %zu picture%s could not be fetched.", missing, missing != 1 ? "s" : "") : keep("Reader: done.");
  status(t, s);
  free(s);
}

static void read_page(struct tab *t, struct page *page, const char *given, uint32_t y) {
  /* (The address may be the history's, which a picture's event could change: a copy.) */
  char *url = keep(given);
  page_free(t->page);
  t->page = page;
  t->shown = "reader";
  /* (Still loading while its pictures come: Stop, or anything else, stops that.) */
  t->loading = page->images.len > 0;
  free(t->history[t->at].title);
  t->history[t->at].title = keep(page->title);
  set_title(t, page->title);
  char *fragment = fragment_of(url), *at = y ? keepf("%u", y) : *fragment ? keepf("#%s", fragment) : keep("");
  char *html = page_html(page);
  set_document(t, html, url, at);
  free(html);
  free(at);
  free(fragment);
  toolbar(t, url);
  status(t, page->images.len ? "Reader: pictures loading..." : "Reader: done.");
  if (page->images.len) pictures(t, page, url);
  free(url);
}

/* The page at `url` fetched (from where Reader mode fetches it) and made: NULL, with why, if not. */
static struct page *fetch_page(const char *url, struct strings *reasons) {
  char *from = adapt(url);
  struct fetched f;
  int got = fetch(from, LARGEST, &f, reasons);
  free(from);
  if (got != 0) return NULL;
  const char *why = NULL;
  struct page *p = page_make(&f, &why);
  if (!p) { fetched_free(&f); strings_add(reasons, keep(why)); }
  return p;
}

void tab_show(struct tab *t, const char *given, uint32_t y) {
  char *url = keep(given);
  t->loading = true;
  page_free(t->page);
  t->page = NULL;
  toolbar(t, url);
  char *s = keepf("Fetching %s...", url);
  status(t, s);
  free(s);
  bool web = is_web(url), any = !strcmp(framing, "any");
  const char *mode = web ? t->mode : "Reader";
  bool automatic = !strcmp(mode, "Automatic");
  if (!strcmp(mode, "Framed") || (automatic && any && host_frameable(url))) { frame(t, url, ""); free(url); return; }
  struct strings reasons = { 0 };
  struct page *page = fetch_page(url, &reasons);
  if (!page) {
    if (automatic && web && any) frame(t, url, "Browse could not fetch this page itself, so it is framed. ");
    else error_page(t, url, &reasons);
  } else if (automatic && web && any && frameable(page) == 1) {
    page_free(page);
    frame(t, url, "");
  } else read_page(t, page, url, y);
  strings_free(&reasons);
  free(url);
}

void tab_framed(struct tab *t, const char *state, bool certain) {
  t->loading = false;
  toolbar(t, tab_url(t));
  if (!strcmp(state, "loaded")) {
    char *s = keepf("%sFramed: the site as your browser shows it%s.", t->framing_why,
                    certain ? "" : " (if it shows an error, the site refuses to be framed: try View ▸ Reader, or Tab)");
    status(t, s);
    free(s);
    return;
  }
  if (!strcmp(t->mode, "Framed")) {
    status(t, "The site cannot be framed here. Try View ▸ Reader, or Tab to open it in your browser.");
    return;
  }
  /* Automatic: the site would not be framed, so Reader mode instead (or say why not). */
  char *url = keep(tab_url(t));
  struct strings reasons = { 0 };
  struct page *page = fetch_page(url, &reasons);
  if (page) {
    read_page(t, page, url, 0);
    status(t, "Reader (the site cannot be framed here).");
  } else {
    strings_add(&reasons, keep("framing: the site cannot be framed here"));
    error_page(t, url, &reasons);
  }
  strings_free(&reasons);
  free(url);
}

void tab_stop(struct tab *t) {
  t->loading = false;
  toolbar(t, tab_url(t));
  status(t, "Stopped.");
}

void tab_open_in_tab(struct tab *t, const char *url) {
  if (!url || !*url) url = tab_url(t);
  if (is_web(url)) ossys_desktop_wimp_open_url(ossys_wimp(), url, NULL);
  else say("Only web pages (http: and https: addresses) can be opened in a browser tab.");
}

void tab_open_find(struct tab *t) {
  if (t->find) return;
  ossys_desktop_control_t c[] = {
    { OSSYS_DESKTOP_CONTROL_KIND_FIELD, "text", "Find", last_find, { NULL, 0 } },
    { OSSYS_DESKTOP_CONTROL_KIND_TICK, "case", "Match case", "off", { NULL, 0 } },
    { OSSYS_DESKTOP_CONTROL_KIND_BUTTON, "previous", "Previous", "", { NULL, 0 } },
    { OSSYS_DESKTOP_CONTROL_KIND_BUTTON, "next", "Next", "", { NULL, 0 } },
  };
  if (ossys_desktop_wimp_create_form(ossys_wimp(), "Find", (ossys_desktop_control_list_t){ c, COUNT(c) }, &t->find, NULL) != 0) { t->find = 0; return; }
  ossys_desktop_window_id(t->find, &t->find_id);
}

/* A value of the Find form ("" if it has none). */
static char *find_value(struct tab *t, const char *name) {
  ossys_string_string_tuple_list_t values = { NULL, 0 };
  ossys_desktop_window_get_values(t->find, &values);
  for (uint32_t i = 0; i < values.len; i++) if (!strcmp(values.items[i].f0, name)) return keep(values.items[i].f1);
  return keep("");
}

void tab_find_text(struct tab *t, bool backwards) {
  if (!t->find) return;
  char *text = find_value(t, "text"), *match_case = find_value(t, "case");
  free(last_find);
  last_find = keep(text);
  bool found = false;
  if (*text && (ossys_desktop_window_find_text(t->win, text, !strcmp(match_case, "on"), backwards, &found) != 0 || !found)) say("'%s' was not found.", text);
  free(text);
  free(match_case);
}

void tab_set_size(struct tab *t, int size) {
  t->size = text_size = size;
  ossys_desktop_window_set_style(t->win, "sans-serif", (uint32_t)size, t->invert);
}

void tab_release(struct tab *t) {
  if (--t->holders > 0) return;
  for (struct tab **at = &tabs; *at; at = &(*at)->next) if (*at == t) { *at = t->next; break; }
  for (int i = 0; i < t->steps; i++) { free(t->history[i].url); free(t->history[i].title); }
  free(t->history);
  page_free(t->page);
  free(t->framing_why);
  free(t);
}

void tab_close(struct tab *t) {
  if (t->closed) return;
  t->closed = true;
  if (t->find) {
    ossys_desktop_window_close(t->find);
    ossys_drop(t->find);
    t->find = 0;
  }
  ossys_desktop_window_close(t->win);
  ossys_drop(t->win);
  t->win = 0;
  tab_release(t);
}
