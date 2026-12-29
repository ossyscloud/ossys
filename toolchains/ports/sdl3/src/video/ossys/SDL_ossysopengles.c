/*
  OSSys video driver for SDL3: OpenGL ES 2.0 and 3.0 contexts (SDL_GL_*), on the Wimp hop only.

  Under it are libEGL and libGLESv2 (toolchains/ports/gles), whose work is the POSIX personality's: WebGL 2 in the
  program's own worker. A window with a context gets a frame surface (ossys/surface.h, OSSYS_SURFACE_FRAMES), which is
  its EGL window surface; the desktop's window is opened, showing it, at the first SDL_GL_SwapWindow (as a window with
  a framebuffer opens with its first frame). Its drawing buffer follows the window's size by itself, so a resize needs
  nothing here. Only OpenGL ES is offered (SDL_GL_CONTEXT_PROFILE_ES, 2.0 or 3.0): a desktop OpenGL profile fails at
  SDL_GL_CreateContext, saying so. SDL's own renderer over OpenGL ES 2 ("opengles2") is built, and is what SDL_CreateRenderer
  chooses first in a program that links libEGL and libGLESv2; in one that does not, it chooses "software".

  This file is part of OSSys's port of SDL (toolchains/ports/sdl3), under SDL's own zlib licence.
*/
#include "../../SDL_internal.h"

#if defined(SDL_VIDEO_DRIVER_OSSYS) && defined(SDL_VIDEO_OPENGL_ES2)

#include <EGL/egl.h>
#include <ossys/surface.h>

#include "SDL_ossysvideo.h"

/* Weak, so a program that links SDL but not -lEGL -lGLESv2 still links; it then has no GL. */
#pragma weak eglBindAPI
#pragma weak eglChooseConfig
#pragma weak eglCreateContext
#pragma weak eglCreateWindowSurface
#pragma weak eglDestroyContext
#pragma weak eglDestroySurface
#pragma weak eglGetCurrentContext
#pragma weak eglGetCurrentSurface
#pragma weak eglGetDisplay
#pragma weak eglGetError
#pragma weak eglGetProcAddress
#pragma weak eglInitialize
#pragma weak eglMakeCurrent
#pragma weak eglSwapBuffers
#pragma weak eglSwapInterval
#pragma weak eglTerminate

static EGLDisplay display = EGL_NO_DISPLAY;
static EGLConfig config;
static bool have_config;
static int swap_interval = 1; /* what the program last asked for */

/* The interval EGL is given: 1 whatever is asked, as the framebuffer's presents are paced by the screen whatever is asked
   (SDL_ossysvideo.c). SDL 3's renderer asks for none unless told, and with none a swap neither waits nor replaces: once three frames
   are on their way to the page the next is let go, so a program that draws a burst and stops was left showing one from
   before the last. SDL_OSSYS_PACE=0, for a program that keeps its own time, gives it what it asks. */
static int paced(void)
{
    return swap_interval != 0 || SDL_GetHintBoolean("SDL_OSSYS_PACE", true) ? 1 : 0;
}

static bool OSSYS_GLES_LoadLibrary(SDL_VideoDevice *_this, const char *path)
{
    (void)_this;
    (void)path;
    if (!eglGetDisplay) {
        return SDL_SetError("ossys: OpenGL ES is not linked into this program (link with -lGLESv2 -lEGL)");
    }
    display = eglGetDisplay(EGL_DEFAULT_DISPLAY);
    if (!eglInitialize(display, NULL, NULL)) {
        display = EGL_NO_DISPLAY;
        return SDL_SetError("ossys: OpenGL ES is not available (this browser gives no WebGL 2 to workers)");
    }
    eglBindAPI(EGL_OPENGL_ES_API);
    return true;
}

static SDL_FunctionPointer OSSYS_GLES_GetProcAddress(SDL_VideoDevice *_this, const char *proc)
{
    (void)_this;
    return (SDL_FunctionPointer)eglGetProcAddress(proc);
}

static void OSSYS_GLES_UnloadLibrary(SDL_VideoDevice *_this)
{
    (void)_this;
    if (display != EGL_NO_DISPLAY) {
        eglTerminate(display);
    }
    display = EGL_NO_DISPLAY;
    have_config = false;
}

static void OSSYS_GLES_DefaultProfileConfig(SDL_VideoDevice *_this, int *mask, int *major, int *minor)
{
    (void)_this;
    *mask = SDL_GL_CONTEXT_PROFILE_ES;
    *major = 2;
    *minor = 0;
}

/* The config the attributes ask for (the same for every window: EGL has one display). */
static bool choose_config(SDL_VideoDevice *_this)
{
    EGLint attribs[32], n = 0, found = 0;
    int major = _this->gl_config.major_version;
    attribs[n++] = EGL_RED_SIZE;
    attribs[n++] = _this->gl_config.red_size;
    attribs[n++] = EGL_GREEN_SIZE;
    attribs[n++] = _this->gl_config.green_size;
    attribs[n++] = EGL_BLUE_SIZE;
    attribs[n++] = _this->gl_config.blue_size;
    attribs[n++] = EGL_ALPHA_SIZE;
    attribs[n++] = _this->gl_config.alpha_size;
    attribs[n++] = EGL_DEPTH_SIZE;
    attribs[n++] = _this->gl_config.depth_size;
    attribs[n++] = EGL_STENCIL_SIZE;
    attribs[n++] = _this->gl_config.stencil_size;
    if (_this->gl_config.multisamplebuffers) {
        attribs[n++] = EGL_SAMPLE_BUFFERS;
        attribs[n++] = _this->gl_config.multisamplebuffers;
        attribs[n++] = EGL_SAMPLES;
        attribs[n++] = _this->gl_config.multisamplesamples;
    }
    attribs[n++] = EGL_RENDERABLE_TYPE;
    attribs[n++] = major >= 3 ? 0x40 /* EGL_OPENGL_ES3_BIT */ : EGL_OPENGL_ES2_BIT;
    attribs[n++] = EGL_SURFACE_TYPE;
    attribs[n++] = EGL_WINDOW_BIT;
    attribs[n++] = EGL_NONE;
    if (!eglChooseConfig(display, attribs, &config, 1, &found) || found < 1) {
        return SDL_SetError("ossys: no OpenGL ES config has those sizes");
    }
    have_config = true;
    return true;
}

/* The window's EGL surface (and its frame surface), made the first time. */
static EGLSurface window_surface(SDL_VideoDevice *_this, SDL_Window *window)
{
    SDL_WindowData *data = window->internal;
    int w, h;
    if (data->gl_surface) {
        return (EGLSurface)data->gl_surface;
    }
    if (!have_config && !choose_config(_this)) {
        return EGL_NO_SURFACE;
    }
    SDL_GetWindowSizeInPixels(window, &w, &h);
    data->gl_frames = ossys_surface_create(SDL_max(w, 1), SDL_max(h, 1), OSSYS_SURFACE_FRAMES);
    if (data->gl_frames <= 0) {
        SDL_SetError("ossys: no frame surface for OpenGL ES (error %d)", (int)-data->gl_frames);
        data->gl_frames = 0;
        return EGL_NO_SURFACE;
    }
    data->gl_surface = (void *)eglCreateWindowSurface(display, config, (EGLNativeWindowType)data->gl_frames, NULL);
    if (!data->gl_surface) {
        ossys_surface_free(data->gl_frames);
        data->gl_frames = 0;
        SDL_SetError("ossys: eglCreateWindowSurface failed (0x%x)", (unsigned)eglGetError());
        return EGL_NO_SURFACE;
    }
    return (EGLSurface)data->gl_surface;
}

static SDL_GLContext OSSYS_GLES_CreateContext(SDL_VideoDevice *_this, SDL_Window *window)
{
    EGLint attribs[] = { EGL_CONTEXT_CLIENT_VERSION, 2, EGL_NONE };
    EGLSurface surface;
    EGLContext context;
    int major = _this->gl_config.major_version, minor = _this->gl_config.minor_version;
    if (_this->gl_config.profile_mask != SDL_GL_CONTEXT_PROFILE_ES || major < 2 || major > 3 || (major == 3 && minor > 0)) {
        SDL_SetError("ossys: only OpenGL ES 2.0 and 3.0 are available (SDL_GL_CONTEXT_PROFILE_ES), not %s %d.%d",
                     _this->gl_config.profile_mask == SDL_GL_CONTEXT_PROFILE_ES ? "OpenGL ES" : "OpenGL", major, minor);
        return NULL;
    }
    surface = window_surface(_this, window);
    if (surface == EGL_NO_SURFACE) {
        return NULL;
    }
    attribs[1] = major;
    context = eglCreateContext(display, config, EGL_NO_CONTEXT, attribs);
    if (context == EGL_NO_CONTEXT) {
        SDL_SetError("ossys: eglCreateContext failed (0x%x)", (unsigned)eglGetError());
        return NULL;
    }
    if (!eglMakeCurrent(display, surface, surface, context)) {
        eglDestroyContext(display, context);
        SDL_SetError("ossys: eglMakeCurrent failed (0x%x)", (unsigned)eglGetError());
        return NULL;
    }
    eglSwapInterval(display, paced());
    return (SDL_GLContext)context;
}

static bool OSSYS_GLES_MakeCurrent(SDL_VideoDevice *_this, SDL_Window *window, SDL_GLContext context)
{
    EGLSurface surface;
    if (!context || !window) {
        eglMakeCurrent(display, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
        return true;
    }
    surface = window_surface(_this, window);
    if (surface == EGL_NO_SURFACE) {
        return false;
    }
    if (!eglMakeCurrent(display, surface, surface, (EGLContext)context)) {
        return SDL_SetError("ossys: eglMakeCurrent failed (0x%x)", (unsigned)eglGetError());
    }
    eglSwapInterval(display, paced());
    return true;
}

static bool OSSYS_GLES_SetSwapInterval(SDL_VideoDevice *_this, int interval)
{
    (void)_this;
    /* (Adaptive vsync, -1, is vsync here.) */
    swap_interval = interval != 0 ? 1 : 0;
    if (eglGetCurrentContext() != EGL_NO_CONTEXT) {
        eglSwapInterval(display, paced());
    }
    return true;
}

static bool OSSYS_GLES_GetSwapInterval(SDL_VideoDevice *_this, int *interval)
{
    (void)_this;
    *interval = swap_interval;
    return true;
}

static bool OSSYS_GLES_SwapWindow(SDL_VideoDevice *_this, SDL_Window *window)
{
    SDL_WindowData *data = window->internal;
    if (!data->gl_surface) {
        return SDL_SetError("ossys: the window has no OpenGL ES surface");
    }
    /* The first frame: the desktop's window opens now, showing the frame surface. */
    if (!data->gl_shown && data->surface) {
        if (OSSYS_WimpAttachFrames(data->surface, data->gl_frames) < 0) {
            return false;
        }
        data->gl_shown = true;
    }
    if (!eglSwapBuffers(display, (EGLSurface)data->gl_surface)) {
        return SDL_SetError("ossys: eglSwapBuffers failed (0x%x)", (unsigned)eglGetError());
    }
    return true;
}

static bool OSSYS_GLES_DestroyContext(SDL_VideoDevice *_this, SDL_GLContext context)
{
    (void)_this;
    if (context) {
        eglDestroyContext(display, (EGLContext)context);
    }
    return true;
}

/* The desktop's window has a new size. The drawing buffer takes it at a swap, which is a frame late for a program that draws
   once when it is told; making the surface current again takes it now (and clears the buffer, between two frames). */
void OSSYS_GLES_Resized(SDL_Window *window)
{
    SDL_WindowData *data = window->internal;
    if (data->gl_surface && eglGetCurrentSurface(EGL_DRAW) == (EGLSurface)data->gl_surface) {
        eglMakeCurrent(display, (EGLSurface)data->gl_surface, (EGLSurface)data->gl_surface, eglGetCurrentContext());
    }
}

void OSSYS_GLES_DestroyWindow(SDL_VideoDevice *_this, SDL_Window *window)
{
    SDL_WindowData *data = window->internal;
    (void)_this;
    if (!data || !data->gl_surface) {
        return;
    }
    eglDestroySurface(display, (EGLSurface)data->gl_surface);
    ossys_surface_free(data->gl_frames);
    data->gl_surface = NULL;
    data->gl_frames = 0;
    data->gl_shown = false;
}

void OSSYS_GLES_Setup(SDL_VideoDevice *device)
{
    device->GL_LoadLibrary = OSSYS_GLES_LoadLibrary;
    device->GL_GetProcAddress = OSSYS_GLES_GetProcAddress;
    device->GL_UnloadLibrary = OSSYS_GLES_UnloadLibrary;
    device->GL_CreateContext = OSSYS_GLES_CreateContext;
    device->GL_MakeCurrent = OSSYS_GLES_MakeCurrent;
    device->GL_SetSwapInterval = OSSYS_GLES_SetSwapInterval;
    device->GL_GetSwapInterval = OSSYS_GLES_GetSwapInterval;
    device->GL_SwapWindow = OSSYS_GLES_SwapWindow;
    device->GL_DestroyContext = OSSYS_GLES_DestroyContext;
    device->GL_DefaultProfileConfig = OSSYS_GLES_DefaultProfileConfig;
}

#endif /* SDL_VIDEO_DRIVER_OSSYS && SDL_VIDEO_OPENGL_ES2 */
