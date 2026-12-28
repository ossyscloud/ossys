#!/usr/bin/env bash
# pixman 0.46.4: the pixel-manipulation library the X server draws with, static. Unpatched. pixman
# builds only with meson, which the build environment does not have, so this recipe compiles the library's
# sources itself (as the libcxx recipe does), with the configuration meson would find for us: the
# portable C paths only (no SIMD), no threads (PIXMAN_NO_TLS: its per-thread caches are plain
# statics, as the X server is single-threaded). Installed under .cache/ports/dev; nothing of it goes in
# the image. pixman chooses its implementation in a constructor, as meson configures it.
#
# The flavour for programs with threads (OSSYS_PORT_THREADS=1) keeps those caches a thread each (TLS, as meson
# finds it where there are threads): a program that draws from several threads at once (Inkscape's canvas, a
# thread for each processor) otherwise shares pixman's cache of fast paths with no lock, and a thread that finds
# its entry while another moves the entries takes a drawing routine meant for other kinds of picture, which reads
# a colour as an address (28 Dec 2026: the page crashing in Chromium once in five starts on 24 processors).
source "$(dirname "$0")/../lib.sh"
source "$(port xorgproto)/x11.sh"
x_stamp pixman "$x11/x11.sh" && exit 0

src="$(fetch https://www.x.org/releases/individual/lib/pixman-0.46.4.tar.gz d09c44ebc3bd5bee7021c79f922fe8fb2fb57f7320f55e97ff9914d2346a591c)"
cd "$src/pixman"
sed -e 's/@PIXMAN_VERSION_MAJOR@/0/g' -e 's/@PIXMAN_VERSION_MINOR@/46/g' -e 's/@PIXMAN_VERSION_MICRO@/4/g' \
  pixman-version.h.in > pixman-version.h
cat > pixman-config.h <<'H'
#define PACKAGE "pixman"
#define SIZEOF_LONG 4
#define HAVE_SIGACTION 1
#define HAVE_ALARM 1
#define HAVE_MPROTECT 1
#define HAVE_GETPAGESIZE 1
#define HAVE_MMAP 1
#define HAVE_GETTIMEOFDAY 1
#define HAVE_POSIX_MEMALIGN 1
#define HAVE_FEDIVBYZERO 1
#define HAVE_SYS_MMAN_H 1
#define HAVE_FENV_H 1
#define HAVE_UNISTD_H 1
#define HAVE_BUILTIN_CLZ 1
#define TOOLCHAIN_SUPPORTS_ATTRIBUTE_CONSTRUCTOR 1
#define TOOLCHAIN_SUPPORTS_ATTRIBUTE_DESTRUCTOR 1
H
if [ -n "$xflavour" ]; then echo '#define TLS __thread' >> pixman-config.h; else echo '#define PIXMAN_NO_TLS 1' >> pixman-config.h; fi
files=(pixman.c pixman-access.c pixman-access-accessors.c pixman-arm.c pixman-bits-image.c pixman-combine32.c
  pixman-combine-float.c pixman-conical-gradient.c pixman-edge.c pixman-edge-accessors.c pixman-fast-path.c
  pixman-filter.c pixman-glyph.c pixman-general.c pixman-gradient-walker.c pixman-image.c pixman-implementation.c
  pixman-linear-gradient.c pixman-matrix.c pixman-mips.c pixman-noop.c pixman-ppc.c pixman-radial-gradient.c
  pixman-region16.c pixman-region32.c pixman-region64f.c pixman-riscv.c pixman-solid-fill.c pixman-timer.c
  pixman-trap.c pixman-utils.c pixman-x86.c)
rm -f ./*.o
printf '%s\n' "${files[@]}" | xargs -P4 -I{} "$CC" -O2 -DHAVE_CONFIG_H -I. -c {} -o {}.o 2> build.log || { tail -40 build.log >&2; exit 1; }
rm -f libpixman-1.a
"$AR" rcs libpixman-1.a ./*.o
install -D -m 644 libpixman-1.a "$xdev/lib/libpixman-1.a"
install -D -m 644 -t "$xdev/include/pixman-1" pixman.h pixman-version.h
cat > "$xdev/lib/pkgconfig/pixman-1.pc" <<PC
prefix=$xdev
libdir=\${prefix}/lib
includedir=\${prefix}/include

Name: Pixman
Description: The pixman library (version 1)
Version: 0.46.4
Cflags: -I\${includedir}/pixman-1
Libs: -L\${libdir} -lpixman-1
PC
x_mark_built pixman
echo "port: pixman 0.46.4${xflavour:+ (threads)}"
