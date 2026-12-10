/* xperf: two figures for an X server, from one short run (Xlib, plain C).
 *
 *   xperf [seconds]
 *
 * round trips: XSync (a GetInputFocus and its reply) a few hundred times, the mean time of one.
 * drawing:     a window of 640x480 filled whole with a new colour and synced, again and again for the
 *              given seconds (2 by default): fills a second. What the screen shows of them is the
 *              server's business (Xossys presents at most once a frame of the page's).
 * Prints "xperf round-trip <ms> ms" and "xperf fills <n>/s", then "xperf done". */
#include <stdio.h>
#include <stdlib.h>
#include <time.h>
#include <X11/Xlib.h>
#include <X11/Xutil.h>

static double now_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}

int main(int argc, char **argv) {
  double seconds = argc > 1 ? atof(argv[1]) : 2;
  Display *d = XOpenDisplay(NULL);
  if (!d) {
    fprintf(stderr, "xperf: cannot open the display\n");
    return 1;
  }
  int screen = DefaultScreen(d);
  int n = 300;
  XSync(d, False);
  double t0 = now_ms();
  for (int i = 0; i < n; i++) XSync(d, False);
  printf("xperf round-trip %.3f ms\n", (now_ms() - t0) / n);
  fflush(stdout);

  /* (Not the window manager's to place: override-redirect, so twm does not wait for the user to place it.) */
  XSetWindowAttributes a = { .override_redirect = True, .background_pixel = BlackPixel(d, screen) };
  Window w = XCreateWindow(d, RootWindow(d, screen), 10, 10, 640, 480, 0, CopyFromParent, InputOutput, CopyFromParent,
                           CWOverrideRedirect | CWBackPixel, &a);
  XStoreName(d, w, "xperf");
  XSelectInput(d, w, ExposureMask);
  XMapWindow(d, w);
  XEvent e;
  do XNextEvent(d, &e); while (e.type != Expose);
  GC gc = XCreateGC(d, w, 0, NULL);
  int fills = 0;
  t0 = now_ms();
  while (now_ms() - t0 < seconds * 1000) {
    XSetForeground(d, gc, (unsigned long)(fills * 0x10305) & 0xffffff);
    XFillRectangle(d, w, gc, 0, 0, 640, 480);
    XSync(d, False);
    fills++;
  }
  printf("xperf fills %.1f/s\n", fills * 1000 / (now_ms() - t0));
  printf("xperf done\n");
  fflush(stdout);
  XCloseDisplay(d);
  return 0;
}
