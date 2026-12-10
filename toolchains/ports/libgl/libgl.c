/* libossysgl: desktop core-profile OpenGL over OpenGL ES 3.0 (toolchains/ports/gles, on WebGL 2), for programs that
 * load GL by name. Part of OSSys (BSD-3-Clause). What it covers: NOTES.md beside this file.
 *
 * One context, used by one thread (as OSSys's GL is): the state kept here (texture bindings, pixel-store values,
 * pixel-unpack buffers, shader stages) is that context's. */
#include <GLES3/gl3.h>
#include <EGL/egl.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

#include "GL/ossysgl.h"

#define GL_TEXTURE_1D 0x0DE0
#define GL_TEXTURE_BINDING_1D 0x8068
#define GL_BGRA 0x80E1
#define GL_BGR 0x80E0
#define GL_UNSIGNED_INT_8_8_8_8_REV 0x8367
#define GL_UNSIGNED_INT_8_8_8_8 0x8035
#define GL_INTENSITY 0x8049
#define GL_READ_ONLY 0x88B8
#define GL_WRITE_ONLY 0x88B9
#define GL_READ_WRITE 0x88BA

/* ---------------------------------------------------------------------------------------------------------------- */
/* A growing buffer of text.                                                                                         */

typedef struct { char *p; size_t n, cap; } Text;

static void put(Text *t, const char *s, size_t n) {
  if (t->n + n + 1 > t->cap) {
    size_t cap = t->cap ? t->cap : 1024;
    while (t->n + n + 1 > cap) cap *= 2;
    char *p = realloc(t->p, cap);
    if (!p) return;
    t->p = p, t->cap = cap;
  }
  memcpy(t->p + t->n, s, n);
  t->n += n;
  t->p[t->n] = 0;
}
static void puts_(Text *t, const char *s) { put(t, s, strlen(s)); }

/* ---------------------------------------------------------------------------------------------------------------- */
/* Shaders: desktop GLSL as GLSL ES 3.00.                                                                            */

/* The stage of each shader, by name (set at glCreateShader). */
static GLenum *stages;
static GLuint nstages;

static GLuint w_glCreateShader(GLenum type) {
  GLuint s = glCreateShader(type);
  if (s >= nstages) {
    GLuint n = s + 64;
    GLenum *more = realloc(stages, n * sizeof *stages);
    if (more) {
      memset(more + nstages, 0, (n - nstages) * sizeof *more);
      stages = more, nstages = n;
    }
  }
  if (s < nstages) stages[s] = type;
  return s;
}

static int ident_start(char c) { return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_'; }
static int ident_char(char c) { return ident_start(c) || (c >= '0' && c <= '9'); }

/* The names of samplers declared one-dimensional. */
typedef struct { char name[64]; } Name;
typedef struct { Name *v; int n, cap; } Names;

static void names_add(Names *ns, const char *s, size_t n) {
  if (n >= sizeof ns->v[0].name) return;
  if (ns->n == ns->cap) {
    int cap = ns->cap ? ns->cap * 2 : 8;
    Name *v = realloc(ns->v, cap * sizeof *v);
    if (!v) return;
    ns->v = v, ns->cap = cap;
  }
  memcpy(ns->v[ns->n].name, s, n);
  ns->v[ns->n++].name[n] = 0;
}
static int names_has(const Names *ns, const char *s, size_t n) {
  for (int i = 0; i < ns->n; i++)
    if (strlen(ns->v[i].name) == n && memcmp(ns->v[i].name, s, n) == 0) return 1;
  return 0;
}

static int is(const char *s, size_t n, const char *word) { return strlen(word) == n && memcmp(s, word, n) == 0; }

/* The end of the argument starting at s (a top-level ',' or ')'), or NULL. */
static const char *arg_end(const char *s, const char *end) {
  int depth = 0;
  for (; s < end; s++) {
    if (*s == '(' || *s == '[') depth++;
    else if ((*s == ')' || *s == ']') && depth > 0) depth--;
    else if ((*s == ',' || *s == ')') && depth == 0) return s;
  }
  return NULL;
}

static void trim(const char **s, const char **e) {
  while (*s < *e && (**s == ' ' || **s == '\t' || **s == '\n' || **s == '\r')) (*s)++;
  while (*e > *s && ((*e)[-1] == ' ' || (*e)[-1] == '\t' || (*e)[-1] == '\n' || (*e)[-1] == '\r')) (*e)--;
}

/* Copies [s, end) to t, making every texture/textureLod/texelFetch... of a 1D sampler (now a 2D one of height 1) take a
 * vec2 coordinate. Recursive over the arguments, which may hold more such calls. */
static void lift_1d(Text *t, const char *s, const char *end, const Names *one_d) {
  while (s < end) {
    if (!ident_start(*s)) { put(t, s, 1); s++; continue; }
    const char *w = s;
    while (s < end && ident_char(*s)) s++;
    size_t n = (size_t)(s - w);
    put(t, w, n);
    int fetch = is(w, n, "texelFetch");
    if (!(is(w, n, "texture") || is(w, n, "textureLod") || is(w, n, "textureOffset") || fetch)) continue;
    const char *p = s;
    while (p < end && (*p == ' ' || *p == '\t')) p++;
    if (p >= end || *p != '(') continue;
    const char *a1 = p + 1, *e1 = arg_end(a1, end);
    if (!e1 || *e1 != ',') continue;
    const char *a2 = e1 + 1, *e2 = arg_end(a2, end);
    if (!e2) continue;
    const char *ts = a1, *te = e1;
    trim(&ts, &te);
    if (!names_has(one_d, ts, (size_t)(te - ts))) continue;
    put(t, p, (size_t)(a2 - p));  /* "(sampler," */
    puts_(t, fetch ? " ivec2(" : " vec2(");
    lift_1d(t, a2, e2, one_d);
    puts_(t, fetch ? ", 0)" : ", 0.5)");
    s = e2;
  }
}

/* desktop GLSL (any version) as GLSL ES 3.00. Returns a malloc'd string. */
static char *translate_glsl(const char *src, GLenum stage) {
  Text out = {0}, body = {0};
  Names one_d = {0};
  int version = 110;
  int frag = stage == GL_FRAGMENT_SHADER;
  int frag_color = 0, frag_data = 0; /* (a bit per gl_FragData index) */

  /* Pass 1: line by line; #version and #extension go, identifiers are renamed for 1.x shaders. */
  const char *s = src;
  while (*s) {
    const char *line = s;
    while (*s && *s != '\n') s++;
    const char *eol = s;
    if (*s) s++;
    const char *p = line;
    while (p < eol && (*p == ' ' || *p == '\t')) p++;
    if (p < eol && *p == '#') {
      const char *d = p + 1;
      while (d < eol && (*d == ' ' || *d == '\t')) d++;
      if (eol - d >= 7 && memcmp(d, "version", 7) == 0) {
        version = atoi(d + 7);
        continue;
      }
      if (eol - d >= 9 && memcmp(d, "extension", 9) == 0) continue; /* desktop extensions: ES has these in its core, or not at all */
    }
    /* Identifiers. */
    for (const char *c = line; c < eol;) {
      if (c[0] == '/' && c + 1 < eol && c[1] == '/') { put(&body, c, (size_t)(eol - c)); break; }
      if (c[0] >= '0' && c[0] <= '9') {
        const char *n0 = c;
        while (c < eol && (ident_char(*c) || *c == '.')) c++;
        put(&body, n0, (size_t)(c - n0));
        continue;
      }
      if (!ident_start(*c)) { put(&body, c, 1); c++; continue; }
      const char *w = c;
      while (c < eol && ident_char(*c)) c++;
      size_t n = (size_t)(c - w);
      const char *rep = NULL;
      if (is(w, n, "sampler1D")) rep = "sampler2D";
      else if (is(w, n, "isampler1D")) rep = "isampler2D";
      else if (is(w, n, "usampler1D")) rep = "usampler2D";
      else if (is(w, n, "sampler1DShadow")) rep = "sampler2DShadow";
      if (rep) {
        puts_(&body, rep);
        /* The names declared, up to the ';'. */
        for (const char *q = c; q < eol && *q != ';';) {
          if (ident_start(*q)) {
            const char *v = q;
            while (q < eol && ident_char(*q)) q++;
            names_add(&one_d, v, (size_t)(q - v));
          } else if (*q == '[') {
            while (q < eol && *q != ']') q++;
          } else q++;
        }
        continue;
      }
      if (is(w, n, "texture1D") || is(w, n, "texture2D") || is(w, n, "textureCube") || is(w, n, "shadow2D") || is(w, n, "texture3D"))
        rep = "texture";
      else if (is(w, n, "texture1DLod") || is(w, n, "texture2DLod") || is(w, n, "textureCubeLod") || is(w, n, "texture3DLod"))
        rep = "textureLod";
      else if (is(w, n, "texture2DProj") || is(w, n, "texture1DProj")) rep = "textureProj";
      else if (version < 130 && is(w, n, "attribute")) rep = frag ? "in" : "in";
      else if (version < 130 && is(w, n, "varying")) rep = frag ? "in" : "out";
      else if (frag && is(w, n, "gl_FragColor")) rep = "ossys_FragColor", frag_color = 1;
      else if (frag && is(w, n, "gl_FragData")) {
        const char *q = c;
        while (q < eol && *q == ' ') q++;
        if (q + 2 < eol && *q == '[' && q[1] >= '0' && q[1] <= '7' && q[2] == ']') {
          char name[24] = "ossys_FragData_0";
          name[15] = q[1];
          frag_data |= 1 << (q[1] - '0');
          puts_(&body, name);
          c = q + 3;
          continue;
        }
      }
      /* Names GLSL ES 3.00 reserves that a 1.x shader may use for its own. */
      else if (version < 130 && (is(w, n, "texture") || is(w, n, "in") || is(w, n, "out") || is(w, n, "sample") || is(w, n, "flat") ||
                                  is(w, n, "smooth") || is(w, n, "layout") || is(w, n, "uint") || is(w, n, "switch")))
        puts_(&body, "ossys_");
      if (rep) puts_(&body, rep);
      else put(&body, w, n);
    }
    puts_(&body, "\n");
  }

  /* The header: GLSL ES 3.00, high precision (WebGL 2 always has it), and the fragment outputs of 1.x shaders. */
  puts_(&out, "#version 300 es\nprecision highp float;\nprecision highp int;\n");
  static const char *const samplers[] = {"sampler2D", "sampler3D", "samplerCube", "sampler2DShadow", "samplerCubeShadow",
                                         "sampler2DArray", "sampler2DArrayShadow", "isampler2D", "isampler3D", "isamplerCube",
                                         "isampler2DArray", "usampler2D", "usampler3D", "usamplerCube", "usampler2DArray"};
  for (size_t i = 0; i < sizeof samplers / sizeof *samplers; i++) {
    puts_(&out, "precision highp ");
    puts_(&out, samplers[i]);
    puts_(&out, ";\n");
  }
  if (frag_color) puts_(&out, "out vec4 ossys_FragColor;\n");
  for (int i = 0; i < 8; i++)
    if (frag_data & (1 << i)) {
      char decl[64] = "layout(location = 0) out vec4 ossys_FragData_0;\n";
      decl[18] = (char)('0' + i);
      decl[45] = (char)('0' + i);
      puts_(&out, decl);
    }

  /* Pass 2: 1D samplers' coordinates. */
  if (body.p) {
    if (one_d.n) lift_1d(&out, body.p, body.p + body.n, &one_d);
    else put(&out, body.p, body.n);
  }
  free(body.p);
  free(one_d.v);
  return out.p;
}

static void w_glShaderSource(GLuint shader, GLsizei count, const GLchar *const *string, const GLint *length) {
  Text all = {0};
  for (GLsizei i = 0; i < count; i++) {
    if (!string[i]) continue;
    put(&all, string[i], length && length[i] >= 0 ? (size_t)length[i] : strlen(string[i]));
  }
  if (!all.p) { glShaderSource(shader, count, string, length); return; }
  char *es = translate_glsl(all.p, shader < nstages ? stages[shader] : 0);
  free(all.p);
  if (!es) { glShaderSource(shader, count, string, length); return; }
  const GLchar *one = es;
  glShaderSource(shader, 1, &one, NULL);
  free(es);
}

/* GLSL ES 3.00 gives a single output location 0, which is all glBindFragDataLocation is used for here. */
static void w_glBindFragDataLocation(GLuint program, GLuint color, const GLchar *name) { (void)program, (void)color, (void)name; }

/* ---------------------------------------------------------------------------------------------------------------- */
/* Strings: the numbers first, as desktop GL says them ("3.0 ...", "3.00").                                          */

static const GLubyte *w_glGetString(GLenum name) {
  const GLubyte *s = glGetString(name);
  if (s && (name == GL_VERSION || name == GL_SHADING_LANGUAGE_VERSION)) {
    const char *p = (const char *)s;
    for (const char *skip; (skip = strncmp(p, "OpenGL ES ", 10) == 0 ? p + 10 : strncmp(p, "GLSL ES ", 8) == 0 ? p + 8 : NULL);) p = skip;
    return (const GLubyte *)p;
  }
  return s;
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* Pixel store, and pixel-unpack buffers kept in our own memory.                                                    */
/*
 * WebGL has no buffer mapping, so a mapped buffer is a copy (gl.ts); a program that streams its picture through a
 * pixel-unpack buffer each frame would copy it whole twice a frame. So such buffers live here, in the program's
 * memory: mapping one is a pointer, and a texture upload "from the buffer" is an upload from that memory at the
 * offset given. A buffer used for pixel unpacking is used only so (as programs do). */

static GLint unpack_row_length, unpack_alignment = 4;

static void w_glPixelStorei(GLenum pname, GLint param) {
  if (pname == GL_UNPACK_ROW_LENGTH) unpack_row_length = param;
  else if (pname == GL_UNPACK_ALIGNMENT) unpack_alignment = param;
  glPixelStorei(pname, param);
}

typedef struct { unsigned char *p; size_t n; int unpack; } Shadow;
static Shadow *shadows;
static GLuint nshadows, unpack_bound;

static Shadow *shadow(GLuint b) {
  if (!b) return NULL;
  if (b >= nshadows) {
    GLuint n = b + 64;
    Shadow *more = realloc(shadows, n * sizeof *more);
    if (!more) return NULL;
    memset(more + nshadows, 0, (n - nshadows) * sizeof *more);
    shadows = more, nshadows = n;
  }
  return &shadows[b];
}

static void w_glBindBuffer(GLenum target, GLuint buffer) {
  if (target == GL_PIXEL_UNPACK_BUFFER) {
    unpack_bound = buffer;
    Shadow *sh = shadow(buffer);
    if (sh) sh->unpack = 1;
    return;
  }
  glBindBuffer(target, buffer);
}

static void w_glBufferData(GLenum target, GLsizeiptr size, const void *data, GLenum usage) {
  if (target == GL_PIXEL_UNPACK_BUFFER) {
    Shadow *sh = shadow(unpack_bound);
    if (!sh) return;
    unsigned char *p = realloc(sh->p, size ? (size_t)size : 1);
    if (!p) return;
    sh->p = p, sh->n = (size_t)size;
    if (data) memcpy(p, data, (size_t)size);
    return;
  }
  glBufferData(target, size, data, usage);
}

static void w_glBufferSubData(GLenum target, GLintptr offset, GLsizeiptr size, const void *data) {
  if (target == GL_PIXEL_UNPACK_BUFFER) {
    Shadow *sh = shadow(unpack_bound);
    if (sh && sh->p && (size_t)offset + (size_t)size <= sh->n) memcpy(sh->p + offset, data, (size_t)size);
    return;
  }
  glBufferSubData(target, offset, size, data);
}

static void *w_glMapBufferRange(GLenum target, GLintptr offset, GLsizeiptr length, GLbitfield access) {
  if (target == GL_PIXEL_UNPACK_BUFFER) {
    Shadow *sh = shadow(unpack_bound);
    return sh && sh->p && (size_t)offset + (size_t)length <= sh->n ? sh->p + offset : NULL;
  }
  return glMapBufferRange(target, offset, length, access);
}

static void *w_glMapBuffer(GLenum target, GLenum access) {
  if (target == GL_PIXEL_UNPACK_BUFFER) {
    Shadow *sh = shadow(unpack_bound);
    return sh ? sh->p : NULL;
  }
  GLint size = 0;
  glGetBufferParameteriv(target, GL_BUFFER_SIZE, &size);
  GLbitfield bits = access == GL_READ_ONLY ? GL_MAP_READ_BIT : access == GL_WRITE_ONLY ? GL_MAP_WRITE_BIT : GL_MAP_READ_BIT | GL_MAP_WRITE_BIT;
  return glMapBufferRange(target, 0, size, bits);
}

static GLboolean w_glUnmapBuffer(GLenum target) {
  if (target == GL_PIXEL_UNPACK_BUFFER) return GL_TRUE;
  return glUnmapBuffer(target);
}

static void w_glDeleteBuffers(GLsizei n, const GLuint *buffers) {
  for (GLsizei i = 0; i < n; i++) {
    if (buffers[i] < nshadows) {
      free(shadows[buffers[i]].p);
      shadows[buffers[i]] = (Shadow){0};
    }
    if (buffers[i] == unpack_bound) unpack_bound = 0;
  }
  glDeleteBuffers(n, buffers);
}

/* The source of an upload: client memory, or the bound unpack buffer at the "pointer"'s offset. */
static const void *unpack_source(const void *pixels) {
  if (!unpack_bound) return pixels;
  Shadow *sh = shadow(unpack_bound);
  if (!sh || !sh->p) return NULL;
  return sh->p + (uintptr_t)pixels;
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* Textures: 1D ones as 2D of height 1; BGRA and intensity uploads as RGBA; glGetTexImage by a framebuffer.        */

static GLuint unit, bound[32];
static struct size { GLsizei w, h; } *sizes;
static GLuint nsizes;

static GLenum target_2d(GLenum target) { return target == GL_TEXTURE_1D ? GL_TEXTURE_2D : target; }

static void w_glActiveTexture(GLenum u) {
  unit = (u - GL_TEXTURE0) & 31;
  glActiveTexture(u);
}

static void w_glBindTexture(GLenum target, GLuint texture) {
  target = target_2d(target);
  if (target == GL_TEXTURE_2D) bound[unit] = texture;
  glBindTexture(target, texture);
}

static void w_glDeleteTextures(GLsizei n, const GLuint *textures) {
  for (GLsizei i = 0; i < n; i++) {
    if (textures[i] < nsizes) sizes[textures[i]] = (struct size){0, 0};
    for (int u = 0; u < 32; u++)
      if (bound[u] == textures[i]) bound[u] = 0;
  }
  glDeleteTextures(n, textures);
}

static void w_glTexParameteri(GLenum target, GLenum pname, GLint param) { glTexParameteri(target_2d(target), pname, param); }
static void w_glTexParameterf(GLenum target, GLenum pname, GLfloat param) { glTexParameterf(target_2d(target), pname, param); }
static void w_glTexParameteriv(GLenum target, GLenum pname, const GLint *p) { glTexParameteriv(target_2d(target), pname, p); }
static void w_glTexParameterfv(GLenum target, GLenum pname, const GLfloat *p) { glTexParameterfv(target_2d(target), pname, p); }

/* An internal format desktop GL takes and ES 3.0 does not, as ES's. */
static GLint es_internal(GLint internal, GLenum format, GLenum type) {
  switch (internal) {
    case 4: case GL_BGRA: return GL_RGBA;
    case 3: case GL_BGR: return GL_RGB;
    case 1: case GL_RED: return type == GL_UNSIGNED_BYTE ? GL_R8 : type == GL_FLOAT ? GL_R32F : GL_R8;
    case 2: case GL_RG: return type == GL_UNSIGNED_BYTE ? GL_RG8 : type == GL_FLOAT ? GL_RG32F : GL_RG8;
    case GL_RGBA: return format == GL_RGBA && type == GL_UNSIGNED_BYTE ? GL_RGBA : GL_RGBA8;
  }
  return internal;
}

static int is_bgra(GLenum format, GLenum type) {
  return (format == GL_BGRA && (type == GL_UNSIGNED_BYTE || type == GL_UNSIGNED_INT_8_8_8_8_REV)) ||
         (format == GL_RGBA && type == GL_UNSIGNED_INT_8_8_8_8_REV);
}

/* A tightly packed RGBA copy of w by h BGRA (or RGBA, for 8_8_8_8_REV) pixels laid out as the pixel store says. */
static unsigned char *to_rgba(const unsigned char *from, GLsizei w, GLsizei h, int swap) {
  size_t row = (size_t)(unpack_row_length > 0 ? unpack_row_length : w) * 4;
  size_t a = unpack_alignment > 0 ? (size_t)unpack_alignment : 4;
  row = (row + a - 1) / a * a;
  unsigned char *to = malloc((size_t)w * h * 4 + 1);
  if (!to) return NULL;
  for (GLsizei y = 0; y < h; y++) {
    const unsigned char *f = from + (size_t)y * row;
    unsigned char *t = to + (size_t)y * w * 4;
    if (!swap) { memcpy(t, f, (size_t)w * 4); continue; }
    for (GLsizei x = 0; x < w; x++, f += 4, t += 4) t[0] = f[2], t[1] = f[1], t[2] = f[0], t[3] = f[3];
  }
  return to;
}

static void note_size(GLenum target, GLint level, GLsizei w, GLsizei h) {
  GLuint t = bound[unit];
  if (target != GL_TEXTURE_2D || level != 0 || !t) return;
  if (t >= nsizes) {
    GLuint n = t + 256;
    struct size *more = realloc(sizes, n * sizeof *sizes);
    if (!more) return;
    memset(more + nsizes, 0, (n - nsizes) * sizeof *sizes);
    sizes = more, nsizes = n;
  }
  sizes[t] = (struct size){w, h};
}

/* Calls f with a tight RGBA copy and no row length, then puts the row length back. */
#define WITH_RGBA(src, w, h, swap, call)                                       \
  do {                                                                         \
    unsigned char *rgba_ = to_rgba(src, w, h, swap);                           \
    GLint rl_ = unpack_row_length;                                             \
    if (rl_) glPixelStorei(GL_UNPACK_ROW_LENGTH, 0);                           \
    const void *pixels_ = rgba_;                                               \
    call;                                                                      \
    if (rl_) glPixelStorei(GL_UNPACK_ROW_LENGTH, rl_);                         \
    free(rgba_);                                                               \
  } while (0)

static void w_glTexImage2D(GLenum target, GLint level, GLint internal, GLsizei w, GLsizei h, GLint border, GLenum format,
                           GLenum type, const void *pixels) {
  target = target_2d(target);
  note_size(target, level, w, h);
  const void *src = unpack_source(pixels);
  if (internal == GL_INTENSITY) {
    /* Intensity from RGBA is the red channel, in all four. */
    unsigned char *copy = NULL;
    if (src && format == GL_RGBA && type == GL_UNSIGNED_BYTE && (copy = malloc((size_t)w * h * 4))) {
      const unsigned char *from = src;
      for (size_t i = 0, n = (size_t)w * h; i < n; i++) memset(copy + 4 * i, from[4 * i], 4);
    }
    glTexImage2D(target, level, GL_RGBA, w, h, border, GL_RGBA, GL_UNSIGNED_BYTE, copy);
    free(copy);
    return;
  }
  if (is_bgra(format, type)) {
    GLint in = internal == GL_RGBA8 ? GL_RGBA8 : GL_RGBA;
    if (!src) { glTexImage2D(target, level, in, w, h, border, GL_RGBA, GL_UNSIGNED_BYTE, NULL); return; }
    WITH_RGBA(src, w, h, format == GL_BGRA, glTexImage2D(target, level, in, w, h, border, GL_RGBA, GL_UNSIGNED_BYTE, pixels_));
    return;
  }
  glTexImage2D(target, level, es_internal(internal, format, type), w, h, border, format, type, src);
}

static void w_glTexSubImage2D(GLenum target, GLint level, GLint x, GLint y, GLsizei w, GLsizei h, GLenum format, GLenum type,
                              const void *pixels) {
  target = target_2d(target);
  const void *src = unpack_source(pixels);
  if (!src || w <= 0 || h <= 0) return;
  if (is_bgra(format, type)) {
    WITH_RGBA(src, w, h, format == GL_BGRA, glTexSubImage2D(target, level, x, y, w, h, GL_RGBA, GL_UNSIGNED_BYTE, pixels_));
    return;
  }
  glTexSubImage2D(target, level, x, y, w, h, format, type, src);
}

static void w_glTexImage1D(GLenum target, GLint level, GLint internal, GLsizei w, GLint border, GLenum format, GLenum type,
                           const void *pixels) {
  w_glTexImage2D(target, level, internal, w, 1, border, format, type, pixels);
}

static void w_glTexSubImage1D(GLenum target, GLint level, GLint x, GLsizei w, GLenum format, GLenum type, const void *pixels) {
  w_glTexSubImage2D(target, level, x, 0, w, 1, format, type, pixels);
}

static void w_glGetTexImage(GLenum target, GLint level, GLenum format, GLenum type, void *pixels) {
  GLuint t = bound[unit];
  target = target_2d(target);
  if (target != GL_TEXTURE_2D || level != 0 || !t || t >= nsizes || !sizes[t].w) return;
  GLint was = 0;
  glGetIntegerv(GL_FRAMEBUFFER_BINDING, &was);
  GLuint fb;
  glGenFramebuffers(1, &fb);
  glBindFramebuffer(GL_FRAMEBUFFER, fb);
  glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, t, 0);
  int swap = format == GL_BGRA;
  glReadPixels(0, 0, sizes[t].w, sizes[t].h, swap ? GL_RGBA : format, swap || type == GL_UNSIGNED_INT_8_8_8_8_REV ? GL_UNSIGNED_BYTE : type, pixels);
  if (swap) {
    unsigned char *p = pixels;
    for (size_t i = 0, n = (size_t)sizes[t].w * sizes[t].h; i < n; i++, p += 4) {
      unsigned char r = p[0];
      p[0] = p[2], p[2] = r;
    }
  }
  glBindFramebuffer(GL_FRAMEBUFFER, (GLuint)was);
  glDeleteFramebuffers(1, &fb);
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* The rest of what desktop GL has and ES has otherwise.                                                             */

/* The default framebuffer has one buffer to draw to, already chosen. */
static void w_glDrawBuffer(GLenum buffer) { (void)buffer; }
static void w_glClearDepth(double d) { glClearDepthf((GLfloat)d); }
static void w_glDepthRange(double n, double f) { glDepthRangef((GLfloat)n, (GLfloat)f); }

/* ---------------------------------------------------------------------------------------------------------------- */

/* OSSYSGL_TRACE=1: a line on standard error each second, of how often some calls were made (a program that stops
 * drawing shows where). */
#include <stdio.h>
#include <time.h>
static unsigned long n_clear, n_draw, n_map, n_sub;
static void trace(void) {
  static time_t last;
  time_t now = time(NULL);
  if (now != last) {
    last = now;
    fprintf(stderr, "ossysgl: %ld clear %lu draw %lu map %lu texsub %lu error 0x%x\n", (long)now, n_clear, n_draw, n_map, n_sub, glGetError());
  }
}
static void t_glClear(GLbitfield m) { n_clear++; trace(); glClear(m); }
static void t_glDrawArrays(GLenum mode, GLint first, GLsizei count) { n_draw++; glDrawArrays(mode, first, count); }
static void *t_glMapBuffer(GLenum target, GLenum access) { n_map++; return w_glMapBuffer(target, access); }
static void t_glTexSubImage2D(GLenum target, GLint level, GLint x, GLint y, GLsizei w, GLsizei h, GLenum format, GLenum type, const void *pixels) {
  n_sub++;
  w_glTexSubImage2D(target, level, x, y, w, h, format, type, pixels);
}

static const struct { const char *name; void *fn; } traced[] = {
    {"glClear", (void *)t_glClear}, {"glDrawArrays", (void *)t_glDrawArrays}, {"glMapBuffer", (void *)t_glMapBuffer},
    {"glTexSubImage2D", (void *)t_glTexSubImage2D},
};

static const struct { const char *name; void *fn; } table[] = {
#define W(n) {#n, (void *)w_##n}
    W(glCreateShader), W(glShaderSource), W(glBindFragDataLocation), W(glGetString), W(glPixelStorei),
    W(glBindBuffer), W(glBufferData), W(glBufferSubData), W(glMapBuffer), W(glMapBufferRange), W(glUnmapBuffer),
    W(glDeleteBuffers), W(glActiveTexture), W(glBindTexture), W(glDeleteTextures), W(glTexParameteri),
    W(glTexParameterf), W(glTexParameteriv), W(glTexParameterfv), W(glTexImage2D), W(glTexSubImage2D),
    W(glTexImage1D), W(glTexSubImage1D), W(glGetTexImage), W(glDrawBuffer), W(glClearDepth), W(glDepthRange),
#undef W
};

void *ossysgl_GetProcAddress(const char *name) {
  if (!name) return NULL;
  if (getenv("OSSYSGL_TRACE"))
    for (size_t i = 0; i < sizeof traced / sizeof *traced; i++)
      if (strcmp(traced[i].name, name) == 0) return traced[i].fn;
  for (size_t i = 0; i < sizeof table / sizeof *table; i++)
    if (strcmp(table[i].name, name) == 0) return table[i].fn;
  /* Debug output, buffer storage and the rest of what ES has not: none, which programs test for. */
  static const char *const absent[] = {"glDebugMessageControl", "glDebugMessageCallback", "glBufferStorage", "glClearBufferSubData",
                                       "glClearBufferData", "glDebugMessageControlARB", "glDebugMessageCallbackARB"};
  for (size_t i = 0; i < sizeof absent / sizeof *absent; i++)
    if (strcmp(absent[i], name) == 0) return NULL;
  void *f = (void *)eglGetProcAddress(name);
  if (f) return f;
  /* An ARB or EXT name for what is in the core. */
  size_t n = strlen(name);
  if (n > 3 && n < 96 && (strcmp(name + n - 3, "ARB") == 0 || strcmp(name + n - 3, "EXT") == 0)) {
    char core[96];
    memcpy(core, name, n - 3);
    core[n - 3] = 0;
    return ossysgl_GetProcAddress(core);
  }
  return NULL;
}
