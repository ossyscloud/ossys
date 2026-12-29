/*
  OSSys video driver for SDL2: displays, windows, the framebuffer, the pointer and the
  clipboard. Two drivers share it, differing only in the last hop to the screen
  (SDL_ossyshop.h):

    ossys       the desktop (the Wimp). Chosen by itself when there is a desktop.
    ossys_null  an off-screen buffer and no screen. Only when asked for, by
                SDL_VIDEODRIVER=ossys_null (or the hint): for tests and programs run headless.

  What a program draws goes through SDL's framebuffer (CreateWindowFramebuffer and
  UpdateWindowFramebuffer), which is where SDL's software renderer and SDL_GetWindowSurface end;
  or, on the desktop, through OpenGL ES 2.0 or 3.0 (SDL_GL_*: SDL_ossysopengles.c).
  There is no desktop OpenGL and no Vulkan.

  The screen's size is the desktop's when the hop can tell it (the Wimp's theme.desktop-width
  and -height), else SDL_OSSYS_SCREEN ("1280x800"), else 1024 by 768.

  High density. A window made with SDL_WINDOW_ALLOW_HIGHDPI on a screen with more than one pixel to
  each of the desktop's (the Wimp's display.density, read as the window is made) is as SDL's own
  drivers make one on a dense screen: its size, the display modes and the pointer are in points
  (the desktop's pixels), and SDL_GetWindowSizeInPixels, the renderer's output size and the
  framebuffer (SDL_GetWindowSurface) are in pixels, density times as many. The desktop shows its
  canvas that much finer. Any other window is exactly as before: one pixel to a point.

  This file is part of OSSys's port of SDL (toolchains/ports/sdl2), under SDL's own zlib licence.
*/
#include "../../SDL_internal.h"

#ifdef SDL_VIDEO_DRIVER_OSSYS

#include "SDL_hints.h"
#include "SDL_mouse.h"
#include "SDL_video.h"
#include "../../events/SDL_keyboard_c.h"
#include "../../events/SDL_mouse_c.h"
#include "../../events/SDL_windowevents_c.h"
#include "../SDL_pixels_c.h"
#include "../SDL_sysvideo.h"
#include "SDL_ossysvideo.h"
#include "SDL_ossys.h"

#define OSSYS_FORMAT SDL_PIXELFORMAT_XBGR8888

/* ---- Displays ----------------------------------------------------------------------------- */

static int OSSYS_VideoInit(_THIS)
{
    OSSYS_VideoData *video = (OSSYS_VideoData *)_this->driverdata;
    static const int sizes[][2] = { { 640, 480 }, { 800, 600 }, { 1024, 768 }, { 1280, 720 }, { 1280, 800 }, { 1280, 1024 }, { 1600, 900 }, { 1920, 1080 } };
    SDL_DisplayMode mode;
    int w = 0, h = 0;
    size_t i;

    if (video->hop->init(&w, &h) < 0) {
        return -1;
    }
    if (w <= 0 || h <= 0) {
        const char *given = SDL_getenv("SDL_OSSYS_SCREEN");
        if (!given || SDL_sscanf(given, "%dx%d", &w, &h) != 2 || w <= 0 || h <= 0) {
            w = 1024;
            h = 768;
        }
    }
    SDL_zero(mode);
    mode.format = OSSYS_FORMAT;
    mode.w = w;
    mode.h = h;
    mode.refresh_rate = 60;
    if (SDL_AddBasicVideoDisplay(&mode) < 0) {
        return -1;
    }
    SDL_AddDisplayMode(&_this->displays[0], &mode);
    /* Smaller modes, for programs that ask for one to go full screen in: the desktop scales it to the
       screen (640 by 480 on one smaller than that too, a phone's). */
    for (i = 0; i < SDL_arraysize(sizes); i++) {
        if (i == 0 || (sizes[i][0] < w && sizes[i][1] < h)) {
            SDL_DisplayMode smaller = mode;
            smaller.w = sizes[i][0];
            smaller.h = sizes[i][1];
            SDL_AddDisplayMode(&_this->displays[0], &smaller);
        }
    }
    return 0;
}

static void OSSYS_VideoQuit(_THIS)
{
    OSSYS_VideoData *video = (OSSYS_VideoData *)_this->driverdata;
    video->hop->quit();
}

static int OSSYS_SetDisplayMode(_THIS, SDL_VideoDisplay *display, SDL_DisplayMode *mode)
{
    /* (The desktop's size is not the program's to change: a full-screen window's picture is the mode's size, scaled to the screen.) */
    (void)_this;
    (void)display;
    (void)mode;
    return 0;
}

/* ---- Windows ------------------------------------------------------------------------------- */

static int OSSYS_CreateWindow(_THIS, SDL_Window *window)
{
    OSSYS_VideoData *video = (OSSYS_VideoData *)_this->driverdata;
    OSSYS_WindowData *data = (OSSYS_WindowData *)SDL_calloc(1, sizeof(*data));
    if (!data) {
        return SDL_OutOfMemory();
    }
    data->density = 1;
    if ((window->flags & SDL_WINDOW_ALLOW_HIGHDPI) && video->hop->density) {
        data->density = video->hop->density();
    }
    window->driverdata = data;
    /* The surface is made when the window is shown (SDL shows it next unless it was made hidden); the
       Wimp hop opens its desktop window only with the first frame presented (SDL_ossyshop_wimp.c). */
    return 0;
}

static void present_all(_THIS, SDL_Window *window)
{
    OSSYS_VideoData *video = (OSSYS_VideoData *)_this->driverdata;
    OSSYS_WindowData *data = (OSSYS_WindowData *)window->driverdata;
    if (data->surface && data->framebuffer && data->presented) {
        video->hop->surface_present(data->surface, data->framebuffer, data->fb_w, data->fb_h, data->fb_pitch, NULL, 0);
    }
}

/* A shown window that SDL has in full screen is so on the screen: at the screen's own size, or at a display mode's, scaled. */
static void fill_screen(_THIS, SDL_Window *window)
{
    OSSYS_VideoData *video = (OSSYS_VideoData *)_this->driverdata;
    OSSYS_WindowData *data = (OSSYS_WindowData *)window->driverdata;
    SDL_DisplayMode mode;
    if (!data->surface || !video->hop->surface_fullscreen) {
        return;
    }
    SDL_zero(mode);
    if ((window->flags & SDL_WINDOW_FULLSCREEN_DESKTOP) != SDL_WINDOW_FULLSCREEN_DESKTOP && SDL_GetWindowDisplayMode(window, &mode) < 0) {
        mode.w = window->w;
        mode.h = window->h;
    }
    video->hop->surface_fullscreen(data->surface, SDL_TRUE, mode.w, mode.h);
}

static void OSSYS_SetWindowFullscreen(_THIS, SDL_Window *window, SDL_VideoDisplay *display, SDL_bool fullscreen)
{
    OSSYS_VideoData *video = (OSSYS_VideoData *)_this->driverdata;
    OSSYS_WindowData *data = (OSSYS_WindowData *)window->driverdata;
    (void)display;
    if (!data) {
        return;
    }
    if (fullscreen) {
        fill_screen(_this, window);
        return;
    }
    if (data->surface && video->hop->surface_fullscreen) {
        video->hop->surface_fullscreen(data->surface, SDL_FALSE, window->windowed.w, window->windowed.h);
    }
    /* (SDL leaves this to a driver that does full screen itself. The desktop says so again if the window is another size.) */
    SDL_SendWindowEvent(window, SDL_WINDOWEVENT_RESIZED, window->windowed.w, window->windowed.h);
}

static void OSSYS_ShowWindow(_THIS, SDL_Window *window)
{
    OSSYS_VideoData *video = (OSSYS_VideoData *)_this->driverdata;
    OSSYS_WindowData *data = (OSSYS_WindowData *)window->driverdata;
    if (data->surface) {
        return;
    }
    /* (One shown in full screen has the window it is to go back to.) */
    data->surface = video->hop->surface_create(window->title, (window->flags & SDL_WINDOW_FULLSCREEN) ? window->windowed.w : window->w, (window->flags & SDL_WINDOW_FULLSCREEN) ? window->windowed.h : window->h, (window->flags & SDL_WINDOW_RESIZABLE) ? SDL_TRUE : SDL_FALSE, data->density);
    if (!data->surface) {
        return;
    }
    data->surface_id = video->hop->surface_id(data->surface);
    if (window->flags & SDL_WINDOW_FULLSCREEN) {
        fill_screen(_this, window);
    }
    /* (A window shown again after it was hidden has its last frame at once; a new one waits for its first.) */
    present_all(_this, window);
    /* (A window the desktop opens takes the typing.) */
    SDL_SetKeyboardFocus(window);
}

static void OSSYS_HideWindow(_THIS, SDL_Window *window)
{
    OSSYS_VideoData *video = (OSSYS_VideoData *)_this->driverdata;
    OSSYS_WindowData *data = (OSSYS_WindowData *)window->driverdata;
    if (!data || !data->surface) {
        return;
    }
    if (SDL_GetKeyboardFocus() == window) {
        SDL_SetKeyboardFocus(NULL);
    }
    if (SDL_GetMouseFocus() == window) {
        SDL_SetMouseFocus(NULL);
    }
    video->hop->surface_destroy(data->surface);
    data->surface = NULL;
    data->surface_id = 0;
    data->gl_shown = SDL_FALSE; /* (shown again at the next swap, in the new window) */
}

static void OSSYS_DestroyWindow(_THIS, SDL_Window *window)
{
    OSSYS_WindowData *data = (OSSYS_WindowData *)window->driverdata;
    if (!data) {
        return;
    }
    OSSYS_HideWindow(_this, window);
#ifdef SDL_VIDEO_OPENGL_ES2
    OSSYS_GLES_DestroyWindow(_this, window);
#endif
    SDL_free(data->framebuffer);
    SDL_free(data);
    window->driverdata = NULL;
}

static void OSSYS_SetWindowTitle(_THIS, SDL_Window *window)
{
    OSSYS_VideoData *video = (OSSYS_VideoData *)_this->driverdata;
    OSSYS_WindowData *data = (OSSYS_WindowData *)window->driverdata;
    if (data->surface) {
        video->hop->surface_set_title(data->surface, window->title);
    }
}

static void OSSYS_SetWindowSize(_THIS, SDL_Window *window)
{
    OSSYS_VideoData *video = (OSSYS_VideoData *)_this->driverdata;
    OSSYS_WindowData *data = (OSSYS_WindowData *)window->driverdata;
    if (data->surface) {
        video->hop->surface_resize(data->surface, window->w, window->h);
    }
}

/* A high-density window's pixels: density to each point, rounded as the desktop rounds its canvas. */
static void OSSYS_GetWindowSizeInPixels(_THIS, SDL_Window *window, int *w, int *h)
{
    OSSYS_WindowData *data = (OSSYS_WindowData *)window->driverdata;
    (void)_this;
    if (data && data->density > 1) {
        *w = (int)(window->w * (double)data->density + 0.5);
        *h = (int)(window->h * (double)data->density + 0.5);
    } else {
        *w = window->w;
        *h = window->h;
    }
}

static void OSSYS_SetWindowResizable(_THIS, SDL_Window *window, SDL_bool resizable)
{
    OSSYS_VideoData *video = (OSSYS_VideoData *)_this->driverdata;
    OSSYS_WindowData *data = (OSSYS_WindowData *)window->driverdata;
    if (data->surface) {
        video->hop->surface_set_resizable(data->surface, resizable);
    }
}

/* ---- The framebuffer ---------------------------------------------------------------------- */

static int OSSYS_CreateWindowFramebuffer(_THIS, SDL_Window *window, Uint32 *format, void **pixels, int *pitch)
{
    OSSYS_VideoData *video = (OSSYS_VideoData *)_this->driverdata;
    OSSYS_WindowData *data = (OSSYS_WindowData *)window->driverdata;
    int w, h;
    SDL_GetWindowSizeInPixels(window, &w, &h);
    SDL_free(data->framebuffer);
    data->framebuffer = (Uint8 *)SDL_calloc((size_t)SDL_max(w, 1) * SDL_max(h, 1), 4);
    if (!data->framebuffer) {
        return SDL_OutOfMemory();
    }
    data->fb_w = w;
    data->fb_h = h;
    data->fb_pitch = w * 4;
    /* The surface follows: a window SDL resized (full screen, or the program's own SDL_SetWindowSize). (The hop is told points.) */
    if (data->surface) {
        video->hop->surface_resize(data->surface, window->w, window->h);
    }
    *format = OSSYS_FORMAT;
    *pixels = data->framebuffer;
    *pitch = data->fb_pitch;
    return 0;
}

static int OSSYS_UpdateWindowFramebuffer(_THIS, SDL_Window *window, const SDL_Rect *rects, int numrects)
{
    OSSYS_VideoData *video = (OSSYS_VideoData *)_this->driverdata;
    OSSYS_WindowData *data = (OSSYS_WindowData *)window->driverdata;
    if (!data->framebuffer) {
        return SDL_SetError("ossys: the window has no framebuffer");
    }
    data->presented = SDL_TRUE;
    if (!data->surface) {
        return 0; /* (hidden: it is presented whole when it is shown) */
    }
    return video->hop->surface_present(data->surface, data->framebuffer, data->fb_w, data->fb_h, data->fb_pitch, rects, numrects);
}

int SDL_OSSYS_PresentPicture(SDL_Window *window, const void *pixels, int w, int h, int pitch, Uint32 format, const SDL_Rect *where, SDL_bool smooth)
{
    SDL_VideoDevice *device = SDL_GetVideoDevice();
    OSSYS_WindowData *data = window ? (OSSYS_WindowData *)window->driverdata : NULL;
    SDL_bool bgr = format == SDL_PIXELFORMAT_XRGB8888 || format == SDL_PIXELFORMAT_ARGB8888;
    SDL_Rect all;
    if (!device || !device->driverdata || ((OSSYS_VideoData *)device->driverdata)->hop != &OSSYS_hop_wimp || !data) {
        return SDL_SetError("ossys: pictures need the desktop (the \"ossys\" video driver)");
    }
    if (!SDL_GetHintBoolean("SDL_OSSYS_PICTURE", SDL_TRUE)) {
        return SDL_SetError("ossys: pictures are turned off (SDL_OSSYS_PICTURE)");
    }
    if (!pixels || w < 1 || h < 1 || (!bgr && format != SDL_PIXELFORMAT_XBGR8888 && format != SDL_PIXELFORMAT_ABGR8888) || (where && (where->w < 1 || where->h < 1))) {
        return SDL_InvalidParamError("picture");
    }
    if (!data->surface) {
        return 0; /* (hidden: nothing is shown) */
    }
    if (!where) {
        all.x = all.y = 0;
        all.w = window->w;
        all.h = window->h;
        where = &all;
    }
    /* (What SDL's own calls last drew is no longer what the window shows: it is not presented again when the window is.) */
    data->presented = SDL_FALSE;
    return OSSYS_WimpPresentPicture(data->surface, pixels, w, h, pitch, bgr, where, smooth);
}

static void OSSYS_DestroyWindowFramebuffer(_THIS, SDL_Window *window)
{
    OSSYS_WindowData *data = (OSSYS_WindowData *)window->driverdata;
    (void)_this;
    if (data) {
        SDL_free(data->framebuffer);
        data->framebuffer = NULL;
    }
}

/* ---- The pointer ---------------------------------------------------------------------------- */
/* A cursor is a CSS cursor name (SDL's system cursors) or a picture (RGBA), which the hop shows
   over every surface. Relative mode is the hop's pointer lock. */

static const OSSYS_Hop *cursor_hop;

typedef struct
{
    const char *shape; /* a CSS cursor name, or NULL for the picture */
    Uint8 *rgba;
    int w, h, hot_x, hot_y;
} OSSYS_CursorData;

static SDL_Cursor *make_cursor(const char *shape, Uint8 *rgba, int w, int h, int hot_x, int hot_y)
{
    SDL_Cursor *cursor = (SDL_Cursor *)SDL_calloc(1, sizeof(*cursor));
    OSSYS_CursorData *data = (OSSYS_CursorData *)SDL_calloc(1, sizeof(*data));
    if (!cursor || !data) {
        SDL_free(cursor);
        SDL_free(data);
        SDL_free(rgba);
        SDL_OutOfMemory();
        return NULL;
    }
    data->shape = shape;
    data->rgba = rgba;
    data->w = w;
    data->h = h;
    data->hot_x = hot_x;
    data->hot_y = hot_y;
    cursor->driverdata = data;
    return cursor;
}

static SDL_Cursor *OSSYS_CreateCursor(SDL_Surface *surface, int hot_x, int hot_y)
{
    Uint8 *rgba;
    if (!surface) {
        return make_cursor("", NULL, 0, 0, 0, 0);
    }
    /* (ABGR8888 is red, green, blue, alpha in memory: what the screen takes.) */
    rgba = (Uint8 *)SDL_malloc((size_t)surface->w * surface->h * 4);
    if (!rgba) {
        SDL_OutOfMemory();
        return NULL;
    }
    if (SDL_ConvertPixels(surface->w, surface->h, surface->format->format, surface->pixels, surface->pitch, SDL_PIXELFORMAT_ABGR8888, rgba, surface->w * 4) < 0) {
        SDL_free(rgba);
        return NULL;
    }
    return make_cursor(NULL, rgba, surface->w, surface->h, hot_x, hot_y);
}

static SDL_Cursor *OSSYS_CreateSystemCursor(SDL_SystemCursor id)
{
    static const char *const shapes[SDL_NUM_SYSTEM_CURSORS] = {
        "", "text", "wait", "crosshair", "progress", "nwse-resize", "nesw-resize", "ew-resize", "ns-resize", "move", "not-allowed", "pointer"
    };
    return make_cursor((unsigned)id < SDL_NUM_SYSTEM_CURSORS ? shapes[id] : "", NULL, 0, 0, 0, 0);
}

static int OSSYS_ShowCursor(SDL_Cursor *cursor)
{
    OSSYS_CursorData *data = cursor ? (OSSYS_CursorData *)cursor->driverdata : NULL;
    if (!cursor_hop) {
        return 0;
    }
    if (!data) {
        return cursor_hop->cursor_visible ? cursor_hop->cursor_visible(SDL_FALSE) : 0;
    }
    if (cursor_hop->cursor_set) {
        return cursor_hop->cursor_set(data->shape, data->rgba, data->w, data->h, data->hot_x, data->hot_y);
    }
    return cursor_hop->cursor_visible ? cursor_hop->cursor_visible(SDL_TRUE) : 0;
}

static void OSSYS_FreeCursor(SDL_Cursor *cursor)
{
    OSSYS_CursorData *data = (OSSYS_CursorData *)cursor->driverdata;
    if (data) {
        SDL_free(data->rgba);
        SDL_free(data);
    }
    SDL_free(cursor);
}

static int OSSYS_SetRelativeMouseMode(SDL_bool enabled)
{
    SDL_Window *window = SDL_GetMouseFocus() ? SDL_GetMouseFocus() : SDL_GetKeyboardFocus();
    OSSYS_WindowData *data = window ? (OSSYS_WindowData *)window->driverdata : NULL;
    if (!cursor_hop || !cursor_hop->relative_mode) {
        return enabled ? SDL_Unsupported() : 0;
    }
    return cursor_hop->relative_mode(data ? data->surface : NULL, enabled);
}

static void init_mouse(const OSSYS_Hop *hop)
{
    SDL_Mouse *mouse = SDL_GetMouse();
    cursor_hop = hop;
    mouse->CreateCursor = OSSYS_CreateCursor;
    mouse->CreateSystemCursor = OSSYS_CreateSystemCursor;
    mouse->ShowCursor = OSSYS_ShowCursor;
    mouse->FreeCursor = OSSYS_FreeCursor;
    mouse->SetRelativeMouseMode = OSSYS_SetRelativeMouseMode;
    SDL_SetDefaultCursor(OSSYS_CreateCursor(NULL, 0, 0));
}

/* ---- The clipboard ---------------------------------------------------------------------------- */

static int OSSYS_SetClipboardText(_THIS, const char *text)
{
    OSSYS_VideoData *video = (OSSYS_VideoData *)_this->driverdata;
    return video->hop->set_clipboard(text);
}

static char *OSSYS_GetClipboardText(_THIS)
{
    OSSYS_VideoData *video = (OSSYS_VideoData *)_this->driverdata;
    char *text = video->hop->get_clipboard();
    return text ? text : SDL_strdup("");
}

static SDL_bool OSSYS_HasClipboardText(_THIS)
{
    char *text = OSSYS_GetClipboardText(_this);
    SDL_bool has = (text && text[0]) ? SDL_TRUE : SDL_FALSE;
    SDL_free(text);
    return has;
}

/* ---- The drivers ------------------------------------------------------------------------------ */

static int OSSYS_InitMouse(_THIS)
{
    OSSYS_VideoData *video = (OSSYS_VideoData *)_this->driverdata;
    init_mouse(video->hop);
    return 0;
}

static int OSSYS_VideoInitAll(_THIS)
{
    if (OSSYS_VideoInit(_this) < 0) {
        return -1;
    }
    return OSSYS_InitMouse(_this);
}

static void OSSYS_DeleteDevice(SDL_VideoDevice *device)
{
    SDL_free(device->driverdata);
    SDL_free(device);
}

static SDL_VideoDevice *create(const OSSYS_Hop *hop)
{
    SDL_VideoDevice *device = (SDL_VideoDevice *)SDL_calloc(1, sizeof(SDL_VideoDevice));
    OSSYS_VideoData *video = (OSSYS_VideoData *)SDL_calloc(1, sizeof(OSSYS_VideoData));
    if (!device || !video) {
        SDL_free(device);
        SDL_free(video);
        SDL_OutOfMemory();
        return NULL;
    }
    video->hop = hop;
    device->driverdata = video;
    /* A window out of sight is minimized (SDL_ossysevents.c): a fullscreen one stays so, as it is seen again as it was. */
    device->quirk_flags = VIDEO_DEVICE_QUIRK_DISABLE_UNSET_FULLSCREEN_ON_MINIMIZE;
    device->VideoInit = OSSYS_VideoInitAll;
    device->VideoQuit = OSSYS_VideoQuit;
    device->SetDisplayMode = OSSYS_SetDisplayMode;
    device->CreateSDLWindow = OSSYS_CreateWindow;
    device->ShowWindow = OSSYS_ShowWindow;
    device->HideWindow = OSSYS_HideWindow;
    device->DestroyWindow = OSSYS_DestroyWindow;
    device->SetWindowTitle = OSSYS_SetWindowTitle;
    device->SetWindowSize = OSSYS_SetWindowSize;
    device->SetWindowResizable = OSSYS_SetWindowResizable;
    device->SetWindowFullscreen = OSSYS_SetWindowFullscreen;
    device->GetWindowSizeInPixels = OSSYS_GetWindowSizeInPixels;
    device->CreateWindowFramebuffer = OSSYS_CreateWindowFramebuffer;
    device->UpdateWindowFramebuffer = OSSYS_UpdateWindowFramebuffer;
    device->DestroyWindowFramebuffer = OSSYS_DestroyWindowFramebuffer;
    device->PumpEvents = OSSYS_PumpEvents;
    device->WaitEventTimeout = OSSYS_WaitEventTimeout;
    device->SendWakeupEvent = OSSYS_SendWakeupEvent;
    device->SetClipboardText = OSSYS_SetClipboardText;
    device->GetClipboardText = OSSYS_GetClipboardText;
    device->HasClipboardText = OSSYS_HasClipboardText;
    device->free = OSSYS_DeleteDevice;
#ifdef SDL_VIDEO_OPENGL_ES2
    /* OpenGL ES, on the desktop only. */
    if (hop == &OSSYS_hop_wimp) {
        OSSYS_GLES_Setup(device);
    }
#endif
    return device;
}

static SDL_VideoDevice *OSSYS_CreateDevice(void)
{
    if (!OSSYS_WimpAvailable()) {
        SDL_SetError("ossys: no desktop");
        return NULL;
    }
    return create(&OSSYS_hop_wimp);
}

/* Only when asked for by name, as SDL's own "dummy" driver is. */
static SDL_VideoDevice *OSSYS_CreateNullDevice(void)
{
    const char *asked = SDL_GetHint(SDL_HINT_VIDEODRIVER);
    if (!asked || !SDL_strstr(asked, "ossys_null")) {
        return NULL;
    }
    return create(&OSSYS_hop_null);
}

VideoBootStrap OSSYS_bootstrap = {
    "ossys", "OSSys desktop",
    OSSYS_CreateDevice,
    NULL /* (no message boxes yet: the Wimp's boxes could carry them) */
};

VideoBootStrap OSSYS_null_bootstrap = {
    "ossys_null", "OSSys, no screen (an off-screen buffer)",
    OSSYS_CreateNullDevice,
    NULL
};

#endif /* SDL_VIDEO_DRIVER_OSSYS */
