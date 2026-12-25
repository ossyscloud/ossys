/* tunneltest: a WireGuard tunnel's tests' program (ADR 0114): what a program does through the tunnel, timed.

   tunneltest ping <a.b.c.d>                 one ICMP echo from a ping socket: "ping ok <us> ttl <n>"
   tunneltest echo <a.b.c.d> <port> <bytes>  a TCP connection to an echo server: sends the bytes (a pattern) while it
                                             reads them back, checks them, half-closes, waits for the end:
                                             "echo ok <bytes> <ms> ms"
   tunneltest udp <a.b.c.d> <port> [bytes]   one datagram (18 bytes, or as many as asked, up to 65507) to a UDP echo server,
                                             and its echo: "udp echo ok <us> from <a>:<port>", "udp refused: <why>" or
                                             "udp: no answer" (in 5 s), or "udp: <why>" (a later error)
   tunneltest many <a.b.c.d> <port> <count> <at once>
                                             that many TCP connections to an echo server, so many open at once: each sends
                                             100 bytes, reads them back and closes: "many ok <count> <ms> ms"
   tunneltest name <name>                    its IPv4 addresses (getaddrinfo, so the resolver at 127.0.0.53): "name <a> ...",
                                             or "name: <why>" */
#include <arpa/inet.h>
#include <errno.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/ip_icmp.h>
#include <poll.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

static double ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}

static struct sockaddr_in at(const char *ip, int port) {
  struct sockaddr_in a = { .sin_family = AF_INET, .sin_port = htons((unsigned short)port) };
  inet_pton(AF_INET, ip, &a.sin_addr);
  return a;
}

static int ping(const char *ip) {
  int s = socket(AF_INET, SOCK_DGRAM, IPPROTO_ICMP);
  if (s < 0) { printf("ping: no ICMP socket: %s\n", strerror(errno)); return 1; }
  unsigned char req[8 + 32] = { ICMP_ECHO }, rep[256];
  req[7] = 7;
  memcpy(req + 8, "through the tunnel and back again", 32);
  struct sockaddr_in a = at(ip, 0);
  double t0 = ms();
  if (sendto(s, req, sizeof req, 0, (struct sockaddr *)&a, sizeof a) != (ssize_t)sizeof req) { printf("ping: sendto: %s\n", strerror(errno)); return 1; }
  struct pollfd p = { s, POLLIN, 0 };
  ssize_t n = poll(&p, 1, 20000) == 1 ? recv(s, rep, sizeof rep, 0) : -1;
  if (n != (ssize_t)sizeof req || rep[0] != ICMP_ECHOREPLY || rep[7] != 7 || memcmp(rep + 8, req + 8, 32)) { printf("ping: no reply (%zd)\n", n); return 1; }
  printf("ping ok %d us\n", (int)((ms() - t0) * 1000));
  return 0;
}

static int echo(const char *ip, int port, long bytes) {
  int s = socket(AF_INET, SOCK_STREAM, 0);
  struct sockaddr_in a = at(ip, port);
  double t0 = ms();
  if (connect(s, (struct sockaddr *)&a, sizeof a) != 0) { printf("echo: connect: %s\n", strerror(errno)); return 1; }
  static unsigned char out[65536], in[65536];
  long sent = 0, got = 0;
  bool shut = false;
  while (got < bytes || !shut) {
    struct pollfd p = { s, POLLIN | (sent < bytes ? POLLOUT : 0), 0 };
    if (poll(&p, 1, 20000) != 1) { printf("echo: stalled at %ld sent, %ld back\n", sent, got); return 1; }
    if (p.revents & POLLOUT) {
      long n = bytes - sent > (long)sizeof out ? (long)sizeof out : bytes - sent;
      for (long i = 0; i < n; i++) out[i] = (unsigned char)((sent + i) * 7 + ((sent + i) >> 9));
      ssize_t w = send(s, out, (size_t)n, MSG_DONTWAIT);
      if (w < 0 && errno != EAGAIN) { printf("echo: send: %s\n", strerror(errno)); return 1; }
      if (w > 0) sent += w;
    }
    if (sent == bytes && !shut) { shutdown(s, SHUT_WR); shut = true; }
    if (p.revents & (POLLIN | POLLHUP)) {
      ssize_t r = recv(s, in, sizeof in, MSG_DONTWAIT);
      if (r < 0 && errno == EAGAIN) continue;
      if (r <= 0) { printf("echo: the end came at %ld of %ld (%s)\n", got, bytes, r < 0 ? strerror(errno) : "eof"); return 1; }
      for (ssize_t i = 0; i < r; i++)
        if (in[i] != (unsigned char)((got + i) * 7 + ((got + i) >> 9))) { printf("echo: byte %ld is wrong\n", got + i); return 1; }
      got += r;
    }
  }
  /* The server's end, after ours. */
  char c;
  struct pollfd p = { s, POLLIN, 0 };
  if (poll(&p, 1, 20000) != 1 || recv(s, &c, 1, 0) != 0) { printf("echo: no end from the server\n"); return 1; }
  close(s);
  printf("echo ok %ld %d ms\n", bytes, (int)(ms() - t0));
  return 0;
}

static int udp(const char *ip, int port, size_t size) {
  int s = socket(AF_INET, SOCK_DGRAM, 0);
  struct sockaddr_in a = at(ip, port), from;
  socklen_t len = sizeof from;
  static char out[65507], back[65536];
  if (size > sizeof out) size = sizeof out;
  memcpy(out, "a datagram through", 18);
  for (size_t i = 18; i < size; i++) out[i] = (char)(i * 13);
  double t0 = ms();
  if (sendto(s, out, size, 0, (struct sockaddr *)&a, sizeof a) != (ssize_t)size) { printf("udp refused: %s\n", strerror(errno)); return 0; }
  struct pollfd p = { s, POLLIN, 0 };
  if (poll(&p, 1, 5000) != 1) { printf("udp: no answer\n"); return 1; }
  ssize_t n = recvfrom(s, back, sizeof back, 0, (struct sockaddr *)&from, &len);
  if (n < 0) { printf("udp: %s\n", strerror(errno)); return 1; }
  if (n != (ssize_t)size || memcmp(back, out, size)) { printf("udp: not the echo (%zd bytes)\n", n); return 1; }
  char shown[32];
  inet_ntop(AF_INET, &from.sin_addr, shown, sizeof shown);
  printf("udp echo ok %d us from %s:%d\n", (int)((ms() - t0) * 1000), shown, ntohs(from.sin_port));
  return 0;
}

static int many(const char *ip, int port, int count, int at_once) {
  enum { MOST = 256 };
  struct { int fd; int got; bool sent; } c[MOST];
  if (at_once < 1 || at_once > MOST) at_once = MOST;
  struct sockaddr_in a = at(ip, port);
  char data[100], back[200];
  for (int i = 0; i < 100; i++) data[i] = (char)(i * 3);
  double t0 = ms();
  int started = 0, done = 0, open = 0;
  for (int i = 0; i < at_once; i++) c[i].fd = -1;
  while (done < count) {
    for (int i = 0; i < at_once && started < count; i++) {
      if (c[i].fd >= 0) continue;
      int s = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0);
      if (s < 0) { printf("many: socket: %s (%d open)\n", strerror(errno), open); return 1; }
      if (connect(s, (struct sockaddr *)&a, sizeof a) != 0 && errno != EINPROGRESS) { printf("many: connect %d: %s\n", started, strerror(errno)); return 1; }
      c[i].fd = s, c[i].got = 0, c[i].sent = false;
      started++, open++;
    }
    struct pollfd p[MOST];
    for (int i = 0; i < at_once; i++) p[i] = (struct pollfd){ c[i].fd, (short)(c[i].fd < 0 ? 0 : c[i].sent ? POLLIN : POLLOUT), 0 };
    if (poll(p, (nfds_t)at_once, 20000) < 1) { printf("many: stalled at %d done, %d open\n", done, open); return 1; }
    for (int i = 0; i < at_once; i++) {
      if (c[i].fd < 0 || !p[i].revents) continue;
      if (p[i].revents & (POLLERR | POLLHUP) && !c[i].sent) { int e = 0; socklen_t l = sizeof e; getsockopt(c[i].fd, SOL_SOCKET, SO_ERROR, &e, &l); printf("many: connection %d: %s\n", done, strerror(e)); return 1; }
      if (!c[i].sent && p[i].revents & POLLOUT) {
        if (send(c[i].fd, data, sizeof data, 0) != (ssize_t)sizeof data) { printf("many: send: %s\n", strerror(errno)); return 1; }
        c[i].sent = true;
      } else if (c[i].sent && p[i].revents & (POLLIN | POLLHUP)) {
        ssize_t r = recv(c[i].fd, back + c[i].got, sizeof back - (size_t)c[i].got, 0);
        if (r < 0 && errno == EAGAIN) continue;
        if (r <= 0) { printf("many: the end came at %d bytes\n", c[i].got); return 1; }
        c[i].got += (int)r;
        if (c[i].got >= 100) {
          if (memcmp(back, data, 100)) { printf("many: not the echo\n"); return 1; }
          close(c[i].fd);
          c[i].fd = -1, open--, done++;
        }
      }
    }
  }
  printf("many ok %d %d ms\n", count, (int)(ms() - t0));
  return 0;
}

static int name(const char *host) {
  struct addrinfo hints = { .ai_family = AF_INET, .ai_socktype = SOCK_STREAM }, *found;
  int e = getaddrinfo(host, NULL, &hints, &found);
  if (e) { printf("name: %s\n", gai_strerror(e)); return 1; }
  printf("name");
  for (struct addrinfo *f = found; f; f = f->ai_next) {
    char shown[32];
    inet_ntop(AF_INET, &((struct sockaddr_in *)f->ai_addr)->sin_addr, shown, sizeof shown);
    printf(" %s", shown);
  }
  printf("\n");
  freeaddrinfo(found);
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 3 && !strcmp(argv[1], "ping")) return ping(argv[2]);
  if (argc == 5 && !strcmp(argv[1], "echo")) return echo(argv[2], atoi(argv[3]), atol(argv[4]));
  if ((argc == 4 || argc == 5) && !strcmp(argv[1], "udp")) return udp(argv[2], atoi(argv[3]), argc == 5 ? (size_t)atol(argv[4]) : 18);
  if (argc == 6 && !strcmp(argv[1], "many")) return many(argv[2], atoi(argv[3]), atoi(argv[4]), atoi(argv[5]));
  if (argc == 3 && !strcmp(argv[1], "name")) return name(argv[2]);
  fprintf(stderr, "usage: tunneltest ping IP | echo IP PORT BYTES | udp IP PORT [BYTES] | many IP PORT COUNT AT-ONCE | name NAME\n");
  return 2;
}
