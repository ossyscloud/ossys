#!/usr/bin/env bash
# Gavin D. Howard's bc 7.0.3: /usr/bin/bc and /usr/bin/dc (a link to it; the program chooses by its name). Licence:
# BSD-2-Clause (LICENSE.md, which also holds the BSD-2-Clause notice of its line editor, src/history.c, after
# linenoise), in /usr/share/doc/bc. Chosen over GNU bc for its licence; it is POSIX bc with GNU bc's extensions and
# more, and its own dc.
#
# bc leaves an error, and Ctrl-C, by siglongjmp to the last of a stack of jump buffers, from its signal handler too.
# It never forks, so it is built with -ossys-sjlj (setjmp and longjmp on WebAssembly's exceptions, no Asyncify).
# -ossys-sjlj lowers setjmp and longjmp, not their sig forms: bc never asks them to save the signal mask
# (sigsetjmp(b, 0)), and musl's sigjmp_buf is its jmp_buf, so every file is compiled with sjlj.h, written below,
# which names the plain ones for them. Nothing of bc's sources is changed. Its own line editor (history), no
# readline or editline, no translations (bc's messages in English), no manuals.
source "$(dirname "$0")/../lib.sh"
up_to_date bc && [ -x "$out/usr/bin/bc" ] && exit 0

url=https://github.com/gavinhoward/bc/releases/download/7.0.3/bc-7.0.3.tar.xz sha=91eb74caed0ee6655b669711a4f350c25579778694df248e28363318e03c7fc4
src="$(fetch "$url" "$sha")"
cd "$src"
cat > ossys-sjlj.h <<'EOT'
/* OSSys: setjmp and longjmp for bc's sigsetjmp(b, 0) and siglongjmp, which -ossys-sjlj does not lower. */
#include <setjmp.h>
#define sigsetjmp(b, s) setjmp(b)
#define siglongjmp longjmp
EOT
export OSSYS_CC_SJLJ=1
quietly configure.log env CC="$CC" HOSTCC=gcc CFLAGS="-include $src/ossys-sjlj.h" HOSTCFLAGS="" PREFIX=/usr \
  ./configure.sh -O2 -N -M -G -i
quietly build.log make -j"$(nproc)"
install -D -m 755 bin/bc "$out/usr/bin/bc"
ln -sf bc "$out/usr/bin/dc"
doc="$out/usr/share/doc/bc"
rm -rf "$doc" && mkdir -p "$doc"
install -m 644 LICENSE.md "$doc/LICENSE.md"
install -m 644 NOTICE.md "$doc/NOTICE.md"
cat > "$doc/SOURCE" <<EOT
bc 7.0.3 by Gavin D. Howard (https://git.gavinhoward.com/gavin/bc): /usr/bin/bc and /usr/bin/dc, as built for OSSys.
Source: $url
SHA-256: $sha
Licence: BSD-2-Clause (LICENSE.md; NOTICE.md).
Built for OSSys, unchanged, by toolchains/ports/bc/build.sh in the OSSys source tree (in /usr/share/doc/ossys-source):
its own line editor, no translations or manuals; every file compiled with a header naming setjmp and longjmp for
sigsetjmp and siglongjmp (bc never saves the signal mask with them), so that its jumps are WebAssembly exceptions.
EOT
mark_built bc
echo "port: bc 7.0.3: $(( $(stat -c %s bin/bc) / 1024 )) KiB"
