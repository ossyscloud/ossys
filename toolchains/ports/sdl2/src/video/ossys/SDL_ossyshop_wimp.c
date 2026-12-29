/*
  OSSys video driver for SDL2: the Wimp hop. Each surface is a canvas window of the desktop
  (ossys:desktop/wimp, through the C bindings in packages/c) showing a pixel surface, with raw
  input.

  Pixels. surface_present copies the damaged rectangles of SDL's framebuffer (XBGR8888, which is
  the surface's RGBX order) into the window's pixel surface: one copy, by the POSIX personality,
  and no call. Before it does, it waits (up to PACE_MS) for the page to have taken the previous
  present, so a program that presents faster than the screen shows is paced by it and never
  tears. When SDL's framebuffer changes size (the user resized the window, or the program did),
  the next present makes a surface of the new size and attaches it in place of the old.

  Not paced. With SDL_OSSYS_PACE=0 (the environment, or the hint of that name, read as the window
  opens), a present never waits: it copies and returns, and frames presented faster than the screen
  shows are merged, the page showing the latest. For a program that keeps its own time and must not
  be held by the screen's (an emulator presenting at its machine's 70 frames a second, whose clock a
  wait of a frame would put behind). Without it, nothing changes.

  Input. Raw input with text: key-down and key-up with the DOM's code (SDL_ossysevents.c turns it
  into a scancode), modifiers on everything, text apart from keys (dead keys and input methods
  included), every movement, buttons 1 to 5 as SDL numbers them, the wheel in notches, enter and
  leave, focus in and out. Relative mode is pointer lock: the browser wants a click first, so
  when it refuses the next click in the window locks; Escape (the browser's) unlocks, and the
  next click locks again while SDL is still in relative mode. Meanwhile movements are made
  relative from the positions. Cursors are CSS cursors or pictures.

  High density. A surface made with a density above 1 (SDL_ossysvideo.c: a high-density window) is
  a canvas told so (window.set-density): the desktop shows it that much finer, and its sizes,
  positions and movements come in its pixels, which are made the window's points here (sizes
  rounded, positions down), and sizes go out in its pixels. Any other surface is untouched.

  Scaled to fit. With SDL_OSSYS_FIT=1 (the environment, or the hint of that name), a window of one
  pixel to a point is a canvas shown scaled to fit the desktop's window (window.set-fit): it keeps
  the program's size whatever the window's, and the desktop scales it, sharp, its shape kept, so a
  game of a fixed low resolution fills a window the user sizes at no cost to the program (it hears
  no resize, and positions come in its own pixels). The user may size such a window whether or not
  the program made it resizable. Without the hint, nothing changes.

  A picture. SDL_OSSYS_PresentPicture (SDL_ossys.h) shows pixels of the program's own size in place
  of the window's surface, for a program whose picture is smaller than its window and changes size
  (an emulated machine's screen modes): the canvas is fitted, takes the picture's size, and is shown
  in the shape of the rectangle of the window the program says the picture stands in
  (window.set-fit-shape, desktop 0.40.0), smoothed or sharp, scaled by the desktop at no cost to the
  program; the desktop's window keeps the user's size whatever the picture's. SDL's window keeps
  the size the program gave it: positions come back as its points, a pixel of the picture being the
  middle of its place in that rectangle. An ordinary present to the window ends it.

  Out of sight. A window the user cannot see (iconised, on another workspace, a tab behind another,
  or in a browser tab out of sight: the surface's state, which the page keeps, without SHOWN) is
  told to SDL as minimized, and as restored when it can be seen again (SDL_ossysevents.c). The
  state is looked at whenever the program looks for events; while a window is out of sight a wait
  for events ends every HIDDEN_LOOK_MS to look again, so a program paused until it is seen (DOSBox)
  hears in time. A window in sight costs a wait nothing.

  The desktop's keys. With SDL_OSSYS_CAPTURE_KEYS=1 (the environment, or the hint of that name),
  the window takes the desktop's keys while it has the keyboard (window.set-capture-keys, ADR 0125:
  F12, Ctrl-F2, Ctrl-Alt-Left and -Right go to the program; the window switcher and Shift-Ctrl-F12
  stay the desktop's), as a whole emulated machine wants. Without it, nothing changes.

  Full screen. The window's contents fill the screen (window.set-full-screen, desktop 0.43.0, ADR
  0172): with SDL's desktop form the canvas takes the screen's size, which comes as a resize; with
  a display mode it is the mode's size, scaled to the screen by the desktop. The desktop keeps the
  window as it was and gives it back. The user can always leave (Escape held for a second, or the
  desktop's mark in the corner), and the program is then taken out of SDL's full screen as if it
  had asked. While another window has the keyboard the window is a window, and a resize says so.

  The clipboard, titles, sizes, closing (asked first, as SDL expects) and focus are real. Files
  dropped on a window (the Wimp's item-drop, from a Filer viewer) become SDL_DROPFILE, one a path;
  a program may show the desktop's menu (SDL_ossys.h), whose choice comes back as an SDL event.

  Windows open with their first frame. A surface is made when SDL shows its window, but the
  desktop's window for it is opened only when the program first presents to it: a game that loads
  its data after SDL_CreateWindow is not a blank window meanwhile, and the busy dots
  last until there is something to see. Title, size, resizing, the pointer's look and relative mode
  set before then are kept and applied when it opens. A program that never presents still gets its
  window: when it waits for events with no limit (it is waiting for the user, not loading), or at
  its first look for events once OPEN_ANYWAY_MS have passed since it was shown.

  This file is part of OSSys's port of SDL (toolchains/ports/sdl2), under SDL's own zlib licence.
*/
#include "../../SDL_internal.h"

#ifdef SDL_VIDEO_DRIVER_OSSYS

#include <fcntl.h>
#include <unistd.h>

#include <ossys/abi.h>
#include <ossys/surface.h>

#include "SDL_hints.h"
#include "SDL_timer.h"
#include "SDL_ossyshop.h"
#include "SDL_ossys.h"

/* How long a present waits for the one before it to be shown (then it goes ahead: the page is behind, or the browser's tab is hidden). */
#define PACE_MS 50
/* How long a shown window may wait for its first frame before it is opened anyway (at the program's next look for events). */
#define OPEN_ANYWAY_MS 5000
/* How often a wait for events looks again whether a window out of sight can be seen (only while one cannot). */
#define HIDDEN_LOOK_MS 250

struct OSSYS_HopSurface
{
    ossys_handle window; /* the desktop's window (0: not opened yet) */
    Uint32 wid;          /* its id */
    Uint32 id;           /* the surface's own (the hop's count: a window is opened later) */
    char *title;         /* until the window is opened */
    Uint32 shown_at;     /* SDL_GetTicks when it was made */
    SDL_bool want_lock;  /* relative mode asked for before the window opened */
    int w, h;          /* the window's canvas, as last heard, in points */
    float density;     /* its pixels to a point (1 for an ordinary window) */
    int32_t pixels;    /* the pixel surface (0: none yet) */
    int32_t frames;    /* or the frame surface OpenGL ES draws into (0: none) */
    SDL_bool hidden;   /* out of sight, as last told to SDL */
    int pw, ph;        /* its size */
    int32_t presented; /* the number of its last present */
    SDL_bool gone;     /* closed by the desktop */
    SDL_bool resizable;
    SDL_bool fit;      /* shown scaled to fit its window (SDL_OSSYS_FIT, or for a picture) */
    SDL_bool picture;  /* showing a picture of the program's own size (SDL_OSSYS_PresentPicture), which pw and ph are */
    SDL_bool own_fit;  /* fitted for the picture alone */
    float own_density; /* its density before the picture, which is shown at 1 (0: it was 1) */
    SDL_bool smooth, bgr; /* the picture's smoothing, and whether its bytes are blue first */
    SDL_Rect where;    /* where in the window, in points, the picture stands */
    SDL_bool unpaced;  /* its presents never wait for the screen (SDL_OSSYS_PACE=0) */
    SDL_bool locked;   /* the pointer is locked to it */
    SDL_bool hint_fit; /* SDL_OSSYS_FIT: fitted whenever it does not fill the screen */
    SDL_bool full;     /* it fills the screen, or is to when its window opens */
    int mode_w, mode_h; /* at this size, scaled (0: the screen's own) */
    int back_w, back_h; /* and its size before, in points */
    int last_x, last_y;
    OSSYS_HopSurface *next;
};

#define QUEUE 256
static ossys_handle wimp;
static OSSYS_HopSurface *surfaces;
static Uint32 next_id = 1;
static OSSYS_HopEvent queue[QUEUE];
static int head, count;
static Uint32 focused;
static int wake_fds[2] = { -1, -1 };
static int wake_handle = -1;
/* The pointer's look over every surface: a CSS name, or a picture. */
static char cursor_shape[32];
static Uint8 *cursor_rgba;
static int cursor_w, cursor_h, cursor_hx, cursor_hy;
static SDL_bool cursor_hidden;

SDL_bool OSSYS_WimpAvailable(void)
{
    ossys_handle h;
    if (wimp) {
        return SDL_TRUE;
    }
    if (ossys_lookup(OSSYS_DESKTOP_WIMP, &h) != 0) {
        return SDL_FALSE;
    }
    ossys_drop(h);
    return SDL_TRUE;
}

static int option_number(const char *name)
{
    const char *value = NULL;
    if (ossys_desktop_wimp_get_option(wimp, name, &value) != 0 || !value) {
        return 0;
    }
    return SDL_atoi(value);
}

static int wimp_init(int *screen_w, int *screen_h)
{
    if (!wimp && ossys_lookup(OSSYS_DESKTOP_WIMP, &wimp) != 0) {
        wimp = 0;
        return SDL_SetError("ossys: no desktop (%s)", ossys_error());
    }
    /* (Read-only options the screen reports: the desktop's size in its own pixels.) */
    *screen_w = option_number("theme.desktop-width");
    *screen_h = option_number("theme.desktop-height");
    head = count = 0;
    focused = 0;
    /* A pipe that events_wake writes to, waited on together with the Wimp. */
    if (pipe2(wake_fds, O_CLOEXEC | O_NONBLOCK) == 0) {
        wake_handle = ossys_fd_handle(wake_fds[0]);
    }
    return 0;
}

static void forget_pixels(OSSYS_HopSurface *s)
{
    if (s->pixels > 0) {
        ossys_surface_free(s->pixels);
    }
    s->pixels = 0;
}

static void wimp_quit(void)
{
    while (surfaces) {
        OSSYS_HopSurface *next = surfaces->next;
        forget_pixels(surfaces);
        if (surfaces->window) {
            ossys_drop(surfaces->window);
        }
        SDL_free(surfaces->title);
        SDL_free(surfaces);
        surfaces = next;
    }
    while (count > 0) {
        SDL_free(queue[head].data);
        head = (head + 1) % QUEUE;
        count--;
    }
    if (wake_fds[0] >= 0) {
        close(wake_fds[0]);
        close(wake_fds[1]);
    }
    wake_fds[0] = wake_fds[1] = wake_handle = -1;
    SDL_free(cursor_rgba);
    cursor_rgba = NULL;
    cursor_shape[0] = '\0';
    cursor_hidden = SDL_FALSE;
    ossys_release();
    if (wimp) {
        ossys_drop(wimp);
    }
    wimp = 0;
}

/* The surface whose desktop window has this id. */
static OSSYS_HopSurface *find(Uint32 wid)
{
    OSSYS_HopSurface *s;
    for (s = surfaces; s; s = s->next) {
        if (s->window && s->wid == wid) {
            return s;
        }
    }
    return NULL;
}

/* The pointer as the program last set it, on one surface's window. */
static void apply_cursor(OSSYS_HopSurface *s)
{
    if (s->gone || !s->window) {
        return;
    }
    if (cursor_hidden) {
        ossys_desktop_window_set_pointer(s->window, "none");
    } else if (cursor_rgba) {
        ossys_desktop_pixels_t image;
        ossys_desktop_error_t error;
        image.width = (uint32_t)cursor_w;
        image.height = (uint32_t)cursor_h;
        image.data.data = cursor_rgba;
        image.data.len = (uint32_t)(cursor_w * cursor_h * 4);
        ossys_desktop_window_set_pointer_image(s->window, image, (uint32_t)cursor_hx, (uint32_t)cursor_hy, &error);
    } else {
        ossys_desktop_window_set_pointer(s->window, cursor_shape);
    }
}

/* A high-density surface's pixels as points (a position, rounded down) and a size in points as its pixels. */
static int point_of(const OSSYS_HopSurface *s, int px) { return s->density > 1 ? (int)SDL_floor(px / (double)s->density) : px; }
/* A position from the desktop, across and down, as the window's points: a picture's pixel is the middle of its place in the window. */
static int across(const OSSYS_HopSurface *s, int x) { return s->picture ? s->where.x + (int)SDL_floor((x + 0.5) * s->where.w / s->pw) : point_of(s, x); }
static int down(const OSSYS_HopSurface *s, int y) { return s->picture ? s->where.y + (int)SDL_floor((y + 0.5) * s->where.h / s->ph) : point_of(s, y); }
static int pixels_of(const OSSYS_HopSurface *s, int pt) { return s->density > 1 ? (int)(pt * (double)s->density + 0.5) : pt; }

/* The screen's pixels to each of the desktop's (display.density, "1.5"), for a high-density window made now: 1 to 8. */
static float wimp_density(void)
{
    const char *value = NULL;
    double n;
    if (ossys_desktop_wimp_get_option(wimp, "display.density", &value) != 0 || !value) {
        return 1;
    }
    n = SDL_atof(value);
    return n > 1 && n <= 8 ? (float)n : 1;
}

static OSSYS_HopSurface *wimp_surface_create(const char *title, int w, int h, SDL_bool resizable, float density)
{
    OSSYS_HopSurface *s = (OSSYS_HopSurface *)SDL_calloc(1, sizeof(*s));
    if (!s) {
        SDL_OutOfMemory();
        return NULL;
    }
    s->title = SDL_strdup(title ? title : "");
    s->id = next_id++;
    s->w = w;
    s->h = h;
    s->resizable = resizable;
    s->density = density > 1 ? density : 1;
    s->shown_at = SDL_GetTicks();
    /* (The desktop's window is opened by the first present: open_window.) */
    s->next = surfaces;
    surfaces = s;
    return s;
}

static OSSYS_HopEvent *push(OSSYS_HopEventKind kind, Uint32 surface);

/* An open window made to fill the screen, as s->full and the mode say. What the window is besides is kept by the desktop. */
static void fill_screen(OSSYS_HopSurface *s)
{
    bool ok = false;
    if (ossys_desktop_window_set_full_screen(s->window, true, &ok) != 0 || !ok) {
        push(OSSYS_HOP_FULLSCREEN_ENDED, s->id);
        return;
    }
    if (s->picture) {
        return; /* (a picture is scaled to whatever its window is) */
    }
    if (s->mode_w > 0) {
        /* (The canvas is SDL's framebuffer, a high-density window's too, whose positions are still made points here.) */
        if (s->density > 1) {
            ossys_desktop_window_set_density(s->window, 1, NULL);
        }
        s->fit = ossys_desktop_window_set_fit(s->window, true, &ok) == 0 && ok;
        s->w = s->mode_w;
        s->h = s->mode_h;
        ossys_desktop_window_set_size(s->window, (uint32_t)pixels_of(s, s->w), (uint32_t)pixels_of(s, s->h));
        /* (A low resolution keeps its sharp pixels, as set-fit has them.) */
        ossys_desktop_window_set_fit_shape(s->window, 0, 0, pixels_of(s, s->h) >= 480, &ok);
        return;
    }
    if (s->fit) {
        ossys_desktop_window_set_fit(s->window, false, &ok);
        s->fit = SDL_FALSE;
    }
    if (s->density > 1) {
        ossys_desktop_window_set_density(s->window, s->density, NULL);
    }
}

/* Opens the desktop's window for a surface, as the program has set it out so far. 0, or -1 with SDL_SetError. */
static int open_window(OSSYS_HopSurface *s)
{
    ossys_desktop_error_t error;
    if (s->window || s->gone) {
        return 0;
    }
    if (ossys_desktop_wimp_create_canvas(wimp, s->title ? s->title : "", (uint32_t)(s->full ? s->back_w : s->w), (uint32_t)(s->full ? s->back_h : s->h), &s->window, &error) != 0) {
        s->window = 0;
        return SDL_SetError("ossys: cannot make a window (%s)", ossys_error()[0] ? ossys_error() : ossys_desktop_error_name(error));
    }
    ossys_desktop_window_id(s->window, &s->wid);
    /* (Shown finer: its canvas is then its pixels, which SDL's framebuffer is too.) */
    if (s->density > 1) {
        ossys_desktop_window_set_density(s->window, s->density, NULL);
    } else if (SDL_GetHintBoolean("SDL_OSSYS_FIT", SDL_FALSE)) {
        bool fitted = false;
        s->fit = s->hint_fit = ossys_desktop_window_set_fit(s->window, true, &fitted) == 0 && fitted;
    }
    s->unpaced = !SDL_GetHintBoolean("SDL_OSSYS_PACE", SDL_TRUE);
    SDL_free(s->title);
    s->title = NULL;
    /* SDL closes a window when the program says so: the close icon asks (SDL_WINDOWEVENT_CLOSE). */
    ossys_desktop_window_set_ask_close(s->window, true);
    ossys_desktop_window_set_fixed(s->window, !s->resizable && !s->fit);
    /* Every key, button and movement, and text apart from keys. */
    ossys_desktop_window_set_input(s->window, true, true);
    if (SDL_GetHintBoolean("SDL_OSSYS_CAPTURE_KEYS", SDL_FALSE)) {
        bool taken = false;
        ossys_desktop_window_set_capture_keys(s->window, true, &taken);
    }
    apply_cursor(s);
    if (s->want_lock) {
        ossys_desktop_window_lock_pointer(s->window, true);
        s->want_lock = SDL_FALSE;
    }
    if (s->full) {
        fill_screen(s);
    }
    return 0;
}

/* Windows still waiting for their first frame, opened if the program has waited OPEN_ANYWAY_MS (or now, if `now`). */
static void open_overdue(SDL_bool now)
{
    OSSYS_HopSurface *s;
    for (s = surfaces; s; s = s->next) {
        if (!s->window && !s->gone && (now || SDL_GetTicks() - s->shown_at >= OPEN_ANYWAY_MS)) {
            open_window(s);
        }
    }
}

/* How long until the next window waiting for its first frame is to be opened anyway (-1: none waits). */
static int until_overdue(void)
{
    OSSYS_HopSurface *s;
    int soonest = -1;
    for (s = surfaces; s; s = s->next) {
        if (!s->window && !s->gone) {
            Uint32 waited = SDL_GetTicks() - s->shown_at;
            int left = waited >= OPEN_ANYWAY_MS ? 0 : (int)(OPEN_ANYWAY_MS - waited);
            if (soonest < 0 || left < soonest) {
                soonest = left;
            }
        }
    }
    return soonest;
}

static Uint32 wimp_surface_id(OSSYS_HopSurface *s)
{
    return s->id;
}

static int wimp_surface_present(OSSYS_HopSurface *s, const void *pixels, int w, int h, int pitch, const SDL_Rect *rects, int n)
{
    int32_t made;
    if (s->gone) {
        return 0;
    }
    /* The first frame: the window opens now. */
    if (!s->window && open_window(s) < 0) {
        return -1;
    }
    /* After a picture: the canvas is the window's surface again, at SDL's size for it. */
    if (s->picture) {
        bool was = false;
        ossys_desktop_window_set_fit_shape(s->window, 0, 0, false, &was);
        if (s->own_fit) {
            ossys_desktop_window_set_fit(s->window, false, &was);
            s->fit = s->own_fit = SDL_FALSE;
            ossys_desktop_window_set_fixed(s->window, !s->resizable);
        }
        if (s->own_density > 1) {
            s->density = s->own_density;
            s->own_density = 0;
            ossys_desktop_window_set_density(s->window, s->density, NULL);
        }
        ossys_desktop_window_set_size(s->window, (uint32_t)pixels_of(s, s->w), (uint32_t)pixels_of(s, s->h));
        s->picture = SDL_FALSE;
        s->pw = s->ph = 0;
        if (s->full) {
            fill_screen(s);
        }
    }
    /* SDL's framebuffer is a new size: a surface to match, shown in place of the old one. */
    if (s->pixels <= 0 || s->pw != w || s->ph != h) {
        made = ossys_surface_create(w, h, OSSYS_SURFACE_RGBX);
        if (made <= 0) {
            return SDL_SetError("ossys: no pixel surface (error %d)", (int)-made);
        }
        if (ossys_surface_attach(s->window, made) != 0) {
            ossys_surface_free(made);
            return SDL_SetError("ossys: cannot show a pixel surface (%s)", ossys_error());
        }
        forget_pixels(s);
        s->pixels = made;
        s->pw = w;
        s->ph = h;
        s->presented = 0;
        /* (A new surface is shown whole.) */
        n = 0;
    } else if (s->presented > 0 && !s->unpaced) {
        /* Paced by the screen: the present before this one is shown first (or the page is behind, and it goes ahead). */
        ossys_surface_wait(s->pixels, s->presented, PACE_MS);
    }
    /* (SDL_Rect is four ints, as ossys_rect_t is.) */
    s->presented = ossys_surface_present(s->pixels, pixels, pitch, (const ossys_rect_t *)rects, rects ? n : 0);
    if (s->presented < 0) {
        int failed = (int)-s->presented;
        s->presented = 0;
        return SDL_SetError("ossys: presenting failed (error %d)", failed);
    }
    return 0;
}

static void wimp_surface_resize(OSSYS_HopSurface *s, int w, int h)
{
    if (!s->gone && (w != s->w || h != s->h)) {
        /* (While it shows a picture, the canvas is the picture's size, not the window's; at the screen's size, that is the desktop's to give.) */
        if (s->window && !s->picture && !(s->full && s->mode_w == 0)) {
            ossys_desktop_window_set_size(s->window, (uint32_t)pixels_of(s, w), (uint32_t)pixels_of(s, h));
        }
        s->w = w;
        s->h = h;
    }
}

static void wimp_surface_fullscreen(OSSYS_HopSurface *s, SDL_bool on, int w, int h)
{
    bool ok = false;
    if (s->gone || (on ? s->full && s->mode_w == w && s->mode_h == h : !s->full)) {
        return;
    }
    if (on) {
        if (!s->full) {
            s->back_w = s->w;
            s->back_h = s->h;
        }
        s->full = SDL_TRUE;
        s->mode_w = w;
        s->mode_h = h;
        if (s->window) {
            fill_screen(s);
        }
        return;
    }
    s->full = SDL_FALSE;
    s->mode_w = s->mode_h = 0;
    s->w = s->back_w;
    s->h = s->back_h;
    if (s->window) {
        /* The desktop puts the window back. What it shows is what it showed when it opened: a picture is set out again by the next. */
        ossys_desktop_window_set_full_screen(s->window, false, &ok);
        if (s->own_density > 1) {
            s->density = s->own_density;
            s->own_density = 0;
        }
        if (s->picture) {
            s->picture = SDL_FALSE;
            s->pw = s->ph = 0;
        }
        s->own_fit = SDL_FALSE;
        s->fit = s->hint_fit;
        ossys_desktop_window_set_fit_shape(s->window, 0, 0, false, &ok);
        ossys_desktop_window_set_fit(s->window, s->fit ? true : false, &ok);
        if (s->density > 1) {
            ossys_desktop_window_set_density(s->window, s->density, NULL);
        }
        ossys_desktop_window_set_fixed(s->window, !s->resizable && !s->fit);
    }
    /* (The program gave it another size meanwhile.) */
    wimp_surface_resize(s, w, h);
}

static void wimp_surface_set_title(OSSYS_HopSurface *s, const char *title)
{
    if (!s->window) {
        SDL_free(s->title);
        s->title = SDL_strdup(title ? title : "");
    } else if (!s->gone) {
        ossys_desktop_window_set_title(s->window, title ? title : "");
    }
}

static void wimp_surface_set_resizable(OSSYS_HopSurface *s, SDL_bool resizable)
{
    s->resizable = resizable;
    if (s->window && !s->gone) {
        ossys_desktop_window_set_fixed(s->window, !resizable && !s->fit);
    }
}

static void wimp_surface_destroy(OSSYS_HopSurface *s)
{
    OSSYS_HopSurface **p;
    for (p = &surfaces; *p; p = &(*p)->next) {
        if (*p == s) {
            *p = s->next;
            break;
        }
    }
    if (focused == s->id) {
        focused = 0;
    }
    forget_pixels(s);
    /* (Letting go of the handle closes the window.) */
    if (s->window) {
        ossys_drop(s->window);
    }
    SDL_free(s->title);
    SDL_free(s);
}

/* ---- Events: raw input, made into the hop's ---------------------------------------------- */

static OSSYS_HopEvent *push(OSSYS_HopEventKind kind, Uint32 surface)
{
    OSSYS_HopEvent *e;
    if (count == QUEUE) {
        return NULL; /* (dropped: the program is not pumping) */
    }
    e = &queue[(head + count) % QUEUE];
    count++;
    SDL_zerop(e);
    e->kind = kind;
    e->surface = surface;
    return e;
}

/* The desktop's modifier bits are the hop's (shift 1, ctrl 2, alt 4, meta 8), with Caps Lock, Num Lock and AltGr above. */
static Uint8 mods_of(uint32_t modifiers)
{
    return (Uint8)(modifiers & (OSSYS_HOP_MOD_SHIFT | OSSYS_HOP_MOD_CTRL | OSSYS_HOP_MOD_ALT | OSSYS_HOP_MOD_META));
}

/* Text, in pieces that fit an event, cut between characters. */
static void push_text(Uint32 surface, const char *text)
{
    size_t len = SDL_strlen(text), at = 0;
    while (at < len) {
        size_t take = SDL_min(len - at, sizeof(((OSSYS_HopEvent *)0)->text) - 1);
        OSSYS_HopEvent *e;
        while (take > 0 && at + take < len && ((unsigned char)text[at + take] & 0xc0) == 0x80) {
            take--;
        }
        if (take == 0 || (e = push(OSSYS_HOP_TEXT, surface)) == NULL) {
            return;
        }
        SDL_memcpy(e->text, text + at, take);
        e->text[take] = '\0';
        at += take;
    }
}

/* Files dropped on a surface (an item-drop: paths, one to a line; "save:name" from a save box is
   not a file yet, and is left alone). One event a path, the last marked with clicks 1. */
static void push_drops(Uint32 surface, const char *text)
{
    OSSYS_HopEvent *last = NULL;
    while (*text) {
        const char *end = SDL_strchr(text, '\n');
        size_t len = end ? (size_t)(end - text) : SDL_strlen(text);
        if (len > 0 && text[0] == '/') {
            OSSYS_HopEvent *e = push(OSSYS_HOP_DROP_FILE, surface);
            if (!e || (e->data = SDL_malloc(len + 1)) == NULL) {
                break;
            }
            SDL_memcpy(e->data, text, len);
            e->data[len] = '\0';
            last = e;
        }
        text += len + (end ? 1 : 0);
    }
    if (last) {
        last->clicks = 1;
    }
}

int OSSYS_WimpShowMenu(const char *title, const struct SDL_OSSYS_MenuEntry *entries, int n)
{
    ossys_desktop_menu_entry_t *list;
    ossys_desktop_menu_entry_list_t all;
    int i, r;
    if (!wimp) {
        return SDL_SetError("ossys: no desktop");
    }
    if (n <= 0 || (list = SDL_calloc(n, sizeof(*list))) == NULL) {
        return n <= 0 ? SDL_SetError("ossys: an empty menu") : SDL_OutOfMemory();
    }
    for (i = 0; i < n; i++) {
        list[i].text = entries[i].text ? entries[i].text : "";
        list[i].parent = entries[i].parent;
        list[i].disabled = entries[i].disabled ? true : false;
        list[i].field.some = entries[i].field != NULL;
        list[i].field.value = entries[i].field;
        list[i].ticked = entries[i].ticked ? true : false;
        list[i].keys = "";
        list[i].separator = entries[i].separator ? true : false;
    }
    all.items = list;
    all.len = (uint32_t)n;
    r = ossys_desktop_wimp_show_menu(wimp, title ? title : "", all, NULL);
    SDL_free(list);
    return r == 0 ? 0 : SDL_SetError("ossys: the menu was refused (%s)", ossys_error());
}

static void translate(const ossys_desktop_input_event_t *in)
{
    const ossys_desktop_event_t *we = &in->event;
    OSSYS_HopSurface *s = find(we->target);
    OSSYS_HopEvent *e;
    if (we->kind == OSSYS_DESKTOP_EVENT_KIND_QUIT_REQUEST) {
        /* The session is ending. SDL cannot ask the program and wait: it agrees, and the program hears SDL_QUIT. */
        ossys_desktop_wimp_answer_quit(wimp, true);
        push(OSSYS_HOP_QUIT, 0);
        return;
    }
    if (we->kind == OSSYS_DESKTOP_EVENT_KIND_MENU_CHOICE) {
        if ((e = push(OSSYS_HOP_MENU_CHOICE, 0)) != NULL) {
            e->button = we->index;
            e->data = we->text && we->text[0] ? SDL_strdup(we->text) : NULL;
        }
        return;
    }
    if (!s) {
        return;
    }
    switch (we->kind) {
    case OSSYS_DESKTOP_EVENT_KIND_ITEM_DROP:
        push_drops(s->id, we->text ? we->text : "");
        break;
    case OSSYS_DESKTOP_EVENT_KIND_KEY_DOWN:
    case OSSYS_DESKTOP_EVENT_KIND_KEY_UP:
        if ((e = push(we->kind == OSSYS_DESKTOP_EVENT_KIND_KEY_DOWN ? OSSYS_HOP_KEY_DOWN : OSSYS_HOP_KEY_UP, s->id)) != NULL) {
            SDL_strlcpy(e->code, in->code ? in->code : "", sizeof(e->code));
            SDL_strlcpy(e->key, in->key ? in->key : "", sizeof(e->key));
            e->mods = mods_of(in->modifiers);
            e->repeat = in->repeat ? SDL_TRUE : SDL_FALSE;
        }
        break;
    case OSSYS_DESKTOP_EVENT_KIND_TEXT_INPUT:
        push_text(s->id, we->text ? we->text : "");
        break;
    case OSSYS_DESKTOP_EVENT_KIND_POINTER_MOVE:
        if ((e = push(OSSYS_HOP_MOTION, s->id)) != NULL) {
            e->x = across(s, we->x);
            e->y = down(s, we->y);
            e->mods = mods_of(in->modifiers);
            /* Locked: the movement itself. Otherwise (relative mode asked for, not yet given) made from the positions. */
            e->dx = s->locked ? (s->picture ? in->dx * s->where.w / s->pw : in->dx / s->density) : (float)(e->x - s->last_x);
            e->dy = s->locked ? (s->picture ? in->dy * s->where.h / s->ph : in->dy / s->density) : (float)(e->y - s->last_y);
        }
        s->last_x = across(s, we->x);
        s->last_y = down(s, we->y);
        break;
    case OSSYS_DESKTOP_EVENT_KIND_POINTER_DOWN:
    case OSSYS_DESKTOP_EVENT_KIND_POINTER_UP:
        if ((e = push(we->kind == OSSYS_DESKTOP_EVENT_KIND_POINTER_DOWN ? OSSYS_HOP_BUTTON_DOWN : OSSYS_HOP_BUTTON_UP, s->id)) != NULL) {
            e->x = across(s, we->x);
            e->y = down(s, we->y);
            e->mods = mods_of(in->modifiers);
            /* (Raw input numbers the buttons as SDL does: 1 left, 2 middle, 3 right, 4 back, 5 forward.) */
            e->button = we->button;
            e->clicks = we->index > 0 ? we->index : 1;
        }
        break;
    case OSSYS_DESKTOP_EVENT_KIND_WHEEL:
        if ((e = push(OSSYS_HOP_WHEEL, s->id)) != NULL) {
            e->x = across(s, we->x);
            e->y = down(s, we->y);
            e->dx = in->dx;
            e->dy = in->dy;
            e->mods = mods_of(in->modifiers);
        }
        break;
    case OSSYS_DESKTOP_EVENT_KIND_POINTER_ENTER:
        s->last_x = across(s, we->x);
        s->last_y = down(s, we->y);
        push(OSSYS_HOP_ENTER, s->id);
        break;
    case OSSYS_DESKTOP_EVENT_KIND_POINTER_LEAVE:
        push(OSSYS_HOP_LEAVE, s->id);
        break;
    case OSSYS_DESKTOP_EVENT_KIND_POINTER_LOCK:
        s->locked = we->text && SDL_strcmp(we->text, "on") == 0 ? SDL_TRUE : SDL_FALSE;
        break;
    case OSSYS_DESKTOP_EVENT_KIND_FULL_SCREEN_ENDED:
        push(OSSYS_HOP_FULLSCREEN_ENDED, s->id);
        break;
    case OSSYS_DESKTOP_EVENT_KIND_WINDOW_RESIZED:
        /* (Scaled to fit, its size is the program's: this is from before it was.) */
        if (s->fit) {
            break;
        }
        s->w = s->density > 1 ? (int)(we->x / (double)s->density + 0.5) : we->x;
        s->h = s->density > 1 ? (int)(we->y / (double)s->density + 0.5) : we->y;
        if ((e = push(OSSYS_HOP_RESIZED, s->id)) != NULL) {
            e->x = s->w;
            e->y = s->h;
        }
        break;
    case OSSYS_DESKTOP_EVENT_KIND_CLOSE_REQUEST:
        push(OSSYS_HOP_CLOSE, s->id);
        break;
    case OSSYS_DESKTOP_EVENT_KIND_WINDOW_CLOSED:
        s->gone = SDL_TRUE;
        if (focused == s->id) {
            focused = 0;
        }
        push(OSSYS_HOP_CLOSED, s->id);
        break;
    case OSSYS_DESKTOP_EVENT_KIND_WINDOW_FOCUS:
        if (focused && focused != s->id) {
            push(OSSYS_HOP_FOCUS_OUT, focused);
        }
        focused = s->id;
        push(OSSYS_HOP_FOCUS_IN, s->id);
        break;
    case OSSYS_DESKTOP_EVENT_KIND_FOCUS_OUT:
        if (focused == s->id) {
            focused = 0;
        }
        push(OSSYS_HOP_FOCUS_OUT, s->id);
        break;
    default:
        break;
    }
}

/* Whether a surface's window can be seen: the page's state of the surface shown in it (none shown yet: seen). */
static SDL_bool out_of_sight(const OSSYS_HopSurface *s)
{
    int32_t token = s->frames > 0 ? s->frames : s->pixels, state;
    if (!s->window || s->gone || token <= 0) {
        return SDL_FALSE;
    }
    state = ossys_surface_state(token);
    return state > 0 && (state & OSSYS_SURFACE_ATTACHED) && !(state & OSSYS_SURFACE_SHOWN) ? SDL_TRUE : SDL_FALSE;
}

/* Windows that went out of sight, or came back, since SDL was last told: one event each. Whether any is out of sight now. */
static SDL_bool look_shown(void)
{
    OSSYS_HopSurface *s;
    SDL_bool any = SDL_FALSE;
    for (s = surfaces; s; s = s->next) {
        SDL_bool hidden = out_of_sight(s);
        if (hidden != s->hidden && push(hidden ? OSSYS_HOP_HIDDEN : OSSYS_HOP_SHOWN, s->id)) {
            s->hidden = hidden;
        }
        any = any || s->hidden;
    }
    return any;
}

static int take(OSSYS_HopEvent *event)
{
    if (count == 0) {
        return 0;
    }
    *event = queue[head];
    head = (head + 1) % QUEUE;
    count--;
    return 1;
}

/* Everything the Wimp has, translated (up to as many as the queue has room for). */
static void gather(void)
{
    ossys_desktop_input_event_list_t list;
    uint32_t i;
    while (count < QUEUE - 16) {
        /* (What earlier calls returned is let go here: the hop copies what it keeps.) */
        ossys_release();
        if (ossys_desktop_wimp_poll_input(wimp, 0, (uint32_t)((QUEUE - 16 - count) / 4 + 1), &list, NULL) != 0 || list.len == 0) {
            break;
        }
        for (i = 0; i < list.len; i++) {
            translate(&list.items[i]);
        }
    }
}

static int wimp_events_poll(OSSYS_HopEvent *event)
{
    open_overdue(SDL_FALSE);
    look_shown();
    if (take(event)) {
        return 1;
    }
    gather();
    return take(event);
}

static int wimp_events_wait(int timeout_ms)
{
    ossys_desktop_input_event_list_t list;
    uint32_t i;
    int which;
    char drain[64];
    int overdue;
    SDL_bool looking = SDL_FALSE;
    /* A program waiting for the user with a window that has had no frame: it is not loading, so the window opens.
       Otherwise the wait ends when a window waiting for its frame is due to open anyway. */
    open_overdue(timeout_ms < 0 ? SDL_TRUE : SDL_FALSE);
    overdue = until_overdue();
    if (overdue >= 0 && (timeout_ms < 0 || overdue < timeout_ms)) {
        timeout_ms = overdue;
    }
    /* (A window out of sight is looked at again before long, to hear when it can be seen.) */
    if (look_shown() && (timeout_ms < 0 || timeout_ms > HIDDEN_LOOK_MS)) {
        timeout_ms = HIDDEN_LOOK_MS;
        looking = SDL_TRUE;
    }
    if (count > 0) {
        return 1;
    }
    if (wake_handle < 0) {
        return -1;
    }
    ossys_release();
    /* The Wimp's events and the wake pipe together: whichever answers first is the one read. */
    ossys_together_begin();
    ossys_desktop_wimp_poll_input(wimp, -1, 32, NULL, NULL);
    ossys_fs_descriptor_wait_readable((ossys_handle)wake_handle, -1, NULL, NULL);
    which = ossys_first_send(timeout_ms);
    if (which == 0 && ossys_desktop_wimp_poll_input(wimp, -1, 32, &list, NULL) == 0) {
        for (i = 0; i < list.len; i++) {
            translate(&list.items[i]);
        }
    }
    ossys_together_end();
    if (which == 1) {
        while (read(wake_fds[0], drain, sizeof(drain)) > 0) {
        }
    }
    /* (Woken only to look: SDL looks for events again, and waits on for what is left of its own time.) */
    return which < 0 && !looking ? 0 : 1;
}

static void wimp_events_wake(void)
{
    if (wake_fds[1] >= 0) {
        (void)!write(wake_fds[1], "", 1);
    }
}

/* ---- The pointer --------------------------------------------------------------------------- */

static int wimp_cursor_visible(SDL_bool visible)
{
    OSSYS_HopSurface *s;
    cursor_hidden = !visible;
    for (s = surfaces; s; s = s->next) {
        apply_cursor(s);
    }
    return 0;
}

static int wimp_cursor_set(const char *shape, const Uint8 *rgba, int w, int h, int hot_x, int hot_y)
{
    OSSYS_HopSurface *s;
    SDL_free(cursor_rgba);
    cursor_rgba = NULL;
    cursor_shape[0] = '\0';
    cursor_hidden = SDL_FALSE;
    if (shape) {
        SDL_strlcpy(cursor_shape, shape, sizeof(cursor_shape));
    } else if (rgba && w > 0 && h > 0 && w <= 128 && h <= 128) {
        cursor_rgba = (Uint8 *)SDL_malloc((size_t)w * h * 4);
        if (!cursor_rgba) {
            return SDL_OutOfMemory();
        }
        SDL_memcpy(cursor_rgba, rgba, (size_t)w * h * 4);
        cursor_w = w;
        cursor_h = h;
        cursor_hx = hot_x;
        cursor_hy = hot_y;
    }
    for (s = surfaces; s; s = s->next) {
        apply_cursor(s);
    }
    return 0;
}

static int wimp_relative_mode(OSSYS_HopSurface *surface, SDL_bool on)
{
    OSSYS_HopSurface *s;
    for (s = surfaces; s; s = s->next) {
        if (s->gone) {
            continue;
        }
        if (!s->window) {
            /* (Kept until the window opens.) */
            s->want_lock = on && s == surface ? SDL_TRUE : SDL_FALSE;
            continue;
        }
        /* Locked to the one asked for (else the one with the keyboard); every other let go. */
        if (on && (surface ? s == surface : s->id == focused)) {
            ossys_desktop_window_lock_pointer(s->window, true);
        } else if (s->locked || !on) {
            ossys_desktop_window_lock_pointer(s->window, false);
            s->locked = SDL_FALSE;
        }
    }
    return 0;
}

static int wimp_set_clipboard(const char *text)
{
    return ossys_desktop_wimp_set_clipboard(wimp, text) == 0 ? 0 : SDL_SetError("ossys: %s", ossys_error());
}

static char *wimp_get_clipboard(void)
{
    const char *text = NULL;
    if (ossys_desktop_wimp_get_clipboard(wimp, &text) != 0) {
        SDL_SetError("ossys: %s", ossys_error());
        return NULL;
    }
    return SDL_strdup(text ? text : "");
}

int OSSYS_WimpAttachFrames(OSSYS_HopSurface *s, Sint32 token)
{
    if (s->gone) {
        return 0;
    }
    if (!s->window && open_window(s) < 0) {
        return -1;
    }
    if (ossys_surface_attach(s->window, token) != 0) {
        return SDL_SetError("ossys: cannot show OpenGL ES's frames (%s)", ossys_error());
    }
    s->frames = token;
    return 0;
}

int OSSYS_WimpPresentPicture(OSSYS_HopSurface *s, const void *pixels, int w, int h, int pitch, SDL_bool bgr, const SDL_Rect *where, SDL_bool smooth)
{
    bool ok = false;
    if (s->gone) {
        return 0;
    }
    if (s->frames > 0) {
        return SDL_SetError("ossys: no picture in an OpenGL ES window");
    }
    if (!s->window && open_window(s) < 0) {
        return -1;
    }
    /* (A high-density window's canvas is one pixel to a point while it shows a picture: the desktop scales the picture
       to the screen's own pixels, and positions are mapped by `where`, in points.) */
    if (s->density > 1) {
        ossys_desktop_window_set_density(s->window, 1, NULL);
        s->own_density = s->density;
        s->density = 1;
    }
    if (!s->fit) {
        if (ossys_desktop_window_set_fit(s->window, true, &ok) != 0 || !ok) {
            return SDL_SetError("ossys: the window cannot be scaled to fit");
        }
        s->fit = s->own_fit = SDL_TRUE;
        ossys_desktop_window_set_fixed(s->window, false);
    }
    /* Its shape and look, when they change: the rectangle of the window it stands in. */
    if (!s->picture || smooth != s->smooth || SDL_memcmp(where, &s->where, sizeof(*where)) != 0) {
        if (ossys_desktop_window_set_fit_shape(s->window, (uint32_t)where->w, (uint32_t)where->h, smooth ? true : false, &ok) != 0 || !ok) {
            return SDL_SetError("ossys: the desktop shows no pictures (it is older than 0.40)");
        }
        if (!s->picture) {
            s->pw = s->ph = 0;
        }
        s->picture = SDL_TRUE;
        s->smooth = smooth;
        s->where = *where;
    }
    /* A picture of a new size: the canvas takes it (the window stays as the user has it), and a surface to match. */
    if (s->pixels <= 0 || s->pw != w || s->ph != h || s->bgr != bgr) {
        int32_t made = ossys_surface_create(w, h, bgr ? OSSYS_SURFACE_BGRX : OSSYS_SURFACE_RGBX);
        if (made <= 0) {
            return SDL_SetError("ossys: no pixel surface (error %d)", (int)-made);
        }
        ossys_desktop_window_set_size(s->window, (uint32_t)w, (uint32_t)h);
        if (ossys_surface_attach(s->window, made) != 0) {
            ossys_surface_free(made);
            return SDL_SetError("ossys: cannot show a pixel surface (%s)", ossys_error());
        }
        forget_pixels(s);
        s->pixels = made;
        s->pw = w;
        s->ph = h;
        s->bgr = bgr;
        s->presented = 0;
    } else if (s->presented > 0 && !s->unpaced) {
        ossys_surface_wait(s->pixels, s->presented, PACE_MS);
    }
    s->presented = ossys_surface_present(s->pixels, pixels, pitch, NULL, 0);
    if (s->presented < 0) {
        int failed = (int)-s->presented;
        s->presented = 0;
        return SDL_SetError("ossys: presenting failed (error %d)", failed);
    }
    return 0;
}

const OSSYS_Hop OSSYS_hop_wimp = {
    "wimp",
    wimp_init,
    wimp_quit,
    wimp_surface_create,
    wimp_surface_id,
    wimp_surface_present,
    wimp_surface_resize,
    wimp_surface_set_title,
    wimp_surface_set_resizable,
    wimp_surface_destroy,
    wimp_events_poll,
    wimp_events_wait,
    wimp_events_wake,
    wimp_cursor_visible,
    wimp_set_clipboard,
    wimp_get_clipboard,
    wimp_cursor_set,
    wimp_relative_mode,
    wimp_density,
    wimp_surface_fullscreen,
};

#endif /* SDL_VIDEO_DRIVER_OSSYS */
