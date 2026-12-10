/* Xossys's two halves meet here. xossys.c is the X server's side (kdrive: the screen, input devices,
   the cursor, RandR, and in rootless mode the window management) and includes only X.Org's headers;
   host.c is OSSys's side (the Wimp's windows, their pixel surfaces and raw input, the wait in the
   server's main loop) and includes only OSSys's. Nothing else passes between them. (X.Org's headers and
   OSSys's define names that would collide: Bool, Status, Window.)

   A desktop window is known here by a small number (a "host window", from 1): rooted, there is one, the
   whole screen; rootless, one for each X top-level window that is mapped.

   This file is part of OSSys (BSD-3-Clause). */
#ifndef XOSSYS_HOST_H
#define XOSSYS_HOST_H

#include <stdint.h>

/* What the desktop said, made into what the server wants. `window` is the host window it is about. */
enum {
  HOST_KEY = 1,       /* code: a Linux evdev key code (the X key code is 8 more); down; locks */
  HOST_MOTION,        /* x, y: where the pointer is, in the window's contents */
  HOST_BUTTON,        /* code: an X button (1 to 9); down; x, y as for HOST_MOTION */
  HOST_RESIZED,       /* x, y: the window's new size */
  HOST_CLOSED,        /* the window has gone (closed by the user, or the desktop closed it) */
  HOST_QUIT,          /* the session is ending */
  HOST_CLOSE_REQUEST, /* the user asked to close the window (its close tool, Ctrl-F2): it is still there */
  HOST_MOVED,         /* x, y: where the window's contents now are, in X's root coordinates */
  HOST_FOCUS,         /* down: the window has the keyboard now (1), or has lost it (0) */
  HOST_ENTER,         /* the pointer came over the window */
  HOST_GRAB_ENDED,    /* the desktop ended the pointer grab (Escape, and the server did not let go) */
  HOST_CLIPBOARD,     /* the desktop's clipboard was set by someone else (host_clipboard_get has it) */
  HOST_DESKTOP,       /* the theme's values changed, perhaps the desktop's size (host_default_size has it) */
};
/* The lock keys' state as the browser reports it, with a key (HOST_KEY's locks). */
enum { HOST_CAPS_LOCK = 1, HOST_NUM_LOCK = 2 };

typedef struct {
  int kind;
  int window;
  int code;
  int down;
  int x, y;
  int locks;
} host_event;

/* How a window is to be made (host_window_open). */
typedef struct {
  const char *title;
  int x, y;           /* where its contents go (X's root coordinates), if `placed` */
  int width, height;
  int placed;         /* else the desktop chooses, and says where (HOST_MOVED) */
  int popup;          /* a menu or tooltip: no furniture, never the keyboard, above ordinary windows */
  int transient_for;  /* a host window this one belongs to, or 0 */
  int managed;        /* an X top-level (rootless): hears HOST_MOVED, and closing is asked (HOST_CLOSE_REQUEST) */
  int client_pid;     /* the process the window is for (the X client's), or 0 */
} host_window_spec;

/* Finds the desktop: 0, or -1 with why set (no Wimp: under ?shell, or in Node without one). Chooses the
   density, X's pixels to each of the desktop's each way, once: `density` if above 0, else XOSSYS_DENSITY's,
   else the screen's (the option display.density) rounded to the nearest whole number; 1 to 4. */
int host_connect(int density, char *why, int why_len);
/* The density chosen (1 until host_connect). Every size and position passed through this file is in X's
   pixels; host.c converts places on the desktop. */
int host_density(void);
/* The size the screen should be when none was asked for: rooted, what fits in a window on the desktop;
   with `whole`, the whole room windows have (rootless: X's root is the desktop). */
void host_default_size(int *width, int *height, int whole);
/* Opens a window with a canvas, raw input (no text: keys are the keymap's to make into text): its
   number, or -1 with why set. */
int host_window_open(const host_window_spec *spec, char *why, int why_len);
/* Makes a pixel surface (BGRX: the server's 0x00RRGGBB) of that size and shows it in the window, in
   place of the last one. 0, or -1. */
int host_window_surface(int window, int width, int height);
/* Asks the desktop to make the window's canvas this size. */
void host_window_size(int window, int width, int height);
/* Asks the desktop to put the window's contents here (it says where they went: HOST_MOVED). */
void host_window_move(int window, int x, int y);
void host_window_title(int window, const char *title);
/* Whether the window keeps its size (no resizing by the user). */
void host_window_fixed(int window, int fixed);
/* Brings the window to the front of the desktop; with `keyboard`, gives it the keyboard too (only if the
   keyboard is with one of this program's windows, or none). */
void host_window_raise(int window, int keyboard);
/* Takes the window off the desktop and lets go of its surface. */
void host_window_close(int window);
/* Whether a present to the window now would be shown soon: 1; else 0 and *retry_ms, when to ask again
   (the page has not taken the last present yet, or the window cannot be seen). */
int host_window_can_present(int window, int *retry_ms);
/* Presents n rectangles (x, y, w, h: four ints each, in the window) of pixels whose (0, 0) is at `pixels`. */
void host_window_present(int window, const void *pixels, int stride, const int *rects, int n);
/* Every pointer movement and button anywhere on the desktop's windows goes to this window (0: none), at
   positions relative to its contents. */
void host_grab(int window);
/* The window the pointer was last over, or 0. */
int host_pointer_window(void);
/* Whether one of the server's windows has the desktop's keyboard. */
int host_keyboard_here(void);
/* Reads what the desktop has queued, without waiting; at most once in a few milliseconds unless
   forced (the wait in poll reads it too, when it is what woke the server). */
void host_pump(int force);
/* The next event read, if any: 1, or 0. */
int host_next(host_event *event);
/* The pointer's picture (over the window the pointer is in): RGBA, not premultiplied, at most 128 by 128. */
void host_cursor(const uint8_t *rgba, int width, int height, int hot_x, int hot_y);
/* The pointer as a CSS cursor the desktop has ("text", "wait", ...): "" is the desktop's own pointer (its theme's,
   or the system's as mouse.pointer says), "none" shows none. */
void host_cursor_shape(const char *shape);
/* The desktop's clipboard (UTF-8), as a string to free; NULL if there is no desktop. */
char *host_clipboard_get(void);
/* Puts text on the desktop's clipboard (it stops at the first zero byte). */
void host_clipboard_set(const char *text);
/* Whether HOST_CLIPBOARD events come (the Wimp is new enough to say when the clipboard changes). */
int host_clipboard_watched(void);

#endif
