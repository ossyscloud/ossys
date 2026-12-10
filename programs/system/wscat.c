// build: -Ipackages/c/include packages/c/ossys.c
/* wscat: a WebSocket on the command line (net 0.5.0), for trying a server out.

   wscat [-b] [-q] [-p PROTOCOL]... [-H 'Name: value']... [-w SECONDS] [-t SECONDS] URL

   Connects to a ws: or wss: URL, prints each message that arrives (a text message and a newline; a binary one as
   its bytes), and sends each line typed (or read from standard input) as a text message, or as a binary one with
   -b. When the input ends it waits -w seconds (2 by default) for what is still coming, then closes (code 1000);
   Ctrl-C closes at once. -p offers a subprotocol, -H adds a header to the opening handshake (only through the
   ossys-netd helper: the browser alone cannot set them, and sends the page's Origin), -t limits how long the opening
   may take (30 seconds by default), -q says nothing on standard error. Exit status 0 when it closed in the ordinary
   way, 1 when it could not open or the connection was lost, 2 for a wrong call.

   It opens the WebSocket as a descriptor (ossys/websocket.h) and waits for the terminal and the WebSocket together with
   poll(), as for any two descriptors. info() (through the WebSocket's handle) says what carries it and how it closed. */
#define _GNU_SOURCE
#include <ossys/abi.h>
#include <ossys/websocket.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

static volatile sig_atomic_t interrupted;
static void on_signal(int sig) { (void)sig; interrupted = 1; }

static bool quiet;
static void say(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static void say(const char *fmt, ...) {
  if (quiet) return;
  va_list ap;
  va_start(ap, fmt);
  fputs("wscat: ", stderr);
  vfprintf(stderr, fmt, ap);
  fputc('\n', stderr);
  va_end(ap);
}

static const char *why(int e) {
  switch (e) {
    case ECONNREFUSED: return "it could not be opened (no server there, TLS, or the server refused it)";
    case EOPNOTSUPP: return "headers of its own need the ossys-netd helper (Configure > Network)";
    case ENETUNREACH: return "ws: from an https: page is mixed content, which the browser refuses: use wss:, or the ossys-netd helper";
    case ENETDOWN: return "there is no network (Configure > Network), or the Net module is not loaded";
    case EINVAL: return "that is not a ws: or wss: URL, or a subprotocol or header is not allowed";
    case ETIMEDOUT: return "it did not open in time";
    default: return strerror(e);
  }
}

static double now(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec + t.tv_nsec / 1e9;
}

static int ws;
static bool binary_lines;
static char *line;
static size_t held, room;

/* Sends one message, waiting for room (the descriptor does not wait: see main). */
static int send_one(const char *data, size_t len) {
  for (;;) {
    if (ossys_websocket_send(ws, data, len, binary_lines ? OSSYS_WEBSOCKET_BINARY : 0) >= 0) return 0;
    if (errno == EAGAIN || errno == EINTR) {
      struct pollfd p = { ws, POLLOUT, 0 };
      poll(&p, 1, -1);
      continue;
    }
    if (errno != EPIPE) say("could not send: %s", strerror(errno));
    return -1;
  }
}

/* Sends what has been typed up to each newline (and, at the end, what is left). */
static int send_lines(bool all) {
  size_t start = 0;
  for (size_t i = 0; i < held; i++) {
    if (line[i] != '\n' && !(all && i + 1 == held)) continue;
    size_t end = line[i] == '\n' ? i : i + 1;
    if (send_one(line + start, end - start) != 0) return -1;
    start = i + 1;
  }
  memmove(line, line + start, held - start);
  held -= start;
  return 0;
}

/* Prints every message (or piece) waiting now; 1 once it has closed. */
static int print_waiting(void) {
  static char buf[1 << 18];
  for (;;) {
    int flags;
    ssize_t n = ossys_websocket_recv(ws, buf, sizeof buf, &flags);
    if (n < 0) return errno == EAGAIN || errno == EINTR ? 0 : 1;
    if (flags & OSSYS_WEBSOCKET_CLOSED) return 1;
    fwrite(buf, 1, (size_t)n, stdout);
    if (!(flags & OSSYS_WEBSOCKET_BINARY) && !(flags & OSSYS_WEBSOCKET_MORE)) putchar('\n');
    fflush(stdout);
  }
}

int main(int argc, char **argv) {
  char protocols[1024] = "", headers[8192] = "";
  size_t nprotocols = 0, nheaders = 0;
  double linger = 2, open_for = 30;
  int c;
  while ((c = getopt(argc, argv, "bqp:H:w:t:h")) != -1) {
    switch (c) {
      case 'b': binary_lines = true; break;
      case 'q': quiet = true; break;
      case 'p':
        if (strlen(protocols) + strlen(optarg) + 2 > sizeof protocols) break;
        if (nprotocols++) strcat(protocols, ",");
        strcat(protocols, optarg);
        break;
      case 'H': {
        if (!strchr(optarg, ':') || strchr(optarg, '\n') || strlen(headers) + strlen(optarg) + 2 > sizeof headers) { fprintf(stderr, "wscat: a header is 'Name: value'\n"); return 2; }
        strcat(headers, optarg);
        strcat(headers, "\n");
        nheaders++;
        break;
      }
      case 'w': linger = atof(optarg); break;
      case 't': open_for = atof(optarg); break;
      default:
        fprintf(stderr, "usage: wscat [-b] [-q] [-p PROTOCOL]... [-H 'Name: value']... [-w SECONDS] [-t SECONDS] URL\n");
        return c == 'h' ? 0 : 2;
    }
  }
  if (optind + 1 != argc) { fprintf(stderr, "usage: wscat [-b] [-q] [-p PROTOCOL]... [-H 'Name: value']... [-w SECONDS] [-t SECONDS] URL\n"); return 2; }
  const char *url = argv[optind];

  /* (Opened without waiting for its reads and writes: every wait is poll's, where Ctrl-C is heard.) */
  ws = ossys_websocket_open(url, nprotocols ? protocols : NULL, nheaders ? headers : NULL, open_for > 0 ? (int)(open_for * 1000) : 0, O_NONBLOCK | O_CLOEXEC | (binary_lines ? OSSYS_WEBSOCKET_BINARY : 0));
  if (ws < 0) {
    say("%s: %s", url, why(errno));
    return 1;
  }
  ossys_handle handle = (ossys_handle)ossys_fd_handle(ws);
  ossys_net_websocket_info_t info;
  if (ossys_net_websocket_info(handle, &info) == 0)
    say("connected to %s%s%s, through %s", url, *info.protocol ? ", subprotocol " : "", info.protocol, info.carried_by == OSSYS_NET_TRANSPORT_RELAY ? "the relay" : "the browser");
  ossys_release();

  struct sigaction sa = { .sa_handler = on_signal };
  sigaction(SIGINT, &sa, NULL);
  sigaction(SIGTERM, &sa, NULL);

  struct stat st;
  bool plain = fstat(0, &st) == 0 && S_ISREG(st.st_mode); /* a file: always ready */
  bool eof = false, closing = false;
  double until = 0;
  room = 4096;
  line = malloc(room);
  for (;;) {
    if (print_waiting()) break;
    if (interrupted && !closing) {
      ossys_websocket_close(ws, 1000, NULL);
      closing = true;
      until = now() + 5;
    }
    if (!eof && !closing) {
      if (!plain) {
        struct pollfd p[2] = { { 0, POLLIN, 0 }, { ws, POLLIN, 0 } };
        if (poll(p, 2, -1) < 0 || !p[0].revents) continue; /* a signal, or the WebSocket (printed at the top) */
      }
      if (held + 4096 > room) line = realloc(line, room *= 2);
      ssize_t n = read(0, line + held, room - held);
      if (n < 0 && errno == EINTR) continue;
      if (n <= 0) {
        eof = true;
        if (send_lines(true) != 0) break;
        until = now() + linger;
        continue;
      }
      held += (size_t)n;
      if (send_lines(false) != 0) break;
      continue;
    }
    /* The input has ended (or a close was asked for): wait for what is still coming, then close. */
    double left = until - now();
    if (left <= 0) {
      if (closing) break;
      ossys_websocket_close(ws, 1000, NULL);
      closing = true;
      until = now() + 5;
      continue;
    }
    struct pollfd p = { ws, POLLIN, 0 };
    poll(&p, 1, (int)(left * 1000) + 1);
  }
  int status = 0;
  if (ossys_net_websocket_info(handle, &info) == 0 && info.state == OSSYS_NET_WEBSOCKET_STATE_CLOSED) {
    say("closed: %u%s%s", info.close_code, *info.close_reason ? " " : "", info.close_reason);
    if (info.close_code == 1006 || (!closing && info.close_code >= 1002 && info.close_code < 3000 && info.close_code != 1005)) status = 1;
  }
  close(ws);
  return status;
}
