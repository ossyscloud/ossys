#!/usr/bin/env bash
# OpenGL ES 2.0 and 3.0, and EGL 1.5, for programs: Khronos's headers and the
# libraries libGLESv2.a and libEGL.a, both flavours, into .cache/ports/dev and .cache/ports/dev-threads (include/,
# lib/, lib/pkgconfig/glesv2.pc and egl.pc). Nothing goes in the image: the work is the POSIX personality's
# (packages/personalities/src/gl.ts), on WebGL 2, in the program's own worker. See NOTES.md for how to link.
#
# The headers are Khronos's, unchanged, fetched by commit from the OpenGL and EGL registries (gl2.h, gl2ext.h and
# gl3.h are MIT; the platform headers and EGL's are Apache-2.0; khrplatform.h is Khronos's own permissive licence).
# The libraries are ours: gen.py writes a function for each GL ES 3.0 and EGL 1.5 function that calls the import of
# the same name in the module "ossys_gl"; ossys_gles.c has the rest. The two archives hold the same objects, so a
# program may name either or both, in any order.
source "$(dirname "$0")/../lib.sh"

here="$(port gles)"
gl_commit=6af574a14089ccfee87efe230ebcdd8742859813
egl_commit=aa39a34729e6d20b0b982e279c351976a5c91075
headers=(
  "OpenGL-Registry $gl_commit GLES2/gl2.h ba5e8e1755642efeb2d0f34b4cfe261cdbf6471e7763a40c7de10dff4c3c4921"
  "OpenGL-Registry $gl_commit GLES2/gl2ext.h 9afc725e9dda7c8b476e7337e75b22fa660ed462c169e203ec28c10e62f91f4c"
  "OpenGL-Registry $gl_commit GLES2/gl2platform.h f5da0747540a50be5f44aad264aae45bdf157a192c40f17487dd9a2f99c71b6c"
  "OpenGL-Registry $gl_commit GLES3/gl3.h a0e4880142bd059bd4d7446f257920b5020b8bbb0a86eb0149cbd1ea2fcf8cb0"
  "OpenGL-Registry $gl_commit GLES3/gl3platform.h a9e060dae5a2b11c5a889b679692b7089a10a7e03ebfbb6cf28217f6e322fb08"
  "EGL-Registry $egl_commit EGL/egl.h a7c24c828bf2e1a4dfe6511b4f4812b948a285eb54787074015896976d4da076"
  "EGL-Registry $egl_commit EGL/eglext.h 210064270c19924a15452287a005d59a8af8b4414d22957c04b80649c1466d33"
  "EGL-Registry $egl_commit EGL/eglplatform.h 25b5391655effcf363a38fa00c3154f356a3eab3d35dc067847875513cf1e441"
  "EGL-Registry $egl_commit KHR/khrplatform.h 7b1e01aaa7ad8f6fc34b5c7bdf79ebf5189bb09e2c4d2e79fc5d350623d11e83"
)
built_both() { [ -f "$ports/dev/lib/libGLESv2.a" ] && [ -f "$ports/dev-threads/lib/libGLESv2.a" ]; }
# The test program (test/gltest.c, /bin/posix/gltest in the image: tests/e2e/desktop.spec.ts), against the unthreaded flavour.
build_tests() {
  local dir="$repo/.cache/programs/gles" out="$repo/.cache/programs/gles/gltest.wasm" dep stale=0
  mkdir -p "$dir"
  for dep in "$here/test/gltest.c" "$ports/dev/lib/libGLESv2.a" "$repo"/packages/c/*.c "$repo"/packages/c/include/ossys/*.h; do [ "$dep" -nt "$out" ] && stale=1; done
  [ -f "$out" ] && [ "$stale" = 0 ] && return 0
  "$CC" -O2 -Wall -Wextra -Werror -Wl,--strip-all -I"$repo/packages/c/include" -I"$ports/dev/include" -o "$out" "$here/test/gltest.c" \
    "$repo/packages/c/ossys.c" "$repo/packages/c/wimp.c" -L"$ports/dev/lib" -lGLESv2 -lEGL -lm
  echo "built gles/gltest.wasm"
}
up_to_date gles "$here/gen.py" "$here/ossys_gles.c" "$repo/.cache/sysroot-threads/.built-from" && built_both && { build_tests; exit 0; }

# The headers, each checked.
khr="$ports/khronos-${gl_commit:0:12}-${egl_commit:0:12}"
mkdir -p "$khr"
for h in "${headers[@]}"; do
  read -r registry commit path sum <<<"$h"
  mkdir -p "$khr/$(dirname "$path")"
  [ -f "$khr/$path" ] || curl -fsSL -o "$khr/$path" "https://raw.githubusercontent.com/KhronosGroup/$registry/$commit/api/$path"
  echo "$sum  $khr/$path" | sha256sum -c - >/dev/null
done

work="$ports/gles-build"
rm -rf "$work"
mkdir -p "$work"
python3 -I "$here/gen.py" "$khr" "$work/ossys_gles_gen.c"

for flavour in dev dev-threads; do
  dev="$ports/$flavour"
  flags=(-O2 -Wall -Werror -I"$khr")
  [ "$flavour" = dev-threads ] && flags+=(-pthread)
  mkdir -p "$work/$flavour" "$dev/include" "$dev/lib/pkgconfig"
  "$CC" "${flags[@]}" -c "$work/ossys_gles_gen.c" -o "$work/$flavour/gen.o"
  "$CC" "${flags[@]}" -c "$here/ossys_gles.c" -o "$work/$flavour/hand.o"
  for lib in libGLESv2.a libEGL.a; do
    rm -f "$dev/lib/$lib"
    "$AR" rcs "$dev/lib/$lib" "$work/$flavour/gen.o" "$work/$flavour/hand.o"
  done
  for d in GLES2 GLES3 EGL KHR; do
    rm -rf "${dev:?}/include/$d"
    cp -r "$khr/$d" "$dev/include/$d"
  done
  cat > "$dev/lib/pkgconfig/glesv2.pc" <<EOF
prefix=$dev
includedir=\${prefix}/include
libdir=\${prefix}/lib

Name: glesv2
Description: OpenGL ES 2.0 and 3.0 for OSSys, on WebGL 2
Version: 3.0
Cflags: -I\${includedir}
Libs: -L\${libdir} -lGLESv2
EOF
  cat > "$dev/lib/pkgconfig/egl.pc" <<EOF
prefix=$dev
includedir=\${prefix}/include
libdir=\${prefix}/lib

Name: egl
Description: EGL 1.5 for OSSys, on WebGL 2
Version: 1.5
Cflags: -I\${includedir}
Libs: -L\${libdir} -lEGL
EOF
done
mark_built gles
echo "port: gles (OpenGL ES 3.0, EGL 1.5) -> $ports/dev{,-threads}/lib/lib{GLESv2,EGL}.a, $(( $(stat -c %s "$ports/dev-threads/lib/libGLESv2.a") / 1024 )) KiB"
build_tests
