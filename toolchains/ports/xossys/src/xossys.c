/* Xossys: an X server on the OSSys desktop. A kdrive server (X.Org's hw/kdrive/src, as Xephyr is one),
   in one of two ways. This file is its X side; host.c is its OSSys side (see host.h).

   Rooted: one canvas window of the Wimp holds the whole X
   screen, and a window manager (twm) runs inside it. A DAMAGE region on the screen's pixmap gathers what
   was drawn; the block handler (just before the main loop waits) presents its rectangles to the window's
   pixel surface, once the page has taken the present before (paced by the screen, never waiting for
   it), and not while the window cannot be seen. When the user resizes the window the screen is resized
   to match (RandR: clients hear RRScreenChangeNotify); a client that asks RandR for a size resizes the
   window.

   Rootless (-rootless, and always when started as a service),
   as Xwayland is: the root is never shown, and its coordinates are the desktop's. Every
   child of the root is redirected into a pixmap of its own (Composite, manual redirection, by the
   server itself), and each mapped top-level window gets a desktop window of its own, with the desktop's
   title bar and tools, and its own surface and DAMAGE. The server is the window manager: WM_NAME (or
   _NET_WM_NAME) is the title, WM_DELETE_WINDOW the close tool (a client without it is disconnected; one
   with it is asked, and its desktop window goes at once while the client takes its time: see closing),
   WM_TRANSIENT_FOR keeps a dialogue above its window, a fixed WM_NORMAL_HINTS size makes the window fixed,
   and override-redirect windows (menus, tooltips) and windows of a popup _NET_WM_WINDOW_TYPE are popups.
   A window the user moves is moved in X; one a client moves is moved on the desktop. The desktop window
   that has the keyboard has X's input focus; the one the pointer comes over is raised in X's stacking
   (which decides where X sends a press), with the popups kept above it. An active pointer grab (a menu)
   is a pointer grab on the desktop. Keys come to the server on whichever of its windows has the desktop's
   keyboard and X sends them where its own focus and grabs say, so a menu's keyboard grab is served
   although the menu, a popup, never has the keyboard; a keyboard grab taken while none of the server's
   windows has it asks for it, for a window of the grabbing client (only given if no other program has it).
   The root is the desktop's size, and follows it when the browser's window is resized (RandR: clients
   hear ConfigureNotify on the root and RRScreenChangeNotify), unless -screen chose a size.

   As a service (/sys/services/x.json: a demand service on /tmp/.X11-unix/X0) the server is handed the
   listening socket as descriptor 3 (LISTEN_FDS), listens on it (ListenOnOpenFD) and on nothing of its
   own. A rootless server ends once it has had no window and no client for thirty seconds (-idle); as a
   service, the Services module then listens again.

   On a dense screen the server works at the screen's density, n, a whole number (host.c chooses it once,
   at start: -density, else XOSSYS_DENSITY, else the screen's density rounded; a server already running
   keeps its n): the X screen has n times the desktop's pixels each way, every desktop window shows its X
   window that much finer, and X's root coordinates are the desktop's times n. So that programs draw at a
   size that suits, the server then says the scale as a desktop's settings would: its resolution is 96 n
   dots to the inch (unless -dpi chose one); it is the XSETTINGS manager, with Gdk/WindowScalingFactor n
   (GTK 3 scales by it), Gdk/UnscaledDPI 96 and Xft/DPI 96 n (GTK 2 sizes its fonts so); and the root's
   RESOURCE_MANAGER (the X resources) has Xft.dpi 96 n and a larger font for xterm. At n = 1 it does none of
   this, and is as it always was.

   Input comes from host.c already made into evdev key codes and X buttons at positions in a window,
   through kdrive's keyboard and pointer drivers; the pointer is absolute. The keymap is the prebuilt US
   one the patched XKB reads (toolchains/ports/xorg-server/xkb-builtin-keymap.patch). The cursor is the
   desktop's: the server's cursor image is set as the pointer of the window it is over (miPointer with
   sprite functions of our own, as Xephyr does with its host's cursors), not drawn into the frame buffer.

   This file is part of OSSys (BSD-3-Clause); what it calls is X.Org's (MIT). */
#ifdef HAVE_DIX_CONFIG_H
#include <dix-config.h>
#endif

#include <unistd.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <X11/Xatom.h>
#include <X11/extensions/composite.h>
#include "kdrive.h"
#include "damage.h"
#include "cursorstr.h"
#include "inputstr.h"
#include "xkbsrv.h"
#include "exevents.h"
#include "inpututils.h"
#include "randrstr.h"
#include "mipointer.h"
#include "micmap.h"
#include "opaque.h"
#include "dixstruct.h"
#include "propertyst.h"
#include "xacestr.h"
#include "compint.h"
#include "selection.h"
#include "property.h"
#include "privates.h"
#include "extnsionst.h"
#include <stddef.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <X11/extensions/XIproto.h>
#include <X11/extensions/XI2proto.h>
#include <X11/extensions/renderproto.h>
#include <X11/extensions/compositeproto.h>
#include <X11/extensions/xtestproto.h>
#include <X11/extensions/xfixeswire.h>
#include <X11/extensions/presentproto.h>
#include <X11/fonts/fontstruct.h>
#include "host.h"

#define MAX_RECTS 64
#define MIN_SIDE 64
/* (The desktop's largest, 4096, at the largest density.) */
#define MAX_SIDE 16384
/* A rootless server with no window and no client for this long ends (ms), unless -idle says otherwise. */
#define IDLE_MS 30000
/* (ICCCM's flags, as Xutil.h has them for clients.) */
#define HINT_US_POSITION (1L << 0)
#define HINT_P_POSITION (1L << 2)
#define HINT_P_MIN_SIZE (1L << 4)
#define HINT_P_MAX_SIZE (1L << 5)
#define HINT_INPUT (1L << 0)

typedef struct {
  DamagePtr damage;
  ScreenBlockHandlerProcPtr BlockHandler;
  CARD8 *fb;
} XossysScreen;

static XossysScreen xossys;
static KdKeyboardInfo *keyboard;
static KdPointerInfo *pointer;
static Bool keyboard_on, pointer_on;
static Bool reset_chosen;
/* The lock keys as this server last made them (Caps Lock, Num Lock): followed from the browser's. */
static int locks;
/* The cursor last shown, so that it is not sent again. */
static CursorPtr shown_cursor;
/* Rooted: the one window. */
static int screen_window;
/* Rootless, and whether started as a service (with the listening socket on descriptor 3). */
static Bool rootless, service;
/* Rootless with no -screen: the root follows the desktop's size. */
static Bool follow_desktop;
static Bool redirected;
static CARD32 idle_since;
static int idle_ms = IDLE_MS;
/* -title: the rooted window's title (X2Go's "X2Go: <connection>"); NULL for "X display :N". */
static const char *title_given;
/* -density: X's pixels to each of the desktop's, or 0 to follow the screen's. */
static int density_given;
/* -fill: rooted, top-level windows are kept the window's size. The screen is then larger than the window
   (the desktop's size, if that is more) and does not change with it: the window shows its top left, view_w
   by view_h (0 without -fill). */
static Bool fill;
static int view_w, view_h;

/* ---- Rootless: X's top-level windows, each a desktop window ------------------------------------- */

typedef struct Top {
  struct Top *next;
  WindowPtr win;           /* NULL once the window is destroyed */
  DamagePtr damage;
  int window;              /* the host window, 0 none */
  int w, h;                /* the size of its surface */
  int asked_w, asked_h;    /* the size the desktop was last asked for, or said it had */
  int x, y;                /* where the desktop has its contents */
  Bool popup, fixed, whole, seen;
  Bool closed;             /* the desktop closed it: not shown again until it is mapped afresh */
  CARD32 closing;          /* when its close tool was pressed, its desktop window taken away while the client closes it; 0 if not */
  int min_w, min_h, max_w, max_h;
  char title[256];
} Top;

static Top *tops;
/* (Of confined clients, below: whose window has the desktop's keyboard, and the grabs that end when another's has it.) */
static int keyboard_with;
static void end_confined_grabs(ClientPtr to);
static Bool clipboard_refused(ClientPtr c);
static Bool any_confined;
static void new_drag(void);
static void lend(ClientPtr owner, XID window, Atom property);
static Bool lies_over(WindowPtr w, WindowPtr under);
static Atom atom_wm_protocols, atom_wm_delete, atom_wm_take_focus, atom_net_wm_name, atom_net_type, atom_popup_types[8];
static int popup_types;

static Atom atom(const char *name) { return MakeAtom(name, strlen(name), TRUE); }

static void atoms(void) {
  static const char *const popups[] = {
    "_NET_WM_WINDOW_TYPE_MENU", "_NET_WM_WINDOW_TYPE_DROPDOWN_MENU", "_NET_WM_WINDOW_TYPE_POPUP_MENU", "_NET_WM_WINDOW_TYPE_TOOLTIP",
    "_NET_WM_WINDOW_TYPE_NOTIFICATION", "_NET_WM_WINDOW_TYPE_COMBO", "_NET_WM_WINDOW_TYPE_DND",
  };
  atom_wm_protocols = atom("WM_PROTOCOLS");
  atom_wm_delete = atom("WM_DELETE_WINDOW");
  atom_wm_take_focus = atom("WM_TAKE_FOCUS");
  atom_net_wm_name = atom("_NET_WM_NAME");
  atom_net_type = atom("_NET_WM_WINDOW_TYPE");
  for (popup_types = 0; popup_types < (int) (sizeof popups / sizeof popups[0]); popup_types++)
    atom_popup_types[popup_types] = atom(popups[popup_types]);
}

static PropertyPtr property(WindowPtr w, Atom name) {
  PropertyPtr p;
  return dixLookupProperty(&p, w, name, serverClient, DixReadAccess) == Success ? p : NULL;
}

/* Whether the window's 32-bit property `name` holds `value`. */
static Bool holds(WindowPtr w, Atom name, Atom value) {
  PropertyPtr p = property(w, name);
  uint32_t i;
  if (!p || p->format != 32) return FALSE;
  for (i = 0; i < p->size; i++)
    if (((CARD32 *) p->data)[i] == value) return TRUE;
  return FALSE;
}

/* The window's title: _NET_WM_NAME (UTF-8), else WM_NAME (Latin-1 made UTF-8, or UTF-8 as it is), else its class. */
static void title_of(WindowPtr w, char *out, int len) {
  PropertyPtr p = property(w, atom_net_wm_name);
  int i, n = 0;
  if (!p || p->format != 8 || p->size == 0) p = property(w, XA_WM_NAME);
  out[0] = 0;
  i = 0;
  /* (None, or an empty one, as GTK's message boxes have: the class the program gives its windows, WM_CLASS's second name.) */
  if (!p || p->format != 8 || p->size == 0 || !((char *) p->data)[0]) {
    p = property(w, XA_WM_CLASS);
    if (!p || p->format != 8) return;
    while (i < (int) p->size && ((char *) p->data)[i]) i++;
    i++;
  }
  for (; i < (int) p->size && n < len - 3; i++) {
    unsigned char c = ((unsigned char *) p->data)[i];
    if (c == 0) break;
    if (c >= 0x80 && p->type == XA_STRING) {
      out[n++] = (char) (0xc0 | (c >> 6));
      out[n++] = (char) (0x80 | (c & 0x3f));
    } else
      out[n++] = (char) c;
  }
  out[n] = 0;
}

static Bool is_popup(WindowPtr w) {
  int i;
  if (w->overrideRedirect) return TRUE;
  for (i = 0; i < popup_types; i++)
    if (holds(w, atom_net_type, atom_popup_types[i])) return TRUE;
  return FALSE;
}

/* WM_NORMAL_HINTS: the sizes allowed (0: no limit), and whether the client chose its place. */
static Bool hints(WindowPtr w, Top *t) {
  PropertyPtr p = property(w, XA_WM_NORMAL_HINTS);
  CARD32 *h;
  t->min_w = t->min_h = t->max_w = t->max_h = 0;
  if (!p || p->format != 32 || p->size < 9) return FALSE;
  h = p->data;
  if (h[0] & HINT_P_MIN_SIZE) { t->min_w = h[5]; t->min_h = h[6]; }
  if (h[0] & HINT_P_MAX_SIZE) { t->max_w = h[7]; t->max_h = h[8]; }
  return (h[0] & (HINT_US_POSITION | HINT_P_POSITION)) != 0;
}

static Top *top_of(WindowPtr w) {
  Top *t;
  for (; w && w->parent && w->parent->parent; w = w->parent) {}
  for (t = tops; t; t = t->next)
    if (t->win && t->win == w) return t;
  return NULL;
}

static Top *top_of_window(int window) {
  Top *t;
  for (t = tops; t; t = t->next)
    if (window && t->window == window) return t;
  return NULL;
}

/* The window has been destroyed (its damage with it). */
static void damage_gone(DamagePtr damage, void *closure) {
  Top *t = closure;
  t->damage = NULL;
  t->win = NULL;
}

static void configure(WindowPtr w, Mask mask, int a, int b) {
  XID v[2];
  v[0] = (XID) a;
  v[1] = (XID) b;
  ConfigureWindow(w, mask, v, serverClient);
}

/* Raised in X's stacking, which decides which window a press at a place goes to; the popups stay above. */
static void raise_in_x(Top *t) {
  WindowPtr w, above;
  if (!t->win) return;
  /* (A confined client's window that is not shown, an input-only one, over another program's would take its presses.) */
  if (any_confined)
    for (w = t->win->prevSib; w; w = above) {
      above = w->prevSib;
      if (lies_over(w, t->win)) configure(w, CWStackMode, Below, 0);
    }
  if (t->popup) return;
  /* (In front already, but for popups and windows not mapped: nothing to do.) */
  for (w = t->win->parent->firstChild; w && w != t->win; w = w->nextSib)
    if (w->mapped && !is_popup(w)) break;
  if (w == t->win) return;
  configure(t->win, CWStackMode, Above, 0);
  for (w = t->win->parent->lastChild; w; w = w->prevSib) {
    Top *p = top_of(w);
    if (p && p->popup && w->mapped) configure(w, CWStackMode, Above, 0);
  }
}

/* A message for the client (WM_PROTOCOLS), as XSendEvent with no event mask sends it. */
static void protocol(WindowPtr w, Atom what) {
  xEvent ev;
  memset(&ev, 0, sizeof ev);
  ev.u.u.type = ClientMessage;
  ev.u.u.detail = 32;
  ev.u.clientMessage.window = w->drawable.id;
  ev.u.clientMessage.u.l.type = atom_wm_protocols;
  ev.u.clientMessage.u.l.longs0 = what;
  ev.u.clientMessage.u.l.longs1 = GetTimeInMillis();
  DeliverEventsToWindow(inputInfo.pointer, w, &ev, 1, NoEventMask, NullGrab);
}

/* The client that made the window is disconnected (as a window manager does for one that will not close). */
static void disconnect(WindowPtr w) {
  ClientPtr c = wClient(w);
  if (c && c != serverClient && !c->clientGone) CloseDownClient(c);
}

static void close_top(Top *t) {
  if (t->window) host_window_close(t->window);
  t->window = 0;
}

/* Closing. A client asked to close a window (WM_DELETE_WINDOW) may take a while to take it away: a GTK program
   saves its settings and frees what it holds first, and the window stays until its connection closes (a
   fifth to a half of a second, more in Firefox). So the desktop window goes when the close tool is pressed,
   and the X window is left as it is. It comes back if the client then maps a window of its own (the question
   whether to save, the X window being still mapped) or still has the window mapped after CLOSING_MS (it did
   not close it). A window with a dialogue of its client's above it (WM_TRANSIENT_FOR, mapped) is left on the
   desktop: GTK ignores the request while a modal dialogue is open. */
#define CLOSING_MS 5000

static Bool has_dialogue(WindowPtr w) {
  WindowPtr c, under;
  PropertyPtr p;
  for (c = w->parent->lastChild; c; c = c->prevSib) {
    if (c == w || !c->mapped || wClient(c) != wClient(w) || is_popup(c)) continue;
    p = property(c, XA_WM_TRANSIENT_FOR);
    if (p && p->format == 32 && p->size >= 1 && dixLookupWindow(&under, ((CARD32 *) p->data)[0], serverClient, DixReadAccess) == Success && under == w) return TRUE;
  }
  return FALSE;
}

static void start_closing(Top *t) {
  if (t->popup || has_dialogue(t->win)) return;
  close_top(t);
  t->closed = TRUE;
  t->closing = GetTimeInMillis();
  if (!t->closing) t->closing = 1;
}

/* Brought back: shown again by the block handler (open_top), where it is in X. */
static void stop_closing(Top *t) {
  t->closing = 0;
  t->closed = FALSE;
}

static Top *new_top(WindowPtr w) {
  Top *t = calloc(1, sizeof *t);
  if (!t) return NULL;
  t->win = w;
  t->damage = DamageCreate(NULL, damage_gone, DamageReportNone, FALSE, w->drawable.pScreen, t);
  if (t->damage) DamageRegister(&w->drawable, t->damage);
  t->next = tops;
  tops = t;
  return t;
}

static void free_top(Top *t) {
  Top **at;
  close_top(t);
  if (t->damage) {
    DamageUnregister(t->damage);
    DamageDestroy(t->damage);
  }
  for (at = &tops; *at; at = &(*at)->next)
    if (*at == t) { *at = t->next; break; }
  free(t);
}

/* The process whose window this is: the client's, by the socket's credentials (SO_PEERCRED), else what
   it says itself (_NET_WM_PID); 0 if neither says. The desktop counts the window as that process's for
   the busy dots, as this server was most likely running before the program started. */
static int client_pid(WindowPtr w) {
  ClientPtr c = wClient(w);
  LocalClientCredRec *lcc;
  PropertyPtr p;
  int pid = 0;
  if (c && c != serverClient && GetLocalClientCreds(c, &lcc) != -1) {
    if (lcc->fieldsSet & LCC_PID_SET) pid = lcc->pid;
    FreeLocalClientCreds(lcc);
  }
  if (pid <= 0 && (p = property(w, MakeAtom("_NET_WM_PID", 11, TRUE))) && p->format == 32 && p->size >= 1)
    pid = (int) ((CARD32 *) p->data)[0];
  return pid > 0 ? pid : 0;
}

/* A desktop window for a top-level window just mapped. */
static void open_top(Top *t) {
  WindowPtr w = t->win, under = NULL;
  host_window_spec spec;
  PropertyPtr p;
  char why[200];
  Bool chose;

  memset(&spec, 0, sizeof spec);
  t->popup = is_popup(w);
  chose = hints(w, t);
  title_of(w, t->title, sizeof t->title);
  spec.title = t->title[0] ? t->title : "X window";
  spec.x = t->x = w->drawable.x;
  spec.y = t->y = w->drawable.y;
  spec.width = t->w = t->asked_w = w->drawable.width;
  spec.height = t->h = t->asked_h = w->drawable.height;
  spec.popup = t->popup;
  spec.managed = TRUE;
  spec.client_pid = client_pid(w);
  /* Where the client put it, if it chose (or put it anywhere but the corner); else where the desktop puts new windows. */
  spec.placed = t->popup || chose || spec.x != 0 || spec.y != 0;
  p = property(w, XA_WM_TRANSIENT_FOR);
  if (!t->popup && p && p->format == 32 && p->size >= 1 && dixLookupWindow(&under, ((CARD32 *) p->data)[0], serverClient, DixReadAccess) == Success && under) {
    Top *u = top_of(under);
    spec.transient_for = u ? u->window : 0;
  }
  t->window = host_window_open(&spec, why, sizeof why);
  if (t->window < 0) {
    ErrorF("Xossys: %s\n", why);
    t->window = 0;
    t->closed = TRUE;
    return;
  }
  t->fixed = t->min_w && t->min_w == t->max_w && t->min_h && t->min_h == t->max_h;
  if (t->fixed) host_window_fixed(t->window, TRUE);
  if (host_window_surface(t->window, t->w, t->h) != 0) ErrorF("Xossys: cannot show pixels in a window\n");
  t->whole = TRUE;
}

/* What the window looks like in X, made so on the desktop: title, size, place, and what was drawn. */
static void follow_top(Top *t, void *timeout) {
  WindowPtr w = t->win;
  ScreenPtr pScreen = w->drawable.pScreen;
  PixmapPtr pixmap;
  RegionRec region;
  BoxRec box;
  BoxPtr b;
  int rects[MAX_RECTS * 4], n, i, retry;
  char title[256];
  CARD8 *at;

  if (!t->popup) {
    title_of(w, title, sizeof title);
    if (strcmp(title, t->title) != 0) {
      strcpy(t->title, title);
      host_window_title(t->window, title[0] ? title : "X window");
    }
  }
  if (w->drawable.width != t->w || w->drawable.height != t->h) {
    if (w->drawable.width != t->asked_w || w->drawable.height != t->asked_h) {
      t->asked_w = w->drawable.width;
      t->asked_h = w->drawable.height;
      host_window_size(t->window, t->asked_w, t->asked_h);
    }
    t->w = w->drawable.width;
    t->h = w->drawable.height;
    if (host_window_surface(t->window, t->w, t->h) != 0) ErrorF("Xossys: cannot show pixels in a window\n");
    t->whole = TRUE;
  }
  if (w->drawable.x != t->x || w->drawable.y != t->y) {
    t->x = w->drawable.x;
    t->y = w->drawable.y;
    host_window_move(t->window, t->x, t->y);
  }
  /* What was drawn: the damage, in the window (its border left out). */
  if (!t->whole && (!t->damage || !RegionNotEmpty(DamageRegion(t->damage)))) return;
  pixmap = (*pScreen->GetWindowPixmap) (w);
  if (!pixmap || pixmap == (*pScreen->GetScreenPixmap) (pScreen) || !pixmap->devPrivate.ptr) return;
  if (!host_window_can_present(t->window, &retry)) {
    AdjustWaitForDelay(timeout, retry);
    return;
  }
  box.x1 = box.y1 = 0;
  box.x2 = t->w;
  box.y2 = t->h;
  RegionInit(&region, &box, 1);
  if (!t->whole && t->damage) RegionIntersect(&region, &region, DamageRegion(t->damage));
  n = RegionNumRects(&region);
  b = RegionRects(&region);
  if (n > MAX_RECTS) {
    b = RegionExtents(&region);
    n = 1;
  }
  for (i = 0; i < n; i++) {
    rects[i * 4] = b[i].x1;
    rects[i * 4 + 1] = b[i].y1;
    rects[i * 4 + 2] = b[i].x2 - b[i].x1;
    rects[i * 4 + 3] = b[i].y2 - b[i].y1;
  }
  /* (The window's pixmap holds its border too: (0, 0) of the window is where the pixmap's own place on the screen says.) */
  at = (CARD8 *) pixmap->devPrivate.ptr + (w->drawable.y - pixmap->screen_y) * pixmap->devKind + (w->drawable.x - pixmap->screen_x) * 4;
  if (n > 0) host_window_present(t->window, at, pixmap->devKind, rects, n);
  RegionUninit(&region);
  if (t->damage) DamageEmpty(t->damage);
  t->whole = FALSE;
}

static int clients_connected(void) {
  int i, n = 0;
  for (i = 1; i < currentMaxClients; i++)
    if (clients[i] && !clients[i]->clientGone) n++;
  return n;
}

/* The pointer grab a client holds (a menu's), as a grab on the desktop: on the grabbing window's own desktop window. */
static void follow_grab(void) {
  static int grabbed;
  DeviceIntPtr ptr = inputInfo.pointer;
  GrabPtr g = ptr ? ptr->deviceGrab.grab : NULL;
  int want = 0;
  if (g && !ptr->deviceGrab.implicitGrab) {
    Top *t = top_of(g->window);
    want = t && t->window ? t->window : host_pointer_window();
  }
  if (want == grabbed) return;
  grabbed = want;
  host_grab(want);
}

/* A keyboard grab a client holds (a menu's, xterm's Secure Keyboard): keys reach the server only on a desktop
   window that has the keyboard, so if none of its windows has it, it is asked for (a popup never takes it:
   the window the grabbing one is transient for, else the client's window the pointer is in, else any of the
   client's). The desktop gives it only if it is with none of another program's windows. Asked once a grab. */
static void follow_keyboard_grab(void) {
  static GrabPtr asked;
  DeviceIntPtr kbd = inputInfo.keyboard;
  GrabPtr g = kbd ? kbd->deviceGrab.grab : NULL;
  Top *t, *want = NULL, *under = top_of_window(host_pointer_window());
  WindowPtr parent = NULL;
  PropertyPtr p;
  ClientPtr c;

  if (!g || kbd->deviceGrab.fromPassiveGrab) { asked = NULL; return; }
  if (g == asked || host_keyboard_here()) return;
  asked = g;
  t = top_of(g->window);
  if (t && t->window && !t->popup) want = t;
  if (!want && t && t->win && (p = property(t->win, XA_WM_TRANSIENT_FOR)) && p->format == 32 && p->size >= 1 &&
      dixLookupWindow(&parent, ((CARD32 *) p->data)[0], serverClient, DixReadAccess) == Success && parent) {
    Top *u = top_of(parent);
    if (u && u->window && !u->popup) want = u;
  }
  c = clients[CLIENT_ID(g->resource)];
  if (!want && under && under->win && !under->popup && wClient(under->win) == c) want = under;
  for (t = tops; !want && t; t = t->next)
    if (t->win && t->window && !t->popup && wClient(t->win) == c) want = t;
  if (want) host_window_raise(want->window, TRUE);
}

static void rootless_block(ScreenPtr pScreen, void *timeout) {
  WindowPtr root = pScreen->root, w;
  Top *t, *next;
  Bool shown = FALSE;

  if (!root) return;
  if (!redirected) {
    /* Every top-level window draws into a pixmap of its own, never onto the root. */
    if (compRedirectSubwindows(serverClient, root, CompositeRedirectManual) != Success)
      FatalError("Xossys: cannot redirect the top-level windows (Composite)\n");
    redirected = TRUE;
    atoms();
  }
  for (t = tops; t; t = t->next) t->seen = FALSE;
  /* (Bottom first: a window mapped later is in front.) */
  for (w = root->lastChild; w; w = w->prevSib) {
    if (!w->mapped || w->drawable.class == InputOnly) continue;
    t = top_of(w);
    if (!t && (t = new_top(w)) == NULL) continue;
    t->seen = TRUE;
    if (!t->window && !t->closed) {
      /* A window of a client closing one of its windows: that one comes back first (a dialogue is kept above it). */
      Top *u;
      if (!is_popup(w))
        for (u = tops; u; u = u->next)
          if (u->closing && u->win && u->win->mapped && wClient(u->win) == wClient(w)) { stop_closing(u); open_top(u); }
      open_top(t);
    }
  }
  /* A window its client did not close in time comes back; until then the server wakes to see. */
  for (t = tops; t; t = t->next) {
    CARD32 waited;
    if (!t->closing || !t->seen) continue;
    waited = GetTimeInMillis() - t->closing;
    if (waited >= CLOSING_MS) { stop_closing(t); open_top(t); }
    else AdjustWaitForDelay(timeout, CLOSING_MS - waited);
  }
  for (t = tops; t; t = next) {
    next = t->next;
    if (!t->seen || !t->win) { free_top(t); continue; }
    if (t->window) {
      shown = TRUE;
      follow_top(t, timeout);
    }
  }
  follow_grab();
  follow_keyboard_grab();
  if (idle_ms > 0) {
    /* No window and no client for a while: the server ends (as a service, Services listens again). */
    if (shown || clients_connected() > 0) idle_since = 0;
    else if (!idle_since) {
      /* (Woken when the time is up: nothing else may come to wake the server.) */
      idle_since = GetTimeInMillis();
      AdjustWaitForDelay(timeout, idle_ms + 10);
    }
    else if (GetTimeInMillis() - idle_since >= (CARD32) idle_ms) {
      ErrorF("Xossys: no window and no client for %d seconds: ending\n", idle_ms / 1000);
      dispatchException |= DE_TERMINATE;
      isItTimeToYield = TRUE;
      AdjustWaitForDelay(timeout, 0);
    }
    else
      AdjustWaitForDelay(timeout, idle_ms - (GetTimeInMillis() - idle_since) + 10);
  }
}

/* The user moved, resized, focused, closed a desktop window: X is made to agree. */
static void rootless_event(const host_event *e) {
  Top *t = top_of_window(e->window);
  WindowPtr w = t ? t->win : NULL;
  int bw;

  if (!w) return;
  bw = wBorderWidth(w);
  switch (e->kind) {
  case HOST_MOVED:
    t->x = e->x;
    t->y = e->y;
    if (w->drawable.x != e->x || w->drawable.y != e->y) configure(w, CWX | CWY, e->x - bw, e->y - bw);
    break;
  case HOST_RESIZED: {
    int width = e->x, height = e->y;
    Bool fixed;
    /* The sizes the client allows now, not those of when the window was mapped: a client may change them and then
       its window's size (GTK's window that cannot be resized, when what it holds grows: Inkscape's welcome window
       after its banner), and held to the old ones the window was put back to its first size. */
    (void) hints(w, t);
    fixed = t->min_w && t->min_w == t->max_w && t->min_h && t->min_h == t->max_h;
    if (fixed != t->fixed) {
      t->fixed = fixed;
      host_window_fixed(t->window, fixed);
    }
    /* (Within the sizes the client allows: the canvas is then made that size again.) */
    if (t->min_w && width < t->min_w) width = t->min_w;
    if (t->min_h && height < t->min_h) height = t->min_h;
    if (t->max_w && width > t->max_w) width = t->max_w;
    if (t->max_h && height > t->max_h) height = t->max_h;
    t->asked_w = e->x;
    t->asked_h = e->y;
    if (width != w->drawable.width || height != w->drawable.height) configure(w, CWWidth | CWHeight, width, height);
    if (width != e->x || height != e->y) {
      t->asked_w = width;
      t->asked_h = height;
      host_window_size(t->window, width, height);
    }
    break;
  }
  case HOST_FOCUS:
    if (e->down) {
      PropertyPtr p = property(w, XA_WM_HINTS);
      end_confined_grabs(wClient(w));
      /* A client that takes the focus itself (no input hint, WM_TAKE_FOCUS) is told to. */
      if (p && p->format == 32 && p->size >= 2 && (((CARD32 *) p->data)[0] & HINT_INPUT) && !((CARD32 *) p->data)[1] && holds(w, atom_wm_protocols, atom_wm_take_focus))
        protocol(w, atom_wm_take_focus);
      else
        SetInputFocus(serverClient, inputInfo.keyboard, w->drawable.id, RevertToPointerRoot, CurrentTime, FALSE);
      raise_in_x(t);
    }
    else if (inputInfo.keyboard->focus && inputInfo.keyboard->focus->win == w) {
      if (keyboard_with == wClient(w)->index) keyboard_with = -1;
      SetInputFocus(serverClient, inputInfo.keyboard, None, RevertToNone, CurrentTime, FALSE);
    }
    break;
  case HOST_ENTER:
    raise_in_x(t);
    break;
  case HOST_CLOSE_REQUEST:
    if (holds(w, atom_wm_protocols, atom_wm_delete)) {
      protocol(w, atom_wm_delete);
      start_closing(t);
    }
    else disconnect(w);
    break;
  case HOST_CLOSED:
    /* (Gone from the desktop without the client agreeing: the client goes, as when it does not answer.) */
    t->window = 0;
    t->closed = TRUE;
    disconnect(w);
    break;
  case HOST_GRAB_ENDED:
    /* (The user pressed Escape and the client did not let go: the grab ends.) */
    if (inputInfo.pointer->deviceGrab.grab) (*inputInfo.pointer->deviceGrab.DeactivateGrab) (inputInfo.pointer);
    break;
  }
}

/* ---- The clipboard: X's selections and the desktop's one clipboard --------------- */

/* The bridge is the server itself, with a window of its own that no client sees (unmapped, InputOnly,
   the server's): when the desktop's clipboard is set by someone else, the server takes CLIPBOARD and
   PRIMARY with that window and answers ConvertSelection for them itself (UTF8_STRING, STRING, TEXT,
   TARGETS, TIMESTAMP), from its copy of the desktop's text; when an X client takes CLIPBOARD or PRIMARY,
   the server asks it for UTF8_STRING (else STRING) into a property of that window, as any requestor would
   (INCR too), and puts the text on the desktop's clipboard. So a selection made in X (xterm's PRIMARY, or
   its CLIPBOARD with selectToClipboard) is on the desktop's clipboard, and what is copied on the desktop
   is pasted in X by either. */

#define CLIP_MAX (16 << 20)
/* How long an owner has to answer (ms), each way of asking. */
#define CLIP_WAIT_MS 2000

static WindowPtr clip_win;
static Atom atom_clipboard, atom_targets, atom_utf8, atom_text, atom_timestamp, atom_incr, atom_clip_property;
static char *clip_text;            /* the desktop's clipboard, as last known (UTF-8) */
static int (*convert_selection)(ClientPtr);
/* Fetching from an X owner: the selection (None: not fetching), the target asked for, since when, INCR. */
static Atom fetching, fetch_target, fetch_next;
static CARD32 fetch_since;
static Bool fetch_incr;
/* An X owner of CLIPBOARD or PRIMARY went (its client or window): the server holds the text again. */
static Bool reown;
static char *got;
static size_t got_len;

static Bool bridged(Atom selection) { return selection == XA_PRIMARY || selection == atom_clipboard; }

/* UTF-8 as Latin-1 (what has no Latin-1 character becomes '?'): a string to free, its length in *len. */
static char *latin1_of(const char *utf8, size_t *len) {
  const unsigned char *u = (const unsigned char *) utf8;
  char *out = malloc(strlen(utf8) + 1);
  size_t n = 0;
  if (!out) return NULL;
  while (*u) {
    unsigned c = *u;
    int more = c < 0x80 ? 0 : c >= 0xf0 ? 3 : c >= 0xe0 ? 2 : c >= 0xc0 ? 1 : 0;
    if (c >= 0x80 && more == 0) { u++; out[n++] = '?'; continue; }
    c = more == 0 ? c : more == 1 ? c & 0x1f : more == 2 ? c & 0x0f : c & 0x07;
    u++;
    while (more-- > 0 && (*u & 0xc0) == 0x80) c = (c << 6) | (*u++ & 0x3f);
    out[n++] = c < 0x100 ? (char) c : '?';
  }
  out[n] = 0;
  *len = n;
  return out;
}

/* Latin-1 as UTF-8: a string to free. */
static char *utf8_of(const char *latin1, size_t len) {
  char *out = malloc(len * 2 + 1);
  size_t i, n = 0;
  if (!out) return NULL;
  for (i = 0; i < len; i++) {
    unsigned char c = (unsigned char) latin1[i];
    if (c == 0) break;
    if (c < 0x80) out[n++] = (char) c;
    else { out[n++] = (char) (0xc0 | (c >> 6)); out[n++] = (char) (0x80 | (c & 0x3f)); }
  }
  out[n] = 0;
  return out;
}

static Bool all_latin1(const char *utf8) {
  const unsigned char *u = (const unsigned char *) utf8;
  for (; *u; u++)
    if (*u >= 0xc4) return FALSE;   /* (0xc2 and 0xc3 lead U+0080 to U+00FF) */
  return TRUE;
}

/* The server takes a selection with a window of its own, as SetSelectionOwner does for a client. */
static void own_with(Atom selection, WindowPtr win) {
  Selection *s;
  SelectionInfoRec info;
  int rc = dixLookupSelection(&s, selection, serverClient, DixSetAttrAccess);
  UpdateCurrentTime();
  if (rc == BadMatch) {
    if ((s = dixAllocateObjectWithPrivates(Selection, PRIVATE_SELECTION)) == NULL) return;
    s->selection = selection;
    s->next = CurrentSelections;
    CurrentSelections = s;
  } else if (rc != Success)
    return;
  else if (s->client && s->client != serverClient) {
    xEvent ev;
    memset(&ev, 0, sizeof ev);
    ev.u.u.type = SelectionClear;
    ev.u.selectionClear.time = currentTime.milliseconds;
    ev.u.selectionClear.window = s->window;
    ev.u.selectionClear.atom = selection;
    WriteEventsToClient(s->client, 1, &ev);
  }
  s->lastTimeChanged = currentTime;
  s->window = win->drawable.id;
  s->pWin = win;
  s->client = serverClient;
  info.selection = s;
  info.client = serverClient;
  info.kind = SelectionSetOwner;
  CallCallbacks(&SelectionCallback, &info);
}

static void own(Atom selection) { own_with(selection, clip_win); }

/* The desktop's clipboard changed: X's CLIPBOARD and PRIMARY are now the server's, holding it. */
static void clipboard_from_desktop(void) {
  char *text = host_clipboard_get();
  if (!text || !clip_win) { free(text); return; }
  free(clip_text);
  clip_text = text;
  own(atom_clipboard);
  own(XA_PRIMARY);
}

/* Puts the text asked for into the requestor's property: whether it could. */
static Bool convert(WindowPtr requestor, Selection *s, Atom target, Atom property) {
  const char *text = clip_text ? clip_text : "";
  if (target == atom_targets) {
    Atom targets[] = { atom_targets, atom_timestamp, atom_utf8, XA_STRING, atom_text };
    return dixChangeWindowProperty(serverClient, requestor, property, XA_ATOM, 32, PropModeReplace, sizeof targets / sizeof targets[0], targets, TRUE) == Success;
  }
  if (target == atom_timestamp) {
    CARD32 t = s->lastTimeChanged.milliseconds;
    return dixChangeWindowProperty(serverClient, requestor, property, XA_INTEGER, 32, PropModeReplace, 1, &t, TRUE) == Success;
  }
  if (target == atom_utf8 || (target == atom_text && !all_latin1(text)))
    return dixChangeWindowProperty(serverClient, requestor, property, atom_utf8, 8, PropModeReplace, strlen(text), text, TRUE) == Success;
  if (target == XA_STRING || target == atom_text) {
    size_t len;
    char *latin1 = latin1_of(text, &len);
    Bool done = latin1 && dixChangeWindowProperty(serverClient, requestor, property, XA_STRING, 8, PropModeReplace, len, latin1, TRUE) == Success;
    free(latin1);
    return done;
  }
  return FALSE;
}

/* Answered as an owner that would not convert. */
static int not_converted(ClientPtr client, const xConvertSelectionReq *stuff) {
  xEvent ev;
  memset(&ev, 0, sizeof ev);
  ev.u.u.type = SelectionNotify;
  ev.u.selectionNotify.time = stuff->time;
  ev.u.selectionNotify.requestor = stuff->requestor;
  ev.u.selectionNotify.selection = stuff->selection;
  ev.u.selectionNotify.target = stuff->target;
  ev.u.selectionNotify.property = None;
  WriteEventsToClient(client, 1, &ev);
  return Success;
}

/* ConvertSelection: for a selection the server holds, answered here (no client would hear the request). */
static int answer_convert_selection(ClientPtr client) {
  REQUEST(xConvertSelectionReq);
  Selection *s;
  WindowPtr requestor;
  Atom property;
  xEvent ev;

  REQUEST_SIZE_MATCH(xConvertSelectionReq);
  /* (A confined client whose personality does not declare the clipboard reads neither selection: both are the
     desktop's clipboard, whoever holds them.) */
  if (clip_win && bridged(stuff->selection) && clipboard_refused(client)) return not_converted(client, stuff);
  if (!clip_win || !ValidAtom(stuff->selection) || !ValidAtom(stuff->target) || (stuff->property != None && !ValidAtom(stuff->property)) ||
      dixLookupSelection(&s, stuff->selection, client, DixReadAccess) != Success || s->pWin != clip_win || s->client != serverClient ||
      dixLookupWindow(&requestor, stuff->requestor, client, DixSetAttrAccess) != Success)
    return convert_selection(client);
  /* (A client of before ICCCM 2 may name no property: the target's name is used.) */
  property = stuff->property != None ? stuff->property : stuff->target;
  memset(&ev, 0, sizeof ev);
  ev.u.u.type = SelectionNotify;
  ev.u.selectionNotify.time = stuff->time;
  ev.u.selectionNotify.requestor = stuff->requestor;
  ev.u.selectionNotify.selection = stuff->selection;
  ev.u.selectionNotify.target = stuff->target;
  ev.u.selectionNotify.property = convert(requestor, s, stuff->target, property) ? property : None;
  WriteEventsToClient(client, 1, &ev);
  return Success;
}

/* An X client took CLIPBOARD or PRIMARY: what it holds is fetched (from the block handler). */
static void selection_changed(CallbackListPtr *list, void *data, void *call) {
  SelectionInfoRec *info = call;
  if (any_confined && info->kind == SelectionSetOwner && info->selection->selection == atom("XdndSelection")) new_drag();
  if (!bridged(info->selection->selection)) return;
  if (info->kind == SelectionSetOwner && info->client != serverClient && info->selection->client)
    fetch_next = info->selection->selection;
  else if (info->kind != SelectionSetOwner && info->selection->client != serverClient)
    reown = TRUE;
}

/* Asks the selection's owner for it as `target`, into the server's window. */
static void ask(Atom selection, Atom target) {
  Selection *s;
  xEvent ev;
  fetching = None;
  if (dixLookupSelection(&s, selection, serverClient, DixReadAccess) != Success || !s->client || s->client == serverClient || s->client->clientGone) return;
  DeleteProperty(serverClient, clip_win, atom_clip_property);
  UpdateCurrentTime();
  memset(&ev, 0, sizeof ev);
  ev.u.u.type = SelectionRequest;
  ev.u.selectionRequest.owner = s->window;
  ev.u.selectionRequest.time = currentTime.milliseconds;
  ev.u.selectionRequest.requestor = clip_win->drawable.id;
  ev.u.selectionRequest.selection = selection;
  ev.u.selectionRequest.target = target;
  ev.u.selectionRequest.property = atom_clip_property;
  if (any_confined) lend(s->client, clip_win->drawable.id, atom_clip_property);
  WriteEventsToClient(s->client, 1, &ev);
  fetching = selection;
  fetch_target = target;
  fetch_since = GetTimeInMillis();
  fetch_incr = FALSE;
  free(got);
  got = NULL;
  got_len = 0;
}

static void take_bytes(const void *data, size_t len) {
  char *more;
  if (got_len + len > CLIP_MAX || (more = realloc(got, got_len + len + 1)) == NULL) return;
  got = more;
  memcpy(got + got_len, data, len);
  got_len += len;
  got[got_len] = 0;
}

/* What was fetched goes on the desktop's clipboard. */
static void fetched(void) {
  char *text = fetch_target == XA_STRING ? utf8_of(got ? got : "", got_len) : strdup(got ? got : "");
  fetching = None;
  if (!text) return;
  free(clip_text);
  clip_text = text;
  host_clipboard_set(text);
}

/* Each turn of the main loop: the window made, a fetch begun, what an owner put in the property taken in. */
static void clipboard_block(ScreenPtr pScreen, void *timeout) {
  PropertyPtr p;
  CARD32 now;

  if (!clip_win) {
    int error;
    XID id = FakeClientID(0);
    if (!pScreen->root) return;
    clip_win = CreateWindow(id, pScreen->root, -1, -1, 1, 1, 0, InputOnly, 0, NULL, 0, serverClient, CopyFromParent, &error);
    if (!clip_win || !AddResource(id, RT_WINDOW, clip_win)) {
      clip_win = NULL;
      ErrorF("Xossys: no window for the clipboard: X's selections are not the desktop's\n");
      return;
    }
    atom_clipboard = atom("CLIPBOARD");
    atom_targets = atom("TARGETS");
    atom_utf8 = atom("UTF8_STRING");
    atom_text = atom("TEXT");
    atom_timestamp = atom("TIMESTAMP");
    atom_incr = atom("INCR");
    atom_clip_property = atom("_OSSYS_CLIPBOARD");
    if (!convert_selection) {
      convert_selection = ProcVector[X_ConvertSelection];
      ProcVector[X_ConvertSelection] = answer_convert_selection;
    }
    AddCallback(&SelectionCallback, selection_changed, NULL);
    fetching = fetch_next = None;
    reown = FALSE;
    /* What was on the desktop's clipboard before the server started is X's to paste. */
    free(clip_text);
    clip_text = host_clipboard_get();
    if (clip_text && clip_text[0]) {
      own(atom_clipboard);
      own(XA_PRIMARY);
    }
  }
  if (reown && !fetching) {
    /* (What the owner that went held is the desktop's clipboard now, unless something newer is: so X can still paste it.) */
    Selection *sel;
    reown = FALSE;
    if (clip_text && clip_text[0])
      for (sel = CurrentSelections; sel; sel = sel->next)
        if (bridged(sel->selection) && !sel->client) own(sel->selection);
  }
  if (!fetching && fetch_next) {
    Atom selection = fetch_next;
    fetch_next = None;
    ask(selection, atom_utf8);
  }
  if (!fetching) return;
  now = GetTimeInMillis();
  p = property(clip_win, atom_clip_property);
  if (p) {
    Bool incr = p->type == atom_incr;
    if (!fetch_incr && incr)
      fetch_incr = TRUE;                        /* in pieces: each deletion asks for the next */
    else if (p->format == 8 && (p->type == atom_utf8 || p->type == XA_STRING || p->type == atom_text)) {
      if (p->type == XA_STRING) fetch_target = XA_STRING;
      if (fetch_incr && p->size == 0) { DeleteProperty(serverClient, clip_win, atom_clip_property); fetched(); return; }
      take_bytes(p->data, p->size);
      if (!fetch_incr) { DeleteProperty(serverClient, clip_win, atom_clip_property); fetched(); return; }
    } else {
      /* (Something not text: given up.) */
      DeleteProperty(serverClient, clip_win, atom_clip_property);
      fetching = None;
      return;
    }
    DeleteProperty(serverClient, clip_win, atom_clip_property);
    fetch_since = now;
  } else if (now - fetch_since >= CLIP_WAIT_MS) {
    /* No answer (or a refusal, which only the requestor's client would hear): STRING, then nothing. */
    if (fetch_target == atom_utf8 && !fetch_incr) ask(fetching, XA_STRING);
    else fetching = None;
  }
  if (fetching) AdjustWaitForDelay(timeout, CLIP_WAIT_MS / 4);
}

/* ---- The scale, said to programs (only at a density above 1) ----------------------------------- */

/* Once a server generation: the X resources on the root, and the XSETTINGS manager's selection and
   settings, on a window of the server's own that no client sees. */
static Bool settings_made;

static void settings_put(CARD8 **at, const char *name, INT32 value) {
  CARD16 len = (CARD16) strlen(name);
  CARD32 serial = 0;
  CARD8 *p = *at;
  p[0] = 0;  /* an integer */
  p[1] = 0;
  memcpy(p + 2, &len, 2);
  memcpy(p + 4, name, len);
  p += 4 + ((len + 3) & ~3);
  memcpy(p, &serial, 4);
  memcpy(p + 4, &value, 4);
  *at = p + 8;
}

static void settings_block(ScreenPtr pScreen) {
  int n = host_density(), error;
  WindowPtr win;
  XID id;
  char resources[256], name[32];
  CARD8 data[256], *at = data;
  CARD32 serial = 0, count = 3;

  if (settings_made || !pScreen->root || n <= 1)
    return;
  settings_made = TRUE;
  /* The X resources, as xrdb would set them: Xft's resolution (Xt and Xft programs size fonts in points
     by it), and xterm's font made larger (the bitmap fonts have one size each). */
  snprintf(resources, sizeof resources, "Xft.dpi:\t%d\nXTerm*VT100.font:\t10x20\nXTerm*VT100.utf8Fonts.font:\t10x20\n", 96 * n);
  dixChangeWindowProperty(serverClient, pScreen->root, XA_RESOURCE_MANAGER, XA_STRING, 8, PropModeReplace, strlen(resources), resources, TRUE);
  /* XSETTINGS (freedesktop.org's): the manager owns _XSETTINGS_S<screen> with a window whose
     _XSETTINGS_SETTINGS holds the settings (here in this machine's byte order, said in the first byte). */
  id = FakeClientID(0);
  win = CreateWindow(id, pScreen->root, -1, -1, 1, 1, 0, InputOnly, 0, NULL, 0, serverClient, CopyFromParent, &error);
  if (!win || !AddResource(id, RT_WINDOW, win)) {
    ErrorF("Xossys: no window for XSETTINGS: GTK programs are not told the scale\n");
    return;
  }
  memset(data, 0, sizeof data);
  data[0] = 0;  /* LSBFirst: WebAssembly is little-endian */
  memcpy(data + 4, &serial, 4);
  memcpy(data + 8, &count, 4);
  at = data + 12;
  settings_put(&at, "Gdk/WindowScalingFactor", n);
  settings_put(&at, "Gdk/UnscaledDPI", 96 * 1024);
  settings_put(&at, "Xft/DPI", 96 * n * 1024);
  dixChangeWindowProperty(serverClient, win, atom("_XSETTINGS_SETTINGS"), atom("_XSETTINGS_SETTINGS"), 8, PropModeReplace, at - data, data, TRUE);
  snprintf(name, sizeof name, "_XSETTINGS_S%d", pScreen->myNum);
  own_with(atom(name), win);
}

/* ---- Rooted: the frame buffer, one window ------------------------------------------------------- */

static Bool map_framebuffer(KdScreenInfo *screen) {
  CARD8 *fb = calloc((size_t)screen->width * screen->height, 4);
  if (!fb)
    return FALSE;
  free(xossys.fb);
  xossys.fb = fb;
  screen->fb.byteStride = screen->width * 4;
  screen->fb.pixelStride = screen->width;
  screen->fb.frameBuffer = fb;
  return TRUE;
}

static Bool set_damage(ScreenPtr pScreen) {
  PixmapPtr pixmap = (*pScreen->GetScreenPixmap) (pScreen);
  if (rootless)
    return TRUE;
  xossys.damage = DamageCreate(NULL, NULL, DamageReportNone, TRUE, pScreen, pScreen);
  if (!xossys.damage)
    return FALSE;
  DamageRegister(&pixmap->drawable, xossys.damage);
  return TRUE;
}

static void unset_damage(void) {
  if (xossys.damage)
    DamageDestroy(xossys.damage);
  xossys.damage = NULL;
}

/* What was drawn since the last present, to the window's surface. */
static void present(ScreenPtr pScreen, void *timeout) {
  KdScreenPriv(pScreen);
  KdScreenInfo *screen = pScreenPriv->screen;
  RegionPtr region;
  int rects[MAX_RECTS * 4], n, i, retry;
  BoxPtr box;

  if (!xossys.damage)
    return;
  region = DamageRegion(xossys.damage);
  if (!RegionNotEmpty(region))
    return;
  if (!host_window_can_present(screen_window, &retry)) {
    AdjustWaitForDelay(timeout, retry);
    return;
  }
  n = RegionNumRects(region);
  box = RegionRects(region);
  if (n > MAX_RECTS) {
    /* (Many small pieces: their extent, copied once.) */
    box = RegionExtents(region);
    n = 1;
  }
  for (i = 0; i < n; i++) {
    rects[i * 4] = box[i].x1;
    rects[i * 4 + 1] = box[i].y1;
    rects[i * 4 + 2] = box[i].x2 - box[i].x1;
    rects[i * 4 + 3] = box[i].y2 - box[i].y1;
  }
  if (view_w) {
    /* (Only what the window shows of the screen.) */
    int m = 0;
    for (i = 0; i < n; i++) {
      int x = rects[i * 4], y = rects[i * 4 + 1], w = rects[i * 4 + 2], h = rects[i * 4 + 3];
      if (x + w > view_w) w = view_w - x;
      if (y + h > view_h) h = view_h - y;
      if (w <= 0 || h <= 0) continue;
      rects[m * 4] = x; rects[m * 4 + 1] = y; rects[m * 4 + 2] = w; rects[m * 4 + 3] = h;
      m++;
    }
    n = m;
    if (!n) {
      DamageEmpty(xossys.damage);
      return;
    }
  }
  host_window_present(screen_window, screen->fb.frameBuffer, screen->fb.byteStride, rects, n);
  DamageEmpty(xossys.damage);
}

/* -fill: each mapped top-level window is kept at the screen's top left and of the desktop window's size, as a
   window manager that maximised it would, so that a client whose screen is its window's size (X2Go's agent)
   follows the desktop's window when the user resizes it. Popups (override-redirect) are left alone.
   The agent follows its window only where it finds a window manager (without one it takes the whole screen
   and keeps to it) and a screen larger than its window (the screen's size as it was when the agent connected
   is the most it will ever follow to). So the server holds the root's redirection itself: a client that
   tries to find a window manager by selecting it is refused, as if there were one, and nothing is
   redirected, since the server is sent no events. */
static void fill_block(ScreenPtr pScreen) {
  WindowPtr w;
  if (pScreen->root && !(pScreen->root->eventMask & SubstructureRedirectMask))
    (void) EventSelectForWindow(pScreen->root, serverClient, pScreen->root->eventMask | SubstructureRedirectMask);
  for (w = pScreen->root ? pScreen->root->firstChild : NULL; w; w = w->nextSib) {
    XID v[5] = { 0, 0, (XID) view_w, (XID) view_h, 0 };
    if (!w->mapped || w->overrideRedirect || w->drawable.class != InputOutput)
      continue;
    if (w->origin.x != 0 || w->origin.y != 0 || w->drawable.width != view_w ||
        w->drawable.height != view_h || wBorderWidth(w) != 0)
      ConfigureWindow(w, CWX | CWY | CWWidth | CWHeight | CWBorderWidth, v, serverClient);
  }
}

static void block_handler(ScreenPtr pScreen, void *timeout) {
  pScreen->BlockHandler = xossys.BlockHandler;
  (*pScreen->BlockHandler) (pScreen, timeout);
  xossys.BlockHandler = pScreen->BlockHandler;
  pScreen->BlockHandler = block_handler;
  if (rootless)
    rootless_block(pScreen, timeout);
  else {
    if (view_w)
      fill_block(pScreen);
    present(pScreen, timeout);
  }
  settings_block(pScreen);
  clipboard_block(pScreen, timeout);
}

/* ---- Resizing (RandR) -------------------------------------------------------------------- */

static Bool randr_get_info(ScreenPtr pScreen, Rotation *rotations) {
  KdScreenPriv(pScreen);
  KdScreenInfo *screen = pScreenPriv->screen;
  RRScreenSizePtr size;

  *rotations = RR_Rotate_0;
  size = RRRegisterSize(pScreen, screen->width, screen->height, screen->width_mm, screen->height_mm);
  RRSetCurrentConfig(pScreen, RR_Rotate_0, 0, size);
  return TRUE;
}

/* The screen becomes width by height: a new frame buffer and surface, everything exposed. With
   from_window, the window is that size already (the user resized it); otherwise it is asked to be.
   Rootless, only the desktop changes it (from_window: the desktop is that size now), and there is no
   window or surface: the root is resized, and the windows keep their own pixmaps (Composite). */
static Bool resize_screen(ScreenPtr pScreen, int width, int height, Bool from_window) {
  KdScreenPriv(pScreen);
  KdScreenInfo *screen = pScreenPriv->screen;
  Bool enabled = pScreenPriv->enabled;
  int old_width = screen->width, old_height = screen->height;

  /* (Rootless, the screen is the desktop: no client changes its size.) */
  if (rootless && !from_window)
    return FALSE;
  /* (Nor with -fill: the screen is larger than the window on purpose.) */
  if (view_w && !from_window)
    return FALSE;
  if (width < MIN_SIDE || height < MIN_SIDE || width > MAX_SIDE || height > MAX_SIDE)
    return FALSE;
  if (width == screen->width && height == screen->height)
    return TRUE;
  if (enabled)
    KdDisableScreen(pScreen);
  unset_damage();
  screen->width = width;
  screen->height = height;
  if (!map_framebuffer(screen) || (!rootless && host_window_surface(screen_window, view_w ? view_w : width, view_h ? view_h : height) != 0)) {
    screen->width = old_width;
    screen->height = old_height;
    (void) map_framebuffer(screen);
    if (!rootless) (void) host_window_surface(screen_window, view_w ? view_w : old_width, view_h ? view_h : old_height);
    set_damage(pScreen);
    if (enabled)
      KdEnableScreen(pScreen);
    return FALSE;
  }
  if (!from_window && !rootless)
    host_window_size(screen_window, width, height);
  /* (The same dots to the millimetre.) */
  screen->width_mm = old_width ? (int) ((long) pScreen->mmWidth * width / old_width) : screen->width_mm;
  screen->height_mm = old_height ? (int) ((long) pScreen->mmHeight * height / old_height) : screen->height_mm;
  pScreen->width = width;
  pScreen->height = height;
  pScreen->mmWidth = screen->width_mm;
  pScreen->mmHeight = screen->height_mm;
  (*pScreen->ModifyPixmapHeader) (fbGetScreenPixmap(pScreen), width, height, screen->fb.depth,
                                  screen->fb.bitsPerPixel, screen->fb.byteStride, screen->fb.frameBuffer);
  set_damage(pScreen);
  if (enabled)
    KdEnableScreen(pScreen);
  RRScreenSizeNotify(pScreen);
  return TRUE;
}

static Bool randr_set_config(ScreenPtr pScreen, Rotation rotation, int rate, RRScreenSizePtr size) {
  return resize_screen(pScreen, size->width, size->height, FALSE);
}

static void window_resized(int width, int height) {
  ScreenPtr pScreen = screenInfo.screens[0];
  RROutputPtr output;

  if (pScreen && view_w) {
    /* -fill: the window shows more or less of a screen that stays as it is. (A window larger than the
       screen, as when the browser's own window has grown since: the screen grows to it.) */
    if (width < MIN_SIDE || height < MIN_SIDE || (width == view_w && height == view_h))
      return;
    view_w = width;
    view_h = height;
    if (width <= pScreen->width && height <= pScreen->height) {
      RegionRec all;
      BoxRec box = { 0, 0, width, height };
      if (host_window_surface(screen_window, width, height) != 0)
        return;
      RegionInit(&all, &box, 1);
      DamageDamageRegion(&(*pScreen->GetScreenPixmap) (pScreen)->drawable, &all);
      RegionUninit(&all);
      return;
    }
    if (width < pScreen->width) width = pScreen->width;
    if (height < pScreen->height) height = pScreen->height;
  }
  if (!pScreen || !resize_screen(pScreen, width, height, TRUE))
    return;
  /* (Forget the sizes registered before: randr_get_info registers the one there is now.) */
  output = RRFirstOutput(pScreen);
  if (output)
    RROutputSetModes(output, NULL, 0, 0);
}

/* ---- The card and screen (kdrive's driver functions) ------------------------------------------ */

static Bool card_init(KdCardInfo *card) {
  return TRUE;
}

static Bool screen_initialize(KdScreenInfo *screen) {
  char why[200], title[64];
  host_window_spec spec;

  if (host_connect(density_given, why, sizeof why) != 0)
    FatalError("Xossys: %s\n", why);
  /* (Denser: 96 dots to the inch at each of the desktop's pixels. At 1 kdrive's own, as ever.) */
  if (host_density() > 1 && !monitorResolution)
    monitorResolution = 96 * host_density();
  if (!screen->width || !screen->height) {
    host_default_size(&screen->width, &screen->height, rootless);
    follow_desktop = rootless;
  }
  if (screen->width < MIN_SIDE || screen->height < MIN_SIDE || screen->width > MAX_SIDE || screen->height > MAX_SIDE)
    FatalError("Xossys: a screen is %d to %d pixels each way\n", MIN_SIDE, MAX_SIDE);
  if (fill && !rootless) {
    /* The window is the size asked for, and the screen the desktop's where that is more. */
    int w, h;
    if (!view_w) {
      view_w = screen->width;
      view_h = screen->height;
    }
    host_default_size(&w, &h, TRUE);
    if (w > screen->width && w <= MAX_SIDE) screen->width = w;
    if (h > screen->height && h <= MAX_SIDE) screen->height = h;
  }
  if (screen->fb.depth && screen->fb.depth != 24)
    ErrorF("Xossys: only depth 24 is shown; using it\n");
  screen->fb.depth = 24;
  screen->fb.bitsPerPixel = 32;
  screen->fb.visuals = 1 << TrueColor;
  screen->fb.redMask = 0xff0000;
  screen->fb.greenMask = 0x00ff00;
  screen->fb.blueMask = 0x0000ff;
  screen->rate = 60;
  screen->randr = RR_Rotate_0;
  if (!map_framebuffer(screen))
    return FALSE;
  /* As a service: the listening socket Services handed over (it was not listened on by the server itself). */
  if (service && serverGeneration == 1)
    ListenOnOpenFD(3, FALSE);
  if (rootless)
    return TRUE;
  if (title_given) snprintf(title, sizeof title, "%s", title_given);
  else snprintf(title, sizeof title, "X display :%s", display);
  memset(&spec, 0, sizeof spec);
  spec.title = title;
  spec.width = view_w ? view_w : screen->width;
  spec.height = view_h ? view_h : screen->height;
  if (!screen_window && (screen_window = host_window_open(&spec, why, sizeof why)) < 0)
    FatalError("Xossys: %s\n", why);
  if (host_window_surface(screen_window, spec.width, spec.height) != 0)
    FatalError("Xossys: cannot show pixels in the window\n");
  return TRUE;
}

static Bool screen_init(ScreenPtr pScreen) {
  pScreen->CreateColormap = fbInitializeColormap;
  return TRUE;
}

static Bool finish_screen_init(ScreenPtr pScreen) {
  rrScrPrivPtr rr;

  if (!RRScreenInit(pScreen))
    return FALSE;
  rr = rrGetScrPriv(pScreen);
  rr->rrGetInfo = randr_get_info;
  rr->rrSetConfig = randr_set_config;
  xossys.BlockHandler = pScreen->BlockHandler;
  pScreen->BlockHandler = block_handler;
  return TRUE;
}

static Bool create_resources(ScreenPtr pScreen) {
  return set_damage(pScreen);
}

static void screen_fini(KdScreenInfo *screen) {
  xossys.BlockHandler = NULL;
}

static void card_fini(KdCardInfo *card) {
}

static void close_screen(ScreenPtr pScreen) {
  unset_damage();
  /* (Rootless: the windows went with their clients; what is left of their desktop windows goes now.) */
  while (tops)
    free_top(tops);
  redirected = FALSE;
  /* (The clipboard's window went with the server's resources, and the settings' with it.) */
  clip_win = NULL;
  settings_made = FALSE;
  fetching = fetch_next = None;
  reown = FALSE;
}

static void get_colors(ScreenPtr pScreen, int n, xColorItem *defs) {
  while (n--) {
    defs->red = defs->green = defs->blue = 0;
    defs++;
  }
}

static void put_colors(ScreenPtr pScreen, int n, xColorItem *defs) {
}

/* ---- The cursor: the desktop's pointer, given the server's picture ------------------------- */

/* A cursor the desktop has a pointer of its own for is shown as that (a CSS cursor), so X windows keep the
   desktop's pointer theme: the arrows and X's root cursor as the desktop's own pointer (""), the I-beam as
   "text", and so on. Such cursors arrive as glyphs of the cursor font (XCreateFontCursor, and libXcursor's
   fallback when there is no cursor theme, which is how GTK's named cursors come), known by the glyph, or carry
   a name (XFixes, as libXcursor gives the cursors of a theme). Anything else is shown as its picture. */
static const struct { unsigned short glyph; const char *shape; } glyph_shapes[] = {
  /* cursorfont.h's numbers */
  { 0, "" } /* X_cursor */, { 2, "" } /* arrow */, { 12, "sw-resize" } /* bottom_left_corner */,
  { 14, "se-resize" } /* bottom_right_corner */, { 16, "s-resize" } /* bottom_side */, { 26, "wait" } /* clock */,
  { 30, "crosshair" } /* cross */, { 32, "crosshair" } /* cross_reverse */, { 34, "crosshair" } /* crosshair */,
  { 42, "ns-resize" } /* double_arrow */, { 52, "move" } /* fleur */, { 58, "pointer" } /* hand1 */,
  { 60, "pointer" } /* hand2 */, { 68, "" } /* left_ptr */, { 70, "w-resize" } /* left_side */,
  { 92, "help" } /* question_arrow */, { 96, "e-resize" } /* right_side */, { 108, "ew-resize" } /* sb_h_double_arrow */,
  { 116, "ns-resize" } /* sb_v_double_arrow */, { 130, "crosshair" } /* tcross */, { 132, "" } /* top_left_arrow */,
  { 134, "nw-resize" } /* top_left_corner */, { 136, "ne-resize" } /* top_right_corner */, { 138, "n-resize" } /* top_side */,
  { 150, "wait" } /* watch */, { 152, "text" } /* xterm */,
};
static const struct { const char *name; const char *shape; } name_shapes[] = {
  { "left_ptr", "" }, { "default", "" }, { "arrow", "" }, { "top_left_arrow", "" }, { "X_cursor", "" },
  { "xterm", "text" }, { "text", "text" }, { "ibeam", "text" }, { "vertical-text", "vertical-text" },
  { "hand1", "pointer" }, { "hand2", "pointer" }, { "hand", "pointer" }, { "pointer", "pointer" }, { "pointing_hand", "pointer" },
  { "watch", "wait" }, { "wait", "wait" }, { "left_ptr_watch", "progress" }, { "progress", "progress" },
  { "question_arrow", "help" }, { "help", "help" }, { "crosshair", "crosshair" }, { "cross", "crosshair" }, { "tcross", "crosshair" },
  { "fleur", "move" }, { "move", "move" }, { "all-scroll", "all-scroll" }, { "grab", "grab" }, { "grabbing", "grabbing" },
  { "crossed_circle", "not-allowed" }, { "not-allowed", "not-allowed" }, { "no-drop", "no-drop" }, { "copy", "copy" }, { "alias", "alias" },
  { "cell", "cell" }, { "context-menu", "context-menu" }, { "zoom-in", "zoom-in" }, { "zoom-out", "zoom-out" },
  { "sb_h_double_arrow", "ew-resize" }, { "h_double_arrow", "ew-resize" }, { "ew-resize", "ew-resize" }, { "col-resize", "col-resize" },
  { "sb_v_double_arrow", "ns-resize" }, { "v_double_arrow", "ns-resize" }, { "ns-resize", "ns-resize" }, { "row-resize", "row-resize" },
  { "fd_double_arrow", "nesw-resize" }, { "nesw-resize", "nesw-resize" }, { "bd_double_arrow", "nwse-resize" }, { "nwse-resize", "nwse-resize" },
  { "top_side", "n-resize" }, { "n-resize", "n-resize" }, { "bottom_side", "s-resize" }, { "s-resize", "s-resize" },
  { "left_side", "w-resize" }, { "w-resize", "w-resize" }, { "right_side", "e-resize" }, { "e-resize", "e-resize" },
  { "top_left_corner", "nw-resize" }, { "nw-resize", "nw-resize" }, { "top_right_corner", "ne-resize" }, { "ne-resize", "ne-resize" },
  { "bottom_left_corner", "sw-resize" }, { "sw-resize", "sw-resize" }, { "bottom_right_corner", "se-resize" }, { "se-resize", "se-resize" },
};
/* On each cursor: the CSS cursor its glyph stands for, or NULL. */
static DevPrivateKeyRec cursor_shape_key;
static int (*create_glyph_cursor)(ClientPtr client);

/* Whether a font is the cursor font (its FONT property is "cursor": so is the built-in one). */
static Bool is_cursor_font(FontPtr font) {
  for (int i = 0; font && i < font->info.nprops; i++) {
    const char *name = NameForAtom(font->info.props[i].name);
    if (name && strcmp(name, "FONT") == 0) {
      const char *value = font->info.isStringProp[i] ? NameForAtom((Atom) font->info.props[i].value) : NULL;
      return value && strcmp(value, "cursor") == 0;
    }
  }
  return FALSE;
}

/* CreateGlyphCursor, then the shape of the glyph noted on the cursor made. */
static int note_glyph_cursor(ClientPtr client) {
  REQUEST(xCreateGlyphCursorReq);
  int rc = create_glyph_cursor(client);
  CursorPtr cursor;
  FontPtr font;
  if (rc != Success)
    return rc;
  if (dixLookupResourceByType((void **) &cursor, stuff->cid, RT_CURSOR, serverClient, DixReadAccess) != Success ||
      dixLookupResourceByType((void **) &font, stuff->source, RT_FONT, serverClient, DixReadAccess) != Success ||
      !is_cursor_font(font))
    return rc;
  for (size_t i = 0; i < sizeof glyph_shapes / sizeof glyph_shapes[0]; i++)
    if (glyph_shapes[i].glyph == stuff->sourceChar) {
      dixSetPrivate(&cursor->devPrivates, &cursor_shape_key, (void *) glyph_shapes[i].shape);
      if (cursor == shown_cursor)
        shown_cursor = NULL;
      break;
    }
  return rc;
}

/* The CSS cursor a cursor stands for, or NULL for its picture. */
static const char *shape_of(CursorPtr cursor) {
  const char *shape;
  if (cursor == rootCursor)
    return "";
  if ((shape = dixLookupPrivate(&cursor->devPrivates, &cursor_shape_key)))
    return shape;
  if (cursor->name != None) {
    const char *name = NameForAtom(cursor->name);
    for (size_t i = 0; name && i < sizeof name_shapes / sizeof name_shapes[0]; i++)
      if (strcmp(name_shapes[i].name, name) == 0)
        return name_shapes[i].shape;
  }
  return NULL;
}

static Bool realize_cursor(DeviceIntPtr dev, ScreenPtr screen, CursorPtr cursor) {
  if (cursor == shown_cursor)
    shown_cursor = NULL;
  return TRUE;
}

static Bool unrealize_cursor(DeviceIntPtr dev, ScreenPtr screen, CursorPtr cursor) {
  if (cursor == shown_cursor)
    shown_cursor = NULL;
  return TRUE;
}

static void set_cursor(DeviceIntPtr dev, ScreenPtr screen, CursorPtr cursor, int x, int y) {
  static uint8_t rgba[128 * 128 * 4];
  CursorBitsPtr bits;
  const char *shape;
  int w, h, i, j;

  if (cursor == shown_cursor)
    return;
  shown_cursor = cursor;
  if (!cursor) {
    /* (No cursor, as while xterm hides it when a key is typed.) */
    host_cursor_shape("none");
    return;
  }
  if ((shape = shape_of(cursor))) {
    host_cursor_shape(shape);
    return;
  }
  bits = cursor->bits;
  w = bits->width > 128 ? 128 : bits->width;
  h = bits->height > 128 ? 128 : bits->height;
  if (w <= 0 || h <= 0) {
    host_cursor_shape("");
    return;
  }
  for (j = 0; j < h; j++) {
    for (i = 0; i < w; i++) {
      uint8_t *p = &rgba[(j * w + i) * 4];
      if (bits->argb) {
        /* (dix keeps ARGB cursors premultiplied; the page wants them straight.) */
        CARD32 v = bits->argb[j * bits->width + i];
        unsigned a = v >> 24, r = (v >> 16) & 0xff, g = (v >> 8) & 0xff, b = v & 0xff;
        if (a && a < 255) {
          r = r * 255 / a;
          g = g * 255 / a;
          b = b * 255 / a;
        }
        p[0] = r > 255 ? 255 : r;
        p[1] = g > 255 ? 255 : g;
        p[2] = b > 255 ? 255 : b;
        p[3] = a;
      }
      else {
        /* A core cursor: two bitmaps (rows padded to BitmapBytePad, least significant bit first). */
        int stride = BitmapBytePad(bits->width);
        int at = j * stride + i / 8, bit = 1 << (i % 8);
        if (bits->mask[at] & bit) {
          Bool fore = (bits->source[at] & bit) != 0;
          p[0] = (fore ? cursor->foreRed : cursor->backRed) >> 8;
          p[1] = (fore ? cursor->foreGreen : cursor->backGreen) >> 8;
          p[2] = (fore ? cursor->foreBlue : cursor->backBlue) >> 8;
          p[3] = 255;
        }
        else
          p[0] = p[1] = p[2] = p[3] = 0;
      }
    }
  }
  host_cursor(rgba, w, h, bits->xhot < w ? bits->xhot : w - 1, bits->yhot < h ? bits->yhot : h - 1);
}

static void move_cursor(DeviceIntPtr dev, ScreenPtr screen, int x, int y) {
}

static Bool device_cursor_initialize(DeviceIntPtr dev, ScreenPtr screen) {
  return TRUE;
}

static void device_cursor_cleanup(DeviceIntPtr dev, ScreenPtr screen) {
}

static miPointerSpriteFuncRec sprite_funcs = {
  realize_cursor, unrealize_cursor, set_cursor, move_cursor, device_cursor_initialize, device_cursor_cleanup,
};

static Bool cursor_off_screen(ScreenPtr *ppScreen, int *x, int *y) {
  return FALSE;
}

static void cross_screen(ScreenPtr pScreen, Bool entering) {
}

static void warp_cursor(DeviceIntPtr dev, ScreenPtr pScreen, int x, int y) {
  /* (The desktop's pointer cannot be moved by a program: the server's idea of it is.) */
  input_lock();
  miPointerWarpCursor(dev, pScreen, x, y);
  input_unlock();
}

static miPointerScreenFuncRec pointer_screen_funcs = {
  cursor_off_screen, cross_screen, warp_cursor,
};

static Bool init_cursor(ScreenPtr pScreen) {
  shown_cursor = NULL;
  if (!dixRegisterPrivateKey(&cursor_shape_key, PRIVATE_CURSOR, 0))
    return FALSE;
  if (!create_glyph_cursor) {
    create_glyph_cursor = ProcVector[X_CreateGlyphCursor];
    ProcVector[X_CreateGlyphCursor] = note_glyph_cursor;
  }
  return miPointerInitialize(pScreen, &sprite_funcs, &pointer_screen_funcs, FALSE);
}

static KdCardFuncs card_funcs = {
  card_init, screen_initialize, screen_init, finish_screen_init, create_resources, screen_fini, card_fini,
  init_cursor,
  NULL, NULL, NULL, NULL,
  get_colors, put_colors,
  close_screen,
};

/* ---- Input: kdrive's keyboard and pointer drivers, fed by host.c ----------------------------- */

static Status pointer_init(KdPointerInfo *pi) {
  pi->nAxes = 2;
  /* 1 to 3, the wheel as 4 to 7, back and forward as 8 and 9. */
  pi->nButtons = 9;
  free(pi->name);
  pi->name = strdup("OSSys pointer");
  pointer = pi;
  return Success;
}

static Status pointer_enable(KdPointerInfo *pi) {
  pointer_on = TRUE;
  return Success;
}

static void pointer_disable(KdPointerInfo *pi) {
  pointer_on = FALSE;
}

static void pointer_fini(KdPointerInfo *pi) {
  pointer = NULL;
}

static KdPointerDriver pointer_driver = {
  "ossys", pointer_init, pointer_enable, pointer_disable, pointer_fini, NULL,
};

static Status keyboard_init(KdKeyboardInfo *ki) {
  /* Scan codes are evdev's, 0 to 247: the X key code is 8 more, as the evdev keymap has it. */
  ki->minScanCode = 0;
  ki->maxScanCode = 247;
  free(ki->name);
  ki->name = strdup("OSSys keyboard");
  keyboard = ki;
  locks = 0;
  return Success;
}

static Bool keyboard_enable(KdKeyboardInfo *ki) {
  keyboard_on = TRUE;
  return Success;
}

static void keyboard_leds(KdKeyboardInfo *ki, int leds) {
}

static void keyboard_bell(KdKeyboardInfo *ki, int volume, int frequency, int duration) {
}

static void keyboard_disable(KdKeyboardInfo *ki) {
  keyboard_on = FALSE;
}

static void keyboard_fini(KdKeyboardInfo *ki) {
  keyboard = NULL;
}

static KdKeyboardDriver keyboard_driver = {
  "ossys", keyboard_init, keyboard_enable, keyboard_leds, keyboard_bell, keyboard_disable, keyboard_fini, NULL,
};

#define EVDEV_CAPS_LOCK 58
#define EVDEV_NUM_LOCK 69

/* The browser's Caps Lock and Num Lock, followed: a press and release of the lock key when they differ. */
static void follow_locks(int wanted, int code) {
  if (code != EVDEV_CAPS_LOCK && (wanted & HOST_CAPS_LOCK) != (locks & HOST_CAPS_LOCK)) {
    KdEnqueueKeyboardEvent(keyboard, EVDEV_CAPS_LOCK, FALSE);
    KdEnqueueKeyboardEvent(keyboard, EVDEV_CAPS_LOCK, TRUE);
    locks ^= HOST_CAPS_LOCK;
  }
  if (code != EVDEV_NUM_LOCK && (wanted & HOST_NUM_LOCK) != (locks & HOST_NUM_LOCK)) {
    KdEnqueueKeyboardEvent(keyboard, EVDEV_NUM_LOCK, FALSE);
    KdEnqueueKeyboardEvent(keyboard, EVDEV_NUM_LOCK, TRUE);
    locks ^= HOST_NUM_LOCK;
  }
}

/* Where a position in a desktop window is on X's screen: rooted, the same; rootless, the window's place added. */
static void on_screen(const host_event *e, int *x, int *y) {
  Top *t = rootless ? top_of_window(e->window) : NULL;
  *x = e->x;
  *y = e->y;
  if (t && t->win) {
    *x += t->win->drawable.x;
    *y += t->win->drawable.y;
  }
}

static void pointer_at(int x, int y) {
  ValuatorMask mask;
  valuator_mask_zero(&mask);
  valuator_mask_set(&mask, 0, x);
  valuator_mask_set(&mask, 1, y);
  QueuePointerEvents(pointer->dixdev, MotionNotify, 0, POINTER_ABSOLUTE | POINTER_SCREEN, &mask);
}

static void handle(const host_event *e) {
  ValuatorMask mask;
  int x, y;

  switch (e->kind) {
  case HOST_KEY:
    if (!keyboard || !keyboard_on)
      break;
    if (e->down) {
      follow_locks(e->locks, e->code);
      if (e->code == EVDEV_CAPS_LOCK)
        locks ^= HOST_CAPS_LOCK;
      else if (e->code == EVDEV_NUM_LOCK)
        locks ^= HOST_NUM_LOCK;
    }
    KdEnqueueKeyboardEvent(keyboard, (unsigned char) e->code, !e->down);
    break;
  case HOST_MOTION:
    if (!pointer || !pointer_on || !pointer->dixdev)
      break;
    on_screen(e, &x, &y);
    pointer_at(x, y);
    break;
  case HOST_BUTTON:
    if (!pointer || !pointer_on || !pointer->dixdev)
      break;
    if (rootless && e->down) {
      /* (Pressed in a window: it is in front in X too, before X decides where the press goes.) */
      Top *t = top_of_window(e->window);
      if (t) raise_in_x(t);
    }
    valuator_mask_zero(&mask);
    QueuePointerEvents(pointer->dixdev, e->down ? ButtonPress : ButtonRelease, e->code, POINTER_RELATIVE, &mask);
    break;
  case HOST_RESIZED:
    if (rootless)
      rootless_event(e);
    else
      window_resized(e->x, e->y);
    break;
  case HOST_CLOSED:
    if (rootless) {
      rootless_event(e);
      break;
    }
    /* Rooted, the window is the screen: the server ends (its clients' connections with it). */
    /* fallthrough */
  case HOST_QUIT:
    dispatchException |= DE_TERMINATE;
    isItTimeToYield = TRUE;
    break;
  case HOST_CLIPBOARD:
    clipboard_from_desktop();
    break;
  case HOST_DESKTOP:
    /* (Rootless with no size chosen: the root is the desktop, now this size.) */
    if (follow_desktop) {
      host_default_size(&x, &y, TRUE);
      window_resized(x, y);
    }
    break;
  default:
    if (rootless)
      rootless_event(e);
    break;
  }
}

static void wakeup(void *data, int result) {
  host_event e;
  host_pump(0);
  while (host_next(&e))
    handle(&e);
}

static void no_block(void *data, void *timeout) {
}

/* ---- What dix asks of a DDX ---------------------------------------------------------------- */

int main(int argc, char *argv[], char *envp[]) {
  return dix_main(argc, argv, envp);
}

void InitCard(char *name) {
  KdCardInfoAdd(&card_funcs, 0);
}

void InitOutput(ScreenInfo *pScreenInfo, int argc, char **argv) {
  KdInitOutput(pScreenInfo, argc, argv);
}

/* ---- Clients of confined programs ----------------------------------------------------------------------
   A confined personality's program (a Linux program run by Blink) reaches this server only through the Net module,
   which gives its connection the peer name "\0ossys-confined:<personality>" (an abstract name no listener has, so it
   cannot be mistaken for anyone's). Such a client may neither make input for other clients nor take theirs:

   - Refused (BadAccess): XTEST but its version; events of input sent to another client's window (or to the pointer's
     or the focus's window); XInput's sent extension events; a passive grab (GrabKey, GrabButton, XInput 2's passive
     grab) on a window not its own, the root among them; XInput 1's grabs, focus and key state; a window made in, or
     moved into, a window not its own but the root (an input-only window laid over another program's would take its
     keys), or another's window moved; changing the keyboard's or the pointer's mapping (core and XKB's setting
     requests, which are everyone's); reading another client's drawable (GetImage, CopyArea and CopyPlane from it, a
     Render picture of it, Composite's requests on it).
   - Refused as a grab that failed (AlreadyGrabbed, which toolkits expect and get over): an active grab of the keyboard
     (GrabKeyboard, XInput 2's grab of a keyboard) unless on its own window while the keyboard's focus is in one of its
     windows; of the pointer, unless on its own window while the focus is, or the pointer is over one of its windows.
     A menu's or a drag's grab is so; and since the desktop gives the focus to a program's window only when the user
     turns to it, it then has what the user types for it and nothing more. Its grabs end when the desktop gives the
     keyboard to another client's window (end_confined_grabs), so one taken while it had the focus is not kept.
   - Done as if done (nothing changes): SetInputFocus (and XInput 2's) to a window not its own, or while neither the
     focus is in its windows nor the desktop gave it the keyboard (WM_TAKE_FOCUS); GrabServer; XInput 1's selection on
     a window not its own. Selecting key, button and pointer events, and XInput 2's (raw events among them, which
     are only ever the root's), on a window not its own leaves those out of what is selected.
   - QueryKeymap while the focus is not in its windows: all keys up.

   The selections CLIPBOARD and PRIMARY are the desktop's clipboard through this server, which reads and sets it with
   its own rights: so a confined client uses them only if its personality's manifest declares the clipboard
   (`"clipboard": true` in its reach, as RISC OS's and Linux's do), read once a personality from
   /usr/lib/personalities/<name>.json. Without it, taking either is done as if done (nothing changes) and asking for
   either is answered as an owner that would not convert, so neither reaches the desktop's clipboard nor reads it.

   Other clients' windows and what else is theirs (ADR 0116, the note of 30 Dec 2026) it reaches by XACE's hooks, which
   the server asks at every look-up of a resource, property, selection, client or device, so that a request nobody
   thought of is refused too. The hooks are set when the first confined client connects: until then the server asks
   none. "Its own" is what its process's connections made (Motif and others open a second one).

   - Refused (BadAccess): all of another client's resources (pixmaps, pictures, cursors, GCs...) and, of its windows,
     all but their place, attributes and tree: drawing on them, mapping, unmapping, moving, stacking, destroying,
     shaping, background and cursor, hearing what is drawn in them (DAMAGE), Present's events; KillClient; writing or
     deleting their properties; being the window manager; the font path and the list of hosts; device properties and
     mappings; cursors changed by name; pointer barriers; the screen's modes, properties and monitors.
   - Not seen: another client's properties but those a drag or a toolkit asks for (public_names), answered as not
     there; the cut buffers, without the clipboard; which modifiers and buttons are down, unless the focus or the
     pointer is in its windows (QueryPointer, XIQueryPointer, XkbGetState, XKB's state and indicator events);
     events on other clients' windows but the structure's.
   - Done as if done: a property of the root's written (but for the cut buffers, with the clipboard), so neither the X
     resources nor XSETTINGS are its to set; drawing on the root; a selection that names a manager (_XSETTINGS_S0,
     WM_S0...) or that another client holds, taken; the pointer warped while neither the focus nor the pointer is in
     its windows; an event sent to another client's window but as below.
   - Allowed, since pasting and dragging between programs need them: whoever asks a confined client for a selection
     lends it the property named, on the window named, for LENT_MS from its last use (so INCR works, and MULTIPLE); the
     SelectionNotify that follows; XDND's messages from a source while a button is held down that was pressed in its
     windows, and DRAG_MS after, and a target's answers; the selection of a drag that has come over its windows; and to
     the root, messages about its own windows (EWMH's).

   What it may still do: see where other windows are, of what size, and where the pointer is; lay a window of its own,
   shown on the desktop as any, over another's; take the clipboard's selections, where declared; turn key repeat and
   the pointer's acceleration. Unconfined clients pay one test on the requests wrapped, and, once a confined client has
   connected, a call at each look-up. */
#define CONFINED_PEER "ossys-confined:"
static DevPrivateKeyRec confined_key;
static int (*xtest_proc)(ClientPtr), (*xtest_swapped)(ClientPtr), (*xi_proc)(ClientPtr), (*xi_swapped)(ClientPtr);
static int (*send_event_proc)(ClientPtr), (*send_event_swapped)(ClientPtr);
/* The core requests wrapped (guard_core) and what they were; the extensions' likewise, by their major opcodes. */
static int (*core_proc[128])(ClientPtr);
static int (*ext_proc[256])(ClientPtr), (*ext_swapped[256])(ClientPtr);
static int xkb_base = -1, render_base = -1, composite_base = -1, randr_base = -1, xfixes_base = -1, present_base = -1;
/* The client whose window the desktop last gave the keyboard (an index of clients[]), or -1. */
static int keyboard_with = -1;
/* Device events, which a confined client selects only on its own windows. */
#define DEVICE_EVENTS (KeyPressMask | KeyReleaseMask | ButtonPressMask | ButtonReleaseMask | \
  PointerMotionMask | PointerMotionHintMask | Button1MotionMask | Button2MotionMask | Button3MotionMask | \
  Button4MotionMask | Button5MotionMask | ButtonMotionMask | KeymapStateMask)
/* (Not a result: the request goes on to the server.) */
#define GO_ON (-1)

/* Of each client: whether it is confined, whether its personality declares the clipboard, its process, which client's
   drag came over its windows (an index of clients[], 0 none), and until when a drag of its own may send messages. */
typedef struct { Bool confined, clipboard; int pid, dragged_by; CARD32 drag_until; } Standing;
#define DRAG_MS 5000
static Standing *standing(ClientPtr c) { return dixLookupPrivate(&c->devPrivates, &confined_key); }
static Bool confined_client(ClientPtr c) { return any_confined && standing(c)->confined; }
/* (For MIT-SHM, shm.c.) */
Bool xossys_confined_client(ClientPtr c);
Bool xossys_confined_client(ClientPtr c) { return confined_client(c); }
static Bool clipboard_refused(ClientPtr c) { return confined_client(c) && !standing(c)->clipboard; }

/* Whether the confined personality `name` declares the clipboard: its manifest, read once for the server's life (the
   image's, which nothing changes while it runs). */
static Bool declares_clipboard(const char *name, size_t len) {
  static struct { char name[64]; Bool yes; } known[8];
  static int nknown;
  char path[128], buf[65536];
  const char *at;
  size_t i, n;
  Bool yes = FALSE;
  int fd;
  if (len == 0 || len >= sizeof known[0].name) return FALSE;
  for (i = 0; i < len; i++)
    if (!((name[i] >= 'a' && name[i] <= 'z') || (name[i] >= '0' && name[i] <= '9') || name[i] == '-' || name[i] == '_')) return FALSE;
  for (i = 0; i < (size_t) nknown; i++)
    if (strlen(known[i].name) == len && !memcmp(known[i].name, name, len)) return known[i].yes;
  snprintf(path, sizeof path, "/usr/lib/personalities/%.*s.json", (int) len, name);
  if ((fd = open(path, O_RDONLY)) >= 0) {
    ssize_t r;
    n = 0;
    while (n < sizeof buf - 1 && (r = read(fd, buf + n, sizeof buf - 1 - n)) > 0) n += (size_t) r;
    close(fd);
    buf[n] = 0;
    /* ("clipboard": true, as the manifest's reach has it; the key in quotes, so a note's words are not taken for it.) */
    for (at = buf; !yes && (at = strstr(at, "\"clipboard\"")); at++) {
      const char *v = at + 11;
      while (*v == ' ' || *v == '\t' || *v == '\n' || *v == '\r') v++;
      if (*v++ != ':') continue;
      while (*v == ' ' || *v == '\t' || *v == '\n' || *v == '\r') v++;
      yes = !strncmp(v, "true", 4);
    }
  }
  if (nknown < (int) (sizeof known / sizeof *known)) {
    memcpy(known[nknown].name, name, len);
    known[nknown].name[len] = 0;
    known[nknown++].yes = yes;
  }
  return yes;
}
/* Whether two clients are one program's: the same, or confined connections of one process. */
static Bool one_program(ClientPtr a, ClientPtr b) {
  if (a == b) return TRUE;
  return a && b && standing(a)->confined && standing(b)->confined && standing(a)->pid > 0 && standing(a)->pid == standing(b)->pid;
}
static Bool mine(ClientPtr c, XID id) { return id && (CLIENT_ID(id) == c->index || (CLIENT_ID(id) && one_program(c, clients[CLIENT_ID(id)]))); }
static Bool owns_window(ClientPtr c, WindowPtr w) { return w && w != PointerRootWin && mine(c, w->drawable.id); }
/* Whether the keyboard's focus is in one of the client's windows (with the focus following the pointer, the pointer's). */
static Bool has_focus(ClientPtr c) {
  WindowPtr w = inputInfo.keyboard && inputInfo.keyboard->focus ? inputInfo.keyboard->focus->win : NULL;
  if (w == PointerRootWin) w = GetSpriteWindow(inputInfo.pointer);
  return owns_window(c, w);
}
static Bool has_pointer(ClientPtr c) { return inputInfo.pointer && owns_window(c, GetSpriteWindow(inputInfo.pointer)); }
static Bool is_root(XID id) { return id == screenInfo.screens[0]->root->drawable.id; }
/* Whether `id` is the root or one of the client's own: where its windows may be. */
static Bool own_or_root(ClientPtr c, XID id) { return mine(c, id) || is_root(id); }

/* A mapped window of a confined client's that the desktop does not show, above another program's window. */
static Bool lies_over(WindowPtr w, WindowPtr under) {
  ClientPtr c = wClient(w);
  return w->mapped && w->drawable.class == InputOnly && confined_client(c) && !one_program(c, wClient(under));
}

/* The properties lent: whoever asks a confined client for a selection lets it write the answer. */
#define LENT_MS 30000
static struct { int client; XID window; Atom property; CARD32 until; } lent[32];
static void lend(ClientPtr owner, XID window, Atom property) {
  static unsigned next;
  CARD32 now = GetTimeInMillis();
  size_t i;
  for (i = 0; i < sizeof lent / sizeof *lent; i++)
    if (lent[i].client == owner->index && lent[i].window == window && lent[i].property == property) break;
  if (i == sizeof lent / sizeof *lent) i = next++ % (sizeof lent / sizeof *lent);
  lent[i].client = owner->index, lent[i].window = window, lent[i].property = property, lent[i].until = now + LENT_MS;
}
/* Whether the property (None: any) is lent to the client; a use makes the loan last. */
static Bool is_lent(ClientPtr c, XID window, Atom property) {
  CARD32 now = GetTimeInMillis();
  for (size_t i = 0; i < sizeof lent / sizeof *lent; i++)
    if (lent[i].client == c->index && lent[i].window == window && (property == None || lent[i].property == property) && (INT32) (lent[i].until - now) > 0) {
      lent[i].until = now + LENT_MS;
      return TRUE;
    }
  return FALSE;
}

static Selection *selection_of(Atom name) {
  Selection *s;
  return dixLookupSelection(&s, name, serverClient, DixGetAttrAccess) == Success && s->client && !s->client->clientGone && s->window ? s : NULL;
}
/* ConvertSelection, by any client: if a confined client holds the selection, it is lent the property (MULTIPLE's: each
   that the requestor's own list names). */
static void lend_answer(const xConvertSelectionReq *r) {
  Selection *s = selection_of(r->selection);
  WindowPtr w;
  PropertyPtr p;
  if (!s || !confined_client(s->client)) return;
  lend(s->client, r->requestor, r->property != None ? r->property : r->target);
  if (r->target != atom("MULTIPLE") || r->property == None || dixLookupWindow(&w, r->requestor, serverClient, DixGetAttrAccess) != Success) return;
  if ((p = property(w, r->property)) && p->format == 32)
    for (CARD32 i = 1; i < p->size && i < 32; i += 2) lend(s->client, r->requestor, ((CARD32 *) p->data)[i]);
}

/* A selection that says who manages something (ICCCM: a name ending in _S and the screen's number), or the clipboard's keeper. */
static Bool manager_selection(Atom a) {
  const char *n = NameForAtom(a), *e = n ? n + strlen(n) : NULL;
  if (!n) return FALSE;
  while (e > n && e[-1] >= '0' && e[-1] <= '9') e--;
  return !strcmp(n, "CLIPBOARD_MANAGER") || (*e && e - n >= 2 && e[-1] == 'S' && e[-2] == '_');
}
/* The root's properties that are a clipboard: X's cut buffers, and where Motif's programs keep what they copy. */
static Bool cut_buffer(Atom a) {
  const char *n;
  return (a >= XA_CUT_BUFFER0 && a <= XA_CUT_BUFFER7) || (a > XA_LAST_PREDEFINED && (n = NameForAtom(a)) && !strncmp(n, "_MOTIF_CLIP_", 12));
}

/* A request that says which modifiers and buttons are down: for a client with neither the focus nor the pointer in its
   windows, as if none were. (Requests are answered one at a time: what is put aside is back before the next.) */
static int with_keys_unseen(ClientPtr c, int (*proc)(ClientPtr)) {
  static struct { XkbStateRec keys; ButtonClassRec buttons; } was[MAXDEVICES];
  DeviceIntPtr d;
  int r;
  if (has_focus(c) || has_pointer(c)) return proc(c);
  for (d = inputInfo.devices; d; d = d->next) {
    if (d->key && d->key->xkbInfo) {
      was[d->id].keys = d->key->xkbInfo->state;
      memset(&d->key->xkbInfo->state, 0, sizeof(XkbStateRec));
    }
    if (d->button) {
      was[d->id].buttons = *d->button;
      d->button->state = 0;
      memset(d->button->down, 0, sizeof d->button->down);
    }
  }
  r = proc(c);
  for (d = inputInfo.devices; d; d = d->next) {
    if (d->key && d->key->xkbInfo) d->key->xkbInfo->state = was[d->id].keys;
    if (d->button) *d->button = was[d->id].buttons;
  }
  return r;
}

/* A grab answered as one that failed: `type` X_Reply's status AlreadyGrabbed (the core's and XInput 2's replies alike). */
static int not_grabbed(ClientPtr c, CARD8 minor) {
  xGrabKeyboardReply rep = { .type = X_Reply, .status = AlreadyGrabbed, .sequenceNumber = c->sequence, .length = 0 };
  if (minor) {
    xXIGrabDeviceReply xi = { .repType = X_Reply, .RepType = minor, .sequenceNumber = c->sequence, .length = 0, .status = AlreadyGrabbed };
    WriteReplyToClient(c, sizeof xi, &xi);
  } else WriteReplyToClient(c, sizeof rep, &rep);
  return Success;
}

#define LONG_ENOUGH(type) (c->req_len >= bytes_to_int32(sizeof(type)))

/* What a confined client's core request comes to: GO_ON, or the answer. */
static int confine_core(ClientPtr c, int type) {
  void *req = c->requestBuffer;
  switch (type) {
  case X_CreateWindow:
    if (LONG_ENOUGH(xCreateWindowReq) && !own_or_root(c, ((xCreateWindowReq *)req)->parent)) return BadAccess;
    break;
  case X_ReparentWindow:
    if (LONG_ENOUGH(xReparentWindowReq) && (!mine(c, ((xReparentWindowReq *)req)->window) || !own_or_root(c, ((xReparentWindowReq *)req)->parent))) return BadAccess;
    break;
  case X_ChangeWindowAttributes: {
    xChangeWindowAttributesReq *r = req;
    if (!LONG_ENOUGH(xChangeWindowAttributesReq) || mine(c, r->window) || !(r->valueMask & CWEventMask)) break;
    /* (The event mask is the value after one for each attribute below it.) */
    unsigned at = Ones(r->valueMask & (CWEventMask - 1));
    if (c->req_len > bytes_to_int32(sizeof *r) + at) ((CARD32 *)(r + 1))[at] &= ~(CARD32)DEVICE_EVENTS;
    break;
  }
  case X_GrabPointer:
    if (LONG_ENOUGH(xGrabPointerReq) && !(mine(c, ((xGrabPointerReq *)req)->grabWindow) && (has_focus(c) || has_pointer(c)))) return not_grabbed(c, 0);
    break;
  case X_GrabKeyboard:
    if (LONG_ENOUGH(xGrabKeyboardReq) && !(mine(c, ((xGrabKeyboardReq *)req)->grabWindow) && has_focus(c))) return not_grabbed(c, 0);
    break;
  case X_GrabButton:
    if (LONG_ENOUGH(xGrabButtonReq) && !mine(c, ((xGrabButtonReq *)req)->grabWindow)) return BadAccess;
    break;
  case X_GrabKey:
    if (LONG_ENOUGH(xGrabKeyReq) && !mine(c, ((xGrabKeyReq *)req)->grabWindow)) return BadAccess;
    break;
  case X_SetInputFocus:
    if (LONG_ENOUGH(xSetInputFocusReq) && !(mine(c, ((xSetInputFocusReq *)req)->focus) && (has_focus(c) || keyboard_with == c->index))) return Success;
    break;
  case X_GrabServer:
    return Success;
  case X_SetSelectionOwner:
    if (LONG_ENOUGH(xSetSelectionOwnerReq)) {
      Atom a = ((xSetSelectionOwnerReq *)req)->selection;
      Selection *s;
      if (bridged(a)) {
        if (clipboard_refused(c)) return Success;
        break;
      }
      if (!ValidAtom(a)) break;
      if (manager_selection(a)) return Success;
      if ((s = selection_of(a)) && !one_program(c, s->client) && !((a == atom("XdndSelection") || a == XA_SECONDARY) && (has_focus(c) || has_pointer(c)))) return Success;
    }
    break;
  case X_QueryKeymap:
    if (!has_focus(c)) {
      xQueryKeymapReply rep = { .type = X_Reply, .sequenceNumber = c->sequence, .length = 2 };
      WriteReplyToClient(c, sizeof rep, &rep);
      return Success;
    }
    break;
  case X_GetImage:
    if (LONG_ENOUGH(xGetImageReq) && !mine(c, ((xGetImageReq *)req)->drawable)) return BadAccess;
    break;
  case X_CopyArea:
  case X_CopyPlane:
    /* (The source is the first drawable of both.) */
    if (LONG_ENOUGH(xCopyAreaReq) && !mine(c, ((xCopyAreaReq *)req)->srcDrawable)) return BadAccess;
    if (LONG_ENOUGH(xCopyAreaReq) && is_root(((xCopyAreaReq *)req)->dstDrawable)) return Success;
    break;
  case X_ClearArea:
  case X_PolyPoint: case X_PolyLine: case X_PolySegment: case X_PolyRectangle: case X_PolyArc: case X_FillPoly:
  case X_PolyFillRectangle: case X_PolyFillArc: case X_PutImage:
  case X_PolyText8: case X_PolyText16: case X_ImageText8: case X_ImageText16:
    /* (The drawable is the first of each. Another client's is refused by x_resource.) */
    if (LONG_ENOUGH(xResourceReq) && is_root(((xResourceReq *)req)->id)) return Success;
    break;
  case X_MapSubwindows: case X_UnmapSubwindows: case X_DestroySubwindows: case X_CirculateWindow:
    /* (The server looks up the parent alone, not whose windows are in it.) */
    if (LONG_ENOUGH(xResourceReq) && !mine(c, ((xResourceReq *)req)->id)) return BadAccess;
    break;
  case X_KillClient:
    if (LONG_ENOUGH(xResourceReq) && ((xResourceReq *)req)->id == AllTemporary) return Success;
    break;
  case X_ChangeProperty:
  case X_DeleteProperty: {
    /* (The window and the property's name are the first two of both.) */
    xDeletePropertyReq *r = req;
    if (!LONG_ENOUGH(xDeletePropertyReq) || mine(c, r->window) || is_lent(c, r->window, r->property)) break;
    if (!is_root(r->window)) return BadAccess;
    if (!cut_buffer(r->property) || clipboard_refused(c)) return Success;
    break;
  }
  case X_RotateProperties:
    if (LONG_ENOUGH(xRotatePropertiesReq) && !mine(c, ((xRotatePropertiesReq *)req)->window)) return is_root(((xRotatePropertiesReq *)req)->window) ? Success : BadAccess;
    break;
  case X_GetProperty: {
    xGetPropertyReq *r = req;
    if (LONG_ENOUGH(xGetPropertyReq) && !mine(c, r->window) && !is_lent(c, r->window, r->property)) r->delete = xFalse;
    break;
  }
  case X_ConvertSelection: {
    /* (The bridged ones are answered before this, answer_convert_selection, or are the client's by its manifest.) */
    xConvertSelectionReq *r = req;
    Selection *s;
    if (!LONG_ENOUGH(xConvertSelectionReq) || bridged(r->selection) || !(s = selection_of(r->selection)) || s->client == serverClient || one_program(c, s->client)) break;
    if (r->selection == atom("XdndSelection") && standing(c)->dragged_by == s->client->index) break;
    return mine(c, r->requestor) ? not_converted(c, r) : BadAccess;
  }
  case X_WarpPointer:
    if (!has_focus(c) && !has_pointer(c)) return Success;
    break;
  case X_ChangeKeyboardMapping:
  case X_SetModifierMapping:
  case X_SetPointerMapping:
    return BadAccess;
  }
  return GO_ON;
}
static int guard_core(ClientPtr c) {
  int type = ((xReq *)c->requestBuffer)->reqType, r;
  if (any_confined) {
    if (confined_client(c)) {
      if ((r = confine_core(c, type)) != GO_ON) return r;
      if (type == X_QueryPointer) return with_keys_unseen(c, core_proc[type]);
    }
    if (type == X_ConvertSelection && LONG_ENOUGH(xConvertSelectionReq)) lend_answer((void *)c->requestBuffer);
  }
  return core_proc[type](c);
}

/* (Only XTEST's version may be asked for.) */
static int xtest_guard(ClientPtr c, int (*proc)(ClientPtr)) {
  if (confined_client(c) && c->req_len >= 1 && ((xReq *)c->requestBuffer)->data != X_XTestGetVersion) return BadAccess;
  return proc(c);
}
static int guard_xtest(ClientPtr c) { return xtest_guard(c, xtest_proc); }
static int guard_xtest_swapped(ClientPtr c) { return xtest_guard(c, xtest_swapped); }

/* XInput 2's event masks for a window not the client's own: only what is no input (devices, hierarchy, crossing, focus). */
#define XI_NOT_INPUT ((1u << XI_DeviceChanged) | (1u << XI_Enter) | (1u << XI_Leave) | (1u << XI_FocusIn) | (1u << XI_FocusOut) | \
  (1u << XI_HierarchyChanged) | (1u << XI_PropertyEvent))
static void xi_not_input(ClientPtr c, xXISelectEventsReq *r) {
  uint8_t *at = (uint8_t *)(r + 1), *end = (uint8_t *)r + ((size_t)c->req_len << 2);
  for (int i = 0; i < r->num_masks && at + sizeof(xXIEventMask) <= end; i++) {
    xXIEventMask *m = (xXIEventMask *)at;
    uint8_t *bits = (uint8_t *)(m + 1);
    size_t n = (size_t)m->mask_len * 4;
    if (bits + n > end) break;
    for (size_t b = 0; b < n; b++) bits[b] &= b < 4 ? (uint8_t)(XI_NOT_INPUT >> (8 * b)) : 0;
    at = bits + n;
  }
}

static int xi_guard(ClientPtr c, int (*proc)(ClientPtr)) {
  if (!confined_client(c) || c->req_len < 1) return proc(c);
  void *req = c->requestBuffer;
  DeviceIntPtr dev;
  switch (((xReq *)req)->data) {
  default:
    /* (What gives input, grabs, sets the focus, or changes a device, its mappings or its properties.) */
    return BadAccess;
  case X_GetExtensionVersion: case X_ListInputDevices: case X_OpenDevice: case X_CloseDevice: case X_GetSelectedExtensionEvents:
  case X_ChangeDeviceDontPropagateList: case X_GetDeviceDontPropagateList: case X_GetDeviceMotionEvents: case X_UngrabDevice:
  case X_UngrabDeviceKey: case X_UngrabDeviceButton: case X_AllowDeviceEvents: case X_GetDeviceFocus: case X_GetFeedbackControl:
  case X_GetDeviceKeyMapping: case X_GetDeviceModifierMapping: case X_GetDeviceButtonMapping: case X_DeviceBell: case X_GetDeviceControl:
  case X_ListDeviceProperties: case X_GetDeviceProperty:
  case X_XIChangeCursor: case X_XISetClientPointer: case X_XIGetClientPointer: case X_XIQueryVersion: case X_XIQueryDevice:
  case X_XIGetFocus: case X_XIUngrabDevice: case X_XIAllowEvents: case X_XIListProperties:
  case X_XIGetProperty: case X_XIGetSelectedEvents:
    break;
  case X_XIQueryPointer:
    return with_keys_unseen(c, proc);
  case X_XIPassiveUngrabDevice:
    if (!c->swapped && LONG_ENOUGH(xXIPassiveUngrabDeviceReq) && !mine(c, ((xXIPassiveUngrabDeviceReq *)req)->grab_window)) return Success;
    break;
  case X_XIWarpPointer:
    if (!has_focus(c) && !has_pointer(c)) return Success;
    break;
  case X_SelectExtensionEvent:
    if (c->swapped) return BadAccess;
    if (LONG_ENOUGH(xSelectExtensionEventReq) && !mine(c, ((xSelectExtensionEventReq *)req)->window)) return Success;
    break;
  case X_XISelectEvents:
    if (c->swapped) return BadAccess;
    if (LONG_ENOUGH(xXISelectEventsReq) && !mine(c, ((xXISelectEventsReq *)req)->win)) xi_not_input(c, req);
    break;
  case X_XIGrabDevice: {
    xXIGrabDeviceReq *r = req;
    if (c->swapped) return BadAccess;
    if (!LONG_ENOUGH(xXIGrabDeviceReq) || dixLookupDevice(&dev, r->deviceid, c, DixGetAttrAccess) != Success) break;
    if (!(mine(c, r->grab_window) && (has_focus(c) || (has_pointer(c) && !IsKeyboardDevice(dev))))) return not_grabbed(c, X_XIGrabDevice);
    break;
  }
  case X_XIPassiveGrabDevice:
    if (c->swapped) return BadAccess;
    if (LONG_ENOUGH(xXIPassiveGrabDeviceReq) && !mine(c, ((xXIPassiveGrabDeviceReq *)req)->grab_window)) return BadAccess;
    break;
  case X_XISetFocus:
    if (c->swapped) return BadAccess;
    if (LONG_ENOUGH(xXISetFocusReq) && !(mine(c, ((xXISetFocusReq *)req)->focus) && (has_focus(c) || keyboard_with == c->index))) return Success;
    break;
  }
  return proc(c);
}
static int guard_xi(ClientPtr c) { return xi_guard(c, xi_proc); }
static int guard_xi_swapped(ClientPtr c) { return xi_guard(c, xi_swapped); }

/* XKB's requests that change the keyboard (everyone's), Render's picture of a drawable, Composite's requests on a
   window, and what of RandR, XFixes and Present changes or tells what is not the client's, for a confined client: what
   they come to (GO_ON, or the answer). */
static int confine_ext(ClientPtr c, int major) {
  void *req = c->requestBuffer;
  int minor = ((xReq *)req)->data;
  if (major == xkb_base)
    switch (minor) {
    case X_kbLatchLockState: case X_kbSetControls: case X_kbSetMap: case X_kbSetCompatMap: case X_kbSetIndicatorMap:
    case X_kbSetNamedIndicator: case X_kbSetNames: case X_kbSetGeometry: case X_kbGetKbdByName: case X_kbSetDeviceInfo:
    case X_kbSetDebuggingFlags:
      return BadAccess;
    }
  if (major == render_base && minor == X_RenderCreatePicture)
    return c->swapped ? BadAccess : LONG_ENOUGH(xRenderCreatePictureReq) && !mine(c, ((xRenderCreatePictureReq *)req)->drawable) ? BadAccess : GO_ON;
  if (major == composite_base && minor != X_CompositeQueryVersion) {
    /* (Each names a window: CreateRegionFromBorderClip's second, after its region.) */
    CARD32 *words = req;
    if (c->swapped || c->req_len < 3) return BadAccess;
    return mine(c, words[minor == X_CompositeCreateRegionFromBorderClip ? 2 : 1]) ? GO_ON : BadAccess;
  }
  if (major == randr_base)
    switch (minor) {
    case X_RRConfigureOutputProperty: case X_RRChangeOutputProperty: case X_RRDeleteOutputProperty: case X_RRCreateMode: case X_RRDestroyMode:
    case X_RRAddOutputMode: case X_RRDeleteOutputMode: case X_RRSetCrtcTransform: case X_RRSetPanning: case X_RRSetOutputPrimary:
    case X_RRSetProviderOffloadSink: case X_RRSetProviderOutputSource: case X_RRConfigureProviderProperty: case X_RRChangeProviderProperty:
    case X_RRDeleteProviderProperty: case X_RRSetMonitor: case X_RRDeleteMonitor: case X_RRCreateLease: case X_RRFreeLease:
      return BadAccess;
    }
  if (major == xfixes_base && (minor == X_XFixesChangeCursorByName || minor == X_XFixesCreatePointerBarrier)) return BadAccess;
  if (major == present_base && minor == X_PresentSelectInput)
    return !c->swapped && LONG_ENOUGH(xPresentSelectInputReq) && !mine(c, ((xPresentSelectInputReq *)req)->window) ? BadAccess : GO_ON;
  return GO_ON;
}
static int ext_guard(ClientPtr c, int major, int (*proc)(ClientPtr)) {
  int r;
  if (confined_client(c) && c->req_len >= 1) {
    if ((r = confine_ext(c, major)) != GO_ON) return r;
    if (major == xkb_base && ((xReq *)c->requestBuffer)->data == X_kbGetState) return with_keys_unseen(c, proc);
  }
  return proc(c);
}
static int guard_ext(ClientPtr c) {
  int major = ((xReq *)c->requestBuffer)->reqType;
  return ext_guard(c, major, ext_proc[major]);
}
static int guard_ext_swapped(ClientPtr c) {
  int major = ((xReq *)c->requestBuffer)->reqType;
  return ext_guard(c, major, ext_swapped[major]);
}

/* ---- XACE's hooks: what a confined client reaches of what is not its own ---- */

/* A resource looked up, for what the request does with it (dixaccess.h). */
static void x_resource(CallbackListPtr *list, void *data, void *call) {
  XaceResourceAccessRec *a = call;
  Mask may;
  int request;
  void *window;
  if (!confined_client(a->client) || mine(a->client, a->id)) return;
  request = a->client->majorOp;
  if (a->rtype == RT_WINDOW) {
    /* (Properties, events and messages are looked at by name and kind: confine_core, x_property, x_receive, x_send.) */
    may = DixGetAttrAccess | DixListPropAccess | DixGetPropAccess | DixSetPropAccess | DixListAccess | DixReceiveAccess | DixSendAccess;
    if (is_root(a->id)) may |= DixAddAccess | DixRemoveAccess;
    if (request == X_WarpPointer || request == X_UngrabButton) may |= DixReadAccess;
  }
  else if (dixLookupResourceByType(&window, a->id, RT_WINDOW, serverClient, DixGetAttrAccess) == Success)
    /* (An extension's list of who hears of a window, RandR's of the root's say: the window itself was looked at first.) */
    return;
  else if (CLIENT_ID(a->id) == 0)
    /* (The server's own: the default colormap, the root's cursor, visuals, RandR's outputs, SYNC's clocks.) */
    may = ~(Mask) (DixDestroyAccess | DixWriteAccess);
  else
    may = 0;
  if (a->access_mode & ~may) a->status = BadAccess;
}

/* The properties of other clients' windows that are read in the ordinary way: XDND's and Motif's of a window dragged
   over, those a toolkit asks of any window, and a settings manager's. */
static const char *const public_names[] = {
  "XdndAware", "XdndProxy", "XdndTypeList", "XdndActionList", "XdndActionDescription", "_MOTIF_DRAG_RECEIVER_INFO", "WM_STATE",
  "_NET_WM_WINDOW_TYPE", "_NET_FRAME_EXTENTS", "_XSETTINGS_SETTINGS",
};
static void x_property(CallbackListPtr *list, void *data, void *call) {
  XacePropertyAccessRec *a = call;
  XID id = a->pWin->drawable.id;
  Atom name = (*a->ppProp)->propertyName;
  const char *n;
  if (!confined_client(a->client) || mine(a->client, id) || is_lent(a->client, id, name)) return;
  if (CLIENT_ID(id) == 0) {
    if (!cut_buffer(name) || !clipboard_refused(a->client)) return;
  }
  else if ((n = NameForAtom(name)))
    for (size_t i = 0; i < sizeof public_names / sizeof *public_names; i++)
      if (!strcmp(n, public_names[i])) return;
  a->status = BadMatch;  /* (as a property that is not there) */
}

/* Whether the client is dragging: it holds the pointer, with a button down (a press in its window), or did a moment ago. */
static Bool dragging(ClientPtr c) {
  DeviceIntPtr p = inputInfo.pointer;
  GrabPtr g = p ? p->deviceGrab.grab : NULL;
  CARD32 now = GetTimeInMillis();
  if (g && p->button && p->button->buttonsDown && one_program(c, clients[CLIENT_ID(g->resource)])) {
    standing(c)->drag_until = now + DRAG_MS;
    return TRUE;
  }
  return standing(c)->drag_until && (INT32) (standing(c)->drag_until - now) > 0;
}

/* SendEvent. (Key, button and motion events: send_event_guard.) */
static Bool may_send(ClientPtr c, WindowPtr w, const xEvent *e) {
  int type = e->u.u.type & 0177;
  XID id = w->drawable.id;
  const char *n;
  if (mine(c, id)) return TRUE;
  if (is_root(id))
    return type == ClientMessage ? mine(c, e->u.clientMessage.window) : type == UnmapNotify ? mine(c, e->u.unmapNotify.window) :
           type == ConfigureNotify ? mine(c, e->u.configureNotify.window) : type == ConfigureRequest && mine(c, e->u.configureRequest.window);
  if (type == SelectionNotify) return is_lent(c, id, None);
  if (type != ClientMessage || !(n = NameForAtom(e->u.clientMessage.u.l.type))) return FALSE;
  if (!strcmp(n, "XdndStatus") || !strcmp(n, "XdndFinished")) return TRUE;
  return (!strcmp(n, "XdndEnter") || !strcmp(n, "XdndPosition") || !strcmp(n, "XdndLeave") || !strcmp(n, "XdndDrop")) && dragging(c);
}
static void x_send(CallbackListPtr *list, void *data, void *call) {
  XaceSendAccessRec *a = call;
  ClientPtr to = wClient(a->pWin);
  if (!a->client) return;
  if (confined_client(a->client) && !may_send(a->client, a->pWin, a->events)) {
    a->status = BadAccess;
    return;
  }
  /* (A drag come over a confined client's window: it may ask for what is dragged.) */
  if (confined_client(to) && (a->events->u.u.type & 0177) == ClientMessage && a->events->u.clientMessage.u.l.type == atom("XdndEnter"))
    standing(to)->dragged_by = a->client->index;
}

/* A drag begins (a program took XdndSelection): it has come over nobody's windows. */
static void new_drag(void) {
  for (int i = 1; i < currentMaxClients; i++)
    if (clients[i]) standing(clients[i])->dragged_by = 0;
}

/* An event about a window, to a client that selected it. */
static void x_receive(CallbackListPtr *list, void *data, void *call) {
  XaceReceiveAccessRec *a = call;
  XID id;
  if (!a->client || !confined_client(a->client) || !a->pWin) return;
  id = a->pWin->drawable.id;
  if (CLIENT_ID(id) == 0 || mine(a->client, id)) return;
  switch (a->events->u.u.type & 0177) {
  case CreateNotify: case DestroyNotify: case UnmapNotify: case MapNotify: case ReparentNotify: case ConfigureNotify: case GravityNotify: case CirculateNotify:
    return;
  case PropertyNotify:
    if (is_lent(a->client, id, a->events->u.property.atom)) return;
  }
  a->status = BadAccess;
}

static void x_client(CallbackListPtr *list, void *data, void *call) {
  XaceClientAccessRec *a = call;
  if (confined_client(a->client) && !one_program(a->client, a->target) && (a->access_mode & ~DixGetAttrAccess)) a->status = BadAccess;
}

/* The server's own settings: its font path, who may connect. */
static void x_server(CallbackListPtr *list, void *data, void *call) {
  XaceServerAccessRec *a = call;
  if (confined_client(a->client) && (a->access_mode & ~DixGetAttrAccess)) a->status = BadAccess;
}

/* The keys' state (XKB's events, by xkb-state-events.patch, and KeymapNotify). */
static void x_device(CallbackListPtr *list, void *data, void *call) {
  XaceDeviceAccessRec *a = call;
  if ((a->access_mode & DixReadAccess) && a->client && confined_client(a->client) && a->dev && IsKeyboardDevice(a->dev) && !has_focus(a->client) && !has_pointer(a->client))
    a->status = BadAccess;
}

/* The first confined client of a server generation: from now the hooks are asked. */
static void confine_from_now(void) {
  if (any_confined) return;
  any_confined = TRUE;
  if (!XaceRegisterCallback(XACE_RESOURCE_ACCESS, x_resource, NULL) || !XaceRegisterCallback(XACE_PROPERTY_ACCESS, x_property, NULL) ||
      !XaceRegisterCallback(XACE_SEND_ACCESS, x_send, NULL) || !XaceRegisterCallback(XACE_RECEIVE_ACCESS, x_receive, NULL) ||
      !XaceRegisterCallback(XACE_CLIENT_ACCESS, x_client, NULL) || !XaceRegisterCallback(XACE_SERVER_ACCESS, x_server, NULL) ||
      !XaceRegisterCallback(XACE_DEVICE_ACCESS, x_device, NULL))
    FatalError("Xossys: cannot hold confined clients\n");
}

/* The desktop gave the keyboard to `to`'s window: any grab a confined client other than `to` holds ends, so that what
   the user types for another program never goes to it (a grab taken while it had the focus is not kept after). */
static void end_confined_grabs(ClientPtr to) {
  keyboard_with = to ? to->index : -1;
  for (DeviceIntPtr d = inputInfo.devices; d; d = d->next) {
    GrabPtr g = d->deviceGrab.grab;
    ClientPtr holder = g ? clients[CLIENT_ID(g->resource)] : NULL;
    if (holder && confined_client(holder) && !(to && one_program(holder, to))) (*d->deviceGrab.DeactivateGrab)(d);
  }
}

static void note_client(CallbackListPtr *list, void *data, void *call) {
  ClientPtr c = ((NewClientInfoRec *)call)->client;
  struct sockaddr_un a;
  socklen_t n = sizeof a;
  int fd;
  if (c->clientState != ClientStateInitial || (fd = GetClientFd(c)) < 0) return;
  memset(&a, 0, sizeof a);
  if (getpeername(fd, (struct sockaddr *)&a, &n) == 0 && n > offsetof(struct sockaddr_un, sun_path) + sizeof CONFINED_PEER - 1 &&
      a.sun_path[0] == 0 && !memcmp(a.sun_path + 1, CONFINED_PEER, sizeof CONFINED_PEER - 1)) {
    const char *name = a.sun_path + sizeof CONFINED_PEER;
    size_t len = n - offsetof(struct sockaddr_un, sun_path) - sizeof CONFINED_PEER;
    struct ucred cred;
    socklen_t size = sizeof cred;
    confine_from_now();
    standing(c)->confined = TRUE;
    standing(c)->clipboard = declares_clipboard(name, len);
    standing(c)->pid = getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cred, &size) == 0 ? cred.pid : 0;
  }
}

/* SendEvent of a key, button or motion event to a window that is not the client's own. */
static int send_event_guard(ClientPtr c, int (*proc)(ClientPtr)) {
  if (confined_client(c) && c->req_len == bytes_to_int32(sizeof(xSendEventReq))) {
    xSendEventReq *stuff = (xSendEventReq *)c->requestBuffer;
    Window dest = stuff->destination;
    int type = stuff->event.u.u.type & 0177;
    if (c->swapped) dest = ((dest & 0xffu) << 24) | ((dest & 0xff00u) << 8) | ((dest >> 8) & 0xff00u) | (dest >> 24);
    if (type >= KeyPress && type <= MotionNotify && (dest == PointerWindow || dest == InputFocus || CLIENT_ID(dest) != c->index)) return BadAccess;
  }
  return proc(c);
}
static int guard_send_event(ClientPtr c) { return send_event_guard(c, send_event_proc); }
static int guard_send_event_swapped(ClientPtr c) { return send_event_guard(c, send_event_swapped); }

/* An extension's requests wrapped (guard_ext), by its name; its major opcode, or -1 if it is not there. */
static int wrap_extension(const char *name) {
  ExtensionEntry *e = CheckExtension(name);
  if (!e) return -1;
  if (ProcVector[e->base] != guard_ext) {
    ext_proc[e->base] = ProcVector[e->base]; ProcVector[e->base] = guard_ext;
    ext_swapped[e->base] = SwappedProcVector[e->base]; SwappedProcVector[e->base] = guard_ext_swapped;
  }
  return e->base;
}

/* Each generation: the key, the callback, and the requests wrapped (the extensions are set up by now). The core's are
   wrapped in ProcVector alone: the swapped ones swap and call through it. */
static void guard_confined(void) {
  static const int core[] = { X_CreateWindow, X_ReparentWindow, X_ChangeWindowAttributes, X_GrabPointer, X_GrabKeyboard,
    X_GrabButton, X_GrabKey, X_SetInputFocus, X_GrabServer, X_SetSelectionOwner, X_QueryKeymap, X_GetImage, X_CopyArea, X_CopyPlane,
    X_ChangeKeyboardMapping, X_SetModifierMapping, X_SetPointerMapping, X_ClearArea, X_PolyPoint, X_PolyLine, X_PolySegment, X_PolyRectangle,
    X_PolyArc, X_FillPoly, X_PolyFillRectangle, X_PolyFillArc, X_PutImage, X_PolyText8, X_PolyText16, X_ImageText8, X_ImageText16,
    X_MapSubwindows, X_UnmapSubwindows, X_DestroySubwindows, X_CirculateWindow, X_KillClient, X_ChangeProperty, X_DeleteProperty,
    X_RotateProperties, X_GetProperty, X_ConvertSelection, X_WarpPointer, X_QueryPointer };
  ExtensionEntry *e;
  any_confined = FALSE;  /* (a new generation has no hooks) */
  memset(lent, 0, sizeof lent);
  if (!dixRegisterPrivateKey(&confined_key, PRIVATE_CLIENT, sizeof(Standing)) || !AddCallback(&ClientStateCallback, note_client, NULL))
    FatalError("Xossys: cannot mark confined clients\n");
  if (ProcVector[X_SendEvent] != guard_send_event) {
    send_event_proc = ProcVector[X_SendEvent]; ProcVector[X_SendEvent] = guard_send_event;
    send_event_swapped = SwappedProcVector[X_SendEvent]; SwappedProcVector[X_SendEvent] = guard_send_event_swapped;
  }
  for (size_t i = 0; i < sizeof core / sizeof *core; i++)
    if (ProcVector[core[i]] != guard_core) { core_proc[core[i]] = ProcVector[core[i]]; ProcVector[core[i]] = guard_core; }
  if ((e = CheckExtension(XTestExtensionName)) && ProcVector[e->base] != guard_xtest) {
    xtest_proc = ProcVector[e->base]; ProcVector[e->base] = guard_xtest;
    xtest_swapped = SwappedProcVector[e->base]; SwappedProcVector[e->base] = guard_xtest_swapped;
  }
  if ((e = CheckExtension(INAME)) && ProcVector[e->base] != guard_xi) {
    xi_proc = ProcVector[e->base]; ProcVector[e->base] = guard_xi;
    xi_swapped = SwappedProcVector[e->base]; SwappedProcVector[e->base] = guard_xi_swapped;
  }
  xkb_base = wrap_extension(XkbName);
  render_base = wrap_extension(RENDER_NAME);
  composite_base = wrap_extension(COMPOSITE_NAME);
  randr_base = wrap_extension(RANDR_NAME);
  xfixes_base = wrap_extension(XFIXES_NAME);
  present_base = wrap_extension(PRESENT_NAME);
}

void xossys_shm_init(void);

void InitInput(int argc, char **argv) {
  KdKeyboardInfo *ki;
  KdPointerInfo *pi;

  KdAddKeyboardDriver(&keyboard_driver);
  KdAddPointerDriver(&pointer_driver);
  ki = KdNewKeyboard();
  if (!ki)
    FatalError("Xossys: cannot make a keyboard\n");
  ki->driver = &keyboard_driver;
  KdAddKeyboard(ki);
  pi = KdNewPointer();
  if (!pi)
    FatalError("Xossys: cannot make a pointer\n");
  pi->driver = &pointer_driver;
  KdAddPointer(pi);
  KdInitInput();
  RegisterBlockAndWakeupHandlers(no_block, wakeup, NULL);
  guard_confined();
  xossys_shm_init();
}

void CloseInput(void) {
  RemoveBlockAndWakeupHandlers(no_block, wakeup, NULL);
  KdCloseInput();
}

void ddxUseMsg(void) {
  KdUseMsg();
  ErrorF("\nXossys (the X server on the OSSys desktop):\n");
  ErrorF("-rootless              each top-level X window is a window of the desktop (no window manager is run);\n");
  ErrorF("                       otherwise one window holds the whole X screen (rooted)\n");
  ErrorF("-screen WxH            the screen's size: rooted, the window's canvas (by default what fits on the\n");
  ErrorF("                       desktop); rootless, the root's (by default the desktop's, following it)\n");
  ErrorF("-title text            rooted, the window's title (by default \"X display :N\")\n");
  ErrorF("-fill                 rooted, each top-level window is kept the window's size, on a screen the\n");
  ErrorF("                       desktop's size that seems to have a window manager (for a client that is a\n");
  ErrorF("                       whole desktop in one window, to follow the window when it is resized)\n");
  ErrorF("-idle seconds          rootless, end after this long with no window and no client (0: never; %d)\n", IDLE_MS / 1000);
  ErrorF("-density n             X's pixels to each of the desktop's, 1 to 4 (by default XOSSYS_DENSITY's, else the\n");
  ErrorF("                       screen's density rounded to a whole number); -screen sizes are in X's pixels\n");
  ErrorF("-reset                 reset when the last client leaves\n");
  ErrorF("Rooted, closing the window ends the server. Started by the Services module with a listening socket\n");
  ErrorF("(LISTEN_FDS), it is rootless and listens on that alone.\n");
}

int ddxProcessArgument(int argc, char **argv, int i) {
  if (!strcmp(argv[i], "-rootless")) {
    rootless = TRUE;
    return 1;
  }
  if (!strcmp(argv[i], "-fill")) {
    fill = TRUE;
    return 1;
  }
  if (!strcmp(argv[i], "-title") && i + 1 < argc) {
    title_given = argv[i + 1];
    return 2;
  }
  if (!strcmp(argv[i], "-density") && i + 1 < argc) {
    density_given = atoi(argv[i + 1]);
    return 2;
  }
  if (!strcmp(argv[i], "-idle") && i + 1 < argc) {
    idle_ms = atoi(argv[i + 1]) * 1000;
    return 2;
  }
  /* (os/utils.c does the work of these; it is only noted that one was chosen.) */
  if (!strcmp(argv[i], "-reset") || !strcmp(argv[i], "-noreset") || !strcmp(argv[i], "-terminate")) {
    reset_chosen = TRUE;
    return 0;
  }
  return KdProcessArgument(argc, argv, i);
}

void OsVendorInit(void) {
  const char *fds = getenv("LISTEN_FDS"), *pid = getenv("LISTEN_PID");
  /* Started by the Services module with the display's socket: listen on that, not on sockets of its own. */
  if (serverGeneration == 1 && fds && atoi(fds) >= 1 && (!pid || atoi(pid) == getpid())) {
    service = TRUE;
    rootless = TRUE;
    NoListenAll = TRUE;
    unsetenv("LISTEN_FDS");
    unsetenv("LISTEN_PID");
  }
  if (serverGeneration == 1 && !reset_chosen)
    dispatchExceptionAtReset = 0;
}
