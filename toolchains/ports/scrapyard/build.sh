#!/usr/bin/env bash
# Scrapyard, OSSys's own arena game (BSD-3-Clause, like the rest of OSSys): its sources are
# packages/apps/Games/!Scrapyard/*.c, which this builds into .cache/ports/out/apps/Games/!Scrapyard/!RunImage;
# `pnpm image` packs that beside the application's !Boot, !Run and !Sprites (its .c and .h files stay out).
#
# It is a recipe rather than one of scripts/build-programs.sh's applications because it links SDL 2
# (toolchains/ports/sdl2, threads only), which `pnpm ports` builds after the programs. Only SDL itself is
# used: the pictures are drawn by the program and its sounds made in code. Nothing forks or longjmps,
# so no Asyncify. toolchains/ports/common/logto.c is linked in, so that !Run can send what it says to
# the system log (OSSYS_LOG_TO=syslog:Scrapyard) and stay of the plain form.
#
# Its waits can be frozen for a suspended session: it is linked keeping its function
# names ($build/scrapyard), and packages/cli/src/freeze-build.ts makes !RunImage of it with the wait-path list
# scrapyard.freeze beside this file (ossys-cc gives no list to a program with threads). The list is recorded again
# with packages/cli/src/freeze-list.ts on $build/scrapyard, as its header says; that needs no rebuild of the port.
# It is recorded as !Run starts it (OSSYS_LOG_TO=syslog:Scrapyard), so that the thread logto.c starts, parked in
# read, is on the list: left off, every freeze of the game as the desktop runs it is refused.
source "$(dirname "$0")/../lib.sh"
app="$repo/packages/apps/Games/!Scrapyard"
"$(port sdl2)/build.sh"

export OSSYS_CC_THREADS=1 OSSYS_CC_NOASYNCIFY=1
dev="$ports/dev-threads"
stage="$out/apps/Games/!Scrapyard"
build="$ports/scrapyard-build"
finish() { node "$repo/packages/cli/src/freeze-build.ts" "$build/scrapyard" "$(port scrapyard)/scrapyard.freeze" "$stage/!RunImage"; }
up_to_date scrapyard "$repo/.cache/sysroot-threads/.built-from" "$dev/lib/libSDL2.a" "$(port common)/logto.c" "$app"/*.c "$app"/*.h \
  && [ -f "$build/scrapyard" ] && [ -f "$stage/!RunImage" ] && { finish; exit 0; }

rm -rf "$build" && mkdir -p "$build"
quietly "$build/logto.log" "$CC" -O2 -pthread -c -o "$build/logto.o" "$(port common)/logto.c"
quietly "$build/build.log" "$CC" -O2 -pthread -Wall -Wextra -Werror -D_REENTRANT -I"$dev/include/SDL2" -I"$dev/include" \
  -o "$build/scrapyard" "$app"/*.c "$build/logto.o" -L"$dev/lib" -lSDL2 -lm
rm -rf "$stage" && mkdir -p "$stage"
finish
mark_built scrapyard
echo "port: scrapyard -> $stage/!RunImage ($(( $(stat -c %s "$stage/!RunImage") / 1024 )) KiB)"
