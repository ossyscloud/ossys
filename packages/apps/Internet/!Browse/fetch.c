/* Fetching: the ways there are, tried in turn. A path is read from the filing system. An address
   goes, through the ossys-netd helper, to curl first (it reaches anything, over a real socket);
   otherwise to the browser's own fetch (the Net module's http-request), which reaches any site
   that sends CORS headers. */
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <unistd.h>
#include "browse.h"

static const char *const PICTURE_EXTENSIONS[][2] = {
  { "png", "image/png" }, { "gif", "image/gif" }, { "jpg", "image/jpeg" }, { "jpeg", "image/jpeg" }, { "webp", "image/webp" }, { "svg", "image/svg+xml" },
};

const char *guess_type(const char *path) {
  const char *slash = strrchr(path, '/'), *name = slash ? slash + 1 : path, *dot = strrchr(name, '.');
  if (!dot) dot = name + strlen(name);
  char ext[16];
  size_t n = strlen(dot + (*dot == '.'));
  if (!*dot || n >= sizeof ext) return "text/plain";
  for (size_t i = 0; i <= n; i++) ext[i] = (char)tolower((unsigned char)dot[1 + i]);
  if (!strcmp(ext, "html") || !strcmp(ext, "htm")) return "text/html";
  if (!strcmp(ext, "json")) return "application/json";
  for (size_t i = 0; i < COUNT(PICTURE_EXTENSIONS); i++) if (!strcmp(ext, PICTURE_EXTENSIONS[i][0])) return PICTURE_EXTENSIONS[i][1];
  return "text/plain";
}

void fetched_free(struct fetched *f) {
  free(f->url); free(f->kind); free(f->data);
  for (size_t i = 0; i < f->headers_len; i++) { free(f->headers[i].name); free(f->headers[i].value); }
  free(f->headers);
  *f = (struct fetched){ 0 };
}

const char *header(const struct fetched *f, const char *name) {
  const char *v = NULL;
  for (size_t i = 0; i < f->headers_len; i++) if (!strcmp(f->headers[i].name, name)) v = f->headers[i].value;
  return v;
}

static bool read_file(const char *path, size_t limit, uint8_t **data, size_t *len) {
  int fd = open(path, O_RDONLY);
  if (fd < 0) return false;
  struct buf b = { 0 };
  char piece[65536];
  ssize_t got = 0;
  while (b.len < limit && (got = read(fd, piece, b.len + sizeof piece > limit ? limit - b.len : sizeof piece)) > 0) buf_addn(&b, piece, (size_t)got);
  int saved = errno;
  close(fd);
  if (got < 0) { free(b.data); errno = saved; return false; }
  *len = b.len;
  *data = (uint8_t *)buf_take(&b);
  return true;
}

/* ---- The browser's fetch ---- */

static ossys_handle net;

/* The Net interface, looked up again (once) if the module has been loaded again since. */
static int net_handle(bool again, char **why) {
  if (again && net) { ossys_drop(net); net = 0; }
  if (!net && ossys_lookup(OSSYS_NET_NETWORK, &net) != 0) { net = 0; *why = keep("network-down: the Net module is not loaded"); return -1; }
  return 0;
}

static bool revoked(void) { return starts(ossys_error(), "revoked"); }

static bool relay(void) {
  char *why = NULL;
  ossys_net_status_t st;
  for (int tries = 0; tries < 2; tries++) {
    if (net_handle(tries > 0, &why) != 0) { free(why); return false; }
    if (ossys_net_network_status(net, &st) == 0) return st.transport == OSSYS_NET_TRANSPORT_RELAY;
    if (!revoked()) return false;
  }
  return false;
}

static char *net_error(ossys_net_error_t e) {
  const char *code = ossys_net_error_name(e), *message = "";
  /* (While a WireGuard tunnel is on, the Net module has a request to an address the tunnel carries made through it, by
     the service Carrier, never by the browser's fetch outside it: so this is the tunnel not working, or refusing the
     address. The browser's fetch fails so too when a site does not allow cross-origin requests. The log says which.) */
  if (e == OSSYS_NET_ERROR_NETWORK_UNREACHABLE)
    return keepf("%s: refused, or not allowed by the site: an address the WireGuard tunnel carries is never fetched outside it (see the log, or tunnel status)", code);
  ossys_net_status_t st;
  if (e != OSSYS_NET_ERROR_NO_NAME && e != OSSYS_NET_ERROR_INTR && e != OSSYS_NET_ERROR_TIMED_OUT && e != OSSYS_NET_ERROR_INVALID &&
      net && ossys_net_network_status(net, &st) == 0)
    message = st.message;
  return *message ? keepf("%s: %s", code, message) : keep(code);
}

static int by_browser(const char *url, size_t limit, struct fetched *out, char **why) {
  ossys_net_http_header_t accept = { "Accept", "text/html,application/xhtml+xml,*/*;q=0.8" };
  ossys_net_http_request_t request = { "GET", url, { &accept, 1 }, { NULL, 0 }, 30000 };
  ossys_net_http_response_t r;
  ossys_net_error_t e;
  int got = -1;
  for (int tries = 0; tries < 2; tries++) {
    if (net_handle(tries > 0, why) != 0) return -1;
    got = ossys_net_network_http_request(net, request, &r, &e);
    if (got != -1 || !revoked()) break;
  }
  if (got == 1) { *why = net_error(e); return -1; }
  if (got != 0) { *why = keep("network-down: the Net module is not answering"); return -1; }
  *out = (struct fetched){ 0 };
  out->url = keep(*r.url ? r.url : url);
  const char *kind = "";
  for (uint32_t i = 0; i < r.headers.len; i++) if (!strcasecmp(r.headers.items[i].name, "Content-Type")) { kind = r.headers.items[i].value; break; }
  out->kind = keep(kind);
  out->status = r.status;
  ossys_handle body = r.body;
  struct buf b = { 0 };
  buf_addn(&b, "", 0);
  while (b.len < limit) {
    ossys_bytes piece;
    size_t want = limit - b.len < (1u << 18) ? limit - b.len : (1u << 18);
    if (ossys_net_http_body_read(body, (uint32_t)want, &piece, &e) != 0) {
      ossys_drop(body);
      free(b.data);
      fetched_free(out);
      *why = keep(ossys_net_error_name(e));
      return -1;
    }
    if (!piece.len) break;
    buf_addn(&b, (const char *)piece.data, piece.len);
  }
  ossys_drop(body);
  out->len = b.len;
  out->data = (uint8_t *)buf_take(&b);
  return 0;
}

/* ---- curl through the helper ---- */

static ossys_handle fs_root(void) {
  static ossys_handle fs;
  ossys_handle root = 0;
  ossys_fs_errno_t problem;
  if (!fs && ossys_lookup(OSSYS_FS_FILESWITCH, &fs) != 0) return 0;
  if (ossys_fs_fileswitch_root(fs, &root, &problem) != 0) return 0;
  return root;
}

/* Runs a program with its output and errors going to files, and waits for it: its status as
   Python's subprocess gives it (the signal, negated, if one ended it), or -1000 if it would not start. */
static int run(const char *const argv[], const char *out, const char *err) {
  static ossys_handle procs;
  ossys_handle root = fs_root(), stdio[3] = { 0, 0, 0 }, child;
  ossys_fs_errno_t problem;
  ossys_kernel_error_t why;
  if (!root || (!procs && ossys_lookup(OSSYS_KERNEL_PROCESS, &procs) != 0)) { if (root) ossys_drop(root); return -1000; }
  const char *paths[3] = { "dev/null", out + 1, err + 1 };
  for (int i = 0; i < 3; i++) {
    uint32_t flags = i == 0 ? OSSYS_FS_OPEN_FLAGS_READ : OSSYS_FS_OPEN_FLAGS_WRITE | OSSYS_FS_OPEN_FLAGS_CREATE | OSSYS_FS_OPEN_FLAGS_TRUNCATE;
    if (ossys_fs_descriptor_open_at(root, paths[i], flags, 0644, &stdio[i], &problem) == 0) continue;
    for (int j = 0; j < i; j++) ossys_drop(stdio[j]);
    ossys_drop(root);
    return -1000;
  }
  ossys_drop(root);
  uint32_t argc = 0;
  while (argv[argc]) argc++;
  char cwd[256];
  /* (The descriptors move to the program, started or not.) */
  if (ossys_kernel_process_start(procs, argv[0], (ossys_string_list_t){ (const char **)argv, argc }, (ossys_string_string_tuple_list_option_t){ false, { NULL, 0 } },
                                 getcwd(cwd, sizeof cwd) ? cwd : "/", (ossys_handle_list_t){ stdio, 3 }, (ossys_kernel_preopen_list_t){ NULL, 0 }, 0, &child, &why) != 0)
    return -1000;
  ossys_kernel_exit_status_t status = { 0, 0 };
  int r = ossys_kernel_child_wait(child, &status);
  ossys_drop(child);
  if (r != 0) return -1000;
  return status.signal_ ? -(int)status.signal_ : status.code;
}

static int by_curl(const char *url, size_t limit, struct fetched *out, char **why) {
  /* (A part of /tmp that confined programs do not have: curl would follow a link put in place of a file it writes. ADR 0178.) */
  char dir[] = "/tmp/.ossys/browse-XXXXXX";
  mkdir("/tmp/.ossys", 0700);
  if (!mkdtemp(dir)) { *why = keep(strerror(errno)); return -1; }
  char *head = keepf("%s/head", dir), *body = keepf("%s/body", dir), *so = keepf("%s/out", dir), *se = keepf("%s/err", dir), *most = keepf("%zu", limit);
  const char *argv[] = { CURL, "-sS", "-L", "--compressed", "--max-time", "30", "--max-filesize", most, "--proto", "=http,https", "--proto-redir", "=http,https",
                         "-A", AGENT, "-D", head, "-o", body, "-w", "%{url_effective}\n%{content_type}\n%{http_code}", "--", url, NULL };
  int code = run(argv, so, se);
  uint8_t *said = NULL, *written = NULL, *heads = NULL, *data = NULL;
  size_t said_len = 0, written_len = 0, heads_len = 0, data_len = 0;
  int result = -1;
  read_file(se, 1 << 20, &said, &said_len);
  read_file(so, 1 << 20, &written, &written_len);
  if (code == -1000) *why = keep("curl could not be started");
  else if (code) {
    /* What curl said last, or its status. */
    char *text = utf8_of(said ? said : (const uint8_t *)"", said_len), *all = strip(text), *last = all;
    free(text);
    for (char *c = all; *c; c++) if (*c == '\n' || *c == '\r') last = c + 1;
    *why = *all ? keep(last) : keepf("curl failed (%d)", code);
    free(all);
  } else if (!read_file(head, 16 << 20, &heads, &heads_len) || !read_file(body, limit, &data, &data_len)) *why = keep(strerror(errno));
  else {
    char *w = utf8_of(written ? written : (const uint8_t *)"", written_len), *lines[3] = { "", "", "" }, *rest = w;
    for (int i = 0; i < 3 && rest; i++) {
      char *nl = strchr(rest, '\n');
      lines[i] = rest;
      if (nl) *nl = 0;
      rest = nl ? nl + 1 : NULL;
    }
    *out = (struct fetched){ 0 };
    out->url = keep(*lines[0] ? lines[0] : url);
    out->kind = keep(lines[1]);
    out->status = atoi(lines[2]);
    free(w);
    /* The headers of the last response (after redirects), names in lower case. */
    char *h = keepn((const char *)(heads ? heads : (const uint8_t *)""), heads_len), *block, *line;
    size_t k = 0;
    for (size_t j = 0; h[j]; j++) if (h[j] != '\r') h[k++] = h[j];
    h[k] = 0;
    char *trimmed = strip(h);
    free(h);
    block = trimmed;
    for (char *at = trimmed; (at = strstr(at, "\n\n")); at += 2) block = at + 2;
    line = strchr(block, '\n');
    while (line) {
      char *start = line + 1, *end = strchr(start, '\n');
      if (end) *end = 0;
      char *colon = strchr(start, ':');
      char *name = keepn(start, colon ? (size_t)(colon - start) : strlen(start)), *value = keep(colon ? colon + 1 : "");
      char *n = strip(name), *v = strip(value);
      free(name);
      free(value);
      for (char *c = n; *c; c++) *c = (char)tolower((unsigned char)*c);
      size_t i;
      for (i = 0; i < out->headers_len && strcmp(out->headers[i].name, n); i++) {}
      if (i < out->headers_len) { free(out->headers[i].value); out->headers[i].value = v; free(n); }
      else {
        out->headers = regrab(out->headers, (out->headers_len + 1) * sizeof *out->headers);
        out->headers[out->headers_len++] = (struct header){ n, v };
      }
      line = end;
    }
    free(trimmed);
    out->data = data;
    out->len = data_len;
    data = NULL;
    result = 0;
  }
  free(said); free(written); free(heads); free(data);
  unlink(head); unlink(body); unlink(so); unlink(se);
  rmdir(dir);
  free(head); free(body); free(so); free(se); free(most);
  return result;
}

int fetch(const char *url, size_t limit, struct fetched *out, struct strings *reasons) {
  *out = (struct fetched){ 0 };
  if (url[0] == '/') {
    char *path = keepn(url, strcspn(url, "#"));
    if (!read_file(path, limit, &out->data, &out->len)) {
      strings_add(reasons, keep(strerror(errno)));
      free(path);
      return -1;
    }
    out->url = keep(url);
    out->kind = keep(guess_type(path));
    out->status = 200;
    free(path);
    return 0;
  }
  struct stat st;
  bool helper = relay() && stat(CURL, &st) == 0;
  for (int way = helper ? 0 : 1; way < 2; way++) {
    char *why = NULL;
    if ((way == 0 ? by_curl : by_browser)(url, limit, out, &why) == 0) return 0;
    strings_add(reasons, keepf("%s: %s", way == 0 ? "curl through the helper" : "the browser's fetch", why ? why : "failed"));
    free(why);
  }
  if (!relay()) strings_add(reasons, keep("there is no relay helper for curl to use (Configure > Network)"));
  return -1;
}
