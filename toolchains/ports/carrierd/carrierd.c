/* carrierd: programs' HTTP requests carried through the WireGuard tunnel (ADR 0143).

   A program's HTTP request made through the Net module (its http-request, an upload's send) is the browser's fetch,
   which leaves by the browser's own network and cannot go through a tunnel. While a tunnel is on, the Net module
   hands a request to an address the tunnel carries to this service instead, which makes it with libcurl over
   ordinary sockets: so each connection, each hop of a redirect and each name looked up is a socket or a lookup of
   this process, which the Net module routes through the tunnel, or refuses, as it does any program's. Nothing here
   knows of the tunnel, and nothing here can send outside it what the module would not.

   It is a service started on demand (/sys/services/carrier.json): the Services module listens on the socket
   @ossys-tunnel-http, where only modules may connect (net-local.ts), and the first connection starts this program
   with the listening socket as descriptor 3. A connection is one request. One thread and libcurl's multi interface,
   so connections to servers are kept and used again by the requests that follow (a program that makes many small
   ones pays for one TLS handshake); it ends when it has had no request for IDLE_MS, and the next starts it again.

   Both ways the connection carries frames: a type (one byte), a length (four bytes, low first) and that many bytes.
     from the module:  N                                    (first, if at all) a redirect is not followed: it is the answer
                       Q "METHOD\nURL\nname: value\n..."   the request (the module has checked the URL and the headers)
                       D bytes                              a piece of its body
                       F                                    the body's end: the request is made now
     to the module:    H "status\nURL\nstatus text\nname: value\n..."   the response's head (the last one's, after any
                                                            redirects; the URL where it came from)
                       D bytes                              a piece of its body, decoded (gzip, deflate)
                       F                                    the end, in the ordinary way
                       E "error message"                    an error of the Net interface by name, and what to say
   The module closing the connection gives the request up. What waits for the module is at most HELD for a
   connection: the transfer is paused meanwhile, so a program slow to read holds little here. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <time.h>
#include <unistd.h>
#include <curl/curl.h>

#define MOST_CONNS 64
#define FRAME_LIMIT (1 << 20)
#define BODY_LIMIT (16 * 1024 * 1024)
#define HEAD_LIMIT (256 * 1024)
#define HELD (256 * 1024)
#define IDLE_MS 60000
#define MOST_CURL_FDS 256

struct conn {
  int fd;
  unsigned char *in, *out;
  size_t in_len, in_cap, out_at, out_len, out_cap;
  char *ask, *body, *head, *text;
  size_t body_len, body_cap, head_len, head_cap;
  CURL *easy;
  struct curl_slist *headers;
  bool stay, asked, started, head_sent, paused, closing, dead;
  char error[CURL_ERROR_SIZE];
};

static struct conn *conns[MOST_CONNS];
static int nconns;
static CURLM *multi;

static bool grow(void *buffer, size_t *cap, size_t want) {
  if (want <= *cap) return true;
  size_t n = *cap ? *cap : 4096;
  while (n < want) n *= 2;
  void *p = realloc(*(void **)buffer, n);
  if (!p) return false;
  *(void **)buffer = p;
  *cap = n;
  return true;
}

/* ---- To the module ------------------------------------------------------------------------ */

static void emit(struct conn *c, char type, const void *data, size_t len) {
  if (c->dead || c->closing) return;
  if (!grow(&c->out, &c->out_cap, c->out_len + 5 + len)) { c->dead = true; return; }
  unsigned char *h = c->out + c->out_len;
  h[0] = (unsigned char)type, h[1] = (unsigned char)len, h[2] = (unsigned char)(len >> 8), h[3] = (unsigned char)(len >> 16), h[4] = (unsigned char)(len >> 24);
  if (len) memcpy(h + 5, data, len);
  c->out_len += 5 + len;
}

static void fail(struct conn *c, const char *error, const char *format, ...) __attribute__((format(printf, 3, 4)));
static void fail(struct conn *c, const char *error, const char *format, ...) {
  char text[1024];
  int n = snprintf(text, sizeof text, "%s ", error);
  va_list args;
  va_start(args, format);
  vsnprintf(text + n, sizeof text - (size_t)n, format, args);
  va_end(args);
  emit(c, 'E', text, strlen(text));
  c->closing = true;
}

/* Writes what waits for the module; a paused transfer goes on once most of it has gone. */
static void drain(struct conn *c) {
  while (!c->dead && c->out_at < c->out_len) {
    ssize_t w = write(c->fd, c->out + c->out_at, c->out_len - c->out_at);
    if (w < 0) {
      if (errno == EAGAIN || errno == EINTR) break;
      c->dead = true;
      return;
    }
    c->out_at += (size_t)w;
  }
  if (c->out_at == c->out_len) c->out_at = c->out_len = 0;
  if (c->paused && c->easy && c->out_len - c->out_at < HELD / 2) {
    c->paused = false;
    curl_easy_pause(c->easy, CURLPAUSE_CONT);
  }
  if (c->closing && c->out_at == c->out_len) c->dead = true;
}

/* ---- The response ------------------------------------------------------------------------- */

/* Each line of a response's head as it comes. A status line starts a head afresh, so that what is kept at the end is
   the last response's alone (not a redirect's before it, nor a 100's). */
static size_t on_header(char *line, size_t size, size_t n, void *arg) {
  struct conn *c = arg;
  size_t len = size * n;
  if (c->head_sent) return len; /* (trailers) */
  while (len && (line[len - 1] == '\n' || line[len - 1] == '\r')) len--;
  if (len >= 5 && !memcmp(line, "HTTP/", 5)) {
    c->head_len = 0;
    free(c->text);
    char *space = memchr(line, ' ', len), *text = space ? memchr(space + 1, ' ', len - (size_t)(space + 1 - line)) : NULL;
    c->text = text ? strndup(text + 1, len - (size_t)(text + 1 - line)) : NULL;
    return size * n;
  }
  /* (A line that is no "name: value", a folded one among them, is left out.) */
  if (!len || line[0] == ' ' || line[0] == '\t' || !memchr(line, ':', len) || memchr(line, 0, len)) return size * n;
  if (c->head_len + len + 1 > HEAD_LIMIT || !grow(&c->head, &c->head_cap, c->head_len + len + 1)) return 0;
  memcpy(c->head + c->head_len, line, len);
  c->head[c->head_len + len] = '\n';
  c->head_len += len + 1;
  return size * n;
}

/* The H frame: sent when the last response's body starts, or at its end if it has none. */
static void send_head(struct conn *c) {
  if (c->head_sent) return;
  c->head_sent = true;
  long status = 0;
  char *url = NULL;
  curl_easy_getinfo(c->easy, CURLINFO_RESPONSE_CODE, &status);
  curl_easy_getinfo(c->easy, CURLINFO_EFFECTIVE_URL, &url);
  char *first;
  int n = asprintf(&first, "%ld\n%s\n%s\n", status, url ? url : "", c->text ? c->text : "");
  if (n < 0 || !grow(&c->out, &c->out_cap, c->out_len + 5 + (size_t)n + c->head_len)) { c->dead = true; return; }
  size_t len = (size_t)n + c->head_len;
  unsigned char *h = c->out + c->out_len;
  h[0] = 'H', h[1] = (unsigned char)len, h[2] = (unsigned char)(len >> 8), h[3] = (unsigned char)(len >> 16), h[4] = (unsigned char)(len >> 24);
  memcpy(h + 5, first, (size_t)n);
  if (c->head_len) memcpy(h + 5 + n, c->head, c->head_len);
  c->out_len += 5 + len;
  free(first);
}

static size_t on_body(char *data, size_t size, size_t n, void *arg) {
  struct conn *c = arg;
  if (c->dead) return 0;
  if (c->out_len - c->out_at >= HELD) { c->paused = true; return CURL_WRITEFUNC_PAUSE; }
  send_head(c);
  emit(c, 'D', data, size * n);
  return c->dead ? 0 : size * n;
}

/* ---- The request -------------------------------------------------------------------------- */

static bool has_header(struct conn *c, const char *name) {
  size_t n = strlen(name);
  for (struct curl_slist *h = c->headers; h; h = h->next) if (!strncasecmp(h->data, name, n) && (h->data[n] == ':' || h->data[n] == ';')) return true;
  return false;
}

/* Makes the request the module asked for. */
static void start(struct conn *c) {
  c->started = true;
  char *method = c->ask, *url = strchr(method, '\n'), *line = url ? strchr(url + 1, '\n') : NULL;
  if (!url || !line) { fail(c, "invalid", "%s", ""); return; }
  *url++ = 0, *line++ = 0;
  for (char *next; *line; line = next) {
    next = strchr(line, '\n');
    if (next) *next++ = 0; else next = line + strlen(line);
    char *colon = strchr(line, ':');
    if (!colon || colon == line) continue;
    /* (A header with no value is written "name;" for libcurl, to which "name:" means one not to send.) */
    if (!colon[1 + strspn(colon + 1, " \t")]) { colon[0] = ';'; colon[1] = 0; }
    struct curl_slist *more = curl_slist_append(c->headers, line);
    if (!more) { fail(c, "io", "%s", ""); return; }
    c->headers = more;
  }
  CURL *e = c->easy = curl_easy_init();
  if (!e) { fail(c, "io", "%s", ""); return; }
  bool sends = false;
  if (!strcmp(method, "HEAD")) curl_easy_setopt(e, CURLOPT_NOBODY, 1L);
  else if (strcmp(method, "GET")) {
    /* A body goes with POST, PUT and PATCH (of no bytes too), and with any other method that was given one. */
    sends = c->body_len || !strcmp(method, "POST") || !strcmp(method, "PUT") || !strcmp(method, "PATCH");
    if (sends) {
      curl_easy_setopt(e, CURLOPT_POST, 1L);
      curl_easy_setopt(e, CURLOPT_POSTFIELDS, c->body ? c->body : "");
      curl_easy_setopt(e, CURLOPT_POSTFIELDSIZE_LARGE, (curl_off_t)c->body_len);
    }
    if (strcmp(method, "POST")) curl_easy_setopt(e, CURLOPT_CUSTOMREQUEST, method);
  }
  /* What libcurl would add of its own and a browser's fetch does not: a form's Content-Type, and Expect. */
  struct curl_slist *more = curl_slist_append(c->headers, "Expect:");
  if (more && sends && !has_header(c, "content-type")) more = curl_slist_append(c->headers = more, "Content-Type:");
  if (!more) { fail(c, "io", "%s", ""); return; }
  c->headers = more;
  curl_easy_setopt(e, CURLOPT_URL, url);
  curl_easy_setopt(e, CURLOPT_HTTPHEADER, c->headers);
  curl_easy_setopt(e, CURLOPT_USERAGENT, "curl/" LIBCURL_VERSION);
  /* Every encoding built in (gzip and deflate: zlib) is asked for and decoded, as a browser decodes. */
  curl_easy_setopt(e, CURLOPT_ACCEPT_ENCODING, "");
  /* Redirects are followed here, each hop a connection the Net module routes: as a browser follows them (20 at most;
     GET after a 301, 302 or 303, the method and body kept by 307 and 308), and only to http and https. */
  if (!c->stay) curl_easy_setopt(e, CURLOPT_FOLLOWLOCATION, CURLFOLLOW_OBEYCODE);
  curl_easy_setopt(e, CURLOPT_MAXREDIRS, 20L);
  curl_easy_setopt(e, CURLOPT_PROTOCOLS_STR, "http,https");
  curl_easy_setopt(e, CURLOPT_REDIR_PROTOCOLS_STR, "http,https");
  curl_easy_setopt(e, CURLOPT_PROXY, ""); /* (none, whatever the environment says) */
  curl_easy_setopt(e, CURLOPT_NOSIGNAL, 1L);
  /* (Names are remembered by the Net module, which forgets them when another tunnel takes this one's place; here they
     would outlast it.) */
  curl_easy_setopt(e, CURLOPT_DNS_CACHE_TIMEOUT, 0L);
  curl_easy_setopt(e, CURLOPT_CONNECTTIMEOUT, 60L);
  curl_easy_setopt(e, CURLOPT_HEADERFUNCTION, on_header);
  curl_easy_setopt(e, CURLOPT_HEADERDATA, c);
  curl_easy_setopt(e, CURLOPT_WRITEFUNCTION, on_body);
  curl_easy_setopt(e, CURLOPT_WRITEDATA, c);
  curl_easy_setopt(e, CURLOPT_ERRORBUFFER, c->error);
  curl_easy_setopt(e, CURLOPT_PRIVATE, c);
  if (curl_multi_add_handle(multi, e) != CURLM_OK) fail(c, "io", "%s", "");
}

/* The Net interface's error for libcurl's. */
static const char *error_of(CURL *easy, CURLcode r) {
  long os = 0;
  switch (r) {
    case CURLE_OPERATION_TIMEDOUT: return "timed-out";
    case CURLE_COULDNT_CONNECT:
      /* (What the Net module said of the connection: a refusal by the tunnel is ENETUNREACH.) */
      curl_easy_getinfo(easy, CURLINFO_OS_ERRNO, &os);
      return os == ECONNREFUSED ? "connection-refused" : os == ETIMEDOUT ? "timed-out" : os == EHOSTUNREACH ? "host-unreachable" : "network-unreachable";
    case CURLE_SEND_ERROR: case CURLE_RECV_ERROR: case CURLE_PARTIAL_FILE: case CURLE_GOT_NOTHING: return "connection-reset";
    case CURLE_UNSUPPORTED_PROTOCOL: case CURLE_URL_MALFORMAT: return "invalid";
    case CURLE_OUT_OF_MEMORY: return "io";
    default: return "network-unreachable";
  }
}

static void finished(struct conn *c, CURLcode r) {
  if (r == CURLE_OK) {
    send_head(c);
    emit(c, 'F', NULL, 0);
    c->closing = true;
  } else {
    /* (After the head has gone, the module's reader takes any error as the body broken off.) */
    fail(c, error_of(c->easy, r), "%s", c->error[0] ? c->error : curl_easy_strerror(r));
  }
  curl_multi_remove_handle(multi, c->easy);
  curl_easy_cleanup(c->easy);
  c->easy = NULL;
}

static void frame(struct conn *c, char type, const unsigned char *data, size_t len) {
  if (c->started) return;
  if (type == 'N' && !c->asked) c->stay = true;
  else if (type == 'Q' && !c->asked) {
    c->asked = true;
    if (!(c->ask = strndup((const char *)data, len))) c->dead = true;
  } else if (type == 'D' && c->asked) {
    if (c->body_len + len > BODY_LIMIT) { c->started = true; fail(c, "message-size", "a request's body of more than %d MiB", BODY_LIMIT >> 20); return; }
    if (!grow(&c->body, &c->body_cap, c->body_len + len + 1)) { c->dead = true; return; }
    memcpy(c->body + c->body_len, data, len);
    c->body_len += len;
  } else if (type == 'F' && c->asked) start(c);
  else c->dead = true;
}

/* Reads what is waiting and acts on each whole frame. False at the end: the module has closed (given the request up). */
static bool take(struct conn *c) {
  if (!grow(&c->in, &c->in_cap, c->in_len + 65536)) return false;
  ssize_t r = read(c->fd, c->in + c->in_len, c->in_cap - c->in_len);
  if (r < 0) return errno == EAGAIN || errno == EINTR;
  if (r == 0) return false;
  size_t have = c->in_len + (size_t)r, at = 0;
  while (have - at >= 5 && !c->dead) {
    unsigned char *h = c->in + at;
    size_t len = h[1] | (size_t)h[2] << 8 | (size_t)h[3] << 16 | (size_t)h[4] << 24;
    if (len > FRAME_LIMIT) return false;
    if (have - at < 5 + len) break;
    frame(c, (char)h[0], h + 5, len);
    at += 5 + len;
  }
  memmove(c->in, c->in + at, have - at);
  c->in_len = have - at;
  return true;
}

static void finish(struct conn *c) {
  if (c->easy) {
    /* (Given up part way: libcurl closes its connection to the server, which cannot be used again.) */
    curl_multi_remove_handle(multi, c->easy);
    curl_easy_cleanup(c->easy);
  }
  curl_slist_free_all(c->headers);
  close(c->fd);
  free(c->in), free(c->out), free(c->ask), free(c->body), free(c->head), free(c->text);
  free(c);
}

static long long now_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return (long long)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

int main(void) {
  const char *fds = getenv("LISTEN_FDS");
  if (!fds || atoi(fds) < 1) {
    fputs("carrierd: this is the service Carrier, started by the Net module through its socket (see *services Carrier); it is not run by hand\n", stderr);
    return 2;
  }
  signal(SIGPIPE, SIG_IGN);
  if (curl_global_init(CURL_GLOBAL_DEFAULT) != 0 || !(multi = curl_multi_init())) return 1;
  /* As a browser: six connections to a host at most, the rest of the requests waiting their turn; those not in use
     are kept, up to 16, for the next request to the same place. */
  curl_multi_setopt(multi, CURLMOPT_MAX_HOST_CONNECTIONS, 6L);
  curl_multi_setopt(multi, CURLMOPT_MAXCONNECTS, 16L);
  fcntl(3, F_SETFL, fcntl(3, F_GETFL) | O_NONBLOCK);
  static struct pollfd polls[1 + MOST_CONNS + MOST_CURL_FDS];
  static struct curl_waitfd theirs[MOST_CURL_FDS];
  long long idle_since = now_ms();
  for (;;) {
    int n = 0;
    polls[n++] = (struct pollfd){ .fd = 3, .events = POLLIN };
    for (int i = 0; i < nconns; i++) {
      struct conn *c = conns[i];
      polls[n++] = (struct pollfd){ .fd = c->fd, .events = (short)((c->closing ? 0 : POLLIN) | (c->out_at < c->out_len ? POLLOUT : 0)) };
    }
    unsigned int ntheirs = 0;
    curl_multi_waitfds(multi, theirs, MOST_CURL_FDS, &ntheirs);
    if (ntheirs > MOST_CURL_FDS) ntheirs = MOST_CURL_FDS;
    for (unsigned int i = 0; i < ntheirs; i++) {
      polls[n++] = (struct pollfd){ .fd = theirs[i].fd, .events = (short)((theirs[i].events & CURL_WAIT_POLLIN ? POLLIN : 0) | (theirs[i].events & CURL_WAIT_POLLOUT ? POLLOUT : 0)) };
    }
    long wait = -1;
    curl_multi_timeout(multi, &wait);
    if (wait < 0 || wait > 1000) wait = 1000;
    if (poll(polls, (nfds_t)n, (int)wait) < 0 && errno != EINTR) { perror("carrierd: poll"); return 1; }
    int had = nconns;
    if (polls[0].revents & POLLIN) {
      int fd;
      while ((fd = accept(3, NULL, NULL)) >= 0) {
        struct conn *c = nconns < MOST_CONNS ? calloc(1, sizeof *c) : NULL;
        if (!c) { close(fd); continue; }
        fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK);
        c->fd = fd;
        conns[nconns++] = c;
      }
    }
    for (int i = 0; i < had; i++) {
      if ((polls[1 + i].revents & (POLLIN | POLLHUP | POLLERR)) && !conns[i]->closing && !take(conns[i])) conns[i]->dead = true;
    }
    int running;
    curl_multi_perform(multi, &running);
    CURLMsg *m;
    while ((m = curl_multi_info_read(multi, &running))) {
      struct conn *c = NULL;
      if (m->msg != CURLMSG_DONE) continue;
      curl_easy_getinfo(m->easy_handle, CURLINFO_PRIVATE, (char **)&c);
      if (c) finished(c, m->data.result);
    }
    for (int i = 0; i < nconns; i++) drain(conns[i]);
    for (int i = 0; i < nconns;) {
      if (conns[i]->dead) {
        struct conn *c = conns[i];
        conns[i] = conns[--nconns];
        finish(c);
      } else i++;
    }
    /* With nothing asked for IDLE_MS it ends (cleanly: the Services module listens again, and the next request starts
       another), and the connections it kept to servers end with it. */
    if (nconns) idle_since = now_ms();
    else if (now_ms() - idle_since >= IDLE_MS) return 0;
  }
}
