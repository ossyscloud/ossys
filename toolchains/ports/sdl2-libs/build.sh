#!/usr/bin/env bash
# SDL's helper libraries, the step before games (LinCity-NG, OpenTTD): runs their recipes in
# order and builds the programs in test/ against them. Each library is a port of its own, every
# one threads only, as SDL is (toolchains/ports/sdl2), and installed under .cache/ports/dev-threads
# for programs to link; none of it goes in the image.
#
#   zlib, libpng      the threaded flavours of those ports (OSSYS_PORT_THREADS=1)
#   freetype          FreeType 2.15.0, with zlib and libpng
#   libogg, libvorbis Ogg Vorbis 1.3.6 and 1.3.7 (with libvorbisenc)
#   physfs            PhysicsFS 3.2.0
#   libxml2           libxml2 2.15.4, minimal
#   xz                liblzma from XZ Utils 5.8.4
#   sdl2-image        SDL2_image 2.8.12 (PNG and JPEG by stb_image, BMP, GIF, SVG, ...)
#   sdl2-ttf          SDL2_ttf 2.24.0 (over FreeType; no HarfBuzz)
#   sdl2-mixer        SDL2_mixer 2.8.2 (WAV, Ogg Vorbis by libvorbis, FLAC, MP3)
#   sdl2-gfx          SDL2_gfx 1.0.4
#
# A game links, with ossys-cc -pthread (or ossys-c++ -pthread) and -I.cache/ports/dev-threads/include/SDL2:
#   -lSDL2_mixer -lSDL2_image -lSDL2_ttf -lSDL2_gfx -lfreetype -lpng16 -lz -lvorbisfile -lvorbis -logg
#   -lphysfs -lxml2 -llzma -lSDL2 -lm   (the ones it uses)
#
# The test programs are built into .cache/programs/sdl2-libs, with what they read: the DejaVu
# Sans font (DejaVu 2.37, pinned; Bitstream Vera's licence, free to embed and redistribute), a PNG
# and a zip made by test/data.py. test/run.ts runs libs.c inside OSSys on the whole stack in Node;
# show.c (the font and a picture compiled in) is /bin/posix/sdl2-show in the image, for the browser
# test tests/e2e/sdl.spec.ts.
source "$(dirname "$0")/../lib.sh"
here="$(port sdl2-libs)"
"$(port sdl2)/build.sh"
for lib in freetype libogg libvorbis physfs libxml2 xz sdl2-image sdl2-ttf sdl2-mixer sdl2-gfx; do "$(port "$lib")/build.sh"; done

dev="$ports/dev-threads"
dir="$repo/.cache/programs/sdl2-libs"
mkdir -p "$dir"
font="$ports/dejavu-fonts-ttf-2.37.tar.bz2"
[ -f "$font" ] || curl -fsSL -o "$font" https://github.com/dejavu-fonts/dejavu-fonts/releases/download/version_2_37/dejavu-fonts-ttf-2.37.tar.bz2
echo "fa9ca4d13871dd122f61258a80d01751d603b4d3ee14095d65453b4e846e17d7  $font" | sha256sum -c - >/dev/null
if [ ! -f "$dir/data/DejaVuSans.ttf" ] || [ "$here/test/data.py" -nt "$dir/data/test.zip" ]; then
  python3 -I "$here/test/data.py" "$font" "$dir/data"
fi

libs=(-lSDL2_mixer -lSDL2_image -lSDL2_ttf -lSDL2_gfx -lfreetype -lpng16 -lz -lvorbisenc -lvorbisfile -lvorbis -logg -lphysfs -lxml2 -llzma -lSDL2 -lm)
for t in "$here"/test/*.c; do
  out="$dir/$(basename "$t" .c).wasm"
  newer=0
  for dep in "$t" "$dir/data/show-data.h" "$dev"/lib/*.a; do [ "$dep" -nt "$out" ] && newer=1; done
  if [ ! -f "$out" ] || [ "$newer" = 1 ]; then
    nice "$CC" -pthread -O2 -Wall -Werror -Wl,--strip-all -I"$dev/include/SDL2" -I"$dev/include" -I"$dev/include/libxml2" -I"$dir/data" \
      -o "$out" "$t" -L"$dev/lib" "${libs[@]}"
    echo "built sdl2-libs/$(basename "$out") ($(( $(stat -c %s "$out") / 1024 )) KiB)"
  fi
done
