#!/usr/bin/env bash
# FFmpeg 9.1: /usr/bin/ffmpeg, ffprobe and ffplay. Built with the LGPL parts only (no --enable-gpl,
# --enable-version3 or --enable-nonfree), so the whole is LGPL-2.1-or-later: a separate program, shipped
# as it is with its licence and a note of its source in /usr/share/doc/ffmpeg; nothing of it is in
# OSSys's own code. Unpatched.
#
# FFmpeg's own decoders, encoders, muxers, demuxers, filters and parsers, all of them, and of
# external libraries only ports that are LGPL-compatible: zlib (PNG, ...), liblzma (TIFF), libvorbis
# (its Ogg Vorbis encoder, libvorbis) and SDL 2 (ffplay). Left out: x264, x265 and every other GPL
# library, TLS (https; FFmpeg's TLS libraries here would make it LGPL-3 or GPL), hardware
# acceleration, assembly. Devices: lavfi (inputs made by filters: `-f lavfi -i sine`) and OSS output
# (`-f oss /dev/dsp`). Network protocols are in (http, tcp, udp: through the Net module).
#
# Threads: built with -pthread (.cache/sysroot-threads), as FFmpeg's command line program is built
# of threads since 7.0, and the codecs use frame and slice threads. ffplay is on SDL 2 (the port's
# Wimp video and its audio on /dev/dsp). None of the three forks or uses setjmp, so they have no
# Asyncify (the recipe fails if one would).
#
# The three programs are one multi-call binary, /usr/bin/ffmpeg, with ffprobe and ffplay as links to
# it (it goes by the name it was run as): each alone is nearly all FFmpeg's libraries (22 MB each,
# 23 MB for the three together). Each tool's own files (fftools/) are compiled again with its global
# names given a prefix, ossys_<tool>__<name> (a header made from the names its objects define, as
# toolchains/ports/x11-clients' xclients does), so the three tools' globals, which share names, are
# each their own, and main.c chooses.
#
# ffplay's waits can be frozen for a suspended session: the program is linked keeping its
# function names (multi/ffmpeg.wasm in the source directory), and packages/cli/src/freeze-build.ts makes the
# installed one with the wait-path list ffmpeg.freeze beside this file (ossys-cc gives no list to a program with
# threads). The list is recorded again with packages/cli/src/freeze-list.ts, as its header says, with no rebuild.
source "$(dirname "$0")/../lib.sh"
here="$(port ffmpeg)"
version=9.1
dev="$ports/dev-threads"
export OSSYS_CC_THREADS=1
linked="$ports/ffmpeg-$version/multi/ffmpeg.wasm"
finish() { node "$repo/packages/cli/src/freeze-build.ts" "$linked" "$here/ffmpeg.freeze" "$out/usr/bin/ffmpeg"; }
up_to_date ffmpeg "$repo/.cache/sysroot-threads/.built-from" "$here/main.c" "$(port sdl2)/build.sh" "$dev/lib/libSDL2.a" "$(port zlib)/build.sh" "$(port xz)/build.sh" "$(port libvorbis)/build.sh" \
  && [ -x "$out/usr/bin/ffmpeg" ] && [ -f "$linked" ] && { finish; exit 0; }
for lib in libSDL2.a libz.a liblzma.a libvorbisenc.a; do
  [ -f "$dev/lib/$lib" ] || { echo "port: ffmpeg needs $lib in $dev (toolchains/ports/sdl2-libs/build.sh)" >&2; exit 1; }
done

src="$ports/ffmpeg-$version"
# (FFMPEG_KEEP_SOURCE=1 goes on from an earlier build's tree, for working on the recipe.)
[ -n "${FFMPEG_KEEP_SOURCE:-}" ] && [ -x "$src/ffplay" ] || {
src="$(fetch "https://ffmpeg.org/releases/ffmpeg-$version.tar.xz" 1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433)"
cd "$src"
export PKG_CONFIG="$(port xorgproto)/pkg-config" PKG_CONFIG_LIBDIR="$dev/lib/pkgconfig"
quietly configure.log ./configure --prefix=/usr --enable-cross-compile --target-os=linux --arch=wasm32 --cpu=generic \
  --cc="$CC" --cxx="$repo/toolchains/musl/ossys-c++" --ar="$AR" --ranlib="$RANLIB" --nm="$WASI_SDK_PATH/bin/llvm-nm" \
  --strip=true --host-cc=gcc --pkg-config="$PKG_CONFIG" \
  --extra-cflags="-pthread -I$dev/include" --extra-ldflags="-pthread -L$dev/lib -Wl,--strip-all" \
  --disable-asm --disable-inline-asm --disable-x86asm --disable-runtime-cpudetect --disable-debug --disable-doc --disable-stripping \
  --disable-autodetect --enable-pthreads --enable-zlib --enable-lzma --enable-iconv --enable-sdl2 --enable-libvorbis \
  --disable-indevs --enable-indev=lavfi --disable-outdevs --enable-outdev=oss \
  --enable-ffmpeg --enable-ffprobe --enable-ffplay
for define in 'HAVE_PTHREADS 1' 'CONFIG_SDL2 1' 'CONFIG_LIBVORBIS_ENCODER 1' 'CONFIG_ZLIB 1' 'CONFIG_LZMA 1' 'CONFIG_GPL 0' 'CONFIG_NONFREE 0' 'CONFIG_VERSION3 0'; do
  grep -q "^#define $define\$" config.h config_components.h || { echo "port: ffmpeg: configure did not give $define (see $src/ffbuild/config.log)" >&2; exit 1; }
done
quietly build.log nice make -j"$(nproc)" ffmpeg ffprobe ffplay
for t in ffmpeg ffprobe ffplay; do
  if grep -q -a -e "$(printf '\005ossys\004fork')" -e "$(printf '\005ossys\006setjmp')" "${t}_g" "$t"; then
    echo "port: ffmpeg: $t imports fork or setjmp, so it would have Asyncify" >&2; exit 1
  fi
  echo "port: ffmpeg: $t alone is $(( $(stat -c %s "$t") / 1024 )) KiB"
done
}
cd "$src"

# --- One program for the three. ---
multi="$src/multi" && rm -rf "$multi" && mkdir -p "$multi"
libs=(libavdevice/libavdevice.a libavfilter/libavfilter.a libavformat/libavformat.a libavcodec/libavcodec.a
  libswresample/libswresample.a libswscale/libswscale.a libavutil/libavutil.a)
mk() { make -s -f Makefile -f "$multi/print.mak" "print-$1"; }
printf 'print-%%:\n\t@echo $($*)\n' > "$multi/print.mak"
cflags="$(mk CPPFLAGS) $(mk CFLAGS) -I$src"
sdlflags="$(mk CFLAGS-ffplay)"
extra="$(mk EXTRALIBS-ffplay) $(mk EXTRALIBS-avdevice) $(mk EXTRALIBS-avfilter) $(mk EXTRALIBS-avformat) $(mk EXTRALIBS-avcodec) $(mk EXTRALIBS-swresample) $(mk EXTRALIBS-swscale) $(mk EXTRALIBS-avutil) $(mk EXTRALIBS)"
for t in ffmpeg ffprobe ffplay; do
  read -r -a tobjs <<< "$(make -s -f Makefile -f "$multi/print.mak" "print-OBJS-$t")"
  [ "${#tobjs[@]}" -gt 2 ] || { echo "port: ffmpeg: cannot list $t's objects" >&2; exit 1; }
  # Every global name its objects define, given the tool's prefix; main becomes <tool>_main.
  # (Only of the objects compiled again: the pictures of fftools/resources are used as they are.)
  mapfile -t again < <(for o in "${tobjs[@]}"; do [ -f "${o%.o}.c" ] && [[ "$o" != fftools/resources/*.*.o ]] && echo "$o"; done)
  "$WASI_SDK_PATH/bin/llvm-nm" --defined-only -g "${again[@]}" | awk 'NF==3 && $3 != "main" {print "#define " $3 " ossys_" t "__" $3}' t="$t" | sort -u > "$multi/$t.h"
  printf '#define main %s_main\nint main(int argc, char **argv);\n' "$t" >> "$multi/$t.h"
  for o in "${tobjs[@]}"; do
    mkdir -p "$multi/$t/$(dirname "$o")"
    if [ -f "${o%.o}.c" ] && [[ "$o" != fftools/resources/*.*.o ]]; then
      nice "$CC" $cflags $( [ "$t" = ffplay ] && echo "$sdlflags" ) -include "$multi/$t.h" -c "${o%.o}.c" -o "$multi/$t/$o" &
    else
      cp "$o" "$multi/$t/$o"
    fi
  done
  wait
done
nice "$CC" -pthread -O2 -c "$here/main.c" -o "$multi/main.o"
nice "$CC" -pthread -L"$dev/lib" -o "$multi/ffmpeg.wasm" "$multi/main.o" $(find "$multi"/ff* -name '*.o' | sort) "${libs[@]}" $extra
grep -q -a -e "$(printf '\005ossys\004fork')" -e "$(printf '\005ossys\006setjmp')" "$multi/ffmpeg.wasm" \
  && { echo "port: ffmpeg: the program imports fork or setjmp, so it would have Asyncify" >&2; exit 1; }

mkdir -p "$out/usr/bin"
finish
ln -sf ffmpeg "$out/usr/bin/ffprobe"
ln -sf ffmpeg "$out/usr/bin/ffplay"
doc="$out/usr/share/doc/ffmpeg"
rm -rf "$doc" && mkdir -p "$doc"
install -m 644 -t "$doc" COPYING.LGPLv2.1 LICENSE.md CREDITS
cat > "$doc/SOURCE" <<EOF
FFmpeg $version, unmodified: https://ffmpeg.org/releases/ffmpeg-$version.tar.xz
(sha256 1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433), built by toolchains/ports/ffmpeg/build.sh in OSSys's repository.
Licence: LGPL-2.1-or-later (COPYING.LGPLv2.1, LICENSE.md); no GPL, version 3 or non-free parts.
Configured with: $(sed -n 's/^#define FFMPEG_CONFIGURATION "\(.*\)"$/\1/p' config.h)
Linked with SDL 2 (zlib licence), zlib, liblzma (0BSD) and libvorbis/libogg (BSD-3-Clause).
ffmpeg, ffprobe and ffplay are one program here, chosen by the name it is run as (toolchains/ports/ffmpeg/main.c).
After linking, OSSys's packages/cli/src/freeze-build.ts rewrote the program with the wait-path list ffmpeg.freeze
beside the recipe (Binaryen's Asyncify on the functions listed, which changes how the program can be paused, not
what it does). The recipe, main.c, the list and OSSys's other build scripts are in
/usr/share/doc/ossys-source/ossys-ports.tar.xz.
EOF
mark_built ffmpeg
echo "port: ffmpeg $version -> $out/usr/bin/ffmpeg ($(( $(stat -c %s "$multi/ffmpeg.wasm") / 1024 )) KiB; gzip $(( $(gzip -9c "$multi/ffmpeg.wasm" | wc -c) / 1024 )) KiB)"
