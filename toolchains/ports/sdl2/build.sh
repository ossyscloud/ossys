#!/usr/bin/env bash
# SDL 2.32.10 (the last SDL2 release; not SDL3), as a static library for games and media programs,
# with an OSSys back end of its own. Licence: zlib. Nothing of it goes in the image: it is installed
# under .cache/ports/dev-threads, beside the threaded C library, for programs to link.
#
#   ossys-cc -pthread -I.cache/ports/dev-threads/include/SDL2 prog.c -L.cache/ports/dev-threads/lib -lSDL2 -lm
#
# (or `.cache/ports/dev-threads/bin/sdl2-config --cflags --static-libs`, with ossys-cc -pthread).
#
# Threads only. SDL's audio runs its callback on a thread of its own and its timers on another;
# without threads (--disable-threads) SDL_OpenAudioDevice and SDL_AddTimer fail, which leaves
# little a game can use. So the one flavour is built with -pthread, and
# every program that links it is a threaded program. A thread costs a worker start (tens of ms).
#
# Built by SDL's own autotools configure, which cross-builds cleanly with these options: OpenGL,
# GLES (configure's: OpenGL ES 2.0 and 3.0 contexts are ours, SDL_ossysopengles.c over toolchains/ports/gles,
# which is built first), Vulkan, X11, Wayland, KMS/DRM, the offscreen (EGL) driver, dynamic loading of back ends
# (loadso), power, D-Bus, IME/IBus/Fcitx, udev, HIDAPI and the virtual joystick, and every sound
# server are off. What is on: the software renderer; audio drivers "dsp" (SDL's own OSS driver,
# unchanged, on our /dev/dsp), "disk" and "dummy" (both only when asked for); the joystick, haptic
# and sensor subsystems with their dummy drivers (so SDL_INIT_EVERYTHING succeeds, with no
# devices); pthread threads, mutexes, condition variables and semaphores; unix timers, files and
# paths; the dummy video driver; and ours.
#
# What this recipe adds to SDL (all of it in this directory):
#   src/video/ossys/     the OSSys video driver, copied into the tree: drivers "ossys" (the
#                        desktop: canvas windows of the Wimp, each showing a pixel surface, with raw
#                        input) and "ossys_null" (no screen, an off-screen buffer:
#                        SDL_VIDEODRIVER=ossys_null). SDL_ossyshop.h says how they differ.
#   ossys.patch          registers the two drivers in SDL's bootstrap table, and turns off SDL's
#                        dynamic API (SDL_dynapi.h; it would dlopen, and our programs are static).
# and packages/c/ossys.c (the C runtime under the generated bindings, which the Wimp hop calls) is
# compiled into libSDL2.a. A program that also compiles ossys.c itself keeps its own copy: the
# archive's is then never pulled in.
#
# The programs in test/ are built into .cache/programs/sdl2 and run inside OSSys on the whole
# stack in Node by test/run.ts.
#
# Unpacked with tar (a .tar.gz). The source has a CMake build too; it is not used (no cmake here).
source "$(dirname "$0")/../lib.sh"

version=2.32.10
here="$(port sdl2)"
export OSSYS_CC_THREADS=1
dev="$ports/dev-threads"
jobs="${SDL2_JOBS:-4}"
inputs=("$repo/.cache/sysroot-threads/.built-from" "$here/ossys.patch"
  "$here"/src/video/ossys/* "$repo/packages/c/ossys.c" "$repo/packages/c/include/ossys.h" "$repo/packages/c/include/ossys/abi.h" "$repo/packages/c/include/ossys/surface.h"
  "$dev/lib/libGLESv2.a")
src="$ports/SDL2-$version"

# The programs in test/, against the installed library (and, for the null driver's test hooks, the driver's header).
build_tests() {
  local dir="$repo/.cache/programs/sdl2" t out
  mkdir -p "$dir"
  for t in "$here"/test/*.c; do
    [ -f "$t" ] || continue
    out="$dir/$(basename "$t" .c).wasm"
    if [ ! -f "$out" ] || [ "$t" -nt "$out" ] || [ "$dev/lib/libSDL2.a" -nt "$out" ]; then
      "$CC" -pthread -O2 -Wall -Werror -Wl,--strip-all -I"$dev/include/SDL2" -I"$dev/include" -I"$here/src/video/ossys" \
        -o "$out" "$t" -L"$dev/lib" -lSDL2 -lGLESv2 -lm
      echo "built sdl2/$(basename "$out")"
    fi
  done
}

if up_to_date sdl2 "${inputs[@]}" && [ -f "$dev/lib/libSDL2.a" ]; then build_tests; exit 0; fi

src="$(fetch "https://github.com/libsdl-org/SDL/releases/download/release-$version/SDL2-$version.tar.gz" 5f5993c530f084535c65a6879e9b26ad441169b3e25d789d83287040a9ca5165)"
cd "$src"
patch -s -p1 < "$here/ossys.patch"
mkdir -p src/video/ossys
cp "$here"/src/video/ossys/* src/video/ossys/

# lsxintrin.h (LoongArch) is found in clang's own headers; nothing here can use it.
cflags="-O2 -pthread"
CFLAGS="$cflags" LDFLAGS="-pthread" ac_cv_header_lsxintrin_h=no \
quietly configure.log ./configure "${host_args[@]}" --prefix="$dev" \
  --disable-shared --enable-static --disable-rpath \
  --enable-threads --enable-pthreads --enable-timers --enable-file --enable-filesystem --enable-render \
  --enable-video-dummy --disable-video-opengl --disable-video-opengles --disable-video-opengles1 \
  --disable-video-opengles2 --disable-video-vulkan --disable-video-metal --disable-render-metal --disable-render-d3d \
  --disable-video-x11 --disable-video-wayland --disable-video-kmsdrm --disable-video-rpi --disable-video-vivante \
  --disable-video-directfb --disable-video-offscreen --disable-video-cocoa \
  --disable-loadso --disable-power --disable-dbus --disable-ime --disable-ibus --disable-fcitx --disable-libudev \
  --disable-hidapi --disable-hidapi-joystick --disable-hidapi-libusb --disable-joystick-virtual --disable-joystick-mfi \
  --enable-oss --enable-diskaudio --enable-dummyaudio --disable-alsa --disable-pulseaudio --disable-jack \
  --disable-pipewire --disable-sndio --disable-esd --disable-arts --disable-nas --disable-libsamplerate --disable-fusionsound
grep -q '^#define SDL_AUDIO_DRIVER_OSS 1' include/SDL_config.h || { echo "port: sdl2: configure found no OSS (see $src/config.log)" >&2; exit 1; }
grep -q '^#define SDL_THREAD_PTHREAD 1' include/SDL_config.h || { echo "port: sdl2: configure found no pthreads" >&2; exit 1; }
# Our driver, which configure does not know, inside the header's guard.
python3 -I -c "
import sys
p = sys.argv[1]
t = open(p).read()
at = t.rstrip().rfind('#endif')
t = t[:at] + '/* OSSys (toolchains/ports/sdl2/src/video/ossys). */\n#define SDL_VIDEO_DRIVER_OSSYS 1\n/* OpenGL ES contexts on the desktop (SDL_ossysopengles.c, toolchains/ports/gles). Not SDL_VIDEO_RENDER_OGL_ES2: SDL_CreateRenderer keeps the software renderer. */\n#define SDL_VIDEO_OPENGL_ES2 1\n\n' + t[at:]
open(p, 'w').write(t)" include/SDL_config.h

# (Khronos's GLES2 headers, for SDL_video.c's SDL_opengles2.h: toolchains/ports/gles, built before.)
quietly build.log make -j"$jobs" CFLAGS="$cflags -I$dev/include"

# Our sources, compiled as SDL compiles its own (its flags, from the Makefile configure wrote).
extra="$(sed -n 's/^EXTRA_CFLAGS *= *//p' Makefile)"
objects=()
mkdir -p build/ossys
for f in src/video/ossys/*.c; do
  o="build/ossys/$(basename "$f" .c).o"
  # shellcheck disable=SC2086
  quietly "$o.log" "$CC" $cflags $extra -Wall -Werror -I"$src/include" -I"$src/src" -I"$repo/packages/c/include" -I"$dev/include" -c "$f" -o "$o"
  objects+=("$o")
done
quietly build/ossys/ossys.log "$CC" $cflags -Wall -I"$repo/packages/c/include" -c "$repo/packages/c/ossys.c" -o build/ossys/ossys.o
objects+=(build/ossys/ossys.o)

quietly install.log make install
# OSSys's own additions (the desktop's menus), for programs that ask for them.
install -m 644 "$here/src/video/ossys/SDL_ossys.h" "$dev/include/SDL2/SDL_ossys.h"
"$AR" rcs "$dev/lib/libSDL2.a" "${objects[@]}"
mark_built sdl2
echo "port: sdl2 $version (threads) -> $dev/lib/libSDL2.a, $(( $(stat -c %s "$dev/lib/libSDL2.a") / 1024 )) KiB"
build_tests
