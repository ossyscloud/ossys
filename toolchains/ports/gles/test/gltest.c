/* OpenGL ES 2.0 through EGL on a canvas window, for tests/e2e/desktop.spec.ts and to measure
   frame rates. Built by toolchains/ports/gles/build.sh into .cache/programs/gles, shipped as /bin/posix/gltest.

     gltest                     a window "GL test", 200 by 150: a dark blue background and a red triangle in the
                                middle. The first frame is read back with glReadPixels and printed
                                ("gl center=R,G,B corner=R,G,B"), with GL's strings; the window then stays, the
                                same picture swapped once a second, until it is closed.
     gltest bench KIND W H      KIND triangle (a spinning triangle) or fill (every pixel a costly shader) in a W by
                                H window for three seconds, swap interval 1: how many frames a second were swapped
                                and shown. */
// (Built with: -Ipackages/c/include packages/c/ossys.c packages/c/wimp.c -lGLESv2 -lEGL)
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <EGL/egl.h>
#include <GLES2/gl2.h>
#include <ossys/surface.h>
#include <ossys/wimp.h>

static double now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.tv_sec * 1e3 + ts.tv_nsec / 1e6;
}

static GLuint shader(GLenum type, const char *src) {
  GLuint s = glCreateShader(type);
  glShaderSource(s, 1, &src, NULL);
  glCompileShader(s);
  GLint ok = 0;
  glGetShaderiv(s, GL_COMPILE_STATUS, &ok);
  if (!ok) {
    char log[512];
    glGetShaderInfoLog(s, sizeof(log), NULL, log);
    printf("shader failed: %s\n", log);
    exit(1);
  }
  return s;
}

static GLuint program(const char *vs, const char *fs) {
  GLuint p = glCreateProgram();
  glAttachShader(p, shader(GL_VERTEX_SHADER, vs));
  glAttachShader(p, shader(GL_FRAGMENT_SHADER, fs));
  glBindAttribLocation(p, 0, "pos");
  glLinkProgram(p);
  GLint ok = 0;
  glGetProgramiv(p, GL_LINK_STATUS, &ok);
  if (!ok) { printf("link failed\n"); exit(1); }
  glUseProgram(p);
  return p;
}

static const char *VS =
  "attribute vec2 pos;\n"
  "uniform float angle;\n"
  "void main() { float c = cos(angle), s = sin(angle); gl_Position = vec4(c * pos.x - s * pos.y, s * pos.x + c * pos.y, 0.0, 1.0); }\n";
static const char *FS_RED = "precision mediump float;\nvoid main() { gl_FragColor = vec4(1.0, 0.0, 0.0, 1.0); }\n";
static const char *FS_FILL =
  "precision highp float;\n"
  "uniform float angle;\n"
  "void main() {\n"
  "  vec2 q = gl_FragCoord.xy * 0.01; float v = 0.0;\n"
  "  for (int i = 0; i < 64; i++) v += sin(q.x * float(i) + angle) * cos(q.y + float(i));\n"
  "  gl_FragColor = vec4(fract(v), 0.5, 1.0 - fract(v), 1.0);\n"
  "}\n";

static EGLDisplay dpy;
static EGLSurface surf;
static ossys_handle win;
static int32_t frames;

/* A canvas window with a frame surface, and an OpenGL ES 2.0 context on it. */
static void setup(const char *title, int w, int h) {
  ossys_desktop_error_t error;
  if (ossys_desktop_wimp_create_canvas(ossys_wimp(), title, (uint32_t)w, (uint32_t)h, &win, &error) != 0) { printf("no window\n"); exit(1); }
  frames = ossys_surface_create(w, h, OSSYS_SURFACE_FRAMES);
  if (frames <= 0 || ossys_surface_attach(win, frames) != 0) { printf("no frame surface (%d)\n", frames); exit(1); }
  dpy = eglGetDisplay(EGL_DEFAULT_DISPLAY);
  EGLint major, minor, n;
  if (!eglInitialize(dpy, &major, &minor)) { printf("eglInitialize failed 0x%x\n", eglGetError()); exit(1); }
  const EGLint want[] = { EGL_RED_SIZE, 8, EGL_GREEN_SIZE, 8, EGL_BLUE_SIZE, 8, EGL_RENDERABLE_TYPE, EGL_OPENGL_ES2_BIT, EGL_SURFACE_TYPE, EGL_WINDOW_BIT, EGL_NONE };
  EGLConfig config;
  if (!eglChooseConfig(dpy, want, &config, 1, &n) || n < 1) { printf("no config\n"); exit(1); }
  surf = eglCreateWindowSurface(dpy, config, (EGLNativeWindowType)frames, NULL);
  const EGLint attribs[] = { EGL_CONTEXT_CLIENT_VERSION, 2, EGL_NONE };
  EGLContext ctx = eglCreateContext(dpy, config, EGL_NO_CONTEXT, attribs);
  if (!surf || !ctx || !eglMakeCurrent(dpy, surf, surf, ctx)) { printf("context failed 0x%x\n", eglGetError()); exit(1); }
  printf("egl %d.%d %s\n", major, minor, eglQueryString(dpy, EGL_VERSION));
}

static void triangle(void) {
  static const GLfloat tri[] = { -0.6f, -0.5f, 0.6f, -0.5f, 0.0f, 0.7f };
  GLuint vbo;
  glGenBuffers(1, &vbo);
  glBindBuffer(GL_ARRAY_BUFFER, vbo);
  glBufferData(GL_ARRAY_BUFFER, sizeof(tri), tri, GL_STATIC_DRAW);
  glEnableVertexAttribArray(0);
  glVertexAttribPointer(0, 2, GL_FLOAT, GL_FALSE, 0, 0);
}

static int bench(const char *kind, int w, int h) {
  int fill = strcmp(kind, "fill") == 0;
  setup("GL bench", w, h);
  GLuint p = program(VS, fill ? FS_FILL : FS_RED);
  GLint angle = glGetUniformLocation(p, "angle");
  if (fill) {
    static const GLfloat big[] = { -3.0f, -3.0f, 3.0f, -3.0f, 0.0f, 3.0f };
    GLuint vbo;
    glGenBuffers(1, &vbo);
    glBindBuffer(GL_ARRAY_BUFFER, vbo);
    glBufferData(GL_ARRAY_BUFFER, sizeof(big), big, GL_STATIC_DRAW);
    glEnableVertexAttribArray(0);
    glVertexAttribPointer(0, 2, GL_FLOAT, GL_FALSE, 0, 0);
  } else triangle();
  int32_t first = ossys_surface_frames(frames);
  int swaps = 0;
  double start = now_ms();
  while (now_ms() - start < 3000) {
    glViewport(0, 0, w, h);
    glClearColor(0.1f, 0.2f, 0.4f, 1.0f);
    glClear(GL_COLOR_BUFFER_BIT);
    glUniform1f(angle, swaps * 0.05f);
    glDrawArrays(GL_TRIANGLES, 0, 3);
    eglSwapBuffers(dpy, surf);
    swaps++;
  }
  double secs = (now_ms() - start) / 1e3;
  printf("bench %s %dx%d: %.1f swaps/s, %.1f frames shown/s\n", kind, w, h, swaps / secs, (ossys_surface_frames(frames) - first) / secs);
  fflush(stdout);
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 5 && strcmp(argv[1], "bench") == 0) return bench(argv[2], atoi(argv[3]), atoi(argv[4]));
  setup("GL test", 200, 150);
  printf("gl %s | %s | %s\n", glGetString(GL_VERSION), glGetString(GL_SHADING_LANGUAGE_VERSION), glGetString(GL_VENDOR));
  GLuint p = program(VS, FS_RED);
  glUniform1f(glGetUniformLocation(p, "angle"), 0.0f);
  triangle();
  uint32_t id;
  ossys_desktop_window_id(win, &id);
  for (int n = 0;; n++) {
    glViewport(0, 0, 200, 150);
    glClearColor(0.1f, 0.2f, 0.4f, 1.0f);
    glClear(GL_COLOR_BUFFER_BIT);
    glDrawArrays(GL_TRIANGLES, 0, 3);
    if (n == 0) {
      unsigned char c[4], k[4];
      glReadPixels(100, 60, 1, 1, GL_RGBA, GL_UNSIGNED_BYTE, c);
      glReadPixels(2, 2, 1, 1, GL_RGBA, GL_UNSIGNED_BYTE, k);
      printf("gl center=%d,%d,%d corner=%d,%d,%d error=0x%x\n", c[0], c[1], c[2], k[0], k[1], k[2], glGetError());
      fflush(stdout);
    }
    eglSwapBuffers(dpy, surf);
    /* Once a second, or when the window is closed. */
    ossys_desktop_input_event_list_t list;
    ossys_desktop_error_t error;
    ossys_release();
    if (ossys_desktop_wimp_poll_input(ossys_wimp(), 1000, 16, &list, &error) == 0)
      for (uint32_t i = 0; i < list.len; i++)
        if (list.items[i].event.target == id && list.items[i].event.kind == OSSYS_DESKTOP_EVENT_KIND_WINDOW_CLOSED) return 0;
  }
}
