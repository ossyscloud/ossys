#!/usr/bin/env bash
# column from util-linux 2.42.4: /usr/bin/column. One edit in place (below, to lib/fileutils.c, which
# util-linux puts in the public domain, as is the edit). Licence: column.c is BSD (the University
# of California's licence, whose advertising clause the University withdrew), and it links
# util-linux's libsmartcols (LGPL-2.1-or-later) statically: a separate program, shipped with both
# texts in /usr/share/doc/column; nothing of it is in OSSys's own code. Only column and libsmartcols
# are built (util-linux's other libraries are configured off, and only column is made: its
# --disable-all-programs would take column with it). Nothing forks or jumps: no Asyncify.
source "$(dirname "$0")/../lib.sh"
up_to_date column && [ -x "$out/usr/bin/column" ] && exit 0

src="$(fetch https://mirrors.edge.kernel.org/pub/linux/utils/util-linux/v2.42/util-linux-2.42.4.tar.xz fbd62a100ab7bb8746ba0661255c3c48185b1e9021507c624da01fbc696330ec)"
cd "$src"
# util-linux's common library asks <linux/version.h> which kernel it is built for; there are no kernel
# headers in the sysroot, so it is given one saying Linux 6.0.
mkdir -p ossys-include/linux
printf '#define KERNEL_VERSION(a,b,c) (((a) << 16) + ((b) << 8) + (c))\n#define LINUX_VERSION_CODE KERNEL_VERSION(6,0,0)\n' > ossys-include/linux/version.h
# And openat2's struct comes from <linux/openat2.h>, which is not there either: use it only with that.
sed -i 's/^#if defined(SYS_openat2)$/#if defined(SYS_openat2) \&\& defined(HAVE_LINUX_OPENAT2_H)/' lib/fileutils.c
export OSSYS_CC_NOASYNCIFY=1
quietly configure.log ./configure "${host_args[@]}" --prefix=/usr --disable-shared --enable-static \
  --enable-libsmartcols --disable-libuuid --disable-libblkid --disable-libmount --disable-libfdisk --disable-liblastlog2 --disable-nls --disable-asciidoc --disable-poman \
  --without-python --without-systemd --without-udev --without-ncursesw --without-ncurses --without-tinfo \
  --without-readline --without-cap-ng --without-libz --without-econf --without-selinux --without-audit \
  --without-utempter --without-libmagic --without-cryptsetup --without-btrfs --disable-makeinstall-chown \
  --disable-year2038 CFLAGS="-O2" CPPFLAGS="-I$src/ossys-include"
quietly build.log make -j"$(nproc)" column
install -D -m 755 column "$out/usr/bin/column"
install -D -m 644 Documentation/licenses/COPYING.BSD-4-Clause-UC "$out/usr/share/doc/column/COPYING.BSD-4-Clause-UC"
install -D -m 644 Documentation/licenses/COPYING.LGPL-2.1-or-later "$out/usr/share/doc/column/COPYING.LGPL-2.1-or-later"
mark_built column
echo "port: column (util-linux 2.42.4): $(( $(stat -c %s column) / 1024 )) KiB"
