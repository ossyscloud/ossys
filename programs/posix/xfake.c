// A stand-in X server for the ssh -X test (packages/personalities/test/dropbear-e2e.test.ts):
// listens on /tmp/.X11-unix/X<display>, takes <count> connections one after another, and for
// each prints one line: the bytes of the connection setup it received, in hex ("-" if the
// connection closed with nothing), then answers with a minimal "Failed" setup reply and closes.
//
//   xfake <display> <count>
#include <errno.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

static unsigned get16(const unsigned char *p, int msb) { return msb ? (p[0] << 8) | p[1] : (p[1] << 8) | p[0]; }

int main(int argc, char **argv) {
  if (argc != 3) { fprintf(stderr, "usage: xfake display count\n"); return 2; }
  struct sockaddr_un addr = { .sun_family = AF_UNIX };
  mkdir("/tmp/.X11-unix", 01777);
  snprintf(addr.sun_path, sizeof addr.sun_path, "/tmp/.X11-unix/X%s", argv[1]);
  unlink(addr.sun_path);
  int l = socket(AF_UNIX, SOCK_STREAM, 0);
  if (l < 0 || bind(l, (struct sockaddr *)&addr, sizeof addr) < 0 || listen(l, 4) < 0) { perror("xfake"); return 1; }
  for (int n = atoi(argv[2]); n > 0; n--) {
    int c = accept(l, NULL, NULL);
    if (c < 0) { perror("xfake: accept"); return 1; }
    unsigned char buf[512];
    size_t got = 0, want = 12;
    // The setup header, then whatever else comes with it within a moment.
    for (;;) {
      if (got >= want) {
        struct pollfd p = { .fd = c, .events = POLLIN };
        if (poll(&p, 1, 300) <= 0) break;
      }
      ssize_t r = read(c, buf + got, sizeof buf - got);
      if (r <= 0) break;
      got += r;
      if (got >= 12) {
        int msb = buf[0] == 'B';
        want = 12 + ((get16(buf + 6, msb) + 3) & ~3u) + ((get16(buf + 8, msb) + 3) & ~3u);
      }
    }
    if (got == 0) printf("-");
    for (size_t i = 0; i < got; i++) printf("%02x", buf[i]);
    printf("\n");
    fflush(stdout);
    if (got >= 12) {
      // Failed: reason length 5, protocol 11.0, 2 words of reason, in the client's byte order.
      int msb = buf[0] == 'B';
      unsigned char reply[16] = { 0, 5 };
      reply[msb ? 3 : 2] = 11;
      reply[msb ? 7 : 6] = 2;
      memcpy(reply + 8, "xfake", 5);
      if (write(c, reply, sizeof reply) != sizeof reply) perror("xfake: write");
    }
    close(c);
  }
  unlink(addr.sun_path);
  return 0;
}
