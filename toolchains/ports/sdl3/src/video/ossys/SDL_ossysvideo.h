/*
  OSSys video driver for SDL3: what the driver's files share.

  This file is part of OSSys's port of SDL (toolchains/ports/sdl3), under SDL's own zlib licence.
*/
#ifndef SDL_ossysvideo_h_
#define SDL_ossysvideo_h_

#include "../../SDL_internal.h"

/* (The hop's header is SDL 2's, shared: its one type SDL 3 has under another name.) */
#ifndef SDL_ENABLE_OLD_NAMES
#undef SDL_bool
#define SDL_bool bool
#endif

#include "../SDL_sysvideo.h"
#include "../../events/SDL_keymap_c.h"
#include "SDL_ossyshop.h"

struct SDL_VideoData
{
    const OSSYS_Hop *hop;
    SDL_Keymap *keymap; /* the layout as learnt (SDL_ossysevents.c); NULL until a key differs from the US layout */
    int vsync;          /* what the program last asked of the framebuffer's presents (SDL_SetWindowSurfaceVSync) */
};

struct SDL_WindowData
{
    OSSYS_HopSurface *surface; /* NULL while the window is hidden */
    Uint32 surface_id;
    float density;             /* pixels to a point: 1, or above for a high-density window (SDL_WINDOW_HIGH_PIXEL_DENSITY) */
    Uint8 *framebuffer;        /* XBGR8888, what SDL draws into */
    int fb_w, fb_h, fb_pitch;
    bool presented;            /* the program has presented a frame (until then a shown window is not opened on the desktop) */
    Sint32 gl_frames;          /* OpenGL ES (SDL_ossysopengles.c): the frame surface, 0 for none */
    void *gl_surface;          /* its EGLSurface */
    bool gl_shown;             /* it is attached to the desktop's window */
};

extern SDL_Scancode OSSYS_ScancodeFromCode(const char *code);
extern void OSSYS_PumpEvents(SDL_VideoDevice *_this);
extern int OSSYS_WaitEventTimeout(SDL_VideoDevice *_this, Sint64 timeoutNS);
extern void OSSYS_SendWakeupEvent(SDL_VideoDevice *_this, SDL_Window *window);
/* The desktop's boxes (SDL_ossysmessagebox.c). */
extern bool OSSYS_ShowMessageBox(const SDL_MessageBoxData *data, int *button);
/* OpenGL ES (SDL_ossysopengles.c), with SDL_VIDEO_OPENGL_ES2. */
extern void OSSYS_GLES_Setup(SDL_VideoDevice *device);
extern void OSSYS_GLES_DestroyWindow(SDL_VideoDevice *_this, SDL_Window *window);
extern void OSSYS_GLES_Resized(SDL_Window *window);

#endif /* SDL_ossysvideo_h_ */
