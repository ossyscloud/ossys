# OpenGL ES for programs

`build.sh` (in `pnpm ports`, before `sdl2`) installs Khronos's headers and our `libGLESv2.a` and `libEGL.a`, in both
flavours:

| | headers | libraries | pkg-config |
|---|---|---|---|
| without threads | `.cache/ports/dev/include/{GLES2,GLES3,EGL,KHR}` | `.cache/ports/dev/lib/lib{GLESv2,EGL}.a` | `.cache/ports/dev/lib/pkgconfig/{glesv2,egl}.pc` |
| with threads (`-pthread`, SDL) | `.cache/ports/dev-threads/include/...` | `.cache/ports/dev-threads/lib/...` | `.cache/ports/dev-threads/lib/pkgconfig/...` |

Nothing goes in the image: GL and EGL are imports of the module `ossys_gl`, which the POSIX personality answers with
WebGL 2 in the program's own worker (`packages/personalities/src/gl.ts`), loaded only for a program that imports it.

## Linking

    ossys-cc -pthread -I.cache/ports/dev-threads/include prog.c -L.cache/ports/dev-threads/lib -lGLESv2 -lEGL

The two archives hold the same objects: name either or both, in any order. With SDL, add `-lGLESv2` after `-lSDL2`
(SDL's OpenGL ES code calls EGL), and `-I.cache/ports/dev-threads/include` beside `include/SDL2` for
`SDL_opengles2.h`. CMake's FindOpenGL: `-DOPENGL_GLES2_INCLUDE_DIR=<dev>/include -DOPENGL_gles2_LIBRARY=<dev>/lib/libGLESv2.a
-DOPENGL_EGL_INCLUDE_DIR=<dev>/include -DOPENGL_egl_LIBRARY=<dev>/lib/libEGL.a` (or `glesv2.pc` and `egl.pc`, whose
prefix is the absolute path of that directory).

## What there is

- OpenGL ES 2.0 and 3.0, every function of `GLES3/gl3.h` (which has 2.0's), and 2.0 extension names for what 3.0 has
  in its core (`glGenVertexArraysOES`, `glDrawArraysInstancedEXT`, `glMapBufferOES`...; `eglGetProcAddress` knows them
  all). Not 3.1 or 3.2 (WebGL 2 is 3.0), not desktop OpenGL. GLSL ES 1.00 and 3.00, as WebGL 2 compiles them.
- Client-side vertex and index arrays, integer names bound before being generated, uniform locations as integers
  (array elements consecutive), buffer mapping (a copy, written back at unmap), transposed matrices: all made up over
  WebGL. Queries and fences: WebGL gives their results only after a return to the event loop, which a program's worker
  never makes; a fence is signalled after `glFinish`, and a query whose result is not there reads as available, 1.
- EGL 1.5: one display, configs of 8-bit colour with or without alpha, depth 24, stencil 8 and 4x multisampling;
  window surfaces and pbuffers; swap interval 0 or 1. No pixmaps, images, syncs or shared contexts (WebGL cannot share).
- A window: `EGLNativeWindowType` is a frame surface's token (`ossys/surface.h`):

      int32_t frames = ossys_surface_create(w, h, OSSYS_SURFACE_FRAMES);
      ossys_surface_attach(window, frames);                    /* a canvas window of the Wimp */
      EGLSurface s = eglCreateWindowSurface(dpy, config, (EGLNativeWindowType)frames, NULL);

  `eglSwapBuffers` shows a frame; the drawing buffer follows the window's size at each swap (`eglQuerySurface` says
  the size it will have). `toolchains/ports/gles/test/gltest.c` is the whole of it.
- SDL: `SDL_GL_*` with `SDL_GL_CONTEXT_PROFILE_ES`, 2.0 or 3.0 (SDL's default here is ES 2.0); the window opens with
  its first `SDL_GL_SwapWindow`. `toolchains/ports/sdl2/test/gl.c`. SDL's own GLES2 renderer is not built:
  `SDL_CreateRenderer` stays software.
- A context belongs to the thread that made it.
