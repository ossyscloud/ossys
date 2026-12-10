/* libGLESv2 and libEGL for OSSys: the functions that are not a plain call of
   the personality's import of the same name (those are written by gen.py). Strings GL and EGL hand back must stay
   where they are, so each is kept once in this program's memory; buffer mapping is a copy here, written back with
   glBufferSubData; eglGetProcAddress looks in the table gen.py wrote.

   This file is part of OSSys, under its BSD-3-Clause licence. */
#define GL_GLEXT_PROTOTYPES 1
#include <GLES3/gl3.h>
#include <GLES2/gl2ext.h>
#include <EGL/egl.h>
#include <stdlib.h>
#include <string.h>

__attribute__((import_module("ossys_gl"), import_name("gl_string"))) int __ossys_gl_string(GLenum name, int index, char *buf, int len);
__attribute__((import_module("ossys_gl"), import_name("gl_set_error"))) void __ossys_gl_set_error(GLenum error);
__attribute__((import_module("ossys_gl"), import_name("gl_buffer_read"))) int __ossys_gl_buffer_read(GLenum target, GLintptr offset, GLsizeiptr size, void *into);
__attribute__((import_module("ossys_gl"), import_name("gl_buffer_size"))) int __ossys_gl_buffer_size(GLenum target);
__attribute__((import_module("ossys_gl"), import_name("egl_string"))) int __ossys_egl_string(EGLDisplay dpy, EGLint name, char *buf, int len);

/* ---- Strings: each kept once, for the life of the program ------------------------------------------------------- */

struct kept { struct kept *next; char text[]; };
static struct kept *strings;

static const char *keep(const char *text)
{
    struct kept *k;
    for (k = strings; k; k = k->next) {
        if (strcmp(k->text, text) == 0) {
            return k->text;
        }
    }
    k = malloc(sizeof(*k) + strlen(text) + 1);
    if (!k) {
        return NULL;
    }
    strcpy(k->text, text);
    k->next = strings;
    strings = k;
    return k->text;
}

/* What `get` writes (it answers the length, or -1), kept. */
static const char *fetch(int (*get)(void *, int, int, char *, int), void *a, int b, int c)
{
    char small[256], *buf = small;
    const char *out;
    int n = get(a, b, c, small, sizeof(small));
    if (n < 0) {
        return NULL;
    }
    if (n >= (int)sizeof(small)) {
        buf = malloc((size_t)n + 1);
        if (!buf || get(a, b, c, buf, n + 1) != n) {
            free(buf);
            return NULL;
        }
    }
    out = keep(buf);
    if (buf != small) {
        free(buf);
    }
    return out;
}

static int gl_string(void *unused, int name, int index, char *buf, int len) { (void)unused; return __ossys_gl_string((GLenum)name, index, buf, len); }
static int egl_string(void *dpy, int name, int unused, char *buf, int len) { (void)unused; return __ossys_egl_string((EGLDisplay)dpy, name, buf, len); }

const GLubyte *glGetString(GLenum name) { return (const GLubyte *)fetch(gl_string, NULL, (int)name, -1); }
const GLubyte *glGetStringi(GLenum name, GLuint index) { return (const GLubyte *)fetch(gl_string, NULL, (int)name, (int)index); }
const char *eglQueryString(EGLDisplay dpy, EGLint name) { return fetch(egl_string, (void *)dpy, name, 0); }

/* ---- Buffer mapping: a copy of the range, written back when unmapped (or flushed) ---------------------------------- */

static struct map { GLenum target; void *at; GLintptr offset; GLsizeiptr length; GLbitfield access; } maps[8];

static struct map *map_of(GLenum target, int make)
{
    int i;
    for (i = 0; i < 8; i++) {
        if (maps[i].at && maps[i].target == target) {
            return &maps[i];
        }
    }
    if (!make) {
        return NULL;
    }
    for (i = 0; i < 8; i++) {
        if (!maps[i].at) {
            maps[i].target = target;
            return &maps[i];
        }
    }
    return NULL;
}

void *glMapBufferRange(GLenum target, GLintptr offset, GLsizeiptr length, GLbitfield access)
{
    int size = __ossys_gl_buffer_size(target);
    struct map *m;
    void *at;
    if (size < 0 || offset < 0 || length <= 0 || offset + length > size || !(access & (GL_MAP_READ_BIT | GL_MAP_WRITE_BIT)) || map_of(target, 0)) {
        __ossys_gl_set_error(size < 0 || map_of(target, 0) ? GL_INVALID_OPERATION : GL_INVALID_VALUE);
        return NULL;
    }
    m = map_of(target, 1);
    at = malloc((size_t)length);
    if (!m || !at) {
        free(at);
        __ossys_gl_set_error(GL_OUT_OF_MEMORY);
        return NULL;
    }
    /* (What is there already, unless the program said it will replace it all.) */
    if (!(access & (GL_MAP_INVALIDATE_RANGE_BIT | GL_MAP_INVALIDATE_BUFFER_BIT)) || (access & GL_MAP_READ_BIT)) {
        __ossys_gl_buffer_read(target, offset, length, at);
    }
    m->at = at;
    m->offset = offset;
    m->length = length;
    m->access = access;
    return at;
}

void glFlushMappedBufferRange(GLenum target, GLintptr offset, GLsizeiptr length)
{
    struct map *m = map_of(target, 0);
    if (!m || !(m->access & GL_MAP_FLUSH_EXPLICIT_BIT) || offset < 0 || length < 0 || offset + length > m->length) {
        __ossys_gl_set_error(m ? GL_INVALID_VALUE : GL_INVALID_OPERATION);
        return;
    }
    glBufferSubData(target, m->offset + offset, length, (char *)m->at + offset);
}

GLboolean glUnmapBuffer(GLenum target)
{
    struct map *m = map_of(target, 0);
    if (!m) {
        __ossys_gl_set_error(GL_INVALID_OPERATION);
        return GL_FALSE;
    }
    if ((m->access & GL_MAP_WRITE_BIT) && !(m->access & GL_MAP_FLUSH_EXPLICIT_BIT)) {
        glBufferSubData(target, m->offset, m->length, m->at);
    }
    free(m->at);
    memset(m, 0, sizeof(*m));
    return GL_TRUE;
}

void glGetBufferPointerv(GLenum target, GLenum pname, void **params)
{
    struct map *m = map_of(target, 0);
    if (pname != GL_BUFFER_MAP_POINTER) {
        __ossys_gl_set_error(GL_INVALID_ENUM);
        return;
    }
    *params = m ? m->at : NULL;
}

/* GL_OES_mapbuffer: the whole buffer, for writing. */
void *glMapBufferOES(GLenum target, GLenum access)
{
    int size = __ossys_gl_buffer_size(target);
    (void)access;
    return size > 0 ? glMapBufferRange(target, 0, size, GL_MAP_WRITE_BIT) : NULL;
}

/* ---- eglGetProcAddress ------------------------------------------------------------------------------------------- */

extern const struct __ossys_gl_proc { const char *name; void (*fn)(void); } __ossys_gl_procs[];

__eglMustCastToProperFunctionPointerType eglGetProcAddress(const char *name)
{
    const struct __ossys_gl_proc *p;
    if (!name) {
        return NULL;
    }
    for (p = __ossys_gl_procs; p->name; p++) {
        if (strcmp(p->name, name) == 0) {
            return (__eglMustCastToProperFunctionPointerType)p->fn;
        }
    }
    return NULL;
}
