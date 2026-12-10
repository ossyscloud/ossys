#!/usr/bin/env python3
"""Writes libGLESv2's and libEGL's C from Khronos's own headers.

    gen.py <include dir with GLES3/gl3.h and EGL/egl.h> <out.c>

Every OpenGL ES 3.0 function (gl3.h, which has 2.0's too) and every EGL 1.5 function (egl.h) becomes a function of
the same name that calls an import of the module "ossys_gl" of the same name, which the POSIX personality answers
(packages/personalities/src/gl.ts). Those written by hand in ossys_gles.c (HAND) are left out. Then the names
OpenGL ES 2.0 extensions give some of 3.0's functions (ALIASES), as functions calling 3.0's, and the table
eglGetProcAddress looks names up in.
"""
import re
import sys

HAND = {
    "glGetString", "glGetStringi", "glMapBufferRange", "glUnmapBuffer", "glFlushMappedBufferRange", "glGetBufferPointerv",
    "eglGetProcAddress", "eglQueryString",
}
# OpenGL ES 2.0 extension names for functions 3.0 has in its core (reported as extensions to a 2.0 context, gl.ts).
ALIASES = {
    "glGenVertexArraysOES": "glGenVertexArrays", "glBindVertexArrayOES": "glBindVertexArray",
    "glDeleteVertexArraysOES": "glDeleteVertexArrays", "glIsVertexArrayOES": "glIsVertexArray",
    "glDrawArraysInstancedEXT": "glDrawArraysInstanced", "glDrawElementsInstancedEXT": "glDrawElementsInstanced",
    "glVertexAttribDivisorEXT": "glVertexAttribDivisor", "glDrawArraysInstancedANGLE": "glDrawArraysInstanced",
    "glDrawElementsInstancedANGLE": "glDrawElementsInstanced", "glVertexAttribDivisorANGLE": "glVertexAttribDivisor",
    "glMapBufferRangeEXT": "glMapBufferRange", "glFlushMappedBufferRangeEXT": "glFlushMappedBufferRange",
    "glUnmapBufferOES": "glUnmapBuffer", "glGetBufferPointervOES": "glGetBufferPointerv",
    "glBlitFramebufferNV": "glBlitFramebuffer", "glDrawBuffersEXT": "glDrawBuffers",
    "glGenQueriesEXT": "glGenQueries", "glDeleteQueriesEXT": "glDeleteQueries", "glIsQueryEXT": "glIsQuery",
    "glBeginQueryEXT": "glBeginQuery", "glEndQueryEXT": "glEndQuery", "glGetQueryivEXT": "glGetQueryiv",
    "glGetQueryObjectuivEXT": "glGetQueryObjectuiv",
}
# Functions only in ossys_gles.c that eglGetProcAddress should also know.
EXTRA_PROCS = ["glMapBufferOES"]

PROTO = re.compile(r"^(?:GL_APICALL|EGLAPI)\s+(.+?)\s*(?:GL_APIENTRY|EGLAPIENTRY)\s+(\w+)\s*\((.*)\);\s*$")


def prototypes(path):
    out = []
    for line in open(path):
        m = PROTO.match(line.strip())
        if m:
            out.append((m.group(1).strip(), m.group(2), m.group(3).strip()))
    return out


def names(params):
    if params in ("", "void"):
        return []
    return [re.findall(r"\w+", p)[-1] for p in params.split(",")]


def main():
    inc, out = sys.argv[1], sys.argv[2]
    gl = prototypes(f"{inc}/GLES3/gl3.h")
    egl = prototypes(f"{inc}/EGL/egl.h")
    assert len(gl) > 240 and len(egl) > 40, (len(gl), len(egl))
    by_name = {n: (r, p) for r, n, p in gl}
    lines = [
        "/* Written by toolchains/ports/gles/gen.py from Khronos's headers: do not edit. */",
        "#define GL_GLEXT_PROTOTYPES 1",
        "#include <GLES3/gl3.h>",
        "#include <GLES2/gl2ext.h>",
        "#include <EGL/egl.h>",
        "",
    ]
    for ret, name, params in gl + egl:
        if name in HAND:
            continue
        args = ", ".join(names(params))
        ret_kw = "" if ret == "void" else "return "
        lines.append(f'__attribute__((import_module("ossys_gl"), import_name("{name}"))) {ret} __ossys_{name}({params});')
        lines.append(f"{ret} {name}({params}) {{ {ret_kw}__ossys_{name}({args}); }}")
    lines.append("")
    for alias, core in ALIASES.items():
        ret, params = by_name[core]
        args = ", ".join(names(params))
        ret_kw = "" if ret == "void" else "return "
        lines.append(f"{ret} {alias}({params}) {{ {ret_kw}{core}({args}); }}")
    lines.append("")
    lines.append("void *glMapBufferOES(GLenum target, GLenum access);")
    lines.append("const struct __ossys_gl_proc { const char *name; void (*fn)(void); } __ossys_gl_procs[] = {")
    every = [n for _, n, _ in gl + egl] + list(ALIASES) + EXTRA_PROCS
    for n in sorted(set(every)):
        lines.append(f'  {{ "{n}", (void (*)(void)){n} }},')
    lines.append("  { 0, 0 }")
    lines.append("};")
    open(out, "w").write("\n".join(lines) + "\n")


main()
