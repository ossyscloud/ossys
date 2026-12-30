/*
  OSSys video driver for SDL3: displays, windows, the framebuffer, the pointer and the
  clipboard. Two drivers share it, differing only in the last hop to the screen
  (SDL_ossyshop.h, which is SDL 2's driver's: toolchains/ports/sdl2):

    ossys       the desktop (the Wimp). Chosen by itself when there is a desktop.
    ossys_null  an off-screen buffer and no screen. Only when asked for, by
                SDL_VIDEO_DRIVER=ossys_null (or the hint): for tests and programs run headless.

  What a program draws goes through SDL's framebuffer (CreateWindowFramebuffer and
  UpdateWindowFramebuffer), which is where SDL's software renderer and SDL_GetWindowSurface end;
  or, on the desktop, through OpenGL ES 2.0 or 3.0 (SDL_GL_*, and SDL's "opengles2" renderer:
  SDL_ossysopengles.c). There is no desktop OpenGL, no Vulkan and no SDL GPU API.

  The screen's size is the desktop's when the hop can tell it (the Wimp's theme.desktop-width
  and -height), else SDL_OSSYS_SCREEN ("1280x800"), else 1024 by 768.

  Sizes. The desktop does at once what SDL asks, so SDL is told so at once
  (SDL_EVENT_WINDOW_RESIZED from SetWindowSize): SDL_SyncWindow has nothing to wait for. A window's
  place is the desktop's and the user's: SDL_SetWindowPosition is not supported. Full screen is as
  with SDL 2: the screen's own size, or a mode's scaled to it.

  High density. A window made with SDL_WINDOW_HIGH_PIXEL_DENSITY on a screen with more than one pixel
  to each of the desktop's (the Wimp's display.density, read as the window is made) has its size, the
  display modes and the pointer in points (the desktop's pixels), and SDL_GetWindowSizeInPixels, the
  renderer's output size and the framebuffer in pixels, density times as many. The desktop shows its
  canvas that much finer. Any other window has one pixel to a point.

  This file is part of OSSys's port of SDL (toolchains/ports/sdl3), under SDL's own zlib licence.
*/
#include "../../SDL_internal.h"

#ifdef SDL_VIDEO_DRIVER_OSSYS

#include "../../events/SDL_keyboard_c.h"
#include "../../events/SDL_mouse_c.h"
#include "../../events/SDL_windowevents_c.h"
#include "../SDL_pixels_c.h"
#include "SDL_ossysvideo.h"
#include "SDL_ossys.h"

#define OSSYS_FORMAT SDL_PIXELFORMAT_XBGR8888

/* ---- Displays ----------------------------------------------------------------------------- */

static bool OSSYS_VideoInit(SDL_VideoDevice *_this)
{
    SDL_VideoData *video = _this->internal;
    static const int sizes[][2] = { { 640, 480 }, { 800, 600 }, { 1024, 768 }, { 1280, 720 }, { 1280, 800 }, { 1280, 1024 }, { 1600, 900 }, { 1920, 1080 } };
    SDL_DisplayMode mode;
    int w = 0, h = 0;
    size_t i;

    if (video->hop->init(&w, &h) < 0) {
        return false;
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
    mode.refresh_rate = 60.0f;
    if (SDL_AddBasicVideoDisplay(&mode) == 0) {
        return false;
    }
    /* Smaller modes, for programs that ask for one to go full screen in: the desktop scales it to the
       screen (640 by 480 on one smaller than that too, a phone's). */
    for (i = 0; i < SDL_arraysize(sizes); i++) {
        if (i == 0 || (sizes[i][0] < w && sizes[i][1] < h)) {
            SDL_DisplayMode smaller = mode;
            smaller.w = sizes[i][0];
            smaller.h = sizes[i][1];
            SDL_AddFullscreenDisplayMode(_this->displays[0], &smaller);
        }
    }
    return true;
}

static void OSSYS_VideoQuit(SDL_VideoDevice *_this)
{
    SDL_VideoData *video = _this->internal;
    video->hop->quit();
    SDL_DestroyKeymap(video->keymap);
    video->keymap = NULL;
}

static bool OSSYS_SetDisplayMode(SDL_VideoDevice *_this, SDL_VideoDisplay *display, SDL_DisplayMode *mode)
{
    /* (The desktop's size is not the program's to change: a full-screen window's picture is the mode's size, scaled to the screen.) */
    (void)_this;
    (void)display;
    (void)mode;
    return true;
}

/* ---- Windows ------------------------------------------------------------------------------- */

static bool OSSYS_CreateWindow(SDL_VideoDevice *_this, SDL_Window *window, SDL_PropertiesID create_props)
{
    SDL_VideoData *video = _this->internal;
    SDL_WindowData *data = (SDL_WindowData *)SDL_calloc(1, sizeof(*data));
    (void)create_props;
    if (!data) {
        return false;
    }
    data->density = 1;
    if ((window->flags & SDL_WINDOW_HIGH_PIXEL_DENSITY) && video->hop->density) {
        data->density = video->hop->density();
    }
    window->internal = data;
    /* The surface is made when the window is shown (SDL shows it next unless it was made hidden); the
       Wimp hop opens its desktop window only with the first frame presented (SDL_ossyshop_wimp.c). */
    return true;
}

static void present_all(SDL_VideoDevice *_this, SDL_Window *window)
{
    SDL_WindowData *data = window->internal;
    if (data->surface && data->framebuffer && data->presented) {
        _this->internal->hop->surface_present(data->surface, data->framebuffer, data->fb_w, data->fb_h, data->fb_pitch, NULL, 0);
    }
}

/* A shown window that SDL has in full screen is so on the screen: at the screen's own size, or at a display mode's, scaled. */
static void fill_screen(SDL_VideoDevice *_this, SDL_Window *window)
{
    const OSSYS_Hop *hop = _this->internal->hop;
    bool mode = window->fullscreen_exclusive;
    if (window->internal->surface && hop->surface_fullscreen) {
        hop->surface_fullscreen(window->internal->surface, true, mode ? window->current_fullscreen_mode.w : 0, mode ? window->current_fullscreen_mode.h : 0);
    }
}

static void OSSYS_ShowWindow(SDL_VideoDevice *_this, SDL_Window *window)
{
    SDL_VideoData *video = _this->internal;
    SDL_WindowData *data = window->internal;
    if (data->surface) {
        return;
    }
    /* (One shown in full screen has the window it is to go back to.) */
    data->surface = video->hop->surface_create(window->title, (window->flags & SDL_WINDOW_FULLSCREEN) ? window->windowed.w : window->w, (window->flags & SDL_WINDOW_FULLSCREEN) ? window->windowed.h : window->h, (window->flags & SDL_WINDOW_RESIZABLE) != 0, data->density);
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

static void OSSYS_HideWindow(SDL_VideoDevice *_this, SDL_Window *window)
{
    SDL_WindowData *data = window->internal;
    if (!data || !data->surface) {
        return;
    }
    if (SDL_GetKeyboardFocus() == window) {
        SDL_SetKeyboardFocus(NULL);
    }
    if (SDL_GetMouseFocus() == window) {
        SDL_SetMouseFocus(NULL);
    }
    _this->internal->hop->surface_destroy(data->surface);
    data->surface = NULL;
    data->surface_id = 0;
    data->gl_shown = false; /* (shown again at the next swap, in the new window) */
}

static void OSSYS_DestroyWindow(SDL_VideoDevice *_this, SDL_Window *window)
{
    SDL_WindowData *data = window->internal;
    if (!data) {
        return;
    }
    OSSYS_HideWindow(_this, window);
#ifdef SDL_VIDEO_OPENGL_ES2
    OSSYS_GLES_DestroyWindow(_this, window);
#endif
    SDL_free(data->framebuffer);
    SDL_free(data);
    window->internal = NULL;
}

static void OSSYS_SetWindowTitle(SDL_VideoDevice *_this, SDL_Window *window)
{
    SDL_WindowData *data = window->internal;
    if (data->surface) {
        _this->internal->hop->surface_set_title(data->surface, window->title);
    }
}

static void OSSYS_SetWindowSize(SDL_VideoDevice *_this, SDL_Window *window)
{
    SDL_WindowData *data = window->internal;
    int w = window->pending.w, h = window->pending.h;
    if (data->surface) {
        _this->internal->hop->surface_resize(data->surface, w, h);
    }
    SDL_SendWindowEvent(window, SDL_EVENT_WINDOW_RESIZED, w, h);
}

/* A high-density window's pixels: density to each point, rounded as the desktop rounds its canvas. */
static void OSSYS_GetWindowSizeInPixels(SDL_VideoDevice *_this, SDL_Window *window, int *w, int *h)
{
    SDL_WindowData *data = window->internal;
    (void)_this;
    if (data && data->density > 1) {
        *w = (int)(window->w * (double)data->density + 0.5);
        *h = (int)(window->h * (double)data->density + 0.5);
    } else {
        *w = window->w;
        *h = window->h;
    }
}

static void OSSYS_SetWindowResizable(SDL_VideoDevice *_this, SDL_Window *window, bool resizable)
{
    SDL_WindowData *data = window->internal;
    if (data->surface) {
        _this->internal->hop->surface_set_resizable(data->surface, resizable);
    }
}

/* SDL sends the sizes itself going in (and the desktop the screen's own); coming out, only if it is told here. */
static SDL_FullscreenResult OSSYS_SetWindowFullscreen(SDL_VideoDevice *_this, SDL_Window *window, SDL_VideoDisplay *display, SDL_FullscreenOp op)
{
    SDL_WindowData *data = window->internal;
    const OSSYS_Hop *hop = _this->internal->hop;
    (void)display;
    if (op != SDL_FULLSCREEN_OP_LEAVE) {
        fill_screen(_this, window);
    } else if (window->flags & SDL_WINDOW_FULLSCREEN) {
        if (data->surface && hop->surface_fullscreen) {
            hop->surface_fullscreen(data->surface, false, window->windowed.w, window->windowed.h);
        }
        SDL_SendWindowEvent(window, SDL_EVENT_WINDOW_RESIZED, window->windowed.w, window->windowed.h);
    }
    return SDL_FULLSCREEN_SUCCEEDED;
}

/* ---- The framebuffer ---------------------------------------------------------------------- */

static bool OSSYS_CreateWindowFramebuffer(SDL_VideoDevice *_this, SDL_Window *window, SDL_PixelFormat *format, void **pixels, int *pitch)
{
    SDL_WindowData *data = window->internal;
    int w, h;
    SDL_GetWindowSizeInPixels(window, &w, &h);
    SDL_free(data->framebuffer);
    data->framebuffer = (Uint8 *)SDL_calloc((size_t)SDL_max(w, 1) * SDL_max(h, 1), 4);
    if (!data->framebuffer) {
        return false;
    }
    data->fb_w = w;
    data->fb_h = h;
    data->fb_pitch = w * 4;
    /* The surface follows the window's size. (The hop is told points.) */
    if (data->surface) {
        _this->internal->hop->surface_resize(data->surface, window->w, window->h);
    }
    *format = OSSYS_FORMAT;
    *pixels = data->framebuffer;
    *pitch = data->fb_pitch;
    return true;
}

static bool OSSYS_UpdateWindowFramebuffer(SDL_VideoDevice *_this, SDL_Window *window, const SDL_Rect *rects, int numrects)
{
    SDL_WindowData *data = window->internal;
    if (!data->framebuffer) {
        return SDL_SetError("ossys: the window has no framebuffer");
    }
    data->presented = true;
    if (!data->surface) {
        return true; /* (hidden: it is presented whole when it is shown) */
    }
    return _this->internal->hop->surface_present(data->surface, data->framebuffer, data->fb_w, data->fb_h, data->fb_pitch, rects, numrects) == 0;
}

static void OSSYS_DestroyWindowFramebuffer(SDL_VideoDevice *_this, SDL_Window *window)
{
    SDL_WindowData *data = window->internal;
    (void)_this;
    if (data) {
        SDL_free(data->framebuffer);
        data->framebuffer = NULL;
    }
}

/* Presents are paced by the screen whatever is asked (SDL_ossyshop_wimp.c, unless SDL_OSSYS_PACE=0): the screen shows
   no more frames than that. So a wait for every refresh is what there is, and "no wait" is taken and changes nothing,
   where refusing it would have SDL's renderer pace itself a second time with a clock. */
static bool OSSYS_SetWindowFramebufferVSync(SDL_VideoDevice *_this, SDL_Window *window, int vsync)
{
    (void)window;
    if (vsync != 0 && vsync != 1) {
        return SDL_Unsupported();
    }
    _this->internal->vsync = vsync;
    return true;
}

static bool OSSYS_GetWindowFramebufferVSync(SDL_VideoDevice *_this, SDL_Window *window, int *vsync)
{
    (void)window;
    *vsync = _this->internal->vsync;
    return true;
}

bool SDL_OSSYS_PresentPicture(SDL_Window *window, const void *pixels, int w, int h, int pitch, SDL_PixelFormat format, const SDL_Rect *where, bool smooth)
{
    SDL_VideoDevice *device = SDL_GetVideoDevice();
    SDL_WindowData *data;
    bool bgr = format == SDL_PIXELFORMAT_XRGB8888 || format == SDL_PIXELFORMAT_ARGB8888;
    SDL_Rect all;
    if (!device || !device->internal || device->internal->hop != &OSSYS_hop_wimp || !window || !window->internal) {
        return SDL_SetError("ossys: pictures need the desktop (the \"ossys\" video driver)");
    }
    data = window->internal;
    if (!SDL_GetHintBoolean("SDL_OSSYS_PICTURE", true)) {
        return SDL_SetError("ossys: pictures are turned off (SDL_OSSYS_PICTURE)");
    }
    if (!pixels || w < 1 || h < 1 || (!bgr && format != SDL_PIXELFORMAT_XBGR8888 && format != SDL_PIXELFORMAT_ABGR8888) || (where && (where->w < 1 || where->h < 1))) {
        return SDL_InvalidParamError("picture");
    }
    if (!data->surface) {
        return true; /* (hidden: nothing is shown) */
    }
    if (!where) {
        all.x = all.y = 0;
        all.w = window->w;
        all.h = window->h;
        where = &all;
    }
    /* (What SDL's own calls last drew is no longer what the window shows: it is not presented again when the window is.) */
    data->presented = false;
    return OSSYS_WimpPresentPicture(data->surface, pixels, w, h, pitch, bgr, where, smooth) == 0;
}

/* ---- The pointer ---------------------------------------------------------------------------- */
/* A cursor is a CSS cursor name (SDL's system cursors) or a picture (RGBA), which the hop shows
   over every surface. Relative mode is the hop's pointer lock. */

static const OSSYS_Hop *cursor_hop;

struct SDL_CursorData
{
    const char *shape; /* a CSS cursor name, or NULL for the picture */
    Uint8 *rgba;
    int w, h, hot_x, hot_y;
};

static SDL_Cursor *make_cursor(const char *shape, Uint8 *rgba, int w, int h, int hot_x, int hot_y)
{
    SDL_Cursor *cursor = (SDL_Cursor *)SDL_calloc(1, sizeof(*cursor));
    SDL_CursorData *data = (SDL_CursorData *)SDL_calloc(1, sizeof(*data));
    if (!cursor || !data) {
        SDL_free(cursor);
        SDL_free(data);
        SDL_free(rgba);
        return NULL;
    }
    data->shape = shape;
    data->rgba = rgba;
    data->w = w;
    data->h = h;
    data->hot_x = hot_x;
    data->hot_y = hot_y;
    cursor->internal = data;
    return cursor;
}

static SDL_Cursor *OSSYS_CreateCursor(SDL_Surface *surface, int hot_x, int hot_y)
{
    /* (ABGR8888 is red, green, blue, alpha in memory: what the screen takes.) */
    Uint8 *rgba = (Uint8 *)SDL_malloc((size_t)surface->w * surface->h * 4);
    if (!rgba) {
        return NULL;
    }
    if (!SDL_ConvertPixels(surface->w, surface->h, surface->format, surface->pixels, surface->pitch, SDL_PIXELFORMAT_ABGR8888, rgba, surface->w * 4)) {
        SDL_free(rgba);
        return NULL;
    }
    return make_cursor(NULL, rgba, surface->w, surface->h, hot_x, hot_y);
}

static SDL_Cursor *OSSYS_CreateSystemCursor(SDL_SystemCursor id)
{
    /* ("": the desktop's own pointer.) */
    static const char *const shapes[] = {
        "", "text", "wait", "crosshair", "progress", "nwse-resize", "nesw-resize", "ew-resize", "ns-resize", "move", "not-allowed", "pointer",
        "nw-resize", "n-resize", "ne-resize", "e-resize", "se-resize", "s-resize", "sw-resize", "w-resize"
    };
    SDL_COMPILE_TIME_ASSERT(shapes, SDL_arraysize(shapes) == SDL_SYSTEM_CURSOR_COUNT);
    return make_cursor((unsigned)id < SDL_arraysize(shapes) ? shapes[id] : "", NULL, 0, 0, 0, 0);
}

static bool OSSYS_ShowCursor(SDL_Cursor *cursor)
{
    SDL_CursorData *data = cursor ? cursor->internal : NULL;
    if (!cursor_hop) {
        return true;
    }
    if (!data) {
        return cursor_hop->cursor_visible ? cursor_hop->cursor_visible(false) == 0 : true;
    }
    if (cursor_hop->cursor_set) {
        return cursor_hop->cursor_set(data->shape, data->rgba, data->w, data->h, data->hot_x, data->hot_y) == 0;
    }
    return cursor_hop->cursor_visible ? cursor_hop->cursor_visible(true) == 0 : true;
}

static void OSSYS_FreeCursor(SDL_Cursor *cursor)
{
    if (cursor->internal) {
        SDL_free(cursor->internal->rgba);
        SDL_free(cursor->internal);
    }
    SDL_free(cursor);
}

static bool OSSYS_SetRelativeMouseMode(bool enabled)
{
    SDL_Window *window = SDL_GetMouseFocus() ? SDL_GetMouseFocus() : SDL_GetKeyboardFocus();
    SDL_WindowData *data = window ? window->internal : NULL;
    if (!cursor_hop || !cursor_hop->relative_mode) {
        return enabled ? SDL_Unsupported() : true;
    }
    return cursor_hop->relative_mode(data ? data->surface : NULL, enabled) == 0;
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
    SDL_SetDefaultCursor(OSSYS_CreateSystemCursor(SDL_GetDefaultSystemCursor()));
}

/* ---- The clipboard ---------------------------------------------------------------------------- */

static bool OSSYS_SetClipboardText(SDL_VideoDevice *_this, const char *text)
{
    return _this->internal->hop->set_clipboard(text) == 0;
}

static char *OSSYS_GetClipboardText(SDL_VideoDevice *_this)
{
    char *text = _this->internal->hop->get_clipboard();
    return text ? text : SDL_strdup("");
}

static bool OSSYS_HasClipboardText(SDL_VideoDevice *_this)
{
    char *text = OSSYS_GetClipboardText(_this);
    bool has = text && text[0];
    SDL_free(text);
    return has;
}

/* ---- The drivers ------------------------------------------------------------------------------ */

static bool OSSYS_VideoInitAll(SDL_VideoDevice *_this)
{
    if (!OSSYS_VideoInit(_this)) {
        return false;
    }
    init_mouse(_this->internal->hop);
    /* (One keyboard and one mouse, always there: SDL_HasKeyboard and SDL_HasMouse.) */
    SDL_AddKeyboard(SDL_DEFAULT_KEYBOARD_ID, NULL);
    SDL_AddMouse(SDL_DEFAULT_MOUSE_ID, NULL);
    return true;
}

static void OSSYS_DeleteDevice(SDL_VideoDevice *device)
{
    SDL_free(device->internal);
    SDL_free(device);
}

static SDL_VideoDevice *create(const OSSYS_Hop *hop)
{
    SDL_VideoDevice *device = (SDL_VideoDevice *)SDL_calloc(1, sizeof(*device));
    SDL_VideoData *video = (SDL_VideoData *)SDL_calloc(1, sizeof(*video));
    if (!device || !video) {
        SDL_free(device);
        SDL_free(video);
        return NULL;
    }
    video->hop = hop;
    device->internal = video;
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
    device->SetWindowFramebufferVSync = OSSYS_SetWindowFramebufferVSync;
    device->GetWindowFramebufferVSync = OSSYS_GetWindowFramebufferVSync;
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
    const char *asked = SDL_GetHint(SDL_HINT_VIDEO_DRIVER);
    if (!asked || !SDL_strstr(asked, "ossys_null")) {
        return NULL;
    }
    return create(&OSSYS_hop_null);
}

VideoBootStrap OSSYS_bootstrap = {
    "ossys", "OSSys desktop",
    OSSYS_CreateDevice,
    OSSYS_ShowMessageBox,
    false
};

VideoBootStrap OSSYS_null_bootstrap = {
    "ossys_null", "OSSys, no screen (an off-screen buffer)",
    OSSYS_CreateNullDevice,
    NULL,
    false
};

#endif /* SDL_VIDEO_DRIVER_OSSYS */
