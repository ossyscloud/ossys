/*
  OSSys video driver for SDL2: the last hop, from an SDL window to the screen.

  Everything above this interface (displays, windows, the framebuffer, the event pump, the
  keyboard tables) is the driver's, in SDL_ossysvideo.c and SDL_ossysevents.c. Below it are two
  implementations:

    null  (SDL_ossyshop_null.c)  an off-screen buffer and no events of its own: for tests, and
                                 for programs run with SDL_VIDEODRIVER=ossys_null.
    wimp  (SDL_ossyshop_wimp.c)  the desktop: a canvas window of the Wimp for each surface,
                                 showing a pixel surface, with raw input.

  Sizes and positions are the SDL window's: its points, which are its pixels unless it is a
  high-density window (SDL_WINDOW_ALLOW_HIGHDPI, given a density above 1 by surface_create). Such a
  window has `density` pixels to each point, across and down, as SDL's own drivers on dense
  screens have it: the framebuffer, and so what surface_present is given, is in its pixels.

  Pixels handed to surface_present are SDL_PIXELFORMAT_XBGR8888: four bytes to a pixel, red,
  green, blue and one unused byte, in that order in memory (the order of a canvas's ImageData).
  The unused byte is undefined: the surface is opaque.

  This file is part of OSSys's port of SDL (toolchains/ports/sdl2), under SDL's own zlib licence.
*/
#ifndef SDL_ossyshop_h_
#define SDL_ossyshop_h_

/* (Public headers only: the tests include this file too.) */
#include "SDL_stdinc.h"
#include "SDL_rect.h"

/* A surface: what one shown SDL window is drawn into. The hop owns it. */
typedef struct OSSYS_HopSurface OSSYS_HopSurface;

typedef enum
{
    OSSYS_HOP_NONE,
    OSSYS_HOP_KEY_DOWN,    /* code, key, mods, repeat */
    OSSYS_HOP_KEY_UP,      /* code, key, mods */
    OSSYS_HOP_TEXT,        /* text: what typing produced, apart from the keys (UTF-8) */
    OSSYS_HOP_MOTION,      /* x, y: where the pointer is now, in the window's points; dx, dy: how far it moved (for relative mode) */
    OSSYS_HOP_BUTTON_DOWN, /* button, clicks, x, y */
    OSSYS_HOP_BUTTON_UP,   /* button, x, y */
    OSSYS_HOP_WHEEL,       /* dx, dy: notches; dy positive is away from the user, dx to the right */
    OSSYS_HOP_ENTER,       /* the pointer came over the surface */
    OSSYS_HOP_LEAVE,       /* and left it */
    OSSYS_HOP_FOCUS_IN,    /* the surface's window now takes typing */
    OSSYS_HOP_FOCUS_OUT,
    OSSYS_HOP_RESIZED,     /* x, y: the user made it this size (the surface is already that size) */
    OSSYS_HOP_CLOSE,       /* the user asked for the window to close: it is still there */
    OSSYS_HOP_CLOSED,      /* the window has gone (closed by the desktop): presenting does nothing */
    OSSYS_HOP_QUIT,        /* the session is ending (no surface) */
    OSSYS_HOP_DROP_FILE,   /* data: a file's path, dropped on the surface (one event a file; the last has clicks 1) */
    OSSYS_HOP_MENU_CHOICE, /* button: the entry chosen of the menu last shown (SDL_OSSYS_ShowMenu); data: what was typed in it, or NULL (no surface) */
    OSSYS_HOP_HIDDEN,      /* the surface's window cannot be seen (iconised, on another workspace, a tab behind another, the browser's tab hidden) */
    OSSYS_HOP_SHOWN,       /* and can be seen again */
    OSSYS_HOP_FULLSCREEN_ENDED /* the user took it out of full screen, or the screen would not have it: surface_fullscreen off is still to be called */
} OSSYS_HopEventKind;

/* Modifiers held, as raw input will report them. */
#define OSSYS_HOP_MOD_SHIFT 0x01
#define OSSYS_HOP_MOD_CTRL  0x02
#define OSSYS_HOP_MOD_ALT   0x04
#define OSSYS_HOP_MOD_META  0x08

typedef struct
{
    OSSYS_HopEventKind kind;
    Uint32 surface;  /* the surface's id (OSSYS_Hop.surface_id); 0 for none */
    char code[32];   /* keys: the DOM KeyboardEvent.code, the physical key ("KeyA", "ArrowLeft"); "" if not known */
    char key[32];    /* keys: the DOM KeyboardEvent.key, what it means in the layout ("a", "A", "Enter"); "" if not known */
    char text[32];   /* text: UTF-8 */
    Uint8 mods;      /* OSSYS_HOP_MOD_*: held when this happened */
    SDL_bool repeat; /* a key-down repeated by holding the key */
    int x, y;
    int button;      /* 1 left, 2 middle, 3 right, 4 back, 5 forward (SDL's numbering) */
    int clicks;      /* button-down: 2 for the second press of a double-click */
    float dx, dy;
    char *data;      /* drop-file and menu-choice: SDL_malloc'd; whoever takes the event frees it */
} OSSYS_HopEvent;

typedef struct OSSYS_Hop
{
    const char *name;
    /* Readies the hop; says the screen's size (0 if it cannot tell). 0, or -1 with SDL_SetError. */
    int (*init)(int *screen_w, int *screen_h);
    void (*quit)(void);

    /* A surface for a window of w by h points, shown at once (the wimp hop: shown with its first present, see there); resizable says
       whether the user may resize it; density is its pixels to a point (1, or what `density` said for a high-density window). NULL with SDL_SetError. */
    OSSYS_HopSurface *(*surface_create)(const char *title, int w, int h, SDL_bool resizable, float density);
    Uint32 (*surface_id)(OSSYS_HopSurface *surface);
    /* Shows `rects` (all of it if n is 0) of the pixels (w by h, pitch bytes to a row: see the top). 0, or -1 with SDL_SetError. */
    int (*surface_present)(OSSYS_HopSurface *surface, const void *pixels, int w, int h, int pitch, const SDL_Rect *rects, int n);
    /* The program made its window this size. */
    void (*surface_resize)(OSSYS_HopSurface *surface, int w, int h);
    void (*surface_set_title)(OSSYS_HopSurface *surface, const char *title);
    void (*surface_set_resizable)(OSSYS_HopSurface *surface, SDL_bool resizable);
    void (*surface_destroy)(OSSYS_HopSurface *surface);

    /* The next event, without waiting: 1, or 0 if there is none. */
    int (*events_poll)(OSSYS_HopEvent *event);
    /* Waits up to timeout_ms (-1: no limit) for an event or events_wake: 1 if one may be there, 0 if the time ran out, -1 if it cannot wait. */
    int (*events_wait)(int timeout_ms);
    /* Ends an events_wait now. Any thread may call it. */
    void (*events_wake)(void);

    /* Whether the pointer is shown over the program's surfaces. NULL if the screen cannot be told. */
    int (*cursor_visible)(SDL_bool visible);

    /* The clipboard, shared with every program: text. get returns SDL_malloc'd text ("" if none), or NULL with SDL_SetError. */
    int (*set_clipboard)(const char *text);
    char *(*get_clipboard)(void);

    /* The pointer's look over every surface: a CSS cursor name in `shape` ("" the desktop's own,
       "none" hidden), or with shape NULL a picture, w by h RGBA pixels with its hot spot. NULL if
       the screen cannot be told. */
    int (*cursor_set)(const char *shape, const Uint8 *rgba, int w, int h, int hot_x, int hot_y);
    /* Relative mode on or off: the pointer locked to `surface` (NULL: the one with the keyboard),
       motion events then carrying dx, dy. NULL if the screen has no such thing. */
    int (*relative_mode)(OSSYS_HopSurface *surface, SDL_bool on);

    /* How many of the screen's pixels there are to each of its points (1 or more), for a window made
       now with SDL_WINDOW_ALLOW_HIGHDPI. NULL if the screen has only one pixel to a point. */
    float (*density)(void);

    /* The surface fills the whole screen, without its window's furniture (on), or its window is again as it was, w by h
       (off). On with w and h 0, it takes the screen's size, which comes as OSSYS_HOP_RESIZED; else it is w by h whatever the
       screen's, shown scaled to it, its shape kept. The same asked twice is nothing. NULL if the screen has no such thing. */
    void (*surface_fullscreen)(OSSYS_HopSurface *surface, SDL_bool on, int w, int h);
} OSSYS_Hop;

extern const OSSYS_Hop OSSYS_hop_null;
extern const OSSYS_Hop OSSYS_hop_wimp;

/* For tests on the null hop: an event as if the screen had sent it, and the pixels last
   presented to a surface (NULL if there is no such surface). The surface ids count from 1. */
extern void OSSYS_NullInject(const OSSYS_HopEvent *event);
extern const Uint8 *OSSYS_NullPixels(Uint32 surface, int *w, int *h);

/* Whether the Wimp can be reached (for the "ossys" driver's bootstrap). */
extern SDL_bool OSSYS_WimpAvailable(void);

/* The Wimp hop's menu (SDL_ossys.h's SDL_OSSYS_ShowMenu, which only that hop has): shown where
   the menu button was last pressed; the choice comes back as OSSYS_HOP_MENU_CHOICE. */
struct SDL_OSSYS_MenuEntry;
extern int OSSYS_WimpShowMenu(const char *title, const struct SDL_OSSYS_MenuEntry *entries, int n);

/* The Wimp hop's OpenGL ES windows (SDL_ossysopengles.c): the surface's desktop window opened, if it
   was not yet, showing the frame surface `token` in place of pixels. 0, or -1 with SDL_SetError. */
extern int OSSYS_WimpAttachFrames(OSSYS_HopSurface *surface, Sint32 token);

/* The Wimp hop's pictures (SDL_ossys.h's SDL_OSSYS_PresentPicture): `pixels`, `w` by `h`, four bytes to a pixel, red
   first or (`bgr`) blue first, shown in place of the surface's own as the picture standing in `where` of the window,
   scaled by the desktop. 0, or -1 with SDL_SetError. */
extern int OSSYS_WimpPresentPicture(OSSYS_HopSurface *surface, const void *pixels, int w, int h, int pitch, SDL_bool bgr, const SDL_Rect *where, SDL_bool smooth);

#endif /* SDL_ossyshop_h_ */
