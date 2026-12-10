/* logd: the Log service, OSSys's system log.

   It is a service started on demand (/sys/services/log.json). The Services module binds a datagram
   receiver under /dev/log (a socket node DevFS always has) and listens on the stream socket
   @ossys-log; the first datagram or connection starts this program with them as descriptors 3 and 4
   (LISTEN_FDS=2). Datagrams sent before it ran wait in the receiver's queue.

   A datagram is one entry, as musl's syslog() sends it (RFC 3164: "<pri>Mmm dd hh:mm:ss tag[pid]:
   text", the time and the pid optional) or in RFC 5424's layout ("<pri>1 time host app procid msgid
   sd text"). Each is kept with the time it came (real time, microseconds), its priority (facility
   times eight plus level), the sender's pid if it gave one, its tag (the program's name) and its
   text, in a ring of about 1 MiB: the oldest go first. Nothing is written anywhere: the log is lost
   on reload.

   A reader connects to @ossys-log and writes one line: "dump" (every entry, then the end) or
   "follow" (every entry, an empty line, then each new one as it comes, until the reader goes). An entry is one line
   of tab-separated fields: seconds.microseconds, priority, pid (0 if not known), tag, text (tabs and
   newlines in the text made spaces). /bin/logread and the task manager's Show log read it so. */
#define _GNU_SOURCE
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

#define RING (1024 * 1024)
#define MOST_TEXT 8192
#define TAG 48
#define MOST_READERS 16

struct entry { uint64_t us; int pri, pid; char tag[TAG]; char *text; };

static struct entry *ring;
static size_t cap, head, count, bytes;
static int readers[MOST_READERS], nreaders;

static uint64_t now_us(void) {
  struct timespec t;
  clock_gettime(CLOCK_REALTIME, &t);
  return (uint64_t)t.tv_sec * 1000000u + (uint64_t)t.tv_nsec / 1000u;
}

static struct entry *at(size_t i) { return &ring[(head + i) % cap]; }

/* An entry as a reader is given it. Returns its length. */
static int format(const struct entry *e, char *out, size_t size) {
  return snprintf(out, size, "%llu.%06llu\t%d\t%d\t%s\t%s\n", (unsigned long long)(e->us / 1000000u), (unsigned long long)(e->us % 1000000u), e->pri, e->pid, e->tag, e->text);
}

static int send_all(int fd, const char *p, size_t n) {
  while (n) {
    ssize_t w = write(fd, p, n);
    if (w < 0 && errno == EINTR) continue;
    if (w <= 0) return -1;
    p += w;
    n -= (size_t)w;
  }
  return 0;
}

static void drop_reader(int i) {
  close(readers[i]);
  readers[i] = readers[--nreaders];
}

static void add(int pri, int pid, const char *tag, const char *text) {
  size_t len = strlen(text);
  if (len > MOST_TEXT) len = MOST_TEXT;
  if (count == cap) {
    size_t more = cap ? cap * 2 : 256;
    struct entry *grown = malloc(more * sizeof *grown);
    if (!grown) return;
    for (size_t i = 0; i < count; i++) grown[i] = *at(i);
    free(ring);
    ring = grown;
    cap = more;
    head = 0;
  }
  struct entry *e = &ring[(head + count) % cap];
  e->us = now_us();
  e->pri = pri;
  e->pid = pid;
  snprintf(e->tag, TAG, "%s", *tag ? tag : "-");
  e->text = malloc(len + 1);
  if (!e->text) return;
  /* (A line of its own: tabs and newlines are made spaces, other control characters dropped.) */
  size_t o = 0;
  for (size_t i = 0; i < len; i++) {
    unsigned char c = (unsigned char)text[i];
    if (c == '\t' || c == '\n' || c == '\r') e->text[o++] = ' ';
    else if (c >= 32 && c != 127) e->text[o++] = (char)c;
  }
  e->text[o] = 0;
  count++;
  bytes += o + sizeof *e;
  while (bytes > RING && count > 1) {
    struct entry *old = at(0);
    bytes -= strlen(old->text) + sizeof *old;
    free(old->text);
    head = (head + 1) % cap;
    count--;
  }
  /* And to whoever follows: one that cannot take it at once is let go. */
  char line[MOST_TEXT + 128];
  int n = format(e, line, sizeof line);
  if (n > (int)sizeof line - 1) n = (int)sizeof line - 1;
  for (int i = nreaders - 1; i >= 0; i--)
    if (send_all(readers[i], line, (size_t)n) < 0) drop_reader(i);
}

/* Takes one datagram apart: its priority, then RFC 5424's fields or RFC 3164's time, tag and pid. */
static void take(char *buf, size_t n) {
  while (n && (buf[n - 1] == '\n' || buf[n - 1] == 0)) n--;
  buf[n] = 0;
  char *p = buf, tag[TAG] = "";
  int pri = 8 + 5, pid = 0; /* (user.notice, syslog's default) */
  if (*p == '<') {
    char *end;
    long v = strtol(p + 1, &end, 10);
    if (*end == '>' && end - p <= 4 && v >= 0 && v <= 191) { pri = (int)v; p = end + 1; }
  }
  if (p[0] == '1' && p[1] == ' ') {
    /* RFC 5424: version, time, host, app, procid, msgid, structured data, then the message. */
    char *field[6];
    p += 2;
    for (int i = 0; i < 5; i++) { field[i] = p; p = strchr(p, ' '); if (!p) { add(pri, 0, "", buf); return; } *p++ = 0; }
    if (*p == '-') p++;
    else while (*p == '[') { /* (structured data: skipped, with its escaped brackets) */
      for (p++; *p && *p != ']'; p++) if (*p == '\\' && p[1]) p++;
      if (*p) p++;
    }
    if (*p == ' ') p++;
    if (!strncmp(p, "\xEF\xBB\xBF", 3)) p += 3;
    if (strcmp(field[2], "-")) snprintf(tag, TAG, "%s", field[2]);
    if (strcmp(field[3], "-")) pid = atoi(field[3]);
    add(pri, pid, tag, p);
    return;
  }
  /* RFC 3164: "Mmm dd hh:mm:ss " is skipped (the time it came is kept instead). */
  if (strlen(p) >= 16 && isalpha((unsigned char)p[0]) && p[3] == ' ' && p[6] == ' ' && p[9] == ':' && p[12] == ':' && p[15] == ' ') p += 16;
  /* The tag: up to "[pid]:" or ":", without spaces. */
  size_t t = strcspn(p, "[: ");
  if (t < TAG && (p[t] == '[' || p[t] == ':')) {
    char *q = p + t;
    if (*q == '[') { pid = atoi(q + 1); q = strchr(q, ']'); q = q ? q + 1 : NULL; }
    if (q && *q == ':') {
      snprintf(tag, TAG, "%.*s", (int)t, p);
      p = q + 1;
      if (*p == ' ') p++;
    }
  }
  add(pri, pid, tag, p);
}

/* A reader: "dump" or "follow". */
static void reader(int fd) {
  char want[64];
  size_t got = 0;
  struct pollfd w = { fd, POLLIN, 0 };
  /* (A second for it to say what it wants: a reader that says nothing holds nothing up.) */
  while (got < sizeof want - 1 && !memchr(want, '\n', got)) {
    if (poll(&w, 1, 1000) <= 0) { close(fd); return; }
    ssize_t r = read(fd, want + got, sizeof want - 1 - got);
    if (r <= 0) break;
    got += (size_t)r;
  }
  want[got] = 0;
  bool follow = !strncmp(want, "follow", 6);
  if (strncmp(want, "dump", 4) && !follow) { close(fd); return; }
  char line[MOST_TEXT + 128];
  for (size_t i = 0; i < count; i++) {
    int n = format(at(i), line, sizeof line);
    if (n > (int)sizeof line - 1) n = (int)sizeof line - 1;
    if (send_all(fd, line, (size_t)n) < 0) { close(fd); return; }
  }
  /* (A follower is told where what there was ends: an empty line.) */
  if (!follow || nreaders == MOST_READERS || send_all(fd, "\n", 1) < 0) { close(fd); return; }
  fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK);
  readers[nreaders++] = fd;
}

int main(void) {
  const char *fds = getenv("LISTEN_FDS");
  int listening = fds ? atoi(fds) : 0;
  if (listening < 1) {
    fprintf(stderr, "logd: this is the Log service: the system starts it (/sys/services/log.json)\n");
    return 1;
  }
  signal(SIGPIPE, SIG_IGN);
  add(5 * 8 + 6, getpid(), "logd", "the Log service is running");
  static char buf[MOST_TEXT + 1];
  for (;;) {
    struct pollfd p[2 + MOST_READERS];
    int n = 0;
    p[n++] = (struct pollfd){ 3, POLLIN, 0 };
    if (listening > 1) p[n++] = (struct pollfd){ 4, POLLIN, 0 };
    int first = n;
    for (int i = 0; i < nreaders; i++) p[n++] = (struct pollfd){ readers[i], POLLIN, 0 };
    if (poll(p, (nfds_t)n, -1) < 0) {
      if (errno == EINTR) continue;
      perror("logd: poll");
      return 1;
    }
    if (p[0].revents & POLLIN) {
      /* (Every datagram waiting, then the others: a busy sender cannot keep a reader waiting long.) */
      for (int k = 0; k < 64; k++) {
        ssize_t r = recv(3, buf, MOST_TEXT, k ? MSG_DONTWAIT : 0);
        if (r < 0) break;
        take(buf, (size_t)r);
      }
    } else if (p[0].revents & (POLLERR | POLLHUP | POLLNVAL)) {
      fprintf(stderr, "logd: /dev/log was lost\n");
      return 1;
    }
    if (listening > 1 && (p[1].revents & POLLIN)) {
      int fd = accept(4, NULL, NULL);
      if (fd >= 0) reader(fd);
    }
    /* A follower that has gone (or wrote something) is let go. */
    for (int i = n - 1; i >= first; i--)
      if (p[i].revents) { for (int j = 0; j < nreaders; j++) if (readers[j] == p[i].fd) { drop_reader(j); break; } }
  }
}
