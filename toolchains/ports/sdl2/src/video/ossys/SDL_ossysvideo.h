/*
  OSSys video driver for SDL2: what the driver's files share.

  This file is part of OSSys's port of SDL (toolchains/ports/sdl2), under SDL's own zlib licence.
*/
#ifndef SDL_ossysvideo_h_
#define SDL_ossysvideo_h_

#include "../../SDL_internal.h"
#include "../SDL_sysvideo.h"
#include "SDL_ossyshop.h"

typedef struct
{
    const OSSYS_Hop *hop;
} OSSYS_VideoData;

typedef struct
{
    OSSYS_HopSurface *surface; /* NULL while the window is hidden */
    Uint32 surface_id;
    float density;             /* pixels to a point: 1, or above for a high-density window (SDL_WINDOW_ALLOW_HIGHDPI) */
    Uint8 *framebuffer;        /* XBGR8888, what SDL draws into */
    int fb_w, fb_h, fb_pitch;
    SDL_bool presented;        /* the program has presented a frame (until then a shown window is not opened on the desktop) */
    Sint32 gl_frames;          /* OpenGL ES (SDL_ossysopengles.c): the frame surface, 0 for none */
    void *gl_surface;          /* its EGLSurface */
    SDL_bool gl_shown;         /* it is attached to the desktop's window */
} OSSYS_WindowData;

extern SDL_Scancode OSSYS_ScancodeFromCode(const char *code);
extern void OSSYS_PumpEvents(_THIS);
extern int OSSYS_WaitEventTimeout(_THIS, int timeout);
extern void OSSYS_SendWakeupEvent(_THIS, SDL_Window *window);
/* OpenGL ES (SDL_ossysopengles.c), with SDL_VIDEO_OPENGL_ES2. */
extern void OSSYS_GLES_Setup(SDL_VideoDevice *device);
extern void OSSYS_GLES_DestroyWindow(_THIS, SDL_Window *window);

#endif /* SDL_ossysvideo_h_ */
