/* A small X client that speaks the protocol itself (no Xlib, no xcb), for the Xvfb kill test.
 * It connects to display :1 over its Unix socket, creates and maps a 1280x800 window,
 * fills rectangles and draws lines with a GC, reads the pixels back with GetImage and checks them,
 * composites a rectangle with RENDER (pixman's path) and checks that, checks one key of the keymap,
 * then times a round trip and a whole-window PutImage and GetImage (through BIG-REQUESTS).
 *
 *   xclient [start-ns]   start-ns: CLOCK_REALTIME when the server was started, to time its start-up
 *                        (run.ts times start-up with xstart instead, which needs no shell's fork)
 *
 * Prints one "ok ..." or "FAIL ..." line per check and figures as "time ...". Exit status 0 if all
 * passed. */
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

static int fd, failures;
static uint32_t idbase, idnext, root, rootvisual;
static uint8_t rootdepth;
static uint32_t maxreq; /* in 4-byte units */

static double now_ms(clockid_t c) {
  struct timespec t;
  clock_gettime(c, &t);
  return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}

static void check(int ok, const char *what) {
  printf("%s %s\n", ok ? "ok" : "FAIL", what);
  if (!ok) failures++;
}

static void die(const char *what) {
  printf("FAIL %s (%s)\n", what, strerror(errno));
  exit(1);
}

static void put(const void *p, size_t n) {
  const uint8_t *b = p;
  while (n) {
    ssize_t w = write(fd, b, n);
    if (w < 0 && errno == EINTR) continue;
    if (w <= 0) die("write");
    b += w, n -= (size_t)w;
  }
}

static void get(void *p, size_t n) {
  uint8_t *b = p;
  while (n) {
    ssize_t r = read(fd, b, n);
    if (r < 0 && errno == EINTR) continue;
    if (r <= 0) die("read");
    b += r, n -= (size_t)r;
  }
}

/* A request: header words then data. Lengths are filled in here; big requests use BIG-REQUESTS'
 * form (length 0, then a 32-bit length). */
static void request(uint8_t op, uint8_t data, const void *body, size_t bodylen, const void *extra, size_t extralen) {
  size_t total = 4 + bodylen + extralen, pad = (4 - total % 4) % 4;
  uint32_t units = (uint32_t)((total + pad) / 4);
  uint8_t h[8] = {op, data};
  if (units <= 0xffff) {
    h[2] = units & 0xff, h[3] = units >> 8;
    put(h, 4);
  } else {
    units += 1;
    memcpy(h + 4, &units, 4);
    put(h, 8);
  }
  if (bodylen) put(body, bodylen);
  if (extralen) put(extra, extralen);
  static const uint8_t zero[4];
  if (pad) put(zero, pad);
}

/* Reads until a reply arrives (events are skipped, an error fails); returns its extra data. */
static uint8_t *reply(uint8_t hdr[32], const char *what) {
  for (;;) {
    get(hdr, 32);
    if (hdr[0] == 1) break;
    if (hdr[0] == 0) {
      printf("FAIL %s: X error %u (major %u, minor %u)\n", what, hdr[1], hdr[10], hdr[8] | hdr[9] << 8);
      exit(1);
    }
  }
  uint32_t len;
  memcpy(&len, hdr + 4, 4);
  uint8_t *extra = malloc((size_t)len * 4 + 1);
  if (!extra) die("malloc");
  if (len) get(extra, (size_t)len * 4);
  return extra;
}

static void round_trip(void) { /* GetInputFocus */
  uint8_t h[32];
  request(43, 0, NULL, 0, NULL, 0);
  free(reply(h, "GetInputFocus"));
}

static void set_fg(uint32_t gc, uint32_t colour) { /* ChangeGC foreground */
  uint32_t b[3] = {gc, 0x4, colour};
  request(56, 0, b, sizeof b, NULL, 0);
}

int main(int argc, char **argv) {
  double started = argc > 1 ? strtod(argv[1], NULL) / 1e6 : 0;
  struct sockaddr_un a = {.sun_family = AF_UNIX};
  strcpy(a.sun_path, "/tmp/.X11-unix/X1");

  /* Connect, retrying until the server listens (up to 30 s). */
  int tries = 0;
  for (;;) {
    fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) die("socket");
    if (connect(fd, (struct sockaddr *)&a, sizeof a) == 0) break;
    close(fd);
    if (++tries > 6000) die("connect");
    usleep(5000);
  }
  double connected = now_ms(CLOCK_REALTIME);
  if (started) printf("time start-to-connect %.1f ms (%d tries)\n", connected - started, tries);

  /* Connection setup: little-endian, protocol 11.0, no authorisation. */
  uint8_t setup[12] = {'l', 0, 11, 0, 0, 0, 0, 0, 0, 0, 0, 0};
  put(setup, sizeof setup);
  uint8_t sh[8];
  get(sh, 8);
  uint16_t extra = sh[6] | sh[7] << 8;
  uint8_t *s = malloc((size_t)extra * 4);
  get(s, (size_t)extra * 4);
  if (sh[0] != 1) {
    printf("FAIL connection setup refused: %.*s\n", sh[1], (char *)s);
    return 1;
  }
  printf("time setup-reply %.1f ms\n", now_ms(CLOCK_REALTIME) - connected);
  uint16_t vlen = s[16] | s[17] << 8;
  maxreq = s[18] | s[19] << 8;
  uint8_t nformats = s[21];
  memcpy(&idbase, s + 4, 4);
  idnext = idbase;
  const uint8_t *scr = s + 32 + ((vlen + 3) & ~3) + 8 * nformats;
  memcpy(&root, scr, 4);
  uint16_t sw = scr[20] | scr[21] << 8, shgt = scr[22] | scr[23] << 8;
  memcpy(&rootvisual, scr + 32, 4);
  rootdepth = scr[38];
  printf("info vendor \"%.*s\", release %u, screen %ux%u depth %u, image byte order %s, max request %u bytes\n",
         vlen, (char *)s + 32, s[0] | s[1] << 8 | s[2] << 16 | (uint32_t)s[3] << 24, sw, shgt, rootdepth,
         s[22] ? "MSB" : "LSB", maxreq * 4);
  check(sw == 1280 && shgt == 800 && rootdepth == 24, "screen is 1280x800 at depth 24");

  /* A window over the whole screen, black, mapped. */
  uint32_t win = idnext++, gc = idnext++;
  uint32_t cw[] = {win, root, 0 | 0 << 16, 1280 | 800 << 16, 0 | 1 << 16 /* border 0, InputOutput */, 0 /* CopyFromParent */,
                   0x2 /* BackPixel */, 0x000000};
  request(1, 0, cw, sizeof cw, NULL, 0);
  request(8, 0, &win, 4, NULL, 0); /* MapWindow */
  uint32_t cg[] = {gc, win, 0x4 | 0x10000 /* Foreground, GraphicsExposures */, 0xff0000, 0};
  request(55, 0, cg, sizeof cg, NULL, 0);

  /* Two filled rectangles and some lines. */
  uint16_t r1[] = {10, 10, 100, 50}; /* red */
  uint32_t dg[2] = {win, gc};
  uint8_t buf[64];
  memcpy(buf, dg, 8), memcpy(buf + 8, r1, 8);
  request(70, 0, buf, 16, NULL, 0); /* PolyFillRectangle */
  set_fg(gc, 0x00ff00);
  uint16_t r2[] = {200, 100, 64, 64}; /* green */
  memcpy(buf + 8, r2, 8);
  request(70, 0, buf, 16, NULL, 0);
  set_fg(gc, 0x0000ff);
  int16_t seg[] = {0, 300, 399, 300, 50, 200, 50, 399}; /* blue: a horizontal and a vertical line */
  memcpy(buf + 8, seg, sizeof seg);
  request(66, 0, buf, 8 + sizeof seg, NULL, 0); /* PolySegment */

  /* Read back the 400x400 corner and check it. */
  uint8_t h[32];
  uint32_t gi[] = {win, 0 | 0 << 16, 400 | 400 << 16, 0xffffffff};
  request(73, 2 /* ZPixmap */, gi, sizeof gi, NULL, 0);
  uint8_t *img = reply(h, "GetImage");
  uint32_t len;
  memcpy(&len, h + 4, 4);
  check(h[1] == 24 && len * 4 == 400 * 400 * 4, "GetImage gives 400x400 pixels at depth 24, 32 bits each");
  uint32_t *px = (uint32_t *)img;
#define AT(x, y) (px[(y) * 400 + (x)] & 0xffffff)
  check(AT(10, 10) == 0xff0000 && AT(109, 59) == 0xff0000 && AT(110, 60) == 0, "red rectangle in place, edges exact");
  check(AT(200, 100) == 0x00ff00 && AT(263, 163) == 0x00ff00 && AT(264, 100) == 0, "green rectangle in place");
  check(AT(0, 300) == 0x0000ff && AT(399, 300) == 0x0000ff && AT(150, 301) == 0, "horizontal line drawn");
  check(AT(50, 200) == 0x0000ff && AT(50, 399) == 0x0000ff && AT(51, 250) == 0, "vertical line drawn");
  check(AT(5, 5) == 0 && AT(300, 250) == 0, "background is black");
  int count = 0;
  for (int i = 0; i < 400 * 400; i++) count += (px[i] & 0xffffff) == 0xff0000;
  check(count == 100 * 50, "exactly 5000 red pixels");
  free(img);

  /* RENDER (which goes through pixman's compositing): a half-transparent white rectangle composited
   * Over the left of the red one. */
  uint8_t qr[8] = {6, 0, 0, 0, 'R', 'E', 'N', 'D'};
  uint8_t qrn[12];
  memcpy(qrn, qr, 8), memcpy(qrn + 8, "ER\0\0", 4);
  request(98, 0, qrn, 12, NULL, 0);
  free(reply(h, "QueryExtension RENDER"));
  check(h[8] == 1, "RENDER present");
  uint8_t render = h[9];
  uint32_t ver[2] = {0, 11};
  request(render, 0, ver, sizeof ver, NULL, 0); /* RenderQueryVersion */
  free(reply(h, "RenderQueryVersion"));
  request(render, 1, NULL, 0, NULL, 0); /* RenderQueryPictFormats */
  uint8_t *pf = reply(h, "RenderQueryPictFormats");
  uint32_t npf, format = 0;
  memcpy(&npf, h + 8, 4);
  for (uint32_t i = 0; i < npf; i++) { /* direct, depth 24, red at 16 with mask ff, no alpha */
    const uint8_t *f = pf + 28 * i;
    if (f[4] == 1 && f[5] == 24 && (f[8] | f[9] << 8) == 16 && (f[10] | f[11] << 8) == 0xff && (f[22] | f[23] << 8) == 0)
      memcpy(&format, f, 4);
  }
  free(pf);
  check(format != 0, "RENDER has the screen's x8r8g8b8 format");
  uint32_t picture = idnext++;
  uint32_t cp[] = {picture, win, format, 0};
  request(render, 4, cp, sizeof cp, NULL, 0); /* RenderCreatePicture */
  uint8_t fr[4 + 4 + 8 + 8] = {3 /* Over */};
  memcpy(fr + 4, &picture, 4);
  uint16_t colour[4] = {0x8080, 0x8080, 0x8080, 0x8080}; /* premultiplied: white at half strength */
  memcpy(fr + 8, colour, 8);
  uint16_t rr[4] = {10, 10, 40, 50};
  memcpy(fr + 16, rr, 8);
  request(render, 26, fr, sizeof fr, NULL, 0); /* RenderFillRectangles */
  uint32_t gi2[] = {win, 10 | 10 << 16, 60 | 1 << 16, 0xffffffff};
  request(73, 2, gi2, sizeof gi2, NULL, 0);
  img = reply(h, "GetImage after RENDER");
  px = (uint32_t *)img;
  printf("info RENDER Over gives %06x (expected about ff8080), beside it %06x\n", px[0] & 0xffffff, px[45] & 0xffffff);
  uint32_t p0 = px[0] & 0xffffff;
  check(p0 >> 16 == 0xff && ((p0 >> 8) & 0xff) >= 0x7f && ((p0 >> 8) & 0xff) <= 0x81 && (p0 & 0xff) == ((p0 >> 8) & 0xff) &&
            (px[45] & 0xffffff) == 0xff0000,
        "RENDER composites Over through pixman");
  free(img);

  /* The keymap the server was built with: evdev keycode 38 is 'a' on a US layout. */
  uint8_t km[4] = {38, 1, 0, 0};
  request(101, 0, km, 4, NULL, 0); /* GetKeyboardMapping: first keycode, count */
  uint8_t *ks = reply(h, "GetKeyboardMapping");
  uint32_t sym;
  memcpy(&sym, ks, 4);
  check(h[1] >= 1 && sym == 0x61, "keycode 38 is the keysym a (the built-in US keymap was loaded)");
  free(ks);

  /* A round trip, timed over many. */
  round_trip();
  double t = now_ms(CLOCK_MONOTONIC);
  for (int i = 0; i < 200; i++) round_trip();
  printf("time round-trip %.3f ms (GetInputFocus, mean of 200)\n", (now_ms(CLOCK_MONOTONIC) - t) / 200);

  /* BIG-REQUESTS, then a whole-window PutImage and GetImage. */
  uint8_t qe[16] = {12, 0, 0, 0};
  memcpy(qe + 4, "BIG-REQUESTS", 12);
  request(98, 0, qe, 16, NULL, 0); /* QueryExtension: name length 12, pad, name */
  free(reply(h, "QueryExtension"));
  check(h[8] == 1, "BIG-REQUESTS present");
  request(h[9], 0, NULL, 0, NULL, 0); /* BigReqEnable */
  free(reply(h, "BigReqEnable"));
  memcpy(&maxreq, h + 8, 4);
  printf("info big request maximum %u bytes\n", maxreq * 4);

  size_t frame = 1280 * 800 * 4;
  uint32_t *pic = malloc(frame);
  for (uint32_t y = 0; y < 800; y++)
    for (uint32_t x = 0; x < 1280; x++) pic[y * 1280 + x] = (x * 0x10001u + y * 0x100u) & 0xffffff;
  uint32_t pi[] = {win, gc, 1280 | 800 << 16, 0, (uint32_t)0 | (24u << 8)}; /* w h, dst x y, left-pad 0, depth 24 */
  round_trip();
  t = now_ms(CLOCK_MONOTONIC);
  request(72, 2 /* ZPixmap */, pi, sizeof pi, pic, frame);
  round_trip(); /* so the time includes the server's work */
  printf("time put-image-1280x800 %.1f ms (4 MB, with a round trip after)\n", now_ms(CLOCK_MONOTONIC) - t);

  uint32_t gall[] = {win, 0, 1280 | 800 << 16, 0xffffffff};
  t = now_ms(CLOCK_MONOTONIC);
  request(73, 2, gall, sizeof gall, NULL, 0);
  img = reply(h, "GetImage (whole window)");
  printf("time get-image-1280x800 %.1f ms\n", now_ms(CLOCK_MONOTONIC) - t);
  memcpy(&len, h + 4, 4);
  int same = len * 4 == frame;
  for (size_t i = 0; same && i < 1280 * 800; i++) same = (((uint32_t *)img)[i] & 0xffffff) == pic[i];
  check(same, "whole-window GetImage returns what PutImage wrote");
  free(img);
  free(pic);

  close(fd);
  printf("%s\n", failures ? "xclient: FAILED" : "xclient: all passed");
  return failures ? 1 : 0;
}
