#!/usr/bin/env bash
# SDL2_mixer 2.8.2, sound effects and music mixed onto SDL's audio, as a static library.
# Unpatched. Licence: zlib (LICENSE.txt).
#
# Over the SDL port (toolchains/ports/sdl2: its audio is SDL's OSS driver on /dev/dsp), threads
# only as it is: built with ossys-cc -pthread into .cache/ports/dev-threads, its header beside
# SDL's (include/SDL2). Nothing in the image.
#
# Formats: WAV, AIFF and VOC (its own), Ogg Vorbis by libvorbis (the libogg and libvorbis ports,
# linked, not loaded), FLAC by dr_flac and MP3 by minimp3 (both built in; MP3's patents have
# expired). Left out: MOD (libxmp, libmodplug), MIDI (Timidity needs instrument patches there are
# none of; no native MIDI), Opus, WavPack, Game Music Emu, and the external music command.
# A program links -lSDL2_mixer -lvorbisfile -lvorbis -logg -lSDL2 -lm.
source "$(dirname "$0")/../lib.sh"
export OSSYS_CC_THREADS=1
dev="$ports/dev-threads" version=2.8.2
up_to_date sdl2-mixer "$repo/.cache/sysroot-threads/.built-from" "$(port sdl2)/build.sh" "$(port libvorbis)/build.sh" \
  && [ -f "$dev/lib/libSDL2_mixer.a" ] && exit 0
[ -f "$dev/lib/libSDL2.a" ] || { echo "port: sdl2-mixer needs the sdl2 port built first" >&2; exit 1; }
[ -f "$dev/lib/libvorbisfile.a" ] || { echo "port: sdl2-mixer needs the libvorbis port built first" >&2; exit 1; }

src="$(fetch "https://github.com/libsdl-org/SDL_mixer/releases/download/release-$version/SDL2_mixer-$version.tar.gz" 938dff531d00ace2296557a6599abe6f34599e2f34f0a4a08a397e2ccac8b8f7)"
cd "$src"
# (No pkg-config for OSSys's libraries: the *_CFLAGS and *_LIBS stand for what it would say.)
quietly configure.log ./configure "${host_args[@]}" --prefix="$dev" --enable-static --disable-shared \
  --enable-music-wave --enable-music-ogg --disable-music-ogg-stb --enable-music-ogg-vorbis --disable-music-ogg-vorbis-shared \
  --disable-music-ogg-tremor --enable-music-flac --enable-music-flac-drflac --disable-music-flac-libflac \
  --enable-music-mp3 --enable-music-mp3-minimp3 --disable-music-mp3-mpg123 \
  --disable-music-mod --disable-music-midi --disable-music-opus --disable-music-wavpack --disable-music-gme --disable-music-cmd \
  --disable-tests --disable-installed-tests \
  --with-sdl-prefix="$dev" SDL_CFLAGS="-I$dev/include/SDL2 -D_REENTRANT" SDL_LIBS="-L$dev/lib -lSDL2 -lm" \
  VORBIS_CFLAGS="-I$dev/include" VORBIS_LIBS="-L$dev/lib -lvorbisfile -lvorbis -logg -lm" \
  CFLAGS="-O2 -pthread" LDFLAGS="-pthread"
for codec in MUSIC_WAV MUSIC_OGG MUSIC_FLAC_DRFLAC MUSIC_MP3_MINIMP3; do
  grep -q -- "-D$codec" Makefile || { echo "port: sdl2-mixer: configure left out $codec (see $src/config.log)" >&2; exit 1; }
done
grep -q -- "-DOGG_USE_STB" Makefile && { echo "port: sdl2-mixer: configure chose stb_vorbis, not libvorbis" >&2; exit 1; }
# (Without SDL in the archive: configure wrote its libSDL2.a into the link, and libtool would copy it in.)
quietly build.log nice make -j4 SDL_LIBS= LIBS= build/libSDL2_mixer.la
quietly install.log make install-hdrs install-lib
install -D -m 644 SDL2_mixer.pc "$dev/lib/pkgconfig/SDL2_mixer.pc"
mark_built sdl2-mixer
echo "port: SDL2_mixer $version (threads) -> $(( $(stat -c %s "$dev/lib/libSDL2_mixer.a") / 1024 )) KiB"
