/* libossysgl: desktop core-profile OpenGL, as much of it as maps onto OpenGL ES 3.0 (OSSys's GL, on WebGL 2).
 * Part of OSSys (BSD-3-Clause); what it covers and what it does not is in toolchains/ports/libgl/NOTES.md.
 *
 * A program that loads GL by name (SDL_GL_GetProcAddress, glad, a table of its own) asks this function instead:
 * it gives the translation where desktop GL and ES differ (shaders, 1D textures, BGRA uploads, pixel-unpack
 * buffers, glMapBuffer, the version strings...) and ES's own function everywhere else (eglGetProcAddress), and a
 * null pointer for what neither has (debug output, buffer storage), which such programs test for. */
#ifndef OSSYSGL_H
#define OSSYSGL_H

#ifdef __cplusplus
extern "C" {
#endif

void *ossysgl_GetProcAddress(const char *name);

#ifdef __cplusplus
}
#endif

#endif
