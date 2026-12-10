# libossysgl: desktop OpenGL over OpenGL ES 3.0

OSSys has OpenGL ES 3.0 (WebGL 2: `toolchains/ports/gles`). Programs written for desktop OpenGL 3.x
core profile mostly use what ES 3.0 has under other names, or with small differences. This library is the
translation, for programs that load GL by name: they ask `ossysgl_GetProcAddress` (`<GL/ossysgl.h>`) where they
asked `SDL_GL_GetProcAddress` (glad, epoxy and the like would be pointed at it the same way), and include
`<GL/gl.h>` from here with their own `<GL/glext.h>`. It is built by `build.sh` into `.cache/ports/libgl`
(threads only), not into `dev-threads`, so that no other port's configure finds a desktop `<GL/gl.h>`.

    -I.cache/ports/libgl/include ... .cache/ports/libgl/lib/libossysgl.a -lGLESv2 -lEGL

The program must still ask its window system for an ES 3.0 context (SDL: `SDL_GL_CONTEXT_PROFILE_ES`, 3, 0),
since OSSys offers no other.

## What it covers

- **Shaders**: every GLSL source becomes GLSL ES 3.00. `#version` is replaced, `#extension` lines go, and
  high precision is the default (WebGL 2 always has it, and samplers ES gives no default precision get one).
  For 1.10 and 1.20 shaders: `attribute` and `varying` become `in`/`out`, `texture2D`, `texture2DLod`,
  `textureCube`, `shadow2D`, `texture2DProj` become `texture`/`textureLod`/`textureProj`, `gl_FragColor` and
  `gl_FragData[n]` become declared outputs (with `layout(location = n)`), and their own names that 3.00 reserves
  (`texture`, `in`, `out`, `sample`, `flat`, `smooth`, `layout`, `uint`, `switch`) are renamed.
  `glBindFragDataLocation` is accepted and does nothing: a single output is location 0.
- **1D textures**: `GL_TEXTURE_1D` is a 2D texture of height 1 (`glTexImage1D`, `glTexSubImage1D`, binding and
  parameters); in shaders `sampler1D` is `sampler2D` and a lookup in one (`texture`, `texture1D`, `textureLod`,
  `texelFetch`) is given the coordinate `vec2(x, 0.5)` (`ivec2(x, 0)`). A 1D and a 2D texture bound to the same
  unit at once share the unit's one binding.
- **Pixel formats**: `GL_BGRA` (with `GL_UNSIGNED_BYTE` or `GL_UNSIGNED_INT_8_8_8_8_REV`) and `GL_RGBA` with
  `_8_8_8_8_REV` are uploaded as RGBA, swapped in a copy that honours `GL_UNPACK_ROW_LENGTH` and the alignment;
  desktop-only internal formats (`GL_RED`, `GL_RG`, 1 to 4, `GL_BGRA`) become ES's sized ones; `GL_INTENSITY`
  is RGBA with every channel the red one. `glGetTexImage` reads level 0 through a framebuffer.
- **Pixel-unpack buffers** live in the program's memory: binding one is noted, not passed on; `glBufferData`,
  `glBufferSubData`, `glMapBuffer` and `glMapBufferRange` work on that memory (a map is a pointer, no copy), and a
  texture upload while one is bound reads it at the offset given. (WebGL has no mapping: a mapped GL buffer is a
  copy, so a picture streamed through a mapped buffer each frame would be copied whole twice.) A buffer used for
  unpacking must not also be used for something else.
- **glMapBuffer** on other buffers is `glMapBufferRange` over the whole buffer.
- **The strings**: `GL_VERSION` and `GL_SHADING_LANGUAGE_VERSION` begin with the numbers ("3.0 ...", "3.00"), as
  desktop GL's do. `glDrawBuffer` (the default framebuffer has one), `glClearDepth`, `glDepthRange`.
- **Names**: anything else is ES's own function (`eglGetProcAddress`), an `ARB`/`EXT` name falls back to the core
  one, and debug output, `glBufferStorage` and `glClearBuffer(Sub)Data` are null, which programs test for.

`OSSYSGL_TRACE=1` in the environment prints, each second, how many `glClear`, `glDrawArrays`, `glMapBuffer` and
`glTexSubImage2D` calls were made and the GL error, on standard error: a program that stops showing frames shows
whether it still draws.

## What it does not

Desktop GL's fixed function (matrices, `glBegin`, client state), geometry and tessellation shaders, GL 3.1+
features ES 3.0 lacks (texture buffers, rectangle textures, `gl_ClipDistance`, multiple fragment outputs bound by
name, persistent mapping, ...), `GL_DOUBLE` attributes, and polygon modes. One context on one thread, as OSSys's
GL is.

## Users

- OpenTTD's OpenGL driver, `components/ossys-games/ports/openttd/build-gl.sh` (a separate build for measuring; the shipped
  game draws in software).
- Widelands has its own smaller stand-in for GLEW (`components/ossys-games/ports/widelands/glcompat`), which calls GL by name;
  libossysgl covers what it does (GLSL 1.20, intensity textures, `glGetTexImage`, `glDrawBuffer`, the strings), so
  it could move here with a header that maps the names to the translations.
