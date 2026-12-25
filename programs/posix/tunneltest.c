/* tunneltest: a WireGuard tunnel's tests' program (ADR 0114): what a program does through the tunnel, timed.

   tunneltest ping <a.b.c.d>                 one ICMP echo from a ping socket: "ping ok <us> ttl <n>"
   tunneltest echo <a.b.c.d> <port> <bytes>  a TCP connection to an echo server: sends the bytes (a pattern) while it
                                             reads them back, checks them, half-closes, waits for the end:
                                             "echo ok <bytes> <ms> ms"
   tunneltest udp <a.b.c.d> <port>           one datagram: "udp sent", or "udp refused: <why>" */
#include <arpa/inet.h>
#include <errno.h>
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

static int udp(const char *ip, int port) {
  int s = socket(AF_INET, SOCK_DGRAM, 0);
  struct sockaddr_in a = at(ip, port);
  if (sendto(s, "datagram", 8, 0, (struct sockaddr *)&a, sizeof a) != 8) { printf("udp refused: %s\n", strerror(errno)); return 0; }
  printf("udp sent\n");
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 3 && !strcmp(argv[1], "ping")) return ping(argv[2]);
  if (argc == 5 && !strcmp(argv[1], "echo")) return echo(argv[2], atoi(argv[3]), atol(argv[4]));
  if (argc == 4 && !strcmp(argv[1], "udp")) return udp(argv[2], atoi(argv[3]));
  fprintf(stderr, "usage: tunneltest ping IP | echo IP PORT BYTES | udp IP PORT\n");
  return 2;
}
