#!/usr/bin/env bash
# Little CMS 2.20 (lcms2), the colour management engine (ICC profiles and the transforms between them), as a
# static library for Inkscape (components/ossys-graphics, whose recipe runs this too; listed in ports.json). Unpatched. Licence: MIT
# (LICENSE).
#
# Threads, as the GTK programs it is linked into are. The library's sources (src/*.c) are compiled directly,
# without its fast-float and threaded plugins (GPL-3.0, and not wanted), and installed under
# .cache/ports/dev-threads: liblcms2.a, lcms2.h, lcms2_plugin.h and lcms2.pc. Nothing of it goes in the image but
# its licence (the licences recipe: /usr/share/doc/lcms2).
source "$(dirname "$0")/../lib.sh"
export OSSYS_CC_THREADS=1
dev="$ports/dev-threads" version=2.20
up_to_date lcms2 "$repo/.cache/sysroot-threads/.built-from" && [ -f "$dev/lib/liblcms2.a" ] && exit 0

src="$(fetch "https://github.com/mm2/Little-CMS/releases/download/lcms$version/lcms2-$version.tar.gz" 18ff5504fa9cc8a2b1f3591180d90ead16c8a2ea78e530523b46eab70e1ca6b9)"
cd "$src"
mkdir -p obj "$dev/lib/pkgconfig" "$dev/include"
for f in src/*.c; do
  "$CC" -pthread -O2 -DNDEBUG -DHAVE_GMTIME_R=1 -DHasTHREADS=1 -DCMS_NO_REGISTER_KEYWORD=1 -Iinclude -Isrc -c "$f" -o "obj/$(basename "$f" .c).o"
done
rm -f "$dev/lib/liblcms2.a"
"$AR" rcs "$dev/lib/liblcms2.a" obj/*.o
install -m 644 include/lcms2.h include/lcms2_plugin.h "$dev/include/"
cat > "$dev/lib/pkgconfig/lcms2.pc" <<EOT
prefix=$dev
libdir=\${prefix}/lib
includedir=\${prefix}/include
Name: lcms2
Description: LCMS Color Management Library (OSSys, threads; toolchains/ports/lcms2)
Version: $version
Libs: -L\${libdir} -llcms2
Libs.private: -lm
Cflags: -I\${includedir} -DCMS_NO_REGISTER_KEYWORD=1
EOT
mark_built lcms2
echo "port: lcms2 $version (threads) -> $(( $(stat -c %s "$dev/lib/liblcms2.a") / 1024 )) KiB"
