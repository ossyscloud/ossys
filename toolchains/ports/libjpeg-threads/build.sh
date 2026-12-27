#!/usr/bin/env bash
# The Independent JPEG Group's libjpeg, release 10, in the flavour for programs with threads (GEGL and GIMP:
# components/ossys-graphics, whose recipes run this; not listed in ports.json). The same release and
# configuration as toolchains/ports/libjpeg, unpacked into a directory of this recipe's own, so a build of
# that recipe is never disturbed; built with ossys-cc -pthread into .cache/ports/dev-threads, with a
# libjpeg.pc for meson to find it by. Unpatched. Nothing of it goes in the image but its licence.
#
# Licence: the IJG licence (README, "LEGAL ISSUES"), as toolchains/ports/libjpeg says.
source "$(dirname "$0")/../lib.sh"
export OSSYS_CC_THREADS=1
dev="$ports/dev-threads"
up_to_date libjpeg-threads "$repo/.cache/sysroot-threads/.built-from" && [ -f "$dev/lib/libjpeg.a" ] && exit 0

file="$(fetch_file https://www.ijg.org/files/jpegsrc.v10.tar.gz 8b9eaa13242690ebd03e1728ab1edf97a81a78ed6e83624d493655f31ac95ab5)" || exit 1
src="$ports/libjpeg-threads"
rm -rf "$src" && mkdir -p "$src" "$dev/lib/pkgconfig"
tar -xf "$file" -C "$src" --strip-components=1
cd "$src"
quietly configure.log ./configure "${host_args[@]}" --prefix="$dev" --enable-static --disable-shared CFLAGS="-O2 -pthread"
quietly build.log make -j4 libjpeg.la
install -D -m 644 .libs/libjpeg.a "$dev/lib/libjpeg.a"
install -D -m 644 -t "$dev/include" jpeglib.h jconfig.h jmorecfg.h jerror.h
cat > "$dev/lib/pkgconfig/libjpeg.pc" <<EOT
prefix=$dev
libdir=\${prefix}/lib
includedir=\${prefix}/include
Name: libjpeg
Description: The Independent JPEG Group's library (OSSys, threads; toolchains/ports/libjpeg-threads)
Version: 10.0.0
Libs: -L\${libdir} -ljpeg
Cflags: -I\${includedir}
EOT
mark_built libjpeg-threads
echo "port: libjpeg 10 (threads) -> $(( $(stat -c %s "$dev/lib/libjpeg.a") / 1024 )) KiB"
