/* Checks what X programs drew, for the X client test (run.ts beside this
 * file). An Xlib program itself (so linking it is also a check of the static libraries). Each command
 * prints "ok ..." or "FAIL ..." lines and exits 0 only if every check passed.
 *
 *   xcheck wait NAME [SECONDS]        a viewable window whose WM_NAME is NAME appears (default 20 s)
 *   xcheck framed NAME                its top-level ancestor is a window manager's frame larger than it,
 *                                     with a title bar above it in which something is drawn
 *   xcheck unframed NAME              its parent is the root (no window manager)
 *   xcheck drawn NAME MIN-PERMILLE    its contents are not one colour: at least MIN-PERMILLE thousandths
 *                                     of the pixels differ from the commonest colour
 *   xcheck save NAME FILE             writes its pixels to FILE
 *   xcheck changed NAME FILE          its pixels now differ from those saved in FILE
 *   xcheck pointer X Y                moves the pointer (XTEST)
 *   xcheck key KEYSYM                 presses and releases a key (XTEST), e.g. "a"
 *   xcheck type TEXT                  types TEXT and Return (XTEST; characters on unshifted keys only)
 *   xcheck rootpixel X Y RRGGBB       the root window's pixel at X,Y has that colour
 */
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <unistd.h>
#include <X11/Xlib.h>
#include <X11/Xutil.h>
#include <X11/XKBlib.h>
#include <X11/keysym.h>
#include <X11/extensions/XTest.h>

static Display *dpy;
static int failures;

__attribute__((format(printf, 2, 3))) static void check(int ok, const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  printf("%s ", ok ? "ok" : "FAIL");
  vprintf(fmt, ap);
  printf("\n");
  va_end(ap);
  if (!ok) failures++;
}

static int ignore_errors(Display *d, XErrorEvent *e) {
  (void)d, (void)e;
  return 0;
}

/* Depth-first search for a viewable window named `name`, among the root's children and theirs (a
 * top-level window, or one a window manager has put in its frame), not deeper. */
static Window find_in(Window w, const char *name, int depth) {
  char *n = NULL;
  if (XFetchName(dpy, w, &n) && n) {
    int same = strcmp(n, name) == 0;
    XFree(n);
    XWindowAttributes a;
    if (same && XGetWindowAttributes(dpy, w, &a) && a.map_state == IsViewable) return w;
  }
  Window r, p, *kids = NULL;
  unsigned int nk = 0;
  if (depth >= 2 || !XQueryTree(dpy, w, &r, &p, &kids, &nk)) return 0;
  Window found = 0;
  for (unsigned int i = nk; i-- > 0 && !found;) found = find_in(kids[i], name, depth + 1);
  if (kids) XFree(kids);
  return found;
}

static Window find(Window root, const char *name) { return find_in(root, name, 0); }

static Window need(const char *name) {
  Window w = find(DefaultRootWindow(dpy), name);
  if (!w) {
    check(0, "no viewable window named \"%s\"", name);
    exit(1);
  }
  return w;
}

static Window parent_of(Window w) {
  Window r, p, *kids = NULL;
  unsigned int nk;
  if (!XQueryTree(dpy, w, &r, &p, &kids, &nk)) return 0;
  if (kids) XFree(kids);
  return p;
}

static XImage *grab(Window w, int *wd, int *ht) {
  XWindowAttributes a;
  XGetWindowAttributes(dpy, w, &a);
  *wd = a.width, *ht = a.height;
  return XGetImage(dpy, w, 0, 0, (unsigned)a.width, (unsigned)a.height, AllPlanes, ZPixmap);
}

/* Pixels differing from the commonest colour, in thousandths, and the number of distinct colours (up to 64 counted). */
static void stats(XImage *im, int x0, int y0, int w, int h, int *permille, int *colours) {
  unsigned long seen[64];
  long count[64];
  int n = 0;
  long total = 0;
  for (int y = y0; y < y0 + h; y++)
    for (int x = x0; x < x0 + w; x++) {
      unsigned long p = XGetPixel(im, x, y);
      int i;
      for (i = 0; i < n && seen[i] != p; i++) {}
      if (i == n && n < 64) seen[n] = p, count[n] = 0, n++;
      if (i < n) count[i]++;
      total++;
    }
  long most = 0;
  for (int i = 0; i < n; i++)
    if (count[i] > most) most = count[i];
  *permille = total ? (int)((total - most) * 1000 / total) : 0;
  *colours = n;
}

int main(int argc, char **argv) {
  if (argc < 2) {
    fprintf(stderr, "usage: xcheck command ...\n");
    return 2;
  }
  dpy = XOpenDisplay(NULL);
  if (!dpy) {
    printf("FAIL cannot open display %s\n", getenv("DISPLAY") ? getenv("DISPLAY") : "(unset)");
    return 1;
  }
  XSetErrorHandler(ignore_errors);
  const char *cmd = argv[1];
  Window root = DefaultRootWindow(dpy);

  if (!strcmp(cmd, "wait") && argc >= 3) {
    int secs = argc > 3 ? atoi(argv[3]) : 20;
    Window w = 0;
    for (int i = 0; i < secs * 20 && !(w = find(root, argv[2])); i++) usleep(50000);
    if (w) {
      XWindowAttributes a;
      XGetWindowAttributes(dpy, w, &a);
      int x, y;
      Window c;
      XTranslateCoordinates(dpy, w, root, 0, 0, &x, &y, &c);
      check(1, "window \"%s\" is viewable: 0x%lx, %dx%d at %d,%d", argv[2], w, a.width, a.height, x, y);
    } else
      check(0, "window \"%s\" did not appear in %d s", argv[2], secs);
  } else if (!strcmp(cmd, "framed") && argc >= 3) {
    Window w = need(argv[2]), top = w, p;
    int depth = 0;
    while ((p = parent_of(top)) && p != root) top = p, depth++;
    XWindowAttributes cw, fw;
    XGetWindowAttributes(dpy, w, &cw);
    XGetWindowAttributes(dpy, top, &fw);
    int cx, cy;
    Window c;
    XTranslateCoordinates(dpy, w, top, 0, 0, &cx, &cy, &c);
    check(top != w && fw.height > cw.height, "\"%s\" is framed: frame 0x%lx %dx%d, %d levels up; client at %d,%d in it",
          argv[2], top, fw.width, fw.height, depth, cx, cy);
    if (top != w && cy > 2) {
      int wd, ht;
      XImage *im = grab(top, &wd, &ht);
      int pm = 0, colours = 0;
      if (im) stats(im, 0, 0, wd, cy, &pm, &colours);
      check(im && colours >= 2 && pm >= 20, "the title bar of \"%s\" (%dx%d) is drawn: %d colours, %d/1000 not background",
            argv[2], wd, cy, colours, pm);
      if (im) XDestroyImage(im);
    } else
      check(0, "\"%s\" has no title bar above it", argv[2]);
  } else if (!strcmp(cmd, "unframed") && argc >= 3) {
    Window w = need(argv[2]);
    check(parent_of(w) == root, "\"%s\" is a child of the root", argv[2]);
  } else if (!strcmp(cmd, "drawn") && argc >= 4) {
    Window w = need(argv[2]);
    int wd, ht, pm = 0, colours = 0;
    XImage *im = grab(w, &wd, &ht);
    if (im) stats(im, 0, 0, wd, ht, &pm, &colours);
    check(im && pm >= atoi(argv[3]), "\"%s\" is drawn: %dx%d, %d colours, %d/1000 not background", argv[2], wd, ht, colours, pm);
    if (im) XDestroyImage(im);
  } else if ((!strcmp(cmd, "save") || !strcmp(cmd, "changed")) && argc >= 4) {
    Window w = need(argv[2]);
    int wd, ht;
    XImage *im = grab(w, &wd, &ht);
    if (!im) {
      check(0, "GetImage of \"%s\"", argv[2]);
    } else {
      size_t n = (size_t)wd * (size_t)ht;
      uint32_t *px = malloc(n * 4);
      for (int y = 0; y < ht; y++)
        for (int x = 0; x < wd; x++) px[(size_t)y * (size_t)wd + (size_t)x] = (uint32_t)XGetPixel(im, x, y);
      if (!strcmp(cmd, "save")) {
        FILE *f = fopen(argv[3], "wb");
        int ok = f && fwrite(&wd, sizeof wd, 1, f) == 1 && fwrite(&ht, sizeof ht, 1, f) == 1 && fwrite(px, 4, n, f) == n;
        if (f) fclose(f);
        check(ok, "saved \"%s\" (%dx%d) in %s", argv[2], wd, ht, argv[3]);
      } else {
        FILE *f = fopen(argv[3], "rb");
        int ow = 0, oh = 0;
        long diff = 0;
        if (f && fread(&ow, sizeof ow, 1, f) == 1 && fread(&oh, sizeof oh, 1, f) == 1 && ow == wd && oh == ht) {
          uint32_t *old = malloc(n * 4);
          if (fread(old, 4, n, f) == n)
            for (size_t i = 0; i < n; i++) diff += old[i] != px[i];
          free(old);
        }
        if (f) fclose(f);
        check(diff > 0, "\"%s\" changed: %ld pixels differ from %s", argv[2], diff, argv[3]);
      }
      free(px);
      XDestroyImage(im);
    }
  } else if (!strcmp(cmd, "pointer") && argc >= 4) {
    int ev, er, maj, min;
    int have = XTestQueryExtension(dpy, &ev, &er, &maj, &min);
    if (have) XTestFakeMotionEvent(dpy, -1, atoi(argv[2]), atoi(argv[3]), CurrentTime);
    XSync(dpy, False);
    Window r, c;
    int rx = -1, ry = -1, wx, wy;
    unsigned int m;
    XQueryPointer(dpy, root, &r, &c, &rx, &ry, &wx, &wy, &m);
    check(have && rx == atoi(argv[2]) && ry == atoi(argv[3]), "pointer moved to %d,%d (XTEST %d.%d)", rx, ry, maj, min);
  } else if (!strcmp(cmd, "key") && argc >= 3) {
    KeySym ks = XStringToKeysym(argv[2]);
    KeyCode kc = ks == NoSymbol ? 0 : XKeysymToKeycode(dpy, ks);
    if (kc) {
      XTestFakeKeyEvent(dpy, kc, True, CurrentTime);
      XTestFakeKeyEvent(dpy, kc, False, CurrentTime);
    }
    XSync(dpy, False);
    check(kc != 0, "key \"%s\" (keysym 0x%lx) is keycode %u, pressed and released", argv[2], ks, kc);
  } else if (!strcmp(cmd, "type") && argc >= 3) {
    int missing = 0;
    for (const char *c = argv[2];; c++) {
      KeySym ks = *c ? (KeySym)(unsigned char)*c : XK_Return;
      KeyCode kc = XKeysymToKeycode(dpy, ks);
      if (!kc || XkbKeycodeToKeysym(dpy, kc, 0, 0) != ks) {
        missing++;
      } else {
        XTestFakeKeyEvent(dpy, kc, True, CurrentTime);
        XTestFakeKeyEvent(dpy, kc, False, CurrentTime);
      }
      if (!*c) break;
    }
    XSync(dpy, False);
    check(!missing, "typed \"%s\" and Return", argv[2]);
  } else if (!strcmp(cmd, "rootpixel") && argc >= 5) {
    int x = atoi(argv[2]), y = atoi(argv[3]);
    XImage *im = XGetImage(dpy, root, x, y, 1, 1, AllPlanes, ZPixmap);
    unsigned long p = im ? XGetPixel(im, 0, 0) : 0;
    XColor c = {.pixel = p};
    XQueryColor(dpy, DefaultColormap(dpy, DefaultScreen(dpy)), &c);
    char got[8];
    snprintf(got, sizeof got, "%02x%02x%02x", c.red >> 8, c.green >> 8, c.blue >> 8);
    check(im && !strcasecmp(got, argv[4]), "root pixel at %d,%d is %s (want %s)", x, y, got, argv[4]);
    if (im) XDestroyImage(im);
  } else {
    fprintf(stderr, "xcheck: unknown command or missing arguments: %s\n", cmd);
    return 2;
  }
  XCloseDisplay(dpy);
  return failures ? 1 : 0;
}
