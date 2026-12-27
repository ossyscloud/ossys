#!/usr/bin/env bash
# mypaint-brushes 2.0.2, the brushes of MyPaint (data: a brush is a small JSON file of settings and a preview
# picture), for GIMP's MyPaint brush tool (components/ossys-graphics, whose recipe runs this and stages the brushes
# in its application; not listed in ports.json). Unpatched. Licence: CC0-1.0 (COPYING; Licenses.dep5 names each
# set's authors).
#
# Nothing is compiled: the release's brushes directory is copied to .cache/ports/dev-threads/share/mypaint-data/2.0/brushes,
# with a mypaint-brushes-2.0.pc that names it (GIMP's build asks pkg-config for `brushesdir`).
source "$(dirname "$0")/../lib.sh"
dev="$ports/dev-threads" version=2.0.2
to="$dev/share/mypaint-data/2.0/brushes"
up_to_date mypaint-brushes && [ -d "$to" ] && exit 0

src="$(fetch "https://github.com/mypaint/mypaint-brushes/releases/download/v$version/mypaint-brushes-$version.tar.xz" 7984a74edef94571d872d0629b224abaa956a36f632f5c5516b33d22e49eb566)"
rm -rf "$to" && mkdir -p "$to" "$dev/share/pkgconfig"
cp -a "$src/brushes/." "$to/"
find "$to" -name 'Makefile*' -delete
cat > "$dev/share/pkgconfig/mypaint-brushes-2.0.pc" <<EOT
prefix=$dev
datadir=\${prefix}/share
brushesdir=\${datadir}/mypaint-data/2.0/brushes
Name: mypaint-brushes
Description: Brushes used by MyPaint and other software using libmypaint (OSSys; toolchains/ports/mypaint-brushes)
Version: $version
Cflags: -DMYPAINT_BRUSHES_DIR="\\"\${brushesdir}\\""
EOT
mark_built mypaint-brushes
echo "port: mypaint-brushes $version -> $(find "$to" -type f | wc -l) files, $(du -sk "$to" | cut -f1) KiB"
