#!/usr/bin/env bash
# Images, OSSys's picture viewer (BSD-3-Clause, like the rest of OSSys): its source is
# packages/apps/!Images/main.c, which this builds into .cache/ports/out/apps/!Images/!RunImage;
# `pnpm image` packs that beside the application's !Boot and !Run (its .c file stays out).
#
# It is a recipe rather than one of scripts/build-programs.sh's applications because it links SDL 2
# (toolchains/ports/sdl2, threads only) and SDL2_image (toolchains/ports/sdl2-image: PNG and JPEG by
# stb_image, GIF, BMP and the rest, all built in), which `pnpm ports` builds after the programs.
# Nothing forks or longjmps, so no Asyncify.
source "$(dirname "$0")/../lib.sh"
app="$repo/packages/apps/!Images"
"$(port sdl2)/build.sh"
"$(port sdl2-image)/build.sh"

export OSSYS_CC_THREADS=1 OSSYS_CC_NOASYNCIFY=1
dev="$ports/dev-threads"
stage="$out/apps/!Images"
up_to_date images "$repo/.cache/sysroot-threads/.built-from" "$dev/lib/libSDL2.a" "$dev/lib/libSDL2_image.a" "$app"/*.c \
  && [ -f "$stage/!RunImage" ] && exit 0

build="$ports/images-build"
rm -rf "$build" "$stage" && mkdir -p "$build" "$stage"
quietly "$build/build.log" "$CC" -O2 -pthread -Wall -Wextra -Werror -D_REENTRANT -D_GNU_SOURCE -I"$dev/include/SDL2" -I"$dev/include" \
  -o "$stage/!RunImage" "$app"/*.c -L"$dev/lib" -lSDL2_image -lSDL2 -lm
mark_built images
echo "port: images -> $stage/!RunImage ($(( $(stat -c %s "$stage/!RunImage") / 1024 )) KiB)"
