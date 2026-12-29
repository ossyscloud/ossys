/*
  OSSys video driver for SDL2: the null hop. Each surface is an off-screen buffer that presents
  copy into; there is no screen and no events but those a test injects (OSSYS_NullInject).
  Chosen by SDL_VIDEODRIVER=ossys_null.

  This file is part of OSSys's port of SDL (toolchains/ports/sdl2), under SDL's own zlib licence.
*/
#include "../../SDL_internal.h"

#ifdef SDL_VIDEO_DRIVER_OSSYS

#include "SDL_mutex.h"
#include "SDL_ossyshop.h"

struct OSSYS_HopSurface
{
    Uint32 id;
    int w, h;
    Uint8 *pixels; /* w * h * 4, XBGR8888 */
    OSSYS_HopSurface *next;
};

#define QUEUE 256
static OSSYS_HopSurface *surfaces;
static Uint32 next_id;
static SDL_mutex *lock;
static SDL_sem *wake;
static OSSYS_HopEvent queue[QUEUE];
static int head, count;
static char *clipboard;

static int null_init(int *screen_w, int *screen_h)
{
    *screen_w = *screen_h = 0;
    lock = SDL_CreateMutex();
    wake = SDL_CreateSemaphore(0);
    if (!lock || !wake) {
        return -1;
    }
    next_id = 1;
    head = count = 0;
    return 0;
}

static void null_quit(void)
{
    while (surfaces) {
        OSSYS_HopSurface *next = surfaces->next;
        SDL_free(surfaces->pixels);
        SDL_free(surfaces);
        surfaces = next;
    }
    SDL_free(clipboard);
    clipboard = NULL;
    SDL_DestroySemaphore(wake);
    SDL_DestroyMutex(lock);
    wake = NULL;
    lock = NULL;
}

static OSSYS_HopSurface *find(Uint32 id)
{
    OSSYS_HopSurface *s;
    for (s = surfaces; s; s = s->next) {
        if (s->id == id) {
            return s;
        }
    }
    return NULL;
}

static int set_size(OSSYS_HopSurface *s, int w, int h)
{
    Uint8 *pixels = (Uint8 *)SDL_calloc((size_t)SDL_max(w, 1) * SDL_max(h, 1), 4);
    if (!pixels) {
        return SDL_OutOfMemory();
    }
    SDL_free(s->pixels);
    s->pixels = pixels;
    s->w = w;
    s->h = h;
    return 0;
}

static OSSYS_HopSurface *null_surface_create(const char *title, int w, int h, SDL_bool resizable, float density)
{
    OSSYS_HopSurface *s = (OSSYS_HopSurface *)SDL_calloc(1, sizeof(*s));
    (void)title;
    (void)density; /* (always 1: this hop has no density) */
    (void)resizable;
    if (!s) {
        SDL_OutOfMemory();
        return NULL;
    }
    if (set_size(s, w, h) < 0) {
        SDL_free(s);
        return NULL;
    }
    s->id = next_id++;
    s->next = surfaces;
    surfaces = s;
    return s;
}

static Uint32 null_surface_id(OSSYS_HopSurface *s)
{
    return s->id;
}

static int null_surface_present(OSSYS_HopSurface *s, const void *pixels, int w, int h, int pitch, const SDL_Rect *rects, int n)
{
    SDL_Rect all, bounds, r;
    int i, y;
    if (w != s->w || h != s->h) {
        if (set_size(s, w, h) < 0) {
            return -1;
        }
    }
    all.x = all.y = 0;
    all.w = w;
    all.h = h;
    bounds = all;
    if (n == 0) {
        rects = &all;
        n = 1;
    }
    for (i = 0; i < n; i++) {
        if (!SDL_IntersectRect(&rects[i], &bounds, &r)) {
            continue;
        }
        for (y = r.y; y < r.y + r.h; y++) {
            SDL_memcpy(s->pixels + ((size_t)y * w + r.x) * 4, (const Uint8 *)pixels + (size_t)y * pitch + (size_t)r.x * 4, (size_t)r.w * 4);
        }
    }
    return 0;
}

static void null_surface_resize(OSSYS_HopSurface *s, int w, int h)
{
    if (w != s->w || h != s->h) {
        set_size(s, w, h);
    }
}

static void null_surface_set_title(OSSYS_HopSurface *s, const char *title)
{
    (void)s;
    (void)title;
}

static void null_surface_set_resizable(OSSYS_HopSurface *s, SDL_bool resizable)
{
    (void)s;
    (void)resizable;
}

static void null_surface_destroy(OSSYS_HopSurface *s)
{
    OSSYS_HopSurface **p;
    for (p = &surfaces; *p; p = &(*p)->next) {
        if (*p == s) {
            *p = s->next;
            break;
        }
    }
    SDL_free(s->pixels);
    SDL_free(s);
}

static int null_events_poll(OSSYS_HopEvent *event)
{
    int got = 0;
    if (!lock) {
        return 0;
    }
    SDL_LockMutex(lock);
    if (count > 0) {
        *event = queue[head];
        head = (head + 1) % QUEUE;
        count--;
        got = 1;
    }
    SDL_UnlockMutex(lock);
    return got;
}

static int null_events_wait(int timeout_ms)
{
    int r;
    SDL_LockMutex(lock);
    r = count;
    SDL_UnlockMutex(lock);
    if (r > 0) {
        return 1;
    }
    r = timeout_ms < 0 ? SDL_SemWait(wake) : SDL_SemWaitTimeout(wake, (Uint32)timeout_ms);
    if (r == SDL_MUTEX_TIMEDOUT) {
        return 0;
    }
    return r < 0 ? -1 : 1;
}

static void null_events_wake(void)
{
    if (wake) {
        SDL_SemPost(wake);
    }
}

static int null_set_clipboard(const char *text)
{
    char *copy = SDL_strdup(text);
    if (!copy) {
        return SDL_OutOfMemory();
    }
    SDL_free(clipboard);
    clipboard = copy;
    return 0;
}

static char *null_get_clipboard(void)
{
    return SDL_strdup(clipboard ? clipboard : "");
}

void OSSYS_NullInject(const OSSYS_HopEvent *event)
{
    if (!lock) {
        return;
    }
    SDL_LockMutex(lock);
    if (count < QUEUE) {
        queue[(head + count) % QUEUE] = *event;
        count++;
    }
    SDL_UnlockMutex(lock);
    SDL_SemPost(wake);
}

const Uint8 *OSSYS_NullPixels(Uint32 surface, int *w, int *h)
{
    OSSYS_HopSurface *s = find(surface);
    if (!s) {
        return NULL;
    }
    *w = s->w;
    *h = s->h;
    return s->pixels;
}

const OSSYS_Hop OSSYS_hop_null = {
    "null",
    null_init,
    null_quit,
    null_surface_create,
    null_surface_id,
    null_surface_present,
    null_surface_resize,
    null_surface_set_title,
    null_surface_set_resizable,
    null_surface_destroy,
    null_events_poll,
    null_events_wait,
    null_events_wake,
    NULL, /* (there is no pointer to show or hide) */
    null_set_clipboard,
    null_get_clipboard,
    NULL, /* (no pointer to give a look) */
    NULL, /* (nor to lock) */
    NULL, /* (one pixel to a point) */
    NULL, /* (no screen to fill) */
};

#endif /* SDL_VIDEO_DRIVER_OSSYS */
