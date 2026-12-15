#!/usr/bin/env bash
# Mechanism, OSSys's own puzzle of contraptions (BSD-3-Clause, like the rest of OSSys): its sources are
# packages/apps/Games/!Mechanism/*.cpp, which this builds into .cache/ports/out/apps/Games/!Mechanism/!RunImage;
# `pnpm image` packs that beside the application's !Boot, !Run, !Sprites and Puzzles (its .cpp and .h files
# stay out). Beside the program it stages fonts/ (DejaVu Sans and Sans Bold, from the pinned DejaVu 2.37 that
# toolchains/ports/sdl2-libs and gtk3 use, so the image stores them once) and doc/ (the licences of Box2D and
# DejaVu, and Mechanism's own, which is OSSys's).
#
# A recipe rather than one of scripts/build-programs.sh's applications because it links SDL 2 and Box2D
# (toolchains/ports/sdl2, toolchains/ports/box2d: threads only), which `pnpm ports` builds after the programs.
# The physics is Box2D 2.4.2 (C++), so the program is C++ (ossys-c++, no exceptions). It never forks; FreeType
# (under SDL2_ttf) may longjmp, so it is built with -ossys-sjlj against the sjlj flavour of FreeType and libpng
# (toolchains/ports/sjlj-libs), and has no Asyncify. toolchains/ports/common/logto.c is linked in, so that !Run
# can send what it says to the system log (OSSYS_LOG_TO=syslog:Mechanism) and stay of the plain form.
#
# Test: node toolchains/ports/mechanism/test/run.ts (every puzzle's stored solution solves it, on the whole stack).
#
# Its waits can be frozen for a suspended session: the program is linked keeping its
# function names ($build/mechanism), and packages/cli/src/freeze-build.ts makes the staged program of it with the wait-path
# list mechanism.freeze beside this file (ossys-cc gives no list to a program with threads, -ossys-sjlj or
# exceptions). The list is recorded again with packages/cli/src/freeze-list.ts on the linked program, as its header
# says; that needs no rebuild of the port.
# It is recorded as !Run starts it (OSSYS_LOG_TO=syslog:Mechanism), so that the thread logto.c starts, parked in
# read, is on the list: left off, every freeze of the game as the desktop runs it is refused.
source "$(dirname "$0")/../lib.sh"
app="$repo/packages/apps/Games/!Mechanism"
"$(port sdl2)/build.sh"
"$(port sdl2-libs)/build.sh"
"$(port sjlj-libs)/build.sh"
"$(port box2d)/build.sh"

export OSSYS_CC_THREADS=1
CXX="$repo/toolchains/musl/ossys-c++"
dev="$ports/dev-threads" sjlj="$ports/dev-threads-sjlj"
stage="$out/apps/Games/!Mechanism"
build="$ports/mechanism-build"
finish() { node "$repo/packages/cli/src/freeze-build.ts" "$build/mechanism" "$(port mechanism)/mechanism.freeze" "$stage/!RunImage"; }
up_to_date mechanism "$repo/.cache/sysroot-threads/.built-from" "$dev/lib/libSDL2.a" "$dev/lib/libSDL2_ttf.a" "$dev/lib/libbox2d.a" \
  "$sjlj/lib/libfreetype.a" "$(port common)/logto.c" "$app"/*.cpp "$app"/*.h \
  && [ -f "$stage/!RunImage" ] && [ -f "$stage/fonts/DejaVuSans.ttf" ] && [ -f "$build/mechanism" ] && { finish; exit 0; }

rm -rf "$build" && mkdir -p "$build"
flags=(-O2 -pthread -ossys-sjlj -D_REENTRANT)
quietly "$build/logto.log" "$CC" "${flags[@]}" -c -o "$build/logto.o" "$(port common)/logto.c"
quietly "$build/build.log" nice "$CXX" "${flags[@]}" -std=c++17 -fno-exceptions -fno-rtti -ffp-contract=off -Wall -Wextra -Werror \
  -I"$dev/include/SDL2" -I"$dev/include" -o "$build/mechanism" "$app"/*.cpp "$build/logto.o" \
  -L"$sjlj/lib" -L"$dev/lib" -lSDL2_ttf -lfreetype -lpng16 -lz -lbox2d -lSDL2 -lm

# The fonts, from the same pinned DejaVu release as the other recipes.
font="$ports/dejavu-fonts-ttf-2.37.tar.bz2"
[ -f "$font" ] || curl -fsSL -o "$font" https://github.com/dejavu-fonts/dejavu-fonts/releases/download/version_2_37/dejavu-fonts-ttf-2.37.tar.bz2
echo "fa9ca4d13871dd122f61258a80d01751d603b4d3ee14095d65453b4e846e17d7  $font" | sha256sum -c - >/dev/null
rm -rf "$stage" && mkdir -p "$stage/fonts" "$stage/doc"
python3 -I - "$font" "$stage/fonts" "$stage/doc" <<'PY'
import os, sys, tarfile
t = tarfile.open(sys.argv[1])
for m in t.getmembers():
    name = os.path.basename(m.name)
    if m.isfile() and name in ("DejaVuSans.ttf", "DejaVuSans-Bold.ttf"):
        open(os.path.join(sys.argv[2], name), "wb").write(t.extractfile(m).read())
    elif m.isfile() and name == "LICENSE":
        open(os.path.join(sys.argv[3], "LICENSE.DejaVu"), "wb").write(t.extractfile(m).read())
PY
install -m 644 "$dev/share/doc/box2d/LICENSE" "$stage/doc/LICENSE.Box2D"
install -m 644 "$repo/LICENSE" "$stage/doc/LICENSE"
finish
mark_built mechanism
echo "port: mechanism -> $stage/!RunImage ($(( $(stat -c %s "$stage/!RunImage") / 1024 )) KiB)"
