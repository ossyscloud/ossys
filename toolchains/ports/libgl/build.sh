#!/usr/bin/env bash
# libossysgl: desktop core-profile OpenGL over OSSys's OpenGL ES 3.0 (toolchains/ports/gles, WebGL 2), for programs
# that load GL by name. Ours (BSD-3-Clause): libgl.c and include/GL/{gl.h,ossysgl.h}. What it covers: NOTES.md.
#
# Installed into a prefix of its own, .cache/ports/libgl/{include,lib} (threads only, as SDL is), and not into
# dev-threads: a <GL/gl.h> there would make other ports' configure scripts believe desktop GL exists. Nothing goes in
# the image. Link:  -I.cache/ports/libgl/include ... .cache/ports/libgl/lib/libossysgl.a -lGLESv2 -lEGL
source "${OSSYS_ROOT:?the base checkout: pnpm ports sets it}/toolchains/ports/lib.sh"
here="$(port libgl)"
"$(port gles)/build.sh"
export OSSYS_CC_THREADS=1
dev="$ports/dev-threads" prefix="$ports/libgl"
up_to_date libgl "$repo/.cache/sysroot-threads/.built-from" "$here/libgl.c" "$here"/include/GL/*.h "$dev/lib/libGLESv2.a" \
  && [ -f "$prefix/lib/libossysgl.a" ] && exit 0
rm -rf "$prefix" && mkdir -p "$prefix/lib" "$prefix/include/GL"
"$CC" -pthread -O2 -Wall -Wextra -Werror -I"$here/include" -I"$dev/include" -c "$here/libgl.c" -o "$prefix/lib/libgl.o"
"$AR" rcs "$prefix/lib/libossysgl.a" "$prefix/lib/libgl.o"
rm -f "$prefix/lib/libgl.o"
install -m 644 "$here"/include/GL/*.h "$prefix/include/GL/"
mark_built libgl
echo "port: libgl -> $prefix/lib/libossysgl.a"
