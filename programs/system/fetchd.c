// build: -pthread -Ipackages/c/include packages/c/ossys.c
/* fetchd: what the browser alone can do for the network, done by a process.

   Without the ossys-netd helper the Net module has only the browser's fetch. This service makes
   two things of it for programs that know nothing of that: names looked up over DNS over
   HTTPS, and a stream to port 80 or 443 carried by fetch: the HTTP request the program writes
   is read here and made again with the Net interface's http-request, and the response handed
   back as HTTP/1.1 bytes, ending the connection (Connection: close). That reaches hosts that
   send CORS headers; anything else is refused at once, saying the helper is needed.

   It is a service started on demand (/sys/services/fetch.json): the Services module listens on
   the socket @ossys-fetchd, and the first connection, which the Net module makes when a name or a
   stream is first wanted with no relay, starts this program with the listening socket as
   descriptor 3. A connection is one lookup or one stream, and has a thread to itself, since a
   call on an interface waits: a server slow to answer one program must not hold up another's
   lookup. Threads are kept for the next connection (one costs a worker to start).

   Both ways the connection carries frames: a type (one byte), a length (four bytes, low first)
   and that many bytes.
     from the module:  R "name 4|6"            look a name up (A or AAAA records)
                       S "host port secure"    a stream to that host and port; secure 1 if the
                                               page is https, where http must become https
                       D bytes                 what the program sent
                       F                       the program will send no more
     to the module:    D bytes                 addresses in text, one to a line; or response bytes
                       F                       the end, in the ordinary way
                       E "error message"       an error of the Net interface by name, and what to
                                               tell the user (it may be empty) */
#define _GNU_SOURCE
#include <ctype.h>
#include <errno.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <strings.h>
#include <sys/socket.h>
#include <unistd.h>
#include <ossys/abi.h>

#define HELPER "needs the ossys-netd helper (see Configure > Network): the browser alone reaches only HTTP and HTTPS servers that allow cross-origin requests"
/* The most of a request that is kept (its head and its body as written). A call on an interface carries at most
   1 MiB, so a body of more than ONE_CALL goes to the Net module in pieces (its http-upload) before it is sent. */
#define REQUEST_LIMIT (16 * 1024 * 1024 + 65536)
#define ONE_CALL (768 * 1024)
#define PIECE 262144
#define MOST_HEADERS 128
#define MOST_THREADS 32

static ossys_handle net;

/* ---- Frames ----------------------------------------------------------------------------- */

static int all(int fd, void *into, size_t n, int writing) {
  char *p = into;
  while (n) {
    ssize_t r = writing ? write(fd, p, n) : read(fd, p, n);
    if (r < 0 && errno == EINTR) continue;
    if (r <= 0) return -1;
    p += r;
    n -= (size_t)r;
  }
  return 0;
}

static int put(int fd, char type, const void *data, size_t len) {
  unsigned char head[5] = { (unsigned char)type, (unsigned char)len, (unsigned char)(len >> 8), (unsigned char)(len >> 16), (unsigned char)(len >> 24) };
  if (all(fd, head, 5, 1) < 0) return -1;
  return len ? all(fd, (void *)(uintptr_t)data, len, 1) : 0;
}

static void fail(int fd, const char *error, const char *format, ...) __attribute__((format(printf, 3, 4)));
static void fail(int fd, const char *error, const char *format, ...) {
  char text[1024];
  int n = snprintf(text, sizeof text, "%s ", error);
  va_list args;
  va_start(args, format);
  vsnprintf(text + n, sizeof text - (size_t)n, format, args);
  va_end(args);
  put(fd, 'E', text, strlen(text));
}

/* The next frame: its type, with its bytes (a zero after them) in *data, to be freed. 0 at the end or for one too large. */
static char get(int fd, char **data, size_t *len) {
  unsigned char head[5];
  *data = NULL;
  if (all(fd, head, 5, 0) < 0) return 0;
  *len = head[1] | (size_t)head[2] << 8 | (size_t)head[3] << 16 | (size_t)head[4] << 24;
  if (*len > (1 << 20) || !(*data = malloc(*len + 1))) return 0;
  if (*len && all(fd, *data, *len, 0) < 0) { free(*data); *data = NULL; return 0; }
  (*data)[*len] = 0;
  return (char)head[0];
}

/* ---- Names: DNS over HTTPS, in the JSON form, from providers that send CORS headers ---------- */

static const char *const DOH[] = { "https://cloudflare-dns.com/dns-query?name=", "https://dns.google/resolve?name=" };

/* The number after "key": in [from, to), or -1. */
static long number_at(const char *from, const char *to, const char *key) {
  const char *p = from;
  size_t n = strlen(key);
  while ((p = memmem(p, (size_t)(to - p), key, n))) {
    p += n;
    while (p < to && isspace((unsigned char)*p)) p++;
    if (p < to && *p == ':') return strtol(p + 1, NULL, 10);
  }
  return -1;
}

/* Reads one provider's answer: 0 with the addresses of the kind wanted in `out` (one to a line), 3 for no such name, -1 for no answer. */
static int doh(const char *base, const char *name, int kind, char *out, size_t room) {
  char url[1024], *u = url + snprintf(url, 256, "%s", base);
  for (const char *c = name; *c && u < url + sizeof url - 16; c++) {
    if (isalnum((unsigned char)*c) || strchr("-_.!~*'()", *c)) *u++ = *c;
    else u += sprintf(u, "%%%02X", (unsigned char)*c);
  }
  sprintf(u, "&type=%s", kind == 6 ? "AAAA" : "A");
  ossys_net_http_header_t accept = { "accept", "application/dns-json" };
  ossys_net_http_request_t request = { "GET", url, { &accept, 1 }, { NULL, 0 }, 10000 };
  ossys_net_http_response_t response;
  ossys_net_error_t error;
  if (ossys_net_network_http_request(net, request, &response, &error) != 0) return -1;
  char *body = NULL;
  size_t size = 0;
  int found = -1;
  for (;;) {
    ossys_bytes piece;
    if (ossys_net_http_body_read(response.body, 65536, &piece, &error) != 0) { size = 0; break; }
    if (piece.len == 0 || size + piece.len > (1 << 20)) break;
    char *grown = realloc(body, size + piece.len + 1);
    if (!grown) { size = 0; break; }
    body = grown;
    memcpy(body + size, piece.data, piece.len);
    size += piece.len;
  }
  ossys_drop(response.body);
  if (size && response.status >= 200 && response.status < 300) {
    const char *end = body + size;
    long status = number_at(body, end, "\"Status\"");
    if (status == 3) found = 3;
    else if (status == 0) {
      found = 0;
      size_t at = 0;
      out[0] = 0;
      const char *p = memmem(body, size, "\"Answer\"", 8);
      /* Each answer is an object: its type (1: A, 28: AAAA) and its data, the address in text. */
      while (p && (p = memchr(p, '{', (size_t)(end - p)))) {
        const char *close = memchr(p, '}', (size_t)(end - p));
        if (!close) break;
        const char *data = memmem(p, (size_t)(close - p), "\"data\"", 6);
        if (data && number_at(p, close, "\"type\"") == (kind == 6 ? 28 : 1)) {
          data = memchr(data + 6, '"', (size_t)(close - data - 6));
          const char *stop = data ? memchr(data + 1, '"', (size_t)(close - data - 1)) : NULL;
          if (stop && at + (size_t)(stop - data) + 1 < room) at += (size_t)sprintf(out + at, "%.*s\n", (int)(stop - data - 1), data + 1);
        }
        p = close + 1;
      }
    }
  }
  free(body);
  return found;
}

static void resolve(int fd, char *ask) {
  char out[4096];
  char *space = strrchr(ask, ' ');
  if (!space) { fail(fd, "invalid", "%s", ""); return; }
  *space = 0;
  for (size_t i = 0; i < sizeof DOH / sizeof *DOH; i++) {
    int r = doh(DOH[i], ask, atoi(space + 1), out, sizeof out);
    if (r == 3) { fail(fd, "no-name", "%s", ""); return; }
    if (r == 0) { put(fd, 'D', out, strlen(out)); put(fd, 'F', NULL, 0); return; }
  }
  fail(fd, "name-unavailable", "names cannot be looked up: neither DNS-over-HTTPS service could be reached");
}

/* ---- Streams: an HTTP request read, made with fetch, and its response written ------------------ */

struct request { char *head; const char *method, *target; ossys_net_http_header_t headers[MOST_HEADERS]; uint32_t count; char *body; size_t length, wanted; };

/* Request headers fetch sets itself or will not send, and response headers that describe the bytes fetch received, not the ones handed on. */
static const char *const FORBIDDEN[] = { "host", "connection", "content-length", "transfer-encoding", "keep-alive", "upgrade", "te", "trailer", "expect", "accept-encoding", "accept-charset",
  "cookie", "cookie2", "date", "dnt", "origin", "referer", "via", "proxy-connection", "access-control-request-headers", "access-control-request-method", NULL };
static const char *const DROPPED[] = { "content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive", NULL };

static int among(const char *const *list, const char *name) {
  for (; *list; list++) if (!strcasecmp(*list, name)) return 1;
  return 0;
}

static const char *header(const struct request *q, const char *name) {
  for (uint32_t i = 0; i < q->count; i++) if (!strcasecmp(q->headers[i].name, name)) return q->headers[i].value;
  return NULL;
}

static char *trim(char *s) {
  while (*s == ' ' || *s == '\t') s++;
  char *end = s + strlen(s);
  while (end > s && (end[-1] == ' ' || end[-1] == '\t' || end[-1] == '\r')) *--end = 0;
  return s;
}

/* Decodes a chunked body in place. 1 with its length, 0 if it is not all there yet. */
static int unchunk(char *b, size_t n, size_t *length) {
  size_t at = 0, out = 0;
  for (;;) {
    char *nl = memchr(b + at, '\n', n - at), *stop;
    if (!nl) return 0;
    unsigned long size = strtoul(b + at, &stop, 16);
    if (stop == b + at) { *length = 0; return 1; }
    at = (size_t)(nl - b) + 1;
    if (size == 0) {
      /* Trailers, up to a blank line. */
      for (;;) {
        char *end = memchr(b + at, '\n', n - at);
        if (!end) return 0;
        int blank = end == b + at || (end == b + at + 1 && b[at] == '\r');
        at = (size_t)(end - b) + 1;
        if (blank) break;
      }
      *length = out;
      return 1;
    }
    if (size > n - at) return 0;
    memmove(b + out, b + at, size);
    out += size;
    at += size;
    if (at < n && b[at] == '\r') at++;
    if (at < n && b[at] == '\n') at++;
    else if (at >= n) return 0;
  }
}

/* Reads an HTTP/1.x request from what has come. 1 if it is whole, 0 if there is more to come, -1 if it is not HTTP. */
static int parse(const char *b, size_t n, int finished, struct request *q) {
  size_t end = 0;
  for (size_t i = 0; i + 1 < n && !end; i++) {
    if (b[i] == '\n' && b[i + 1] == '\n') end = i + 2;
    else if (i + 3 < n && !memcmp(b + i, "\r\n\r\n", 4)) end = i + 4;
  }
  int more = finished ? -1 : 0;
  if (!end) return more;
  char *line = q->head = malloc(end + 1);
  q->body = malloc(n - end + 1);
  if (!line || !q->body || memchr(b, 0, end)) return -1;
  memcpy(line, b, end);
  line[end] = 0;
  /* "METHOD target HTTP/1.x" */
  char *next = strchr(line, '\n'), *target = strchr(line, ' '), *version = target ? strchr(target + 1, ' ') : NULL;
  *next++ = 0;
  if (!version || target == line) return -1;
  *target++ = *version++ = 0;
  version = trim(version);
  for (char *c = line; *c; c++) { if (!isalpha((unsigned char)*c)) return -1; *c = (char)toupper((unsigned char)*c); }
  if (!*target || strpbrk(target, " \t\r") || (strcmp(version, "HTTP/1.1") && strcmp(version, "HTTP/1.0"))) return -1;
  q->method = line;
  q->target = target;
  q->count = 0;
  for (line = next; line && *line; line = next) {
    next = strchr(line, '\n');
    if (next) *next++ = 0;
    if (!*trim(line)) continue;
    char *colon = strchr(line, ':');
    if (!colon || colon == line || q->count == MOST_HEADERS) return -1;
    *colon = 0;
    q->headers[q->count++] = (ossys_net_http_header_t){ trim(line), trim(colon + 1) };
  }
  const char *coding = header(q, "transfer-encoding"), *length = header(q, "content-length");
  memcpy(q->body, b + end, n - end);
  if (coding && strcasestr(coding, "chunked")) return unchunk(q->body, n - end, &q->length) ? 1 : more;
  char *stop = NULL;
  q->length = length ? strtoul(length, &stop, 10) : 0;
  if (length && (*stop || *length == '-')) return -1;
  if (n - end >= q->length) return 1;
  /* With its length known, there is no use in looking again before that much has come. */
  q->wanted = end + q->length;
  return more;
}

static const char *reason(unsigned status) {
  static const struct { unsigned status; const char *text; } known[] = { { 200, "OK" }, { 201, "Created" }, { 204, "No Content" }, { 206, "Partial Content" },
    { 301, "Moved Permanently" }, { 302, "Found" }, { 304, "Not Modified" }, { 400, "Bad Request" }, { 401, "Unauthorized" }, { 403, "Forbidden" }, { 404, "Not Found" },
    { 500, "Internal Server Error" }, { 502, "Bad Gateway" }, { 503, "Service Unavailable" } };
  for (size_t i = 0; i < sizeof known / sizeof *known; i++) if (known[i].status == status) return known[i].text;
  return "Status";
}

/* Makes the request with fetch and writes the response back. */
static void carry(int fd, struct request *q, const char *host, int https) {
  char *url;
  if (!strncasecmp(q->target, "http://", 7) || !strncasecmp(q->target, "https://", 8)) url = strdup(q->target);
  else {
    const char *named = header(q, "host");
    char *to = strdup(named ? named : host), *port = to ? strrchr(to, ':') : NULL;
    if (https && port && (!strcmp(port, ":80") || !strcmp(port, ":443"))) *port = 0;
    if (!to || asprintf(&url, "%s://%s%s%s", https ? "https" : "http", to, q->target[0] == '/' ? "" : "/", q->target) < 0) url = NULL;
    free(to);
  }
  if (!url) { fail(fd, "io", "%s", ""); return; }
  ossys_net_http_header_t sent[MOST_HEADERS];
  uint32_t count = 0;
  for (uint32_t i = 0; i < q->count; i++) {
    const char *name = q->headers[i].name;
    if (!among(FORBIDDEN, name) && strncasecmp(name, "proxy-", 6) && strncasecmp(name, "sec-", 4)) sent[count++] = q->headers[i];
  }
  ossys_net_http_request_t request = { q->method, url, { sent, count }, { (const uint8_t *)q->body, (uint32_t)q->length }, 0 };
  ossys_net_http_response_t response;
  ossys_net_error_t error;
  int r;
  if (q->length <= ONE_CALL) r = ossys_net_network_http_request(net, request, &response, &error);
  else {
    /* Too much for one call: written to the module a piece at a time, and sent from there. */
    ossys_handle upload;
    request.body.len = 0;
    r = ossys_net_network_create_upload(net, &upload, &error);
    if (r == 0) {
      for (size_t at = 0; r == 0 && at < q->length; at += PIECE) {
        size_t piece = q->length - at < PIECE ? q->length - at : PIECE;
        r = ossys_net_http_upload_write(upload, (ossys_bytes){ (const uint8_t *)q->body + at, (uint32_t)piece }, &error);
      }
      if (r == 0) r = ossys_net_http_upload_send(upload, request, &response, &error);
      ossys_drop(upload);
    }
    if (r == 1 && (error == OSSYS_NET_ERROR_MESSAGE_SIZE || error == OSSYS_NET_ERROR_TOO_MANY)) {
      fail(fd, "message-size", "a request to %.200s with a body of %u bytes is more than can be kept for sending (16 MiB, and 64 MiB for all programs together); a larger one %s", host, (unsigned)q->length, HELPER);
      free(url);
      return;
    }
  }
  if (r != 0) {
    fail(fd, r == 1 && error == OSSYS_NET_ERROR_NETWORK_DOWN ? "network-down" : "connection-reset",
         "fetch of %.300s failed (%s): the host may not allow cross-origin requests, and reaching it otherwise %s", url, r == 1 ? ossys_net_error_name(error) : ossys_error(), HELPER);
    free(url);
    return;
  }
  free(url);
  size_t room = 256, at;
  for (uint32_t i = 0; i < response.headers.len; i++) room += strlen(response.headers.items[i].name) + strlen(response.headers.items[i].value) + 4;
  char *head = malloc(room + strlen(response.status_text));
  if (!head) { ossys_drop(response.body); return; }
  at = (size_t)sprintf(head, "HTTP/1.1 %u %s\r\n", response.status, *response.status_text ? response.status_text : reason(response.status));
  for (uint32_t i = 0; i < response.headers.len; i++) {
    if (!among(DROPPED, response.headers.items[i].name)) at += (size_t)sprintf(head + at, "%s: %s\r\n", response.headers.items[i].name, response.headers.items[i].value);
  }
  at += (size_t)sprintf(head + at, "Connection: close\r\n\r\n");
  int gone = put(fd, 'D', head, at) < 0;
  free(head);
  int bodiless = !strcmp(q->method, "HEAD") || response.status == 204 || response.status == 304;
  while (!gone && !bodiless) {
    ossys_bytes piece;
    ossys_release();
    if (ossys_net_http_body_read(response.body, PIECE, &piece, &error) != 0) {
      fail(fd, "connection-reset", "the response from %.200s broke off", host);
      gone = 1;
    } else if (piece.len == 0) break;
    else gone = put(fd, 'D', piece.data, piece.len) < 0;
  }
  ossys_drop(response.body);
  if (!gone) put(fd, 'F', NULL, 0);
}

static void stream(int fd, char *ask) {
  char host[256];
  int port = 0, secure = 0;
  if (sscanf(ask, "%255s %d %d", host, &port, &secure) != 3) { fail(fd, "invalid", "%s", ""); return; }
  if (port != 80 && port != 443) { fail(fd, "network-unreachable", "a connection to port %d %s", port, HELPER); return; }
  char *sent = NULL, *data;
  size_t size = 0, len, wanted = 0;
  for (;;) {
    char type = get(fd, &data, &len);
    if (type != 'D' && type != 'F') { free(data); break; }
    if (type == 'D' && len) {
      char *grown = size + len <= REQUEST_LIMIT ? realloc(sent, size + len) : NULL;
      if (!grown) {
        free(data);
        fail(fd, "message-size", "a request of more than %d MiB to %s:%d %s", REQUEST_LIMIT >> 20, host, port, HELPER);
        break;
      }
      sent = grown;
      memcpy(sent + size, data, len);
      size += len;
    }
    free(data);
    if (size == 0) { if (type == 'F') break; else continue; }
    if ((unsigned char)sent[0] == 0x16 && (size < 2 || sent[1] == 3)) {
      /* A TLS ClientHello: the program is doing TLS itself, which needs a real connection. */
      fail(fd, "not-supported", "a TLS connection to %s:%d %s; programs without a relay can reach https: URLs through ossys.net (the interface's http-request)", host, port, HELPER);
      break;
    }
    if (size < wanted && type != 'F') continue;
    struct request q = { 0 };
    int whole = parse(sent, size, type == 'F', &q);
    wanted = q.wanted;
    if (whole < 0) fail(fd, "not-supported", "what was sent to %s:%d is not an HTTP request, and anything else %s", host, port, HELPER);
    else if (whole) carry(fd, &q, host, port == 443 || secure);
    free(q.head);
    free(q.body);
    if (whole) break;
  }
  free(sent);
}

/* ---- Connections, a thread to each ----------------------------------------------------------- */

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t work = PTHREAD_COND_INITIALIZER;
static int waiting[256], first, held, idle, threads;

static void *serve(void *unused) {
  (void)unused;
  for (;;) {
    pthread_mutex_lock(&lock);
    idle++;
    while (!held) pthread_cond_wait(&work, &lock);
    idle--;
    int fd = waiting[first];
    first = (first + 1) % 256;
    held--;
    pthread_mutex_unlock(&lock);
    char *ask;
    size_t len;
    char type = get(fd, &ask, &len);
    if (type == 'R') resolve(fd, ask);
    else if (type == 'S') stream(fd, ask);
    free(ask);
    close(fd);
    ossys_release();
  }
  return NULL;
}

int main(void) {
  const char *fds = getenv("LISTEN_FDS");
  if (!fds || atoi(fds) < 1) {
    fputs("fetchd: this is the service Fetch, started by its socket (see *services Fetch); it is not run by hand\n", stderr);
    return 2;
  }
  if (ossys_lookup(OSSYS_NET_NETWORK, &net) != 0) {
    fprintf(stderr, "fetchd: no Net module (%s)\n", ossys_error());
    return 2;
  }
  signal(SIGPIPE, SIG_IGN);
  for (;;) {
    int fd = accept(3, NULL, NULL);
    if (fd < 0) {
      if (errno == EINTR) continue;
      perror("fetchd: accept");
      return 1;
    }
    pthread_mutex_lock(&lock);
    if (held == 256) { pthread_mutex_unlock(&lock); close(fd); continue; }
    waiting[(first + held++) % 256] = fd;
    /* Another thread if those there are all busy (with this one counted: `held` may be more than one). */
    if (idle < held && threads < MOST_THREADS) {
      pthread_t t;
      if (pthread_create(&t, NULL, serve, NULL) == 0) { pthread_detach(t); threads++; }
    }
    pthread_cond_signal(&work);
    pthread_mutex_unlock(&lock);
  }
}
