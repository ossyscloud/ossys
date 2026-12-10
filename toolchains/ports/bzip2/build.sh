#!/usr/bin/env bash
# bzip2 1.0.8: /bin/bzip2, with bunzip2 and bzcat (the same program, which goes by its name) and
# bzip2recover, and libbz2 as a static library with bzlib.h in .cache/ports/dev for other ports.
# Unpatched. Licence: bzip2's own (BSD-style; /usr/share/doc/bzip2/LICENSE). tar's -j runs it.
# The bzgrep, bzdiff and bzmore scripts are left out. Nothing forks or jumps: no Asyncify.
source "$(dirname "$0")/../lib.sh"
up_to_date bzip2 && [ -x "$out/bin/bzip2" ] && exit 0

src="$(fetch https://sourceware.org/pub/bzip2/bzip2-1.0.8.tar.gz ab5a03176ee106d3f0fa90e381da478ddae405918153cca248e682cd0c4a2269)"
cd "$src"
export OSSYS_CC_NOASYNCIFY=1
quietly build.log make -j"$(nproc)" libbz2.a bzip2 bzip2recover CC="$CC" AR="$AR" RANLIB="$RANLIB" \
  CFLAGS="-O2 -D_FILE_OFFSET_BITS=64"
install -m 755 bzip2 "$out/bin/bzip2"
install -m 755 bzip2 "$out/bin/bunzip2"
install -m 755 bzip2 "$out/bin/bzcat"
install -m 755 bzip2recover "$out/bin/bzip2recover"
install -D -m 644 libbz2.a "$ports/dev/lib/libbz2.a"
install -D -m 644 bzlib.h "$ports/dev/include/bzlib.h"
install -D -m 644 LICENSE "$out/usr/share/doc/bzip2/LICENSE"
mark_built bzip2
echo "port: bzip2 1.0.8: $(( $(stat -c %s bzip2) / 1024 )) KiB"
