/* Xossys's OSSys side (see host.h): canvas windows of the desktop showing pixel surfaces, with raw input,
   and the wait in the server's main loop. Rooted, there
   is one window, the whole X screen; rootless, one for
   each X top-level window, made with the Wimp's create-canvas-with, so that it hears where it was moved
   to, is asked before it closes, and can be a popup.

   The wait. The server's main loop waits in poll() for its clients' sockets. The desktop's events are
   not a descriptor, so the program is linked with -Wl,--wrap=poll and every poll() lands here: one
   that would wait asks the kernel once for whichever comes first of the Wimp's raw input (poll-input)
   and each descriptor's readiness (fs descriptor.poll), as the POSIX personality's own poll does for
   descriptors alone (core.first: ossys_first_send). Input that came is read there and kept for
   host_next; the descriptors are then asked again by the real poll, without waiting, so the server
   sees exactly what is ready. While clients keep the server busy it never waits, so the queue is also
   read (without waiting, at most every few milliseconds) after each turn of the loop (host_pump).

   Input. DOM key codes become Linux evdev key codes by a table (the server's keymap is evdev's: the X
   key code is 8 more); the page's repeats are dropped (XKB repeats keys itself); buttons 1, 2 and 3 are
   X's 1, 2 and 3, back and forward are 8 and 9, wheel notches are presses and releases of 4 and 5
   (vertical) and 6 and 7 (horizontal). Positions are in the window's contents (xossys.c adds where the
   window is); a pointer that leaves a window is put just outside it, so that X sees it go. Every key and button still held is released when the keyboard leaves the server's
   windows. The Caps Lock and Num Lock states the browser reports come with each key, for the server to
   follow. A change of the theme's values (watch-options on "theme.", among them the desktop's size when
   the browser's window is resized) is passed on, for a rootless server to follow the desktop's size.

   Density. On a dense screen the server draws n of X's pixels to each of the desktop's, each way (a whole
   number, chosen once when it connects: host_connect), and every canvas is told so (window.set-density): the
   desktop then shows it at its size divided by n, as fine as the screen. Sizes and the pointer's positions
   in a canvas are then in its own pixels, which are X's, so they pass as they are; places on the desktop
   (where a window is put, where it went) are in the desktop's pixels, and are converted here: X's root
   coordinates are the desktop's times n. The desktop rounds a canvas to its own pixels, so a size it
   reports within n of the one last asked for is taken as that one, and a place it reports where it was
   last asked to put the window as the place asked for, so that X's sizes and places are kept to the pixel.
   At n = 1 none of this changes anything.

   This file is part of OSSys (BSD-3-Clause). */
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <ossys/abi.h>
#include <ossys/surface.h>
#include "host.h"

/* At most this often (ms) is the queue read when the server is busy and never waits. */
#define PUMP_MS 8
/* A present not yet taken by the page holds the next back this long at most (ms): the page is behind, or the browser's tab is hidden and draws no frames. */
#define PACE_MS 100
/* At most this many windows at once (an X server's top-levels, with menus and tooltips). */
#define WINDOWS 256
/* The most X pixels to each of the desktop's. */
#define MAX_DENSITY 4

typedef struct {
  ossys_handle window;  /* 0: a free place */
  uint32_t id;          /* the Wimp's id for it */
  int32_t surface;
  int32_t presented;
  double last_present;
  int cursor;           /* the cursor it was last given (cursor_made at the time) */
  int focused;          /* it has the keyboard */
  int ask_w, ask_h;     /* the size last asked for or heard, in X pixels */
  int at_x, at_y;       /* the place last asked for, in X pixels, ... */
  int sent_x, sent_y;   /* ... and in the desktop's (sent: 1 once there is one) */
  int sent;
} hwin;

static ossys_handle wimp;
/* The watch on the desktop's clipboard (watch-clipboard): 0 if the Wimp has none. The watch on the theme's values (the desktop's size among them). */
static ossys_handle clipboard_watch, theme_watch;
static hwin wins[WINDOWS + 1];
/* X's pixels to each of the desktop's, each way. */
static int density = 1;
static double last_pump;
/* The window the pointer is in (or was last), the one grabbing the pointer, and how many have the keyboard. */
static int pointer_in, grabbing;
/* The cursor: made (counted) by host_cursor; what it is. Until the server says, the root's: the desktop's own
   pointer (the server is not told the root cursor where nothing has changed it, as rootless). */
static int cursor_made = 1;
static enum { CURSOR_SHAPE, CURSOR_IMAGE } cursor_kind;
static char cursor_shape[32];  /* CURSOR_SHAPE: a CSS cursor; "" the desktop's own pointer, "none" none */
static uint8_t cursor_rgba[128 * 128 * 4];
static int cursor_w, cursor_h, cursor_x, cursor_y;

#define QUEUE 1024
static host_event queue[QUEUE];
static int head, count;
static unsigned char held_keys[256 / 8];
static unsigned held_buttons; /* bit n-1: X button n */
static int held_window;       /* the window the buttons were pressed in */
static float wheel_x, wheel_y;
static int last_x, last_y;

static double now_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}

/* A place in X's pixels as the desktop's (rounded down, below zero too), and one of the desktop's as X's. */
static int to_desktop(int v) { return density == 1 ? v : v >= 0 ? v / density : -((-v + density - 1) / density); }
static int to_x(int v) { return v * density; }

static hwin *win_of(int n) { return n > 0 && n <= WINDOWS && wins[n].window ? &wins[n] : NULL; }

static int by_id(uint32_t id) {
  for (int n = 1; n <= WINDOWS; n++)
    if (wins[n].window && wins[n].id == id) return n;
  return 0;
}

/* ---- Keys: the DOM's code to Linux's evdev code ---------------------------------------------- */

static const struct { const char *code; unsigned char evdev; } keys[] = {
  { "Escape", 1 }, { "Digit1", 2 }, { "Digit2", 3 }, { "Digit3", 4 }, { "Digit4", 5 }, { "Digit5", 6 },
  { "Digit6", 7 }, { "Digit7", 8 }, { "Digit8", 9 }, { "Digit9", 10 }, { "Digit0", 11 }, { "Minus", 12 },
  { "Equal", 13 }, { "Backspace", 14 }, { "Tab", 15 }, { "KeyQ", 16 }, { "KeyW", 17 }, { "KeyE", 18 },
  { "KeyR", 19 }, { "KeyT", 20 }, { "KeyY", 21 }, { "KeyU", 22 }, { "KeyI", 23 }, { "KeyO", 24 },
  { "KeyP", 25 }, { "BracketLeft", 26 }, { "BracketRight", 27 }, { "Enter", 28 }, { "ControlLeft", 29 },
  { "KeyA", 30 }, { "KeyS", 31 }, { "KeyD", 32 }, { "KeyF", 33 }, { "KeyG", 34 }, { "KeyH", 35 },
  { "KeyJ", 36 }, { "KeyK", 37 }, { "KeyL", 38 }, { "Semicolon", 39 }, { "Quote", 40 }, { "Backquote", 41 },
  { "ShiftLeft", 42 }, { "Backslash", 43 }, { "KeyZ", 44 }, { "KeyX", 45 }, { "KeyC", 46 }, { "KeyV", 47 },
  { "KeyB", 48 }, { "KeyN", 49 }, { "KeyM", 50 }, { "Comma", 51 }, { "Period", 52 }, { "Slash", 53 },
  { "ShiftRight", 54 }, { "NumpadMultiply", 55 }, { "AltLeft", 56 }, { "Space", 57 }, { "CapsLock", 58 },
  { "F1", 59 }, { "F2", 60 }, { "F3", 61 }, { "F4", 62 }, { "F5", 63 }, { "F6", 64 }, { "F7", 65 },
  { "F8", 66 }, { "F9", 67 }, { "F10", 68 }, { "NumLock", 69 }, { "ScrollLock", 70 }, { "Numpad7", 71 },
  { "Numpad8", 72 }, { "Numpad9", 73 }, { "NumpadSubtract", 74 }, { "Numpad4", 75 }, { "Numpad5", 76 },
  { "Numpad6", 77 }, { "NumpadAdd", 78 }, { "Numpad1", 79 }, { "Numpad2", 80 }, { "Numpad3", 81 },
  { "Numpad0", 82 }, { "NumpadDecimal", 83 }, { "Lang5", 85 }, { "IntlBackslash", 86 }, { "F11", 87 },
  { "F12", 88 }, { "IntlRo", 89 }, { "Lang3", 90 }, { "Lang4", 91 }, { "Convert", 92 }, { "KanaMode", 93 },
  { "NonConvert", 94 }, { "NumpadComma", 121 }, { "NumpadEnter", 96 }, { "ControlRight", 97 },
  { "NumpadDivide", 98 }, { "PrintScreen", 99 }, { "AltRight", 100 }, { "Home", 102 }, { "ArrowUp", 103 },
  { "PageUp", 104 }, { "ArrowLeft", 105 }, { "ArrowRight", 106 }, { "End", 107 }, { "ArrowDown", 108 },
  { "PageDown", 109 }, { "Insert", 110 }, { "Delete", 111 }, { "AudioVolumeMute", 113 },
  { "VolumeMute", 113 }, { "AudioVolumeDown", 114 }, { "VolumeDown", 114 }, { "AudioVolumeUp", 115 },
  { "VolumeUp", 115 }, { "Power", 116 }, { "NumpadEqual", 117 }, { "Pause", 119 }, { "Lang1", 122 },
  { "Lang2", 123 }, { "IntlYen", 124 }, { "MetaLeft", 125 }, { "OSLeft", 125 }, { "MetaRight", 126 },
  { "OSRight", 126 }, { "ContextMenu", 127 }, { "BrowserStop", 128 }, { "Again", 129 }, { "Props", 130 },
  { "Undo", 131 }, { "Select", 132 }, { "Copy", 133 }, { "Open", 134 }, { "Paste", 135 }, { "Find", 136 },
  { "Cut", 137 }, { "Help", 138 }, { "LaunchApp2", 140 }, { "Sleep", 142 }, { "WakeUp", 143 },
  { "LaunchApp1", 144 }, { "LaunchMail", 155 }, { "BrowserFavorites", 156 }, { "BrowserBack", 158 },
  { "BrowserForward", 159 }, { "Eject", 161 }, { "MediaTrackNext", 163 }, { "MediaPlayPause", 164 },
  { "MediaTrackPrevious", 165 }, { "MediaStop", 166 }, { "MediaSelect", 171 }, { "BrowserHome", 172 },
  { "BrowserRefresh", 173 }, { "NumpadParenLeft", 179 }, { "NumpadParenRight", 180 }, { "F13", 183 },
  { "F14", 184 }, { "F15", 185 }, { "F16", 186 }, { "F17", 187 }, { "F18", 188 }, { "F19", 189 },
  { "F20", 190 }, { "F21", 191 }, { "F22", 192 }, { "F23", 193 }, { "F24", 194 }, { "BrowserSearch", 217 },
};

static int evdev_of(const char *code) {
  if (!code || !code[0]) return 0;
  for (size_t i = 0; i < sizeof keys / sizeof keys[0]; i++)
    if (strcmp(keys[i].code, code) == 0) return keys[i].evdev;
  return 0;
}

/* ---- The cursor --------------------------------------------------------------------------------- */

/* Gives a window the cursor, if it has not had this one. */
static void cursor_to(int n) {
  hwin *w = win_of(n);
  ossys_desktop_error_t error;
  if (!w || w->cursor == cursor_made) return;
  w->cursor = cursor_made;
  if (cursor_kind == CURSOR_IMAGE) {
    ossys_desktop_pixels_t image;
    image.width = (uint32_t)cursor_w;
    image.height = (uint32_t)cursor_h;
    image.data.data = cursor_rgba;
    image.data.len = (uint32_t)(cursor_w * cursor_h * 4);
    if (ossys_desktop_window_set_pointer_image(w->window, image, (uint32_t)cursor_x, (uint32_t)cursor_y, &error) != 0) {
      static int said;
      if (!said++) fprintf(stderr, "Xossys: the desktop did not take the pointer's picture (%s)\n", ossys_error()[0] ? ossys_error() : ossys_desktop_error_name(error));
    }
  } else
    ossys_desktop_window_set_pointer(w->window, cursor_shape);
  ossys_release();
}

void host_cursor(const uint8_t *rgba, int width, int height, int hot_x, int hot_y) {
  cursor_made++;
  cursor_kind = CURSOR_IMAGE;
  memcpy(cursor_rgba, rgba, (size_t)width * height * 4);
  cursor_w = width;
  cursor_h = height;
  cursor_x = hot_x;
  cursor_y = hot_y;
  cursor_to(pointer_in);
}

void host_cursor_shape(const char *shape) {
  cursor_made++;
  cursor_kind = CURSOR_SHAPE;
  snprintf(cursor_shape, sizeof cursor_shape, "%s", shape);
  cursor_to(pointer_in);
}

/* ---- The queue -------------------------------------------------------------------------------- */

static host_event *push(int kind, int window) {
  host_event *e;
  if (count == QUEUE) return NULL; /* (dropped: the server is not keeping up) */
  e = &queue[(head + count) % QUEUE];
  count++;
  memset(e, 0, sizeof *e);
  e->kind = kind;
  e->window = window;
  return e;
}

int host_next(host_event *event) {
  if (count == 0) return 0;
  *event = queue[head];
  head = (head + 1) % QUEUE;
  count--;
  return 1;
}

static void key(int code, int down, int locks) {
  host_event *e;
  int held = (held_keys[code / 8] >> (code % 8)) & 1;
  if (!down && !held) return;
  if (down) held_keys[code / 8] |= (unsigned char)(1 << (code % 8));
  else held_keys[code / 8] &= (unsigned char)~(1 << (code % 8));
  if ((e = push(HOST_KEY, 0)) != NULL) {
    e->code = code;
    e->down = down;
    e->locks = locks;
  }
}

static void motion(int window, int x, int y) {
  host_event *e;
  last_x = x;
  last_y = y;
  /* (Its cursor is given once the events read are taken: not here, among calls made together, nor while the list
     read is still in use.) */
  pointer_in = window;
  /* (Movements one after another in the same window are one movement.) */
  if (count > 0 && queue[(head + count - 1) % QUEUE].kind == HOST_MOTION && queue[(head + count - 1) % QUEUE].window == window) e = &queue[(head + count - 1) % QUEUE];
  else if ((e = push(HOST_MOTION, window)) == NULL) return;
  e->x = x;
  e->y = y;
}

static void button(int window, int b, int down, int x, int y) {
  host_event *e;
  if (down) {
    if (!held_buttons) held_window = window;
    held_buttons |= 1u << (b - 1);
  } else if (!(held_buttons & (1u << (b - 1)))) return;
  else held_buttons &= ~(1u << (b - 1));
  if ((e = push(HOST_BUTTON, window)) != NULL) {
    e->code = b;
    e->down = down;
    e->x = x;
    e->y = y;
  }
}

/* Each whole notch of the wheel: a press and a release of its button. */
static void wheel(int window, float *acc, float delta, int forward, int back, int x, int y) {
  *acc += delta;
  while (*acc >= 1) { button(window, forward, 1, x, y); button(window, forward, 0, x, y); *acc -= 1; }
  while (*acc <= -1) { button(window, back, 1, x, y); button(window, back, 0, x, y); *acc += 1; }
}

/* Every key and button still held comes up. */
static void let_go(void) {
  for (int code = 0; code < 256; code++)
    if ((held_keys[code / 8] >> (code % 8)) & 1) key(code, 0, 0);
  for (int b = 1; b <= 9; b++)
    if (held_buttons & (1u << (b - 1))) button(held_window, b, 0, last_x, last_y);
  wheel_x = wheel_y = 0;
}

int host_keyboard_here(void) {
  for (int n = 1; n <= WINDOWS; n++)
    if (wins[n].window && wins[n].focused) return 1;
  return 0;
}

static void translate(const ossys_desktop_input_event_t *in) {
  const ossys_desktop_event_t *we = &in->event;
  host_event *e;
  int n, code, locks = ((in->modifiers & 16) ? HOST_CAPS_LOCK : 0) | ((in->modifiers & 32) ? HOST_NUM_LOCK : 0);
  if (we->kind == OSSYS_DESKTOP_EVENT_KIND_CLIPBOARD_CHANGED) {
    /* (Set again before the server took the last one in: one is enough.) */
    if (count == 0 || queue[(head + count - 1) % QUEUE].kind != HOST_CLIPBOARD) push(HOST_CLIPBOARD, 0);
    return;
  }
  if (we->kind == OSSYS_DESKTOP_EVENT_KIND_OPTION_CHANGED) {
    if (count == 0 || queue[(head + count - 1) % QUEUE].kind != HOST_DESKTOP) push(HOST_DESKTOP, 0);
    return;
  }
  if (we->kind == OSSYS_DESKTOP_EVENT_KIND_QUIT_REQUEST) {
    /* The session is ending: the server agrees, and ends. */
    ossys_desktop_wimp_answer_quit(wimp, true);
    push(HOST_QUIT, 0);
    return;
  }
  if ((n = by_id(we->target)) == 0) return;
  switch (we->kind) {
  case OSSYS_DESKTOP_EVENT_KIND_KEY_DOWN:
  case OSSYS_DESKTOP_EVENT_KIND_KEY_UP:
    /* (A repeat is the page's: XKB repeats keys itself.) */
    if ((code = evdev_of(in->code)) == 0 || (in->repeat && we->kind == OSSYS_DESKTOP_EVENT_KIND_KEY_DOWN)) break;
    key(code, we->kind == OSSYS_DESKTOP_EVENT_KIND_KEY_DOWN, locks);
    break;
  case OSSYS_DESKTOP_EVENT_KIND_POINTER_ENTER:
    motion(n, we->x, we->y);
    push(HOST_ENTER, n);
    break;
  case OSSYS_DESKTOP_EVENT_KIND_POINTER_MOVE:
    motion(n, we->x, we->y);
    break;
  case OSSYS_DESKTOP_EVENT_KIND_POINTER_LEAVE: {
    /* Out of the window: the pointer goes where the page says it went, outside it (a place on its edge put just past
       the nearest side), so that X sees it leave and a client lights nothing under it any more (a header, a button).
       Not while a button is held or the pointer is grabbed: X's grab keeps it. */
    int x = we->x, y = we->y;
    if (held_buttons || grabbing) break;
    if (x >= 0 && y >= 0 && x < wins[n].ask_w && y < wins[n].ask_h) {
      int d[4] = { x, wins[n].ask_w - 1 - x, y, wins[n].ask_h - 1 - y }, k = 0;
      for (int i = 1; i < 4; i++) if (d[i] < d[k]) k = i;
      if (k == 0) x = -1; else if (k == 1) x = wins[n].ask_w; else if (k == 2) y = -1; else y = wins[n].ask_h;
    }
    motion(n, x, y);
    break;
  }
  case OSSYS_DESKTOP_EVENT_KIND_POINTER_DOWN:
  case OSSYS_DESKTOP_EVENT_KIND_POINTER_UP: {
    /* The page's 1 left, 2 middle, 3 right, 4 back, 5 forward: X's 1, 2, 3, 8, 9. */
    static const int to_x[] = { 0, 1, 2, 3, 8, 9 };
    if (we->button < 1 || we->button > 5) break;
    motion(n, we->x, we->y);
    button(n, to_x[we->button], we->kind == OSSYS_DESKTOP_EVENT_KIND_POINTER_DOWN, we->x, we->y);
    break;
  }
  case OSSYS_DESKTOP_EVENT_KIND_WHEEL:
    /* (dy is positive away from the user: up, X's 4.) */
    wheel(n, &wheel_y, in->dy, 4, 5, we->x, we->y);
    wheel(n, &wheel_x, in->dx, 7, 6, we->x, we->y);
    break;
  case OSSYS_DESKTOP_EVENT_KIND_WINDOW_FOCUS:
    wins[n].focused = 1;
    if ((e = push(HOST_FOCUS, n)) != NULL) e->down = 1;
    break;
  case OSSYS_DESKTOP_EVENT_KIND_FOCUS_OUT:
    wins[n].focused = 0;
    /* (Keys held come up only when the keyboard has left every one of the server's windows.) */
    if (!host_keyboard_here()) let_go();
    push(HOST_FOCUS, n);
    break;
  case OSSYS_DESKTOP_EVENT_KIND_WINDOW_RESIZED:
    /* (Within n of the size asked for: the desktop's rounding of it, so that size.) */
    if (density == 1 || abs(we->x - wins[n].ask_w) >= density || abs(we->y - wins[n].ask_h) >= density) {
      wins[n].ask_w = we->x;
      wins[n].ask_h = we->y;
    }
    if ((e = push(HOST_RESIZED, n)) != NULL) {
      e->x = wins[n].ask_w;
      e->y = wins[n].ask_h;
    }
    break;
  case OSSYS_DESKTOP_EVENT_KIND_WINDOW_MOVED:
    if ((e = push(HOST_MOVED, n)) != NULL) {
      int asked = wins[n].sent && we->x == wins[n].sent_x && we->y == wins[n].sent_y;
      e->x = asked ? wins[n].at_x : to_x(we->x);
      e->y = asked ? wins[n].at_y : to_x(we->y);
    }
    break;
  case OSSYS_DESKTOP_EVENT_KIND_GRAB_ENDED:
    if (grabbing == n) grabbing = 0;
    push(HOST_GRAB_ENDED, n);
    break;
  case OSSYS_DESKTOP_EVENT_KIND_CLOSE_REQUEST:
    push(HOST_CLOSE_REQUEST, n);
    break;
  case OSSYS_DESKTOP_EVENT_KIND_WINDOW_CLOSED:
    /* (Gone from the screen: what is left of it here goes too.) */
    if (wins[n].surface > 0) ossys_surface_free(wins[n].surface);
    ossys_drop(wins[n].window);
    memset(&wins[n], 0, sizeof wins[n]);
    if (pointer_in == n) pointer_in = 0;
    if (grabbing == n) grabbing = 0;
    push(HOST_CLOSED, n);
    break;
  default:
    break;
  }
}

static void take(const ossys_desktop_input_event_list_t *list) {
  for (uint32_t i = 0; i < list->len; i++) translate(&list->items[i]);
}

void host_pump(int force) {
  ossys_desktop_input_event_list_t list;
  double now;
  if (!wimp) return;
  now = now_ms();
  if (!force && now - last_pump < PUMP_MS) return;
  last_pump = now;
  while (count < QUEUE - 64) {
    ossys_release();
    if (ossys_desktop_wimp_poll_input(wimp, 0, 64, &list, NULL) != 0 || list.len == 0) break;
    take(&list);
  }
  ossys_release();
  cursor_to(pointer_in);
}

/* ---- The wait ---------------------------------------------------------------------------------- */

int __real_poll(struct pollfd *fds, nfds_t n, int timeout);

int __wrap_poll(struct pollfd *fds, nfds_t n, int timeout) {
  ossys_desktop_input_event_list_t list;
  ossys_handle handles[256];
  int r, which;
  if (!wimp || timeout == 0 || n > 256 || count > 0) return __real_poll(fds, n, count > 0 ? 0 : timeout);
  /* Ready already (one call to the kernel for all of them): no wait. */
  if ((r = __real_poll(fds, n, 0)) != 0) return r;
  for (nfds_t i = 0; i < n; i++) {
    handles[i] = -1;
    if (fds[i].fd < 0 || !(fds[i].events & (POLLIN | POLLOUT))) continue;
    if ((handles[i] = ossys_fd_handle(fds[i].fd)) < 0) {
      /* (Something the kernel cannot wait on with the rest: the desktop is looked at often instead.) */
      r = __real_poll(fds, n, timeout < 0 || timeout > PUMP_MS ? PUMP_MS : timeout);
      host_pump(1);
      return r;
    }
  }
  ossys_release();
  ossys_together_begin();
  ossys_desktop_wimp_poll_input(wimp, -1, 64, NULL, NULL);
  for (nfds_t i = 0; i < n; i++) {
    if (handles[i] < 0) continue;
    ossys_fs_descriptor_poll(handles[i], ((fds[i].events & POLLIN) ? OSSYS_FS_READINESS_READABLE : 0) | ((fds[i].events & POLLOUT) ? OSSYS_FS_READINESS_WRITABLE : 0), -1, NULL, NULL);
  }
  which = ossys_first_send(timeout);
  if (which == 0 && ossys_desktop_wimp_poll_input(wimp, -1, 64, &list, NULL) == 0) {
    last_pump = now_ms();
    take(&list);
  }
  ossys_together_end();
  ossys_release();
  cursor_to(pointer_in);
  /* What is ready now, exactly (a signal that came meanwhile is delivered here, as poll would). */
  return __real_poll(fds, n, 0);
}

/* kdrive runs the command given with -switchCmd by system() when the virtual terminal changes (there
   is none here). system() can fall back to fork, and a program that can fork is built with Asyncify,
   which would make the server half as large again and slower: so it is linked with -Wl,--wrap=system,
   and this takes its place. */
int __wrap_system(const char *command) {
  (void)command;
  return -1;
}

/* ---- The windows and their surfaces ------------------------------------------------------------ */

/* The density: the one asked for (-density), else XOSSYS_DENSITY's, else the screen's (display.density) rounded
   to the nearest whole number; 1 to MAX_DENSITY. */
static int choose_density(int asked) {
  const char *forced = getenv("XOSSYS_DENSITY"), *value = NULL;
  double screen = 1;
  int n;
  if (asked <= 0 && forced && *forced) asked = atoi(forced);
  if (asked > 0) return asked > MAX_DENSITY ? MAX_DENSITY : asked;
  if (ossys_desktop_wimp_get_option(wimp, "display.density", &value) == 0 && value) screen = atof(value);
  ossys_release();
  n = (int)(screen + 0.5);
  return n < 1 ? 1 : n > MAX_DENSITY ? MAX_DENSITY : n;
}

int host_density(void) { return density; }

int host_connect(int density_asked, char *why, int why_len) {
  if (wimp) return 0;
  if (ossys_lookup(OSSYS_DESKTOP_WIMP, &wimp) != 0) {
    wimp = 0;
    snprintf(why, (size_t)why_len, "no desktop (%s): Xossys shows its screen in a window of the OSSys desktop", ossys_error());
    return -1;
  }
  density = choose_density(density_asked);
  /* (A Wimp before 0.16 has no watch: X's selections then only reach the desktop, never come back.) */
  {
    ossys_desktop_error_t error;
    const char *theme[] = { "theme." };
    ossys_string_list_t names = { theme, 1 };
    if (ossys_desktop_wimp_watch_clipboard(wimp, &clipboard_watch, &error) != 0) clipboard_watch = 0;
    ossys_release();
    if (ossys_desktop_wimp_watch_options(wimp, names, &theme_watch, &error) != 0) theme_watch = 0;
    ossys_release();
  }
  return 0;
}

/* ---- The clipboard ------------------------------------------------------------------------------ */

int host_clipboard_watched(void) { return clipboard_watch != 0; }

char *host_clipboard_get(void) {
  const char *text = NULL;
  char *copy;
  if (!wimp) return NULL;
  if (ossys_desktop_wimp_get_clipboard(wimp, &text) != 0 || !text) text = "";
  copy = strdup(text);
  ossys_release();
  return copy;
}

void host_clipboard_set(const char *text) {
  if (!wimp) return;
  ossys_desktop_wimp_set_clipboard(wimp, text);
  ossys_release();
}

static int option_number(const char *name) {
  const char *value = NULL;
  int n = 0;
  if (ossys_desktop_wimp_get_option(wimp, name, &value) == 0 && value) n = atoi(value);
  ossys_release();
  return n;
}

void host_default_size(int *width, int *height, int whole) {
  /* (Read-only options the page reports: the room windows have, in the desktop's own pixels. Rooted, what
     is left once a window's furniture is taken off, within 640x480 and 1280x1024.) */
  int w = option_number("theme.desktop-width"), h = option_number("theme.desktop-height");
  /* (In X's pixels: the desktop's times the density.) */
  if (w <= 0 || h <= 0) { *width = to_x(1024); *height = to_x(768); return; }
  if (whole) {
    *width = to_x(w < 64 ? 64 : w > 4096 ? 4096 : w);
    *height = to_x(h < 64 ? 64 : h > 4096 ? 4096 : h);
    return;
  }
  w -= 80;
  h -= 160;
  *width = to_x(w < 640 ? 640 : w > 1280 ? 1280 : w);
  *height = to_x(h < 480 ? 480 : h > 1024 ? 1024 : h);
}

int host_window_open(const host_window_spec *spec, char *why, int why_len) {
  ossys_desktop_error_t error;
  ossys_desktop_canvas_options_t options;
  ossys_handle window;
  int n, made, width, height;
  for (n = 1; n <= WINDOWS && wins[n].window; n++) {}
  if (n > WINDOWS) {
    snprintf(why, (size_t)why_len, "too many windows");
    return -1;
  }
  /* (Made at its size on the desktop, rounded up, then told its density: its canvas is then the size in X's pixels, or up to n - 1 more.) */
  width = (spec->width + density - 1) / density;
  height = (spec->height + density - 1) / density;
  if (spec->managed || spec->popup) {
    memset(&options, 0, sizeof options);
    options.placed = spec->placed != 0;
    options.x = to_desktop(spec->x);
    options.y = to_desktop(spec->y);
    options.popup = spec->popup != 0;
    options.transient_for = win_of(spec->transient_for) ? wins[spec->transient_for].id : 0;
    made = ossys_desktop_wimp_create_canvas_with(wimp, spec->title, (uint32_t)width, (uint32_t)height, options, &window, &error);
  } else
    made = ossys_desktop_wimp_create_canvas(wimp, spec->title, (uint32_t)width, (uint32_t)height, &window, &error);
  if (made != 0) {
    snprintf(why, (size_t)why_len, "cannot make a window (%s)", ossys_error()[0] ? ossys_error() : ossys_desktop_error_name(error));
    ossys_release();
    return -1;
  }
  memset(&wins[n], 0, sizeof wins[n]);
  wins[n].window = window;
  ossys_desktop_window_id(window, &wins[n].id);
  wins[n].ask_w = spec->width;
  wins[n].ask_h = spec->height;
  if (spec->placed && (spec->managed || spec->popup)) {
    wins[n].at_x = spec->x;
    wins[n].at_y = spec->y;
    wins[n].sent_x = options.x;
    wins[n].sent_y = options.y;
    wins[n].sent = 1;
  }
  if (density > 1) ossys_desktop_window_set_density(window, (float)density, NULL);
  /* Every key, button and movement; no text (keys are the keymap's to make into text). */
  ossys_desktop_window_set_input(window, true, false);
  /* An X top-level is closed by its client: the close tool asks (WM_DELETE_WINDOW). */
  if (spec->managed && !spec->popup) ossys_desktop_window_set_ask_close(window, true);
  /* Whose window it is, for the busy dots: a Wimp older than 0.18 refuses it, which is no matter. */
  if (spec->client_pid > 0) ossys_desktop_window_shown_for(window, (uint32_t)spec->client_pid);
  ossys_release();
  return n;
}

int host_window_surface(int n, int width, int height) {
  hwin *w = win_of(n);
  int32_t made;
  if (!w) return -1;
  made = ossys_surface_create(width, height, OSSYS_SURFACE_BGRX);
  if (made <= 0) return -1;
  if (ossys_surface_attach(w->window, made) != 0) {
    ossys_surface_free(made);
    return -1;
  }
  if (w->surface > 0) ossys_surface_free(w->surface);
  w->surface = made;
  w->presented = 0;
  return 0;
}

void host_window_size(int n, int width, int height) {
  hwin *w = win_of(n);
  if (!w) return;
  w->ask_w = width;
  w->ask_h = height;
  ossys_desktop_window_set_size(w->window, (uint32_t)width, (uint32_t)height);
}

void host_window_move(int n, int x, int y) {
  hwin *w = win_of(n);
  if (!w) return;
  w->at_x = x;
  w->at_y = y;
  w->sent_x = to_desktop(x);
  w->sent_y = to_desktop(y);
  w->sent = 1;
  ossys_desktop_window_set_position(w->window, w->sent_x, w->sent_y);
}

void host_window_title(int n, const char *title) {
  hwin *w = win_of(n);
  if (w) ossys_desktop_window_set_title(w->window, title);
}

void host_window_fixed(int n, int fixed) {
  hwin *w = win_of(n);
  if (w) ossys_desktop_window_set_fixed(w->window, fixed != 0);
}

void host_window_raise(int n, int keyboard) {
  hwin *w = win_of(n);
  if (!w) return;
  if (keyboard) ossys_desktop_window_focus(w->window);
  else ossys_desktop_window_raise(w->window);
}

void host_window_close(int n) {
  hwin *w = win_of(n);
  if (!w) return;
  if (w->surface > 0) ossys_surface_free(w->surface);
  ossys_drop(w->window);
  memset(w, 0, sizeof *w);
  if (pointer_in == n) pointer_in = 0;
  if (grabbing == n) grabbing = 0;
}

void host_grab(int n) {
  hwin *w = win_of(grabbing), *to = win_of(n);
  bool done = false;
  if (n == grabbing) return;
  if (w) ossys_desktop_window_grab_pointer(w->window, false, &done);
  grabbing = 0;
  if (to && ossys_desktop_window_grab_pointer(to->window, true, &done) == 0 && done) grabbing = n;
  ossys_release();
}

int host_pointer_window(void) { return win_of(pointer_in) ? pointer_in : 0; }

int host_window_can_present(int n, int *retry_ms) {
  hwin *w = win_of(n);
  int32_t state;
  if (!w || w->surface <= 0) {
    *retry_ms = 250;
    return 0;
  }
  /* A window out of sight (iconised, behind another tab, on another workspace) is not drawn: what is
     damaged meanwhile is kept, and presented when it can be seen again. */
  state = ossys_surface_state(w->surface);
  if (state > 0 && (state & OSSYS_SURFACE_ATTACHED) && !(state & OSSYS_SURFACE_SHOWN)) {
    *retry_ms = 250;
    return 0;
  }
  /* Paced by the screen: the last present is shown first (or the page is behind, and it goes ahead). */
  if (w->presented > 0 && !ossys_surface_wait(w->surface, w->presented, 0) && now_ms() - w->last_present < PACE_MS) {
    *retry_ms = 4;
    return 0;
  }
  return 1;
}

/* With XOSSYS_STATS set, every two seconds the server says on standard error how many presents it made
   and how many frames the page took from the window's surface (shown, or taken while out of sight). */
static void stats(hwin *w) {
  static int on = -1, presents;
  static int32_t frames0;
  static double since;
  double now = now_ms();
  if (on < 0) on = getenv("XOSSYS_STATS") != NULL;
  if (!on) return;
  presents++;
  if (since == 0) { since = now; frames0 = ossys_surface_frames(w->surface); presents = 0; return; }
  if (now - since >= 2000) {
    int32_t frames = ossys_surface_frames(w->surface);
    fprintf(stderr, "Xossys: %.1f presents/s, %.1f frames/s taken by the page\n", presents * 1000 / (now - since), (frames - frames0) * 1000 / (now - since));
    since = now;
    frames0 = frames;
    presents = 0;
  }
}

void host_window_present(int n, const void *pixels, int stride, const int *rects, int count_) {
  hwin *w = win_of(n);
  int32_t made;
  if (!w || w->surface <= 0) return;
  made = ossys_surface_present(w->surface, pixels, stride, (const ossys_rect_t *)rects, count_);
  if (made > 0) w->presented = made;
  w->last_present = now_ms();
  stats(w);
}
