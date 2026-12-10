/* ossys/surface.h: pixel surfaces, for a program that draws its own pixels into desktop windows.
   Header only: the work is the POSIX personality's
   (packages/personalities/src/surfaces.ts), reached through imports.

       #include <ossys/surface.h>

       ossys_handle win;
       ossys_desktop_wimp_create_canvas(ossys_wimp(), "Game", 640, 480, &win, NULL);
       int32_t s = ossys_surface_create(640, 480, OSSYS_SURFACE_RGBX);
       ossys_surface_attach(win, s);
       for (;;) {
         draw(frame);                                                 // the program's own pixels
         ossys_rect_t damage[] = { { 0, 0, 640, 480 } };
         int32_t n = ossys_surface_present(s, frame, 640 * 4, damage, 1);
         ossys_surface_wait(s, n, 100);                               // paced by the screen
       }

   A surface is a block of shared memory, width by height pixels, that the page shows in the
   window it is attached to. ossys_surface_present copies the rectangles given out of the
   program's own picture into it (one copy, by the personality: the program's memory need not be
   shared, so a program without threads has surfaces too), making every pixel opaque, and
   counts a present; it never waits and makes no call. The page looks at the count each
   animation frame and shows what was damaged. ossys_surface_wait waits until the page has taken
   a present (present-complete, as a vsync is): a program that presents faster than the screen
   shows simply has frames merged, nothing queues up.

   Sizes are canvas pixels (the desktop's magnification is the page's). When the user resizes
   the window the owner hears window-resized with the new size: it makes a surface of that size,
   attaches it (the old one stops being shown) and frees the old one. Until then the old surface
   is shown clipped to the window. A window out of sight (iconised, a tab behind another, on
   another workspace) is not drawn, but its presents are taken at once, every frame: state()
   says whether it is SHOWN, for a program that would rather not draw at all meanwhile.

   A surface belongs to the thread that made it (each thread of a program is a worker of its own).
   Up to 256 at once. Closing the window lets the page forget it; ossys_surface_free lets the
   process forget it (an ended process forgets all of its own). */
#ifndef OSSYS_SURFACE_H
#define OSSYS_SURFACE_H
#include "abi.h"

/* The order of a pixel's bytes in the program's picture, four bytes to a pixel, the fourth unused:
   RGBX is red first (SDL's XBGR8888, a canvas's own ImageData order); BGRX is blue first (a 32-bit
   0x00RRGGBB word on this little-endian machine: X's depth-24 TrueColor, SDL's XRGB8888). */
enum { OSSYS_SURFACE_RGBX = 0, OSSYS_SURFACE_BGRX = 1 };
/* A frame surface: no pixels of the program's, but the window EGL draws into.
   Made with this format and attached as any other, its token is the EGLNativeWindowType given to eglCreateWindowSurface;
   eglSwapBuffers shows a frame. Its drawing buffer follows the window's size. surface_present refuses it. */
enum { OSSYS_SURFACE_FRAMES = 2 };
/* What ossys_surface_state says. */
enum { OSSYS_SURFACE_ATTACHED = 1, OSSYS_SURFACE_SHOWN = 2 };

typedef struct { int32_t x, y, w, h; } ossys_rect_t;

__attribute__((import_module("ossys"), import_name("surface_create"))) int32_t __ossys_surface_create(int32_t width, int32_t height, int32_t format);
__attribute__((import_module("ossys"), import_name("surface_present"))) int32_t __ossys_surface_present(int32_t token, const void *pixels, int32_t stride, const ossys_rect_t *rects, int32_t n);
__attribute__((import_module("ossys"), import_name("surface_wait"))) int32_t __ossys_surface_wait(int32_t token, int32_t present, int32_t timeout_ms);
__attribute__((import_module("ossys"), import_name("surface_state"))) int32_t __ossys_surface_state(int32_t token);
__attribute__((import_module("ossys"), import_name("surface_frames"))) int32_t __ossys_surface_frames(int32_t token);
__attribute__((import_module("ossys"), import_name("surface_free"))) int32_t __ossys_surface_free(int32_t token);

/* A new surface, width by height (1 to 4096 each way): its token (> 0), or a negative errno
   (-ENODEV: no screen took it, as under ?shell in Node). Its pixels start opaque black. */
static inline int32_t ossys_surface_create(int32_t width, int32_t height, int32_t format) { return __ossys_surface_create(width, height, format); }
/* Shows the surface in a canvas window (in place of any it showed before); token 0 shows none.
   The window keeps drawing commands too: what is drawn is painted over at the next present.
   0, or -1 (ossys_error() says why). */
static inline int ossys_surface_attach(ossys_handle window, int32_t token) {
  ossys_desktop_error_t error;
  return ossys_desktop_window_attach_surface(window, (uint32_t)token, &error) == 0 ? 0 : -1;
}
/* Copies the rectangles `rects` (n of them; n = 0: the whole surface) of `pixels` (the program's
   picture, `stride` bytes to a row, in the surface's coordinates and format) into the surface and
   presents them. Rectangles are clipped to the surface. The present's number (> 0), or a negative errno. */
static inline int32_t ossys_surface_present(int32_t token, const void *pixels, int32_t stride, const ossys_rect_t *rects, int32_t n) { return __ossys_surface_present(token, pixels, stride, rects, n); }
/* Waits until the page has taken present number `present` (or a later one), or has let the
   surface go (another was attached, or the window closed): 1, or 0 if timeout_ms (-1: no limit)
   ran out first, as it does for a surface not yet attached or in a browser tab out of sight (which
   draws no frames). Signals are not heard meanwhile: give a timeout. */
static inline int ossys_surface_wait(int32_t token, int32_t present, int32_t timeout_ms) { return __ossys_surface_wait(token, present, timeout_ms); }
/* OSSYS_SURFACE_ATTACHED and OSSYS_SURFACE_SHOWN as they are now, or a negative errno. */
static inline int32_t ossys_surface_state(int32_t token) { return __ossys_surface_state(token); }
/* How many frames the page has taken from the surface (a counter that only goes up). */
static inline int32_t ossys_surface_frames(int32_t token) { return __ossys_surface_frames(token); }
/* Forgets the surface here. A window showing it keeps its last picture. */
static inline void ossys_surface_free(int32_t token) { (void)__ossys_surface_free(token); }

#endif
