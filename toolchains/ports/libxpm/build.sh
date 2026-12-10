#!/usr/bin/env bash
# libXpm 3.5.20: X pixmap images, which libXaw7 requires. Unpatched. Without reading compressed files (that
# runs gzip through a pipe). Built before libXt, so its sample programs (sxpm, cxpm), which want libXt,
# are not built, and cxpm (whose message catalogue needs xgettext) is left out by building only the
# include and src directories.
# Static; installed under .cache/ports/dev; nothing of it goes in the image.
source "$(dirname "$0")/../lib.sh"
source "$(port xorgproto)/x11.sh"
source "$(port x11-clients)/xbuild.sh"
x_up_to_date libxpm libxext && exit 0
x_need libXext.a

src="$(fetch https://www.x.org/releases/individual/lib/libXpm-3.5.20.tar.gz 736704d843459abbf769560ff8e443a5de4e6023082e7086c9d195253ada17ff)"
cd "$src"
X_MAKE="SUBDIRS=include src" x_library --disable-open-zfile --disable-stat-zfile --disable-unit-tests
[ -f "$ports/dev/lib/libXpm.a" ]
mark_built libxpm
echo "port: libXpm 3.5.20"
