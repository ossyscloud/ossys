/* xcliptest: an X client for the clipboard test (run.ts, clipboard.sh). Two ways:

     xcliptest own <selection> <text> [seconds]   takes the selection (CLIPBOARD, PRIMARY) holding the text
                                                  and answers for it (UTF8_STRING, STRING, TARGETS) until
                                                  it is taken away ("cleared") or the time runs out
     xcliptest get <selection> <target>           asks for the selection as the target and prints what came:
                                                  text (STRING made UTF-8), atom names for TARGETS, or "none"

   This file is part of OSSys (BSD-3-Clause). */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <sys/select.h>
#include <X11/Xlib.h>
#include <X11/Xatom.h>

static Display *d;

static int own(Atom selection, const char *text, int seconds) {
  Window w = XCreateSimpleWindow(d, DefaultRootWindow(d), 0, 0, 1, 1, 0, 0, 0);
  Atom utf8 = XInternAtom(d, "UTF8_STRING", False), targets = XInternAtom(d, "TARGETS", False);
  time_t until = time(NULL) + seconds;
  XSetSelectionOwner(d, selection, w, CurrentTime);
  if (XGetSelectionOwner(d, selection) != w) { printf("not owner\n"); return 1; }
  printf("owner\n");
  fflush(stdout);
  while (time(NULL) < until) {
    XEvent e;
    if (!XPending(d)) {
      fd_set fds;
      struct timeval tv = { 0, 100000 };
      FD_ZERO(&fds);
      FD_SET(ConnectionNumber(d), &fds);
      select(ConnectionNumber(d) + 1, &fds, NULL, NULL, &tv);
      continue;
    }
    XNextEvent(d, &e);
    if (e.type == SelectionClear) { printf("cleared\n"); fflush(stdout); return 0; }
    if (e.type == SelectionRequest) {
      XSelectionRequestEvent *r = &e.xselectionrequest;
      XEvent reply;
      memset(&reply, 0, sizeof reply);
      reply.xselection.type = SelectionNotify;
      reply.xselection.requestor = r->requestor;
      reply.xselection.selection = r->selection;
      reply.xselection.target = r->target;
      reply.xselection.time = r->time;
      reply.xselection.property = r->property;
      if (r->target == utf8 || r->target == XA_STRING)
        XChangeProperty(d, r->requestor, r->property, r->target, 8, PropModeReplace, (const unsigned char *)text, (int)strlen(text));
      else if (r->target == targets) {
        Atom list[] = { targets, utf8, XA_STRING };
        XChangeProperty(d, r->requestor, r->property, XA_ATOM, 32, PropModeReplace, (const unsigned char *)list, 3);
      } else
        reply.xselection.property = None;
      XSendEvent(d, r->requestor, False, 0, &reply);
      XFlush(d);
      printf("served %s\n", XGetAtomName(d, r->target));
      fflush(stdout);
    }
  }
  printf("timed out\n");
  return 0;
}

static int get(Atom selection, Atom target) {
  Window w = XCreateSimpleWindow(d, DefaultRootWindow(d), 0, 0, 1, 1, 0, 0, 0);
  Atom property = XInternAtom(d, "XCLIPTEST", False), type;
  int format;
  unsigned long n, left;
  unsigned char *data = NULL;
  XEvent e;
  XConvertSelection(d, selection, target, property, w, CurrentTime);
  do XNextEvent(d, &e); while (e.type != SelectionNotify);
  if (e.xselection.property == None) { printf("none\n"); return 0; }
  XGetWindowProperty(d, w, property, 0, 1 << 22, True, AnyPropertyType, &type, &format, &n, &left, &data);
  if (type == XA_ATOM) {
    for (unsigned long i = 0; i < n; i++) printf("%s%s", i ? " " : "", XGetAtomName(d, ((Atom *)data)[i]));
    printf("\n");
  } else if (type == XA_STRING) {
    for (unsigned long i = 0; i < n; i++) {
      unsigned char c = data[i];
      if (c < 0x80) putchar(c);
      else { putchar(0xc0 | (c >> 6)); putchar(0x80 | (c & 0x3f)); }
    }
    printf("\n");
  } else
    printf("%.*s\n", (int)n, data ? (char *)data : "");
  return 0;
}

int main(int argc, char **argv) {
  if (argc < 4 || !(d = XOpenDisplay(NULL))) {
    fprintf(stderr, "usage: xcliptest own <selection> <text> [seconds] | get <selection> <target>\n");
    return 2;
  }
  Atom selection = XInternAtom(d, argv[2], False);
  if (!strcmp(argv[1], "own")) return own(selection, argv[3], argc > 4 ? atoi(argv[4]) : 30);
  return get(selection, XInternAtom(d, argv[3], False));
}
