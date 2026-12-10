/* Addresses and paths, as Python's urllib.parse and posixpath have them (Browse was first written
   with those): taken apart, made whole against a page's address, named. */
#include <ctype.h>
#include <limits.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <unistd.h>
#include "browse.h"

bool is_web(const char *url) { return starts(url, "http:") || starts(url, "https:"); }

static bool in(const char *word, const char *const *list, size_t n) {
  for (size_t i = 0; i < n; i++) if (!strcmp(word, list[i])) return true;
  return false;
}

static const char *const RELATIVE[] = { "", "ftp", "http", "gopher", "nntp", "imap", "wais", "file", "https", "shttp", "mms",
                                        "prospero", "rtsp", "rtsps", "rtspu", "sftp", "svn", "svn+ssh", "ws", "wss" };
static const char *const NETLOC[] = { "", "ftp", "http", "gopher", "nntp", "telnet", "imap", "wais", "file", "mms", "https", "shttp",
                                      "snews", "prospero", "rtsp", "rtsps", "rtspu", "rsync", "svn", "svn+ssh", "sftp", "nfs", "git",
                                      "git+ssh", "ws", "wss", "itms-services" };

void url_free(struct url *u) {
  free(u->scheme); free(u->netloc); free(u->path); free(u->query); free(u->fragment);
  *u = (struct url){ 0 };
}

int url_split(const char *given, struct url *u, const char **why) {
  *u = (struct url){ 0 };
  /* (Control characters and spaces at the start go, and tabs and line ends anywhere.) */
  while (*given && (unsigned char)*given <= 0x20) given++;
  struct buf b = { 0 };
  for (const char *c = given; *c; c++) if (*c != '\t' && *c != '\r' && *c != '\n') buf_addn(&b, c, 1);
  char *s = buf_take(&b), *rest = s;
  char *colon = strchr(s, ':');
  if (colon && colon > s && isalpha((unsigned char)s[0])) {
    bool ok = true;
    for (char *c = s; c < colon; c++) if (!isalnum((unsigned char)*c) && *c != '+' && *c != '-' && *c != '.') ok = false;
    if (ok) {
      u->scheme = keepn(s, (size_t)(colon - s));
      for (char *c = u->scheme; *c; c++) *c = (char)tolower((unsigned char)*c);
      rest = colon + 1;
    }
  }
  if (rest[0] == '/' && rest[1] == '/') {
    size_t delim = 2 + strcspn(rest + 2, "/?#");
    u->netloc = keepn(rest + 2, delim - 2);
    rest += delim;
    if ((strchr(u->netloc, '[') != NULL) != (strchr(u->netloc, ']') != NULL)) {
      free(s);
      url_free(u);
      *why = "Invalid IPv6 URL";
      return -1;
    }
  }
  char *hash = strchr(rest, '#');
  if (hash) { u->fragment = keep(hash + 1); *hash = 0; }
  char *query = strchr(rest, '?');
  if (query) { u->query = keep(query + 1); *query = 0; }
  u->path = keep(rest);
  free(s);
  return 0;
}

static char *unsplit(const char *scheme, const char *netloc, const char *path, const char *query, const char *fragment) {
  struct buf b = { 0 };
  if (scheme && *scheme) { buf_add(&b, scheme); buf_add(&b, ":"); }
  if (netloc) {
    buf_add(&b, "//");
    buf_add(&b, netloc);
    if (*path && *path != '/') buf_add(&b, "/");
  } else if (starts(path, "//")) buf_add(&b, "//");
  buf_add(&b, path);
  if (query) { buf_add(&b, "?"); buf_add(&b, query); }
  if (fragment) { buf_add(&b, "#"); buf_add(&b, fragment); }
  return buf_take(&b);
}

static bool same(const char *a, const char *b) { return (!a && !b) || (a && b && !strcmp(a, b)); }

/* Python's urllib.parse.urljoin. */
static char *urljoin(const char *base, const char *href, const char **why) {
  struct url b, u;
  if (!*base) return keep(href);
  if (!*href) return keep(base);
  if (url_split(base, &b, why) != 0) return NULL;
  if (url_split(href, &u, why) != 0) { url_free(&b); return NULL; }
  char *out = NULL;
  if (!u.scheme && b.scheme) u.scheme = keep(b.scheme);
  if (!same(u.scheme, b.scheme) || (u.scheme && *u.scheme && !in(u.scheme, RELATIVE, COUNT(RELATIVE)))) { out = keep(href); goto done; }
  if (!u.scheme || !*u.scheme || in(u.scheme, NETLOC, COUNT(NETLOC))) {
    if (u.netloc && *u.netloc) { out = unsplit(u.scheme, u.netloc, u.path, u.query, u.fragment); goto done; }
    free(u.netloc);
    u.netloc = b.netloc ? keep(b.netloc) : NULL;
  }
  if (!*u.path) {
    if (!u.query) {
      u.query = b.query ? keep(b.query) : NULL;
      if (!u.fragment) u.fragment = b.fragment ? keep(b.fragment) : NULL;
    }
    out = unsplit(u.scheme, u.netloc, b.path, u.query, u.fragment);
    goto done;
  }
  {
    /* The segments of the base's directory and the reference's path, resolved. */
    struct strings seg = { 0 }, done_ = { 0 };
    if (u.path[0] != '/') {
      char *copy = keep(b.path), *p = copy, *slash;
      struct strings base_parts = { 0 };
      while ((slash = strchr(p, '/'))) { strings_add(&base_parts, keepn(p, (size_t)(slash - p))); p = slash + 1; }
      /* (The last part is not a directory, so it does not count; "" when the base ends in "/".) */
      if (*p) {} else strings_add(&base_parts, keep(""));
      free(copy);
      for (size_t i = 0; i < base_parts.len; i++) { strings_add(&seg, base_parts.items[i]); base_parts.items[i] = NULL; }
      strings_free(&base_parts);
    }
    char *copy = keep(u.path), *p = copy, *slash;
    while ((slash = strchr(p, '/'))) { strings_add(&seg, keepn(p, (size_t)(slash - p))); p = slash + 1; }
    strings_add(&seg, keep(p));
    free(copy);
    if (u.path[0] != '/' && seg.len > 2) {
      /* (Empty segments in the middle would make "//".) */
      size_t w = 1;
      for (size_t i = 1; i + 1 < seg.len; i++) { if (*seg.items[i]) seg.items[w++] = seg.items[i]; else free(seg.items[i]); }
      seg.items[w++] = seg.items[seg.len - 1];
      seg.len = w;
    }
    for (size_t i = 0; i < seg.len; i++) {
      if (!strcmp(seg.items[i], "..")) { if (done_.len) free(done_.items[--done_.len]); }
      else if (strcmp(seg.items[i], ".")) strings_add(&done_, keep(seg.items[i]));
    }
    const char *last = seg.len ? seg.items[seg.len - 1] : "";
    if (!strcmp(last, ".") || !strcmp(last, "..")) strings_add(&done_, keep(""));
    struct buf joined = { 0 };
    for (size_t i = 0; i < done_.len; i++) { if (i) buf_add(&joined, "/"); buf_add(&joined, done_.items[i]); }
    char *path = buf_take(&joined);
    out = unsplit(u.scheme, u.netloc, *path ? path : "/", u.query, u.fragment);
    free(path);
    strings_free(&seg);
    strings_free(&done_);
  }
done:
  url_free(&b);
  url_free(&u);
  return out;
}

/* Python's posixpath.normpath. */
static char *normpath(const char *path) {
  if (!*path) return keep(".");
  int slashes = path[0] != '/' ? 0 : path[1] == '/' && path[2] != '/' ? 2 : 1;
  struct strings parts = { 0 };
  char *copy = keep(path), *rest = NULL;
  for (char *part = strtok_r(copy, "/", &rest); part; part = strtok_r(NULL, "/", &rest)) {
    if (!strcmp(part, ".")) continue;
    if (strcmp(part, "..") || (!slashes && !parts.len) || (parts.len && !strcmp(parts.items[parts.len - 1], ".."))) strings_add(&parts, keep(part));
    else if (parts.len) free(parts.items[--parts.len]);
  }
  free(copy);
  struct buf b = { 0 };
  buf_addn(&b, "//", (size_t)slashes);
  for (size_t i = 0; i < parts.len; i++) { if (i) buf_add(&b, "/"); buf_add(&b, parts.items[i]); }
  strings_free(&parts);
  if (!b.len) buf_add(&b, ".");
  return buf_take(&b);
}

/* Python's posixpath.dirname. */
static char *dirname_of(const char *p) {
  const char *slash = strrchr(p, '/');
  if (!slash) return keep("");
  size_t n = (size_t)(slash - p) + 1, all = 0;
  while (all < n && p[all] == '/') all++;
  if (all < n) while (n > 0 && p[n - 1] == '/') n--;
  return keepn(p, n);
}

static bool scheme_start(const char *s) {
  /* ^[a-z][\w+.-]*: (letters, digits, "_", "+", "." and "-", and any character beyond ASCII) */
  if (!isalpha((unsigned char)*s)) return false;
  for (s++; *s && *s != ':'; s++) if (!isalnum((unsigned char)*s) && *s != '_' && *s != '+' && *s != '.' && *s != '-' && (unsigned char)*s < 0x80) return false;
  return *s == ':';
}

char *join(const char *base, const char *given, const char **why) {
  char *href = strip(given);
  if (!*href || href[0] == '#' || scheme_start(href)) return href;
  char *out;
  if (base[0] == '/' && !starts(href, "//")) {
    char *hash = strchr(href, '#'), *fragment = hash ? hash + 1 : NULL;
    if (hash) *hash = 0;
    href[strcspn(href, "?")] = 0;
    char *dir = dirname_of(base), *joined;
    if (href[0] == '/') joined = keep(href);
    else joined = keepf("%s%s%s", dir, !*dir || ends(dir, "/") ? "" : "/", href);
    char *whole = normpath(joined);
    out = fragment && *fragment ? keepf("%s#%s", whole, fragment) : keep(whole);
    free(whole);
    free(joined);
    free(dir);
  } else out = urljoin(base, href, why);
  free(href);
  return out;
}

char *name_of(const char *url) {
  char *path;
  struct url u;
  const char *why;
  if (strstr(url, "://")) path = url_split(url, &u, &why) == 0 ? keep(u.path) : keep("");
  else path = keep(url), u = (struct url){ 0 };
  size_t n = strlen(path);
  while (n && path[n - 1] == '/') path[--n] = 0;
  const char *slash = strrchr(path, '/');
  char *name = keep(slash ? slash + 1 : path);
  free(path);
  if (!*name) {
    free(name);
    url_free(&u);
    if (url_split(url, &u, &why) == 0 && u.netloc && *u.netloc) name = keep(u.netloc);
    else name = keep(url);
  }
  url_free(&u);
  return name;
}

char *host_of(const char *url) {
  struct url u;
  const char *why;
  if (url_split(url, &u, &why) != 0) return NULL;
  char *host = NULL;
  if (u.netloc) {
    const char *at = strrchr(u.netloc, '@'), *info = at ? at + 1 : u.netloc, *open = strchr(info, '[');
    host = open ? keepn(open + 1, strcspn(open + 1, "]")) : keepn(info, strcspn(info, ":"));
    for (char *c = host; *c && *c != '%'; c++) *c = (char)tolower((unsigned char)*c);
    if (!*host) { free(host); host = NULL; }
  }
  url_free(&u);
  return host;
}

char *fragment_of(const char *url) {
  struct url u;
  const char *why;
  if (url_split(url, &u, &why) != 0) return keep("");
  char *f = keep(u.fragment);
  url_free(&u);
  return f;
}

static int hexval(char c) { return isdigit((unsigned char)c) ? c - '0' : isxdigit((unsigned char)c) ? tolower((unsigned char)c) - 'a' + 10 : -1; }

char *normalise(const char *typed) {
  char *text = strip(typed), *out;
  if (starts(text, "file:")) {
    struct url u;
    const char *why;
    struct buf b = { 0 };
    if (url_split(text, &u, &why) == 0) {
      for (const char *c = u.path; *c; c++) {
        if (*c == '%' && hexval(c[1]) >= 0 && hexval(c[2]) >= 0) { char byte = (char)(hexval(c[1]) * 16 + hexval(c[2])); buf_addn(&b, &byte, 1); c += 2; }
        else buf_addn(&b, c, 1);
      }
      url_free(&u);
    }
    out = utf8_of((const uint8_t *)(b.data ? b.data : ""), b.len);
    free(b.data);
  } else if (text[0] == '/' || starts_nocase(text, "http://") || starts_nocase(text, "https://")) out = keep(text);
  else out = keepf("https://%s", text);
  free(text);
  return out;
}

char *whole_path(const char *given) {
  char cwd[PATH_MAX];
  char *joined = given[0] != '/' && getcwd(cwd, sizeof cwd) ? keepf("%s/%s", cwd, given) : keep(given);
  char *out = normpath(joined);
  free(joined);
  return out;
}
