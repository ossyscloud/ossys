/* xwmtest: an X client for the rootless test (run.ts, rootless.sh): two top-level windows, "alpha" and
   "beta", each filled with a colour of its own and placed where the client chose (USPosition), that say
   what happens to them on standard output, one line each:

     configure <name> <x> <y> <w> <h>   the window is now there (root coordinates), that size
     key <name> <keysym>                a key was pressed with the window focused
     focus <name>                       the window has X's input focus
     leave <name>                       the pointer left the window (LeaveNotify, not a grab's)
     popup <x> <y>                      the menu button (3) in alpha opened a popup (override-redirect,
                                        80x60, grabbing the pointer and the keyboard) at that place on the root
     popup-key <keysym>                 a key while the popup held the keyboard grab
     popup-press <x> <y>                a press while the popup held the grab (it then closes)
     root <w> <h>                       the root is now that size (ConfigureNotify on the root)
     delete <name>                      the window was asked to close (WM_DELETE_WINDOW); it closes, but for
                                        beta the first time:
     ask beta                           beta asks first, as a program with unsaved work does: a dialogue
                                        "ask", transient for beta; asked to close, it closes with beta

   It ends when both windows have closed. This file is part of OSSys (BSD-3-Clause). */
#include <stdio.h>
#include <string.h>
#include <X11/Xlib.h>
#include <X11/Xutil.h>

static Display *d;
static Atom protocols, delete_window;

static Window make(const char *name, int x, int y, int w, int h, unsigned long colour, Window over) {
  XSizeHints hints;
  Window win = XCreateSimpleWindow(d, DefaultRootWindow(d), x, y, (unsigned)w, (unsigned)h, 0, 0, colour);
  memset(&hints, 0, sizeof hints);
  hints.flags = USPosition | USSize;
  hints.x = x;
  hints.y = y;
  hints.width = w;
  hints.height = h;
  XSetWMNormalHints(d, win, &hints);
  XStoreName(d, win, name);
  XSetWMProtocols(d, win, &delete_window, 1);
  if (over) XSetTransientForHint(d, win, over);
  XSelectInput(d, win, KeyPressMask | ButtonPressMask | StructureNotifyMask | FocusChangeMask | ExposureMask | LeaveWindowMask);
  XMapWindow(d, win);
  return win;
}

int main(void) {
  Window alpha, beta, popup = 0, ask = 0;
  int open = 2;
  if (!(d = XOpenDisplay(NULL))) { fprintf(stderr, "xwmtest: no display\n"); return 1; }
  protocols = XInternAtom(d, "WM_PROTOCOLS", False);
  delete_window = XInternAtom(d, "WM_DELETE_WINDOW", False);
  alpha = make("alpha", 100, 80, 200, 120, 0xcc2222, 0);
  beta = make("beta", 400, 80, 160, 100, 0x22aa22, 0);
  XSelectInput(d, DefaultRootWindow(d), StructureNotifyMask);
  setvbuf(stdout, NULL, _IOLBF, 0);
  while (open > 0) {
    XEvent e;
    const char *name;
    XNextEvent(d, &e);
    name = e.xany.window == alpha ? "alpha" : e.xany.window == beta ? "beta" : e.xany.window == ask && ask ? "ask" : "popup";
    switch (e.type) {
    case ConfigureNotify:
      if (e.xconfigure.window == DefaultRootWindow(d)) printf("root %d %d\n", e.xconfigure.width, e.xconfigure.height);
      else if (e.xany.window != popup) printf("configure %s %d %d %d %d\n", name, e.xconfigure.x, e.xconfigure.y, e.xconfigure.width, e.xconfigure.height);
      break;
    case FocusIn:
      printf("focus %s\n", name);
      break;
    case LeaveNotify:
      if (e.xcrossing.mode == NotifyNormal) printf("leave %s\n", name);
      break;
    case KeyPress: {
      KeySym sym = XLookupKeysym(&e.xkey, 0);
      const char *said = XKeysymToString(sym) ? XKeysymToString(sym) : "?";
      if (e.xany.window == popup) printf("popup-key %s\n", said);
      else printf("key %s %s\n", name, said);
      break;
    }
    case ButtonPress:
      if (popup) {
        printf("popup-press %d %d\n", e.xbutton.x_root, e.xbutton.y_root);
        XUngrabPointer(d, CurrentTime);
        XUngrabKeyboard(d, CurrentTime);
        XDestroyWindow(d, popup);
        popup = 0;
      } else if (e.xany.window == alpha && e.xbutton.button == 3) {
        XSetWindowAttributes a;
        a.override_redirect = True;
        a.background_pixel = 0x2222cc;
        popup = XCreateWindow(d, DefaultRootWindow(d), e.xbutton.x_root + 5, e.xbutton.y_root + 5, 80, 60, 0, CopyFromParent, InputOutput, CopyFromParent, CWOverrideRedirect | CWBackPixel, &a);
        XSelectInput(d, popup, ButtonPressMask);
        XMapRaised(d, popup);
        XSync(d, False);
        if (XGrabPointer(d, popup, False, ButtonPressMask, GrabModeAsync, GrabModeAsync, None, None, CurrentTime) != GrabSuccess) printf("popup: no grab\n");
        if (XGrabKeyboard(d, popup, False, GrabModeAsync, GrabModeAsync, CurrentTime) != GrabSuccess) printf("popup: no keyboard grab\n");
        printf("popup %d %d\n", e.xbutton.x_root + 5, e.xbutton.y_root + 5);
      }
      break;
    case ClientMessage:
      if (e.xclient.message_type == protocols && (Atom)e.xclient.data.l[0] == delete_window) {
        printf("delete %s\n", name);
        if (e.xany.window == beta && !ask) {
          ask = make("ask", 420, 120, 120, 60, 0x2222cc, beta);
          printf("ask beta\n");
          break;
        }
        if (e.xany.window == ask) XDestroyWindow(d, beta);
        XDestroyWindow(d, e.xany.window);
        open--;
      }
      break;
    }
    fflush(stdout);
  }
  XCloseDisplay(d);
  return 0;
}
