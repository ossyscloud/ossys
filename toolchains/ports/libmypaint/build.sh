#!/usr/bin/env bash
# libmypaint 1.6.1, MyPaint's brush engine, as a static library for GIMP's MyPaint brush tool
# (components/ossys-graphics, whose recipe runs this; not listed in ports.json). Unpatched. Licence: ISC (COPYING).
#
# Threads, as the programs it is linked into are: its sources are compiled directly with ossys-cc -pthread (the
# library is a dozen files of C; its configure wants intltool for translations that are not built) and installed
# under .cache/ports/dev-threads: libmypaint.a, include/libmypaint, libmypaint.pc. With json-c (toolchains/ports/json-c),
# which reads brush files; without GLib's types, GEGL's surface, introspection, OpenMP or translations. Nothing of
# it goes in the image but its licence.
source "$(dirname "$0")/../lib.sh"
"$(port json-c)/build.sh"
export OSSYS_CC_THREADS=1
dev="$ports/dev-threads" version=1.6.1
up_to_date libmypaint "$repo/.cache/sysroot-threads/.built-from" "$ports/.json-c.built" && [ -f "$dev/lib/libmypaint.a" ] && exit 0

src="$(fetch "https://github.com/mypaint/libmypaint/releases/download/v$version/libmypaint-$version.tar.xz" 741754f293f6b7668f941506da07cd7725629a793108bb31633fb6c3eae5315f)"
cd "$src"
# (Makefile.am's libmypaint_la_SOURCES and its public headers. The release carries a config.h from its author's
# machine, with GLib and translations on: one written here takes its place, with neither. mypaint-config.h, the
# sizes of tiles, is the release's.)
printf '#define PACKAGE_VERSION "%s"\n#define GETTEXT_PACKAGE "libmypaint"\n' "$version" > config.h
sources="brushmodes.c fifo.c helpers.c mypaint-brush.c mypaint-brush-settings.c mypaint-fixed-tiled-surface.c mypaint-mapping.c mypaint-matrix.c
  mypaint-rectangle.c mypaint-surface.c mypaint-symmetry.c mypaint-tiled-surface.c mypaint.c operationqueue.c rng-double.c tilemap.c"
headers="mypaint-brush.h mypaint-brush-settings.h mypaint-brush-settings-gen.h mypaint-config.h mypaint-fixed-tiled-surface.h mypaint-glib-compat.h
  mypaint-mapping.h mypaint-matrix.h mypaint-rectangle.h mypaint-surface.h mypaint-symmetry.h mypaint-tiled-surface.h mypaint.h"
mkdir -p obj "$dev/include/libmypaint" "$dev/lib/pkgconfig"
for f in $sources; do
  "$CC" -pthread -O2 -w -std=gnu99 -D_POSIX_C_SOURCE=200809L -DHAVE_CONFIG_H -DHAVE_JSON_C=1 -include "$dev/include/json-c/ossys-rename.h" -I. -I"$dev/include/json-c" -c "$f" -o "obj/${f%.c}.o"
done
rm -f "$dev/lib/libmypaint.a"
"$AR" rcs "$dev/lib/libmypaint.a" obj/*.o
# shellcheck disable=SC2086
install -m 644 -t "$dev/include/libmypaint" $headers
cat > "$dev/lib/pkgconfig/libmypaint.pc" <<EOT
prefix=$dev
libdir=\${prefix}/lib
includedir=\${prefix}/include
Name: libmypaint
Description: MyPaint's brushstroke rendering library (OSSys, threads; toolchains/ports/libmypaint)
Version: $version
Requires.private: json-c
Libs: -L\${libdir} -lmypaint
Libs.private: -lm
Cflags: -I\${includedir}/libmypaint
EOT
mark_built libmypaint
echo "port: libmypaint $version (threads) -> $(( $(stat -c %s "$dev/lib/libmypaint.a") / 1024 )) KiB"
